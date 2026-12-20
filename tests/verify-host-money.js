/**
 * host 3.1.1 计费回归（task-6）：
 *   A. 重启预热先恢复 ledger.billingFingerprint 里的完整价目，再结算欠账；
 *      不能拿可能滞后的 priceFingerprint 当当前价目。
 *   B. 只有 priceFingerprint、无法恢复自定义价目时，欠账先保持未定价，等客户端上报。
 *   C. 新安装没有台账时仍按内置参考价工作。
 *   D. 欠账补上 USD 价后按最终计价价格的币种记入 costByCurrency，日志不混币。
 *   E. 平台选择精确唯一优先，alpha-pro 不应被 alpha 的子串拖成歧义。
 *   F. 空价（null）与明确 0 的指纹不同，且旧 fp4 指纹仍能解析。
 *   G. 写盘失败时价目/指纹回滚，下一次同价上报仍能重试落盘（不重复涨版本）。
 *
 * 全程只用临时 DSH_HOME，不碰真实账单。
 * 用法：node tests/verify-host-money.js
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { pathToFileURL } = require('node:url');
const hostLib = require('./_host-lib.js');

const ROOT = path.join(__dirname, '..');
const INDEX = path.join(ROOT, 'lib', 'index.js');
const LIB = path.join(ROOT, 'lib');
const API = '/dsh-desktop-statusbar/api';
const M = 1000000;
const HOMES = [];
const TMP = path.join(__dirname, '.dsh-test-home-host-money-lib');

const tempHome = (name) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-host-money-' + name + '-'));
	HOMES.push(dir);
	return dir;
};
const freshHome = (name) => {
	const home = tempHome(name);
	fs.mkdirSync(path.join(home, 'dsh-status-bar'), { recursive: true });
	fs.mkdirSync(path.join(home, 'sessions'), { recursive: true });
	return home;
};
const pad2 = (value) => (value < 10 ? '0' + String(value) : String(value));
/** 台账日期用**本地日历**（与 localDateKey 一致）。 */
function localDayKey(ms) {
	const one = new Date(ms);
	return one.getFullYear() + '-' + pad2(one.getMonth() + 1) + '-' + pad2(one.getDate());
}
/** 北京时间某天某点 → epoch ms（月份从 0 起）。 */
function beijingStamp(y, m, d, hour) {
	return Date.UTC(y, m, d, hour - 8, 0, 0);
}
const bjNow = new Date(Date.now() + 8 * 3600 * 1000);
const AT = beijingStamp(bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() - 1, 20);
const DAY = localDayKey(AT);

function writeSessionLog(home, id, events) {
	const dir = path.join(home, 'sessions', id);
	fs.mkdirSync(dir, { recursive: true });
	const text = events.map((one) => JSON.stringify(one)).join('\n') + '\n';
	fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(text, 'utf8')));
	return dir;
}
function usageEvent(seq, model, provider, input, output) {
	return {
		type: 'assistant/message', seq: seq, time: AT,
		data: {
			turn: 1, step: seq,
			message: { source: { kind: 'model', provider: provider, model: model } },
			usage: {
				inputTokens: input === undefined ? 0 : input,
				cacheReadTokens: 0,
				cacheWriteTokens: 0,
				outputTokens: output === undefined ? 0 : output,
			},
		},
	};
}
function tier(input, output) {
	return { input: input, cacheRead: 0, cacheWrite: 0, output: output };
}
function bookOf(map) {
	const out = {};
	for (const name of Object.keys(map)) out[name] = { tiered: false, currency: map[name].currency || 'CNY', peak: tier(map[name].input, map[name].output), offPeak: tier(map[name].input, map[name].output) };
	return out;
}
/** 与 host fingerprintOf 同格式（本测试只用数字格）。 */
function fpOf(book) {
	const rows = Object.keys(book).sort().map((name) => {
		const one = book[name];
		const t = (value) => [value.input, value.cacheRead, value.cacheWrite, value.output];
		return [name, t(one.peak), t(one.offPeak), one.tiered === false ? 0 : 1,
			one.currency === 'USD' ? 'USD' : 'CNY', null, one.feeConfigured === true ? 1 : 0];
	});
	return 'fp5:' + JSON.stringify(rows);
}
const billingFpOf = (book) => fpOf(book) + '|relay:[]|pf:legacy';

