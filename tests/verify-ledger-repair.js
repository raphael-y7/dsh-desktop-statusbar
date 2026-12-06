/*
 * 台账「按范围手动重算修复」验收（v4 可选字段 priceSnapshots + 手动路由）。
 *
 * 红线：
 *   1. 加载台账 / POST /api/prices 改价时**零自动重算** —— entries 与 days 一个数都不变；
 *   2. 只有 POST /api/recompute-history 显式触发才重算，且只碰 st==='ok' 且命中范围的 entry；
 *   3. st==='unpriced' 的 entry 完全不动（旧 day.unpricedByProvider 已迁成 entries，不留第二份）；
 *   4. Δ 逐天累加补回 day.cost / day.costByCurrency，用 roundCost；重复调用幂等。
 *
 * 全程真实 host 模块 + 真实 zstd 日志目录（本测试不需要日志，只验证台账读写）+ 真实路由。
 * Run: node tests/verify-ledger-repair.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const INDEX = path.join(ROOT, 'lib', 'index.js')
const API = '/dsh-desktop-statusbar/api'
const M = 1000000
/* 两天前：确保落在分录保留期内、daily 扫描窗口外也没关系（测试只读台账文件）。 */
const AT = Date.now() - 2 * 24 * 3600 * 1000
const AT2 = AT - 10 * 24 * 3600 * 1000

function dateKeyOf(ms) {
  const date = new Date(ms)
  return date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0')
    + '-' + String(date.getDate()).padStart(2, '0')
}
const DAY = dateKeyOf(AT)
const OLD_DAY = dateKeyOf(AT2)

function tempHome(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ledger-repair-' + name + '-'))
}

function writeProfile(home) {
  const dir = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai # ledger-repair fixture',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      official-api:',
    '        baseURL: https://api.deepseek.com/v1',
    '      plain-provider:',
    '        baseURL: https://plain.invalid/v1',
  ].join('\n'))
}

function hit(handler, pathname, options = {}) {
  return new Promise((resolve, reject) => {
    const listeners = {}
    const req = {
      url: pathname,
      method: options.method || 'GET',
      headers: { host: '127.0.0.1:19387' },
      socket: { remoteAddress: '127.0.0.1' },
      on(name, fn) {
        listeners[name] = (listeners[name] || []).concat(fn)
        return req
      },
      destroy() {},
    }
    let status = null
    let text = null
    const res = {
      writeHead(code) { status = code },
      end(body) { text = body },
    }
    Promise.resolve(handler(req, res)).then(() => {
      resolve({ status, body: text === null ? null : JSON.parse(text) })
    }, reject)
    if (options.body !== undefined) {
      for (const fn of listeners.data || []) fn(options.body)
    }
    for (const fn of listeners.end || []) fn()
  })
}

