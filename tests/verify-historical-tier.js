/**
 * task-23：手动 rebuild-from-logs 必须按**调用当时**的 Magpie 档位重建，
 * 不能被当前会话档位（或清缓存后的未知档位）覆盖。
 *
 * 覆盖：
 *   A. 旧分录锁定快照 1×，当前档位 2× → 重建仍按 1×（¥1）。
 *   B. 旧分录锁定快照 2×，新进程没有当前档位缓存 → 重建仍按 2×（¥2）。
 *   C. 同一会话先 1×、后 2× → 两条各自按旧快照，合计 ¥3。
 *   D. 同一天混入非 Magpie 记录 → 非 Magpie 行仍正常重建，Magpie 行保留历史倍率。
 *   E. 旧账缺档（没有 ps 快照）且有历史金额 → 保留原金额，不假设当前 2×。
 *   F. 连续重建两次 → 数字不变、entry 不翻倍。
 *   G. 日志事件自带真实档位（serviceTier）且旧账无分录 → 用自己的档位，不用当前档位。
 *
 * 全程临时 DSH_HOME，不碰真实账单。
 * Run: node tests/verify-historical-tier.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const INDEX = path.join(ROOT, 'lib', 'index.js')
const API = '/dsh-desktop-statusbar/api'
const M = 1000000
const BEIJING = 8 * 3600 * 1000
const HOMES = []

function tempHome(name) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-historical-tier-' + name + '-'))
	HOMES.push(dir)
	fs.mkdirSync(path.join(dir, 'dsh-status-bar'), { recursive: true })
	fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true })
	/* 空快照也算“收到过 platformFees”：否则 tokenCost 走旧路径，根本不看 tier。 */
	fs.writeFileSync(path.join(dir, 'dsh-status-bar', 'platform-fees.json'), JSON.stringify({ version: 1, fees: {} }))
	return dir
}
/** 旧安装：没有 platform-fees.json，clientPlatformFees 为 null。 */
function tempHomeNoFees(name) {
	const dir = tempHome(name)
	fs.rmSync(path.join(dir, 'dsh-status-bar', 'platform-fees.json'), { force: true })
	return dir
}
const pad2 = (value) => (value < 10 ? '0' + String(value) : String(value))
function dateKeyOf(ms) {
	const one = new Date(ms + BEIJING)
	return one.getUTCFullYear() + '-' + pad2(one.getUTCMonth() + 1) + '-' + pad2(one.getUTCDate())
}
const bjNow = new Date(Date.now() + BEIJING)
const AT = Date.UTC(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() - 1, 12, 0, 0)
const DAY = dateKeyOf(AT)

function writeSession(home, id, events) {
	const dir = path.join(home, 'sessions', id)
	fs.mkdirSync(dir, { recursive: true })
	const lines = [{ type: 'session', id, parentSession: null }].concat(events).map((event) => JSON.stringify(event))
	fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
}
function assistantMessage(seq, time, provider, model, inputTokens, extraData) {
	const data = {
		turn: 1, step: seq,
		message: { source: { kind: 'model', model } },
		usage: { inputTokens: inputTokens === undefined ? M : inputTokens },
	}
	if (provider !== undefined) data.message.source.provider = provider
	if (extraData !== undefined) Object.assign(data, extraData)
	return { type: 'assistant/message', seq, time, data }
}
function tierPrice(input, output) {
	const one = { input, cacheRead: 0, cacheWrite: 0, output: output === undefined ? 0 : output }
	return { tiered: false, currency: 'CNY', peak: { ...one }, offPeak: { ...one } }
}
function bookFingerprint(book) {
	const rows = []
	for (const name of Object.keys(book).sort()) {
		const one = book[name]
		const tier = (t) => [t.input, t.cacheRead, t.cacheWrite, t.output]
		rows.push([name, tier(one.peak), tier(one.offPeak), one.tiered === false ? 0 : 1, one.currency === 'USD' ? 'USD' : 'CNY', null, 0])
	}
	return 'fp5:' + JSON.stringify(rows)
}
function dayBucket(overrides) {
	return Object.assign({
		input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0,
		cost: 0, costByCurrency: {}, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
	}, overrides)
}
function ledgerOf(overrides) {
	return Object.assign({
		version: 4, updatedAt: Date.now() - 60 * 1000, frozenThroughMs: 0,
		priceFingerprint: '', unpricedBackfill: 'done', priceBookVersion: 1,
		billingFingerprint: '', formulaVersion: 1,
		entries: [], priceSnapshots: {}, repairAudit: [], days: {},
		seen: {}, sessions: {}, files: {},
	}, overrides)
}
function writeLedger(home, ledger) {
	fs.writeFileSync(path.join(home, 'dsh-status-bar', 'usage-ledger.json'), JSON.stringify(ledger))
}
const readLedger = (home) => JSON.parse(fs.readFileSync(path.join(home, 'dsh-status-bar', 'usage-ledger.json'), 'utf8'))
const oldEntry = (time, sid, provider, model, cost, ps) => ({
	t: time, sid, p: provider, m: model, k: 'offPeak',
	tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost, ps, st: 'ok',
})
const snapshot = (mult) => ({ i: 1, cr: 0, cw: 0, o: 0, mult, cur: 'CNY' })

