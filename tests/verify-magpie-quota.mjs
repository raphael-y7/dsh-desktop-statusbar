/**
 * Magpie 余额接入的回归测试。
 *
 * 覆盖两层：
 *   ① 纯解析（lib/balance-api.js 的 magpie* 函数）—— 用**生产同一份实现**跑，不另写旁路；
 *   ② 静态接线（lib/index.js / lib/client.js）—— 防止后续把 magpie 分支又改回横杠、或漏传 session；
 *   ③ 实时联调（**默认离线**，需显式开启）—— 只有设置 `MAGPIE_LIVE=1` 时才直连本机
 *      127.0.0.1:3425 网关，确认 group/deepseek-flash 解析出的不再是
 *      "DEEPSEEK_API_KEY 的 ¥75.87"，而是 workbuddy 的剩余积分。
 *
 * 用法：node tests/verify-magpie-quota.mjs（退出码 0 = 通过；默认不联网，MAGPIE_LIVE=1 才联调）
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  adaptersFor,
  magpieModelProvider, magpieModelPrefix, magpieModelQuotaProvider, magpieRecentProvider, magpieBalanceOf,
  magpieAccountFromRoute, magpieParseMoney, magpieQuotaEntries, magpieFilterActiveQuotas,
} from '../lib/balance-api.js'
import {
  queryBalanceForTest,
  providerConfigFromSettings,
  parseGenericRelayBalance,
  parseGenericRelayBalanceAny,
  queryGenericRelayBalance,
} from '../lib/index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
/* 隔离真实 ~/.dsh：否则本机 relay-balance.json 里遗留的同名平台档案会先于
   Magpie providerHint 命中，测试结果随环境漂移。这里故意放一条 orbi 平台档案，
   验证「没有明确平台通道（provider 未在模型页配置）时不能拦截 Magpie」。 */
const TEMP_HOME = mkdtempSync(join(tmpdir(), 'dsb-magpie-quota-'))
process.env.DSH_HOME = TEMP_HOME
mkdirSync(join(TEMP_HOME, 'dsh-status-bar'), { recursive: true })
writeFileSync(join(TEMP_HOME, 'dsh-status-bar', 'relay-balance.json'), JSON.stringify({
  version: 2,
  channels: [{
    channelKey: 'orbi',
    endpoint: 'https://orbi.invalid/api/user/self',
    tokenHeader: 'authorization',
    userIdHeader: 'New-Api-User',
    tokenPrefix: 'Bearer ',
    balancePath: 'data.quota',
    currency: 'CNY',
    feeMultiplier: 1,
    balanceDivisor: 500000,
    headerNames: [],
  }],
}), 'utf8')
process.on('exit', () => { try { rmSync(TEMP_HOME, { recursive: true, force: true }) } catch (error) { /* best effort */ } })
let passed = 0
function check(name, fn) {
  fn()
  passed += 1
  console.log('  ✓ ' + name)
}

/* ---------------------------------------------------------------- ① 纯解析 */

/* 与真实上游同形的两个 workbuddy 账号：amount 是**已用**数量（实测语义）。 */
const QUOTAS = {
  data: [
    {
      provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', plan: 'Free plan', user: 'X.Y.z',
      windows: [
        { name: 'Credits', used: 0, remaining: 100, limit: 500, unit: 'credits', display: '0 / 500' },
        { name: 'Total credits', used: 40.15853399643979, remaining: 59.84146600356021, amount: 1917.56999833, limit: 4775, unit: 'credits', display: '1917.57 / 4775' },
        { name: 'deepseek-v4.1-flash tokens (est.)', used: 47.6, remaining: 52.4, amount: 95286499, limit: 200000000 },
      ],
    },
    {
      provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', plan: 'Free plan', user: 'Ash.',
      windows: [
        { name: 'Total credits', used: 33.15124994325001, remaining: 66.84875005674999, amount: 1326.04999773, limit: 4000, unit: 'credits', display: '1326.05 / 4000' },
      ],
    },
    { provider: 'zcode', name: 'ZCode', kind: 'subscription', plan: 'ZCode 1024 Dev Day', user: 'ejfyr763', windows: [], error: 'this account has no GLM Coding Plan' },
    { provider: 'orbis', name: 'orbis', kind: 'balance', windows: [], balance: '¥0.03', lastServedAt: '2026-11-03T13:39:44Z' },
  ],
}

check('amount 是已用数量：剩余 = limit - amount（不是直接拿 amount）', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'workbuddy', account: 'X.Y.z' })
  assert.equal(value.ok, true)
  assert.equal(value.mode, 'credits')
  assert.equal(value.isCredits, true)
  assert.equal(value.currency, '')
  /* 4775 - 1917.56999833 = 2857.43000167 → 2,857.43 */
  assert.equal(value.total, '2,857.43')
  assert.equal(value.account, 'X.Y.z')
})

check('按账号精确匹配：Ash. 的剩余独立计算', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'workbuddy', account: 'Ash.' })
  assert.equal(value.ok, true)
  assert.equal(value.total, '2,673.95') /* 4000 - 1326.04999773 */
})

check('账号匹配不到时按池汇总，不报错也不显示错数', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'workbuddy', account: '不存在的账号' })
  assert.equal(value.ok, true)
  assert.equal(value.total, '5,531.38') /* 2857.43 + 2673.95 */
})

check('金额型（orbis ¥0.03）：币种/金额从 balance 串识别', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'orbis' })
  assert.equal(value.ok, true)
  assert.equal(value.mode, 'money')
  assert.equal(value.currency, 'CNY')
  assert.equal(value.total, '0.03')
  assert.equal(value.toppedUp, '0.03')
})

check('selen 金额型（$1.97）：provider 名不在 quotas 前缀也能解析', () => {
  const value = magpieBalanceOf(
    { data: [{ provider: 'selen', kind: 'balance', windows: [], balance: '$1.97' }] },
    { provider: 'selen' },
  )
  assert.equal(value.ok, true)
  assert.equal(value.mode, 'money')
  assert.equal(value.currency, 'USD')
  assert.equal(value.total, '1.97')
})

check('订阅账号带 error（ZCode）：如实失败，不显示 0', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'zcode' })
  assert.equal(value.ok, false)
  assert.equal(value.reason, 'magpie-upstream-error')
})

check('provider 不在 quotas：magpie-provider-not-found', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'deepseek' })
  assert.equal(value.ok, false)
  assert.equal(value.reason, 'magpie-provider-not-found')
})

check('rewards 覆盖所有账号（气泡里能看具体账号的具体余额）', () => {
  const value = magpieBalanceOf(QUOTAS, { provider: 'workbuddy', account: 'X.Y.z' })
  assert.equal(Array.isArray(value.rewards), true)
  assert.equal(value.rewards.length, 2)
  assert.ok(value.rewards[0].name.indexOf('X.Y.z') === 0)
})

check('models 的 owned_by 与模型前缀兜底', () => {
  const models = {
    data: [
      { id: 'group/deepseek-flash', owned_by: 'workbuddy' },
      { id: 'orbis/x', owned_by: 'orbis' },
      { id: 'selen/gpt-5.5', owned_by: 'selen' },
      { id: 'selen/gpt-6-astra', owned_by: 'selen' },
      { id: 'orbis/gpt-6-astra', owned_by: 'orbis' },
    ],
  }
  assert.equal(magpieModelProvider(models, 'group/deepseek-flash'), 'workbuddy')
  assert.equal(magpieModelProvider(models, 'missing'), null)
  assert.equal(magpieModelProvider(models, 'gpt-5.5'), 'selen') /* 唯一后缀 */
  assert.equal(magpieModelProvider(models, 'gpt-6-astra'), null) /* 多个 owner：不猜 */
  assert.equal(magpieModelPrefix('group/deepseek-flash'), 'group')
  assert.equal(magpieModelPrefix('nope'), null)
})

/* 订阅型配额：used/remaining 是百分比窗口（没有 unit=credits），必须按 percent 解析，不能当积分。 */
check('work/codex 订阅百分比窗口（5h/7d）解析为 percent，不是 credits', () => {
  const quotas = {
    data: [{
      provider: 'work/codex', name: 'codex', kind: 'subscription', user: 'u1',
      windows: [
        { name: '5 hours', used: 19, remaining: 81 },
        { name: '7 days', used: 45, remaining: 55 },
      ],
    }],
  }
  const value = magpieBalanceOf(quotas, { provider: 'work/codex' })
  assert.equal(value.ok, true)
  assert.equal(value.mode, 'percent')
  assert.equal(value.isPercent, true)
  assert.equal(value.isCredits, undefined, 'percent 不能标成积分')
  /* primary 优先「五小时」窗口：total = 5 hours 的已用 19% */
  assert.equal(value.total, '19.00%')
  assert.equal(value.currency, '', '百分比不带货币')
  /* 完整 windows 透传（供客户端画五小时/七天进度条） */
  assert.ok(Array.isArray(value.windows), 'percent 应带 windows 数组')
  assert.equal(value.windows.length, 2)
  assert.equal(value.windows[0].name, '5 hours')
  assert.equal(value.windows[0].used, 19)
  assert.equal(value.windows[0].remaining, 81)
  assert.equal(value.windows[1].name, '7 days')
  assert.equal(value.windows[1].used, 45)
})

