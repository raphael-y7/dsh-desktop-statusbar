/*
 * 历史账「零自动重建 + 仅手动重建」验收（替换旧的 v4 自动审计用例）。
 *
 * 用户红线：**旧账一律冻结，绝不自动改；只有用户发现某笔有问题并显式要求时才手动重算。**
 * 因此本文件钉住：
 *   A. 旧台账（v4 无 entries）加载 + 完整日志 + platformFees 齐全：days 逐字段原样、
 *      entries=[]、providerPricingAuditVersion 不自动推进、不自动重建。
 *   B. v3→v4 迁移：旧日桶数字原样搬进 base；即使 costByCurrencyBackfill='pending'
 *      也绝不自动读日志重建；金额取整不丢钱。
 *   C. POST /api/recompute-history {mode:'rebuild-from-logs', from, to}：
 *      只重建指定区间、只按区间内日志生成 entries；区间外一个数字都不动。
 *   D. 日志缺失 / 坏帧 / 重复日志：证据不全的天跳过保留原值，不双计、不清零。
 *   E. 普通 relay 缺平台倍率、模型缺价：整天跳过，原值冻结。
 *   F. 手动 recompute（pv / fv / model+日期区间）只改命中的已有 entries。
 *   G. 一年滚动：过期 entry 并入 base，day.cost 不变（单一来源：只有 rederiveDay 写日汇总）。
 *
 * Run: node tests/verify-audit-rebuild.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const zlib = require('node:zlib')

const ROOT = path.join(__dirname, '..')
const INDEX = path.join(ROOT, 'lib', 'index.js')
const API = '/dsh-desktop-statusbar/api'
const M = 1000000
const BEIJING = 8 * 3600 * 1000
const TEMP_HOMES = []

function tempHome(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-audit-rebuild-' + name + '-'))
  TEMP_HOMES.push(dir)
  return dir
}

function pad2(value) {
  return value < 10 ? '0' + String(value) : String(value)
}

function dateKeyOf(ms) {
  const one = new Date(ms + BEIJING)
  return one.getUTCFullYear() + '-' + pad2(one.getUTCMonth() + 1) + '-' + pad2(one.getUTCDate())
}

/* 昨天 20:00（北京时间，空闲价）→ 一定在扫描窗口内，且与真实时钟的“昨天”一致。 */
const bjNow = new Date(Date.now() + BEIJING)
const OFF_PEAK_AT = Date.UTC(
  bjNow.getUTCFullYear(), bjNow.getUTCMonth(), bjNow.getUTCDate() - 1, 12, 0, 0
)

function writeSessionFile(home, id, fileName, events) {
  const dir = path.join(home, 'sessions', id)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', id, parentSession: null }
  const lines = [header].concat(events).map((event) => JSON.stringify(event))
  fs.writeFileSync(path.join(dir, fileName), zlib.zstdCompressSync(Buffer.from(lines.join('\n') + '\n')))
}

function writeSession(home, id, events) {
  writeSessionFile(home, id, 'usage.jsonl.zstd', events)
}

/** 写一个无法解压的“坏日志”（没有 zstd 帧头）。 */
function writeCorruptSession(home, id) {
  const dir = path.join(home, 'sessions', id)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), Buffer.from('this is not a zstd frame'))
}

/** 多帧日志：每行一个独立 zstd 帧；corruptFrame 指定的帧截掉最后一字节。 */
function writeMultiFrameSession(home, id, events, corruptFrame) {
  const dir = path.join(home, 'sessions', id)
  fs.mkdirSync(dir, { recursive: true })
  const header = { type: 'session', id, parentSession: null }
  const frames = [header].concat(events).map((event) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(event) + '\n')))
  if (corruptFrame !== undefined) frames[corruptFrame] = frames[corruptFrame].subarray(0, frames[corruptFrame].length - 1)
  fs.writeFileSync(path.join(dir, 'usage.jsonl.zstd'), Buffer.concat(frames))
}

function assistantMessage(seq, time, provider, model, inputTokens = M) {
  const source = { kind: 'model', model }
  if (provider !== undefined) source.provider = provider
  return {
    type: 'assistant/message',
    seq,
    time,
    data: { turn: 1, step: seq, message: { source }, usage: { inputTokens } },
  }
}

function tierPrice(input, output = 0, fee) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output }
  const entry = { tiered: false, currency: 'CNY', peak: { ...tier }, offPeak: { ...tier } }
  if (fee !== undefined) {
    entry.feeConfigured = true
    entry.feeMultiplier = fee
  }
  return entry
}

