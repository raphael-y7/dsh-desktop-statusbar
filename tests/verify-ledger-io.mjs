/**
 * 台账 I/O、结构与重试回归（task-5）。
 *
 * 覆盖：
 *   A 结构校验兼容 v1-v4；主账是 [] / {} 时不得覆盖正常 .bak
 *   B 主备都坏 / 主账短暂 I/O 错：不覆盖既有文件；正常双缺失才允许新建
 *   C 重算写盘失败（模拟 ENOSPC）不能返回 200 ok:true，成功后才发布
 *   D 日志读取失败不写扫描标记；下一次请求会重试且不重复记账
 *   E 回扫读取失败保留 pending；重试成功且不重复
 *   F 手动 rebuild 只统一过滤一次旧 entries，区间外明细保留
 *   G 同日非 CNY 明细只读一次汇率文件
 *
 * 全程使用系统临时目录里的独立 DSH_HOME，不触碰真实台账；不联网。
 * 用法：node tests/verify-ledger-io.mjs（退出码 0 = 通过）
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'

const HERE = dirname(fileURLToPath(import.meta.url))
const INDEX = join(HERE, '..', 'lib', 'index.js')
const API = '/dsh-desktop-statusbar/api'
const M = 1000000

globalThis.setInterval = () => 0

const TEMP_HOMES = []
function tempHome(name) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'dsb-ledger-io-' + name + '-'))
  TEMP_HOMES.push(dir)
  return dir
}
process.on('exit', () => {
  for (const dir of TEMP_HOMES) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
})

const pad2 = (value) => (value < 10 ? '0' + String(value) : String(value))
function dateKeyOf(ms) {
  const one = new Date(ms)
  return one.getFullYear() + '-' + pad2(one.getMonth() + 1) + '-' + pad2(one.getDate())
}
function atDaysAgo(days, hour) {
  const one = new Date()
  one.setDate(one.getDate() - days)
  one.setHours(hour, 0, 0, 0)
  return one.getTime()
}

const ledgerFileOf = (home) => join(home, 'dsh-status-bar', 'usage-ledger.json')
const backupFileOf = (home) => ledgerFileOf(home) + '.bak'
function writeJson(file, value) {
  fs.mkdirSync(dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value), 'utf8')
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function dayBucket(overrides = {}) {
  return {
    input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0, cost: 0,
    costByCurrency: {}, peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    ...overrides,
  }
}
function ledgerOf(overrides = {}) {
  return {
    version: 4, updatedAt: 0, frozenThroughMs: 0, priceFingerprint: '',
    unpricedBackfill: 'done', priceBookVersion: 0, billingFingerprint: '',
    formulaVersion: 1, entries: [], priceSnapshots: {}, repairAudit: [],
    days: {}, seen: {}, sessions: {}, files: {},
    ...overrides,
  }
}

function writeSessionLog(home, sessionId, events) {
  const dir = join(home, 'sessions', sessionId)
  fs.mkdirSync(dir, { recursive: true })
  const text = events.map((one) => JSON.stringify(one)).join('\n') + '\n'
  const file = join(dir, 'usage.jsonl.zstd')
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(text, 'utf8')))
  return file
}
function usageEvent(seq, model, time, input = M) {
  return {
    type: 'assistant/message',
    seq,
    time,
    data: {
      turn: 1,
      step: seq,
      message: { source: { kind: 'model', provider: '', model } },
      usage: { inputTokens: input, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    },
  }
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
  const mod = await import(pathToFileURL(INDEX).href + '?ledger-io=' + encodeURIComponent(tag))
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
  assert.equal(typeof handler, 'function', 'host 路由已注册')
  return handler
}

function dayOf(body, key) {
  return (body.days || []).filter((one) => one.date === key)[0]
}

/** 局部替换 fs 函数；只影响匹配的路径，返回 restore。 */
function patchFs(ownerName, method, wrapper) {
  const owner = ownerName === 'promises' ? fs.promises : fs
  const original = owner[method]
  owner[method] = wrapper(original)
  syncBuiltinESMExports()
  return () => {
    owner[method] = original
    syncBuiltinESMExports()
  }
}

async function expectDaily(handler) {
  return hit(handler, API + '/daily-usage?force=1')
}