check('percent 无五小时窗口时 primary = 合并后 used 最大的一类', () => {
  const quotas = {
    data: [{
      provider: 'p3', kind: 'subscription', user: 'u',
      windows: [
        { name: 'monthly', used: 10, remaining: 90 },
        { name: 'weekly', used: 45, remaining: 55 },
      ],
    }],
  }
  const value = magpieBalanceOf(quotas, { provider: 'p3' })
  assert.equal(value.mode, 'percent')
  assert.equal(value.total, '45.00%', '无五小时 → 合并后 used 最大的一类（weekly 45%）')
  assert.equal(value.windows.length, 2)
})

check('percent 多账号：5h/7d 各账号合并为综合百分比（不取单账号）', () => {
  const quotas = {
    data: [
      { provider: 'p5', kind: 'subscription', user: 'a',
        windows: [{ name: '5 hours', used: 20, remaining: 80 }, { name: '7 days', used: 30, remaining: 70 }] },
      { provider: 'p5', kind: 'subscription', user: 'b',
        windows: [{ name: '5 hours', used: 60, remaining: 40 }, { name: '7 days', used: 50, remaining: 50 }] },
    ],
  }
  const value = magpieBalanceOf(quotas, { provider: 'p5' })
  assert.equal(value.mode, 'percent')
  assert.equal(value.windows.length, 2)
  /* 无 limit ⇒ 按账号数等权平均：5h remaining (80+40)/2=60%，used (20+60)/2=40%；
     7d remaining (70+50)/2=60%，used (30+50)/2=40%。total = fiveHour 合并 used = 40%。 */
  assert.equal(value.windows[0].name, '5 hours')
  assert.equal(value.windows[0].remaining, 60, '5h 综合剩余 60%（不是单取任一账号 80/40）')
  assert.equal(value.windows[0].used, 40)
  assert.equal(value.windows[1].name, '7 days')
  assert.equal(value.windows[1].remaining, 60, '7d 综合剩余 60%')
  assert.equal(value.total, '40.00%', 'total 取 fiveHour 合并后的 used 40%')
  /* 每个合并窗口带 items（逐账号明细）：5h 两条，分别是 a 剩余 80、b 剩余 40 */
  const fiveItems = value.windows[0].items
  assert.ok(Array.isArray(fiveItems) && fiveItems.length === 2, '5h 窗口带 2 条账号明细')
  assert.deepEqual(fiveItems.map((one) => one.name), ['a', 'b'], '5h 明细账号名')
  assert.equal(fiveItems[0].remaining, 80, 'a 的 5h 剩余 80')
  assert.equal(fiveItems[1].remaining, 40, 'b 的 5h 剩余 40')
  /* 合并窗口带通用 key（建议修-3）：fiveHour / sevenDay，供客户端本地化优先使用。 */
  assert.equal(value.windows[0].key, 'fiveHour', '5h 合并窗口 key=fiveHour')
  assert.equal(value.windows[1].key, 'sevenDay', '7d 合并窗口 key=sevenDay')
  const sevenItems = value.windows[1].items
  assert.ok(Array.isArray(sevenItems) && sevenItems.length === 2, '7d 窗口带 2 条账号明细')
  assert.equal(sevenItems[1].remaining, 50, 'b 的 7d 剩余 50')
})

check('percent 多账号带 limit：按 limit 加权平均', () => {
  const quotas = {
    data: [
      { provider: 'p6', kind: 'subscription', user: 'a',
        windows: [{ name: '5 hours', used: 0, remaining: 100, limit: 100 }] },
      { provider: 'p6', kind: 'subscription', user: 'b',
        windows: [{ name: '5 hours', used: 50, remaining: 50, limit: 300 }] },
    ],
  }
  const value = magpieBalanceOf(quotas, { provider: 'p6' })
  /* limit 加权：remaining = (100*100 + 50*300)/(100+300) = (10000+15000)/400 = 62.5 */
  const win = value.windows[0]
  assert.ok(Math.abs(win.remaining - 62.5) < 1e-9, 'remaining 按 limit 加权 = 62.5，实际 ' + win.remaining)
  assert.ok(Math.abs(win.used - 37.5) < 1e-9, 'used 按 limit 加权 = 37.5')
  assert.equal(value.total, '37.50%')
})

check('percent 指定 account 也只汇总全部账号（与 WorkBuddy 统一口径）', () => {
  const quotas = {
    data: [
      { provider: 'p7', kind: 'subscription', user: 'a',
        windows: [{ name: '5 hours', used: 20, remaining: 80 }] },
      { provider: 'p7', kind: 'subscription', user: 'b',
        windows: [{ name: '5 hours', used: 60, remaining: 40 }] },
    ],
  }
  /* options.account='a'（模拟 Magpie route 指定账号）：percent 仍须汇总 a+b。 */
  const value = magpieBalanceOf(quotas, { provider: 'p7', account: 'a' })
  assert.equal(value.mode, 'percent')
  assert.equal(value.windows[0].remaining, 60, '5h 综合剩余 (80+40)/2=60%，不受 account=a 影响')
  assert.equal(value.total, '40.00%', 'total 取合并 used 40%')
  assert.equal(value.windows[0].items.length, 2, 'items 仍包含 a 和 b 两个账号')
  assert.deepEqual(value.windows[0].items.map((one) => one.name), ['a', 'b'])
})

check('percent 窗口：忽略 image-only 与文本占位窗口', () => {
  const quotas = {
    data: [{
      provider: 'p1', kind: 'subscription', user: 'u',
      windows: [
        { name: 'image gen', used: 80, remaining: 20 },
        { name: '5 hours', used: 12, remaining: 88 },
        { name: 'bad', used: 'x', remaining: null },
      ],
    }],
  }
  const value = magpieBalanceOf(quotas, { provider: 'p1' })
  assert.equal(value.mode, 'percent')
  assert.equal(value.total, '12.00%', 'image-only 与坏数据被忽略，取真正的时间窗口')
})

check('credits 窗口优先于 percent 窗口（有 unit=credits 时不按百分比）', () => {
  const quotas = {
    data: [{
      provider: 'p2', kind: 'subscription', user: 'u',
      windows: [
        { name: 'Credits', used: 5, remaining: 95, limit: 100, amount: 5, unit: 'credits' },
        { name: '5 hours', used: 12, remaining: 88 },
      ],
    }],
  }
  const value = magpieBalanceOf(quotas, { provider: 'p2' })
  assert.equal(value.mode, 'credits')
  assert.equal(value.isCredits, true)
  assert.equal(value.isPercent, undefined)
})

check('模型 work/codex/gpt-6-luna → quotas provider work/codex（通用最长前缀匹配）', () => {
  const quotas = { data: [
    { provider: 'work/codex', kind: 'subscription', windows: [{ name: '5 hours', used: 19, remaining: 81 }] },
    { provider: 'work', kind: 'subscription', windows: [] },
    { provider: 'other', kind: 'subscription', windows: [] },
  ] }
  /* owned_by 是 work，前缀只取第一段也是 work，都不是 quotas 里的完整 provider；
     最长前缀匹配应命中 work/codex。 */
  assert.equal(magpieModelProvider({ data: [{ id: 'work/codex/gpt-6-luna', owned_by: 'work' }] }, 'work/codex/gpt-6-luna'), 'work')
  assert.equal(magpieModelQuotaProvider(quotas, 'work/codex/gpt-6-luna'), 'work/codex')
  assert.equal(magpieModelQuotaProvider(quotas, 'nope/x'), null)
  assert.equal(magpieModelQuotaProvider(quotas, 'work/codex/gpt-6-luna/extra'), 'work/codex')
})