function hit(handler, pathname, options) {
	const opts = options === undefined ? {} : options
	return new Promise((resolve, reject) => {
		const listeners = {}
		const req = {
			url: pathname,
			method: opts.method === undefined ? 'GET' : opts.method,
			headers: { host: '127.0.0.1:19387' },
			socket: { remoteAddress: '127.0.0.1' },
			on(name, fn) { listeners[name] = (listeners[name] || []).concat([fn]); return req },
			destroy() {},
		}
		let status = null
		let text = null
		const res = { writeHead(code) { status = code }, end(body) { text = body } }
		Promise.resolve(handler(req, res)).then(
			() => resolve({ status, body: text === null ? null : JSON.parse(text) }),
			reject,
		)
		if (opts.body !== undefined) (listeners.data || []).forEach((fn) => fn(opts.body))
		;(listeners.end || []).forEach((fn) => fn())
	})
}

/**
 * 载入一个新 host 实例。tierRoute 控制 /api/magpie-tier 的模拟返回值；
 * 不调用 reportTier 时，magpieSessionTiers 是空的（模拟“清缓存/新进程”）。
 */
async function loadHost(home, tag) {
	process.env.DSH_HOME = home
	globalThis.setInterval = () => 0
	const routeState = { value: { route: { tier: 'priority', tierDescription: 'priority 2x' } } }
	globalThis.fetch = async (url) => {
		const text = String(url)
		if (text.indexOf('/v1/magpie/route') !== -1) {
			return new Response(JSON.stringify(routeState.value), { status: 200, headers: { 'content-type': 'application/json' } })
		}
		return new Response(null, { status: 503 })
	}
	const mod = await import(pathToFileURL(INDEX).href + '?historical-tier=' + encodeURIComponent(tag))
	let handler = null
	mod.apply({
		logger: { info() {}, warn() {}, error() {} },
		effect: (fn) => fn(),
		sessionProjections: { register: () => () => {} },
		webServer: { register: (route) => { if (route.path === API) handler = route.handler; return () => {} } },
		credentials: undefined,
	})
	assert.ok(handler !== null, 'host 路由已注册: ' + tag)
	return {
		handler,
		routeState,
		reportTier: (session) => hit(handler, API + '/magpie-tier?session=' + encodeURIComponent(session)),
	}
}
const daily = (handler) => hit(handler, API + '/daily-usage?force=1')
const postPrices = (handler, body) => hit(handler, API + '/prices', {
	method: 'POST',
	body: JSON.stringify(body),
})
const rebuild = (handler, from, to, extra) => hit(handler, API + '/recompute-history', {
	method: 'POST',
	body: JSON.stringify(Object.assign({ mode: 'rebuild-from-logs', from, to }, extra)),
})

