/*
 * 旧账冻结边界（frozenThroughMs）回归验收。
 *
 * 背景：旧版本把「日汇总」直接写进 days；新架构改成 base + entries 后，老台账迁移时
 * base 就是全部旧账。如果 seen 为空（旧版本没有逐事件 seq，或数据损坏），日常扫描会把
 * 日志里升级前就存在的事件当成“新用量”再 append 进 entries —— 旧账翻倍。
 *
 * 本文件钉住（真模块 + 真 zstd 日志 + 真 /api/daily-usage、/api/prices、/api/recompute-history）：
 *   A. 空 seen 的旧台账（有 base）+ 磁盘日志存在且 mtime 比 updatedAt 新：
 *      daily-usage 后旧日 cost/token/calls 逐字段不变（1M / 1 次 / ¥4 不翻倍），entries 不增长。
 *      —— 修复前这条会实测变成 2M / 2 次 / ¥6。
 *   B. 升级之后才产生的新事件（time > frozenThroughMs）→ 正常进 entries、计入 day、不双计。
 *   C. 手动 rebuild-from-logs 不受冻结边界限制：仍能重建边界之前的旧段，只改指定区间，幂等。
 *   D. updatedAt=1 / 未来 / 比 base 日桶还早 → 不得预标升级后新建的会话；旧账不重复、
 *      新会话 1M 必进 entries（全账 1M → 2M）。
 *   E. entries 非空但 seen 为空/损坏 + 日志追加 → 旧 entries 不重收（2 条/2M/¥2，不是 3 条/3M/¥3）。
 *   F. >365 天旧日手动 rebuild 两次幂等：第二次 rebuiltDays=0、台账字节不变。
 *
 * 不变式（任何路径都必须成立）：
 *   · 旧账（已在 base 或已在 entries 里的历史用量）任何情况下都不重复计
 *     —— 空/坏 seen、updatedAt 正常/1/未来/偏早、日志追加、重复扫描都一样；
 *   · 升级后产生的新用量一定被记进 entries（不漏）；
 *   · 日汇总只由 rederiveDay 从 base+entries 派生；无自动修旧账，手动 rebuild 只改区间且幂等。
 *
 * Run: node tests/verify-frozen-boundary.js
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

function pad2(value) {
  return value < 10 ? '0' + String(value) : String(value)
}

/** 本地日期键（与 host 的 localDateKey 同口径）。 */
function dateKeyOf(ms) {
  const one = new Date(ms)
  return one.getFullYear() + '-' + pad2(one.getMonth() + 1) + '-' + pad2(one.getDate())
}

function tempHome(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-frozen-boundary-' + name + '-'))
}