check('magpieRecentProvider：最新在前取第一条 req 匹配的成功行（忽略大小写、失败行/缺 status 跳过）', () => {
  const data = { rows: [
    { req: 'group/deepseek-flash', provider: 'stale-fail', status: 500 },
    { req: 'GROUP/DeepSeek-Flash', provider: 'workbuddy', status: 200, providerAccount: 'B1' },
    { req: 'group/deepseek-flash', provider: 'older', status: 200 },
  ] }
  assert.equal(magpieRecentProvider(data, 'group/deepseek-flash'), 'workbuddy')
  assert.equal(magpieRecentProvider([{ req: 'group/deepseek-flash', provider: 'newest', status: 201 }], 'group/deepseek-flash'), 'newest', '数组形也接受')
  assert.equal(magpieRecentProvider({ rows: [{ req: 'x', provider: 'nostatus' }] }, 'x'), null, '缺 status 不能当成功')
  assert.equal(magpieRecentProvider({ rows: [{ req: 'x', provider: 'nostatus' }, { req: 'x', provider: 'ok', status: 200 }] }, 'x'), 'ok',
    '缺 status 行跳过后继续找下一条成功行')
})

check('magpieRecentProvider：无匹配 / 空值 / 坏形状 → null', () => {
  assert.equal(magpieRecentProvider({ rows: [{ req: 'other', provider: 'x' }] }, 'group/deepseek-flash'), null)
  assert.equal(magpieRecentProvider(null, 'x'), null)
  assert.equal(magpieRecentProvider({ rows: 'bad' }, 'x'), null)
  assert.equal(magpieRecentProvider({ rows: [{ req: 'x', provider: ' ' }] }, 'x'), null)
  assert.equal(magpieRecentProvider({ rows: [{ req: 'x', provider: 'y', status: 404 }] }, 'x'), null)
  assert.equal(magpieRecentProvider({ rows: [] }, ''), null)
})

check('orbi 别名：magpieQuotaEntries 能命中 quotas 里的 orbis', () => {
  const quotas = { data: [{ provider: 'orbis', name: 'orbis', kind: 'balance', windows: [], balance: '$1.97' }] }
  const entries = magpieQuotaEntries(quotas, 'orbi')
  assert.equal(entries.length, 1)
  assert.equal(entries[0].provider, 'orbis')
})

check('route 多种形状都能取到账号；null 安全', () => {
  assert.equal(magpieAccountFromRoute({ route: 'X.Y.z' }), 'X.Y.z')
  assert.equal(magpieAccountFromRoute({ route: { providerAccount: 'Ash.' } }), 'Ash.')
  assert.equal(magpieAccountFromRoute({ route: null }), null)
  assert.equal(magpieAccountFromRoute(null), null)
})

check('金额串解析：¥/￥/CNY/$ 都能识别', () => {
  assert.deepEqual(magpieParseMoney('¥0.03'), { currency: 'CNY', amount: 0.03 })
  assert.deepEqual(magpieParseMoney('￥12.5'), { currency: 'CNY', amount: 12.5 })
  assert.deepEqual(magpieParseMoney('$3.17'), { currency: 'USD', amount: 3.17 })
  assert.equal(magpieParseMoney('no-number'), null)
})

/* --------------------------------------- 停用账号过滤（3.1.2） */

check('magpieFilterActiveQuotas：只保留启用账号对应的 pin/label 条目，不改入参', () => {
  const quotas = {
    data: [
      { provider: 'workbuddy', user: 'X.Y.z', pin: 'p-on', windows: [] },
      { provider: 'workbuddy', user: 'Ash.', pin: 'p-off', windows: [] },
      { provider: 'workbuddy', user: 'Ghost', pin: 'p-missing', windows: [] },
      { provider: 'workbuddy', user: 'NumPin', pin: 42, windows: [] },
      { provider: 'orbis', user: 'Orbi User', balance: '¥0.03' },
      { provider: 'zcode', user: 'disabled', balance: '$1.00' },
      { provider: 'selen', user: 'unknown', balance: '$2.00' },
    ],
  }
  const accounts = {
    data: [
      { pin: ' p-on ', on: true, provider: 'workbuddy', label: ' X.Y.z ' },
      { pin: 'p-off', on: false, provider: 'workbuddy', label: 'Ash.' },
      { pin: 42, on: true, provider: 'workbuddy', label: 'NumPin' },
      { on: true, provider: 'orbi', label: 'orbi user' },
      { on: false, provider: 'zcode', label: 'disabled' },
      { on: false, provider: 'selen', label: 'unknown' },
      { on: true, provider: 'other', label: 'unknown' },
    ],
  }
  const snapshot = JSON.stringify(quotas)
  const filtered = magpieFilterActiveQuotas(quotas, accounts)
  assert.deepEqual(filtered.data.map((one) => one.user), ['X.Y.z', 'NumPin', 'Orbi User'],
    'pin 优先（trim/数字转字符串）；无 pin 时按 provider（orbi↔orbis）+ user 对 label；未知/停用项不纳入')
  assert.equal(JSON.stringify(quotas), snapshot, '不修改入参 quotas')
})

check('magpieFilterActiveQuotas：停用账号不进 rewards 与合计', () => {
  const quotas = {
    data: [
      {
        provider: 'workbuddy', kind: 'subscription', user: 'X.Y.z', pin: 'p-on',
        windows: [{ name: 'Total credits', amount: 1917.56999833, limit: 4775, unit: 'credits' }],
      },
      {
        provider: 'workbuddy', kind: 'subscription', user: 'Ash.', pin: 'p-off',
        windows: [{ name: 'Total credits', amount: 1326.04999773, limit: 4000, unit: 'credits' }],
      },
    ],
  }
  const accounts = {
    data: [
      { pin: 'p-on', on: true, provider: 'workbuddy', label: 'X.Y.z' },
      { pin: 'p-off', on: false, provider: 'workbuddy', label: 'Ash.' },
    ],
  }
  const value = magpieBalanceOf(magpieFilterActiveQuotas(quotas, accounts), { provider: 'workbuddy' })
  assert.equal(value.ok, true)
  assert.equal(value.total, '2,857.43')
  assert.equal(value.rewards.length, 1)
  assert.ok(value.rewards[0].name.indexOf('X.Y.z') === 0)
  assert.equal(JSON.stringify(value).indexOf('Ash.'), -1, '停用账号不进入 rewards/合计')
})

check('magpieFilterActiveQuotas：全部停用 → 过滤后为空；accounts 无效时原样返回', () => {
  const quotas = { data: [{ provider: 'workbuddy', user: 'X.Y.z', pin: 'p1', windows: [] }] }
  const allOff = magpieFilterActiveQuotas(quotas, { data: [{ pin: 'p1', on: false, provider: 'workbuddy', label: 'X.Y.z' }] })
  assert.deepEqual(allOff.data, [])
  for (const bad of [undefined, null, {}, { data: null }, { data: {} }, { data: 'x' }]) {
    assert.equal(magpieFilterActiveQuotas(quotas, bad), quotas,
      'accounts 无效/缺失应原样返回 quotasData：' + JSON.stringify(bad))
  }
})

check('magpieFilterActiveQuotas：无 pin/user 的 provider 级条目在至少一个启用账号时保留，全停用则剔除', () => {
  const quotas = {
    data: [
      { provider: 'orbis', kind: 'balance', balance: '¥0.03', windows: [] },
      { provider: 'workbuddy', user: 'X.Y.z', pin: 'p-on', windows: [] },
      { provider: 'workbuddy', user: 'Ash.', pin: 'p-off', windows: [] },
    ],
  }
  const accounts = {
    data: [
      { provider: 'orbis', on: true, label: 'orbis-main' },
      { provider: 'orbis', on: false, label: 'orbis-old' },
      { provider: 'workbuddy', pin: 'p-on', on: true, label: 'X.Y.z' },
      { provider: 'workbuddy', pin: 'p-off', on: false, label: 'Ash.' },
    ],
  }
  const filtered = magpieFilterActiveQuotas(quotas, accounts)
  assert.deepEqual(filtered.data.map((one) => one.provider + ':' + (one.user || '')),
    ['orbis:', 'workbuddy:X.Y.z'],
    'orbis 无标识 provider 级条目因有启用账号而保留；workbuddy 停用账号条目剔除')
  const allOff = magpieFilterActiveQuotas(
    { data: [{ provider: 'orbis', kind: 'balance', balance: '¥0.03', windows: [] }] },
    { data: [{ provider: 'orbis', on: false, label: 'orbis-old' }] }
  )
  assert.deepEqual(allOff.data, [], 'provider 在 accounts 中但全部停用 ⇒ 无 active，provider 级条目也不保留')
})