/** 台账 `priceFingerprint` 的 fp4 格式（与 host 的 fingerprintOf 等价，只覆盖本测试用到的字段）。 */
function bookFingerprint(book) {
  const rows = []
  for (const name of Object.keys(book).sort()) {
    const one = book[name]
    const tierOf = (t) => (t === null || t === undefined ? null : [t.input, t.cacheRead, t.cacheWrite, t.output])
    const peak = tierOf(one.peak)
    const offPeak = tierOf(one.offPeak)
    if (peak === null && offPeak === null) continue
    rows.push([
      name, peak !== null ? peak : offPeak, offPeak !== null ? offPeak : peak,
      one.tiered === false ? 0 : 1, one.currency === 'USD' ? 'USD' : 'CNY',
      typeof one.feeMultiplier === 'number' ? one.feeMultiplier : null,
      one.feeConfigured === true ? 1 : 0,
    ])
  }
  return 'fp4:' + JSON.stringify(rows)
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

async function loadHost(home, tag, options = {}) {
  process.env.DSH_HOME = home
  globalThis.setInterval = () => 0
  const previousFormula = process.env.DSH_STATUS_FORMULA_VERSION
  if (options.formulaVersion !== undefined) process.env.DSH_STATUS_FORMULA_VERSION = String(options.formulaVersion)
  /* tag 让同一个测试文件里多个 HOME 各拿一个全新的模块实例（模块级 clientPlatformFees 等重置）。 */
  const mod = await import('file:///' + INDEX.replace(/\\/g, '/') + '?audit-rebuild=' + encodeURIComponent(tag))
  if (previousFormula === undefined) delete process.env.DSH_STATUS_FORMULA_VERSION
  else process.env.DSH_STATUS_FORMULA_VERSION = previousFormula
  let handler = null
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(null, { status: 503 })
  try {
    mod.apply({
      logger: { info() {}, warn() {}, error(...args) { console.error('[host]', ...args) } },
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
  return { mod, handler }
}

function writeProfile(home) {
  const dir = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai # audit-rebuild fixture',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      orbi:',
    '        baseURL: https://orbi.invalid/v1',
    '      selen:',
    '        baseURL: https://selen.invalid/v1',
    '      plain-provider:',
    '        baseURL: https://plain.invalid/v1',
    '      official-api:',
    '        baseURL: https://api.deepseek.com/v1',
    '      foo-magpie:',
    '        baseURL: https://foo-magpie.invalid/v1',
  ].join('\n'))
}

function writeLedger(home, ledger) {
  const dir = path.join(home, 'dsh-status-bar')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'usage-ledger.json'), JSON.stringify(ledger))
}

function writePlatformFees(home, fees) {
  const dir = path.join(home, 'dsh-status-bar')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'platform-fees.json'), JSON.stringify({ version: 1, fees }))
}

function readLedger(home) {
  return JSON.parse(fs.readFileSync(path.join(home, 'dsh-status-bar', 'usage-ledger.json'), 'utf8'))
}

function near(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-9, message + '（实际 ' + String(actual) + '，期望 ' + String(expected) + '）')
}

/** 一个日桶的全部金额/用量字段（“逐字段一致”用）。 */
function numbersOf(day) {
  if (day === null || day === undefined) return null
  return {
    cost: day.cost,
    costByCurrency: day.costByCurrency,
    input: day.input,
    cacheRead: day.cacheRead,
    cacheWrite: day.cacheWrite,
    output: day.output,
    calls: day.calls,
  }
}

function entriesOn(ledger, at) {
  return (Array.isArray(ledger.entries) ? ledger.entries : []).filter((entry) =>
    entry !== null && typeof entry === 'object' && typeof entry.t === 'number' && dateKeyOf(entry.t) === dateKeyOf(at))
}

function dayBucket(overrides = {}) {
  return {
    input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0,
    cost: 0, costByCurrency: {},
    ...overrides,
  }
}

function seedDay(cost, input = M, calls = 1) {
  return { input, cacheRead: 0, cacheWrite: 0, output: 0, calls, cost, costByCurrency: { CNY: cost } }
}