const results = []
function ok(name, detail = '') {
  results.push(name)
  console.log('  ✓ ' + name + (detail === '' ? '' : '：' + detail))
}

async function main() {
  const DAY = dateKeyOf(atDaysAgo(1, 20))
  const EVENT_AT = atDaysAgo(1, 20)

  /* ------------------------------------------------------------ A */
  for (const version of [1, 2, 3, 4]) {
    const home = tempHome('v' + version)
    const day = dayBucket({ input: 1000, calls: 2, cost: version * 10 })
    const raw = ledgerOf({ days: { [DAY]: day }, updatedAt: Date.now() - 3600 * 1000 })
    if (version === 1) delete raw.version
    else raw.version = version
    writeJson(ledgerFileOf(home), raw)
    const handler = await loadHost(home, 'v' + version)
    const res = await expectDaily(handler)
    assert.equal(res.status, 200, 'v' + version + ' daily 200')
    assert.equal(res.body.ok, true, 'v' + version + ' daily ok')
    const got = dayOf(res.body, DAY)
    assert.ok(got !== undefined, 'v' + version + ' 日桶保留')
    assert.equal(got.cost, version * 10, 'v' + version + ' cost 不动')
    assert.equal(readJson(ledgerFileOf(home)).version, 4, 'v' + version + ' 迁移到 4')
    ok('A 结构校验 v' + version)
  }
  {
    const home = tempHome('v5-unsupported')
    const raw = ledgerOf({ version: 5, days: { [DAY]: dayBucket({ cost: 7 }) } })
    writeJson(ledgerFileOf(home), raw)
    const before = fs.readFileSync(ledgerFileOf(home))
    const handler = await loadHost(home, 'v5-unsupported')
    const res = await expectDaily(handler)
    assert.equal(res.body.ok, false, '未来版本不得被当成空账覆盖')
    assert.deepEqual(fs.readFileSync(ledgerFileOf(home)), before, '未来版本文件字节不变')
    ok('A 未来版本不覆盖')
  }

  for (const bad of ['[]', '{}']) {
    const home = tempHome('bak-' + (bad === '[]' ? 'array' : 'object'))
    const good = ledgerOf({
      version: 3,
      updatedAt: Date.now() - 3600 * 1000,
      days: { [DAY]: dayBucket({ input: 3050, calls: 7, cost: 42 }) },
    })
    writeJson(backupFileOf(home), good)
    fs.mkdirSync(dirname(ledgerFileOf(home)), { recursive: true })
    fs.writeFileSync(ledgerFileOf(home), bad, 'utf8')
    const handler = await loadHost(home, 'bak-' + bad)
    const res = await expectDaily(handler)
    assert.equal(res.body.ok, true, '主账 ' + bad + ' 时仍应从 .bak 提供数据')
    const got = dayOf(res.body, DAY)
    assert.ok(got !== undefined, '主账 ' + bad + ' 时读到 .bak 日桶')
    assert.equal(got.cost, 42, '主账 ' + bad + ' 时读到的仍是备份 ¥42')
    const repaired = readJson(ledgerFileOf(home))
    assert.equal(repaired.days[DAY].cost, 42, '主账 ' + bad + ' 被修复成好数据')
    const bak = readJson(backupFileOf(home))
    assert.equal(bak.days[DAY].cost, 42, '正常备份没有被 ' + bad + ' 覆盖')
    ok('A 主账 ' + bad + ' 不污染 .bak')
  }

  /* ------------------------------------------------------------ B */
  {
    const home = tempHome('both-bad')
    writeJson(backupFileOf(home), {})
    fs.mkdirSync(dirname(ledgerFileOf(home)), { recursive: true })
    fs.writeFileSync(ledgerFileOf(home), '[]', 'utf8')
    const beforeMain = fs.readFileSync(ledgerFileOf(home))
    const beforeBak = fs.readFileSync(backupFileOf(home))
    const handler = await loadHost(home, 'both-bad')
    const res = await expectDaily(handler)
    assert.equal(res.body.ok, false, '主备都坏时必须返回失败')
    assert.equal(res.body.reason, 'ledger-failed', '主备都坏时 reason=ledger-failed')
    assert.deepEqual(fs.readFileSync(ledgerFileOf(home)), beforeMain, '主账字节不得改变')
    assert.deepEqual(fs.readFileSync(backupFileOf(home)), beforeBak, '备份字节不得改变')
    ok('B 主备都坏不覆盖')
  }
  {
    const home = tempHome('read-eio')
    writeJson(backupFileOf(home), ledgerOf({
      version: 3, updatedAt: Date.now() - 3600 * 1000, days: { [DAY]: dayBucket({ cost: 9, calls: 3 }) },
    }))
    fs.mkdirSync(ledgerFileOf(home))
    fs.writeFileSync(join(ledgerFileOf(home), 'not-a-ledger.txt'), 'x', 'utf8')
    const beforeBak = fs.readFileSync(backupFileOf(home))
    const handler = await loadHost(home, 'read-eio')
    const res = await expectDaily(handler)
    assert.equal(res.body.ok, false, '主账读失败时不得当成空账号')
    assert.deepEqual(fs.readFileSync(backupFileOf(home)), beforeBak, '主账读失败不得覆盖备份')
    assert.ok(fs.statSync(ledgerFileOf(home)).isDirectory(), '主账目录仍在')
    ok('B 主账短暂 I/O 错不覆盖')
  }
  {
    const home = tempHome('fresh')
    const handler = await loadHost(home, 'fresh')
    const res = await expectDaily(handler)
    assert.equal(res.body.ok, true, '首次无台账可建')
    const disk = readJson(ledgerFileOf(home))
    assert.equal(disk.version, 4, '新建台账版本 4')
    assert.equal(typeof disk.days, 'object', '新建台账 days 是对象')
    ok('B 正常双缺失可建')
  }

  /* ------------------------------------------------------------ C */
  {
    const home = tempHome('enospc')
    const T = atDaysAgo(2, 20)
    const key = dateKeyOf(T)
    writeJson(ledgerFileOf(home), ledgerOf({
      updatedAt: Date.now() - 3600 * 1000,
      entries: [{
        t: T, sid: 'io', p: '', m: 'io-flat', k: 'offPeak',
        tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 1, st: 'ok', ps: '1',
      }],
      priceSnapshots: { 1: { i: 1, cr: 0, cw: 0, o: 0, mult: 1, cur: 'CNY' } },
      days: { [key]: dayBucket({ input: M, calls: 1, cost: 1, costByCurrency: { CNY: 1 } }) },
    }))
    const handler = await loadHost(home, 'enospc')
    let fail = true
    const restore = patchFs('fs', 'writeFileSync', (original) => function patched(file, ...args) {
      if (fail === true && String(file).endsWith('usage-ledger.json.tmp') === true) {
        const error = new Error('ENOSPC: no space left on device, write')
        error.code = 'ENOSPC'
        throw error
      }
      return original.call(this, file, ...args)
    })
    try {
      const failed = await hit(handler, API + '/recompute-history', {
        method: 'POST',
        body: JSON.stringify({
          pv: 0,
          prices: { 'io-flat': { peak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 }, offPeak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 } } },
        }),
      })
      assert.equal(failed.status, 500, 'ENOSPC 重算返回 500')
      assert.equal(failed.body.ok, false, 'ENOSPC 重算不能 200 ok:true')
      const disk = readJson(ledgerFileOf(home))
      assert.equal(disk.days[key].cost, 1, '写失败时磁盘日合计保持旧值')
    } finally {
      fail = false
      restore()
    }
    const retried = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({
        pv: 0,
        prices: { 'io-flat': { peak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 }, offPeak: { input: 2, cacheRead: 0, cacheWrite: 0, output: 0 } } },
      }),
    })
    assert.equal(retried.status, 200, '恢复后重算成功')
    assert.equal(retried.body.ok, true, '恢复后 ok:true')
    assert.equal(readJson(ledgerFileOf(home)).days[key].cost, 2, '成功后才发布新金额')
    ok('C ENOSPC 不发布 200 ok:true')
  }

  /* ------------------------------------------------------------ D */
  {
    const home = tempHome('read-fail')
    const file = writeSessionLog(home, 'io-log', [usageEvent(1, 'deepseek-flash', EVENT_AT)])
    const restore = patchFs('promises', 'readFile', (original) => function patched(target, ...args) {
      if (String(target) === file) {
        const error = new Error('EIO: i/o error, read')
        error.code = 'EIO'
        return Promise.reject(error)
      }
      return original.call(fs.promises, target, ...args)
    })
    let handler
    try {
      handler = await loadHost(home, 'read-fail')
      const first = await expectDaily(handler)
      assert.equal(first.body.ok, true, '读取失败这轮路由不崩')
      const ledgerAfterFail = readJson(ledgerFileOf(home))
      assert.equal(ledgerAfterFail.files[file], undefined, '读取失败不得写扫描标记')
    } finally {
      restore()
    }
    const second = await expectDaily(handler)
    const day = dayOf(second.body, DAY)
    assert.ok(day !== undefined, '恢复后能记到当天')
    assert.equal(day.calls, 1, '恢复后只记一次')
    assert.ok(day.cost > 0, '恢复后金额大于 0')
    const third = await expectDaily(handler)
    const dayAgain = dayOf(third.body, DAY)
    assert.equal(dayAgain.calls, 1, '重试后不重复记账')
    assert.equal(dayAgain.cost, day.cost, '重试后金额不翻倍')
    ok('D 日志读取失败可重试且不重复')
  }

  /* ------------------------------------------------------------ E */
  {
    const home = tempHome('backfill-retry')
    const sid = 'io-backfill'
    const file = writeSessionLog(home, sid, [usageEvent(1, 'ghost-io', EVENT_AT)])
    writeJson(ledgerFileOf(home), ledgerOf({
      version: 3,
      updatedAt: Date.now() - 3600 * 1000,
      unpricedBackfill: 'pending',
      days: { [DAY]: dayBucket({ input: M, calls: 1 }) },
      seen: { [sid]: [1] },
    }))
    const restore = patchFs('fs', 'readFileSync', (original) => function patched(target, ...args) {
      if (String(target) === file) {
        const error = new Error('EIO: i/o error, read')
        error.code = 'EIO'
        throw error
      }
      return original.call(this, target, ...args)
    })
    let handler
    try {
      handler = await loadHost(home, 'backfill-retry')
      const first = await expectDaily(handler)
      assert.equal(first.body.ok, true, '回扫读取失败这轮路由不崩')
      assert.equal(readJson(ledgerFileOf(home)).unpricedBackfill, 'pending', '回扫失败保留 pending')
    } finally {
      restore()
    }
    const second = await expectDaily(handler)
    let disk = readJson(ledgerFileOf(home))
    assert.equal(disk.unpricedBackfill, 'done', '回扫成功后 done')
    const unpriced = disk.entries.filter((one) => one.m === 'ghost-io')
    assert.equal(unpriced.length, 1, '回扫只补一条')
    const third = await expectDaily(handler)
    disk = readJson(ledgerFileOf(home))
    assert.equal(disk.entries.filter((one) => one.m === 'ghost-io').length, 1, '重试不重复')
    ok('E 回扫失败可重试且不重复')
  }

  /* ------------------------------------------------------------ F */
  {
    const home = tempHome('rebuild-filter')
    const d1 = atDaysAgo(3, 20)
    const d2 = atDaysAgo(2, 20)
    const d3 = atDaysAgo(4, 20)
    const k1 = dateKeyOf(d1)
    const k2 = dateKeyOf(d2)
    const k3 = dateKeyOf(d3)
    writeSessionLog(home, 'io-rebuild', [
      usageEvent(1, 'deepseek-flash', d1),
      usageEvent(2, 'deepseek-flash', d2),
    ])
    const handler = await loadHost(home, 'rebuild-filter')
    await expectDaily(handler)
    const before = readJson(ledgerFileOf(home))
    const keepEntry = {
      t: d3, sid: 'keep', p: '', m: 'keep-3', k: 'offPeak',
      tok: { i: 1, cr: 0, cw: 0, o: 0 }, cur: 'CNY', pv: 0, fv: 1, cost: 0, st: 'ok',
    }
    before.entries.push(keepEntry)
    before.entries.push({ ...keepEntry, t: d1, sid: 'stale', m: 'stale-1' })
    before.entries.push({ ...keepEntry, t: d2, sid: 'stale', m: 'stale-2' })
    writeJson(ledgerFileOf(home), before)
    const res = await hit(handler, API + '/recompute-history', {
      method: 'POST',
      body: JSON.stringify({ mode: 'rebuild-from-logs', from: k1, to: k2 }),
    })
    assert.equal(res.status, 200, 'rebuild 200')
    assert.equal(res.body.ok, true, 'rebuild ok')
    const after = readJson(ledgerFileOf(home))
    assert.equal(after.entries.some((one) => one.m === 'stale-1'), false, '区间内旧明细被替换')
    assert.equal(after.entries.some((one) => one.m === 'stale-2'), false, '第二天旧明细被替换')
    assert.equal(after.entries.filter((one) => one.m === 'keep-3').length, 1, '区间外明细保留')
    assert.equal(after.entries.filter((one) => dateKeyOf(one.t) === k1 && one.st === 'ok').length, 1, '重建日 1 只有一份新明细')
    assert.equal(after.entries.filter((one) => dateKeyOf(one.t) === k2 && one.st === 'ok').length, 1, '重建日 2 只有一份新明细')
    ok('F 重建统一过滤旧 entries')
  }

  /* ------------------------------------------------------------ G */
  {
    const home = tempHome('rate-once')
    const rateFile = join(home, 'dsh-status-bar', 'exchange-rate.json')
    writeJson(rateFile, { rate: 7.1, fetchedAt: Date.now() - 1000, source: 'test' })
    const usdEntry = (seq) => ({
      t: EVENT_AT, sid: 'io-usd', p: '', m: 'io-usd', k: 'offPeak',
      tok: { i: M, cr: 0, cw: 0, o: 0 }, cur: 'USD', pv: 0, fv: 1, cost: null, st: 'unpriced', seq,
    })
    writeJson(ledgerFileOf(home), ledgerOf({
      updatedAt: Date.now() - 3600 * 1000,
      entries: [usdEntry(1), usdEntry(2), usdEntry(3)],
      days: { [DAY]: dayBucket({ input: 3 * M, calls: 3 }) },
    }))
    const handler = await loadHost(home, 'rate-once')
    let reads = 0
    const restore = patchFs('fs', 'readFileSync', (original) => function patched(target, ...args) {
      if (String(target) === rateFile) reads += 1
      return original.call(this, target, ...args)
    })
    try {
      const settled = await hit(handler, API + '/prices', {
        method: 'POST',
        body: JSON.stringify({
          models: {
            'io-usd': {
              currency: 'USD',
              peak: { input: 10, cacheRead: 0, cacheWrite: 0, output: 0 },
              offPeak: { input: 10, cacheRead: 0, cacheWrite: 0, output: 0 },
            },
          },
        }),
      })
      assert.equal(settled.body.ok, true, 'USD 欠账结算正常')
      const day = dayOf((await expectDaily(handler)).body, DAY)
      assert.equal(day.costByCurrency.USD, 30, '三笔 USD 合计 30')
    } finally {
      restore()
    }
    assert.equal(reads, 1, '同日同币种只读一次汇率（实际 ' + reads + ' 次）')
    ok('G 同日非 CNY 只读一次汇率')
  }

  /* ------------------------------------------------------------ H */
  {
    /* H1：daily 扫描写盘失败（ENOSPC）→ 不能返回 ok:true */
    const home = tempHome('daily-write-fail')
    const handler = await loadHost(home, 'daily-write-fail')
    await expectDaily(handler)
    writeSessionLog(home, 'io-write-fail', [usageEvent(1, 'deepseek-flash', EVENT_AT)])
    const beforeText = fs.readFileSync(ledgerFileOf(home), 'utf8')
    const restore = patchFs('fs', 'writeFileSync', (original) => function patched(file, ...args) {
      if (String(file).endsWith('usage-ledger.json.tmp') === true) {
        const error = new Error('ENOSPC: no space left on device, write')
        error.code = 'ENOSPC'
        throw error
      }
      return original.call(this, file, ...args)
    })
    try {
      const failed = await expectDaily(handler)
      assert.equal(failed.body.ok, false, 'H1 daily 写盘失败不得 200 ok:true')
      assert.equal(failed.body.reason, 'ledger-failed', 'H1 daily 写盘失败 reason=ledger-failed')
      assert.equal(fs.readFileSync(ledgerFileOf(home), 'utf8'), beforeText, 'H1 写盘失败时磁盘台账不变')
    } finally {
      restore()
    }
    const retried = await expectDaily(handler)
    assert.equal(retried.body.ok, true, 'H1 写盘恢复后 daily 成功')
    const dayAfter = dayOf(retried.body, DAY)
    assert.ok(dayAfter !== undefined && dayAfter.calls === 1, 'H1 恢复后只记一次，实际 ' + JSON.stringify(dayAfter === undefined ? null : dayAfter.calls))
    ok('H1 daily 写盘失败不发布 200 ok:true，恢复后重试成功')
  }
  {
    /* H2：readLedger 迁移写回失败 → daily 返回 ledger-failed，不假装成功 */
    const home = tempHome('migrate-write-fail')
    const handler = await loadHost(home, 'migrate-write-fail')
    await expectDaily(handler)
    writeJson(ledgerFileOf(home), ledgerOf({
      version: 1,
      updatedAt: Date.now() - 3600 * 1000,
      days: { [DAY]: dayBucket({ input: 1000, calls: 1, cost: 5 }) },
    }))
    const beforeText = fs.readFileSync(ledgerFileOf(home), 'utf8')
    const restore = patchFs('fs', 'writeFileSync', (original) => function patched(file, ...args) {
      if (String(file).endsWith('usage-ledger.json.tmp') === true) {
        const error = new Error('ENOSPC: no space left on device, write')
        error.code = 'ENOSPC'
        throw error
      }
      return original.call(this, file, ...args)
    })
    try {
      const failed = await expectDaily(handler)
      assert.equal(failed.body.ok, false, 'H2 迁移写回失败不得 200 ok:true')
      assert.equal(failed.body.reason, 'ledger-failed', 'H2 迁移写回失败 reason=ledger-failed')
      assert.equal(fs.readFileSync(ledgerFileOf(home), 'utf8'), beforeText, 'H2 迁移写回失败时旧台账字节不变')
    } finally {
      restore()
    }
    const retried = await expectDaily(handler)
    assert.equal(retried.body.ok, true, 'H2 写盘恢复后 daily 成功')
    assert.equal(readJson(ledgerFileOf(home)).version, 4, 'H2 恢复后迁移落盘到 v4')
    ok('H2 readLedger 迁移写回失败不发布 200 ok:true')
  }
  {
    /* H3：主账坏 + 备份恢复写回失败 → daily 返回 ledger-failed，不覆盖原文件 */
    const home = tempHome('backup-write-fail')
    const handler = await loadHost(home, 'backup-write-fail')
    await expectDaily(handler)
    writeJson(backupFileOf(home), ledgerOf({
      version: 3,
      updatedAt: Date.now() - 3600 * 1000,
      days: { [DAY]: dayBucket({ input: 1000, calls: 1, cost: 9 }) },
    }))
    fs.writeFileSync(ledgerFileOf(home), '[]', 'utf8')
    const beforeBak = fs.readFileSync(backupFileOf(home), 'utf8')
    const restore = patchFs('fs', 'writeFileSync', (original) => function patched(file, ...args) {
      if (String(file).endsWith('usage-ledger.json.tmp') === true) {
        const error = new Error('ENOSPC: no space left on device, write')
        error.code = 'ENOSPC'
        throw error
      }
      return original.call(this, file, ...args)
    })
    try {
      const failed = await expectDaily(handler)
      assert.equal(failed.body.ok, false, 'H3 备份恢复写回失败不得 200 ok:true')
      assert.equal(failed.body.reason, 'ledger-failed', 'H3 备份恢复写回失败 reason=ledger-failed')
      assert.equal(fs.readFileSync(backupFileOf(home), 'utf8'), beforeBak, 'H3 备份字节不变')
      assert.equal(fs.readFileSync(ledgerFileOf(home), 'utf8'), '[]', 'H3 主账未被半恢复覆盖')
    } finally {
      restore()
    }
    const retried = await expectDaily(handler)
    assert.equal(retried.body.ok, true, 'H3 写盘恢复后 daily 成功')
    assert.equal(readJson(ledgerFileOf(home)).days[DAY].cost, 9, 'H3 恢复后从备份修复出 ¥9')
    ok('H3 readLedger 备份恢复写回失败不发布 200 ok:true')
  }

  console.log('\nLEDGER IO CHECKS PASSED (' + results.length + ' 组)')
}

main().catch((error) => {
  console.error('LEDGER IO CHECKS FAILED: ' + (error && error.message ? error.message : error))
  console.error(error)
  process.exitCode = 1
})