check('magpieFilterActiveQuotas：accounts 未列出的 provider 条目原样保留', () => {
  const quotas = {
    data: [
      { provider: 'work/codex', kind: 'subscription', user: 'team', pin: 'cx-1', windows: [] },
      { provider: 'workbuddy', user: 'Ash.', pin: 'p-off', windows: [] },
    ],
  }
  const accounts = {
    data: [
      { provider: 'workbuddy', pin: 'p-off', on: false, label: 'Ash.' },
      { provider: 'orbis', on: true, label: 'orbis-main' },
    ],
  }
  const filtered = magpieFilterActiveQuotas(quotas, accounts)
  assert.deepEqual(filtered.data.map((one) => one.provider), ['work/codex'],
    'work/codex 不在 accounts 中 ⇒ 不过滤、原样保留；workbuddy 在 accounts 中但全停用 ⇒ 剔除')
})

check('magpieFilterActiveQuotas：pin 按 provider 隔离，跨 provider 同 pin 不误保留', () => {
  const quotas = {
    data: [
      { provider: 'workbuddy', user: 'A', pin: 'shared-pin', windows: [] },
      { provider: 'orbis', user: 'B', pin: 'shared-pin', windows: [] },
      { provider: 'selen', user: 'C', pin: 'shared-pin', windows: [] },
    ],
  }
  const accounts = {
    data: [
      { provider: 'workbuddy', pin: 'shared-pin', on: true, label: 'A' },
      { provider: 'orbis', pin: 'shared-pin', on: false, label: 'B' },
      { provider: 'selen', pin: 'shared-pin', on: false, label: 'C' },
    ],
  }
  const filtered = magpieFilterActiveQuotas(quotas, accounts)
  assert.deepEqual(filtered.data.map((one) => one.provider), ['workbuddy'],
    '只有 workbuddy 的同 pin 账号启用；orbis/selen 同 pin 停用不得被误保留')
})

/* --------------------------------------- 通用中转站（不依赖 Magpie） */

check('providerConfigFromSettings：从 settings.describe 的 providers 配置取 baseURL/apiKeyEnv', () => {
  const fakeCtx = {
    get: (key) => key === 'settings' ? {
      describe: () => [
        { ns: 'other', value: { unrelated: true } },
        {
          ns: 'include:llm-pi-ai',
          value: {
            providers: {
              selen: { apiKeyEnv: 'SELEN_API_KEY', baseURL: 'https://selenapi.com/v1', models: [] },
              orbis: { apiKeyEnv: 'ORBIS_API_KEY', baseURL: 'https://orbis.example/v1' },
            },
          },
        },
      ],
    } : null,
  }
  assert.deepEqual(providerConfigFromSettings(fakeCtx, 'selen'), {
    baseURL: 'https://selenapi.com/v1',
    apiKeyEnv: 'SELEN_API_KEY',
  })
  assert.deepEqual(providerConfigFromSettings(fakeCtx, 'orbis'), {
    baseURL: 'https://orbis.example/v1',
    apiKeyEnv: 'ORBIS_API_KEY',
  })
  assert.equal(providerConfigFromSettings(fakeCtx, 'missing'), null)
  assert.equal(providerConfigFromSettings(null, 'selen'), null)
  assert.equal(providerConfigFromSettings({ get: () => null }, 'selen'), null)
})

check('providerConfigFromSettings：兼容 id/name/provider 条目形态', () => {
  const fakeCtx = {
    get: () => ({
      describe: () => [
        { ns: 'x', value: { list: [{ id: 'foo', baseURL: 'https://foo.example/v1', apiKeyEnv: 'FOO_API_KEY' }] } },
        { ns: 'y', value: [{ name: 'bar', baseURL: 'https://bar.example/v1', apiKeyEnv: 'BAR_API_KEY' }] },
      ],
    }),
  }
  assert.deepEqual(providerConfigFromSettings(fakeCtx, 'foo'), { baseURL: 'https://foo.example/v1', apiKeyEnv: 'FOO_API_KEY' })
  assert.deepEqual(providerConfigFromSettings(fakeCtx, 'bar'), { baseURL: 'https://bar.example/v1', apiKeyEnv: 'BAR_API_KEY' })
})

check('parseGenericRelayBalance：usage / user-self / credits 三种响应', () => {
  const usage = parseGenericRelayBalance('usage', { balance: 1.967, billing: { unit: 'USD' } })
  assert.deepEqual(usage, { currency: 'USD', total: '1.97' })
  const usageBilling = parseGenericRelayBalance('usage', { billing: { balance: 2.5, unit: 'CNY' } })
  assert.deepEqual(usageBilling, { currency: 'CNY', total: '2.50' })
  const usageRemaining = parseGenericRelayBalance('usage', { remaining: 3, unit: 'USD' })
  assert.deepEqual(usageRemaining, { currency: 'USD', total: '3.00' })
  const userSelf = parseGenericRelayBalance('user-self', { data: { balance: 8.5 } })
  assert.deepEqual(userSelf, { currency: '', total: '8.50' })
  const userSelfQuota = parseGenericRelayBalance('user-self', { data: { quota: 1500000 } })
  assert.deepEqual(userSelfQuota, { currency: '', total: '3.00' })
  const credits = parseGenericRelayBalance('credits', { data: { total_credits: 10, total_usage: 2.5 } })
  assert.deepEqual(credits, { currency: '', total: '7.50' })
  assert.equal(parseGenericRelayBalance('usage', {}), null)
  assert.equal(parseGenericRelayBalance('credits', { data: null }), null)
})

check('parseGenericRelayBalance：usage 支持 data 包裹与 billing.unit 币种', () => {
  assert.deepEqual(
    parseGenericRelayBalance('usage', { data: { balance: 5 } }),
    { currency: '', total: '5.00' },
  )
  assert.deepEqual(
    parseGenericRelayBalance('usage', { data: { billing: { balance: 6.5, unit: 'USD' } } }),
    { currency: 'USD', total: '6.50' },
  )
})

check('parseGenericRelayBalance：user-self quota 负数为不限量、按 500000 换算', () => {
  assert.equal(parseGenericRelayBalance('user-self', { data: { quota: -1 } }), null)
  assert.deepEqual(
    parseGenericRelayBalance('user-self', { data: { quota: 500000 } }),
    { currency: '', total: '1.00' },
  )
  /* 阈值 100000 / 100001 都按同一个 500000 口径换算，不能出现 0.00 / 0.21 */
  assert.deepEqual(
    parseGenericRelayBalance('user-self', { data: { quota: 100000 } }),
    { currency: '', total: '0.20' },
  )
  assert.deepEqual(
    parseGenericRelayBalance('user-self', { data: { quota: 100001 } }),
    { currency: '', total: '0.20' },
  )
})

check('parseGenericRelayBalance：user-self balance 优先于 quota', () => {
  assert.deepEqual(
    parseGenericRelayBalance('user-self', { data: { balance: 5, quota: 500000 } }),
    { currency: '', total: '5.00' },
  )
})

check('parseGenericRelayBalance：没有 unit/currency 时币种为空串（不猜 CNY/USD）', () => {
  const usage = parseGenericRelayBalance('usage', { balance: 12.5 })
  assert.equal(usage.currency, '')
  assert.equal(usage.total, '12.50')
  const userSelf = parseGenericRelayBalance('user-self', { data: { balance: 5 } })
  assert.equal(userSelf.currency, '')
  assert.equal(userSelf.total, '5.00')
})

/* queryGenericRelayBalance 用本地 mock fetch：验证 baseURL 末尾 /v1 不重复、端点回退与全失败返回 null。 */
let genericUsage = null
{
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return reply({ balance: 5, unit: 'USD' })
  }
  try {
    genericUsage = await queryGenericRelayBalance({}, 123, 'selen', {
      baseURL: 'https://relay.example/v1/',
      key: 'test-key',
    })
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(urls[0], 'https://relay.example/v1/usage')
}
check('queryGenericRelayBalance：mock fetch 命中 /v1/usage，返回统一余额对象', () => {
  assert.equal(genericUsage.ok, true)
  assert.equal(genericUsage.at, 123)
  assert.equal(genericUsage.provider, 'selen')
  assert.equal(genericUsage.currency, 'USD')
  assert.equal(genericUsage.total, '5.00')
  assert.deepEqual(genericUsage.parts, [])
})