async function run() {
	/* ================================================================
	 * A. 旧分录快照 1×，当前档位 2×：重建仍 1×
	 * ================================================================ */
	{
		const home = tempHome('current-2x-keeps-1x')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-a', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol')])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [oldEntry(AT, 'magpie-a', 'magpie', 'work/codex/gpt-6.2-sol', 1, 's1')],
			priceSnapshots: { s1: snapshot(1) },
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
			seen: { 'magpie-a': [1] },
		}))
		const host = await loadHost(home, 'A')
		await daily(host.handler)
		await host.reportTier('magpie-a')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'A) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 1, 'A) 旧快照 1× 不受当前 2× 影响，仍 ¥1，实际 ' + after.days[DAY].cost)
		assert.equal(after.entries.find((one) => one.m === 'work/codex/gpt-6.2-sol').cost, 1, 'A) entry 金额仍 1')
		assert.notEqual(result.body.skippedDays, 1, 'A) 不应以缺档位跳过（旧分录已有快照证据）')
		console.log('A 旧快照 1× + 当前档位 2× → 重建 ¥1')
	}

	/* ================================================================
	 * B. 旧分录快照 2×，清缓存/新进程无当前档位：仍按 2×
	 * ================================================================ */
	{
		const home = tempHome('cache-cleared-keeps-2x')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-b', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol')])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [oldEntry(AT, 'magpie-b', 'magpie', 'work/codex/gpt-6.2-sol', 2, 's2')],
			priceSnapshots: { s2: snapshot(2) },
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 2, costByCurrency: { CNY: 2 } }) },
			seen: { 'magpie-b': [1] },
		}))
		const host = await loadHost(home, 'B')
		await daily(host.handler)
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'B) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 2, 'B) 无当前档位缓存时仍按旧快照 2× = ¥2，实际 ' + after.days[DAY].cost)
		console.log('B 无当前档位缓存 → 旧快照 2× 仍 ¥2')
	}

	/* ================================================================
	 * C. 同一会话 1×→2×：各自按自己的旧快照
	 * ================================================================ */
	{
		const home = tempHome('same-session')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-c', [
			assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol'),
			assistantMessage(2, AT + 60 * 60 * 1000, 'magpie', 'work/codex/gpt-6.2-sol'),
		])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [
				oldEntry(AT, 'magpie-c', 'magpie', 'work/codex/gpt-6.2-sol', 1, 'c1'),
				oldEntry(AT + 60 * 60 * 1000, 'magpie-c', 'magpie', 'work/codex/gpt-6.2-sol', 2, 'c2'),
			],
			priceSnapshots: { c1: snapshot(1), c2: snapshot(2) },
			days: { [DAY]: dayBucket({ input: 2 * M, calls: 2, cost: 3, costByCurrency: { CNY: 3 } }) },
			seen: { 'magpie-c': [1, 2] },
		}))
		const host = await loadHost(home, 'C')
		await daily(host.handler)
		await host.reportTier('magpie-c')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'C) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 3, 'C) 同会话 1×+2× = ¥3（不是当前 2× 的 ¥4），实际 ' + after.days[DAY].cost)
		const magpieEntries = after.entries.filter((one) => one.m === 'work/codex/gpt-6.2-sol')
		assert.deepEqual(magpieEntries.map((one) => one.cost), [1, 2], 'C) 两条各自按 1×/2× 快照')
		console.log('C 同会话 1×→2× → 分别 ¥1 / ¥2')
	}

	/* ================================================================
	 * D. 同日非 Magpie 记录：非 Magpie 照常重建，Magpie 保历史
	 * ================================================================ */
	{
		const home = tempHome('same-day-nonmagpie')
		const book = {
			'work/codex/gpt-6.2-sol': tierPrice(1),
			'deepseek-flash': tierPrice(1),
		}
		writeSession(home, 'magpie-d', [
			assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol'),
			assistantMessage(2, AT, 'official-api', 'deepseek-flash'),
		])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [
				oldEntry(AT, 'magpie-d', 'magpie', 'work/codex/gpt-6.2-sol', 1, 'd1'),
				oldEntry(AT, 'magpie-d', 'official-api', 'deepseek-flash', 1, 'd2'),
			],
			priceSnapshots: { d1: snapshot(1), d2: snapshot(1) },
			days: { [DAY]: dayBucket({ input: 2 * M, calls: 2, cost: 2, costByCurrency: { CNY: 2 } }) },
			seen: { 'magpie-d': [1, 2] },
		}))
		const host = await loadHost(home, 'D')
		await daily(host.handler)
		await host.reportTier('magpie-d')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'D) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 2, 'D) 非 Magpie 正常 + Magpie 历史 = ¥2，实际 ' + after.days[DAY].cost)
		const magpie = after.entries.find((one) => one.p === 'magpie')
		const official = after.entries.find((one) => one.p === 'official-api')
		assert.equal(magpie.cost, 1, 'D) Magpie 仍 ¥1')
		assert.equal(official.cost, 1, 'D) 非 Magpie 照常按当前价 ¥1')
		console.log('D 同日非 Magpie 记录：Magpie ¥1 + DeepSeek ¥1 = ¥2')
	}

	/* ================================================================
	 * E. 旧账缺档（无 ps）且有历史金额：保留原金额，不假设 2×
	 * ================================================================ */
	{
		const home = tempHome('missing-tier')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-e', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol')])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [oldEntry(AT, 'magpie-e', 'magpie', 'work/codex/gpt-6.2-sol', 1, undefined)],
			priceSnapshots: {},
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
			seen: { 'magpie-e': [1] },
		}))
		const host = await loadHost(home, 'E')
		await daily(host.handler)
		await host.reportTier('magpie-e')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'E) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 1, 'E) 缺档但历史金额 1 必须保留，实际 ' + after.days[DAY].cost)
		assert.equal(after.entries.find((one) => one.m === 'work/codex/gpt-6.2-sol').cost, 1, 'E) entry 金额保留 1')
		console.log('E 旧账缺档 → 保留原金额 ¥1（不假设当前 2×）')
	}

	/* ================================================================
	 * F. 连续重建两次：幂等、不翻倍
	 * ================================================================ */
	{
		const home = tempHome('repeat')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-f', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol')])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [oldEntry(AT, 'magpie-f', 'magpie', 'work/codex/gpt-6.2-sol', 1, 'f1')],
			priceSnapshots: { f1: snapshot(1) },
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
			seen: { 'magpie-f': [1] },
		}))
		const host = await loadHost(home, 'F')
		await daily(host.handler)
		await host.reportTier('magpie-f')
		await rebuild(host.handler, DAY, DAY)
		const once = readLedger(home)
		await rebuild(host.handler, DAY, DAY)
		const twice = readLedger(home)
		assert.equal(twice.days[DAY].cost, 1, 'F) 第二次重建仍 ¥1，实际 ' + twice.days[DAY].cost)
		assert.equal(twice.entries.filter((one) => one.p === 'magpie').length, 1, 'F) Magpie entry 不翻倍')
		assert.equal(twice.entries.find((one) => one.p === 'magpie').cost, 1, 'F) 第二次 entry 仍 1')
		assert.deepEqual(twice.days[DAY].costByCurrency, once.days[DAY].costByCurrency, 'F) 两次重建币种合计一致')
		console.log('F 重建两次：cost/entry/币种合计稳定')
	}

	/* ================================================================
	 * G. 日志事件自带真实档位：旧账无分录时按事件档位，不按当前 2×
	 * ================================================================ */
	{
		const home = tempHome('event-tier')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-g', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol', M, { serviceTier: 'standard' })])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [],
			priceSnapshots: {},
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
			seen: { 'magpie-g': [1] },
		}))
		const host = await loadHost(home, 'G')
		await daily(host.handler)
		await host.reportTier('magpie-g')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'G) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 1, 'G) 事件 standard 档位按 1×，实际 ' + after.days[DAY].cost)
		console.log('G 事件自带 standard 档位 → 1×，不被当前 2× 覆盖')
	}

	/* ================================================================
	 * H. 主动重定价仍生效：旧倍率 1× 保留，但显式 prices 换成 ¥3/M
	 * ================================================================ */
	{
		const home = tempHome('reprice')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-h', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol')])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [oldEntry(AT, 'magpie-h', 'magpie', 'work/codex/gpt-6.2-sol', 1, 'h1')],
			priceSnapshots: { h1: snapshot(1) },
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
			seen: { 'magpie-h': [1] },
		}))
		const host = await loadHost(home, 'H')
		await daily(host.handler)
		await host.reportTier('magpie-h')
		const result = await rebuild(host.handler, DAY, DAY, { prices: { 'work/codex/gpt-6.2-sol': tierPrice(3) } })
		assert.equal(result.status, 200, 'H) 主动重定价 rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 3, 'H) 新价 3 × 历史 1× = ¥3（不是 6，也不是旧价 1）')
		console.log('H 主动重定价：新价 ¥3/M × 历史 1× = ¥3')
	}

	/* ================================================================
	 * I. 没有 platform-fees.json 的旧安装：仍按旧分录快照 2× 重建
	 * ================================================================ */
	{
		const home = tempHomeNoFees('legacy-nofees')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-i', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol')])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [oldEntry(AT, 'magpie-i', 'magpie', 'work/codex/gpt-6.2-sol', 2, 'i1')],
			priceSnapshots: { i1: snapshot(2) },
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 2, costByCurrency: { CNY: 2 } }) },
			seen: { 'magpie-i': [1] },
		}))
		const host = await loadHost(home, 'I')
		await daily(host.handler)
		await host.reportTier('magpie-i')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'I) 无 platform-fees 的 rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 2, 'I) 无 platform-fees 快照时旧分录 2× 仍应 ¥2，实际 ' + after.days[DAY].cost)
		console.log('I 无 platform-fees 旧安装 → 旧快照 2× 仍 ¥2')
	}

	/* ================================================================
	 * J. 空串字段在前、后续字段有真实档位：不能因空串停止找字段
	 * ================================================================ */
	{
		const home = tempHome('empty-tier')
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		writeSession(home, 'magpie-j', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol', M, { tier: '', serviceTier: 'priority' })])
		writeLedger(home, ledgerOf({
			priceFingerprint: bookFingerprint(book),
			entries: [],
			priceSnapshots: {},
			days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 0, costByCurrency: {} }) },
			seen: { 'magpie-j': [1] },
		}))
		const host = await loadHost(home, 'J')
		await daily(host.handler)
		host.routeState.value = { route: { tier: 'standard' } }
		await host.reportTier('magpie-j')
		const result = await rebuild(host.handler, DAY, DAY)
		assert.equal(result.status, 200, 'J) rebuild 200')
		const after = readLedger(home)
		assert.equal(after.days[DAY].cost, 2, 'J) tier 为空串时应继续读 serviceTier=priority，按 2× = ¥2，实际 ' + after.days[DAY].cost)
		console.log('J 空串 tier 后继续读 serviceTier=priority → ¥2')
	}

	/* ================================================================
	 * K. 3.1.1 host S2：事件自带档位接入日常采集与欠账结算
	 *    （不调用 /api/magpie-tier；重启/新进程会话缓存为空）
	 * ================================================================ */
	{
		const book = { 'work/codex/gpt-6.2-sol': tierPrice(1) }
		/* K1：价目已上报 → daily 直接按事件 priority 2× 计价 */
		const home = tempHome('daily-event-tier')
		writeSession(home, 'magpie-k1', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol', M, { serviceTier: 'priority' })])
		writeLedger(home, ledgerOf({ priceFingerprint: '', entries: [], priceSnapshots: {}, days: {}, seen: {}, sessions: {}, files: {} }))
		const host = await loadHost(home, 'K1')
		const priced = await postPrices(host.handler, { models: book, platformFees: {} })
		assert.equal(priced.status, 200, 'K1) 上报价目 200')
		const dailyResult = await daily(host.handler)
		assert.equal(dailyResult.status, 200, 'K1) daily 200')
		const afterDaily = readLedger(home)
		assert.equal(afterDaily.days[DAY].cost, 2, 'K1) daily 采集按事件 serviceTier=priority 记 2× = ¥2，实际 ' + afterDaily.days[DAY].cost)
		const dailyEntry = afterDaily.entries.find((one) => one.m === 'work/codex/gpt-6.2-sol')
		assert.ok(dailyEntry !== undefined && dailyEntry.st === 'ok', 'K1) daily 分录已定价')
		assert.equal(dailyEntry.cost, 2, 'K1) daily 分录金额 ¥2')

		/* K2：先 daily（无价）记欠账并存下档位证据 → 上报价目后结算仍按 2× */
		const home2 = tempHome('settle-event-tier')
		writeSession(home2, 'magpie-k2', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol', M, { serviceTier: 'priority' })])
		writeLedger(home2, ledgerOf({ priceFingerprint: '', entries: [], priceSnapshots: {}, days: {}, seen: {}, sessions: {}, files: {} }))
		const host2 = await loadHost(home2, 'K2')
		const before = await daily(host2.handler)
		assert.equal(before.status, 200, 'K2) daily 200')
		const unpaid = readLedger(home2).entries.find((one) => one.m === 'work/codex/gpt-6.2-sol')
		assert.ok(unpaid !== undefined && unpaid.st === 'unpriced', 'K2) 无价时记欠账')
		assert.ok(unpaid.ti !== undefined && unpaid.ti.tier === 'priority', 'K2) 欠账分录保存事件档位证据 ti.tier=priority')
		const settled = await postPrices(host2.handler, { models: book, platformFees: {} })
		assert.equal(settled.status, 200, 'K2) 上报价目 200')
		assert.equal(settled.body.settled.entries, 1, 'K2) 结算 1 条欠账')
		const afterSettle = readLedger(home2)
		assert.equal(afterSettle.days[DAY].cost, 2, 'K2) 欠账按事件 priority 2× 结算 = ¥2，实际 ' + afterSettle.days[DAY].cost)
		assert.equal(afterSettle.entries.find((one) => one.m === 'work/codex/gpt-6.2-sol').cost, 2, 'K2) 分录金额 ¥2')

		/* L：档位字段收敛（3.1.1 host C1）：不再从 data.meta / data.request 等无依据位置猜 tier */
		const home3 = tempHome('tier-field-converge')
		writeSession(home3, 'magpie-l', [assistantMessage(1, AT, 'magpie', 'work/codex/gpt-6.2-sol', M, {
			meta: { tier: 'priority' },
			request: { tier: 'priority' },
		})])
		writeLedger(home3, ledgerOf({ priceFingerprint: '', entries: [], priceSnapshots: {}, days: {}, seen: {}, sessions: {}, files: {} }))
		const host3 = await loadHost(home3, 'L')
		await postPrices(host3.handler, { models: book, platformFees: {} })
		await daily(host3.handler)
		const afterL = readLedger(home3)
		assert.equal(afterL.days[DAY].cost, 1, 'L) meta/request 的 tier 猜测已去掉：无 serviceTier/tier 时按 1× = ¥1，实际 ' + afterL.days[DAY].cost)
		console.log('K 事件自带 priority 档位：daily 采集与欠账结算都按 2×（无需 /api/magpie-tier）')
		console.log('L 档位字段收敛：只认 serviceTier/tier 等有证据字段，meta/request 的 tier 不再误判')
	}

	console.log('\nHISTORICAL TIER CHECKS PASSED')
}

run().catch((error) => {
	console.error('HISTORICAL TIER CHECKS FAILED:', error && error.stack ? error.stack : error)
	process.exitCode = 1
}).finally(() => {
	for (const home of HOMES) {
		try { fs.rmSync(home, { recursive: true, force: true }) } catch (error) { /* best effort */ }
	}
})
