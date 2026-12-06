/*
 * priceBookVersion 跨进程语义验收：
 *   只有价目/倍率真的变化才 +1；同一份价目在一个新进程里重复上报**不得**涨价本号。
 *
 * 修复前：activePriceFingerprint 是进程内存值，重启后为 null → 每进程首次 POST /api/prices
 * 都被判成“已变更”，同价目两进程 7→8→9（实测）。
 * 修复后：以台账持久化的 billingFingerprint 判断首次上报；同价不涨，真改价才 +1。
 *
 * Run: node tests/verify-price-version.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')

const ROOT = path.join(__dirname, '..')
const INDEX = path.join(ROOT, 'lib', 'index.js')
const API = '/dsh-desktop-statusbar/api'
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-price-version-'))
const LEDGER = path.join(HOME, 'dsh-status-bar', 'usage-ledger.json')

function bookOf(input) {
  const tier = { input, cacheRead: 0, cacheWrite: 0, output: 0 }
  return { m: { tiered: false, currency: 'CNY', peak: { ...tier }, offPeak: { ...tier } } }
}

/* 与 host fingerprintOf 同格式（只覆盖本测试用到的字段）。 */
function bookFingerprint(book) {
  const rows = Object.keys(book).sort().map((name) => {
    const one = book[name]
    const tierOf = (t) => [t.input, t.cacheRead, t.cacheWrite, t.output]
    return [name, tierOf(one.peak), tierOf(one.offPeak), one.tiered === false ? 0 : 1,
      one.currency === 'USD' ? 'USD' : 'CNY', null, one.feeConfigured === true ? 1 : 0]
  })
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
    const res = { writeHead(code) { status = code }, end(body) { text = body } }
    Promise.resolve(handler(req, res)).then(() => {
      resolve({ status, body: text === null ? null : JSON.parse(text) })
    }, reject)
    if (options.body !== undefined) for (const fn of listeners.data || []) fn(options.body)
    for (const fn of listeners.end || []) fn()
  })
}

async function loadHost(tag) {
  process.env.DSH_HOME = HOME
  globalThis.setInterval = () => 0
  const mod = await import(pathToFileURL(INDEX).href + '?price-version=' + encodeURIComponent(tag))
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

function readLedger() {
  return JSON.parse(fs.readFileSync(LEDGER, 'utf8'))
}

async function main() {
  const dir = path.join(HOME, 'dsh-status-bar')
  fs.mkdirSync(dir, { recursive: true })
  const initial = bookOf(1)
  fs.writeFileSync(LEDGER, JSON.stringify({
    version: 4,
    updatedAt: 1,
    priceFingerprint: bookFingerprint(initial),
    unpricedBackfill: 'done',
    costByCurrencyBackfill: 'done',
    providerPricingAuditVersion: 4,
    priceBookVersion: 7,
    formulaVersion: 1,
    entries: [],
    priceSnapshots: {},
    repairAudit: [],
    days: {},
    seen: {},
    sessions: {},
    files: {},
  }))

  /* 进程 1：同一份价目首次上报 → 不得 +1。 */
  const h1 = await loadHost('one')
  let posted = await hit(h1, API + '/prices', { method: 'POST', body: JSON.stringify({ models: initial }) })
  assert.equal(posted.status, 200, '进程1：POST /api/prices 200')
  assert.equal(posted.body.changed, false, '进程1：与台账价目相同 → changed=false')
  assert.equal(readLedger().priceBookVersion, 7, '进程1：同价目重复上报 pv 不涨（bug 时 7→8）')

  /* 进程 2：重启后再次上报同一份价目 → 仍不得 +1。 */
  const h2 = await loadHost('two')
  posted = await hit(h2, API + '/prices', { method: 'POST', body: JSON.stringify({ models: initial }) })
  assert.equal(posted.status, 200, '进程2：POST /api/prices 200')
  assert.equal(posted.body.changed, false, '进程2：同价目 → changed=false')
  assert.equal(readLedger().priceBookVersion, 7, '进程2：跨进程同价目 pv 仍为 7（bug 时 8→9）')

  /* 真的改价 → +1。 */
  const changedBook = bookOf(2)
  posted = await hit(h2, API + '/prices', { method: 'POST', body: JSON.stringify({ models: changedBook }) })
  assert.equal(posted.status, 200, '改价：POST /api/prices 200')
  assert.equal(posted.body.changed, true, '改价：changed=true')
  assert.equal(readLedger().priceBookVersion, 8, '改价：priceBookVersion 7→8')

  /* 同进程重复上报改价后的价目 → 不变。 */
  posted = await hit(h2, API + '/prices', { method: 'POST', body: JSON.stringify({ models: changedBook }) })
  assert.equal(posted.body.changed, false, '同进程重复：changed=false')
  assert.equal(readLedger().priceBookVersion, 8, '同进程重复：pv 仍为 8')

  /* 进程 3：重启后上报改价后的价目 → 不变；再改回初始价 → +1。 */
  const h3 = await loadHost('three')
  posted = await hit(h3, API + '/prices', { method: 'POST', body: JSON.stringify({ models: changedBook }) })
  assert.equal(posted.body.changed, false, '进程3：重启后同价目 changed=false')
  assert.equal(readLedger().priceBookVersion, 8, '进程3：重启后同价目 pv 仍为 8')
  posted = await hit(h3, API + '/prices', { method: 'POST', body: JSON.stringify({ models: initial }) })
  assert.equal(posted.body.changed, true, '进程3：真的改回旧价 changed=true')
  assert.equal(readLedger().priceBookVersion, 9, '进程3：真的改价才 8→9')

  console.log('PRICE VERSION CHECKS PASSED: 同价目跨进程 7→7→7；改价 +1；重复不涨')
}

main().catch((error) => {
  console.error('PRICE VERSION CHECKS FAILED:', error && error.stack ? error.stack : error)
  process.exitCode = 1
}).finally(() => {
  try { fs.rmSync(HOME, { recursive: true, force: true }) } catch (error) { /* best effort */ }
})