let genericFallback = null
let genericFailure = null
{
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/v1/usage')) return reply({ error: 'not found' }, 404)
    if (text.endsWith('/v1/user/self')) return reply({ data: { quota: 250000 } })
    return reply({}, 404)
  }
  try {
    genericFallback = await queryGenericRelayBalance({}, 1, 'foo', { baseURL: 'https://relay.example/v1', key: 'k' })
  } finally {
    globalThis.fetch = originalFetch
  }
  const originalFetchAgain = globalThis.fetch
  globalThis.fetch = async () => reply({}, 500)
  try {
    genericFailure = await queryGenericRelayBalance({}, 1, 'foo', { baseURL: 'https://relay.example/v1', key: 'k' })
  } finally {
    globalThis.fetch = originalFetchAgain
  }
}
check('queryGenericRelayBalance：usage 404 后回退 user/self，且全失败返回 null', () => {
  assert.equal(genericFallback.ok, true)
  assert.equal(genericFallback.currency, '')
  assert.equal(genericFallback.total, '0.50')
  assert.equal(genericFailure, null)
})

let genericDashboard = null
let genericCredits = null
{
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/v1/dashboard/billing/credit_grants')) return reply({ total_available: 6.25 })
    if (text.endsWith('/v1/dashboard/billing/subscription')) return reply({ hard_limit_usd: 20 })
    return reply({}, 404)
  }
  try {
    genericDashboard = await queryGenericRelayBalance({}, 2, 'foo', { baseURL: 'https://relay.example', key: 'k' })
  } finally {
    globalThis.fetch = originalFetch
  }
  const originalFetchAgain = globalThis.fetch
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.endsWith('/v1/credits')) return reply({ data: { total_credits: 9, total_usage: 4 } })
    return reply({}, 404)
  }
  try {
    genericCredits = await queryGenericRelayBalance({}, 3, 'foo', { baseURL: 'https://relay.example', key: 'k' })
  } finally {
    globalThis.fetch = originalFetchAgain
  }
}
check('queryGenericRelayBalance：dashboard 与 /v1/credits 两条兜底端点', () => {
  assert.equal(genericDashboard.ok, true)
  assert.equal(genericDashboard.currency, '')
  assert.equal(genericDashboard.total, '6.25')
  assert.equal(genericCredits.ok, true)
  assert.equal(genericCredits.total, '5.00')
})

check('parseGenericRelayBalanceAny：{balance,unit} 无路径也能通用解析', () => {
  const parsed = parseGenericRelayBalanceAny({ balance: 34.5, unit: 'USD' })
  assert.equal(parsed.currency, 'USD')
  assert.equal(parsed.total, '34.50')
  assert.equal(parseGenericRelayBalanceAny({ nope: true }), null)
})

/* 配置了 endpoint、但 balancePath 解析不出来（默认 data.quota）→ 按同一响应通用回退为 34.50。
   走 queryBalanceForTest，用一个临时 relay-balance.json 平台档案 + credentials。 */
let relayFallback = null
{
  const relayFile = join(TEMP_HOME, 'dsh-status-bar', 'relay-balance.json')
  const previous = readFileSync(relayFile, 'utf8')
  writeFileSync(relayFile, JSON.stringify({
    version: 2,
    channels: [{
      channelKey: 'compat-relay',
      endpoint: 'https://compat.example/v1/balance',
      tokenHeader: 'authorization', userIdHeader: 'x-user-id', tokenPrefix: 'Bearer ',
      balancePath: 'data.quota', currency: 'CNY', feeMultiplier: 1, balanceDivisor: 1, headerNames: [],
    }],
  }), 'utf8')
  const creds = { resolve: async () => ({ value: JSON.stringify({ token: 'tk', userId: 'u', headers: {} }), source: 'test' }), set: async () => {}, unset: async () => {} }
  const relayCtx = { logger: { info: () => {} }, credentials: creds, get: (n) => (n === 'credentials' ? creds : null) }
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.indexOf('compat.example') >= 0) {
      /* queryRelayBalance 走 readLimitedRelayJson：需要 headers.get(content-length) 与 reader.releaseLock。 */
      const buf = Buffer.from(JSON.stringify({ balance: 34.5, unit: 'USD' }), 'utf8')
      return {
        ok: true, status: 200,
        headers: { get: (name) => (String(name).toLowerCase() === 'content-length' ? String(buf.byteLength) : null) },
        body: {
          getReader() {
            let done = false
            return {
              async read() { if (done) return { done: true }; done = true; return { done: false, value: new Uint8Array(buf) } },
              async cancel() {},
              releaseLock() {},
            }
          },
        },
      }
    }
    throw new Error('unexpected url ' + text)
  }
  try {
    relayFallback = await queryBalanceForTest(relayCtx, false, 'compat-relay', 'm', 'compat-relay', '')
  } finally {
    globalThis.fetch = originalFetch
    writeFileSync(relayFile, previous, 'utf8')
  }
}
check('queryRelayBalance：balancePath=data.quota 解析失败 → 通用形状回退为 34.50', () => {
  assert.equal(relayFallback.ok, true)
  assert.equal(relayFallback.source, 'relay')
  assert.equal(relayFallback.total, '34.50')
  assert.equal(relayFallback.currency, 'USD')
})

/* queryBalance 接线：没有专用适配器的 provider 先走 settings + credentials + 通用探测，命中即返回。 */
let genericWired = null
{
  const settingsService = {
    describe: () => [{
      ns: 'include:llm-pi-ai',
      value: { providers: { foo: { baseURL: 'https://foo.example/v1', apiKeyEnv: 'FOO_API_KEY' } } },
    }],
  }
  const credentialsService = {
    resolve: async (ref) => (ref === 'FOO_API_KEY' ? { value: 'test-key', source: 'test' } : undefined),
  }
  const genericCtx = {
    logger: { info: () => {} },
    credentials: credentialsService,
    get: (name) => {
      if (name === 'settings') return settingsService
      if (name === 'credentials') return credentialsService
      return null
    },
  }
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    return reply({ balance: 7, unit: 'USD' })
  }
  try {
    genericWired = await queryBalanceForTest(genericCtx, false, 'foo', 'm', null, '')
  } finally {
    globalThis.fetch = originalFetch
  }
  assert.equal(urls[0], 'https://foo.example/v1/usage')
}
check('queryBalance：通用中转站命中时直接返回（不依赖 Magpie）', () => {
  assert.equal(genericWired.ok, true)
  assert.equal(genericWired.source, 'generic-relay')
  assert.equal(genericWired.provider, 'foo')
  assert.equal(genericWired.total, '7.00')
})

/* provider 配置缺失（settings 里没有该 provider）时，用 cordis.patch.yml 的 baseURL + 引用名 key 兜底探测。
   patch 文件在 DSH_HOME/dsh-status-bar/... 由 providerBaseUrls() 读取；这里写一份临时 patch 验证取到 baseURL。 */
let genericPatchFallback = null
{
  /* providerBaseUrls() 只在存在当前 profile 目录时读它的 cordis.patch.yml：
     用 DSH_PROFILE 指定一个临时 profile，把 patch 写进 <DSH_HOME>/profiles/<name>/。 */
  const profileName = 'testprofile'
  const patchDir = join(TEMP_HOME, 'profiles', profileName)
  mkdirSync(patchDir, { recursive: true })
  process.env.DSH_PROFILE = profileName
  writeFileSync(join(patchDir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      patchrelay:',
    '        baseURL: https://patchrelay.example/v1',
    '',
  ].join('\n'), 'utf8')
  const creds = {
    resolve: async (ref) => (ref === 'PATCHRELAY_API_KEY' ? { value: 'pk', source: 'test' } : undefined),
    set: async () => {}, unset: async () => {},
  }
  const patchCtx = { logger: { info: () => {} }, credentials: creds, get: (n) => (n === 'credentials' ? creds : null) }
  const originalFetch = globalThis.fetch
  const urls = []
  globalThis.fetch = async (url) => {
    urls.push(String(url))
    if (String(url).indexOf('patchrelay.example') >= 0) return reply({ balance: 12, unit: 'USD' })
    throw new Error('unexpected url ' + String(url))
  }
  try {
    genericPatchFallback = await queryBalanceForTest(patchCtx, false, 'patchrelay', 'm', null, '')
  } finally {
    globalThis.fetch = originalFetch
    delete process.env.DSH_PROFILE
  }
  assert.equal(urls[0], 'https://patchrelay.example/v1/usage', '走 patch baseURL 的通用探测')
}
check('queryBalance：provider 配置缺失时用 baseURL/key 兜底（不回归）', () => {
  assert.equal(genericPatchFallback.ok, true)
  assert.equal(genericPatchFallback.source, 'generic-relay')
  assert.equal(genericPatchFallback.total, '12.00')
})

