/*
 * 台账精简回归（终审三项必须修 + 四项建议修）。
 *
 * A. 旧欠账 feeMultiplier=0.3 一路保留到结算：settled.amount=3、day.cost=3（不是 10）。
 * B. 手动 pv 重算指定 USD 价目：day.costByCurrency={USD:4}（不是 {CNY:4}），day.cost=4。
 * C. 手动 rebuild-from-logs 指定 USD 价目：day.costByCurrency={USD:4}，day.cost=4。
 * D. settleUnpriced 不分新老：旧欠账(t≤frozen) 配价也自动结算；新欠账(t>frozen) 同样补一次。
 * E. seen 非空但缺 seq：entries 指纹兜底防重收；seen 完整时同秒同 token 的新事件仍要记。
 * F. day.unpriced 与 day.unpricedByProvider 同笔重复：迁移去重成 1 条/1M，补价只结算一次。
 * G. 旧日无 costByCurrency：新用量后桶按 day.cost 初始化对齐（11 而不是 1）。
 * H. >365 天欠账不被 prune 丢掉：旧欠账配价也自动结算，新欠账补价同样能结算。
 *
 * Run: node tests/verify-ledger-simplify-fixes.js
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

function pad2(value) {
  return value < 10 ? '0' + String(value) : String(value)
}

function dateKeyOf(ms) {
  const one = new Date(ms)
  return one.getFullYear() + '-' + pad2(one.getMonth() + 1) + '-' + pad2(one.getDate())
}

function tempHome(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-simplify-fixes-' + name + '-'))
}

function writeProfile(home) {
  const dir = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai # simplify fixes fixture',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      official-api:',
    '        baseURL: https://api.deepseek.com/v1',
    '      plain-provider:',
    '        baseURL: https://plain.invalid/v1',
  ].join('\n'))
}

function writeSession(home, id, events) {
  const dir = path.join(home, 'sessions', id)
  fs.mkdirSync(dir, { recursive: true })
  const lines = [{ type: 'session', id, parentSession: null }].concat(events).map((event) => JSON.stringify(event))
  fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
}

function assistantMessage(seq, time, provider, model, usage) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { turn: 1, step: seq, message: { source: { kind: 'model', provider, model } }, usage },
  }
}

function usage(input, output = 0) {
  return { inputTokens: input, outputTokens: output, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

function priceEntry(input, currency = 'CNY', extra = {}) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output: 0 }
  return { tiered: false, currency, peak: { ...tier }, offPeak: { ...tier }, ...extra }
}

function hit(handler, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = {
      url: pathname,
      method: options.method || 'GET',
      headers: { host: '127.0.0.1:19387' },
      socket: { remoteAddress: '127.0.0.1' },
      on(name, fn) { listeners[name] = (listeners[name] || []).concat(fn); return req },
      destroy() {},
    }
    let status = null
    let text = null
    const res = { writeHead(code) { status = code }, end(body) { text = body } }
    Promise.resolve(handler(req, res)).then(() => {
      resolve({ status, body: text === null ? null : JSON.parse(text) })
    }, reject)
    if (options.body !== undefined) for (const fn of listeners.data || []) fn(options.body)
    for (const fn of listeners.end || []) fn()
  })
}

async function loadHost(home, tag) {
  process.env.DSH_HOME = home
  globalThis.setInterval = () => 0
  const mod = await import(pathToFileURL(INDEX).href + '?simplify-fixes=' + encodeURIComponent(tag))
  let handler = null
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 503 })
  try {
    mod.apply({
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn) => fn(),
      sessionProjections: { register: () => () => {} },
      webServer: { register: (route) => { if (route.path === API) handler = route.handler; return () => {} } },
      credentials: { resolve: async () => null, set: async () => {}, unset: async () => {} },
      get: () => undefined,
    })
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(typeof handler, 'function', 'Host API route captured through mod.apply')
  return handler
}

function ledgerFileOf(home) {
  return path.join(home, 'dsh-status-bar', 'usage-ledger.json')
}

function readLedger(home) {
  return JSON.parse(fs.readFileSync(ledgerFileOf(home), 'utf8'))
}

function writeLedger(home, ledger) {
  const dir = path.join(home, 'dsh-status-bar')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(ledgerFileOf(home), JSON.stringify(ledger))
}

function dayBucket(overrides = {}) {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0, cost: 0, costByCurrency: {}, ...overrides }
}

function ledgerOf(overrides = {}) {
  return {
    version: 4, updatedAt: 0, frozenThroughMs: 0, priceFingerprint: '', unpricedBackfill: 'done',
    priceBookVersion: 0, formulaVersion: 1, entries: [], priceSnapshots: {}, repairAudit: [],
    days: {}, seen: {}, sessions: {}, files: {}, ...overrides,
  }
}

function dayOf(report, key) {
  return report.body.days.filter((one) => one.date === key)[0]
}

async function main() {
  /* ================================================================ A
   * 旧欠账 feeMultiplier=0.3：迁移不能丢，结算按 0.3×（10 → 3）。
   * 用一条别的日的 ok entry 让迁移不触发旧账冻结（frozenThroughMs 保持 0）。
   */
  {
    const HOME = tempHome('legacy-fm')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 2 * 3600 * 1000
    const key = dateKeyOf(at)
    const anchorAt = Date.now() - 2 * 24 * 3600 * 1000
    const anchorKey = dateKeyOf(anchorAt)
    writeLedger(HOME, ledgerOf({
      entries: [{
        t: anchorAt, sid: 'anchor', p: 'official-api', m: 'anchor-model', k: 'offPeak',
        tok: { i: 1, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 0, st: 'ok',
      }],
      days: {
        [key]: dayBucket({
          input: M, calls: 1, cost: 0,
          unpricedByProvider: [{
            provider: 'orbi', model: 'legacy-fm-model', feeMultiplier: 0.3,
            peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
          }],
        }),
        [anchorKey]: dayBucket({ input: 1, calls: 1, cost: 0 }),
      },
    }))
    const handler = await loadHost(HOME, 'legacy-fm')
    await hit(handler, API + '/daily-usage?force=1')
    let ledger = readLedger(HOME)
    const debt = ledger.entries.filter((one) => one.m === 'legacy-fm-model')[0]
    assert.ok(debt !== undefined, 'A) 旧欠账迁移成 entry')
    assert.equal(debt.fm, 0.3, 'A) feeMultiplier=0.3 必须保留到 entry.fm')
    assert.equal(debt.st, 'unpriced', 'A) 补价前仍是 unpriced')
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({
        models: { 'legacy-fm-model': priceEntry(10, 'CNY', { feeConfigured: true, feeMultiplier: 1 }) },
      }),
    })
    assert.equal(posted.status, 200, 'A) 补价 200')
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 3 }, 'A) 0.3× 结算 3（不是 10）')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.filter((one) => one.m === 'legacy-fm-model')[0].st, 'ok', 'A) 结算后 entry=ok')
    assert.equal(ledger.days[key].cost, 3, 'A) day.cost 增 3（不是 10）')
    assert.deepEqual(ledger.days[key].costByCurrency, { CNY: 3 }, 'A) 分币种桶也是 3')
    console.log('A) feeMultiplier=0.3：entry.fm=0.3，settled.amount=3，day.cost=3')
  }

  /* ================================================================ B
   * 手动 pv 重算指定 USD 价目：旧 CNY 金额要从 CNY 桶扣掉，新值进 USD 桶。
   */
  {
    const HOME = tempHome('pv-usd')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 2 * 3600 * 1000
    const key = dateKeyOf(at)
    writeLedger(HOME, ledgerOf({
      updatedAt: Date.now() - 30 * 60 * 1000,
      priceBookVersion: 1,
      entries: [{
        t: at, sid: 'pv', p: 'official-api', m: 'pv-cur-model', k: 'offPeak',
        tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 1, fv: 1, ps: 's1', cost: 2, st: 'ok',
      }],
      priceSnapshots: { s1: { i: 2, cr: 0, cw: 0, o: 0, mult: 1, cur: 'CNY' } },
      days: { [key]: dayBucket({ input: M, calls: 1, cost: 2, costByCurrency: { CNY: 2 } }) },
    }))
    const handler = await loadHost(HOME, 'pv-usd')
    const result = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ pv: 1, prices: { 'pv-cur-model': priceEntry(4, 'USD') } }),
    })
    assert.equal(result.status, 200, 'B) 重算 200')
    assert.equal(result.body.changed, 1, 'B) 命中并改动 1 条')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cur, 'USD', 'B) entry.cur 改 USD')
    assert.equal(ledger.entries[0].cost, 4, 'B) entry.cost=4')
    assert.equal(ledger.days[key].cost, 4, 'B) day.cost=4')
    assert.deepEqual(ledger.days[key].costByCurrency, { USD: 4 }, 'B) 币种桶={USD:4}（不是 {CNY:4}）')
    console.log('B) 手动 pv 重算 USD：day.cost=4，costByCurrency={USD:4}')
  }

  /* ================================================================ C
   * 手动 rebuild-from-logs 指定 USD 价目：日桶重建后按 entry.cur 记桶。
   */
  {
    const HOME = tempHome('rebuild-usd')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 26 * 3600 * 1000
    const key = dateKeyOf(at)
    writeSession(HOME, 'rebuild-usd', [assistantMessage(1, at, 'official-api', 'rebuild-usd-model', usage(M))])
    writeLedger(HOME, ledgerOf({
      updatedAt: Date.now() - 30 * 60 * 1000,
      entries: [],
      days: { [key]: dayBucket({ input: M, calls: 1, cost: 7, costByCurrency: { CNY: 7 } }) },
      seen: { 'rebuild-usd': [1] },
    }))
    const handler = await loadHost(HOME, 'rebuild-usd')
    const result = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: key, to: key, prices: { 'rebuild-usd-model': priceEntry(4, 'USD') } }),
    })
    assert.equal(result.status, 200, 'C) rebuild 200')
    assert.equal(result.body.rebuiltDays, 1, 'C) 重建 1 天')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cur, 'USD', 'C) entry.cur=USD')
    assert.equal(ledger.entries[0].cost, 4, 'C) entry.cost=4')
    assert.equal(ledger.days[key].cost, 4, 'C) day.cost=4')
    assert.deepEqual(ledger.days[key].costByCurrency, { USD: 4 }, 'C) 币种桶={USD:4}')
    console.log('C) 手动 rebuild USD：day.cost=4，costByCurrency={USD:4}')
  }

  /* ================================================================ D
   * 欠账不分新老：旧欠账（t≤frozen）配价也自动结算；新欠账（t>frozen）同样结算一次。
   */
  {
    const HOME = tempHome('frozen-old')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 2 * 3600 * 1000
    const key = dateKeyOf(at)
    writeLedger(HOME, ledgerOf({
      updatedAt: Date.now() - 30 * 60 * 1000,
      entries: [],
      days: {
        [key]: dayBucket({
          input: M, calls: 1, cost: 0,
          unpricedByProvider: [{
            provider: 'official-api', model: 'old-debt-model', feeMultiplier: 1,
            peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
          }],
        }),
      },
    }))
    const handler = await loadHost(HOME, 'frozen-old')
    await hit(handler, API + '/daily-usage?force=1')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries.filter((one) => one.st === 'unpriced').length, 1, 'D) 旧欠账明细仍在')
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'old-debt-model': priceEntry(2) } }),
    })
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 2 }, 'D) 旧欠账配价后自动结算成钱')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.filter((one) => one.st === 'unpriced').length, 0, 'D) 旧欠账结算后不再是 unpriced')
    assert.equal(ledger.days[key].cost, 2, 'D) 旧日 day.cost 补算为 2')
  }

  {
    const HOME = tempHome('frozen-new')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const handler = await loadHost(HOME, 'frozen-new')
    await hit(handler, API + '/daily-usage?force=1')
    const at = Date.now() - 60 * 1000
    const key = dateKeyOf(at)
    writeSession(HOME, 'new-debt', [assistantMessage(1, at, 'official-api', 'new-debt-model', usage(M))])
    await hit(handler, API + '/daily-usage?force=1')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries.filter((one) => one.st === 'unpriced').length, 1, 'D) 新用量先记 unpriced')
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'new-debt-model': priceEntry(2) } }),
    })
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 2 }, 'D) 新欠账补价结算 1 次 2')
    ledger = readLedger(HOME)
    assert.equal(ledger.days[key].cost, 2, 'D) 新欠账 day.cost=2')
    const second = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'new-debt-model': priceEntry(2) } }),
    })
    assert.deepEqual(second.body.settled, { entries: 0, amount: 0 }, 'D) 同价重报不重复结算')
    await hit(handler, API + '/daily-usage?force=1')
    ledger = readLedger(HOME)
    assert.equal(ledger.days[key].cost, 2, 'D) 再扫不重复补')
    assert.equal(ledger.entries.filter((one) => one.m === 'new-debt-model').length, 1, 'D) 只有一条 entry')
    console.log('D) 欠账不分新老：旧欠账配价结算 2；新欠账结算一次 2，重报/重扫不重复')
  }

  /* ================================================================ E
   * seen 非空但缺 seq：entries 指纹兜底；seen 完整时同秒同 token 的新事件仍要记。
   */
  {
    const HOME = tempHome('partial-seen')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at1 = Date.now() - 2 * 3600 * 1000
    const at2 = Date.now() - 1 * 3600 * 1000
    writeSession(HOME, 'partial-session', [
      assistantMessage(1, at1, 'official-api', 'deepseek-flash', usage(M)),
      assistantMessage(2, at2, 'official-api', 'deepseek-flash', usage(M)),
    ])
    const key = dateKeyOf(at1)
    writeLedger(HOME, ledgerOf({
      updatedAt: Date.now() - 30 * 60 * 1000,
      entries: [
        { t: at1, sid: 'partial-session', p: 'official-api', m: 'deepseek-flash', k: 'offPeak', tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 1, st: 'ok' },
        { t: at2, sid: 'partial-session', p: 'official-api', m: 'deepseek-flash', k: 'offPeak', tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 1, st: 'ok' },
      ],
      days: { [key]: dayBucket({ input: 2 * M, calls: 2, cost: 2, costByCurrency: { CNY: 2 } }) },
      seen: { 'partial-session': [2] },
    }))
    const handler = await loadHost(HOME, 'partial-seen')
    await hit(handler, API + '/daily-usage?force=1')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 2, 'E) 旧 entries 不被重收（2 条）')
    assert.equal(ledger.days[key].cost, 2, 'E) day.cost 不翻倍（2）')
    assert.equal(ledger.days[key].input, 2 * M, 'E) token 不翻倍（2M）')
    assert.equal(ledger.days[key].calls, 2, 'E) calls 不翻倍（2）')
  }

  {
    const HOME = tempHome('complete-seen')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 2 * 3600 * 1000
    writeSession(HOME, 'complete-session', [
      assistantMessage(1, at, 'official-api', 'deepseek-flash', usage(M)),
      assistantMessage(2, at, 'official-api', 'deepseek-flash', usage(M)),
    ])
    const key = dateKeyOf(at)
    writeLedger(HOME, ledgerOf({
      updatedAt: Date.now() - 30 * 60 * 1000,
      entries: [
        { t: at, sid: 'complete-session', p: 'official-api', m: 'deepseek-flash', k: 'offPeak', tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 1, st: 'ok' },
      ],
      days: { [key]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
      seen: { 'complete-session': [1] },
    }))
    const handler = await loadHost(HOME, 'complete-seen')
    await hit(handler, API + '/daily-usage?force=1')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 2, 'E) seen 完整时同秒同 token 的第二次真实调用要记')
    assert.equal(ledger.days[key].input, 2 * M, 'E) token 2M')
    assert.equal(ledger.days[key].calls, 2, 'E) calls 2')
    assert.equal(ledger.days[key].cost, 2, 'E) cost 2')
  }
  console.log('E) seen 部分损坏不重收；seen 完整时不误伤同秒同 token 的新调用')

  /* ================================================================ F
   * day.unpriced 与 day.unpricedByProvider 同笔：迁移去重成 1 条/1M，补价只结算 2。
   */
  {
    const HOME = tempHome('both-debts')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 2 * 3600 * 1000
    const key = dateKeyOf(at)
    const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    writeLedger(HOME, ledgerOf({
      frozenThroughMs: 1,
      updatedAt: Date.now() - 30 * 60 * 1000,
      entries: [],
      days: {
        [key]: dayBucket({
          input: M, calls: 1, cost: 0,
          unpriced: { 'both-model': { peak: zero, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 } } },
          unpricedByProvider: [{
            provider: '', model: 'both-model', feeMultiplier: 1,
            peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
          }],
        }),
      },
    }))
    const handler = await loadHost(HOME, 'both-debts')
    await hit(handler, API + '/daily-usage?force=1')
    let ledger = readLedger(HOME)
    const debts = ledger.entries.filter((one) => one.st === 'unpriced')
    assert.equal(debts.length, 1, 'F) 同笔双桶迁移后只有 1 条欠账')
    assert.equal(debts[0].tok.i, M, 'F) token 1M（不迁两遍）')
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'both-model': priceEntry(2) } }),
    })
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 2 }, 'F) 补价只结算 1 条 2')
    ledger = readLedger(HOME)
    assert.equal(ledger.days[key].cost, 2, 'F) day.cost=2')
    console.log('F) 双欠账桶同笔：迁移 1 条/1M，结算 1 条/¥2')
  }

  /* ================================================================ G
   * 旧日无 costByCurrency：新用量按 day.cost 初始化 CNY 桶，显示 11 而不是 1。
   */
  {
    const HOME = tempHome('currency-drift')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const now = Date.now()
    const newAt = now - 60 * 1000
    const key = dateKeyOf(newAt)
    writeSession(HOME, 'new-session', [assistantMessage(1, newAt, 'official-api', 'deepseek-flash', usage(M))])
    writeLedger(HOME, ledgerOf({
      updatedAt: now - 30 * 60 * 1000,
      entries: [],
      days: { [key]: { input: 10 * M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 10, cost: 10 } },
    }))
    const handler = await loadHost(HOME, 'currency-drift')
    const report = await hit(handler, API + '/daily-usage?force=1')
    const day = dayOf(report, key)
    assert.equal(day.cost, 11, 'G) day.cost=11')
    assert.deepEqual(day.costByCurrency, { CNY: 11 }, 'G) 老日无桶：costByCurrency={CNY:11}')
    const ledger = readLedger(HOME)
    assert.deepEqual(ledger.days[key].costByCurrency, { CNY: 11 }, 'G) 落盘桶也是 {CNY:11}')
    console.log('G) 旧日无 costByCurrency：新用量后 {CNY:11}（不是 {CNY:1}）')
  }

  /* ================================================================ H
   * >365 天欠账不被 prune 丢掉：旧欠账有价后自动补算；新欠账补价同样结算。
   */
  {
    const HOME = tempHome('old-debt-keep')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 370 * 24 * 3600 * 1000
    const key = dateKeyOf(at)
    writeLedger(HOME, ledgerOf({
      updatedAt: Date.now() - 60 * 1000,
      entries: [],
      days: {
        [key]: dayBucket({
          input: M, calls: 1, cost: 0,
          unpricedByProvider: [{
            provider: 'official-api', model: 'old-debt-model', feeMultiplier: 1,
            peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
          }],
        }),
      },
    }))
    const handler = await loadHost(HOME, 'old-debt-keep')
    await hit(handler, API + '/daily-usage?force=1')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries.filter((one) => one.st === 'unpriced').length, 1, 'H) >365 天旧欠账明细不被 prune')
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'old-debt-model': priceEntry(2) } }),
    })
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 2 }, 'H) >365 天旧欠账配价也自动结算')
    assert.equal(readLedger(HOME).days[key].cost, 2, 'H) 结算后旧日 cost=2')
  }

  {
    const HOME = tempHome('aged-new-debt')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const at = Date.now() - 399 * 24 * 3600 * 1000
    const key = dateKeyOf(at)
    writeLedger(HOME, ledgerOf({
      frozenThroughMs: 1,
      entries: [{
        t: at, sid: 'aged', p: 'official-api', m: 'aged-debt-model', k: 'offPeak',
        tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: null, st: 'unpriced',
      }],
      days: { [key]: dayBucket({ input: M, calls: 1, cost: 0 }) },
    }))
    const handler = await loadHost(HOME, 'aged-new-debt')
    await hit(handler, API + '/daily-usage?force=1')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries.filter((one) => one.st === 'unpriced').length, 1, 'H) 399 天新欠账不被 prune')
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'aged-debt-model': priceEntry(2) } }),
    })
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 2 }, 'H) 有价后仍能结算新欠账')
    ledger = readLedger(HOME)
    assert.equal(ledger.days[key].cost, 2, 'H) 结算后旧日 cost=2')
    console.log('H) >365 天：旧欠账配价也结算；新欠账补价仍成功')
  }

  /* ================================================================ I
   * appendLegacyUnpricedEntry 同样保留 0<fm<1。
   */
  {
    const hostLib = require('./_host-lib.js')
    const tmp = path.join(__dirname, '.dsh-test-home-fee-fm-lib')
    const source = hostLib.prepare(tmp, ['appendLegacyUnpricedEntry'])
    try {
      const host = await hostLib.loadHost(source, 'fm')
      const ledger = { priceBookVersion: 0, priceSnapshots: {}, entries: [], days: { '2026-01-02': dayBucket({}) } }
      const ok = host.appendLegacyUnpricedEntry(ledger, null, {
        t: new Date(2026, 0, 2, 12).getTime(), sid: 'fm', p: 'orbi', m: 'fm-model', k: 'offPeak',
        tok: { input: 1, cacheRead: 0, cacheWrite: 0, output: 0 }, fm: 0.3,
      })
      assert.equal(ok, true, 'I) appendLegacyUnpricedEntry 成功')
      assert.equal(ledger.entries[0].fm, 0.3, 'I) appendLegacyUnpricedEntry 保留 fm=0.3')
    } finally {
      hostLib.cleanup(tmp)
    }
    console.log('I) appendLegacyUnpricedEntry 保留 0.3 倍率')
  }

  console.log('LEDGER SIMPLIFY FIXES PASSED')
}

main().catch((error) => {
  console.error('LEDGER SIMPLIFY FIXES FAILED:', error && error.stack ? error.stack : error)
  process.exitCode = 1
})