async function main() {
  /* ================================================================ A
   * 旧 v4 台账（无 entries）+ 完整日志 + platformFees 齐全：
   * 默认加载/扫描必须**零改动**（这正是不再自动重建的核心断言）。
   */
  {
    const HOME = tempHome('load-zero')
    writeProfile(HOME)
    const at = OFF_PEAK_AT - 30 * 24 * 3600 * 1000
    const day = dateKeyOf(at)
    writeSession(HOME, 'clean-orbi', [assistantMessage(1, at, 'orbi', 'm5-shared-model')])
    writeSession(HOME, 'clean-selen', [assistantMessage(1, at, 'selen', 'm5-shared-model')])
    const book = { 'm5-shared-model': tierPrice(1, 0, 2) }
    writePlatformFees(HOME, { Orbi: { 'm5-shared-model': 0.3 }, Selen: { 'm5-shared-model': 2 } })
    writeLedger(HOME, {
      version: 4,
      /* A 验证的是“可信 updatedAt + 旧日志已被上次记账覆盖”：预标记只对可信时间生效。
         不可信 updatedAt=1/未来 的路径由 A2 和 verify-frozen-boundary 的 D/E 覆盖。 */
      updatedAt: Date.now(),
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      /* 故意留 pending：旧版的自动分币种重建通道已经删除，这个标记绝不能再触发重算。 */
      costByCurrencyBackfill: 'pending',
      providerPricingAuditVersion: 2,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: { [day]: seedDay(4, 2 * M, 2) },
      seen: { 'clean-orbi': [1], 'clean-selen': [1] },
      sessions: {},
      files: {},
    })
    const before = numbersOf(readLedger(HOME).days[day])
    const beforeRaw = fs.readFileSync(path.join(HOME, 'dsh-status-bar', 'usage-ledger.json'), 'utf8')
    const { handler } = await loadHost(HOME, 'load-zero')
    const res = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(res.status, 200, 'A) daily-usage 200')
    /* 日志文件完整存在；新区模型允许重读，但冻结闸门必须让旧事件一条都不入账。 */
    assert.ok(fs.existsSync(path.join(HOME, 'sessions', 'clean-orbi', 'usage.jsonl.zstd')), 'A) 日志文件完整存在')
    assert.ok(res.body.scannedFiles >= 1, 'A) 旧日志被真实扫描（不是靠预标记跳过）')
    const after = readLedger(HOME)
    assert.equal(Object.keys(after.files).length, 2, 'A) 两个旧日志文件被登记为已处理')
    assert.deepStrictEqual(numbersOf(after.days[day]), before,
      'A) 加载/扫描后 days 的 cost/costByCurrency/tokens/calls 逐字段原样')
    assert.equal(after.entries.length, 0, 'A) 不生成任何 entry')
    assert.equal(after.days[day].base, undefined, 'A) 不再建 base（days 本身就是权威合计）')
    assert.equal(after.providerPricingAuditVersion, undefined, 'A) 废弃的 providerPricingAuditVersion 不再写入')
    assert.equal(fs.existsSync(path.join(HOME, 'dsh-status-bar', 'usage-ledger.json.bak-provider-pricing')), false,
      'A) 不创建 .bak-provider-pricing')
    /* 金额/用量完全一致；base 是迁移新加的承载字段（值等于旧日桶），不属于“变化”。 */
    const beforeLedger = JSON.parse(beforeRaw)
    assert.deepStrictEqual(numbersOf(beforeLedger.days[day]), numbersOf(after.days[day]),
      'A) 读取前后 days[day] 的金额/用量逐字段一致')
    console.log('A) 旧 v4 + 完整日志 + platformFees：金额 4 / 2M / calls 2 逐字段不变，entries=0')

    /* A2：更极端 —— 旧台账连 entries 字段都没有、seen 也为空，但日志完整。
       加载时必须把“盘上已有日志”视为旧账已覆盖，绝不补 entries；金额逐字段不变。 */
    const HOME2 = tempHome('load-zero-empty-seen')
    writeProfile(HOME2)
    const at2 = OFF_PEAK_AT - 28 * 24 * 3600 * 1000
    const day2 = dateKeyOf(at2)
    writeSession(HOME2, 'legacy-orbi', [assistantMessage(1, at2, 'orbi', 'm5-shared-model')])
    writePlatformFees(HOME2, { Orbi: { 'm5-shared-model': 0.3 } })
    writeLedger(HOME2, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'pending',
      providerPricingAuditVersion: 3,
      days: { [day2]: seedDay(4, M, 1) },
      /* 关键：seen 为空、entries 字段完全不存在。 */
      seen: {},
      sessions: {},
      files: {},
    })
    const before2 = numbersOf(readLedger(HOME2).days[day2])
    const host2 = await loadHost(HOME2, 'load-zero-empty-seen')
    const res2 = await hit(host2.handler, API + '/daily-usage?force=1')
    assert.equal(res2.status, 200, 'A2) daily-usage 200')
    const after2 = readLedger(HOME2)
    assert.deepStrictEqual(numbersOf(after2.days[day2]), before2,
      'A2) seen 为空 + 日志完整：days 金额/用量逐字段仍原样')
    assert.equal(after2.entries.length, 0, 'A2) 不生成任何 entry')
    assert.equal(after2.days[day2].cost, 4, 'A2) 日合计原值 4')
    assert.ok(Object.keys(after2.files).length > 0, 'A2) 老日志被标记为已处理（日后追加仍可扫描）')
    console.log('A2) 老形状台账 + seen 为空 + 完整日志：仍零改动、entries=0')
  }

  /* ================================================================ B
   * v3→v4 迁移：旧金额原样进 base（取整不丢钱），不自动分币种、不自动重建。
   */
  {
    const HOME = tempHome('migrate-zero')
    writeProfile(HOME)
    const at = OFF_PEAK_AT - 29 * 24 * 3600 * 1000
    const day = dateKeyOf(at)
    writeSession(HOME, 'migrate-session', [assistantMessage(1, at, 'orbi', 'm5-shared-model')])
    const book = { 'm5-shared-model': tierPrice(1, 0, 2) }
    writePlatformFees(HOME, { Orbi: { 'm5-shared-model': 0.3 } })
    writeLedger(HOME, {
      version: 3,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      days: { [day]: { input: 2 * M, cacheRead: 7, cacheWrite: 9, output: 11, calls: 3, cost: 107.77 } },
      seen: { 'migrate-session': [1] },
      sessions: {},
      files: {},
    })
    const before = numbersOf(readLedger(HOME).days[day])
    const { handler } = await loadHost(HOME, 'migrate-zero')
    const res = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(res.status, 200, 'B) daily-usage 200')
    const after = readLedger(HOME)
    assert.equal(after.version, 4, 'B) 迁移后版本号=4')
    assert.deepStrictEqual(numbersOf(after.days[day]), before,
      'B) v3 旧日桶的金额/Token/calls 逐字段原样（costByCurrency 原本没有 → 保持缺失，不自动补）')
    assert.equal(after.days[day].cost, 107.77, 'B) 取整不丢钱：107.77 原样')
    assert.equal(after.days[day].base, undefined, 'B) 不建 base（旧日桶原样保留）')
    assert.equal(after.entries.length, 0, 'B) 不自动生成 entries（即使日志完整）')
    assert.equal(after.costByCurrencyBackfill, undefined, 'B) 废弃的 costByCurrencyBackfill 不再写入')
    console.log('B) v3→v4：107.77 / 2M+extra / calls 3 原样迁移，entries=0')
  }

  /* ================================================================ C
   * 手动 rebuild-from-logs：只改指定区间，按 provider-aware 口径正确重建；
   * 区间外的天一个字节都不动；重复调用幂等。
   */
  {
    const HOME = tempHome('manual-range')
    writeProfile(HOME)
    const atOne = OFF_PEAK_AT - 31 * 24 * 3600 * 1000
    const atTwo = OFF_PEAK_AT - 32 * 24 * 3600 * 1000
    const atOut = OFF_PEAK_AT - 33 * 24 * 3600 * 1000
    const dayOne = dateKeyOf(atOne)
    const dayTwo = dateKeyOf(atTwo)
    const dayOut = dateKeyOf(atOut)
    writeSession(HOME, 'range-orbi', [assistantMessage(1, atOne, 'orbi', 'm5-shared-model')])
    writeSession(HOME, 'range-selen', [assistantMessage(1, atOne, 'selen', 'm5-shared-model')])
    writeSession(HOME, 'range-two', [assistantMessage(1, atTwo, 'orbi', 'm5-shared-model')])
    writeSession(HOME, 'range-out', [assistantMessage(1, atOut, 'orbi', 'm5-shared-model')])
    const book = { 'm5-shared-model': tierPrice(1, 0, 2) }
    writePlatformFees(HOME, { Orbi: { 'm5-shared-model': 0.3 }, Selen: { 'm5-shared-model': 2 } })
    writeLedger(HOME, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 3,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [dayOne]: seedDay(4, 2 * M, 2),
        [dayTwo]: seedDay(1, M, 1),
        [dayOut]: seedDay(7.77, M, 1),
      },
      seen: { 'range-orbi': [1], 'range-selen': [1], 'range-two': [1], 'range-out': [1] },
      sessions: {},
      files: {},
    })
    const { handler } = await loadHost(HOME, 'manual-range')
    await hit(handler, API + '/daily-usage?force=1')
    const before = readLedger(HOME)
    assert.equal(before.days[dayOne].cost, 4, 'C) 默认 daily 前：旧值 4')
    assert.equal(before.days[dayTwo].cost, 1, 'C) 默认 daily 前：旧值 1')
    assert.equal(before.days[dayOut].cost, 7.77, 'C) 默认 daily 前：旧值 7.77')

    const res = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayTwo, to: dayOne }),
    })
    assert.equal(res.status, 200, 'C) 手动 rebuild-from-logs 200')
    assert.equal(res.body.mode, 'rebuild-from-logs', 'C) 返回 mode')
    assert.equal(res.body.rebuiltDays, 2, 'C) 只重建区间内 2 天')
    const after = readLedger(HOME)
    near(after.days[dayOne].cost, 2.3, 'C) 区间内 dayOne：4 → Orbi0.3+Selen2 = 2.3')
    near(after.days[dayOne].costByCurrency.CNY, 2.3, 'C) dayOne CNY 分桶 2.3')
    near(after.days[dayTwo].cost, 0.3, 'C) 区间内 dayTwo：1 → 0.3')
    assert.equal(after.days[dayTwo].input, M, 'C) dayTwo token 保持 1M')
    assert.equal(after.days[dayTwo].calls, 1, 'C) dayTwo calls 保持 1')
    assert.equal(after.days[dayOut].cost, 7.77, 'C) 区间外 dayOut 原值 7.77 绝不动')
    assert.equal(after.days[dayOut].base, undefined, 'C) 区间外 dayOut 不建 base、原值保留')
    assert.equal(entriesOn(after, atOut).length, 0, 'C) 区间外不生成 entry')
    assert.equal(entriesOn(after, atOne).length, 2, 'C) dayOne 生成 2 条 entry')
    assert.equal(entriesOn(after, atTwo).length, 1, 'C) dayTwo 生成 1 条 entry')
    for (const key of [dayOne, dayTwo]) {
      assert.equal(after.days[key].base, undefined, 'C) 重建天不建 base')
      assert.equal(after.days[key].cost, entriesOn(after, key === dayOne ? atOne : atTwo)
        .reduce((sum, entry) => sum + (entry.st === 'ok' ? entry.cost : 0), 0), 'C) day.cost = Σentries')
    }
    assert.equal(after.providerPricingAuditVersion, undefined, 'C) 废弃字段不再写入')

    const firstRaw = fs.readFileSync(path.join(HOME, 'dsh-status-bar', 'usage-ledger.json'), 'utf8')
    const again = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayTwo, to: dayOne }),
    })
    assert.equal(again.status, 200, 'C) 第二次手动重建 200')
    assert.equal(again.body.rebuiltDays, 0, 'C) 第二次手动重建 no-op')
    assert.equal(fs.readFileSync(path.join(HOME, 'dsh-status-bar', 'usage-ledger.json'), 'utf8'), firstRaw,
      'C) 幂等：第二次调用台账字节一致')
    console.log('C) 手动重建区间：dayOne 4→2.3、dayTwo 1→0.3，区间外 7.77 不动；第二次幂等')
  }

  /* ================================================================ D
   * 日志缺失 / 坏帧 / 重复日志：不完整的天保留原值；重复文件同一事件只算一次。
   */
  {
    const HOME = tempHome('manual-partial')
    writeProfile(HOME)
    const atMissing = OFF_PEAK_AT - 50 * 24 * 3600 * 1000
    const atCorrupt = OFF_PEAK_AT - 51 * 24 * 3600 * 1000
    const atGood = OFF_PEAK_AT - 49 * 24 * 3600 * 1000
    const dayMissing = dateKeyOf(atMissing)
    const dayCorrupt = dateKeyOf(atCorrupt)
    const dayGood = dateKeyOf(atGood)
    writeSession(HOME, 'partial-a', [assistantMessage(1, atMissing, 'orbi', 'm5-shared-model')])
    /* partial-b 的日志“缺失”：台账里已记账，但盘上没有文件。 */
    writeSession(HOME, 'partial-c', [assistantMessage(1, atCorrupt, 'orbi', 'm5-shared-model')])
    writeCorruptSession(HOME, 'partial-d')
    writeSession(HOME, 'partial-good', [assistantMessage(1, atGood, 'orbi', 'm5-shared-model')])
    const book = { 'm5-shared-model': tierPrice(1, 0, 2) }
    writePlatformFees(HOME, { Orbi: { 'm5-shared-model': 0.3 } })
    const seed2 = (cost) => ({ input: 2 * M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 2, cost, costByCurrency: { CNY: cost } })
    writeLedger(HOME, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 3,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [dayMissing]: seed2(0.6),
        [dayCorrupt]: seed2(0.6),
        [dayGood]: { input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1, cost: 1, costByCurrency: { CNY: 1 } },
      },
      seen: { 'partial-a': [1], 'partial-b': [1], 'partial-c': [1], 'partial-d': [1], 'partial-good': [1] },
      sessions: {},
      files: {},
    })
    const { handler } = await loadHost(HOME, 'manual-partial')
    const res = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayCorrupt, to: dayGood }),
    })
    assert.equal(res.status, 200, 'D) 手动重建 200')
    assert.equal(res.body.rebuiltDays, 1, 'D) 只重建日志完整的那一天')
    assert.ok(res.body.skippedDays >= 2, 'D) 至少跳过 2 天（缺日志/坏帧），实际 ' + String(res.body.skippedDays))
    const after = readLedger(HOME)
    near(after.days[dayMissing].cost, 0.6, 'D) 删会话那天 token 对不上：cost 原样 0.6（绝不 0.6→0.3）')
    near(after.days[dayMissing].costByCurrency.CNY, 0.6, 'D) 删会话那天分桶原样 0.6')
    near(after.days[dayCorrupt].cost, 0.6, 'D) 整文件坏那天 token 对不上：cost 原样 0.6')
    near(after.days[dayGood].cost, 0.3, 'D) 日志完整的天照常重建：1 → 0.3')
    assert.equal(after.days[dayMissing].base, undefined, 'D) 跳过天不建 base')
    assert.equal(after.days[dayCorrupt].base, undefined, 'D) 坏帧天不建 base')
    assert.equal(entriesOn(after, atMissing).length, 0, 'D) 跳过天不生成 entry')
    assert.equal(entriesOn(after, atCorrupt).length, 0, 'D) 坏帧天不生成 entry')
    console.log('D) 缺日志/坏帧：0.6 保持；完整天 1→0.3（不双计、不清零）')

    /* 重复日志：同一会话两份文件同一事件 → 只能算一次 0.3，不能 0.6。 */
    const HOME_DUP = tempHome('manual-dup')
    writeProfile(HOME_DUP)
    const atDup = OFF_PEAK_AT - 54 * 24 * 3600 * 1000
    const dayDup = dateKeyOf(atDup)
    const event = assistantMessage(1, atDup, 'orbi', 'm5-shared-model')
    writeSessionFile(HOME_DUP, 'dup-session', 'usage.jsonl.zstd', [event])
    writeSessionFile(HOME_DUP, 'dup-session', 'usage-copy.jsonl.zstd', [event])
    writePlatformFees(HOME_DUP, { Orbi: { 'm5-shared-model': 0.3 } })
    writeLedger(HOME_DUP, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 3,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: { [dayDup]: { input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1, cost: 0.3, costByCurrency: { CNY: 0.3 } } },
      seen: { 'dup-session': [1] },
      sessions: {},
      files: {},
    })
    const dupHost = await loadHost(HOME_DUP, 'manual-dup')
    const dupRes = await hit(dupHost.handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayDup, to: dayDup }),
    })
    assert.equal(dupRes.status, 200, 'D2) 重复日志重建 200')
    const dupAfter = readLedger(HOME_DUP)
    near(dupAfter.days[dayDup].cost, 0.3, 'D2) 同一会话两份日志同一事件：只算一次 0.3（绝不 0.6）')
    assert.equal(entriesOn(dupAfter, atDup).length, 1, 'D2) 只生成 1 条 entry')
    console.log('D2) 重复日志：重建 cost=' + String(dupAfter.days[dayDup].cost) + '（0.3，不是 0.6）')
  }

  /* ================================================================ E
   * 普通 relay 缺平台倍率 / 模型缺价：手动重建也要整天跳过，绝不按 0/官方价覆盖。
   */
  {
    const HOME = tempHome('manual-missing-fee')
    writeProfile(HOME)
    const atFee = OFF_PEAK_AT - 60 * 24 * 3600 * 1000
    const atPrice = OFF_PEAK_AT - 61 * 24 * 3600 * 1000
    const dayFee = dateKeyOf(atFee)
    const dayPrice = dateKeyOf(atPrice)
    writeSession(HOME, 'fee-missing', [assistantMessage(1, atFee, 'plain-provider', 'relay-model')])
    writeSession(HOME, 'price-missing', [assistantMessage(1, atPrice, 'official-api', 'unknown-model')])
    const book = { 'relay-model': tierPrice(1) }
    /* 空 platformFees：普通 relay 查不到倍率，必须整天跳过。 */
    writePlatformFees(HOME, {})
    writeLedger(HOME, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(book),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 3,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [dayFee]: seedDay(3, M, 1),
        [dayPrice]: seedDay(5, M, 1),
      },
      seen: { 'fee-missing': [1], 'price-missing': [1] },
      sessions: {},
      files: {},
    })
    const { handler } = await loadHost(HOME, 'manual-missing-fee')
    const res = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayPrice, to: dayFee }),
    })
    assert.equal(res.status, 200, 'E) 缺倍率/缺价重建 200')
    assert.equal(res.body.rebuiltDays, 0, 'E) 两天都因证据不足跳过')
    assert.equal(res.body.missingFeeDays, 1, 'E) 1 天缺平台倍率')
    assert.equal(res.body.missingPriceDays, 1, 'E) 1 天缺模型价')
    const after = readLedger(HOME)
    assert.equal(after.days[dayFee].cost, 3, 'E) 缺平台倍率的 relay 天保持 3（绝不清零）')
    assert.equal(after.days[dayFee].base, undefined, 'E) 缺倍率天不建 base')
    assert.equal(after.days[dayPrice].cost, 5, 'E) 缺价模型天保持 5')
    assert.equal(after.days[dayPrice].base, undefined, 'E) 缺价天不建 base')
    assert.equal(entriesOn(after, atFee).length, 0, 'E) 缺倍率天不生成 entry')
    assert.equal(entriesOn(after, atPrice).length, 0, 'E) 缺价天不生成 entry')
    console.log('E) 缺平台倍率/缺价：3、5 冻结，rebuiltDays=0')

    /* E2：旧欠账迁移后只有一条 unpriced entry；手动重建缺倍率也跳过 → 欠账绝不翻倍。 */
    const HOME_DEBT = tempHome('debt-replace')
    writeProfile(HOME_DEBT)
    const atDebt = OFF_PEAK_AT - 62 * 24 * 3600 * 1000
    const dayDebt = dateKeyOf(atDebt)
    writeSession(HOME_DEBT, 'debt-session', [assistantMessage(1, atDebt, 'plain-provider', 'm5-debt-model')])
    const debtBook = { 'm5-debt-model': tierPrice(1) }
    writePlatformFees(HOME_DEBT, { Orbi: { 'm5-shared-model': 0.3 } })
    writeLedger(HOME_DEBT, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(debtBook),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 3,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [dayDebt]: {
          input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1, cost: 0, costByCurrency: {},
          unpricedByProvider: [{
            provider: 'plain-provider', model: 'm5-debt-model', feeMultiplier: 1,
            peak: null, offPeak: { input: M, cacheRead: 0, cacheWrite: 0, output: 0 },
          }],
        },
      },
      seen: { 'debt-session': [1] },
      sessions: {},
      files: {},
    })
    const debtHost = await loadHost(HOME_DEBT, 'debt-replace')
    await hit(debtHost.handler, API + '/daily-usage?force=1')
    let debtAfter = readLedger(HOME_DEBT)
    assert.equal(debtAfter.entries.filter((one) => one.m === 'm5-debt-model' && one.st === 'unpriced').length, 1,
      'E2) 旧欠账迁移成且只成一条 unpriced entry')
    assert.equal(debtAfter.entries[0].tok.i, M, 'E2) 欠账 token 1M 不丢')
    assert.equal(debtAfter.days[dayDebt].calls, 1, 'E2) 迁移后 calls=1（不双计）')
    const debtRebuild = await hit(debtHost.handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayDebt, to: dayDebt }),
    })
    assert.equal(debtRebuild.body.skippedDays, 1, 'E2) 缺倍率手动重建跳过该天')
    debtAfter = readLedger(HOME_DEBT)
    assert.equal(debtAfter.entries.filter((one) => one.m === 'm5-debt-model' && one.st === 'unpriced').length, 1,
      'E2) 重建后欠账仍只有一条（绝不翻倍）')
    assert.equal(debtAfter.days[dayDebt].calls, 1, 'E2) 重建后 calls 仍 1')
    console.log('E2) 欠账不翻倍：1M → 1M，手动重建跳过缺倍率天')

    /* E3：Magpie 分支顺序 —— 平台倍率优先于 Magpie 默认 ×1（与实时 tokenCost 同序）。 */
    const HOME_MAGPIE = tempHome('magpie-order')
    writeProfile(HOME_MAGPIE)
    const atMagpie = OFF_PEAK_AT - 63 * 24 * 3600 * 1000
    const dayMagpie = dateKeyOf(atMagpie)
    writeSession(HOME_MAGPIE, 'foo-session', [assistantMessage(1, atMagpie, 'foo-magpie', 'foo-model')])
    const magpieBook = { 'foo-model': tierPrice(1) }
    writePlatformFees(HOME_MAGPIE, { 'foo-magpie': { 'foo-model': 0.3 } })
    writeLedger(HOME_MAGPIE, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: bookFingerprint(magpieBook),
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 3,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: { [dayMagpie]: seedDay(1, M, 1) },
      seen: { 'foo-session': [1] },
      sessions: {},
      files: {},
    })
    const magpieHost = await loadHost(HOME_MAGPIE, 'magpie-order')
    const magpieRebuild = await hit(magpieHost.handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: dayMagpie, to: dayMagpie }),
    })
    assert.equal(magpieRebuild.status, 200, 'E3) Magpie 分支手动重建 200')
    const magpieAfter = readLedger(HOME_MAGPIE)
    near(magpieAfter.days[dayMagpie].cost, 0.3, 'E3) foo-magpie + 平台 0.3：重建值 0.3（不是 Magpie 默认 1）')
    console.log('E3) Magpie 分支顺序：0.3（平台倍率优先）')
  }

  /* ================================================================ F
   * 手动 recompute：pv / fv / model+日期区间只改命中的已有 entries。
   */
  {
    const HOME = tempHome('manual-recompute')
    writeProfile(HOME)
    const atA = OFF_PEAK_AT - 70 * 24 * 3600 * 1000
    const atB = OFF_PEAK_AT - 71 * 24 * 3600 * 1000
    const dayA = dateKeyOf(atA)
    const dayB = dateKeyOf(atB)
    const entry = (at, sid, model, pv, cost) => ({
      t: at, sid, p: 'official-api', m: model, k: 'offPeak',
      tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv, fv: 1, cost, ps: 's' + String(cost).replace('.', '_'), st: 'ok',
    })
    const entries = [
      entry(atA, 'rc-a', 're-model', 1, 1),
      entry(atB, 'rc-b', 're-model', 2, 2),
      entry(atB, 'rc-c', 'other-model', 1, 3),
    ]
    const snap = (input) => ({ i: input, cr: 0, cw: 0, o: 0, mult: 1, cur: 'CNY' })
    writeLedger(HOME, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 1,
      formulaVersion: 1,
      entries,
      priceSnapshots: { s1: snap(1), s2: snap(2), s3: snap(3) },
      repairAudit: [],
      days: {
        [dayA]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }),
        [dayB]: dayBucket({ input: 2 * M, calls: 2, cost: 5, costByCurrency: { CNY: 5 } }),
      },
      seen: {},
      sessions: {},
      files: {},
    })
    const { handler } = await loadHost(HOME, 'manual-recompute')
    const pvRes = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ pv: 1, prices: { 're-model': tierPrice(4) } }),
    })
    assert.equal(pvRes.status, 200, 'F) pv 重算 200')
    assert.equal(pvRes.body.matched, 2, 'F) pv=1 命中 2 条（re-model 的两条 pv1 中只有一条？实际应为 2）')
    let after = readLedger(HOME)
    assert.equal(after.entries.find((one) => one.sid === 'rc-a').cost, 4, 'F) rc-a pv1 按新价 4 重算')
    assert.equal(after.entries.find((one) => one.sid === 'rc-b').cost, 2, 'F) rc-b pv2 不命中，保持 2')
    assert.equal(after.entries.find((one) => one.sid === 'rc-c').cost, 3, 'F) 其它模型 pv1 也命中，但价目表没有它 → 跳过或保持 3')
    assert.equal(after.days[dayA].cost, 4, 'F) pv 重算后 dayA = 4')
    assert.equal(after.days[dayB].cost, 5, 'F) dayB 不变 = 5')
    console.log('F) pv 重算：只命中的已有 entries 改价，其它不动')

    /* model + 日期区间：只动区间内命中的 entry。 */
    const rangeRes = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ model: 're-model', from: dayA, to: dayA }),
    })
    assert.equal(rangeRes.status, 200, 'F) model+日期 200')
    assert.equal(rangeRes.body.matched, 1, 'F) 只命中 dayA 的 re-model')
    after = readLedger(HOME)
    assert.equal(after.entries.find((one) => one.sid === 'rc-b').cost, 2, 'F) 区间外 rc-b 不动')
    console.log('F) model+日期：只命中 dayA 1 条')

    /* fv 重算：只有手动 {fv:1} 才按当前公式（测试里抬到 2）重算 fv=1 的旧条目。
       条目快照单价 1/1M，旧 cost 被写坏成 9.9 → 重算后 1；翻倍公式只是版本号，不改算式。 */
    const HOME_FV = tempHome('manual-formula')
    writeProfile(HOME_FV)
    const atFv = OFF_PEAK_AT - 72 * 24 * 3600 * 1000
    const dayFv = dateKeyOf(atFv)
    const fvEntry = {
      t: atFv, sid: 'fv-session', p: 'official-api', m: 'fv-model', k: 'offPeak',
      tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 9.9, ps: 's1', st: 'ok',
    }
    writeLedger(HOME_FV, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [fvEntry],
      priceSnapshots: { s1: { i: 1, cr: 0, cw: 0, o: 0, mult: 1, cur: 'CNY' } },
      repairAudit: [],
      days: { [dayFv]: dayBucket({ input: M, calls: 1, cost: 9.9, costByCurrency: { CNY: 9.9 } }) },
      seen: {}, sessions: {}, files: {},
    })
    const fvHost = await loadHost(HOME_FV, 'manual-formula', { formulaVersion: 2 })
    const fvRes = await hit(fvHost.handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ fv: 1 }),
    })
    assert.equal(fvRes.status, 200, 'F2) fv 重算 200')
    assert.equal(fvRes.body.matched, 1, 'F2) fv=1 命中 1 条旧条目')
    const fvAfter = readLedger(HOME_FV)
    assert.equal(fvAfter.entries[0].cost, 1, 'F2) fv 重算按快照改正 cost 9.9 → 1')
    assert.equal(fvAfter.entries[0].fv, 2, 'F2) entry.fv 推进到当前公式版本 2')
    assert.equal(fvAfter.days[dayFv].cost, 1, 'F2) day.cost 跟着 entries 派生为 1')
    assert.equal(fvAfter.formulaVersion, 2, 'F2) formulaVersion 推进到 2')
    console.log('F2) fv 重算：9.9 → 1，fv 1→2')
  }

  /* ================================================================ H
   * 一年滚动：过期 entry 的合计并入该天 base 后删除明细，day.cost 一分不变。
   */
  {
    const HOME = tempHome('rollover')
    writeProfile(HOME)
    const oldAt = Date.now() - 400 * 24 * 3600 * 1000
    const recentAt = OFF_PEAK_AT - 2 * 24 * 3600 * 1000
    const oldDay = dateKeyOf(oldAt)
    const recentDay = dateKeyOf(recentAt)
    const oldEntry = {
      t: oldAt, sid: 'old-session', p: 'official-api', m: 'old-model', k: 'offPeak',
      tok: { i: 100, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 2.5, st: 'ok',
    }
    const recentEntry = {
      t: recentAt, sid: 'recent-session', p: 'official-api', m: 'recent-model', k: 'offPeak',
      tok: { i: 200, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 1.5, st: 'ok',
    }
    writeLedger(HOME, {
      version: 4,
      updatedAt: 1,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [oldEntry, recentEntry],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [oldDay]: dayBucket({ input: 100, calls: 1, cost: 2.5, costByCurrency: { CNY: 2.5 } }),
        [recentDay]: dayBucket({ input: 200, calls: 1, cost: 1.5, costByCurrency: { CNY: 1.5 } }),
      },
      seen: {},
      sessions: {},
      files: {},
    })
    const { handler } = await loadHost(HOME, 'rollover')
    const res = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(res.status, 200, 'H) daily-usage 200')
    const after = readLedger(HOME)
    assert.deepStrictEqual(after.entries.map((one) => one.sid), ['recent-session'], 'H) 过期 entry 被滚动删除')
    assert.equal(after.days[oldDay].base, undefined, 'H) 滚动不建 base')
    assert.equal(after.days[oldDay].cost, 2.5, 'H) 滚动后 day.cost 不变 2.5')
    assert.equal(after.days[oldDay].input, 100, 'H) 滚动后 token 不变')
    assert.equal(after.days[oldDay].calls, 1, 'H) 滚动后 calls 不变')
    console.log('H) 一年滚动：day.cost 2.5 不变，旧 entry 直接删除')
  }

  /* ================================================================ G
   * 单一来源不变量：没有 base/rederiveDay；日常记账与手动重算都走 addDayCost。
   */
  {
    const source = fs.readFileSync(INDEX, 'utf8')
    assert.equal(/function rederiveDay\(/.test(source), false, 'G) 不再有 rederiveDay')
    assert.equal(/function (?:zeroDayBase|dayBaseOf|ensureDayBase|baseFromLegacyDay)\(/.test(source), false,
      'G) 不再有 base 那套函数')
    assert.ok(source.includes('function addDayCost(day, model, amount, currency)'), 'G) 有唯一的 addDayCost')
    const collectStart = source.indexOf('async function collectFileIntoLedger(')
    const collectEnd = source.indexOf('\nfunction pruneEntries(', collectStart)
    assert.ok(collectStart >= 0 && collectEnd > collectStart, 'G) 找到日常记账函数')
    assert.ok(source.slice(collectStart, collectEnd).includes('addDayCost(day, one.model, priced.cost, priced.cur)'),
      'G) 日常记账用 addDayCost 与 push 成对更新')
    const recomputeStart = source.indexOf('function recomputeEntriesInLedger(')
    const recomputeEnd = source.indexOf('\nfunction entryFormulaVersion(', recomputeStart)
    assert.ok(recomputeStart >= 0 && recomputeEnd > recomputeStart, 'G) 找到手动重算函数')
    assert.ok(source.slice(recomputeStart, recomputeEnd).includes('addDayCost(day, entry.m, delta, newCurrency)'),
      'G) 手动重算用 addDayCost(day, Δ) 成对调回')
    console.log('G) 单一来源不变量：无 base/rederiveDay，记账与重算都走 addDayCost')
  }

  console.log('AUDIT REBUILD CHECKS PASSED')
}

main().catch((error) => {
  console.error('AUDIT REBUILD CHECKS FAILED:', error && error.stack ? error.stack : error)
  process.exitCode = 1
}).finally(() => {
  for (const dir of TEMP_HOMES) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
})