/* Magpie 透传：直连失败、但 quotas 有该 provider（按 providerHint 命中），返回 magpie-quotas 余额。 */
let relayPassthrough = null
let relayNoMagpie = null
{
  const relayFile = join(TEMP_HOME, 'dsh-status-bar', 'relay-balance.json')
  const previous = readFileSync(relayFile, 'utf8')
  writeFileSync(relayFile, JSON.stringify({
    version: 2,
    channels: [{
      channelKey: 'relay-up', endpoint: 'https://rm.example/v1/balance',
      tokenHeader: 'authorization', userIdHeader: 'x-user-id', tokenPrefix: 'Bearer ',
      balancePath: 'data.quota', currency: 'CNY', feeMultiplier: 1, balanceDivisor: 1, headerNames: [],
    }],
  }), 'utf8')
  const creds = { resolve: async () => ({ value: JSON.stringify({ token: 'tk', userId: 'u', headers: {} }), source: 'test' }), set: async () => {}, unset: async () => {} }
  const rctx = { logger: { info: () => {} }, credentials: creds, get: (n) => (n === 'credentials' ? creds : null) }
  const QUOTA_PCT = { data: [{ provider: 'relay-up', kind: 'subscription', user: 'u', windows: [{ name: '5 hours', used: 30, remaining: 70 }, { name: '7 days', used: 60, remaining: 40 }] }] }
  const directFail = (url) => {
    const text = String(url)
    if (text.indexOf('rm.example') >= 0) return { ok: true, status: 200, headers: { get: () => null }, body: { getReader() { let d = false; const buf = Buffer.from(JSON.stringify({ nope: 1 })); return { async read() { if (d) return { done: true }; d = true; return { done: false, value: new Uint8Array(buf) } }, async cancel() {}, releaseLock() {} } } } }
    return null
  }
  const originalFetch = globalThis.fetch
  /* 1) 直连失败 + Magpie 有该 provider（providerHint=relay-magpie 命中 quotas） */
  globalThis.fetch = async (url) => {
    const text = String(url)
    if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(QUOTA_PCT)
    if (text.indexOf('/v1/magpie/accounts') >= 0) {
      return reply({ data: [{ on: true, provider: 'relay-up', label: 'u' }] })
    }
    if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
    if (text.indexOf('/v1/models') >= 0) return reply({ data: [] })
    if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
    return directFail(url)
  }
  try {
    relayPassthrough = await queryBalanceForTest(rctx, false, 'relay-up', 'm', 'relay-up', '')
  } finally {
    /* 2) 直连失败 + Magpie 没有该 provider → 原 relay 失败 */
    globalThis.fetch = async (url) => {
      const text = String(url)
      if (text.indexOf('/v1/magpie/quotas') >= 0) return reply({ data: [] })
      if (text.indexOf('/v1/magpie/accounts') >= 0) return reply({ data: [] })
      if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
      if (text.indexOf('/v1/models') >= 0) return reply({ data: [] })
      if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
      return directFail(url)
    }
    try {
      relayNoMagpie = await queryBalanceForTest(rctx, false, 'relay-up', 'm', 'relay-up', '')
    } finally {
      globalThis.fetch = originalFetch
      writeFileSync(relayFile, previous, 'utf8')
    }
  }
}
check('queryBalance：直连失败但 Magpie 有余额 → 透传 magpie-quotas（viaMagpie）', () => {
  assert.equal(relayPassthrough.ok, true)
  assert.equal(relayPassthrough.source, 'magpie-quotas')
  assert.equal(relayPassthrough.upstream, 'relay-up')
  assert.equal(relayPassthrough.isPercent, true)
  assert.equal(relayPassthrough.viaMagpie, true, '透传结果打 viaMagpie:true（source 仍 magpie-quotas）')
})
check('queryBalance：直连失败且 Magpie 无该 provider → 原 relay 失败（不伪造）', () => {
  assert.equal(relayNoMagpie.ok, false)
})

/* --------------------------------------- ② queryMagpieBalance 编排（替换 fetch） */

/* 只测编排：把 globalThis.fetch 临时换掉，按 URL 返回，跑完恢复原 fetch。 */
const ctx = { logger: { info: () => {} } }

function reply(body, status) {
  const code = status === undefined ? 200 : status
  return { ok: code >= 200 && code < 300, status: code, async json() { return body } }
}

async function callBalance(model, handler) {
  return await callBalanceAs('magpie', model, handler)
}

async function callBalanceAs(provider, model, handler) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = handler
  try {
    return await queryBalanceForTest(ctx, false, provider, model, null, '')
  } finally {
    globalThis.fetch = originalFetch
  }
}

async function callBalanceSession(provider, model, session, handler) {
  const originalFetch = globalThis.fetch
  globalThis.fetch = handler
  try {
    return await queryBalanceForTest(ctx, false, provider, model, null, session)
  } finally {
    globalThis.fetch = originalFetch
  }
}

const GOOD_QUOTAS = {
  data: [{
    provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'A',
    windows: [{ name: 'Total credits', used: 40, remaining: 60, amount: 40, limit: 100, unit: 'credits' }],
  }],
}

/* a. 正常：各端点按 URL 返回（quotas + models + accounts），模型归属 workbuddy，剩余 = limit - amount = 60。 */
const okValue = await callBalance('group/x', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(GOOD_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) {
    return reply({ data: [{ on: true, provider: 'workbuddy', label: 'A' }] })
  }
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/x', owned_by: 'workbuddy' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance 正常：ok / isCredits / upstream workbuddy / total 60', () => {
  assert.equal(okValue.ok, true)
  assert.equal(okValue.isCredits, true)
  assert.equal(okValue.upstream, 'workbuddy')
  assert.equal(okValue.total, '60')
})

/* d. providerHint 别名：DSH 侧 provider 叫 orbi，Magpie quotas 里实际叫 orbis。 */
const orbiValue = await callBalanceAs('orbi', 'orbi/unknown-model', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) {
    return reply({ data: [{ provider: 'orbis', name: 'orbis', kind: 'balance', windows: [], balance: '$1.97', user: 'orbis-user' }] })
  }
  if (text.indexOf('/v1/magpie/accounts') >= 0) {
    return reply({ data: [{ on: true, provider: 'orbis', label: 'orbis-user' }] })
  }
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
check('queryBalance：provider=orbi 经 providerHint 命中 quotas 里的 orbis', () => {
  assert.equal(orbiValue.ok, true)
  assert.equal(orbiValue.upstream, 'orbis')
  assert.equal(orbiValue.currency, 'USD')
  assert.equal(orbiValue.total, '1.97')
})

/* b. quotas 请求抛错 → magpie-unreachable。 */
const downValue = await callBalance('group/x', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) throw new Error('boom')
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply({ data: [] })
  return reply({ data: [] })
})
check('queryMagpieBalance quotas 抛错：magpie-unreachable', () => {
  assert.equal(downValue.ok, false)
  assert.equal(downValue.reason, 'magpie-unreachable')
})

/* c. models 返回 500（route/quotas 正常、quotas 里没有 group）→ 模型 'foo' 无斜杠 → magpie-unknown-model。 */
const unknownValue = await callBalance('foo', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(GOOD_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) {
    return reply({ data: [{ on: true, provider: 'workbuddy', label: 'A' }] })
  }
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ error: 'boom' }, 500)
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance models 500 + 模型无前缀：magpie-unknown-model', () => {
  assert.equal(unknownValue.ok, false)
  assert.equal(unknownValue.reason, 'magpie-unknown-model')
})

