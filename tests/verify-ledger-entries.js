/*
 * 台账逐条分录（v4 可选字段）端到端验收。
 *
 * 走真实 host 模块 + 真实 zstd 会话日志 + 真实 /api/prices、/api/daily-usage 路由，
 * 只断言"账面落盘"，不依赖任何内部函数：
 *   A  新用量：entries 多一条，token 正确、pv/fv 正确、st='ok'；
 *      day.cost/costByCurrency/tokens/calls 全部等于 base + Σentries（一份账）。
 *   B  无价调用：entries 记一条 st='unpriced'、token 在、cost=null；日合计仍由 base+entries 派生。
 *   C  老 v4 台账（没有 entries / priceBookVersion / formulaVersion）→ 加载后 version 仍是 4、
 *      旧日桶数字原样搬进 base、entries=[]、day.cost 与原来完全一致（=base+0）。
 *   D  滚动：>365 天的旧 entry 并入该天 base 后删除，day.cost 不变。
 *   E  价目版本：POST /api/prices 每次真实变更 +1，后续 entry 使用新 pv。
 *
 * 全程使用系统临时目录，绝不碰真实 ~/.dsh。
 * Run: node tests/verify-ledger-entries.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const zlib = require('node:zlib')

const ROOT = path.join(__dirname, '..')
const INDEX = path.join(ROOT, 'lib', 'index.js')
const API = '/dsh-desktop-statusbar/api'
const M = 1000000
const BEIJING = 8 * 3600 * 1000

/* 昨天 20:00（北京时间）：一定空闲价，且落在 daily-usage 的扫描窗口内。 */
const bjNow = new Date(Date.now() + BEIJING)
const OFF_PEAK_AT = Date.UTC(
  bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() - 1, 12, 0, 0
)
const DAY = (() => {
  const at = new Date(OFF_PEAK_AT)
  return at.getFullYear() + '-' + String(at.getMonth() + 1).padStart(2, '0')
    + '-' + String(at.getDate()).padStart(2, '0')
})()

function tempHome(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ledger-entries-' + name + '-'))
}

function writeProfile(home) {
  const dir = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai # ledger-entries fixture',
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
  const header = { type: 'session', id, parentSession: null }
  const lines = [header].concat(events).map((event) => JSON.stringify(event))
  fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
}

function assistantMessage(seq, time, provider, model, usage) {
  const source = { kind: 'model', model }
  if (provider !== undefined) source.provider = provider
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { turn: 1, step: seq, message: { source }, usage },
  }
}