function writeProfile(home) {
  const dir = path.join(home, 'profiles', 'desktop')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai # frozen-boundary fixture',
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

function priceEntry(input, currency = 'CNY') {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output: 0 }
  return { tiered: false, currency, peak: { ...tier }, offPeak: { ...tier } }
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
  const mod = await import(pathToFileURL(INDEX).href + '?frozen-boundary=' + encodeURIComponent(tag))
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

/** 日桶里参与“逐字段不变”断言的七个数字。 */
function numbersOf(day) {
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

function dayOfReport(report, key) {
  return report.body.days.filter((one) => one.date === key)[0]
}

function dayBase(cost, input, calls, currency = { CNY: cost }) {
  return { cost, costByCurrency: currency, input, cacheRead: 0, cacheWrite: 0, output: 0, calls }
}

async function main() {
  /* ================================================================ A/B
   * 空 seen 的旧台账 + 日志 mtime 晚于 updatedAt（不会被“老日志标记”跳过）。
   */
  {
    const HOME = tempHome('empty-seen')
    writeProfile(HOME)
    const now = Date.now()
    /* 升级前就存在的用量：2 小时前；updatedAt 是 1 分钟前（它已经算在 base 里）。 */
    const legacyAt = now - 2 * 3600 * 1000
    const LEGACY_DAY = dateKeyOf(legacyAt)
    writeSession(HOME, 'legacy-session', [
      assistantMessage(1, legacyAt, 'official-api', 'frozen-legacy-model', usage(M)),
    ])
    const seededUpdatedAt = now - 60 * 1000
    const base = dayBase(4, M, 1)
    writeLedger(HOME, {
      version: 4,
      updatedAt: seededUpdatedAt,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      /* 老形状：有 base、没有 entries、seen 为空。 */
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [LEGACY_DAY]: {
          ...base,
          peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
        },
      },
      seen: {},
      sessions: {},
      files: {},
    })
    const before = numbersOf(readLedger(HOME).days[LEGACY_DAY])
    assert.deepEqual(before, { cost: 4, costByCurrency: { CNY: 4 }, input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1 },
      'A) 前置：旧日桶是 1M / 1 次 / ¥4')

    const handler = await loadHost(HOME, 'empty-seen')
    /* 日志里那笔旧事件按 ¥2/M 计价：修复前会被重收成 2M / 2 次 / ¥6。 */
    const priced = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'frozen-legacy-model': priceEntry(2) } }),
    })
    assert.equal(priced.status, 200, 'A) 价格库上报 200')

    const first = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(first.status, 200, 'A) daily-usage 200')
    /* 关键证据：旧日志已被真实扫描并登记（mtime 比 updatedAt 新，migrateLedger 不会替它
       打“已处理”标记；这条标记只能来自 collect 的扫描路径）。 */
    const firstLedger = readLedger(HOME)
    assert.ok(Object.keys(firstLedger.files).some((file) => file.indexOf('legacy-session') >= 0),
      'A) 旧日志已被真实扫描并登记，不是靠迁移标记跳过')

    const afterFirst = readLedger(HOME)
    assert.deepEqual(numbersOf(afterFirst.days[LEGACY_DAY]), before,
      'A) 空 seen 旧台账日常扫描后：cost/token/calls 逐字段不变（1M / 1 次 / ¥4，不是 2M / 2 次 / ¥6）')
    assert.equal(afterFirst.entries.length, 0,
      'A) 旧日志里的升级前事件绝不进 entries（不依赖 seen）')
    assert.equal(afterFirst.frozenThroughMs, seededUpdatedAt,
      'A) 迁移记录冻结边界 = 上次记账的 updatedAt')
    console.log('A) 空 seen 旧台账：1M/1 次/¥4 逐字段不变，entries=0（旧日志已扫描登记）')

    /* B：升级之后产生的新事件（time > 冻结边界）必须正常记账。 */
    const newAt = Date.now() - 1000
    assert.ok(newAt > afterFirst.frozenThroughMs, 'B) 新事件时间晚于冻结边界')
    const NEW_DAY = dateKeyOf(newAt)
    writeSession(HOME, 'brand-new-session', [
      assistantMessage(1, newAt, 'official-api', 'frozen-legacy-model', usage(M)),
    ])
    const second = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(second.status, 200, 'B) 第二次 daily-usage 200')
    const afterSecond = readLedger(HOME)
    assert.equal(afterSecond.entries.length, 1, 'B) 新事件恰好 1 条 entry')
    const newEntry = afterSecond.entries[0]
    assert.equal(newEntry.t, newAt, 'B) entry.t = 新事件时间')
    assert.equal(newEntry.st, 'ok', 'B) 新事件有价，st=ok')
    assert.equal(newEntry.cost, 2, 'B) 新事件按 ¥2/M 记 ¥2')
    if (NEW_DAY !== LEGACY_DAY) {
      assert.deepEqual(numbersOf(afterSecond.days[LEGACY_DAY]), before, 'B) 旧日仍逐字段不变')
      assert.deepEqual(numbersOf(afterSecond.days[NEW_DAY]), {
        cost: 2, costByCurrency: { CNY: 2 }, input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1,
      }, 'B) 新日桶 = 1M / 1 次 / ¥2')
    } else {
      assert.deepEqual(numbersOf(afterSecond.days[LEGACY_DAY]), {
        cost: 6, costByCurrency: { CNY: 6 }, input: 2 * M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 2,
      }, 'B) 同一天：旧 base ¥4 + 新 entry ¥2 = ¥6、2M、2 次（只加一次）')
    }
    const allDays = Object.keys(afterSecond.days).map((key) => numbersOf(afterSecond.days[key]))
    assert.equal(allDays.reduce((sum, one) => sum + one.input, 0), 2 * M, 'B) 全账 input 恰好 2M，没有双计')
    assert.equal(allDays.reduce((sum, one) => sum + one.calls, 0), 2, 'B) 全账 calls 恰好 2，没有双计')
    assert.equal(allDays.reduce((sum, one) => sum + one.cost, 0), 6, 'B) 全账 cost 恰好 ¥6，没有双计')

    /* 再次扫描：不重复收、不改账。 */
    const third = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(third.status, 200, 'B3) 第三次 daily-usage 200')
    const afterThird = readLedger(HOME)
    assert.equal(afterThird.entries.length, 1, 'B3) 再扫 entries 仍 1 条（幂等）')
    assert.deepEqual(numbersOf(afterThird.days[LEGACY_DAY]), numbersOf(afterSecond.days[LEGACY_DAY]), 'B3) 再扫旧日不变')
    console.log('B) 新事件正确进 entries：全账 2M / 2 次 / ¥6，旧账未双计')
  }

  /* ================================================================ C
   * 手动 rebuild-from-logs：边界之前的事件仍可重建；只改指定区间、幂等。
   */
  {
    const HOME = tempHome('manual-rebuild')
    writeProfile(HOME)
    const now = Date.now()
    const atA = now - 24 * 3600 * 1000
    const DAY_A = dateKeyOf(atA)
    const DAY_B = dateKeyOf(now - 48 * 3600 * 1000)
    writeSession(HOME, 'manual-session', [
      assistantMessage(1, atA, 'official-api', 'frozen-flat-model', usage(M)),
    ])
    const seededUpdatedAt = now - 3600 * 1000
    const dayA = dayBase(99, M, 1)
    const dayB = dayBase(9, 500, 1)
    writeLedger(HOME, {
      version: 4,
      updatedAt: seededUpdatedAt,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [DAY_A]: { ...dayA, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
        [DAY_B]: { ...dayB, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
      },
      seen: {},
      sessions: {},
      files: {},
    })

    const handler = await loadHost(HOME, 'manual-rebuild')
    const priced = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'frozen-flat-model': priceEntry(3) } }),
    })
    assert.equal(priced.status, 200, 'C) 价格库上报 200')
    const beforeB = numbersOf(readLedger(HOME).days[DAY_B])

    const rebuilt = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: DAY_A, to: DAY_A }),
    })
    assert.equal(rebuilt.status, 200, 'C) 手动 rebuild-from-logs 200')
    assert.equal(rebuilt.body.rebuiltDays, 1, 'C) 只重建区间内 1 天')

    const after = readLedger(HOME)
    assert.equal(after.entries.length, 1, 'C) 重建生成 1 条 entry')
    assert.equal(after.entries[0].t, atA, 'C) entry 来自边界之前的旧日志事件')
    assert.ok(after.entries[0].t < after.frozenThroughMs,
      'C) 手动重建明确不受冻结边界限制（事件时间 < frozenThroughMs 仍被重建）')
    assert.equal(after.entries[0].cost, 3, 'C) 按 ¥3/M 重建为 ¥3')
    assert.deepEqual(numbersOf(after.days[DAY_A]), {
      cost: 3, costByCurrency: { CNY: 3 }, input: M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 1,
    }, 'C) 指定天由 entries 重新派生（¥99 → ¥3、1M、1 次）')
    assert.equal(after.days[DAY_A].base, undefined, 'C) 指定天不建 base')
    assert.deepEqual(numbersOf(after.days[DAY_B]), beforeB, 'C) 区间外那天逐字段不变')
    assert.equal(after.days[DAY_B].base, undefined, 'C) 区间外那天不建 base、数字原样')
    assert.equal(after.frozenThroughMs, seededUpdatedAt, 'C) 手动重建不改冻结边界')

    const firstRaw = fs.readFileSync(ledgerFileOf(HOME), 'utf8')
    const again = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: DAY_A, to: DAY_A }),
    })
    assert.equal(again.status, 200, 'C) 第二次手动重建 200')
    assert.equal(again.body.rebuiltDays, 0, 'C) 第二次手动重建 no-op')
    assert.equal(fs.readFileSync(ledgerFileOf(HOME), 'utf8'), firstRaw, 'C) 幂等：台账字节一致')
    console.log('C) 手动 rebuild：边界前的旧段仍可重建为 ¥3，区间外不动，第二次幂等')
  }

  /* ================================================================ D
   * 旧台账 updatedAt 不可信（1 / 未来 / 比 base 里的日桶还早）：
   * 加载不得把升级后新建的会话预标为已处理；冻结边界退回 now，旧事件跳过、新事件必记。
   */
  for (const variant of [
    { tag: 'one', label: 'updatedAt=1', updatedAt: 1 },
    { tag: 'future', label: 'updatedAt=未来', updatedAt: Date.now() + 3600 * 1000 },
    { tag: 'stale', label: 'updatedAt=偏早', updatedAt: Date.now() - 10 * 24 * 3600 * 1000 },
  ]) {
    const HOME = tempHome('untrusted-' + variant.tag)
    writeProfile(HOME)
    const now = Date.now()
    const legacyAt = now - 2 * 3600 * 1000
    const LEGACY_DAY = dateKeyOf(legacyAt)
    writeSession(HOME, 'legacy-session', [
      assistantMessage(1, legacyAt, 'official-api', 'frozen-legacy-model', usage(M)),
    ])
    const seededDay = dayBase(2, M, 1)
    writeLedger(HOME, {
      version: 4,
      updatedAt: variant.updatedAt,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: {
        [LEGACY_DAY]: { ...seededDay, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
      },
      seen: {},
      sessions: {},
      files: {},
    })
    const handler = await loadHost(HOME, 'untrusted-' + variant.tag)
    /* 旧账 1M/¥2；新事件也按 ¥2/M 记，方便核对总额。 */
    const priced = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'frozen-legacy-model': priceEntry(2) } }),
    })
    assert.equal(priced.status, 200, variant.label + ' 价格库上报 200')

    const first = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(first.status, 200, variant.label + ' 第一次 daily-usage 200')
    const afterFirst = readLedger(HOME)
    assert.equal(afterFirst.entries.length, 0, variant.label + ' 旧日志事件绝不进 entries')
    assert.deepEqual(numbersOf(afterFirst.days[LEGACY_DAY]), seededDay,
      variant.label + ' 旧日 1M / 1 次 / ¥2 逐字段不变')
    assert.ok(afterFirst.frozenThroughMs > 0, variant.label + ' 冻结边界已落盘')

    const newAt = Date.now() + 50
    const NEW_DAY = dateKeyOf(newAt)
    writeSession(HOME, 'brand-new-session', [
      assistantMessage(1, newAt, 'official-api', 'frozen-legacy-model', usage(M)),
    ])
    const second = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(second.status, 200, variant.label + ' 第二次 daily-usage 200')
    const afterSecond = readLedger(HOME)
    assert.equal(afterSecond.entries.length, 1, variant.label + ' 升级后新建会话的新用量恰记 1 条 entry')
    assert.equal(afterSecond.entries[0].t, newAt, variant.label + ' entry.t = 新事件时间')
    assert.equal(afterSecond.entries[0].tok.i, M, variant.label + ' entry token = 1M')
    assert.equal(afterSecond.days[NEW_DAY].cost, NEW_DAY === LEGACY_DAY ? 4 : 2,
      variant.label + ' 新日 cost = ¥2（与旧日同一天时 = ¥4）')
    const totals = Object.keys(afterSecond.days).reduce((sum, key) => {
      const one = numbersOf(afterSecond.days[key])
      return { input: sum.input + one.input, calls: sum.calls + one.calls, cost: sum.cost + one.cost }
    }, { input: 0, calls: 0, cost: 0 })
    assert.deepEqual(totals, { input: 2 * M, calls: 2, cost: 4 },
      variant.label + ' 全账 2M / 2 次 / ¥4（旧账不重复、新用量不漏）')
    console.log(variant.label + '：升级后新会话 1M 正常记账，全账 2M（旧账 1M 未重复）')
  }

  /* ================================================================ E
   * 新架构台账已有 entries，但 seen 为空/损坏：日志追加后旧 entries 对应事件不得重收。
   * 实测 bug：1 条旧 entry + 1 条新事件 → 3 条/3M/¥3；期望 2 条/2M/¥2。
   */
  {
    const HOME = tempHome('entries-seen-loss')
    writeProfile(HOME)
    const now = Date.now()
    const firstAt = now - 3 * 3600 * 1000
    const secondAt = now - 2 * 3600 * 1000
    const DAY = dateKeyOf(firstAt)
    writeSession(HOME, 'new-session', [
      assistantMessage(1, firstAt, 'official-api', 'frozen-flat-model', usage(M)),
    ])
    writeLedger(HOME, {
      version: 4,
      updatedAt: now - 60 * 1000,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      /* 已有 entries：1 条旧事件（1M / ¥1），但 seen 是坏字符串，等于没有去重记录。 */
      entries: [{
        t: firstAt, sid: 'new-session', p: 'official-api', m: 'frozen-flat-model', k: 'offPeak',
        tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 1, st: 'ok',
      }],
      priceSnapshots: {},
      repairAudit: [],
      days: { [DAY]: { ...dayBase(1, M, 1), peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } } },
      seen: { 'new-session': 'corrupted' },
      sessions: {},
      files: {},
    })
    const handler = await loadHost(HOME, 'entries-seen-loss')
    const priced = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'frozen-flat-model': priceEntry(1) } }),
    })
    assert.equal(priced.status, 200, 'E) 价格库上报 200')

    const first = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(first.status, 200, 'E) 第一次 daily-usage 200')
    let ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 1, 'E) 已有 entry 不被重收（仍 1 条）')

    writeSession(HOME, 'new-session', [
      assistantMessage(1, firstAt, 'official-api', 'frozen-flat-model', usage(M)),
      assistantMessage(2, secondAt, 'official-api', 'frozen-flat-model', usage(M)),
    ])
    const second = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(second.status, 200, 'E) 日志追加后 daily-usage 200')
    ledger = readLedger(HOME)
    assert.equal(ledger.entries.length, 2, 'E) 旧 entry 不重收：1 旧 + 1 新 = 2 条（bug 时 3 条）')
    assert.deepEqual(numbersOf(ledger.days[DAY]), {
      cost: 2, costByCurrency: { CNY: 2 }, input: 2 * M, cacheRead: 0, cacheWrite: 0, output: 0, calls: 2,
    }, 'E) 日桶 = 2M / 2 次 / ¥2（bug 时 3M / 3 次 / ¥3）')
    assert.equal(ledger.entries.reduce((sum, one) => sum + one.tok.i, 0), 2 * M,
      'E) entries token 合计 = 2M，没有旧账翻倍')

    const third = await hit(handler, API + '/daily-usage?force=1')
    assert.equal(third.status, 200, 'E) 第三次 daily-usage 200')
    assert.equal(readLedger(HOME).entries.length, 2, 'E) 重复扫描仍 2 条（幂等）')
    console.log('E) entries 非空 + seen 损坏 + 日志追加：2 条 / 2M / ¥2（不翻倍）')
  }

  /* ================================================================ F
   * >365 天旧日手动 rebuild 两次必须幂等：第一次重建后 entries 会被滚动进 base，
   * 第二次应 rebuiltDays=0 且台账字节不变。
   */
  {
    const HOME = tempHome('old-rebuild-idempotent')
    writeProfile(HOME)
    const at = Date.now() - 400 * 24 * 3600 * 1000
    const DAY = dateKeyOf(at)
    writeSession(HOME, 'old-session', [
      assistantMessage(1, at, 'official-api', 'frozen-old-model', usage(M)),
    ])
    writeLedger(HOME, {
      version: 4,
      updatedAt: Date.now() - 60 * 1000,
      priceFingerprint: '',
      unpricedBackfill: 'done',
      costByCurrencyBackfill: 'done',
      providerPricingAuditVersion: 4,
      priceBookVersion: 0,
      formulaVersion: 1,
      entries: [],
      priceSnapshots: {},
      repairAudit: [],
      days: { [DAY]: { ...dayBase(99, M, 1), peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } } },
      seen: {},
      sessions: {},
      files: {},
    })
    const handler = await loadHost(HOME, 'old-rebuild-idempotent')
    const priced = await hit(handler, API + '/prices', {
      method: 'POST',
      body: JSON.stringify({ models: { 'frozen-old-model': priceEntry(1) } }),
    })
    assert.equal(priced.status, 200, 'F) 价格库上报 200')

    const first = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: DAY, to: DAY }),
    })
    assert.equal(first.status, 200, 'F) 第一次 rebuild 200')
    assert.equal(first.body.rebuiltDays, 1, 'F) 第一次重建 1 天（¥99 → ¥1）')
    const afterFirst = readLedger(HOME)
    assert.equal(afterFirst.days[DAY].cost, 1, 'F) 第一次重建后 day.cost=¥1')
    assert.equal(afterFirst.entries.length, 0, 'F) >365 天 entry 已滚动进 base')
    const bytesFirst = fs.readFileSync(ledgerFileOf(HOME), 'utf8')

    const second = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: DAY, to: DAY }),
    })
    assert.equal(second.status, 200, 'F) 第二次 rebuild 200')
    assert.equal(second.body.rebuiltDays, 0, 'F) 第二次 rebuiltDays=0（幂等）')
    assert.equal(fs.readFileSync(ledgerFileOf(HOME), 'utf8'), bytesFirst, 'F) 第二次台账字节不变')
    console.log('F) >365 天手动 rebuild：第二次 0 变化、台账字节一致（幂等）')
  }

  console.log('FROZEN BOUNDARY CHECKS PASSED')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