/* e. 停用账号过滤：quotas 含启用与停用多账号，accounts 返回 on 状态，total/rewards 只含启用账号。 */
const ACTIVE_QUOTAS = {
  data: [
    {
      provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'X.Y.z', pin: 'p-on',
      windows: [{ name: 'Total credits', used: 40, remaining: 60, amount: 1917.56999833, limit: 4775, unit: 'credits' }],
    },
    {
      provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'Ash.', pin: 'p-off',
      windows: [{ name: 'Total credits', used: 33, remaining: 67, amount: 1326.04999773, limit: 4000, unit: 'credits' }],
    },
  ],
}
const ACTIVE_ACCOUNTS = {
  data: [
    { pin: 'p-on', on: true, provider: 'workbuddy', label: 'X.Y.z' },
    { pin: 'p-off', on: false, provider: 'workbuddy', label: 'Ash.' },
  ],
}
const filteredUrls = []
const filteredValue = await callBalance('group/x', async (url) => {
  const text = String(url)
  filteredUrls.push(text)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(ACTIVE_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply(ACTIVE_ACCOUNTS)
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/x', owned_by: 'workbuddy' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance 停用账号过滤：请求 accounts，total/rewards 只含启用账号', () => {
  assert.ok(filteredUrls.some((one) => one.indexOf('/v1/magpie/accounts') >= 0), '应并发请求 /v1/magpie/accounts')
  assert.equal(filteredValue.ok, true)
  assert.equal(filteredValue.total, '2,857.43')
  assert.equal(filteredValue.rewards.length, 1)
  assert.ok(filteredValue.rewards[0].name.indexOf('X.Y.z') === 0)
  assert.equal(JSON.stringify(filteredValue).indexOf('Ash.'), -1, '停用账号不进入 rewards/合计')
})

/* f. accounts 404 / 抛错 / 形状无效：回退旧行为（不按启用状态过滤，含停用账号合计 5,531.38）。 */
for (const [name, accountsReply] of [
  ['404', async () => reply({}, 404)],
  ['抛错', async () => { throw new Error('accounts down') }],
  ['形状无效', async () => reply({ data: { broken: true } })],
]) {
  const fallbackValue = await callBalance('group/x', async (url) => {
    const text = String(url)
    if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(ACTIVE_QUOTAS)
    if (text.indexOf('/v1/magpie/accounts') >= 0) return await accountsReply()
    if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
    if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/x', owned_by: 'workbuddy' }] })
    if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
    throw new Error('unexpected url ' + text)
  })
  check('queryMagpieBalance accounts ' + name + '：旧行为回退（含停用账号合计）', () => {
    assert.equal(fallbackValue.ok, true)
    assert.equal(fallbackValue.total, '5,531.38')
    assert.equal(fallbackValue.rewards.length, 2)
  })
}

/* g. 全部账号停用：provider 识别仍用完整 quotas（不能因过滤后为空就误判 unknown-model），
      返回 magpie-no-active-accounts 而不是退回未过滤列表。 */
const DISABLED_QUOTAS = {
  data: [{
    provider: 'zcode', name: 'ZCode', kind: 'subscription', user: 'only', pin: 'p-off',
    windows: [{ name: '5 hours', used: 10, remaining: 90 }],
  }],
}
const disabledValue = await callBalance('zcode/glm', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(DISABLED_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) {
    return reply({ data: [{ pin: 'p-off', on: false, provider: 'zcode', label: 'only' }] })
  }
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'zcode/glm', owned_by: 'zcode' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance 全部停用：仍按完整 quotas 识别 provider，返回 magpie-no-active-accounts', () => {
  assert.equal(disabledValue.ok, false)
  assert.equal(disabledValue.reason, 'magpie-no-active-accounts')
  assert.equal(disabledValue.upstream, 'zcode', 'provider 由完整 quotas 识别（不是 magpie-unknown-model）')
  assert.equal(disabledValue.isCredits, true, '订阅型保持积分口径')
})

/* h. 混合 provider：orbis 无标识 provider 级条目 + 启用/停用账号、accounts 未列出的 work/codex 原样保留。 */
const MIXED_QUOTAS = {
  data: [
    { provider: 'orbis', name: 'orbis', kind: 'balance', windows: [], balance: '¥0.03' },
    {
      provider: 'work/codex', name: 'Codex', kind: 'subscription', user: 'team', pin: 'cx-1',
      windows: [{ name: '5 hours', used: 20, remaining: 80 }],
    },
    ...ACTIVE_QUOTAS.data,
  ],
}
const MIXED_ACCOUNTS = {
  data: [
    ...ACTIVE_ACCOUNTS.data,
    { provider: 'orbis', on: true, label: 'orbis-main' },
    { provider: 'orbis', on: false, label: 'orbis-old' },
  ],
}
const mixedCall = (model, ownedBy) => callBalance(model, async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(MIXED_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply(MIXED_ACCOUNTS)
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: model, owned_by: ownedBy }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
const mixedOrbis = await mixedCall('orbi/x', 'orbis')
const mixedCodex = await mixedCall('work/codex/gpt-6', 'work/codex')
const mixedWorkbuddy = await mixedCall('group/x', 'workbuddy')
check('queryMagpieBalance 混合账号：orbis provider 级条目保留、未列 provider 原样、停用账号仍剔除', () => {
  assert.equal(mixedOrbis.ok, true, 'orbis 有启用账号 + 无标识 provider 级条目 ⇒ 保留')
  assert.equal(mixedOrbis.upstream, 'orbis')
  assert.equal(mixedOrbis.total, '0.03')
  assert.equal(mixedOrbis.currency, 'CNY')
  assert.equal(mixedCodex.ok, true, 'work/codex 不在 accounts 中 ⇒ 原样保留')
  assert.equal(mixedCodex.upstream, 'work/codex')
  assert.equal(mixedCodex.total, '20.00%')
  assert.equal(mixedWorkbuddy.ok, true)
  assert.equal(mixedWorkbuddy.total, '2,857.43')
  assert.equal(mixedWorkbuddy.rewards.length, 1)
  assert.equal(JSON.stringify(mixedWorkbuddy).indexOf('Ash.'), -1)
})

/* i. provider 级条目（无 pin/user）遇到该 provider 全部账号停用：仍返回 magpie-no-active-accounts。 */
const orbisOffValue = await callBalance('orbis/x', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) {
    return reply({ data: [{ provider: 'orbis', name: 'orbis', kind: 'balance', windows: [], balance: '¥0.03' }] })
  }
  if (text.indexOf('/v1/magpie/accounts') >= 0) {
    return reply({ data: [{ provider: 'orbis', on: false, label: 'orbis-old' }] })
  }
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'orbis/x', owned_by: 'orbis' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({ rows: [] })
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance provider 级条目全停用：不误保留，返回 magpie-no-active-accounts', () => {
  assert.equal(orbisOffValue.ok, false)
  assert.equal(orbisOffValue.reason, 'magpie-no-active-accounts')
  assert.equal(orbisOffValue.upstream, 'orbis')
})

/* j. 最近成功请求的 provider 动态跟随：owned_by=workbuddy-ai 但最近成功行说 provider=workbuddy → 覆盖为 workbuddy。 */
const RECENT_QUOTAS = {
  data: [
    {
      provider: 'workbuddy-ai', name: 'WorkBuddy AI', kind: 'subscription', user: 'AI-1',
      windows: [{ name: 'Total credits', used: 90, remaining: 10, amount: 90, limit: 100, unit: 'credits' }],
    },
    {
      provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'B1',
      windows: [{ name: 'Total credits', used: 20, remaining: 80, amount: 20, limit: 100, unit: 'credits' }],
    },
  ],
}
const RECENT_ACCOUNTS = { data: [
  { on: true, provider: 'workbuddy-ai', label: 'AI-1' },
  { on: true, provider: 'workbuddy', label: 'B1' },
] }
const recentCall = (usage) => callBalance('group/deepseek-flash', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(RECENT_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply(RECENT_ACCOUNTS)
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/deepseek-flash', owned_by: 'workbuddy-ai' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply(usage)
  throw new Error('unexpected url ' + text)
})
const recentValue = await recentCall({ rows: [
  { req: 'group/deepseek-flash', provider: 'stale-fail', status: 500 },
  { req: 'GROUP/DEEPSEEK-FLASH', provider: 'workbuddy', status: 200 },
  { req: 'group/deepseek-flash', provider: 'workbuddy-ai', status: 200 },
] })
check('queryMagpieBalance 最近成功请求 provider=workbuddy 覆盖 owned_by=workbuddy-ai：upstream/rewards 只 workbuddy', () => {
  assert.equal(recentValue.ok, true)
  assert.equal(recentValue.upstream, 'workbuddy')
  assert.equal(recentValue.total, '80')
  assert.equal(recentValue.rewards.length, 1)
  assert.ok(recentValue.rewards[0].name.indexOf('B1') === 0)
  assert.ok(recentValue.rewards[0].name.indexOf('workbuddy') !== -1)
})

const recentDownValue = await callBalance('group/deepseek-flash', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(RECENT_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply(RECENT_ACCOUNTS)
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/deepseek-flash', owned_by: 'workbuddy-ai' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply({}, 500)
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance usage 请求失败 → 回退 owned_by workbuddy-ai', () => {
  assert.equal(recentDownValue.ok, true)
  assert.equal(recentDownValue.upstream, 'workbuddy-ai')
  assert.equal(recentDownValue.total, '10')
})

const recentNoMatchValue = await recentCall({ rows: [{ req: 'other', provider: 'workbuddy', status: 200 }] })
check('queryMagpieBalance recent 无匹配 → 回退 owned_by workbuddy-ai', () => {
  assert.equal(recentNoMatchValue.ok, true)
  assert.equal(recentNoMatchValue.upstream, 'workbuddy-ai')
  assert.equal(recentNoMatchValue.total, '10')
})