function usage(input, output = 0, cacheRead = 0, cacheWrite = 0) {
  return { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }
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

async function loadHost(home, tag) {
  process.env.DSH_HOME = home
  globalThis.setInterval = () => 0
  const mod = await import(pathToFileURL(INDEX).href + '?ledger-entries=' + encodeURIComponent(tag))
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

function dayBucket(overrides = {}) {
  return {
    input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0,
    cost: 0, costByCurrency: {},
    ...overrides,
  }
}

function dayFromReport(report) {
  const day = report.body.days.find((one) => one.date === DAY)
  assert.ok(day, 'daily usage includes test date ' + DAY)
  return day
}

async function main() {
  /* ---------------------------------------------------------------- A/B：新用量 + 无价 */
  {
    const HOME = tempHome('new-usage')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const handler = await loadHost(HOME, 'new-usage')
    const daily = () => hit(handler, API + '/daily-usage?force=1')
    let report = await daily()
    assert.equal(report.status, 200, 'A) initial daily-usage 200')
    let ledger = readLedger(HOME)
    assert.equal(ledger.version, 4, 'A) 初始台账 version 仍是 4')
    assert.deepEqual(ledger.entries, [], 'A) 初始 entries 为空')
    assert.equal(ledger.priceBookVersion, 0, 'A) 初始 priceBookVersion=0')
    assert.equal(ledger.formulaVersion, 1, 'A) 初始 formulaVersion=1')

    /* 官方 deepseek-flash 空闲档：input 1 / output 4（CNY 每百万）→ 1M 输入 = ¥1。 */
    writeSession(HOME, 'entry-priced', [
      assistantMessage(1, OFF_PEAK_AT, 'official-api', 'deepseek-flash', usage(M)),
    ])
    report = await daily()
    assert.equal(report.status, 200, 'A) priced daily-usage 200')
    let day = dayFromReport(report)
    assert.equal(day.input, M, 'A) days.input 照常累加')
    assert.equal(day.calls, 1, 'A) days.calls 照常累加')
    assert.equal(day.cost, 1, 'A) days.cost 按原口径 = ¥1')
    assert.equal(day.costByCurrency.CNY, 1, 'A) days.costByCurrency.CNY = 1')
    assert.equal(day.entries, undefined, 'A) 日桶不暴露 entries')

    ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 1, 'A) 一次调用新增一条 entry')
    assert.deepEqual(ledger.entries[0], {
      t: OFF_PEAK_AT,
      sid: 'entry-priced',
      p: 'official-api',
      m: 'deepseek-flash',
      k: 'offPeak',
      tok: { i: M, cr: 0, cw: 0, o: 0 },
      cur: 'CNY',
      pv: 0,
      fv: 1,
      ps: '1',
      cost: 1,
      st: 'ok',
    }, 'A) entry 字段与金额完整、cost 与 days 累进的那笔一致')
    assert.deepEqual(ledger.priceSnapshots['1'], {
      i: 1, cr: 0.02, cw: 0, o: 4, mult: 1, cur: 'CNY',
    }, 'A) entry.ps 指向实际使用的单价+倍率快照')
    assert.equal(ledger.days[DAY].base, undefined, 'A) 新账没有 base（days 是权威合计）')
    assert.equal(ledger.days[DAY].cost,
      ledger.entries.reduce((sum, entry) => sum + (entry.st === 'ok' ? entry.cost : 0), 0),
      'A) day.cost == Σentry.cost')

    /* 再来一笔同价调用：entries 自动多一条、day.cost 自动 +=（无需任何手工补账）。 */
    writeSession(HOME, 'entry-priced-2', [
      assistantMessage(1, OFF_PEAK_AT, 'official-api', 'deepseek-flash', usage(M)),
    ])
    report = await daily()
    assert.equal(report.status, 200, 'A2) second priced daily-usage 200')
    day = dayFromReport(report)
    assert.equal(day.cost, 2, 'A2) 第二笔自动累加：¥1 → ¥2')
    assert.equal(day.calls, 2, 'A2) calls 自动 1 → 2')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 2, 'A2) 两次调用共两条 entry')
    assert.equal(ledger.days[DAY].cost,
      ledger.entries.reduce((sum, entry) => sum + (entry.st === 'ok' ? entry.cost : 0), 0),
      'A2) day.cost 仍然是 Σentries')

    /* 无价 relay：plain-provider 没配倍率、unpriced-model 没价 → 只记 token + 欠账。 */
    writeSession(HOME, 'entry-unpriced', [
      assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'unpriced-model', usage(M)),
    ])
    report = await daily()
    assert.equal(report.status, 200, 'B) unpriced daily-usage 200')
    day = dayFromReport(report)
    assert.equal(day.input, 3 * M, 'B) 无价 token 仍累进 days.input')
    assert.equal(day.calls, 3, 'B) 无价调用仍计一次 calls')
    assert.equal(day.cost, 2, 'B) 无价调用不改变 days.cost')
    assert.equal(day.costByCurrency.CNY, 2, 'B) 无价调用不改变 costByCurrency')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 3, 'B) 无价调用也落一条 entry')
    assert.deepEqual(ledger.entries[2], {
      t: OFF_PEAK_AT,
      sid: 'entry-unpriced',
      p: 'plain-provider',
      m: 'unpriced-model',
      k: 'offPeak',
      tok: { i: M, cr: 0, cw: 0, o: 0 },
      cur: 'CNY',
      pv: 0,
      fv: 1,
      cost: null,
      st: 'unpriced',
    }, 'B) 无价 entry：token 在、cost=null、st=unpriced')
    assert.equal(ledger.days[DAY].unpricedByProvider, undefined, 'B) 欠账只记 unpriced entry，不写第二份 day 桶')
    assert.equal(ledger.days[DAY].unpriced, undefined, 'B) 新账不写老的 day.unpriced')
    assert.equal(ledger.days[DAY].cost, 2, 'B) 日合计仍是 base(0) + 两条 ok entry(1+1)')
    assert.equal(ledger.days[DAY].input, ledger.entries.reduce((sum, entry) => sum + entry.tok.i, 0),
      'B) 日 token 仍是 Σentries')
    console.log('A/B) 新用量 entry=' + String(ledger.entries.length)
      + '；days.input=' + String(day.input) + '；days.cost=' + String(day.cost))
  }

  /* ---------------------------------------------------------------- C：老 v4 台账无 entries */
  {
    const HOME = tempHome('legacy-v4')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const days = {
      [DAY]: dayBucket({ input: 12345, cacheRead: 6, cacheWrite: 7, output: 8, calls: 2, cost: 4.56, costByCurrency: { CNY: 4.56 } }),
    }
    writeLedger(HOME, {
      version: 4,
      updatedAt: 0,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      days,
      seen: {},
      sessions: {},
      files: {},
    })
    const handler = await loadHost(HOME, 'legacy-v4')
    const report = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(report.status, 200, 'C) old v4 daily-usage 200')
    const ledger = readLedger(HOME)
    assert.equal(ledger.version, 4, 'C) 没有 entries 的旧 v4 台账：version 仍是 4（不升版本）')
    assert.deepEqual(ledger.entries, [], 'C) 旧 v4 台账加载后 entries=[]')
    assert.equal(ledger.priceBookVersion, 0, 'C) 旧 v4 台账补 priceBookVersion=0')
    assert.equal(ledger.formulaVersion, 1, 'C) 旧 v4 台账补 formulaVersion=1')
    const migrated = ledger.days[DAY]
    assert.equal(migrated.base, undefined, 'C) 旧台账不建 base')
    assert.equal(migrated.cost, 4.56, 'C) 迁移后 day.cost 与原来完全一致')
    assert.deepEqual(migrated.costByCurrency, { CNY: 4.56 }, 'C) 迁移后分币种与原来一致')
    assert.equal(migrated.input, 12345, 'C) token 与原来一致')
    assert.equal(migrated.calls, 2, 'C) calls 与原来一致')
    console.log('C) 旧 v4 无 entries：version=' + String(ledger.version)
      + '，day.cost=' + String(migrated.cost) + '（无 base）')
  }

  /* ---------------------------------------------------------------- D：一年滚动 */
  {
    const HOME = tempHome('rollover')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const oldAt = Date.now() - 366 * 24 * 3600 * 1000
    const recentAt = Date.now() - 10 * 24 * 3600 * 1000
    const oldDate = (() => {
      const at = new Date(oldAt)
      return at.getFullYear() + '-' + String(at.getMonth() + 1).padStart(2, '0')
        + '-' + String(at.getDate()).padStart(2, '0')
    })()
    const oldDay = dayBucket({ input: 111, calls: 1, cost: 9.9, costByCurrency: { CNY: 9.9 } })
    writeLedger(HOME, {
      version: 4,
      updatedAt: 0,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 3,
      formulaVersion: 1,
      entries: [
        { t: oldAt, sid: 'old', p: 'official-api', m: 'deepseek-flash', k: 'offPeak', tok: { i: 111, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 3, fv: 1, cost: 9.9, st: 'ok' },
        { t: recentAt, sid: 'recent', p: 'official-api', m: 'deepseek-flash', k: 'offPeak', tok: { i: 222, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 3, fv: 1, cost: 2.2, st: 'ok' },
      ],
      days: { [oldDate]: oldDay },
      seen: {},
      sessions: {},
      files: {},
    })
    const handler = await loadHost(HOME, 'rollover')
    const report = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(report.status, 200, 'D) rollover daily-usage 200')
    const ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 1, 'D) >365 天旧 entry 被删，只留最近一条')
    assert.equal(ledger.entries[0].t, recentAt, 'D) 保留的是最近那条 entry')
    assert.equal(ledger.days[oldDate].cost, oldDay.cost, 'D) 滚动后 day.cost 不变（9.9）')
    assert.equal(ledger.days[oldDate].base, undefined, 'D) 滚动不建 base')
    assert.equal(ledger.days[oldDate].input, oldDay.input, 'D) token 也不变')
    assert.equal(ledger.days[oldDate].calls, oldDay.calls, 'D) calls 也不变')
    console.log('D) 滚动：entries 2 → ' + String(ledger.entries.length) + '，day.cost=' + String(ledger.days[oldDate].cost))
  }

  /* ---------------------------------------------------------------- E：价目版本 */
  {
    const HOME = tempHome('price-version')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const handler = await loadHost(HOME, 'price-version')
    const daily = () => hit(handler, API + '/daily-usage?force=1')
    const postPrices = (models) => hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models }),
    })
    let report = await daily()
    assert.equal(report.status, 200, 'E) initial daily-usage 200')
    let ledger = readLedger(HOME)
    assert.equal(ledger.priceBookVersion, 0, 'E) 初始 priceBookVersion=0')

    let posted = await postPrices({ 'pv-model': priceEntry(1, 'USD') })
    assert.equal(posted.status, 200, 'E) first POST /api/prices 200')
    assert.equal(posted.body.changed, true, 'E) first price change detected')
    ledger = readLedger(HOME)
    assert.equal(ledger.priceBookVersion, 1, 'E) 第一次改价 priceBookVersion +1')

    writeSession(HOME, 'pv-one', [
      assistantMessage(1, OFF_PEAK_AT, 'official-api', 'pv-model', usage(M)),
    ])
    report = await daily()
    assert.equal(report.status, 200, 'E) pv-one daily-usage 200')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 1, 'E) pv-one entry 已落盘')
    assert.equal(ledger.entries[0].pv, 1, 'E) 改价后的 entry 使用新 pv=1')
    assert.equal(ledger.entries[0].cur, 'USD', 'E) entry.cur 取模型条目币种 USD')
    assert.equal(ledger.entries[0].cost, 1, 'E) USD 模型 1M 输入 = $1')
    assert.equal(ledger.entries[0].st, 'ok', 'E) st=ok')

    posted = await postPrices({ 'pv-model': priceEntry(2, 'USD') })
    assert.equal(posted.status, 200, 'E) second POST /api/prices 200')
    ledger = readLedger(HOME)
    assert.equal(ledger.priceBookVersion, 2, 'E) 第二次改价 priceBookVersion 再 +1')

    writeSession(HOME, 'pv-two', [
      assistantMessage(1, OFF_PEAK_AT, 'official-api', 'pv-model', usage(M)),
    ])
    report = await daily()
    assert.equal(report.status, 200, 'E) pv-two daily-usage 200')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 2, 'E) pv-two entry 已落盘')
    assert.equal(ledger.entries[0].pv, 1, 'E) 历史 entry 的 pv 不被改写')
    assert.equal(ledger.entries[1].pv, 2, 'E) 最新 entry 使用 pv=2')
    assert.equal(ledger.entries[1].cost, 2, 'E) 新价 $2/1M 生效，且只作用于新 entry')
    console.log('E) 价目版本：0 → 1 → 2，entries pv=' + String(ledger.entries.map((one) => one.pv).join(',')))
  }

  /* ---------------------------------------------------------------- F：旧欠账迁移不双计 calls
   * 旧日桶 calls=1、1M token 里有 1 条欠账；迁移成 1 条 unpriced entry 后
   * base 必须同时扣 token 与 calls，rederive 后该天 calls 仍是 1（bug 时 2）。
   */
  {
    const HOME = tempHome('legacy-calls')
    writeProfile(HOME)
    fs.mkdirSync(path.join(HOME, 'sessions'), { recursive: true })
    const debt = [{
      provider: 'official-api', model: 'debt-model', feeMultiplier: 1, peak: null,
      offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
    }]
    writeLedger(HOME, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: { [DAY]: dayBucket({ input: M, calls: 1, cost: 0, costByCurrency: {}, unpricedByProvider: debt }) },
      seen: {},
      sessions: {},
      files: {},
    })
    const before = readLedger(HOME)
    assert.equal(before.days[DAY].calls, 1, 'F) 迁移前：旧日桶 calls=1')
    assert.equal(before.entries.length, 0, 'F) 迁移前：没有 entries')
    const handler = await loadHost(HOME, 'legacy-calls')
    const report = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(report.status, 200, 'F) 迁移后 daily-usage 200')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 1, 'F) 1 条旧欠账迁移成 1 条 unpriced entry')
    assert.equal(ledger.entries[0].st, 'unpriced', 'F) 迁移条目状态 unpriced')
    assert.equal(ledger.entries[0].tok.i, M, 'F) 欠账 token 1M 保留')
    assert.equal(ledger.days[DAY].base, undefined, 'F) 不建 base（旧日桶 token 原样）')
    assert.equal(ledger.days[DAY].calls, 1, 'F) 迁移后 calls=1（不双计；bug 时 2）')
    assert.equal(ledger.days[DAY].input, M, 'F) 迁移后 token=1M（不双计）')

    /* 旧欠账（t≤frozenThroughMs）只要配上了价，也自动补算成钱（新口径：欠账不分新老）。 */
    const posted = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'debt-model': priceEntry(1) } }),
    })
    assert.equal(posted.status, 200, 'F) 补价 POST /api/prices 200')
    assert.deepEqual(posted.body.settled, { entries: 1, amount: 1 }, 'F) 旧欠账配价后自动结算成钱')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries[0].st, 'ok', 'F) 旧欠账结算后变 ok')
    assert.equal(ledger.entries[0].cost, 1, 'F) 旧欠账 cost=¥1')
    assert.equal(ledger.days[DAY].calls, 1, 'F) 补价后 calls 仍 1（不双计）')
    assert.equal(ledger.days[DAY].cost, 1, 'F) 补价后旧日 cost=¥1')
    const second = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(second.status, 200, 'F) 再扫 daily-usage 200')
    assert.equal(readLedger(HOME).days[DAY].calls, 1, 'F) 再扫 calls 仍 1（幂等）')
    assert.equal(readLedger(HOME).days[DAY].cost, 1, 'F) 再扫 cost 仍 ¥1（幂等，不重复加钱）')
    console.log('F) 旧欠账迁移 calls：before=1 → after=1（1 条 entry），配价后结算 ¥1 且幂等')
  }

  /* ---------------------------------------------------------------- G：回扫同会话同 token 两次调用
   * v2 台账只有日桶（2M / calls=2），日志里同一 session 两次 alpha-x 各 1M。
   * 回扫必须生成 2 条 unpriced entry、合计 2M；bug 时 identity 缺时间/seq，只生成 1 条 1M。
   */
  {
    const HOME = tempHome('backfill-duplicate')
    writeProfile(HOME)
    writeSession(HOME, 'same-session', [
      assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'alpha-x', usage(M)),
      assistantMessage(2, OFF_PEAK_AT, 'plain-provider', 'alpha-x', usage(M)),
    ])
    writeLedger(HOME, {
      version: 2,
      updatedAt: 1,
      priceFingerprint: '',
      days: { [DAY]: dayBucket({ input: 2 * M, calls: 2, cost: 0 }) },
      seen: { 'same-session': [1, 2] },
      sessions: { 'same-session': { last: OFF_PEAK_AT } },
      files: {},
    })
    const handler = await loadHost(HOME, 'backfill-duplicate')
    const report = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(report.status, 200, 'G) v2 回扫 daily-usage 200')
    const ledger = readLedger(HOME)
    const debts = ledger.entries.filter((entry) => entry.st === 'unpriced' && entry.m === 'alpha-x')
    assert.equal(debts.length, 2, 'G) 两次同 token 调用生成 2 条 unpriced entry（bug 时 1 条）')
    assert.deepEqual(debts.map((entry) => entry.tok.i), [M, M], 'G) 每条 token 1M')
    assert.equal(debts.reduce((sum, entry) => sum + entry.tok.i, 0), 2 * M,
      'G) 欠账 token 合计 2M（bug 时 1M）')
    assert.equal(ledger.days[DAY].input, 2 * M, 'G) day token 仍是 2M（base 0 + entries 2M）')
    assert.equal(ledger.days[DAY].calls, 2, 'G) day calls 仍是 2（不双计）')
    assert.equal(ledger.days[DAY].base, undefined, 'G) 不建 base')
    console.log('G) 回扫重复同 token：entries 1 → 2，欠账 token 1M → 2M')
  }

  /* ---------------------------------------------------------------- H：v3 迁移 + 回扫不二次追加
   * v3 台账同一天只有 1M / calls=1 的旧欠账（day.unpriced）。迁移先生成 1 条 legacy entry，
   * 回扫同一事件时必须按 provider+model+tier+token 总量抵扣，不能再追加一条（否则 2M / 2 条）。
   */
  {
    const HOME = tempHome('v3-double')
    writeProfile(HOME)
    writeSession(HOME, 'v3-session', [
      assistantMessage(1, OFF_PEAK_AT, 'plain-provider', 'alpha-x', usage(M)),
    ])
    const zero = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    writeLedger(HOME, {
      version: 3,
      updatedAt: 1,
      priceFingerprint: '',
      days: {
        [DAY]: {
          input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1, cost: 0,
          unpriced: { 'alpha-x': { peak: zero, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 } } },
        },
      },
      seen: { 'v3-session': [1] },
      sessions: { 'v3-session': { last: OFF_PEAK_AT } },
      files: {},
    })
    const handler = await loadHost(HOME, 'v3-double')
    const report = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(report.status, 200, 'H) v3 迁移 + 回扫 daily-usage 200')
    const ledger = readLedger(HOME)
    const debts = ledger.entries.filter((entry) => entry.st === 'unpriced' && entry.m === 'alpha-x')
    assert.equal(debts.length, 1, 'H) v3 旧欠账只保留 1 条 entry（bug 时 2 条）')
    assert.equal(debts[0].tok.i, M, 'H) 欠账 token 1M（不翻倍；bug 时 2M）')
    assert.equal(debts[0].sid, 'legacy-unpriced', 'H) 保留的是迁移出的 legacy entry')
    assert.equal(ledger.days[DAY].input, M, 'H) day token 1M（原值，不翻倍）')
    assert.equal(ledger.days[DAY].calls, 1, 'H) day calls=1（原值，不双计）')
    assert.equal(ledger.days[DAY].base, undefined, 'H) 不建 base')
    console.log('H) v3 迁移 + 回扫：entries 2 → 1，欠账 token 2M → 1M（不二次追加）')
  }

  console.log('= verify-ledger-entries 通过')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