function ledgerOf(extra) {
	return Object.assign({
		version: 4,
		updatedAt: Date.now() - 60 * 1000,
		frozenThroughMs: 0,
		priceFingerprint: '',
		unpricedBackfill: 'done',
		priceBookVersion: 0,
		billingFingerprint: '',
		formulaVersion: 1,
		entries: [],
		priceSnapshots: {},
		repairAudit: [],
		days: {},
		seen: {},
		sessions: {},
		files: {},
	}, extra);
}
const ledgerFile = (home) => path.join(home, 'dsh-status-bar', 'usage-ledger.json');
const writeLedgerFile = (home, ledger) => fs.writeFileSync(ledgerFile(home), JSON.stringify(ledger), 'utf8');
const readLedgerFile = (home) => JSON.parse(fs.readFileSync(ledgerFile(home), 'utf8'));

function hit(handler, pathname, options) {
	const opts = options === undefined ? {} : options;
	return new Promise((resolve, reject) => {
		let status = null;
		let body = null;
		const res = { writeHead: (code) => { status = code; }, end: (text) => { body = text; } };
		const listeners = {};
		const req = {
			url: pathname,
			method: opts.method === undefined ? 'GET' : opts.method,
			headers: { host: '127.0.0.1:19387' },
			socket: { remoteAddress: '127.0.0.1' },
			on: (name, fn) => { listeners[name] = (listeners[name] || []).concat([fn]); return req; },
			destroy: () => {},
		};
		const pending = Promise.resolve(handler(req, res));
		if (opts.body !== undefined) (listeners.data || []).forEach((fn) => fn(opts.body));
		(listeners.end || []).forEach((fn) => fn());
		pending.then(
			() => resolve({ status: status, body: body === null ? null : JSON.parse(body) }),
			(reject),
		);
	});
}

async function loadHost(home, tag, logger) {
	process.env.DSH_HOME = home;
	const mod = await import(pathToFileURL(INDEX).href + '?host-money=' + encodeURIComponent(tag));
	let handler = null;
	const realFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 503 });
	try {
		mod.apply({
			logger: { info: (message) => { if (logger !== undefined) logger.push(message); } },
			effect: (fn) => fn(),
			sessionProjections: { register: () => () => {} },
			webServer: { register: (route) => { if (route.path === API) handler = route.handler; return () => {}; } },
			credentials: undefined,
		});
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.ok(handler !== null, 'host 路由已注册: ' + tag);
	return handler;
}
const daily = (handler) => hit(handler, API + '/daily-usage?force=1');
const postPrices = (handler, body) => hit(handler, API + '/prices', { method: 'POST', body: JSON.stringify(body) });