const recentGhostValue = await recentCall({ rows: [{ req: 'group/deepseek-flash', provider: 'ghost', status: 200 }] })
check('queryMagpieBalance recent provider 不在 quotas → 不覆盖 owned_by', () => {
  assert.equal(recentGhostValue.ok, true)
  assert.equal(recentGhostValue.upstream, 'workbuddy-ai')
})

/* j2. recent provider 的条目全是停用账号 → 回退原 provider（owned_by），不能变成 no-active-accounts */
const RECENT_OFF_QUOTAS = { data: [
  { provider: 'workbuddy-ai', name: 'WorkBuddy AI', kind: 'subscription', user: 'AI-2',
    windows: [{ name: 'Total credits', used: 30, remaining: 70, amount: 30, limit: 100, unit: 'credits' }] },
  { provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'B-off',
    windows: [{ name: 'Total credits', used: 90, remaining: 10, amount: 90, limit: 100, unit: 'credits' }] },
] }
const RECENT_OFF_ACCOUNTS = { data: [
  { on: true, provider: 'workbuddy-ai', label: 'AI-2' },
  { on: false, provider: 'workbuddy', label: 'B-off' },
] }
const recentAllOffCall = (usage) => callBalance('group/deepseek-flash', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(RECENT_OFF_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply(RECENT_OFF_ACCOUNTS)
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: null })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/deepseek-flash', owned_by: 'workbuddy-ai' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) return reply(usage)
  throw new Error('unexpected url ' + text)
})
const recentAllOff = await recentAllOffCall({ rows: [
  { req: 'group/deepseek-flash', provider: 'workbuddy', status: 200 },
  { req: 'group/deepseek-flash', provider: 'workbuddy-ai', status: 200 },
] })
check('queryMagpieBalance recent provider 经停用账号过滤后 0 条 → 回退原 provider，不变失败', () => {
  assert.equal(recentAllOff.ok, true, '不应变成 magpie-no-active-accounts')
  assert.equal(recentAllOff.upstream, 'workbuddy-ai', '保留原 owned_by 推导')
  assert.equal(recentAllOff.total, '70', '用启用账号的 workbuddy-ai 余额')
})
const recentMissingStatus = await recentAllOffCall({ rows: [
  { req: 'group/deepseek-flash', provider: 'workbuddy' },
  { req: 'group/deepseek-flash', provider: 'workbuddy-ai', status: 200 },
] })
check('queryMagpieBalance recent 行缺 status → 继续找下一条成功行（不把缺 status 当成功）', () => {
  assert.equal(recentMissingStatus.ok, true)
  assert.equal(recentMissingStatus.upstream, 'workbuddy-ai')
})

const RECENT_ACCOUNT_QUOTAS = { data: [
  { provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'B1',
    windows: [{ name: 'Total credits', used: 10, remaining: 90, amount: 10, limit: 100, unit: 'credits' }] },
  { provider: 'workbuddy', name: 'WorkBuddy', kind: 'subscription', user: 'B2',
    windows: [{ name: 'Total credits', used: 30, remaining: 70, amount: 30, limit: 100, unit: 'credits' }] },
] }
const recentAccountValue = await callBalanceSession('magpie', 'group/deepseek-flash', 'sess-recent-account', async (url) => {
  const text = String(url)
  if (text.indexOf('/v1/magpie/quotas') >= 0) return reply(RECENT_ACCOUNT_QUOTAS)
  if (text.indexOf('/v1/magpie/accounts') >= 0) return reply({ data: [] })
  if (text.indexOf('/v1/magpie/route') >= 0) return reply({ route: { providerAccount: 'B2' } })
  if (text.indexOf('/v1/models') >= 0) return reply({ data: [{ id: 'group/deepseek-flash', owned_by: 'workbuddy' }] })
  if (text.indexOf('/v1/magpie/usage/requests') >= 0) {
    return reply({ rows: [{ req: 'group/deepseek-flash', provider: 'workbuddy', status: 200, providerAccount: 'B1' }] })
  }
  throw new Error('unexpected url ' + text)
})
check('queryMagpieBalance 不由最近行 providerAccount 绑账号：账号仍取会话 route B2', () => {
  assert.equal(recentAccountValue.ok, true)
  assert.equal(recentAccountValue.account, 'B2')
  assert.equal(recentAccountValue.total, '70')
})

/* ---------------------------------------------------------------- ③ 静态接线 */

const clientText = readFileSync(join(HERE, '..', 'lib', 'client.js'), 'utf8')
const indexText = readFileSync(join(HERE, '..', 'lib', 'index.js'), 'utf8')

check('client 不再把 magpie 强制成横杠', () => {
  assert.equal(clientText.includes('balanceProvider.indexOf("magpie")'), false)
})

check('client 余额请求带 session 参数', () => {
  assert.ok(clientText.includes('&session='))
})

check('index 存在 magpie 专用分支并读取 quotas', () => {
  assert.ok(indexText.includes('queryMagpieBalance'))
  assert.ok(indexText.includes('/v1/magpie/quotas'))
  assert.ok(indexText.includes('/v1/magpie/accounts'), '余额查询要同时读取 accounts 以过滤停用账号')
  assert.ok(indexText.includes('/v1/magpie/usage/requests'), '余额查询要同时读取 usage/requests 找最近成功 provider')
  assert.ok(indexText.includes('magpieRecentProvider'))
  assert.ok(indexText.includes("source: 'magpie-quotas'"))
})

/* ---------------------------------------------------------------- ④ 实时联调（默认离线，需显式开启） */

const LIVE = process.env.MAGPIE_LIVE === '1'
const BASE = (process.env.MAGPIE_URL || process.env.MAGPIE_BASE_URL || 'http://127.0.0.1:3425').replace(/\/+$/, '')
async function live() {
  let quotas, models
  try {
    const get = async (path) => {
      const res = await fetch(BASE + path, { signal: AbortSignal.timeout(5000) })
      if (!res.ok) throw new Error('http-' + res.status)
      return await res.json()
    }
    quotas = await get('/v1/magpie/quotas')
    models = await get('/v1/models')
  } catch (error) {
    console.log('  - 跳过实时联调：Magpie 网关不可达（' + BASE + '）')
    return
  }
  const model = 'group/deepseek-flash'
  const provider = magpieModelProvider(models, model) || magpieModelPrefix(model)
  /* 无会话 route 时多账号按池合计（稳定、不跳动）；气泡里再逐账号列出。 */
  const value = magpieBalanceOf(quotas, { provider: provider })
  assert.equal(provider, 'workbuddy')
  assert.equal(value.ok, true)
  assert.equal(value.isCredits, true)
  assert.equal(value.account, null)
  assert.ok(Array.isArray(value.rewards) && value.rewards.length >= 1, 'rewards 应逐账号列出')
  /* 绝不能还是 DEEPSEEK_API_KEY 的那个 ¥75.87 金额口径；且合计要等于各账号剩余之和 */
  assert.equal(typeof value.total, 'string')
  assert.ok(value.total.indexOf('75.87') < 0)
  const entries = (quotas.data || []).filter((one) => one.provider === provider)
  let expected = 0
  for (const entry of entries) {
    /* 与 lib/balance-api.js 的 magpiePrimaryCreditsWindow 同规则：
       credits 窗口（unit==='credits'）优先 Total credits → Credits → 第一个 */
    const creditWindows = (entry.windows || []).filter((w) => w !== null && w !== undefined && w.unit === 'credits')
    const win = creditWindows.filter((w) => w.name === 'Total credits')[0]
      || creditWindows.filter((w) => w.name === 'Credits')[0]
      || creditWindows[0]
    if (win === undefined) continue
    const limit = Number(win.limit)
    const amount = Number(win.amount)
    if (Number.isFinite(limit) && Number.isFinite(amount)) { expected += Math.max(0, limit - amount); continue }
    const remainPct = Number(win.remaining)
    if (Number.isFinite(limit) && Number.isFinite(remainPct)) expected += Math.max(0, (limit * remainPct) / 100)
  }
  const actual = Number(String(value.total).replace(/,/g, ''))
  assert.ok(Math.abs(actual - expected) < 0.05, '池合计应等于各账号剩余之和：' + actual + ' vs ' + expected)
  console.log('  ✓ 实时：' + model + ' → ' + provider + ' 池合计 = ' + value.total + ' credits（' + value.rewards.length + ' 个账号）')
  passed += 1
}

if (LIVE) await live()
else console.log('  - 跳过实时联调：默认离线（需要时设 MAGPIE_LIVE=1 显式开启真实网关联调）')
console.log('\nverify-magpie-quota: ' + passed + ' 项通过')