async function loadHost(home, tag, formulaVersion) {
  process.env.DSH_HOME = home
  const previousFormula = process.env.DSH_STATUS_FORMULA_VERSION
  if (formulaVersion === undefined) delete process.env.DSH_STATUS_FORMULA_VERSION
  else process.env.DSH_STATUS_FORMULA_VERSION = String(formulaVersion)
  globalThis.setInterval = () => 0
  let mod
  try {
    mod = await import(pathToFileURL(INDEX).href + '?ledger-repair=' + encodeURIComponent(tag))
  } finally {
    if (previousFormula === undefined) delete process.env.DSH_STATUS_FORMULA_VERSION
    else process.env.DSH_STATUS_FORMULA_VERSION = previousFormula
  }
  let handler = null
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 503 })
  try {
    mod.apply({
      logger: { info() {}, warn() {}, error() {} },
      effect: (fn) => fn(),
      sessionProjections: { register: () => () => {} },
      webServer: {
        register: (route) => {
          if (route.path === API) handler = route.handler
          return () => {}
        },
      },
      credentials: {
        resolve: async () => null,
        set: async () => {},
        unset: async () => {},
      },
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
  fs.writeFileSync(path.join(dir, 'usage-ledger.json'), JSON.stringify(ledger))
}

function priceEntry(input, currency = 'CNY') {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output: 0 }
  return { tiered: false, currency, peak: { ...tier }, offPeak: { ...tier } }
}

function snapshot(i, mult = 1, cur = 'CNY') {
  return { i, cr: 0, cw: 0, o: 0, mult, cur }
}

function dayBucket(overrides = {}) {
  return {
    base: { cost: 0, costByCurrency: {}, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 },
    input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0,
    cost: 0, costByCurrency: {},
    ...overrides,
  }
}

function ledgerOf(overrides = {}) {
  return {
    version: 4,
    updatedAt: 123456,
    priceFingerprint: '',
    unpricedBackfill: 'done',
    costByCurrencyBackfill: 'done',
    providerPricingAuditVersion: 4,
    priceBookVersion: 0,
    formulaVersion: 1,
    entries: [],
    priceSnapshots: {},
    repairAudit: [],
    days: {},
    seen: {},
    sessions: {},
    files: {},
    ...overrides,
  }
}

function entryOf(overrides = {}) {
  const out = {
    t: AT,
    sid: 'fixture',
    p: 'official-api',
    m: 'repair-model',
    k: 'offPeak',
    tok: { i: M, cr: 0, cw: 0, o: 0 },
    cur: 'CNY',
    pv: 0,
    fv: 1,
    cost: 0,
    st: 'ok',
    ...overrides,
  }
  /* JSON.parse/stringify 会丢掉值为 undefined 的字段，这里提前对齐。 */
  for (const key of Object.keys(out)) {
    if (out[key] === undefined) delete out[key]
  }
  return out
}

function assertEntriesAndDays(home, expectedEntries, expectedDays, label) {
  const ledger = readLedger(home)
  assert.deepEqual(ledger.entries, expectedEntries, label + '：entries 保持原样')
  assert.deepEqual(ledger.days, expectedDays, label + '：days 保持原样')
  return ledger
}

async function main() {
  /* ------------------------------------------------------------ A：默认加载不自动重算 */
  {
    const HOME = tempHome('load-no-auto')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const entries = [
      entryOf({ sid: 'old-formula', fv: 1, ps: 's1', cost: 9.9 }),
      entryOf({
        sid: 'unpriced', p: 'plain-provider', m: 'unpriced-model', ps: undefined,
        cost: null, st: 'unpriced',
      }),
    ]
    const days = {
      [DAY]: dayBucket({
        input: 2 * M, calls: 2, cost: 9.9, costByCurrency: { CNY: 9.9 },
      }),
    }
    writeLedger(HOME, ledgerOf({ entries, priceSnapshots: { s1: snapshot(1) }, days }))
    const beforeRaw = fs.readFileSync(ledgerFileOf(HOME), 'utf8')
    /* 即使把当前公式版本抬到 2，加载也必须零自动重算。 */
    const handler = await loadHost(HOME, 'load-no-auto', 2)
    const report = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(report.status, 200, 'A) daily-usage 200')
    assert.equal(fs.readFileSync(ledgerFileOf(HOME), 'utf8'), beforeRaw, 'A) 加载后台账文件一个字节都没变')
    const ledger = assertEntriesAndDays(HOME, entries, days, 'A) 加载')
    assert.equal(ledger.formulaVersion, 1, 'A) 加载不会自动推进 formulaVersion')
    console.log('A) 默认加载零自动重算：entries=' + String(ledger.entries.length)
      + '，days.cost=' + String(ledger.days[DAY].cost) + '（原样）')
  }

  /* ------------------------------------------------------------ B：改价不自动重算 */
  {
    const HOME = tempHome('price-no-auto')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const entries = [entryOf({ sid: 'price', pv: 7, ps: 's1', cost: 2 })]
    const days = {
      [DAY]: dayBucket({ input: M, calls: 1, cost: 2, costByCurrency: { CNY: 2 } }),
    }
    writeLedger(HOME, ledgerOf({ priceBookVersion: 7, entries, priceSnapshots: { s1: snapshot(2) }, days }))
    const handler = await loadHost(HOME, 'price-no-auto')
    const report = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'another-model': priceEntry(5) } }),
    })
    assert.equal(report.status, 200, 'B) POST /api/prices 200')
    assert.equal(report.body.changed, true, 'B) 改价确实被识别')
    const ledger = assertEntriesAndDays(HOME, entries, days, 'B) 改价')
    assert.equal(ledger.priceBookVersion, 8, 'B) 只有价目版本号 +1，历史明细不动')
    console.log('B) 改价零自动重算：priceBookVersion=7→8，entries/days 不变')
  }

  /* ------------------------------------------------------------ C：手动按 fv 重算 */
  {
    const HOME = tempHome('formula-repair')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const entries = [
      entryOf({ sid: 'a', fv: 1, ps: 's1', cost: 9.9 }),
      entryOf({ sid: 'b', fv: 1, ps: 's2', cost: 0.5, tok: { i: 2 * M, cr: 0, cw: 0, o: 0 } }),
      entryOf({ sid: 'c', fv: 2, ps: 's3', cost: 12, tok: { i: 3 * M, cr: 0, cw: 0, o: 0 } }),
      entryOf({ sid: 'd', fv: 1, ps: undefined, cost: null, st: 'unpriced' }),
    ]
    const days = {
      [DAY]: dayBucket({
        input: 7 * M, calls: 4, cost: 22.4, costByCurrency: { CNY: 22.4 },
        unpricedByProvider: [{ provider: 'official-api', model: 'repair-model', feeMultiplier: 1, peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 } }],
      }),
    }
    writeLedger(HOME, ledgerOf({
      entries,
      priceSnapshots: { s1: snapshot(1), s2: snapshot(3), s3: snapshot(4) },
      days,
    }))
    const handler = await loadHost(HOME, 'formula-repair', 2)
    await hit(handler, API + '/daily-usage?force=1')
    let result = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ fv: 1 }),
    })
    assert.equal(result.status, 200, 'C) fv 重算 200')
    assert.equal(result.body.matched, 2, 'C) fv=1 命中 2 条')
    assert.equal(result.body.changed, 2, 'C) 2 条被修正')
    assert.equal(result.body.delta, -3.4, 'C) 差额 = (1-9.9)+(6-0.5) = -3.4')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cost, 1, 'C) a: 9.9 → 1')
    assert.equal(ledger.entries[1].cost, 6, 'C) b: 0.5 → 6')
    assert.equal(ledger.entries[0].fv, 2, 'C) 修正后 fv 推进到当前公式版本 2')
    assert.equal(ledger.entries[1].fv, 2, 'C) 修正后 fv 推进到当前公式版本 2')
    assert.equal(ledger.entries[2].cost, 12, 'C) 未命中的 fv=2 entry 一分不动')
    assert.equal(ledger.entries[2].fv, 2, 'C) 未命中的 fv 也不动')
    assert.deepEqual(ledger.entries[3], entries[3], 'C) unpriced entry 完全不变')
    assert.equal(ledger.days[DAY].unpricedByProvider, undefined, 'C) 旧欠账桶已迁成 unpriced entry，不留第二份账')
    assert.equal(ledger.days[DAY].cost, 19, 'C) day.cost 22.4 → 19（只按差额）')
    assert.equal(ledger.days[DAY].costByCurrency.CNY, 19, 'C) costByCurrency.CNY 22.4 → 19')
    assert.equal(ledger.days[DAY].input, 7 * M, 'C) token 不变（base 0 + 四条 entry 共 7M）')
    const audit = ledger.repairAudit[ledger.repairAudit.length - 1]
    assert.equal(audit.type, 'formula', 'C) 审计类型 formula')
    assert.deepEqual(audit.range, { fv: 1 }, 'C) 审计记录范围')
    assert.deepEqual(audit.entries.map((one) => [one.sid, one.before, one.after]), [['a', 9.9, 1], ['b', 0.5, 6]], 'C) 审计有改前→改后')
    console.log('C) 手动 fv 重算：9.9→1、0.5→6；day.cost 22.4→19；fv 1→2；审计已记录')

    const raw = fs.readFileSync(ledgerFileOf(HOME), 'utf8')
    result = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ fv: 1 }),
    })
    assert.equal(result.body.matched, 0, 'C) 再按 fv=1 调用：没有旧版本条目')
    assert.equal(fs.readFileSync(ledgerFileOf(HOME), 'utf8'), raw, 'C) 幂等：第二次调用文件不变')
    console.log('C) 幂等：第二次 fv=1 调用 matched=0，文件字节不变')
  }

  /* ------------------------------------------------------------ D：手动按 pv 重算 */
  {
    const HOME = tempHome('price-repair')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const entries = [
      entryOf({ sid: 'a', m: 'pv-model', pv: 1, ps: 's1', cost: 2 }),
      entryOf({ sid: 'b', m: 'pv-model', pv: 1, ps: 's2', cost: 4, tok: { i: 2 * M, cr: 0, cw: 0, o: 0 } }),
      entryOf({ sid: 'c', m: 'pv-model', pv: 2, ps: 's3', cost: 5 }),
      entryOf({ sid: 'd', m: 'unpriced-model', p: 'plain-provider', pv: 1, ps: undefined, cost: null, st: 'unpriced' }),
    ]
    const days = {
      [DAY]: dayBucket({
        input: 5 * M, calls: 4, cost: 11, costByCurrency: { CNY: 11 },
      }),
    }
    writeLedger(HOME, ledgerOf({
      priceBookVersion: 1,
      entries,
      priceSnapshots: { s1: snapshot(2), s2: snapshot(2), s3: snapshot(5) },
      days,
    }))
    const handler = await loadHost(HOME, 'price-repair')
    /* 先把修正后的价格真正上报：priceBookVersion 1 → 2。 */
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'pv-model': priceEntry(4) } }),
    })
    assert.equal(posted.status, 200, 'D) POST /api/prices 200')
    assert.equal(readLedger(HOME).priceBookVersion, 2, 'D) 改价后 priceBookVersion=2')
    assert.deepEqual(readLedger(HOME).entries, entries, 'D) 改价本身不改 entries')
    assert.deepEqual(readLedger(HOME).days, days, 'D) 改价本身不改 days')
    const result = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ pv: 1 }),
    })
    assert.equal(result.status, 200, 'D) pv 重算 200')
    assert.equal(result.body.matched, 2, 'D) pv=1 命中 2 条')
    assert.equal(result.body.delta, 6, 'D) 差额 = (4-2)+(8-4) = 6')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cost, 4, 'D) a: 2 → 4')
    assert.equal(ledger.entries[1].cost, 8, 'D) b: 4 → 8')
    assert.equal(ledger.entries[0].pv, 2, 'D) a.pv 推进到 2')
    assert.equal(ledger.entries[1].pv, 2, 'D) b.pv 推进到 2')
    assert.equal(ledger.entries[0].ps, ledger.entries[1].ps, 'D) 同单价快照去重共用 id')
    assert.equal(ledger.priceSnapshots[ledger.entries[0].ps].i, 4, 'D) entry.ps 指向新单价 4')
    assert.equal(ledger.entries[2].cost, 5, 'D) pv=2 entry 不动')
    assert.equal(ledger.entries[3].st, 'unpriced', 'D) unpriced entry 不动')
    assert.equal(ledger.days[DAY].unpricedByProvider, undefined, 'D) 旧欠账桶已迁成 unpriced entry，不留第二份账')
    assert.equal(ledger.days[DAY].cost, 17, 'D) day.cost 11 → 17')
    assert.equal(ledger.days[DAY].costByCurrency.CNY, 17, 'D) costByCurrency.CNY 11 → 17')
    const audit = ledger.repairAudit[ledger.repairAudit.length - 1]
    assert.equal(audit.type, 'price', 'D) 审计类型 price')
    assert.deepEqual(audit.range, { pv: 1 }, 'D) 审计范围 pv=1')
    assert.deepEqual(audit.entries.map((one) => [one.sid, one.before, one.after]), [['a', 2, 4], ['b', 4, 8]], 'D) 审计有改前→改后')
    console.log('D) 手动 pv 重算：2→4、4→8；ps/pv 更新；day.cost 11→17；审计已记录')

    const raw = fs.readFileSync(ledgerFileOf(HOME), 'utf8')
    const again = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ pv: 1 }),
    })
    assert.equal(again.body.matched, 0, 'D) 再按 pv=1 调用：没有旧价目条目')
    assert.equal(fs.readFileSync(ledgerFileOf(HOME), 'utf8'), raw, 'D) 幂等：文件不变')
    console.log('D) 幂等：第二次 pv=1 调用 matched=0，文件字节不变')
  }

  /* ------------------------------------------------------------ E：model + 日期区间只修范围内的 */
  {
    const HOME = tempHome('range-repair')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const entries = [
      entryOf({ sid: 'in-range', m: 'range-model', t: AT, ps: 's1', cost: 9 }),
      entryOf({ sid: 'other-model', m: 'other-model', t: AT, ps: 's2', cost: 9 }),
      entryOf({ sid: 'out-of-range', m: 'range-model', t: AT2, ps: 's3', cost: 9 }),
    ]
    const days = {
      [DAY]: dayBucket({ input: 2 * M, calls: 2, cost: 18, costByCurrency: { CNY: 18 } }),
      [OLD_DAY]: dayBucket({ input: M, calls: 1, cost: 9, costByCurrency: { CNY: 9 } }),
    }
    writeLedger(HOME, ledgerOf({ entries, priceSnapshots: { s1: snapshot(1), s2: snapshot(1), s3: snapshot(1) }, days }))
    const handler = await loadHost(HOME, 'range-repair')
    const result = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ model: 'range-model', from: DAY, to: DAY }),
    })
    assert.equal(result.status, 200, 'E) model+日期重算 200')
    assert.equal(result.body.matched, 1, 'E) 只命中范围内的 range-model')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cost, 1, 'E) 范围内 9 → 1')
    assert.equal(ledger.entries[1].cost, 9, 'E) 同一天其它模型不动')
    assert.equal(ledger.entries[2].cost, 9, 'E) 同模型区间外不动')
    assert.equal(ledger.days[DAY].cost, 10, 'E) 当天 18 → 10')
    assert.equal(ledger.days[OLD_DAY].cost, 9, 'E) 区间外那天不动')
    console.log('E) model+日期区间：只命中 1 条，18→10；其它 9/9 不变')
  }

  /* ------------------------------------------------------------ F：不双计/不误伤 */
  {
    const HOME = tempHome('no-double-count')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const entries = [
      entryOf({ sid: 'ok', pv: 1, fv: 1, ps: 's1', cost: 9.9 }),
      entryOf({ sid: 'unpriced', p: 'plain-provider', m: 'unpriced-model', pv: 1, fv: 1, ps: undefined, cost: null, st: 'unpriced' }),
    ]
    const debt = [{ provider: 'plain-provider', model: 'unpriced-model', feeMultiplier: 1, peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 } }]
    const days = {
      [DAY]: dayBucket({ input: 2 * M, calls: 2, cost: 9.9, costByCurrency: { CNY: 9.9 }, unpricedByProvider: debt }),
    }
    writeLedger(HOME, ledgerOf({ priceBookVersion: 1, entries, priceSnapshots: { s1: snapshot(1) }, days }))
    const handler = await loadHost(HOME, 'no-double-count')
    const first = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ fv: 1 }),
    })
    assert.equal(first.body.changed, 1, 'F) fv 重算只改 ok 条目')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cost, 1, 'F) ok: 9.9 → 1')
    assert.deepEqual(ledger.entries[1], entries[1], 'F) unpriced entry 仍原样')
    assert.equal(ledger.days[DAY].unpricedByProvider, undefined, 'F) 欠账就是 unpriced entry，不再有第二份桶')
    assert.equal(ledger.days[DAY].cost, 1, 'F) 第一次只补 -8.9')

    const second = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ pv: 1, prices: { 'repair-model': priceEntry(2) } }),
    })
    assert.equal(second.body.changed, 1, 'F) pv 重算只改 ok 条目')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].cost, 2, 'F) ok: 1 → 2（只按新价差额 +1）')
    assert.deepEqual(ledger.entries[1], entries[1], 'F) unpriced entry 仍原样')
    assert.equal(ledger.days[DAY].unpricedByProvider, undefined, 'F) 欠账仍是同一条 unpriced entry，不双计')
    assert.equal(ledger.days[DAY].cost, 2, 'F) 两次修正后 9.9 → 1 → 2，不双计')
    assert.equal(ledger.days[DAY].costByCurrency.CNY, 2, 'F) costByCurrency 同步 2')
    assert.equal(ledger.repairAudit.length, 2, 'F) 两次手动重算各留一条审计')
    console.log('F) 不双计：9.9→1→2；unpriced entry 与欠账全程原样；审计 2 条')
  }

  console.log('\n= verify-ledger-repair 通过（默认零自动重算、仅手动按范围重算、不碰欠账）')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