async function main() {
	/* ================================================================
	 * A. 重启预热：恢复 billingFingerprint 的完整价目，不用滞后的 priceFingerprint
	 * ================================================================ */
	const homeA = freshHome('restore');
	const latestA = bookOf({ 'alpha-x': { input: 4, output: 5 } });
	const staleA = bookOf({ 'alpha-x': { input: 1, output: 1 } });
	writeLedgerFile(homeA, ledgerOf({
		priceFingerprint: fpOf(staleA),
		billingFingerprint: billingFpOf(latestA),
		priceBookVersion: 7,
		entries: [{
			t: AT, sid: 'legacy-a', p: 'plain-provider', m: 'alpha-x', k: 'offPeak',
			tok: { i: M, cr: 0, cw: 0, o: M }, cur: null, pv: 0, fv: 1, cost: null, st: 'unpriced',
		}],
		days: {
			[DAY]: { input: M, cacheRead: 0, cacheWrite: 0, output: M, calls: 1, cost: 0, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, costByCurrency: {} },
		},
	}));
	const handlerA = await loadHost(homeA, 'restore');
	await daily(handlerA);
	const ledgerA = readLedgerFile(homeA);
	assert.equal(ledgerA.days[DAY].cost, 9, 'A) 启动预热按最近提交的价目结算（4+5），而不是滞后的 1+1，实际 ' + ledgerA.days[DAY].cost);
	const entryA = ledgerA.entries.find((one) => one.m === 'alpha-x');
	assert.ok(entryA !== undefined && entryA.st === 'ok', 'A) 欠账已结算');
	assert.equal(entryA.cur, 'CNY', 'A) 结算币种记 CNY');
	assert.equal(ledgerA.priceFingerprint, fpOf(latestA), 'A) 恢复后 priceFingerprint 跟最近提交的价目一致');
	const sameA = await postPrices(handlerA, { models: latestA });
	assert.equal(sameA.body.changed, false, 'A) 重启后同价目重报不算变更');
	assert.equal(readLedgerFile(homeA).priceBookVersion, 7, 'A) 重启同价目不涨 priceBookVersion');
	console.log('A 启动恢复价目：欠账按 4+5=¥9 结算（不是滞后指纹的 ¥2），同价目重报不涨版本');

	/* ================================================================
	 * B. 只有滞后的 priceFingerprint、无法恢复 → 先挂未定价
	 * ================================================================ */
	const homeB = freshHome('unknown');
	const customB = bookOf({ 'alpha-x': { input: 4, output: 5 } });
	writeLedgerFile(homeB, ledgerOf({
		priceFingerprint: fpOf(customB),
		billingFingerprint: '',
		priceBookVersion: 3,
		entries: [{
			t: AT, sid: 'legacy-b', p: 'plain-provider', m: 'alpha-x', k: 'offPeak',
			tok: { i: M, cr: 0, cw: 0, o: M }, cur: null, pv: 0, fv: 1, cost: null, st: 'unpriced',
		}],
		days: {
			[DAY]: { input: M, cacheRead: 0, cacheWrite: 0, output: M, calls: 1, cost: 0, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, costByCurrency: {} },
		},
	}));
	const handlerB = await loadHost(homeB, 'unknown');
	await daily(handlerB);
	const ledgerB = readLedgerFile(homeB);
	assert.equal(ledgerB.days[DAY].cost, 0, 'B) 无法恢复自定义价目时不拿内置价结算');
	assert.equal(ledgerB.entries.find((one) => one.m === 'alpha-x').st, 'unpriced', 'B) 欠账先保持未定价');
	const settledB = await postPrices(handlerB, { models: customB });
	assert.equal(settledB.status, 200, 'B) 客户端上报价目 200');
	assert.equal(settledB.body.settled.entries, 1, 'B) 上报后结算欠账');
	assert.equal(settledB.body.settled.amount, 9, 'B) 按客户端价目结算 ¥9');
	assert.equal(readLedgerFile(homeB).days[DAY].cost, 9, 'B) 结算后日成本 ¥9');
	console.log('B 无法恢复：启动先挂未定价（¥0），客户端上报后按 ¥9 结算');

	/* ================================================================
	 * C. 新安装：没有台账时内置参考价仍然可用
	 * ================================================================ */
	const homeC = freshHome('fresh');
	writeSessionLog(homeC, 'fresh-session', [usageEvent(1, 'deepseek-flash', 'plain-provider', M, 0)]);
	const handlerC = await loadHost(homeC, 'fresh');
	const fresh = await daily(handlerC);
	assert.equal(fresh.status, 200, 'C) 新安装 daily-usage 200');
	const dayC = fresh.body.days.find((one) => one.date === DAY);
	assert.ok(dayC !== undefined, 'C) 新安装有日桶');
	assert.equal(dayC.cost, 1, 'C) 新安装仍按内置 deepseek-flash 空闲价 ¥1/1M，实际 ' + dayC.cost);
	console.log('C 新安装：内置价未被破坏（deepseek-flash 1M = ¥1）');

	/* ================================================================
	 * D. 欠账补 USD 价：按最终价格币种记账，日志不混币
	 * ================================================================ */
	const homeD = freshHome('currency');
	writeSessionLog(homeD, 'cny-session', [usageEvent(1, 'alpha-cny', 'plain-provider', M, 0)]);
	writeSessionLog(homeD, 'usd-session', [usageEvent(1, 'alpha-usd', 'plain-provider', M, M)]);
	const logsD = [];
	const handlerD = await loadHost(homeD, 'currency', logsD);
	await daily(handlerD);
	const beforeD = readLedgerFile(homeD);
	assert.equal(beforeD.entries.filter((one) => one.st === 'unpriced').length, 2, 'D) 前置：两笔欠账');
	const usdBookD = {
		'alpha-cny': { tiered: false, currency: 'CNY', peak: tier(2, 0), offPeak: tier(2, 0) },
		'alpha-usd': { tiered: false, currency: 'USD', peak: tier(5, 5), offPeak: tier(5, 5) },
	};
	const postedD = await postPrices(handlerD, { models: usdBookD });
	assert.equal(postedD.status, 200, 'D) 价格上报 200');
	assert.equal(postedD.body.settled.entries, 2, 'D) 两笔欠账都结算');
	assert.equal(postedD.body.settled.amount, 12, 'D) 金额总数 2+10');
	const afterD = readLedgerFile(homeD);
	assert.deepEqual(afterD.days[DAY].costByCurrency, { CNY: 2, USD: 10 }, 'D) 分币种桶按最终价目币种记录，实际 ' + JSON.stringify(afterD.days[DAY].costByCurrency));
	const entryUsd = afterD.entries.find((one) => one.m === 'alpha-usd');
	assert.equal(entryUsd.cur, 'USD', 'D) USD 欠账结算后 cur=USD');
	assert.ok(logsD.some((line) => line.includes('结算欠账 2 项') && line.includes('¥2 + $10')), 'D) 结算日志按币种分开：' + logsD.join(' | '));
	assert.equal(logsD.some((line) => line.includes('补记 ¥12')), false, 'D) 日志不得把 USD 并进 ¥ 合计');
	console.log('D 欠账补 USD：costByCurrency={CNY:2,USD:10}，日志 ¥2 + $10 不混币');

	/* ================================================================
	 * E. 平台精确唯一优先：alpha / alpha-pro
	 * ================================================================ */
	const homeE = freshHome('platform');
	const handlerE = await loadHost(homeE, 'platform');
	await daily(handlerE);
	const postedE = await postPrices(handlerE, {
		models: { shared: { tiered: false, currency: 'CNY', peak: tier(1, 0), offPeak: tier(1, 0) } },
		platformFees: { alpha: { shared: 2 }, 'alpha-pro': { shared: 3 } },
	});
	assert.equal(postedE.status, 200, 'E) 平台倍率上报 200');
	writeSessionLog(homeE, 'alpha-session', [usageEvent(1, 'shared', 'alpha', M, 0)]);
	writeSessionLog(homeE, 'alpha-pro-session', [usageEvent(1, 'shared', 'alpha-pro', M, 0)]);
	writeSessionLog(homeE, 'remote-alpha-session', [usageEvent(1, 'shared', 'remote-alpha', M, 0)]);
	const dayE = (await daily(handlerE)).body.days.find((one) => one.date === DAY);
	assert.ok(dayE !== undefined, 'E) 平台用例有日桶');
	assert.equal(dayE.cost, 2 + 3 + 2, 'E) alpha=2、alpha-pro=3、remote-alpha=2 合计 7（alpha-pro 不得被 alpha 子串拖成 1），实际 ' + dayE.cost);
	const entriesE = readLedgerFile(homeE).entries;
	assert.equal(entriesE.find((one) => one.p === 'alpha-pro').cost, 3, 'E) alpha-pro 精确命中 3 倍');
	assert.equal(entriesE.find((one) => one.p === 'alpha').cost, 2, 'E) alpha 精确命中 2 倍');
	console.log('E 平台选择：alpha=2、alpha-pro=3、remote-alpha=2（精确优先）');

	/* ================================================================
	 * H. Qwen4-Max 现有 Host 计费：10 / 0.5 / 20 / 30，无缓存写入不加钱
	 * ================================================================ */
	const homeH = freshHome('qwen4max');
	const handlerH = await loadHost(homeH, 'qwen4max');
	await daily(handlerH);
	const qwenBookH = {
		'qwen4-max': {
			tiered: false, currency: 'CNY',
			peak: { input: 10, cacheRead: 0.5, cacheWrite: 20, output: 30 },
			offPeak: { input: 10, cacheRead: 0.5, cacheWrite: 20, output: 30 },
		},
	};
	assert.equal((await postPrices(handlerH, { models: qwenBookH })).status, 200, 'H) Qwen4-Max 价目上报 200');
	/* DSH 的核心口径是 inputTokens=未命中输入、cacheReadTokens=命中、cacheWriteTokens=写入；
	   普通调用没有 cacheWriteTokens 字段，按 0 处理。 */
	writeSessionLog(homeH, 'qwen4max-session', [{
		type: 'assistant/message', seq: 1, time: AT,
		data: {
			turn: 1, step: 1,
			message: { source: { kind: 'model', provider: 'official-api', model: 'qwen4-max' } },
			usage: { inputTokens: 1000, cacheReadTokens: 2000, outputTokens: 1000 },
		},
	}]);
	const dayH = (await daily(handlerH)).body.days.find((one) => one.date === DAY);
	assert.ok(dayH !== undefined, 'H) Qwen4-Max 有日桶');
	assert.equal(Number(dayH.cost.toFixed(6)), 0.041, 'H) 1000 未命中 ×10 + 2000 命中 ×0.5 + 1000 输出 ×30 = ¥0.041，实际 ' + dayH.cost);
	const qwenEntryH = readLedgerFile(homeH).entries.find((one) => one.m === 'qwen4-max');
	assert.ok(qwenEntryH !== undefined && qwenEntryH.st === 'ok', 'H) Qwen4-Max 按当前价格库计价');
	assert.equal(Number(qwenEntryH.cost.toFixed(6)), 0.041, 'H) 分录金额同为 ¥0.041');
	console.log('H Qwen4-Max：10/0.5/20/30，1000 miss + 2000 hit + 1000 out = ¥0.041（无 cacheWrite 不收费）');

	/* ================================================================
	 * F. 空价 null 与明确 0 指纹不同；旧 fp4 仍可解析
	 * ================================================================ */
	process.env.DSH_HOME = freshHome('fingerprint');
	const hostSource = hostLib.prepare(TMP, ['sanitizePriceBook', 'fingerprintOf', 'parseFingerprint']);
	const host = await hostLib.loadHost(hostSource, 'fingerprint');
	const blankBook = host.sanitizePriceBook({
		x: { tiered: false, peak: { input: null, cacheRead: null, cacheWrite: null, output: null }, offPeak: { input: null, cacheRead: null, cacheWrite: null, output: null } },
	});
	const zeroBook = host.sanitizePriceBook({
		x: { tiered: false, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
	});
	assert.ok(blankBook !== null && zeroBook !== null, 'F) 两个价格库都能被 sanitize 收下');
	assert.notEqual(host.fingerprintOf(blankBook), host.fingerprintOf(zeroBook), 'F) 空价与明确 0 的指纹必须不同');
	assert.equal(host.fingerprintOf(host.parseFingerprint(host.fingerprintOf(blankBook))), host.fingerprintOf(blankBook), 'F) 空价指纹可往返');
	const legacyFp = 'fp4:[["x",[0,0,0,0],[0,0,0,0],1,"CNY",null,0]]';
	assert.ok(host.parseFingerprint(legacyFp) !== null, 'F) 旧 fp4 指纹仍能解析');
	assert.ok(host.fingerprintOf(blankBook).startsWith('fp5:'), 'F) 新指纹带 fp5 版本标记');
	assert.equal(host.fingerprintOf(host.parseFingerprint(legacyFp)), 'fp5:' + legacyFp.slice(4), 'F) 旧 fp4 解析后按 fp5 重算');
	hostLib.cleanup(TMP);
	console.log('F 指纹：null 与 0 不同；空价可往返；新指纹 fp5、旧 fp4 只读兼容');

	/* ================================================================
	 * G. 写盘失败回滚：同一份新价目重报仍可落盘
	 * ================================================================ */
	const homeG = freshHome('writefail');
	const initialG = bookOf({ 'alpha-x': { input: 1, output: 0 } });
	const changedG = bookOf({ 'alpha-x': { input: 2, output: 0 } });
	writeLedgerFile(homeG, ledgerOf({
		priceFingerprint: fpOf(initialG),
		billingFingerprint: billingFpOf(initialG),
		priceBookVersion: 5,
	}));
	process.env.DSH_HOME = homeG;
	const failingSource = hostLib.prepare(TMP + '-fail', ['sanitizePriceBook']);
	let failingCode = fs.readFileSync(failingSource, 'utf8');
	const marker = 'function writeLedger(ledger) {';
	assert.ok(failingCode.includes(marker), 'G) 找到 writeLedger');
	failingCode = failingCode.replace(marker, marker + '\n  if (globalThis.__DSB_FAIL_LEDGER_WRITE__ === true) return false;');
	fs.writeFileSync(failingSource, failingCode, 'utf8');
	let handlerG = null;
	const realFetchG = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 503 });
	try {
		const modG = await import(pathToFileURL(failingSource).href + '?host-money=writefail');
		modG.apply({
			logger: { info: () => {} },
			effect: (fn) => fn(),
			sessionProjections: { register: () => () => {} },
			webServer: { register: (route) => { if (route.path === API) handlerG = route.handler; return () => {}; } },
			credentials: undefined,
		});
	} finally {
		globalThis.fetch = realFetchG;
	}
	assert.ok(handlerG !== null, 'G) 失败注入 host 路由已注册');
	await daily(handlerG);
	globalThis.__DSB_FAIL_LEDGER_WRITE__ = true;
	const failedG = await postPrices(handlerG, { models: changedG });
	assert.equal(failedG.status, 500, 'G) 写盘失败返回 500');
	assert.equal(failedG.body.reason, 'ledger-write-failed', 'G) 失败原因明确');
	assert.equal(readLedgerFile(homeG).priceBookVersion, 5, 'G) 写盘失败后台账版本不变');
	globalThis.__DSB_FAIL_LEDGER_WRITE__ = false;
	/* 内存价目也必须回滚：失败后新用量仍按旧价（1），不能按没落盘的新价（2） */
	writeSessionLog(homeG, 'after-fail', [usageEvent(1, 'alpha-x', 'plain-provider', M, 0)]);
	const dayAfterFail = (await daily(handlerG)).body.days.find((one) => one.date === DAY);
	assert.equal(dayAfterFail.cost, 1, 'G) 写盘失败后新用量仍按旧价 ¥1，实际 ' + dayAfterFail.cost);
	const retriedG = await postPrices(handlerG, { models: changedG });
	assert.equal(retriedG.status, 200, 'G) 修复写盘后重试 200');
	assert.equal(retriedG.body.changed, true, 'G) 重试仍判为变更（内存指纹已回滚）');
	assert.equal(readLedgerFile(homeG).priceBookVersion, 6, 'G) 重试成功只涨一次版本');
	assert.equal(readLedgerFile(homeG).billingFingerprint, billingFpOf(changedG), 'G) 重试落盘的是新价目指纹');
	hostLib.cleanup(TMP + '-fail');
	console.log('G 写盘失败：返回 500、版本不动；恢复后同价重试 changed=true 且只涨一次');

	/* ================================================================
	 * H. 3.1.0 旧 fp4 指纹（null 被写成 0）：判不确定，不按 0 元结算、不假涨版本
	 * ================================================================ */
	const legacyHome = freshHome('legacy-fp4');
	writeSessionLog(legacyHome, 'legacy-fp4-session', [usageEvent(1, 'alpha-model', 'plain-provider', M, 0)]);
	const legacyFp4 = 'fp4:[["alpha-model",[0,0,0,0],[0,0,0,0],1,"CNY",null,0]]';
	writeLedgerFile(legacyHome, ledgerOf({
		priceFingerprint: legacyFp4,
		billingFingerprint: legacyFp4 + '|relay:[]|pf:legacy',
		priceBookVersion: 3,
	}));
	const legacyHandler = await loadHost(legacyHome, 'legacy-fp4');
	await daily(legacyHandler);
	const legacyLedger = readLedgerFile(legacyHome);
	const legacyEntry = legacyLedger.entries.find((one) => one.m === 'alpha-model');
	assert.ok(legacyEntry !== undefined, 'H) 旧 fp4 场景有 alpha-model 分录');
	assert.equal(legacyEntry.st, 'unpriced', 'H) 旧 fp4 全 0 条目不得按 0 元结算：保持 unpriced');
	assert.equal(legacyLedger.days[DAY].cost, 0, 'H) 旧 fp4：日成本仍 0（没有 0 元 ok 结算）');
	assert.equal(legacyLedger.priceBookVersion, 3, 'H) 旧 fp4 不假涨 priceBookVersion');
	const nullBookH = {
		'alpha-model': {
			tiered: false, currency: 'CNY',
			peak: { input: null, cacheRead: null, cacheWrite: null, output: null },
			offPeak: { input: null, cacheRead: null, cacheWrite: null, output: null },
		},
	};
	const legacyPosted = await postPrices(legacyHandler, { models: nullBookH });
	assert.equal(legacyPosted.status, 200, 'H) 客户端 null 价目上报 200');
	assert.equal(legacyPosted.body.changed, false, 'H) 旧 fp4 之后客户端同价重报 changed=false（不是 0 价变更加 1）');
	assert.equal(readLedgerFile(legacyHome).priceBookVersion, 3, 'H) 同价重报 priceBookVersion 仍为 3（不假涨）');
	assert.ok(readLedgerFile(legacyHome).billingFingerprint.startsWith('fp5:'), 'H) 上报后 billingFingerprint 更新为 fp5');
	console.log('H 旧 fp4 样本：判不确定等客户端上报，不按 0 元结算，priceBookVersion 不假涨');

	/* ================================================================
	 * I. 缺 platform-fees.json 快照：pf 段对不上 → unknown，不按 1× 永久结算
	 * ================================================================ */
	const pfHome = freshHome('pf-missing');
	const sharedBook = bookOf({ shared: { input: 1, output: 0 } });
	writeSessionLog(pfHome, 'pf-missing-session', [usageEvent(1, 'shared', 'alpha', M, 0)]);
	writeLedgerFile(pfHome, ledgerOf({
		priceFingerprint: fpOf(sharedBook),
		billingFingerprint: fpOf(sharedBook) + '|relay:[]|pf:' + JSON.stringify([['alpha', [['shared', 2]]]]),
		priceBookVersion: 5,
	}));
	const pfHandler = await loadHost(pfHome, 'pf-missing');
	await daily(pfHandler);
	const pfLedger = readLedgerFile(pfHome);
	const pfEntry = pfLedger.entries.find((one) => one.m === 'shared');
	assert.ok(pfEntry !== undefined, 'I) 缺 platform-fees 场景有 shared 分录');
	assert.equal(pfEntry.st, 'unpriced', 'I) 缺 platform-fees 快照 → 先保持 unpriced，不按 1× 结算');
	assert.equal(pfLedger.days[DAY].cost, 0, 'I) 缺 platform-fees 快照 → 日成本仍 0（没有按 1× 永久结算）');
	const postedI = await postPrices(pfHandler, { models: sharedBook, platformFees: { alpha: { shared: 2 } } });
	assert.equal(postedI.status, 200, 'I) 客户端补报价目 + platformFees 200');
	assert.equal(postedI.body.settled.entries, 1, 'I) 补报后结算该欠账');
	assert.equal(readLedgerFile(pfHome).days[DAY].cost, 2, 'I) 补报后按平台倍率 2× 结算（1× 永久结算是 bug）');
	assert.equal(readLedgerFile(pfHome).priceBookVersion, 5, 'I) 恢复路径不涨 priceBookVersion');
	console.log('I 缺 platform-fees 快照：判 unknown 跳过结算，客户端上报后按 2× 结算');

	console.log('\nHOST MONEY CHECKS PASSED');
}

main().catch((error) => {
	console.error('HOST MONEY CHECKS FAILED:', error && error.stack ? error.stack : error);
	process.exitCode = 1;
}).finally(() => {
	for (const home of HOMES) {
		try { fs.rmSync(home, { recursive: true, force: true }); } catch (error) { /* best effort */ }
	}
	try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (error) { /* best effort */ }
	try { fs.rmSync(TMP + '-fail', { recursive: true, force: true }); } catch (error) { /* best effort */ }
});
