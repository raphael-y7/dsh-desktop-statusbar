/**
 * dsh-desktop-statusbar — host 侧。
 *
 * 提供客户端拿不到的东西：
 *   1. `sessionModel` 投影 — 最近一条 assistant 消息实际使用的 provider/model。
 *   2. `sessionUsage` 投影 — 按模型聚合的 token 用量（总费用），外加 `last`
 *      （最近一条 assistant 消息的模型与用量，"本次费用"段用）。
 *   3. `sessionTimeRange` 投影 — 活跃时长：累加每个 step 的墙钟区间。
 *      （sessionStats 的 llmMs/toolMs 是各次调用耗时之和，同一 step 内并行调用会
 *      重复计入，因此可能大于墙钟时间；两者口径不同，不该相互比较。）
 *   4. `sessionTiming` 投影 — 逐次模型调用的首字延迟与输出速度极值（最快/最慢）。
 *      官方 sessionStats 只有累计值（ttftMs/ttftSteps、decodeMs/decodeTokens），
 *      单次极值推不出来，所以这里按同一套事件口径自己折一份。
 *   5. `/dsh-desktop-statusbar/api/balance` — 当前会话实际计费通道的账户余额。
 *      DeepSeek 有两条通道：`deepseek-account`（登录账号额度）与 `deepseek-official`
 *      （模型页那把 API key 的账户），按会话实际用的 provider 选，互不顶替；
 *      其它平台（GLM、Kimi、OpenRouter 等）按其适配器的端点与字段查。
 *   6. `/dsh-desktop-statusbar/api/daily-usage` — 本周（周一 00:00 起）每天的 token 用量。
 *      来源是一份本地台账（`<DSH_HOME>/dsh-status-bar/usage-ledger.json`）：启动时把会话日志里
 *      新产生的用量并进去，以后只在打开活跃总览面板时（带 force=1）现扫一次，30 秒内复用缓存。
 *      台账只增不减：删掉会话或整个工作区，已记下的数字都不缩水；当时没有单价的用量记成
 *      "欠账"，补上单价后只结算欠账，不重算已经算好的费用。只取 token 数字，不读正文。
 *   7. `/dsh-desktop-statusbar/api/holidays` — 抓国务院的放假通知，解析出放假日。
 *      （客户端跨域抓不到 gov.cn，只能由 host 代抓；正文解析在 lib/holiday.js。）
 *   8. `/dsh-desktop-statusbar/api/subagent-usage` — 按 `parentSession` 聚合子智能体
 *      （Agent Teams 的队友）的用量。子智能体是**独立会话**，它的消耗不在本会话的投影里，
 *      底栏「总计」「本轮」要算上就只能由 host 读会话日志补出来。可选参数 `since`（毫秒）
 *      只统计该时刻之后的用量：客户端传了就按它（`sinceSource='client'`），没传（或非法：
 *      非有限数 / 负数 / 未来时刻）则由 host 读**父会话日志**推起点（`sinceSource='host'`），
 *      连父会话都没有就本轮不并队友（`sinceSource='none'`）；要整会话显式传 `since=0`。
 *      返回里 `total.stats` 是后代**整会话**的首字/解码累计（与窗口无关），给底栏
 *      「首字平均 / 综合速度」并进会话级数值用。只读，绝不写台账。
 *      另外两个字段服务于底栏的**刷新节奏**与**本轮起点兜底**（老客户端忽略即可）：
 *      `running` 是还有几个后代会话在跑（判据：日志最后一条事件不是 `turn/end`），
 *      客户端据此在队友没跑完时保持每秒刷新；`turnStartMs` 是 host 推出来的本轮起点
 *      （推不出来 / `sinceSource='none'` 时为 null），客户端折叠不出起点时用它兜底。
 *
 * 凭据来源：DeepSeek 走 `ctx.credentials`（模型页写入的权威来源），退回环境变量
 * DEEPSEEK_API_KEY 与 `<DSH_HOME>/.credentials.yaml`；其它平台按适配器的 refs 逐个解析。
 * key 只在本进程内存中用于调用对应平台的余额接口，不落盘、不转发、不写日志。
 *
 * @module dsh-desktop-statusbar
 */
import { z } from './vendor/zod/index.js'
import { compareVersions } from './version.js'
import {
  adapterFor, adaptersFor, BALANCE_PROVIDER_ENV, parseDeepSeekBalance, pluginRoutesIn,
  magpieModelProvider, magpieModelPrefix, magpieModelQuotaProvider, magpieRecentProvider, magpieQuotaEntries, magpieBalanceOf, magpieAccountFromRoute,
  magpieFilterActiveQuotas,
  officialBaseUrlForAdapter, officialCredentialAllowedForBaseUrl,
} from './balance-api.js'
import { holidayHtmlToText, parseHolidayNotice } from './holiday.js'
import { isUpdating, lastUpdateResult, resolveSelfDir, selfUpdateOnce } from './self-update.js'
import { currentRate as currentExchangeRate, fetchAndCacheRate, nineAmOf, readCachedRate, shouldRefresh } from './exchange-rate.js'
import { createHash } from 'node:crypto'
import { appendFileSync, closeSync, copyFileSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
/* 异步读盘用：扫描热点上按文件 `fs.promises.readFile`，读 8 MB 日志的这 5 ms 也别占主线程。 */
import { promises as fsPromises } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { homedir } from 'node:os'
import * as zlib from 'node:zlib'

export const name = 'dsh-desktop-statusbar'

export const inject = ['sessionProjections', 'webServer', 'credentials']

/** 投影 apply 拿不到 ctx，这里留一份引用给日志用（apply 时赋值）。 */
let ctxRef = null

/* ------------------------------------------------------------------ 日志 */

function logHost(ctx, message) {
  try {
    if (ctx.logger !== undefined && ctx.logger !== null && typeof ctx.logger.info === 'function') {
      ctx.logger.info('[dsh-desktop-statusbar] ' + message)
      return
    }
    if (typeof ctx.logger === 'function') {
      const scoped = ctx.logger('dsh-desktop-statusbar')
      if (scoped !== undefined && scoped !== null && typeof scoped.info === 'function') {
        scoped.info(message)
        return
      }
    }
    if (typeof process !== 'undefined' && process.stderr !== undefined && typeof process.stderr.write === 'function') {
      process.stderr.write('[dsh-desktop-statusbar] ' + message + '\n')
    }
  } catch (error) {
    /* 日志失败不影响功能 */
  }
}

/* ------------------------------------------------------------ sessionModel */

const sessionModelSchema = z.object({
  provider: z.string().nullable(),
  model: z.string().nullable(),
}).strict()

/* 客户端只读 provider/model。`updatedAt` 这类内部时间戳从未被任何代码读取，
   已从 state 与 wire 两处彻底删除（stateVersion 2 让旧缓存重放一次）。 */
const sessionModelViewSchema = z.object({
  provider: z.string().nullable(),
  model: z.string().nullable(),
}).strict()

const sessionModelProjection = {
  key: 'desktopStatusbarModel',
  stateSchema: sessionModelSchema,
  init: () => ({ provider: null, model: null }),
  apply: (state, event) => {
    if (event.type !== 'assistant/message') return state
    const source = event.data === undefined || event.data === null || event.data.message === undefined || event.data.message === null
      ? null
      : event.data.message.source
    if (source === null || source === undefined || source.kind !== 'model') return state
    const { provider, model } = source
    if (provider === state.provider && model === state.model) return state
    return { provider, model }
  },
  wire: { viewSchema: sessionModelViewSchema, view: (state) => ({ provider: state.provider, model: state.model }) },
  stateVersion: 2,
}

/* ------------------------------------------------------------ sessionCapacity */

const sessionCapacitySchema = z.object({
  contextWindow: z.number().nullable(),
  maxOutputTokens: z.number().nullable(),
  thresholdRatio: z.number().nullable(),
  headroomTokens: z.number().nullable(),
  sessionId: z.string().nullable(),
  agentPreset: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
}).strict()

/* 客户端只读四个容量值；updatedAt 从未被读取，已从 state 与 wire 两处删除。 */
const sessionCapacityViewSchema = z.object({
  contextWindow: z.number().nullable(),
  maxOutputTokens: z.number().nullable(),
  thresholdRatio: z.number().nullable(),
  headroomTokens: z.number().nullable(),
}).strict()

/**
 * 回退路径的压缩阈值：仅无 preset 记录的旧会话用 live Agent 所属 preset 隔离组的
 * compaction 服务 ResolvedConfig；当前 request 的 provider/model 命中 modelPolicies 时
 * 按 resolveTargetPolicy 的规则精确覆盖（override?.thresholdRatio ?? config.thresholdRatio）。
 * 取不到（无 live agent / 服务不在 / config 非对象）返回 null，客户端回退旧默认值。
 */
function sessionCapacityThresholds(sessionId, provider, model) {
  try {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null
    if (ctxRef === null || typeof ctxRef.get !== 'function') return null
    const agents = ctxRef.get('agents')
    const agent = agents === undefined || agents === null ? undefined : agents.get(sessionId)
    if (agent === undefined || agent === null) return null
    const presets = ctxRef.get('agentPresets')
    const engine = presets === undefined || presets === null ? undefined : presets.serviceFor(agent, 'compaction')
    const config = engine === undefined || engine === null ? null : engine.config
    if (config === null || config === undefined || typeof config !== 'object') return null
    return capacityThresholdsOf(config, provider, model, false)
  } catch (error) {
    return null
  }
}

/** compaction-basic 的默认（原始声明 config 不含这两项时用它补齐，与 resolveConfig 一致）。 */
const COMPACTION_DEFAULT_THRESHOLD_RATIO = 0.8
const COMPACTION_DEFAULT_HEADROOM_TOKENS = 65536

/** 把一份 compaction 配置对象按 provider/model 的 modelPolicies 精确覆盖成阈值。 */
function capacityThresholdsOf(config, provider, model, fillDefaults) {
  if (config === null || config === undefined || typeof config !== 'object') return null
  let thresholdRatio = typeof config.thresholdRatio === 'number' ? config.thresholdRatio
    : (fillDefaults === true ? COMPACTION_DEFAULT_THRESHOLD_RATIO : null)
  let headroomTokens = typeof config.headroomTokens === 'number' ? config.headroomTokens
    : (fillDefaults === true ? COMPACTION_DEFAULT_HEADROOM_TOKENS : null)
  const policies = Array.isArray(config.modelPolicies) ? config.modelPolicies : []
  if (typeof provider === 'string' && typeof model === 'string') {
    for (let i = 0; i < policies.length; i += 1) {
      const policy = policies[i]
      if (policy === null || policy === undefined || typeof policy !== 'object') continue
      if (policy.provider !== provider || policy.model !== model) continue
      if (typeof policy.thresholdRatio === 'number') thresholdRatio = policy.thresholdRatio
      if (typeof policy.headroomTokens === 'number') headroomTokens = policy.headroomTokens
      break
    }
  }
  if (thresholdRatio === null && headroomTokens === null) return null
  return { thresholdRatio, headroomTokens }
}

/**
 * 从 preset 的声明 plugins 里找 compaction-basic 的原始 config（递归 group 的 config 数组）。
 * rc.4 的 AgentPresetRegistry 没有按 preset id 取隔离组服务的公开入口（serviceFor 只收 live
 * agent），但 registry 的 definitions 里保有声明原文（纯数据、只读）——用它按 preset id 解析
 * 纯投影的阈值来源，不依赖 live agent 是否已注册（session/created 早于 agents.enter）。
 */
function compactionConfigFromPresetPlugins(plugins) {
  const queue = Array.isArray(plugins) ? plugins.slice() : []
  for (let i = 0; i < queue.length; i += 1) {
    const row = queue[i]
    if (row === null || row === undefined || typeof row !== 'object') continue
    if (row.disabled === true) continue
    const name = typeof row.name === 'string' ? row.name : ''
    if (name === '@deepseek-ai/dsh-compaction-basic' || name === 'dsh-compaction-basic') {
      const config = row.config
      if (config === null || config === undefined) return {}
      if (typeof config === 'object' && Array.isArray(config) !== true) return config
    }
    if (row.group === true && Array.isArray(row.config)) {
      for (let j = 0; j < row.config.length; j += 1) queue.push(row.config[j])
    }
  }
  return null
}

function presetCompactionConfig(presetId) {
  try {
    if (typeof presetId !== 'string' || presetId.length === 0) return null
    if (ctxRef === null || typeof ctxRef.get !== 'function') return null
    const presets = ctxRef.get('agentPresets')
    /* 若 DSH 以后补了按 preset id 取服务的公开入口，优先用它。 */
    if (presets !== null && presets !== undefined && typeof presets.serviceForPreset === 'function') {
      const engine = presets.serviceForPreset(presetId, 'compaction')
      const config = engine === null || engine === undefined ? null : engine.config
      if (config !== null && config !== undefined && typeof config === 'object') return config
    }
    const definitions = presets === null || presets === undefined ? undefined : presets.definitions
    if (definitions === undefined || definitions === null || typeof definitions.get !== 'function') return null
    const record = definitions.get(presetId)
    const plugins = record === null || record === undefined || record.config === undefined || record.config === null
      ? null : record.config.plugins
    return compactionConfigFromPresetPlugins(plugins)
  } catch (error) {
    return null
  }
}

/** 按会话日志记录的 preset id 解析压缩阈值（不依赖 live agent）。 */
function sessionCapacityThresholdsByPreset(presetId, provider, model) {
  const config = presetCompactionConfig(presetId)
  if (config === null) return null
  return capacityThresholdsOf(config, provider, model, true)
}

/** 先按 preset id（纯投影：header.agentPreset / agent-preset/selected），旧会话再回退 live agent。 */
function sessionCapacityThresholdsFor(sessionId, agentPreset, provider, model) {
  const byPreset = sessionCapacityThresholdsByPreset(agentPreset, provider, model)
  if (byPreset !== null) return byPreset
  return sessionCapacityThresholds(sessionId, provider, model)
}

/**
 * 上下文压缩的触发点要两个入参，它们只出现在请求事件里：
 *   request/header   → data.header.config.maxTokens（本次请求的输出上限，随推理档位浮动）
 *   request/context  → data.contextWindow（只在 provider/model/窗口变化时才记，比 header 稀疏得多）
 * request/header 是完整快照：config.maxTokens 缺失时 maxOutputTokens 置 null，
 * 不沿用上一次请求的旧值（避免切换模型/推理档位后残留）。
 * 两者都得折：少一个客户端就算不出压缩点，圆环上就不开缺口。
 * thresholdRatio / headroomTokens 不在事件日志里：优先按 state 记录的 agentPreset
 * （header.agentPreset / agent-preset/selected）从 preset 声明解析（不依赖 live agent，见 H1）；
 * 无 preset 记录的旧会话才回退 live agent 的 compaction 服务 ResolvedConfig。
 */
const sessionCapacityProjection = {
  key: 'desktopStatusbarCapacity',
  stateSchema: sessionCapacitySchema,
  init: (header) => {
    const sessionId = header !== null && header !== undefined && typeof header.id === 'string' ? header.id : null
    const agentPreset = header !== null && header !== undefined && typeof header.agentPreset === 'string' && header.agentPreset.length > 0
      ? header.agentPreset : null
    const thresholds = sessionCapacityThresholdsFor(sessionId, agentPreset, null, null)
    return {
      contextWindow: null,
      maxOutputTokens: null,
      thresholdRatio: thresholds === null ? null : thresholds.thresholdRatio,
      headroomTokens: thresholds === null ? null : thresholds.headroomTokens,
      sessionId: sessionId,
      agentPreset: agentPreset,
      provider: null,
      model: null,
    }
  },
  apply: (state, event) => {
    const data = event.data === undefined || event.data === null ? {} : event.data
    let contextWindow = state.contextWindow
    let maxOutputTokens = state.maxOutputTokens
    let agentPreset = state.agentPreset
    let provider = state.provider
    let model = state.model
    if (event.type === 'request/context') {
      if (typeof data.contextWindow !== 'number') return state
      contextWindow = data.contextWindow
      if (typeof data.provider === 'string') provider = data.provider
      if (typeof data.model === 'string') model = data.model
    } else if (event.type === 'request/header') {
      const config = data.header === undefined || data.header === null ? null : data.header.config
      if (config === null || config === undefined || typeof config !== 'object') return state
      maxOutputTokens = typeof config.maxTokens === 'number' ? config.maxTokens : null
      if (typeof config.provider === 'string') provider = config.provider
      if (typeof config.model === 'string') model = config.model
    } else if (event.type === 'agent-preset/selected') {
      if (data.agentPreset === undefined) return state
      if (typeof data.agentPreset === 'string' && data.agentPreset.length > 0) agentPreset = data.agentPreset
    } else {
      return state
    }
    const thresholds = sessionCapacityThresholdsFor(state.sessionId, agentPreset, provider, model)
    const thresholdRatio = thresholds === null ? null : thresholds.thresholdRatio
    const headroomTokens = thresholds === null ? null : thresholds.headroomTokens
    if (contextWindow === state.contextWindow && maxOutputTokens === state.maxOutputTokens
      && thresholdRatio === state.thresholdRatio && headroomTokens === state.headroomTokens
      && agentPreset === state.agentPreset
      && provider === state.provider && model === state.model) return state
    return { contextWindow, maxOutputTokens, thresholdRatio, headroomTokens, sessionId: state.sessionId, agentPreset, provider, model }
  },
  wire: {
    viewSchema: sessionCapacityViewSchema,
    view: (state) => ({
      contextWindow: state.contextWindow,
      maxOutputTokens: state.maxOutputTokens,
      thresholdRatio: state.thresholdRatio,
      headroomTokens: state.headroomTokens,
    }),
  },
  stateVersion: 4,
}

/* -------------------------------------------------------- sessionProgress */

/**
 * 一次**成功**压缩落在哪一轮哪一步。
 * turn 允许 null：用户手动 /compact 是「轮间压缩」（standalone），真实日志里 turn 就是 null
 *（见 ~/.dsh/sessions 的 cmd-* 事务）；自动压缩才带当前轮号。
 * step 取压缩前最后一步；取不到（轮间压缩 / 轮首）给 null。
 * afterTurn：只有轮间压缩才有值 —— 压缩发生时最后已知的轮号，客户端据此显示「第 N 轮后」，
 * 不用再把 turn=null 显示成孤零零的横杠；自动压缩有自己的轮号，afterTurn 恒为 null。
 * manual：用户手动（斜杠命令）触发；自动压缩没有 sourceCommandId。
 * 成功/失败**只**看 compaction/end 的 data.error：带 error 是失败，不带就是成功。
 * 不要去数 compaction/summary —— summary 缺失不能反过来否决一次没有 error 的 end
 *（宿主 invariant 会把「成功 end 没有 summary」当成日志损坏拒绝，那是宿主的事，投影不承担）。
 */
const compactMark = z.object({
  turn: z.number().nullable(),
  step: z.number().nullable(),
  afterTurn: z.number().nullable(),
  manual: z.boolean(),
}).strict()

/**
 * 一次技能注入：名字 + 是不是用户手动（斜杠命令）触发。重复注入也各记一条，客户端自己聚合。
 *
 * `sub`（可选）标记这是**子能力**：模型读了一份子能力文档（`skills/<包名>/references/<X>/<X>.md`
 * 之类），而不是调用了那个技能本身。客户端据此把名字平铺显示、并在名字后面加角标。
 * **必须 optional**：老 state 里没有这个键，`.strict()` 会整条拒掉（schema 收紧过一次，
 * 这条就是教训）。
 */
const skillMark = z.object({
  name: z.string(),
  manual: z.boolean(),
  sub: z.boolean().optional(),
}).strict()

const sessionProgressSchema = z.object({
  turn: z.number(),
  turnSteps: z.number(),
  toolCalls: z.number(),
  /* 工具名 → 调用次数：气泡里「工具调用」那一行点开要逐个列出来 */
  toolCounts: z.record(z.string(), z.number()),
  /* 每次注入一条，按发生顺序；manual 区分斜杠命令注入与 skill 工具调用 */
  skills: z.array(skillMark),
  /* 注入进会话的全局提示词文件名（~/.dsh/AGENTS.md → 'AGENTS.md'）；没注入给 null */
  globalInstruction: z.string().nullable(),
  compactCount: z.number(),
  compactTurn: z.number().nullable(),
  compactStep: z.number().nullable(),
  /* 只列成功压缩，按发生顺序：气泡里「上下文压缩」那一行点开逐条列；失败的不进来 */
  compacts: z.array(compactMark),
}).strict()

/**
 * 进度投影的 wire 视图：客户端只读 compacts 数组本身，顶层 compactTurn/compactStep
 * 是“最近一次成功压缩”的冗余副本（客户端从 compacts[last] 自己取），不进 wire 视图。
 * 状态里仍保留这两个字段（宿主语义与回归测试都按它们断言）。
 */
const sessionProgressViewSchema = sessionProgressSchema.omit({ compactTurn: true, compactStep: true })

/** 从 skill 工具的参数里取技能名；参数是 JSON 字符串，坏掉就当没这个名字。 */
function skillNameOf(data) {
  let args = data.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch (error) {
      return null
    }
  }
  if (args === null || args === undefined || typeof args !== 'object') return null
  return typeof args.name === 'string' && args.name.length > 0 ? args.name : null
}

/**
 * 从一次工具调用的参数里取出**它读了哪些文件**（读类工具才有意义）。
 *
 * 两种工具形状不同：
 *   · `read`            → 单一路径，参数名是 `file_path`（宿主定义）或 `path`（兼容旧写法）；
 *   · `ops_read_files`  → `files: [{ path }]`，一次可能读好几个；
 * 参数本体可能是**已解析的对象**，也可能是 JSON 字符串（与 skillNameOf 同一处理）。
 * 取不出就返回空数组 —— 调用方据此什么都不记。
 */
function readPathsOf(name, data) {
  if (name !== 'read' && name !== 'ops_read_files') return []
  let args = data.arguments
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args)
    } catch (error) {
      return []
    }
  }
  if (args === null || args === undefined || typeof args !== 'object') return []
  const out = []
  const push = (value) => {
    if (typeof value === 'string' && value.length > 0) out.push(value)
  }
  if (name === 'read') {
    push(args.file_path)
    push(args.path)
    return out
  }
  const files = Array.isArray(args.files) ? args.files : []
  for (let i = 0; i < files.length; i += 1) {
    const one = files[i]
    if (one === null || one === undefined || typeof one !== 'object') continue
    push(one.path)
    push(one.file_path)
  }
  return out
}

/**
 * 子能力文档的路径 → 子能力名；不是子能力文档就给 null。
 *
 * 只认两种形状（`/` 与 `\` 都兼容，路径里可以有任意前缀目录）：
 *   ① `skills/<包名>/references/<X>/<X>.md`      —— 目录名与文件名同名（ponytail/mao/sunzi 这类）
 *   ② `skills/<包名>/references/capabilities/<X>.md` —— gann 那类主入口 + capabilities 子目录
 *
 * 为什么不列白名单：辅助文件（`glossary.md`、`overview.md`、`cheatsheet.md`、
 * `capability-index.md`）以及"单文件子能力"（`references/<名>.md`，candlestick 那种）
 * **都不符合上面两种形状** —— 形状本身就是判据，白名单只会随技能更新而过期。
 */
function subSkillOfPath(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return null
  const parts = raw.split(/[\\/]/)
  /* 从右往左找最近的 `skills` 段：路径前面可能有任意前缀（家目录、项目目录、盘符） */
  let at = -1
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (parts[i] === 'skills') {
      at = i
      break
    }
  }
  if (at < 0 || at + 3 >= parts.length) return null
  /* 结构固定为 skills/<包名>/references/... —— 第 3 段必须真的是 references */
  if (parts[at + 2] !== 'references') return null
  const rest = parts.slice(at + 3)
  /* 两种形状在 `references/` 之后都只剩 2 段，靠第一段区分：
     ② references/capabilities/<X>.md —— 第一段固定是 capabilities
     ① references/<X>/<X>.md         —— 第一段是子能力目录名，且与文件名（去 .md）相同 */
  if (rest.length !== 2) return null
  const head = rest[0]
  const file = rest[1]
  if (head.length === 0 || file.length <= 3 || file.slice(-3) !== '.md') return null
  const base = file.slice(0, -3)
  if (head === 'capabilities') return base
  return base === head ? base : null
}

/**
 * 技能还有一条斜杠命令注入的路：/i-have-adhd 这类不产生 skill 工具调用，
 * 只补一条 user/message，source 形如 { kind: 'skill-invocation', name: 'i-have-adhd', form: 'instructions' }。
 * skill-catalog（可用技能清单，每次会话都注入）不是「这次注入的技能」，必须排除。
 */
function skillInvocationOf(data) {
  if (data === null || data === undefined) return null
  const source = data.source
  if (source === null || source === undefined || source.kind !== 'skill-invocation') return null
  return typeof source.name === 'string' && source.name.length > 0 ? source.name : null
}

/**
 * 全局提示词是靠 agent-instructions 注入的一条 user/message 进来的，source 形如：
 *   { kind: 'agent-instructions', form: 'instructions', changes: [{ action: 'set',
 *     scope: 'user-global\u0000AGENTS.md', path: '~/.dsh/AGENTS.md', digest: '…' }] }
 * 只认 user-global 作用域（项目的 AGENTS.md 不算「全局提示词」），名字取路径的文件名。
 */
function globalInstructionOf(data) {
  if (data === null || data === undefined) return null
  const source = data.source
  if (source === null || source === undefined || source.kind !== 'agent-instructions') return null
  const changes = Array.isArray(source.changes) ? source.changes : []
  for (const change of changes) {
    if (change === null || change === undefined) continue
    const scope = typeof change.scope === 'string' ? change.scope : ''
    /* 作用域是「作用域\u0000文件名」，只认 user-global 那一段 */
    if (scope.split('\u0000')[0] !== 'user-global') continue
    const path = typeof change.path === 'string' ? change.path : ''
    const name = path.split(/[\\/]/).pop()
    if (typeof name === 'string' && name.length > 0) return name
  }
  return null
}

/**
 * 轮次项气泡要的几个数官方 sessionStats 一个都没有（它只有 turns / steps 与各类耗时），
 * 所以在 host 侧按事件折一份：
 *   step/start       → 本轮走到第几步（轮号一变就归零，step 是轮内序号不是会话累计）
 *   tool/call        → 整个会话的工具调用次数 + 每个工具名各自的次数；
 *                      工具名是 skill 的那种再把技能名（manual:false）按注入顺序记进 skills
 *   tool/ptc-dispatch-start → PTC 代码派发的子调用（ops_*、skill、read、subagent…）同样计入，
 *                      复用 tool/call 的全部分支逻辑；-start 与结果事件 tool/ptc-dispatch 共用
 *                      同一个 subCallId，只认 -start 计一次，绝不再计结果事件
 *   user/message     → 全局提示词（agent-instructions 注入的那种）的文件名；
 *                      斜杠命令注入的技能（skill-invocation）以 manual:true 补进 skills
 *   compaction/end   → 只认**成功**的压缩：判定只看 end 的 data.error（有 error=失败，无 error=成功）。
 *                      宿主语义（app.asar 里 dsh-compaction 的 invariant）：成功时 end 不带 error，
 *                      且日志里会有一条 compaction/summary；失败（模型 400/429 等）只发 end + error、
 *                      没有 summary。**但不数 summary**：没 summary 的 end 也不能反过来判失败，
 *                      否则就成了「压缩后没有 summary 就算失败」这种没验证过的启发式。
 *                      轮号取 end.data.turn（用户手动 /compact 是轮间压缩，turn=null），
 *                      步号取压缩前最后一条同轮 step/start；手动触发看 end.data.sourceCommandId
 *                      （start/summary/end 三个事件都带同一个命令 id，自动压缩没有）。
 * 这几种事件在真实日志里都齐（62 个会话：17 次压缩事务，其中成功 4、失败 13，手动 11）。
 */
const sessionProgressProjection = {
  key: 'desktopStatusbarProgress',
  stateSchema: sessionProgressSchema,
  init: () => ({
    turn: 0,
    turnSteps: 0,
    toolCalls: 0,
    toolCounts: {},
    skills: [],
    globalInstruction: null,
    compactCount: 0,
    compactTurn: null,
    compactStep: null,
    compacts: [],
  }),
  apply: (state, event) => {
    if (event.type === 'turn/start') {
      const data = event.data === undefined || event.data === null ? {} : event.data
      const turn = typeof data.turn === 'number' ? data.turn : state.turn
      if (turn === state.turn) return state
      return { ...state, turn: turn, turnSteps: 0 }
    }
    if (event.type === 'step/start') {
      const data = event.data === undefined || event.data === null ? {} : event.data
      if (typeof data.step !== 'number') return state
      const turn = typeof data.turn === 'number' ? data.turn : state.turn
      const turnSteps = turn === state.turn ? Math.max(state.turnSteps, data.step) : data.step
      if (turn === state.turn && turnSteps === state.turnSteps) return state
      return { ...state, turn: turn, turnSteps: turnSteps }
    }
    if (event.type === 'user/message') {
      const skill = skillInvocationOf(event.data)
      /* 用户输入 /技能名 走的就是这条：算手动触发 */
      if (skill !== null) return { ...state, skills: state.skills.concat([{ name: skill, manual: true }]) }
      const name = globalInstructionOf(event.data)
      if (name === null || state.globalInstruction === name) return state
      return { ...state, globalInstruction: name }
    }
    /* PTC 会话里模型只调一个 run_code，程序内部派发的子调用是 tool/ptc-dispatch-start
       （没有 turn/step），与原生 tool/call 走同一套计数与技能识别。 */
    if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
      const data = event.data === undefined || event.data === null ? {} : event.data
      const name = typeof data.name === 'string' && data.name.length > 0 ? data.name : null
      const skill = name === 'skill' ? skillNameOf(data) : null
      /* 读子能力文档也算"用到了这个技能"，只是用 `sub: true` 与"注入技能本身"区分开：
         用户要的是"我用了哪个子能力"能看见（平铺显示、名字后加角标）。
         一次 read 可能读多个文件（ops_read_files），按读到的顺序各记一条；
         读的不是子能力文档（glossary.md 之类）时这里是空数组，什么都不记。 */
      const subSkills = name === null ? [] : readPathsOf(name, data).map(subSkillOfPath).filter((one) => one !== null)
      /* 安全键读取：工具名来自上游（可能是 `__proto__` / `constructor` / `toString`）。
         直接 `state.toolCounts[name]` 会命中原型属性，拿到函数/对象再 +1 就变成字符串拼接，
         甚至把计数写成 `[object Object]1`。必须只认自有属性。 */
      const prevCount = name !== null && Object.prototype.hasOwnProperty.call(state.toolCounts, name)
        ? state.toolCounts[name]
        : 0
      const counts = name === null ? state.toolCounts : {
        ...state.toolCounts,
        [name]: (typeof prevCount === 'number' && Number.isFinite(prevCount) ? prevCount : 0) + 1,
      }
      let skills = state.skills
      /* 技能有三种注入来源：调 skill 工具（自动/模型触发）、斜杠命令（user/message 分支，
         用户手动触发）、读子能力文档（这里，sub:true）；名字按注入顺序排，重复也照记
         （数量 = 数组长度，客户端自己聚合） */
      if (skill !== null) skills = skills.concat([{ name: skill, manual: false }])
      for (let i = 0; i < subSkills.length; i += 1) {
        skills = skills.concat([{ name: subSkills[i], manual: false, sub: true }])
      }
      return {
        ...state,
        toolCalls: state.toolCalls + 1,
        toolCounts: counts,
        skills: skills,
      }
    }
    if (event.type === 'compaction/end') {
      const data = event.data === undefined || event.data === null ? {} : event.data
      /* 失败压缩不发 summary、end 带 error：不计次数、不落档，客户端只显示成功的那些 */
      if (data.error !== undefined && data.error !== null) return state
      /* 轮间压缩（用户手动 /compact）turn=null；自动压缩用事件自己的轮号 */
      const hasTurn = typeof data.turn === 'number'
      const turn = hasTurn ? data.turn : null
      /* 轮间压缩没有轮号，但客户端要显示「第 N 轮后」：N 取压缩发生时最后已知的轮号。
         state.turn 初值是 0（还没跑过任何轮），这时没有「第 N 轮后」可讲，给 null。 */
      const afterTurn = hasTurn ? null : (typeof state.turn === 'number' && state.turn > 0 ? state.turn : null)
      /* 步号取压缩前最后一条同轮 step/start：压缩事务中间不会插 step/start（真实日志里
         成功事务中间只有一条 compact-checkpoint 的 user/message），end 到达时 turnSteps 仍是压缩前步数 */
      const step = turn !== null && turn === state.turn && state.turnSteps > 0 ? state.turnSteps : null
      /* 手动 /compact 的三个压缩事件都带 sourceCommandId（命令 id），自动压缩没有 */
      const manual = data.sourceCommandId !== undefined && data.sourceCommandId !== null
      return {
        ...state,
        compactCount: state.compactCount + 1,
        compactTurn: turn,
        compactStep: step,
        compacts: state.compacts.concat([{ turn: turn, step: step, afterTurn: afterTurn, manual: manual }]),
      }
    }
    return state
  },
  wire: {
    viewSchema: sessionProgressViewSchema,
    view: (state) => {
      const out = { ...state }
      delete out.compactTurn
      delete out.compactStep
      return out
    },
  },
  // 字段变了（skills 变成 {name, manual}、compacts 加 manual 且只记成功、压缩 turn 可为 null），提升版本重建旧状态
  // 7 → 8：compacts 新增 afterTurn（轮间/手动压缩显示「第 N 轮后」，替代原来的横杠）。
  // 旧缓存里每条压缩记录没有这个字段，必须重放才能补出来。
  // 8 → 9：skills 新增可选 `sub`（子能力标记）。旧缓存里已记录的那些注入没有这个键，
  // 但**重放才能把过去读过的子能力文件补进列表** —— 老 state 只是"少记了几条技能"，
  // 视觉上就是技能气泡缺项；而 schema 的 `sub` 是 optional，不重放也不会报错。
  // 9 → 10：进度投影开始统计 PTC 代码派发的子调用（tool/ptc-dispatch-start）。
  // 旧缓存按 tool/call 折出的计数不含这些子调用，必须重放才能补齐历史会话。
  stateVersion: 10,
}

/* ------------------------------------------------------------ sessionUsage */

const usageBucket = z.object({
  input: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  output: z.number(),
}).strict()

/**
 * 从一条 assistant 事件里取 usage —— 与官方 usageSampleOf 同口径：
 * data.usage 只是兜底，stream 里 type==='usage' 的 chunk 才是权威值（后者会覆盖前者）。
 */
function findUsageInStream(stream) {
  if (stream === null || stream === undefined) return undefined
  let found
  const visit = (node) => {
    if (node === null || node === undefined) return
    if (Array.isArray(node)) {
      for (const item of node) visit(item)
      return
    }
    if (typeof node !== 'object') return
    if (node.chunk !== null && node.chunk !== undefined && typeof node.chunk === 'object') {
      if (node.chunk.type === 'usage' && node.chunk.usage !== undefined) found = node.chunk.usage
      return
    }
    if (node.type === 'usage' && node.usage !== undefined) found = node.usage
  }
  visit(stream)
  return found
}

function usageOf(event) {
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt' && event.type !== 'compaction/summary') return undefined
  const data = event.data === null || event.data === undefined ? {} : event.data
  /* compaction/summary 是压缩引擎自己发起的一次摘要调用：data.usage 就是它的用量（没有 stream）。
     真实会话里这 4 笔摘要都是带用量的，漏掉会让「本轮/总计费用」都比实际少。 */
  if (event.type === 'compaction/summary') return data.usage
  let usage = event.type === 'assistant/message' ? data.usage : undefined
  const fromStream = findUsageInStream(data.stream)
  if (fromStream !== undefined) usage = fromStream
  return usage
}

/**
 * 这两类事件带着"这次请求用的是哪个模型"：`session/title-llm-request` 的 route、
 * `model/selection` 的 model。assistant/attempt 只有 stream、没有 message，取不到型号，
 * 靠投影里记下的最近一次请求补上 —— 否则那条事件会让整条投影抛错并永久停摆。
 */
function routedModelOf(event) {
  const data = event.data === null || event.data === undefined ? null : event.data
  if (data === null || typeof data !== 'object') return null
  if (event.type === 'session/title-llm-request') {
    const route = data.route
    if (route === null || route === undefined || typeof route !== 'object') return null
    if (typeof route.model !== 'string' || route.model.length === 0) return null
    return { model: route.model, provider: typeof route.provider === 'string' ? route.provider : '' }
  }
  if (event.type === 'model/selection') {
    if (typeof data.model !== 'string' || data.model.length === 0) return null
    return { model: data.model, provider: typeof data.provider === 'string' ? data.provider : '' }
  }
  return null
}

/**
 * 从对象里取第一个字符串字段。默认保留空串（route 解析依赖这个语义）；
 * skipEmpty=true 时跳过空串，继续看后面的候选字段名。
 */
function pickStringField(source, names, skipEmpty) {
  if (source === null || source === undefined || typeof source !== 'object') return null
  for (let i = 0; i < names.length; i += 1) {
    const value = source[names[i]]
    if (typeof value === 'string' && (skipEmpty !== true || value.trim().length > 0)) return value
  }
  return null
}

/** 从事件对象里取第一个非空字符串字段（空串要继续尝试后续字段名）。 */
function eventTextField(source, names) {
  const raw = pickStringField(source, names, true)
  return raw !== null ? raw.trim() : null
}

/**
 * 日志事件若自己带了 Magpie 档位，就取出来给记账/历史重建用。
 * 这是“对应事件真实档位”的证据；只有明确字段才算，不按模型名猜。
 * 只认有样本/契约依据的字段：事件自身与 event.data 上的 serviceTier / tier
 * （以及 serviceTierDescription / tierDescription）；不读 route/request/meta 等
 * 可能带无关语义的嵌套对象，避免把别的 tier 字段误当真实档位。
 */
function magpieTierInfoOfEvent(event) {
  if (event === null || event === undefined || typeof event !== 'object') return null
  const data = event.data !== null && event.data !== undefined && typeof event.data === 'object' ? event.data : null
  const boxes = [event]
  if (data !== null) boxes.push(data)
  let tier = null
  let description = null
  for (const box of boxes) {
    if (tier === null) tier = eventTextField(box, ['serviceTier', 'tier'])
    if (description === null) {
      description = eventTextField(box, ['serviceTierDescription', 'tierDescription'])
    }
  }
  if (tier === null && description === null) return null
  /* 有的上游把 "2x" 直接写在 tier 名里；此时也把它当作显式倍率描述。 */
  if (description === null && tier !== null && /[0-9]\s*[x×]/i.test(tier)) description = tier
  return { tier: tier, description: description }
}

/** 取数值字段，兼容几种命名；取不到返回 0。 */
const numOf = (source, names) => {
  for (const name of names) {
    const value = source[name]
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return 0
}

/**
 * 把内核给的 TokenUsage 归一成计价分量。
 * inputTokens 本身就是"未命中缓存的输入"（缓存命中单列在 cacheReadTokens、缓存写入单列在 cacheWriteTokens，
 * 与官方 tokenUsage 投影的 uncachedInputTokens 同口径），所以这里不再去减缓存。
 * 早先按"含缓存的总输入"处理、减掉 cacheRead，结果未命中输入少了三成（1.22M vs 官方 1.80M），会话总计跟着少算。
 */
function usageParts(usage) {
  const cacheRead = numOf(usage, ['cacheReadTokens', 'cachedReadTokens', 'cacheRead', 'cachedTokens'])
  const cacheWrite = numOf(usage, ['cacheWriteTokens', 'cacheWrite', 'cacheCreationTokens'])
  const input = numOf(usage, ['inputTokens', 'promptTokens', 'input'])
  const output = numOf(usage, ['outputTokens', 'completionTokens', 'output'])
  return { input, cacheRead, cacheWrite, output }
}

/** 一次模型调用的分量与发生时间，峰谷计价按它逐条判定。 */
const usageCall = z.object({
  at: z.number(),
  provider: z.string(),
  model: z.string(),
  input: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  output: z.number(),
}).strict()

const lastUsage = z.object({
  provider: z.string(),
  model: z.string(),
  time: z.number(),
  input: z.number(),
  cacheRead: z.number(),
  cacheWrite: z.number(),
  output: z.number(),
  calls: z.array(usageCall),
}).strict()

const MAX_CALLS = 4000
/**
 * 追加调用记录，只保留最近 MAX_CALLS 条。
 * 只做**一次**数组拷贝：原实现溢出时 `slice(...).concat(more)` 会先 slice 再 concat，
 * 把 4000 条数组复制两遍；长会话每次追加都走这条路，属于白烧内存带宽。
 * 这里先 slice 出保留区间，再逐条 push —— 仍是纯函数（不碰入参数组）。
 */
const appendCalls = (calls, more) => {
  if (more.length === 0) return calls
  const keepFrom = Math.max(0, calls.length + more.length - MAX_CALLS)
  const out = calls.slice(keepFrom)
  for (let i = 0; i < more.length; i += 1) out.push(more[i])
  return out
}

/**
 * 被 MAX_CALLS 截掉的调用，按「模型 + 峰谷档」累计的 token。
 *
 * 为什么需要它：客户端算「总计费用」是**逐条调用**计价（每条按自己发生的时刻定峰谷），
 * 而 calls 只保留最近 MAX_CALLS 条；超出部分原先直接丢弃，费用就少算了 ——
 * 实测 5000 次调用少 20%、2 万次少 80%，而「总计用量」用的是官方全量数据，
 * 于是同一个界面上用量是全量、费用是残缺的，且没有任何提示。
 *
 * 这里把丢掉的那些按档累计，客户端用档位价补算即可 —— 档位在 host 侧按北京时间判定，
 * 与逐条计价同一套规则，所以两段相加与「一条不丢地算」结果一致。
 */
const overflowTier = z.object({
  peak: usageBucket,
  offPeak: usageBucket,
}).strict()

/** overflow 的一条：按 provider + model 聚合，值自带 provider/model 便于客户端计价。 */
const overflowEntry = z.object({
  provider: z.string(),
  model: z.string(),
  peak: usageBucket,
  offPeak: usageBucket,
}).strict()

/** 往 overflow 里加一笔；返回新的 overflow（不改原对象）。按 provider + model 分桶。 */
function addOverflow(overflow, provider, model, parts, peak) {
  const zero = () => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 })
  const vendor = typeof provider === 'string' ? provider : ''
  const key = vendor + '\u0000' + String(model)
  const hasOwn = Object.prototype.hasOwnProperty.call(overflow, key)
  const raw = hasOwn ? overflow[key] : null
  const prev = raw !== null && typeof raw === 'object' && !Array.isArray(raw)
    ? raw
    : { provider: vendor, model: String(model), peak: zero(), offPeak: zero() }
  const tierName = peak === true ? 'peak' : 'offPeak'
  const rawTier = prev[tierName]
  const tier = rawTier !== null && typeof rawTier === 'object' && !Array.isArray(rawTier) ? rawTier : zero()
  return {
    ...overflow,
    [key]: {
      ...prev,
      provider: vendor,
      model: String(model),
      [tierName]: {
        input: numOrZero(tier.input) + parts.input,
        cacheRead: numOrZero(tier.cacheRead) + parts.cacheRead,
        cacheWrite: numOrZero(tier.cacheWrite) + parts.cacheWrite,
        output: numOrZero(tier.output) + parts.output,
      },
    },
  }
}

/* Provider-aware overflow was removed: it was written on every call but had no client reader.
   The model-keyed `overflow` is the compatibility mirror the UI actually consumes. */

/**
 * 把一笔调用并进总计：models 按模型累加、calls 追加，
 * 超过 MAX_CALLS 被挤掉的最老几条按「模型 + 峰谷档」补进 overflow。
 * 正常 assistant 调用与 compaction/summary 两处共用一份实现 —— 两条路各写一遍迟早对不齐口径。
 */
function addCallTotals(base, one) {
  const calls = Array.isArray(base.calls) ? base.calls : []
  const prevModel = base.models[one.model]
  const bucket = {
    input: (prevModel === undefined ? 0 : prevModel.input) + one.input,
    cacheRead: (prevModel === undefined ? 0 : prevModel.cacheRead) + one.cacheRead,
    cacheWrite: (prevModel === undefined ? 0 : prevModel.cacheWrite) + one.cacheWrite,
    output: (prevModel === undefined ? 0 : prevModel.output) + one.output,
  }
  /* 追加后若超过 MAX_CALLS，最前面那几条会被丢掉。丢掉的是**真实用过的 token**，
     必须把它们按档累计进 overflow，否则客户端逐条计价时会少算（见 addOverflow 说明）。
     用合并前后的长度差算出丢了几条 —— 它们一定是最老的，也就是 calls 队首那几条。 */
  const merged = appendCalls(calls, [one])
  const droppedCount = calls.length + 1 - merged.length
  let overflow = typeof base.overflow === 'object' && base.overflow !== null ? base.overflow : {}
  for (let i = 0; i < droppedCount; i += 1) {
    const gone = calls[i]
    if (gone === undefined) break
    overflow = addOverflow(overflow, gone.provider, gone.model, gone, isPeakTime(gone.at))
  }
  return {
    calls: merged,
    overflow,
    models: { ...base.models, [one.model]: bucket },
  }
}

const sessionUsageSchema = z.object({
  models: z.record(z.string(), usageBucket),
  calls: z.array(usageCall),
  /* 被 MAX_CALLS 截掉的那部分（见 addOverflow 的说明）。老缓存没有这个键，所以可选。 */
  overflow: z.record(z.string(), overflowEntry).optional(),
    turn: z.number().nullable(),
  current: lastUsage.nullable(),
  last: lastUsage.nullable(),
  /* 最近一次请求用的模型（见 routedModelOf）：不带 message 的 assistant/attempt 靠它补型号。
     可空且可选 —— 万一某条路径没带上这两个键，也不至于让整个 state 过不了校验。 */
  routeModel: z.string().nullable().optional(),
  routeProvider: z.string().nullable().optional(),
  /* compactionId → 该次压缩的轮号与开始时刻。compaction/summary 没有 turn，只能靠 start 记下的映射
     才能判断这笔摘要属于哪一轮；at 用来圈定「防双计」的时间窗。老缓存没有这个键，所以可选。 */
  compactions: z.record(z.string(), z.object({
    turn: z.number().nullable(),
    at: z.number(),
  }).strict()).optional(),
  /* 已经计过费的 compactionId：同一笔摘要只计一次。老缓存没有这个键，所以可选。 */
  countedCompactions: z.array(z.string()).optional(),
  /* 压缩摘要**累计**的 token 四段（只含摘要、不含普通调用）。
     为什么需要它：「总计用量」那一栏的数据来自官方 tokenUsage 投影，而官方只折
     assistant 事件、**不含压缩摘要**；「总计费用」是我们自己逐条算的、**含摘要**。
     同一面板里两个数字口径不一致（费用算进去了、用量没算）。用户拍板「官方投影继续用，
     只把摘要这部分额外加上」—— 这份累计就是那个「额外加上」的部分。
     老缓存没有这个键，所以可选。 */
  summaryParts: usageBucket.optional(),
}).strict()

const sessionUsageProjection = {
  key: 'desktopStatusbarUsage',
  stateSchema: sessionUsageSchema,
  init: () => ({ models: {}, calls: [], overflow: {}, current: null, last: null, turn: null, routeModel: null, routeProvider: null, compactions: {}, countedCompactions: [], summaryParts: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }),
  apply: (state, event) => {
    const calls = Array.isArray(state.calls) ? state.calls : []
    const turnOf = (event) => {
      const value = event.data === null || event.data === undefined ? undefined : event.data.turn
      return typeof value === 'number' ? value : null
    }
    const stateTurn = typeof state.turn === 'number' ? state.turn : null
    // 新一轮：上一轮结算进 last，本轮清空（不依赖 turn/start 事件）
    if (event.type === 'turn/start') {
      const started = turnOf(event)
      if (state.current === null) return { ...state, turn: started }
      return { ...state, calls, current: null, last: state.current, turn: started }
    }
    /* 压缩事务开始时先记下 compactionId → 轮号：compaction/summary 事件本身没有 turn，
       只能靠这条映射判断这笔摘要费用算不算「本轮」。turn 允许 null（轮间/手动压缩）。 */
    if (event.type === 'compaction/start') {
      const data = event.data === null || event.data === undefined ? {} : event.data
      if (typeof data.compactionId !== 'string' || data.compactionId.length === 0) return state
      const compactions = typeof state.compactions === 'object' && state.compactions !== null ? state.compactions : {}
      return {
        ...state,
        compactions: {
          ...compactions,
          [data.compactionId]: { turn: typeof data.turn === 'number' ? data.turn : null, at: event.time },
        },
      }
    }
    // 先记下"这次请求用的是哪个模型"：没有 message 的事件（assistant/attempt）靠它补型号
    const routed = routedModelOf(event)
    const base = routed === null ? state : {
      ...state,
      routeModel: routed.model,
      routeProvider: routed.provider,
    }
    const usage = usageOf(event)
    if (usage === undefined || usage === null) return base
    // 型号两条路：常规事件从 message.source 取；没有 message 的用上面记下的最近一次请求
    const data = event.data === null || event.data === undefined ? {} : event.data
    const message = data.message
    const source = message === null || message === undefined ? null : message.source
    const fromMessage = source !== null && source.kind === 'model' && typeof source.model === 'string'
    /* 摘要调用是压缩引擎自己发起的（没有 message），型号只认 summary 自己的 data.model；
       不能退回 routeModel —— 那是用户上一轮对话的模型，摘要往往跑在另一个模型上。 */
    const isCompactionSummary = event.type === 'compaction/summary'
    const model = isCompactionSummary
      ? (typeof data.model === 'string' && data.model.length > 0 ? data.model : '')
      : (fromMessage ? source.model : (typeof base.routeModel === 'string' ? base.routeModel : ''))
    // 拿不到型号：放弃这一笔，好过抛错把整条投影（以及同一次驱动的其它投影）带停
    if (model.length === 0) return base
    /* Provider attribution is event-local: messages use their source, attempts use the
       contemporaneous route, and compaction summaries use only their data.provider. */
    const provider = isCompactionSummary
      ? (typeof data.provider === 'string' ? data.provider : '')
      : (event.type === 'assistant/message'
        ? (source !== null && typeof source.provider === 'string' ? source.provider : '')
        : (event.type === 'assistant/attempt' && typeof base.routeProvider === 'string' ? base.routeProvider : ''))
    const parts = usageParts(usage)
    const one = {
      at: event.time,
      provider,
      model,
      input: parts.input,
      cacheRead: parts.cacheRead,
      cacheWrite: parts.cacheWrite,
      output: parts.output,
    }
    /* 摘要事件走单独的归轮路径：它没有 turn，绝不能套用下面"轮次变化就重开 current"的逻辑，
       否则上一轮/轮间压缩的摘要会并进当前轮，或者把 current/last 打乱。 */
    if (isCompactionSummary) {
      /* 摘要的去重身份：正常情况下用 upstream 给的 compactionId；
         拿不到时退回 `event.seq`（**与本文件 usageEventKey 的既有做法一致**，见
         `'compact:' + (compactionId ?? event.seq)`）。为什么不直接跳过空 id：
         那会把一笔真实用量彻底丢掉（费用和用量都少算），而重复计费比漏算更糟但
         两者都有代价 —— 用 seq 兜底能做到"同一事件重复到达只计一次"，
         因为同一事件的 seq 相同、不同事件必然不同。 */
      const rawId = typeof data.compactionId === 'string' ? data.compactionId : ''
      const compactionId = rawId.length > 0
        ? rawId
        : (typeof event.seq === 'number' ? 'seq:' + event.seq : '')
      const counted = Array.isArray(base.countedCompactions) ? base.countedCompactions : []
      // 同一笔压缩只计一次：重放或重复事件不能让费用翻倍
      if (compactionId.length > 0 && counted.includes(compactionId)) return base
      const compactions = typeof base.compactions === 'object' && base.compactions !== null ? base.compactions : {}
      /* 只有 upstream 真的给了 id 时才有 start 映射可查（空 id 的 start 在更早的分支就被丢弃了） */
      const opened = rawId.length > 0 ? compactions[rawId] : undefined
      /* 防旧宿主双计：旧版本可能把同一笔用量既落成 assistant/message 又落成 summary。
         窗口 = compaction/start 到本 summary 之间；四条用量分量完全相同才算同一笔
         （token 数精确到个位，不同请求撞上的概率可以忽略）。 */
      const duplicate = opened !== undefined && calls.some((call) =>
        call.at >= opened.at && call.at <= event.time
        && call.input === one.input && call.cacheRead === one.cacheRead
        && call.cacheWrite === one.cacheWrite && call.output === one.output)
      if (duplicate) return base
      const totals = addCallTotals(base, one)
      /* 摘要用量单独累计一份（与按模型的 models 那份分开）：
         客户端「总计用量」用官方 tokenUsage 投影（不含摘要），需要这一份把摘要补回去，
         才能让「总计用量」与「总计费用」口径一致。老 state 没有这个键，按 0 起算。 */
      const prevSummary = base.summaryParts !== undefined && base.summaryParts !== null
        && typeof base.summaryParts === 'object' ? base.summaryParts : null
      const summaryParts = {
        input: (prevSummary === null ? 0 : Number(prevSummary.input) || 0) + one.input,
        cacheRead: (prevSummary === null ? 0 : Number(prevSummary.cacheRead) || 0) + one.cacheRead,
        cacheWrite: (prevSummary === null ? 0 : Number(prevSummary.cacheWrite) || 0) + one.cacheWrite,
        output: (prevSummary === null ? 0 : Number(prevSummary.output) || 0) + one.output,
      }
      /* 轮归属三条规则：
         ① 映射到数字 turn 且等于当前 turn → 同时进总计与本轮；
         ② 映射到数字 turn 但不等当前轮 → 只进总计；
         ③ 映射为 null（**轮间压缩**，手动 / 自动都是 null）→ 只进总计，
            **并把「本轮」刷新成这一笔**；
            没有映射（日志截断/旧版本）→ 兜底归当前轮，不抛错。

         为什么叫「轮间压缩」而不是「手动压缩」：宿主语义上两者是同一件事 ——
         手动 `/compact` 必须等这一轮回复结束、用户才能输入，所以它**必然**是轮间压缩，
         `compaction/start` 的 turn 就是 null（见 tests/verify-host.js 里「用户手动 /compact：
         轮间压缩（start/summary/end 都带 sourceCommandId，turn=null）」那条夹具）。

         反过来说：**自动压缩**（对话进行中达到阈值时触发）的 turn 是当前轮号，
         所以它根本不会走到这个分支 —— 它由上面的 `belongsToCurrent` 命中、
         **累加进当前轮**（那笔费用属于本轮，用户明确要求过）。

         用户对这一条的原话：「手动压缩的时候，上一轮对话明显已经结束了，此时本轮显示的
         数字依旧是上一轮对话产生的费用，而不是本次手动压缩产生的费用。」 */
      const mappedTurn = opened === undefined ? undefined : opened.turn
      const isInterTurnCompaction = mappedTurn === null
      const belongsToCurrent = mappedTurn === undefined
        ? base.current !== null
        : (mappedTurn !== null && stateTurn !== null && mappedTurn === stateTurn)
      let current = base.current
      if (belongsToCurrent || isInterTurnCompaction) {
        /* belongsToCurrent：并进当前轮（累加）—— 自动压缩走这条；
           isInterTurnCompaction：**替换**（不累加）—— 手动 /compact 走这条，
           它代表"上一轮已结束，现在这笔是本轮"。 */
        const prev = belongsToCurrent && base.current !== null && Array.isArray(base.current.calls)
          ? base.current
          : null
        current = {
          provider,
          model,
          time: event.time,
          input: (prev === null ? 0 : prev.input) + one.input,
          cacheRead: (prev === null ? 0 : prev.cacheRead) + one.cacheRead,
          cacheWrite: (prev === null ? 0 : prev.cacheWrite) + one.cacheWrite,
          output: (prev === null ? 0 : prev.output) + one.output,
          calls: (prev === null ? [] : prev.calls).concat([one]),
        }
      }
      return {
        ...base,
        ...totals,
        current,
        summaryParts,
        countedCompactions: compactionId.length > 0 ? counted.concat([compactionId]) : counted,
      }
    }
    const turn = turnOf(event)
    // 轮次变化就重开本轮汇总：不能假设一定有 turn/start
    const sameTurn = base.current !== null && Array.isArray(base.current.calls)
      && (turn === null || stateTurn === null || turn === stateTurn)
    const prev = sameTurn ? base.current : null
    const callsForTurn = prev === null ? [] : prev.calls
    const turnSummary = {
      provider,
      model,
      time: event.time,
      input: (prev === null ? 0 : prev.input) + one.input,
      cacheRead: (prev === null ? 0 : prev.cacheRead) + one.cacheRead,
      cacheWrite: (prev === null ? 0 : prev.cacheWrite) + one.cacheWrite,
      output: (prev === null ? 0 : prev.output) + one.output,
    }
    const current = { ...turnSummary, calls: callsForTurn.concat([one]) }
    return {
      ...base,
      ...addCallTotals(base, one),
      turn: turn === null ? stateTurn : turn,
      current,
      // 轮次变化时把上一轮结算进 last
      last: prev === null && base.current !== null ? base.current : base.last,
    }
  },
  wire: {
    viewSchema: sessionUsageSchema,
    view: (state) => state,
  },
  // schema 加了 current（本轮累计），提升版本以重建旧状态。
  // 3 → 4：历史缓存里有按旧口径算出来的逐条/本轮用量（未缓存输入少掉一截），
  // 界面上的「本轮」因此与「总计」对不上，提升版本强制从事件日志重放。
  // 4 → 5：旧缓存里缺「会话起标题」那几笔 —— attempt 事件没有 message，取不到型号时
  // 整条投影抛错、该会话的账从此停摆。提升版本强制重放，把这些笔补回账本。
  // 5 → 6：新增 overflow（被 MAX_CALLS 截掉那段的按档累计）。旧缓存里这个字段不存在，
  // 长会话的费用会一直少算截掉的部分，必须重放才能补出来。
  // 6 → 7：compaction/summary 的摘要调用（真实会话里有 4 笔带用量）以前整笔漏掉，
  // 「本轮/总计费用」都比实际少。新增 compactions/countedCompactions 两个字段做归轮与防双计，
  // 旧缓存里没有它们，必须重放才会把这 4 笔补进账本。
  // 7 → 8：新增 summaryParts（压缩摘要的 token 累计），供客户端把它加到「总计用量」上 ——
  // 官方 tokenUsage 投影不含摘要，导致「总计费用」含摘要而「总计用量」不含，同一面板两个口径。
  // 旧缓存没有这个字段，不重放的话历史会话的「总计用量」会永远少那几笔摘要。
  // 同一次 bump 也覆盖「轮间/手动压缩刷新本轮」的新语义（current 的重建规则变了）。
  // 8 → 9：usageCall 新增 provider 并新增 provider-aware overflow，旧调用不能从 model 猜 provider。
  // 9 → 10：session usage 不再固定 feeMultiplier；客户端按当前 non-secret provider 配置动态计价。
  // 10 → 11：删除 `overflowByProvider`（客户端零引用、纯重复计算）；旧缓存多余字段会过不了
  // strict schema，必须重放重建。
  // 11 → 12：overflow 从「按模型」升级为「按 provider+model」聚合（key=provider\0model，值含
  // provider/model）。旧缓存的 model-keyed 桶无法归属 provider，必须重放重建。
  stateVersion: 12,
}

/* -------------------------------------------------------- sessionTimeRange */

const sessionTimeRangeSchema = z.object({
  turns: z.number(),
  since: z.number().nullable(),
  steps: z.number(),
  stepSince: z.number().nullable(),
}).strict()

/**
 * 总用时 = 各轮墙钟时长之和，与官方"本轮总用时"同一口径。
 * 一轮 = turn/start → turn/end，包含轮内各 step 之间的间隙（工具调用、排队等），
 * 所以它必然大于等于各 step 时长之和。
 * 另外单独累加一份 step 之和作兜底，以防某个内核不发 turn 事件。
 */
const sessionTimeRangeProjection = {
  key: 'desktopStatusbarActiveTime',
  stateSchema: sessionTimeRangeSchema,
  init: () => ({ turns: 0, since: null, steps: 0, stepSince: null }),
  apply: (state, event) => {
    if (event.type === 'turn/start') {
      if (state.since !== null) return state
      return { turns: state.turns, since: event.time, steps: state.steps, stepSince: state.stepSince }
    }
    if (event.type === 'turn/end') {
      if (state.since === null) return state
      return {
        turns: state.turns + Math.max(0, event.time - state.since),
        since: null,
        steps: state.steps,
        stepSince: state.stepSince,
      }
    }
    if (event.type === 'step/start') {
      if (state.stepSince !== null) return state
      return { turns: state.turns, since: state.since, steps: state.steps, stepSince: event.time }
    }
    if (event.type === 'step/end') {
      if (state.stepSince === null) return state
      return {
        turns: state.turns,
        since: state.since,
        steps: state.steps + Math.max(0, event.time - state.stepSince),
        stepSince: null,
      }
    }
    return state
  },
  wire: { viewSchema: sessionTimeRangeSchema, view: (state) => state },
  // 字段变了（active → turns + steps），提升版本重建旧状态
  stateVersion: 2,
}

/* ---------------------------------------------------------- sessionTiming */

/**
 * 做「最快/最慢」需要的逐次调用计时。官方 `sessionStats` 只给累计值
 * （ttftMs/ttftSteps、decodeMs/decodeTokens），推不出单次极值，所以在 host 侧
 * 按同一套事件口径自己折一份：`step/start` → 首个 token 分片 → `assistant/message`。
 *
 * 口径按大众定义（不做「数值好看」的人为过滤）：
 *   · **TTFT** = `step/start` → 首个分片（含网络/排队/预填充等待）。极值如实统计所有能算出
 *     ttft 的样本：不设 60 秒上限，108 秒这种真实值就是最慢首字；message stream 兜底、
 *     工具首片也算（首字延迟与输出内容无关）。
 *   · **TPS 的分母按结构性判据选**（不看输出 token 数/速度数值，没有 500 之类阈值）：
 *     **解码窗口可信** = `decode ≥ 300ms` 且 `decode ≥ 15% × request`
 *     （后者挡住"流式时间戳被缓冲、token 末尾一次性灌入"的样本 —— 实测有解码窗口 1.1s
 *     而请求窗口 25s 的样本，1725 t/s 是假值）。
 *     - 有 reasoning 分片且解码可信（DeepSeek/Qwen 这类思考流式可见）→ **解码窗口**
 *       （首个分片 → 消息结束）算标准解码速度，不含首字等待；
 *     - 无 reasoning 分片（GPT 这类隐藏思维链）**或**解码不可信（缓冲）→ **请求窗口**
 *       （`step/start` → 结束，扣工具区间并集）算端到端吞吐：GPT 显示 56-60 这类真实值，
 *       缓冲样本显示用户实际等待下的真实速度。
 *   · 极值与本轮平均同一口径；只保留**测量精度**门槛（不是数值门槛）：
 *     `output > 0`、非纯工具首分片、选定窗口 ≥ 300ms（时间戳分辨率，短窗口会算出几千 t/s）。
 *     不按 token 数、速度上下限、首字上限等任何数值条件剔除真实样本。
 */
const timingMark = z.object({
  /* 首字极值单位是毫秒，速度极值单位是 tokens/秒，看字段名区分 */
  value: z.number(),
  at: z.number(),
  model: z.string(),
}).strict()

const timingStep = z.object({
  turn: z.number(),
  step: z.number(),
  startTime: z.number(),
  firstTokenTime: z.number().nullable(),
  firstTokenTool: z.boolean(),
  reasoning: z.boolean(),
  toolStarts: z.record(z.number()),
  toolIntervals: z.array(z.tuple([z.number(), z.number()])),
}).strict()

const timingViewSchema = z.object({
  samples: z.number().int().nonnegative(),
  fastestTtft: timingMark.nullable(),
  slowestTtft: timingMark.nullable(),
  fastestTps: timingMark.nullable(),
  slowestTps: timingMark.nullable(),
  /* 本轮累计：气泡里"本轮平均首字 / 本轮平均速度"要用（官方投影只有会话累计值） */
  turn: z.number().nullable(),
  turnTtftMs: z.number().nonnegative(),
  turnTtftSamples: z.number().int().nonnegative(),
  turnDecodeMs: z.number().nonnegative(),
  turnDecodeTokens: z.number().nonnegative(),
  /* 全会话累计（换轮不清零）：底栏「综合速度」与子智能体 speed 字段合并用 */
  speedMs: z.number().nonnegative(),
  speedTokens: z.number().nonnegative(),
}).strict()

const sessionTimingSchema = timingViewSchema.extend({ openStep: timingStep.nullable() }).strict()

/**
 * 一个分片携带首 token 时属于哪一类：文本与思考增量算 `text`，工具调用参数算 `tool`。
 * 判定规则与 dsh-llm 的 isTokenDelta 相同，只是多返回一个类别。
 */
function tokenChunkKind(chunk) {
  if (chunk === null || chunk === undefined || typeof chunk !== 'object') return null
  if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') {
    return typeof chunk.text === 'string' && chunk.text.length > 0 ? 'text' : null
  }
  if (chunk.type === 'tool-call-delta') {
    const carries = (typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0) || chunk.name !== undefined
    return carries ? 'tool' : null
  }
  return null
}

/** 打包 run（text-chunks / reasoning-chunks / tool-call-chunks）里第一个非空分片。 */
function packedRunToken(run) {
  const isTool = run.type === 'tool-call-chunks'
  const fragments = isTool ? run.args : run.texts
  if (Array.isArray(fragments) !== true || typeof run.time0 !== 'number') return undefined
  if (isTool && run.name !== undefined) return { time: run.time0, tool: true }
  let time = run.time0
  for (let index = 0; index < fragments.length; index += 1) {
    if (index > 0) {
      const gap = Array.isArray(run.dt) && typeof run.dt[index - 1] === 'number' ? run.dt[index - 1] : 0
      time += gap
    }
    if (fragments[index] !== '') return { time: time, tool: isTool }
  }
  return undefined
}

/** 一次流式回答里首个 token 的时间与类别；紧凑记录与裸分片都认，读不出来返回 undefined。
 *  **口径：首个任意分片（含 reasoning）** —— 这是"用户等多久"的首字延迟基准，不要改。 */
function firstStreamToken(stream) {
  if (Array.isArray(stream) !== true) return undefined
  for (const record of stream) {
    if (record === null || record === undefined || typeof record !== 'object') continue
    if (record.type === 'chunk') {
      const kind = tokenChunkKind(record.chunk)
      if (kind !== null && typeof record.time === 'number') return { time: record.time, tool: kind === 'tool' }
      continue
    }
    /* 实时事件里也可能直接给裸分片 */
    const bareKind = tokenChunkKind(record)
    if (bareKind !== null) {
      return typeof record.time === 'number' ? { time: record.time, tool: bareKind === 'tool' } : undefined
    }
    const packed = packedRunToken(record)
    if (packed !== undefined) return packed
  }
  return undefined
}

/** 该步的流里是否出现**流式思维链**分片：决定 TPS 分母取解码窗口还是请求窗口。 */
function streamHasReasoning(stream) {
  if (Array.isArray(stream) !== true) return false
  for (const record of stream) {
    if (record === null || record === undefined || typeof record !== 'object') continue
    const chunk = record.type === 'chunk' && record.chunk !== null && typeof record.chunk === 'object'
      ? record.chunk
      : record
    if (chunk.type === 'reasoning-delta') {
      if (typeof chunk.text === 'string' && chunk.text.length > 0) return true
      continue
    }
    if (chunk.type === 'reasoning-chunks') return true
    if (chunk.type === 'block-start' && chunk.blockType === 'reasoning') return true
  }
  return false
}

/** 该步上报的输出 token 数；缺字段或非法值返回 null（这一步就不参与速度极值）。 */
function stepOutputTokens(usage) {
  if (usage === null || usage === undefined || typeof usage !== 'object') return null
  const value = usage.outputTokens
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

const pickSmaller = (current, candidate) => (current === null || candidate.value < current.value ? candidate : current)
const pickLarger = (current, candidate) => (current === null || candidate.value > current.value ? candidate : current)

function toolIntervalUnionMs(open, fromTime, endTime) {
  const intervals = open.toolIntervals.slice()
  for (const callId of Object.keys(open.toolStarts)) intervals.push([open.toolStarts[callId], endTime])
  const clipped = intervals
    .map(([start, end]) => [Math.max(fromTime, start), Math.min(endTime, end)])
    .filter(([start, end]) => end > start)
    .sort((a, b) => a[0] - b[0])
  let total = 0
  let from = null
  let to = null
  for (const [start, end] of clipped) {
    if (from === null) {
      from = start
      to = end
    } else if (start <= to) {
      to = Math.max(to, end)
    } else {
      total += to - from
      from = start
      to = end
    }
  }
  return from === null ? 0 : total + to - from
}

/* 测量精度门槛：极值与本轮平均同一套（口径见 sessionTiming 顶部注释）。 */
const TPS_MIN_WINDOW_MS = 300
/* 解码窗口可信度：流式时间戳若被缓冲（token 末尾一次性灌入），解码窗口会远小于请求窗口。
   要求解码窗口至少占请求窗口的 15%，否则时间戳不可用、改走端到端吞吐。 */
const TPS_DECODE_SHARE_MIN = 0.15

const sessionTimingProjection = {
  key: 'desktopStatusbarTiming',
  stateSchema: sessionTimingSchema,
  init: () => ({
    samples: 0,
    fastestTtft: null,
    slowestTtft: null,
    fastestTps: null,
    slowestTps: null,
    turn: null,
    turnTtftMs: 0,
    turnTtftSamples: 0,
    turnDecodeMs: 0,
    turnDecodeTokens: 0,
    speedMs: 0,
    speedTokens: 0,
    openStep: null,
  }),
  apply: (state, event) => {
    if (event.type === 'step/start') {
      const data = event.data === undefined || event.data === null ? {} : event.data
      if (typeof data.turn !== 'number') return state
      /* 换轮就把本轮累计清零：气泡里的"本轮平均…"只算当前这一轮 */
      const turn = data.turn
      const sameTurn = state.turn === turn
      return {
        ...state,
        turn: turn,
        turnTtftMs: sameTurn ? state.turnTtftMs : 0,
        turnTtftSamples: sameTurn ? state.turnTtftSamples : 0,
        turnDecodeMs: sameTurn ? state.turnDecodeMs : 0,
        turnDecodeTokens: sameTurn ? state.turnDecodeTokens : 0,
        openStep: {
          turn: data.turn, step: data.step, startTime: event.time,
          firstTokenTime: null, firstTokenTool: false, reasoning: false,
          toolStarts: {}, toolIntervals: [],
        },
      }
    }
    if (event.type === 'assistant/attempt') {
      const open = state.openStep
      if (open === null || open.turn !== event.data.turn || open.step !== event.data.step) return state
      const reasoning = open.reasoning === true || streamHasReasoning(event.data.stream)
      const first = firstStreamToken(event.data.stream)
      const missingFirst = open.firstTokenTime === null && first !== undefined
      if (missingFirst !== true && reasoning === open.reasoning) return state
      return {
        ...state,
        openStep: {
          ...open,
          reasoning,
          firstTokenTime: missingFirst === true ? first.time : open.firstTokenTime,
          firstTokenTool: missingFirst === true ? first.tool === true : open.firstTokenTool,
        },
      }
    }
    if (event.type === 'tool/call') {
      const open = state.openStep
      const data = event.data === undefined || event.data === null ? {} : event.data
      if (open === null || open.turn !== data.turn || open.step !== data.step
        || typeof data.callId !== 'string' || data.callId.length === 0) return state
      return {
        ...state,
        openStep: { ...open, toolStarts: { ...open.toolStarts, [data.callId]: event.time } },
      }
    }
    if (event.type === 'tool/result') {
      const open = state.openStep
      const data = event.data === undefined || event.data === null ? {} : event.data
      const message = data.message !== null && data.message !== undefined && typeof data.message === 'object' ? data.message : null
      const source = message !== null && message.source !== null && message.source !== undefined ? message.source : null
      const callId = message !== null && typeof message.toolCallId === 'string'
        ? message.toolCallId
        : source !== null && typeof source.callId === 'string' ? source.callId : ''
      if (open === null || open.turn !== data.turn || open.step !== data.step
        || callId.length === 0 || typeof open.toolStarts[callId] !== 'number') return state
      const toolStarts = { ...open.toolStarts }
      const start = toolStarts[callId]
      delete toolStarts[callId]
      return {
        ...state,
        openStep: {
          ...open,
          toolStarts,
          toolIntervals: [...open.toolIntervals, [start, Math.max(start, event.time)]],
        },
      }
    }
    if (event.type === 'assistant/message') {
      const open = state.openStep
      if (open === null || open.turn !== event.data.turn || open.step !== event.data.step) return state
      const fromAttempt = open.firstTokenTime !== null
      const fromStream = fromAttempt ? undefined : firstStreamToken(event.data.stream)
      const first = fromAttempt
        ? { time: open.firstTokenTime, tool: open.firstTokenTool === true }
        : fromStream
      const next = { ...state, openStep: null }
      if (first === undefined) return next
      const source = event.data.message === null || event.data.message === undefined ? null : event.data.message.source
      const model = source !== null && source !== undefined && typeof source.model === 'string' ? source.model : ''
      const ttft = Math.max(0, first.time - open.startTime)
      next.samples = state.samples + 1
      /* 首字极值如实统计所有能算出 ttft 的样本：含 message stream 兜底、含工具首片、含异常慢请求。
         不做「数值好看」的过滤 —— 只保留一条测量可信度：output>0 与非工具首片是 TPS 的门槛，
         首字本身只要首 token 时间可得就是真实值。 */
      next.fastestTtft = pickSmaller(state.fastestTtft, { value: ttft, at: event.time, model })
      next.slowestTtft = pickLarger(state.slowestTtft, { value: ttft, at: event.time, model })
      next.turnTtftMs = state.turnTtftMs + ttft
      next.turnTtftSamples = state.turnTtftSamples + 1
      const output = stepOutputTokens(event.data.usage)
      if (output !== null && output > 0 && first.tool !== true) {
        /* 窗口净时长：先按窗口起点裁剪工具区间，再扣并集。 */
        const windowMs = (from) => Math.max(0, event.time - from - toolIntervalUnionMs(open, from, event.time))
        const decodeMs = windowMs(first.time)
        const requestMs = windowMs(open.startTime)
        /* **结构性判据选分母**（不看输出 token 数/速度数值，没有 500 阈值）：
           解码窗口可信 = 够长（≥300ms）**且**流式确实占了请求的显著一段（≥15%）。
           · 有 reasoning 且解码可信 → 标准解码 TPS（DeepSeek/Qwen 思考流式可见）；
           · 无 reasoning（GPT 这类隐藏思维链）或解码不可信（时间戳被缓冲、token 末尾一次性
             灌入）→ 端到端吞吐 output / 请求窗口，显示用户实际等待下的真实速度。 */
        const reasoning = open.reasoning === true || streamHasReasoning(event.data.stream)
        const decodeTrusted = decodeMs >= TPS_MIN_WINDOW_MS && decodeMs >= TPS_DECODE_SHARE_MIN * requestMs
        const measuredMs = reasoning === true && decodeTrusted === true ? decodeMs : requestMs
        const speedValue = measuredMs > 0 ? output / (measuredMs / 1000) : Infinity
        /* 只保留测量精度门槛：选定窗口过短时时间戳分辨率不够（极值与本轮平均共用）。 */
        if (measuredMs >= TPS_MIN_WINDOW_MS) {
          const speed = { value: speedValue, at: event.time, model }
          next.fastestTps = pickLarger(state.fastestTps, speed)
          next.slowestTps = pickSmaller(state.slowestTps, speed)
          next.turnDecodeMs = state.turnDecodeMs + measuredMs
          next.turnDecodeTokens = state.turnDecodeTokens + output
          /* 与「本轮」同一批有效样本；换轮只清本轮字段，全会话累计跨轮保留 */
          next.speedMs = state.speedMs + measuredMs
          next.speedTokens = state.speedTokens + output
        }
      }
      return next
    }
    if (event.type === 'step/end' || event.type === 'turn/end') {
      /* 取消或失败的步骤不会组装 message，边界要清掉，免得下一个 step 认错起点 */
      return state.openStep === null ? state : { ...state, openStep: null }
    }
    return state
  },
  wire: {
    viewSchema: timingViewSchema,
    view: (state) => ({
      samples: state.samples,
      fastestTtft: state.fastestTtft,
      slowestTtft: state.slowestTtft,
      fastestTps: state.fastestTps,
      slowestTps: state.slowestTps,
      turn: state.turn,
      turnTtftMs: state.turnTtftMs,
      turnTtftSamples: state.turnTtftSamples,
      turnDecodeMs: state.turnDecodeMs,
      turnDecodeTokens: state.turnDecodeTokens,
      speedMs: state.speedMs,
      speedTokens: state.speedTokens,
    }),
  },
  stateVersion: 7,
}

/* ---------------------------------------------------------------- 余额查询 */

/* 余额接口的超时。客户端每 60 秒轮询一次余额，**慢端口要等到下一次轮询前都收得到**：
   以前是 10 秒就 AbortSignal 掐断，上游其实已经算出余额、这边已经判成失败，
   界面只能显示 ¥-（用户实测的原始症状）。放宽到 55 秒而不是 60 秒 —— 60 秒与轮询
   周期完全相等，最坏情况会出现「上一轮还没超时、下一轮已经发出」的两条并行请求；
   55 秒留出 5 秒余量，保证这一轮在下一轮发车前收尾。再短就只是白白把"慢"算成"错"。 */
const BALANCE_FETCH_TIMEOUT_MS = 55000

/* Magpie 网关额度查询：走本机回环，读的是网关内存里的探测结果，8 秒足够。
   端口可由 MAGPIE_URL / MAGPIE_BASE_URL 覆盖，默认 3425（与 dsh-magpie-quota 一致）。
   注意这与上面的 55 秒完全无关：那是外部公网余额接口的超时，这里是本机。 */
const MAGPIE_FETCH_TIMEOUT_MS = 8000

/* 不缓存余额：每次请求都问一次官方账号服务，和设置页「账号与余额」打开时的取值节奏一致。
 * 之前这里是 60 秒缓存，叠上客户端 60 秒轮询，底栏最坏会落后近两分钟。 */

/* 诊断：account 服务的探测结论，随 /api/balance 一起返回（客户端不读它，只用来查为什么回退）。 */
let accountProbeNote = '未探测'

/** 把异常压成一行可读文本。 */
function probeDetail(error) {
  if (error === null || error === undefined) return 'unknown'
  if (typeof error.message === 'string' && error.message.length > 0) return error.message
  return String(error)
}

/**
 * 余额数字对齐官方设置页的显示规则：向下截断到分（不是四舍五入），千分位分组。
 * 官方那套是 `value.round(2, Big.roundDown).toFixed(2)`，这里改用字符串截断，避免浮点误差。
 * 例：0.906619 → "0.90"、0.9984342400000000 → "0.99"、0 → "0.00"。
 */
function formatBalanceAmount(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '0.00'
  const text = Math.abs(n).toFixed(8)
  const dot = text.indexOf('.')
  const whole = dot < 0 ? text : text.slice(0, dot)
  const cents = dot < 0 ? '00' : text.slice(dot + 1, dot + 3)
  return (n < 0 ? '-' : '') + whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '.' + cents
}

/** 最近一次由底栏上报的会话模型（设置页是全局槽，读不到会话投影，只能这么拿）。 */
let activeModel = { provider: null, model: null, at: 0 }

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    connection: 'close',
  })
  res.end(text)
}

/* 写请求来源校验：没有 Origin 的命令行/宿主调用放行；带 Origin 的 POST 必须与监听器权威 origin 完全同源。 */
function isCrossSiteWrite(req, ctx) {
  if (req === null || req === undefined || req.method !== 'POST') return false
  const headers = req.headers
  if (headers === null || headers === undefined || typeof headers !== 'object') return false
  if (Object.prototype.hasOwnProperty.call(headers, 'origin') !== true) return false
  const raw = headers.origin
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.trim().toLowerCase() === 'null') return true
  try {
    const server = ctx === null || ctx === undefined ? null : ctx.webServer
    if (server === null || server === undefined || typeof server.getOrigin !== 'function') return true
    const requestOrigin = new URL(raw.trim()).origin
    const listenerOrigin = new URL(server.getOrigin()).origin
    return requestOrigin !== listenerOrigin
  } catch (error) {
    return true
  }
}

/* GET relay-balance-config 会返回明文 token/userId，虽然只读，却是"秘密读取口"，
   只允许真正本机回环访问（不做反代/自定义主机名兼容，避免监听非回环地址时被远端读走）：
   - Host（HTTP/2 用 `:authority`）必须是 localhost / ::1 / 127.*；
   - 带 Origin 的必须是回环来源；
   - TCP 对端地址（req.socket.remoteAddress）必须是回环，挡掉经代理/隧道转发来的请求；
   - 浏览器明确标记 cross-site / same-site 的读取一律拒绝。 */
const LOOPBACK_HOST_IPV4 = /^127(?:\.\d{1,3}){3}$/

function isLoopbackIpv4(value) {
  const text = String(value || '').trim().toLowerCase()
  if (LOOPBACK_HOST_IPV4.test(text) !== true) return false
  const parts = text.split('.')
  return parts.every((part, index) => index === 0 || Number(part) <= 255)
}

function stripHostPort(host) {
  let value = String(host || '').trim().toLowerCase()
  if (value.startsWith('[') === true) {
    const close = value.indexOf(']')
    if (close === -1) return value
    const suffix = value.slice(close + 1)
    if (suffix.length !== 0 && /^:\d+$/.test(suffix) !== true) return value
    return value.slice(1, close)
  }
  const firstColon = value.indexOf(':')
  if (firstColon !== -1 && firstColon === value.lastIndexOf(':')) {
    const port = value.slice(firstColon + 1)
    if (/^\d+$/.test(port) === true) value = value.slice(0, firstColon)
  }
  return value
}

function isLoopbackHostName(host) {
  const value = stripHostPort(host)
  if (value === 'localhost' || value === '::1') return true
  return isLoopbackIpv4(value)
}

function isLocalRequestHost(host, ctx, authority) {
  return isLoopbackHostName(host || authority || '')
}

function isLocalOriginHeader(origin, ctx) {
  const value = String(origin === null || origin === undefined ? '' : origin).trim()
  if (value.length === 0) return true
  try {
    return isLoopbackHostName(new URL(value).host)
  } catch (error) {
    return false
  }
}

function isLoopbackAddress(address) {
  let value = String(address === null || address === undefined ? '' : address).trim().toLowerCase()
  if (value.startsWith('[') === true && value.endsWith(']') === true) value = value.slice(1, -1)
  if (value === '::1') return true
  if (value.startsWith('::ffff:') === true) return isLoopbackIpv4(value.slice('::ffff:'.length))
  return isLoopbackIpv4(value)
}

function isCrossSiteFetchSite(value) {
  const text = String(value || '').trim().toLowerCase()
  return text === 'cross-site' || text === 'same-site'
}

/**
 * 本机来源校验：只允许真的从本机回环发起的请求。
 * GET relay-balance-config 会回明文 token/userId，POST 保存也涉及凭据，两者共用这一套。
 */
function isLocalSourceRequest(req, ctx) {
  if (req === null || req === undefined) return false
  const headers = req.headers === null || req.headers === undefined ? {} : req.headers
  /* 先看 TCP 对端：remoteAddress 不是回环说明请求是经代理/隧道转发来的，Host 再像本机也不放行。 */
  const remoteAddress = req.socket === null || req.socket === undefined ? '' : req.socket.remoteAddress
  if (isLoopbackAddress(remoteAddress) !== true) return false
  const requestHost = String(headers.host || '')
  if (isLocalRequestHost(requestHost, ctx, headers[':authority']) !== true) return false
  const originHeader = headers.origin
  if (originHeader !== undefined && isLocalOriginHeader(originHeader, ctx) !== true) return false
  const fetchSite = headers['sec-fetch-site']
  if (fetchSite !== undefined && isCrossSiteFetchSite(fetchSite) === true) return false
  return true
}

/* 请求体上限。原先统一 4KB，但**价格库会随模型数增长**：实测一条模型约 186 字节，
   24 个模型就超过 4096 → 请求被直接断开，客户端 fetch 抛错又被 `.catch(() => {})` 吞掉，
   于是「设置页改的单价只对底栏生效、活跃总览恒用旧价」而且毫无提示（实测缺陷）。
   这里的接口只服务本机、只收本插件自己的小 JSON，放宽到 256KB 足够且没有实际风险。 */
const JSON_BODY_LIMIT = 256 * 1024

/**
 * 读一小段 JSON 请求体。
 *
 * 收的是**原始 Buffer**，最后一次性解码：以前写 `raw += chunk`，每个 chunk 各自跑一次
 * `toString('utf8')`，一个汉字的 3 个字节被切在两个 chunk 里时两半都变成 U+FFFD ——
 * 实测中文模型名被污染成 `���定义模型`，接口照样回 `ok:true`，之后查价永远匹配不上。
 * 上限也按**字节数**判（`raw.length` 是字符数，一个汉字只算 1，拿它当字节数会让
 * 256KB 的上限实际放到 768KB）。
 *
 * @returns {Promise<object|null>} 解析失败或超限返回 null
 */
function readJsonBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let settled = false
    let overLimit = false
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      if (overLimit === true) return
      /* 非 Buffer 的 chunk（测试里的字符串）也按同一语义折成字节数 */
      const buf = Buffer.isBuffer(chunk) === true ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buf.length
      if (size > JSON_BODY_LIMIT) {
        overLimit = true
        /* 先记下超限，再断开。**不要**在 destroy 之后写响应（socket 已销毁，写不进去）。 */
        chunks.length = 0
        req.destroy()
        finish(null)
        return
      }
      chunks.push(buf)
    })
    req.on('end', () => {
      if (overLimit === true) return
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        finish(parsed !== null && typeof parsed === 'object' ? parsed : null)
      } catch (error) {
        finish(null)
      }
    })
    req.on('error', () => finish(null))
  })
}

const RELAY_CONFIG_VERSION = 2
const RELAY_SECRET_REF_PREFIX = 'DSH_DESKTOP_STATUSBAR_RELAY_'
const RELAY_RESPONSE_LIMIT = 64 * 1024
const RELAY_HEADER_LIMIT = 16
let relayConfigWriteSeq = 0
let relayFeeConfigCache
let relayFeeConfigCachePath = null
/* Process-local serialization only; relay config writes assume a single Host writer (no cross-process lock). */
let relayConfigWriteTail = Promise.resolve()

function relayConfigPath() {
  return join(dshHome(), 'dsh-status-bar', 'relay-balance.json')
}

function relaySecretRef(channelKey) {
  return RELAY_SECRET_REF_PREFIX + createHash('sha256').update(channelKey).digest('hex')
}

function relayHeaderNameValid(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 128
    && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)
    && !/^(host|content-length|connection|transfer-encoding|upgrade|cookie|set-cookie|proxy-.*)$/i.test(name)
}

function relayPathSegments(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 256) return null
  let text = path.trim()
  if (text.startsWith('$')) text = text.slice(1)
  if (text.length > 0 && text[0] !== '.' && text[0] !== '[') text = '.' + text
  const segments = []
  let at = 0
  const token = /^(?:\.([A-Za-z_$][A-Za-z0-9_$-]*)|\[(0|[1-9][0-9]{0,5})\])/
  while (at < text.length) {
    const match = token.exec(text.slice(at))
    if (match === null) return null
    const segment = match[1] === undefined ? Number(match[2]) : match[1]
    if (typeof segment === 'string' && ['__proto__', 'prototype', 'constructor'].includes(segment)) return null
    segments.push(segment)
    at += match[0].length
  }
  return segments
}

function relayValueAt(data, segments) {
  let value = data
  for (const segment of segments) {
    if (value === null || value === undefined || typeof value !== 'object' || !(segment in value)) return undefined
    value = value[segment]
  }
  return value
}

function sanitizeRelayEndpoint(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048 || value.trim() !== value) return null
  let parsed
  try {
    parsed = new URL(value)
  } catch (error) {
    return null
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
    || parsed.username.length > 0 || parsed.password.length > 0 || parsed.hash.length > 0 || parsed.search.length > 0
    || parsed.hostname.length === 0) return null
  /* User-configured localhost/LAN endpoints are allowed; redirects are disabled on fetch. */
  return parsed.toString()
}


function relayChannelKeyValid(channelKey) {
  return typeof channelKey === 'string' && channelKey.length > 0 && channelKey.length <= 128
    && channelKey.trim() === channelKey && !/[\r\n\0]/.test(channelKey)
}

function relayIsMagpie(channelKey) {
  return channelKey.toLowerCase().includes('magpie')
}

function relayFeeMultiplierValid(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1000
}

/* 余额换算除数：上游可能按最小单位返回（如 500000 = ¥1），除以它再格式化。 */
function relayBalanceDivisorValid(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 1e12
}

/* 通用中转站解析方式（探测端点种类）。持久化到平台档案，是因为 credits 的余额是
   “total_credits - total_usage” 的减法，无法用单个 balancePath + 除数表达；第二次查询要按
   同一个 kind 用 parseGenericRelayBalance 重算，才能保住余额正确。 */
function genericRelayKindValid(value) {
  return value === 'usage' || value === 'user-self' || value === 'credit-grants' || value === 'credits'
}

function relaySettings(body, previous, headerNames) {
  const source = body !== null && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const prior = previous !== null && typeof previous === 'object' ? previous : {}
  const channelKey = source.channelKey === undefined ? prior.channelKey : source.channelKey
  const endpointValue = source.endpoint === undefined ? prior.endpoint : source.endpoint
  /* endpoint 允许空串：平台可以只按倍率计费，或等首次查询自动探测；只有非空才做 URL 校验。 */
  const endpoint = endpointValue === '' ? '' : sanitizeRelayEndpoint(endpointValue)
  const tokenHeader = source.tokenHeader === undefined
    ? (prior.tokenHeader === undefined ? 'authorization' : prior.tokenHeader)
    : source.tokenHeader
  const userIdHeader = source.userIdHeader === undefined
    ? (prior.userIdHeader === undefined ? 'x-user-id' : prior.userIdHeader)
    : source.userIdHeader
  const tokenPrefix = source.tokenPrefix === undefined
    ? (prior.tokenPrefix === undefined ? 'Bearer ' : prior.tokenPrefix)
    : source.tokenPrefix
  const balancePath = source.balancePath === undefined
    ? (prior.balancePath === undefined ? '$.balance' : prior.balancePath)
    : source.balancePath
  const currency = source.currency === undefined
    ? (prior.currency === undefined ? 'CNY' : prior.currency)
    : source.currency
  const feeMultiplier = source.feeMultiplier === undefined
    ? (prior.feeMultiplier === undefined ? 1 : prior.feeMultiplier)
    : source.feeMultiplier
  const balanceDivisor = source.balanceDivisor ?? prior.balanceDivisor ?? 1
  /* balanceKind 只由“空地址探测命中 credits 这类无法用 balancePath 表达的余额”时写入。
     用户一旦真正改动余额接口地址或解析字段（endpoint / balancePath / balanceDivisor 的值变了），
     旧标记就失效，必须清除；只改 token / userId / 倍率等无关字段则保留。
     注意：读取既有档案时 previous 为 null，不能把“和空 prior 比都算变化”而误清。 */
  let balanceKind = source.balanceKind === undefined ? prior.balanceKind : source.balanceKind
  const previousChannel = previous !== null && typeof previous === 'object' ? previous : null
  if (previousChannel !== null && source.balanceKind === undefined) {
    const priorEndpoint = previousChannel.endpoint === undefined ? '' : previousChannel.endpoint
    const priorBalancePath = previousChannel.balancePath === undefined ? '$.balance' : previousChannel.balancePath
    const priorBalanceDivisor = previousChannel.balanceDivisor === undefined ? 1 : previousChannel.balanceDivisor
    const parseChanged = (source.endpoint !== undefined && endpoint !== priorEndpoint)
      || (source.balancePath !== undefined && balancePath !== priorBalancePath)
      || (source.balanceDivisor !== undefined && balanceDivisor !== priorBalanceDivisor)
    if (parseChanged) balanceKind = undefined
  }
  const names = headerNames === undefined ? prior.headerNames : headerNames
  const segments = relayPathSegments(balancePath)
  if (!relayChannelKeyValid(channelKey) || relayIsMagpie(channelKey) || endpoint === null
    || !relayHeaderNameValid(tokenHeader) || !relayHeaderNameValid(userIdHeader)
    || tokenHeader.toLowerCase() === userIdHeader.toLowerCase()
    || typeof tokenPrefix !== 'string' || tokenPrefix.length > 64 || /[\r\n\0]/.test(tokenPrefix)
    || segments === null || typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)
    || !relayFeeMultiplierValid(feeMultiplier)
    || !relayBalanceDivisorValid(balanceDivisor)
    || (balanceKind !== undefined && !genericRelayKindValid(balanceKind))
    || !Array.isArray(names) || names.length > RELAY_HEADER_LIMIT) return null
  const seen = new Set()
  for (const name of names) {
    if (!relayHeaderNameValid(name)) return null
    const lower = name.toLowerCase()
    if (seen.has(lower) || lower === tokenHeader.toLowerCase() || lower === userIdHeader.toLowerCase()) return null
    seen.add(lower)
  }
  return {
    channelKey,
    endpoint,
    tokenHeader,
    userIdHeader,
    tokenPrefix,
    balancePath,
    currency,
    feeMultiplier,
    balanceDivisor,
    ...(balanceKind === undefined ? {} : { balanceKind: balanceKind }),
    headerNames: names.slice(),
  }
}

function readRelayConfig() {
  let raw
  try {
    raw = JSON.parse(readFileSync(relayConfigPath(), 'utf8'))
  } catch (error) {
    if (error !== null && error.code === 'ENOENT') return { version: RELAY_CONFIG_VERSION, channels: [] }
    return null
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)
    || raw.version !== RELAY_CONFIG_VERSION || !Array.isArray(raw.channels)
    || Object.keys(raw).some((key) => key !== 'version' && key !== 'channels')) return null
  const channels = []
  const channelKeys = new Set()
  let hasMagpie = false
  const configKeys = new Set([
    'channelKey', 'endpoint', 'tokenHeader', 'userIdHeader', 'tokenPrefix',
    'balancePath', 'currency', 'feeMultiplier', 'balanceDivisor', 'balanceKind', 'headerNames',
  ])
  for (const item of raw.channels) {
    if (item === null || typeof item !== 'object' || Array.isArray(item)
      || !relayChannelKeyValid(item.channelKey)) return null
    if (channelKeys.has(item.channelKey)) return null
    channelKeys.add(item.channelKey)
    if (relayIsMagpie(item.channelKey)) {
      if (hasMagpie === true || !relayFeeMultiplierValid(item.feeMultiplier)
        || Object.keys(item).some((key) => key !== 'channelKey' && key !== 'feeMultiplier')) return null
      hasMagpie = true
      channels.push({ channelKey: item.channelKey, feeMultiplier: item.feeMultiplier })
      continue
    }
    if (Object.keys(item).some((key) => !configKeys.has(key))) return null
    const config = relaySettings(item, null, item.headerNames)
    if (config === null) return null
    channels.push(config)
  }
  return { version: RELAY_CONFIG_VERSION, channels }
}

function relayFeeConfig() {
  const currentPath = relayConfigPath()
  if (relayFeeConfigCache === undefined || relayFeeConfigCachePath !== currentPath) {
    relayFeeConfigCache = readRelayConfig()
    relayFeeConfigCachePath = currentPath
  }
  return relayFeeConfigCache
}

function relayFeeMultiplierFromConfig(provider, config) {
  if (typeof provider !== 'string' || provider.length === 0 || config === null) return 1
  const channel = config.channels.find((one) => one.channelKey === provider)
  return channel !== undefined && relayFeeMultiplierValid(channel.feeMultiplier) ? channel.feeMultiplier : 1
}

function relayFeeMultiplierForProvider(provider) {
  return relayFeeMultiplierFromConfig(provider, relayFeeConfig())
}

/* ------------------------------------------------ provider+model 平台倍率隔离 */
/* 客户端上报的脱敏平台倍率快照：{ 平台名: { 价格库模型键: 倍率 } }。只由 relayPlatforms
   派生，绝不含 endpoint/token/userId。null = 还没收到过快照（旧客户端），此时保留旧的
   「价格条目 feeMultiplier」路径以兼容旧配置；收到后即只按 provider+model 计价。
   快照同时落盘（platform-fees.json）：手动 rebuild-from-logs 也要按这份快照计价；
   不持久化的话，重启后用户手动重建会看不到平台倍率。 */
const PLATFORM_FEES_SNAPSHOT_VERSION = 1
const PLATFORM_FEES_SNAPSHOT_NAME = 'platform-fees.json'

function platformFeesSnapshotPath() {
  return join(dshHome(), 'dsh-status-bar', PLATFORM_FEES_SNAPSHOT_NAME)
}

/** 读上次落盘的 platformFees 快照；没有/坏了/形状不对返回 null（视为从未收到）。 */
function readPlatformFeesSnapshot() {
  const parsed = readJsonObjectFile(platformFeesSnapshotPath())
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  /* 只认当前格式；顺手兼容早期直接存裸对象的情况（字段形状由 sanitizePlatformFees 再验一遍）。 */
  const raw = parsed.fees !== undefined ? parsed.fees : parsed
  const fees = sanitizePlatformFees(raw)
  return fees === null ? null : fees
}

function writePlatformFeesSnapshot(fees) {
  const target = platformFeesSnapshotPath()
  const temp = target + '.tmp'
  try {
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(temp, JSON.stringify({ version: PLATFORM_FEES_SNAPSHOT_VERSION, fees: fees }), 'utf8')
    renameSync(temp, target)
  } catch (error) {
    /* 快照只是启动预扫的加速/提前条件：写不进去不能影响当前这次价格上报。 */
    try { unlinkSync(temp) } catch (nested) { /* best effort */ }
    logLedgerNote('platform-fees: 快照写盘失败（' + target + '）：'
      + String(error !== null && error !== undefined && typeof error.message === 'string' ? error.message : error))
  }
}

/** 价格库落盘失败时把 platformFees 快照恢复成上一份（null = 原本没有快照）。 */
function restorePlatformFeesSnapshot(fees) {
  try {
    if (fees === null || fees === undefined) {
      unlinkSync(platformFeesSnapshotPath())
      return
    }
    writePlatformFeesSnapshot(fees)
  } catch (error) {
    /* 快照恢复失败不改变价格库回滚语义 */
  }
}

let clientPlatformFees = readPlatformFeesSnapshot()
/* 每个会话最近一次从 /v1/magpie/route 读到的当前档位（tier 名 + description）。
   记账时按会话取用；没有记录 = 未知 → 倍率 1，不按模型名猜。 */
const magpieSessionTiers = new Map()
const MAGPIE_SESSION_TIER_LIMIT = 200

function noteMagpieSessionTier(session, tier, description) {
  const id = typeof session === 'string' ? session.trim() : ''
  if (id.length === 0 || id.length > 200) return
  const tierText = typeof tier === 'string' ? tier.trim() : ''
  const descriptionText = typeof description === 'string' ? description.trim() : ''
  /* 先删再插，让 Map 的插入序就是最近使用序（超限时淘汰最久没更新的会话） */
  magpieSessionTiers.delete(id)
  if (tierText.length === 0 && descriptionText.length === 0) return
  magpieSessionTiers.set(id, {
    tier: tierText.length > 0 ? tierText : null,
    description: descriptionText.length > 0 ? descriptionText : null,
  })
  while (magpieSessionTiers.size > MAGPIE_SESSION_TIER_LIMIT) {
    const oldest = magpieSessionTiers.keys().next()
    if (oldest.done === true) break
    magpieSessionTiers.delete(oldest.value)
  }
}

function magpieSessionTierFor(session) {
  if (typeof session !== 'string' || session.length === 0) return null
  const found = magpieSessionTiers.get(session)
  return found === undefined ? null : found
}

/** 从 /v1/magpie/route 响应里取当前档位；形状与 /api/magpie-tier 原来的解析保持一致。 */
function magpieTierFromRoute(routeJson) {
  const value = routeJson !== null && typeof routeJson === 'object'
    && routeJson.route !== null && typeof routeJson.route === 'object' ? routeJson.route : null
  const tier = pickStringField(value, ['tier'])
  const description = pickStringField(value, ['tierDescription'])
  return {
    tier: tier !== null ? tier : pickStringField(value, ['serviceTier']),
    description: description !== null ? description : pickStringField(value, ['service_tier']),
  }
}

/**
 * Magpie 保留路由判定（与客户端 `isReservedMagpieProvider` 逐字对齐）：
 * 只认 `magpie` / `remote-magpie` 本身及其 `-`、`_`、`/` 后缀形态，大小写不敏感、先 trim。
 * 不能用 relayIsMagpie 的“包含 magpie”子串判定 —— 那会把 `foo-magpie` 误判成 Magpie，
 * 客户端却按普通 provider 处理，两侧金额再次分裂。
 */
function isReservedMagpieProvider(name) {
  const text = typeof name === 'string' ? name.trim().toLowerCase() : ''
  if (text.length === 0) return false
  return /^(?:remote-)?magpie(?:[-_/].*)?$/.test(text)
}

/** Magpie 保留路由：这些 provider 永远不匹配用户第三方平台倍率。 */
function isReservedMagpieRoute(name) {
  return isReservedMagpieProvider(name)
}

/** 平台名归一：orbi / orbis 视为同一平台；其余小写去空白。 */
function normalizePlatformName(name) {
  const text = typeof name === 'string' ? name.trim().toLowerCase() : ''
  return text === 'orbi' || text === 'orbis' ? 'orbi' : text
}

/** 从一段描述里取「Nx / N×」的倍率；取不到返回 null。与客户端 `feeFromDescription` 同口径（只要求有限正数）。 */
function parseTierMultiplier(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const m = /([0-9]+(?:\.[0-9]+)?)\s*[x×]/i.exec(text)
  if (m === null) return null
  const value = Number(m[1])
  return Number.isFinite(value) && value > 0 ? value : null
}

/**
 * Magpie 服务档位倍率（纯函数，可单测）——与客户端 `magpieServiceMultiplier` 采用同一口径：
 *   ① 只有 provider 命中 Magpie 保留路由（`isReservedMagpieProvider`，与客户端逐字一致）才生效；
 *   ② 显式 description 里写出的 `Nx` 最优先；
 *   ③ 只有 tier 明确为 `priority` 才查客户端同一张模型尾名表（未列出的模型 → 1）；
 *   ④ 其余档位（含未知/空）一律返回 1 —— 不查 `/v1/models` metadata、不按模型名猜。
 * 模型前缀 `remote-magpie/` 只影响 Host 用哪套模型价（tokenCost 的归属分支），
 * 不再影响档位倍率：provider 为空时客户端档位倍率是 1，Host 这里也必须是 1。
 */
function magpieTierMultiplier(provider, model, description, tierName) {
  if (isReservedMagpieProvider(provider) !== true) return 1
  const explicit = parseTierMultiplier(description)
  if (explicit !== null) return explicit
  const normalized = typeof tierName === 'string' ? tierName.trim().toLowerCase() : ''
  if (normalized !== 'priority') return 1
  const tail = compactModelName(model)
  if (tail === 'gpt62sol') return 2
  if (tail === 'gpt61sol' || tail === 'gpt6luna') return 1.5
  return 1
}

/** 在平台倍率表里找这个模型对应的键（先精确，再走价格库键匹配，最后宽容紧凑匹配）。 */
function platformFeeModelKey(fees, model) {
  if (typeof model !== 'string' || model.length === 0) return null
  if (Object.prototype.hasOwnProperty.call(fees, model)) return model
  const bookKey = pickPriceKey(activePriceBook(), model)
  if (bookKey !== null && Object.prototype.hasOwnProperty.call(fees, bookKey)) return bookKey
  const compact = compactModelName(model)
  if (compact.length > 0) {
    for (const key of Object.keys(fees)) {
      if (compactModelName(key) === compact) return key
    }
  }
  return null
}

/**
 * provider + model → 平台倍率（新口径）。返回 null 表示：还没收到 platformFees 快照（走旧路径）；
 * provider 为空 / Magpie 保留路由 / WorkBuddy 类 / 匹配不到唯一平台 / 平台里没有这个模型。
 * 只有唯一命中一个平台且该平台为这个模型配了倍率才返回数字。
 */
function platformFeeMultiplier(provider, model) {
  if (clientPlatformFees === null) return null
  if (typeof provider !== 'string' || provider.trim().length === 0) return null
  if (isReservedMagpieRoute(provider)) return null
  if (/workbuddy|codebuddy|qoder/i.test(provider)) return null
  const wanted = normalizePlatformName(provider)
  if (wanted.length === 0) return null
  /* 精确唯一优先：provider 名里包含另一个平台名（alpha / alpha-pro）时，
     不能把两边都算成候选 —— 否则 alpha-pro 会因为 alpha 是它的子串而变成歧义。 */
  const exact = []
  const contains = []
  for (const name of Object.keys(clientPlatformFees)) {
    const norm = normalizePlatformName(name)
    if (norm.length === 0) continue
    if (norm === wanted) exact.push(name)
    else if (wanted.includes(norm)) contains.push(name)
  }
  const matches = exact.length > 0 ? exact : contains
  if (matches.length !== 1) return null
  const fees = clientPlatformFees[matches[0]]
  if (fees === null || typeof fees !== 'object') return null
  const key = platformFeeModelKey(fees, model)
  if (key === null) return null
  const value = fees[key]
  return relayFeeMultiplierValid(value) ? value : null
}

/** 校验并清洗客户端上报的 platformFees 快照；非对象返回 null。 */
function sanitizePlatformFees(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object' || Array.isArray(raw)) return null
  const out = {}
  for (const name of Object.keys(raw)) {
    if (typeof name !== 'string' || name.length === 0 || name.length > 128) continue
    const rows = raw[name]
    if (rows === null || typeof rows !== 'object' || Array.isArray(rows)) continue
    const fees = {}
    let any = false
    for (const key of Object.keys(rows)) {
      if (typeof key !== 'string' || key.length === 0) continue
      if (relayFeeMultiplierValid(rows[key]) !== true) continue
      defineBookEntry(fees, key, rows[key])
      any = true
    }
    if (any === true) defineBookEntry(out, name, fees)
  }
  return out
}

/** 平台倍率快照的稳定指纹（变化即重新结算欠账）。 */
function platformFeesFingerprint() {
  if (clientPlatformFees === null) return 'legacy'
  return JSON.stringify(Object.keys(clientPlatformFees).sort().map((name) => [
    name,
    Object.keys(clientPlatformFees[name]).sort().map((key) => [key, clientPlatformFees[name][key]]),
  ]))
}

/** 计费指纹（价格 + relay 通道 + 平台倍率），只用于判断是否需要重算，绝不写进台账的 priceFingerprint。 */
function billingFingerprint() {
  return billingFingerprintFrom(priceFingerprint())
}

/** 用指定价目指纹拼出完整计费指纹（重启后没有内存态时，用台账里持久化的那一份）。 */
function billingFingerprintFrom(priceFp) {
  return String(priceFp === undefined || priceFp === null ? '' : priceFp)
    + '|relay:' + relayFeeFingerprint() + '|pf:' + platformFeesFingerprint()
}

/**
 * 从计费指纹里取回上一进程最后提交的完整价目表（`billingFingerprint` 的价格段）。
 * 取不到返回 null。价格段本身可能是 fp4 JSON，也可能是不带标记的旧格式，统一交给
 * parseFingerprint 兼容处理。
 */
function billingFingerprintPricePart(text) {
  if (typeof text !== 'string' || text.length === 0) return ''
  const at = text.lastIndexOf('|relay:')
  return at > 0 ? text.slice(0, at) : ''
}

function priceBookFromBillingFingerprint(text) {
  const pricePart = billingFingerprintPricePart(text)
  return pricePart.length === 0 ? null : parseFingerprint(pricePart)
}

/* ------------------------------------------------------------------ provider 归属 */
/* 官方 API 域名白名单：这些 baseURL 视为官方；本机/localhost/其它自定义域名视为第三方中转。 */
const OFFICIAL_PROVIDER_HOSTS = [
  'api.deepseek.com', 'api.openai.com', 'api.anthropic.com', 'generativelanguage.googleapis.com',
  'api.moonshot.cn', 'dashscope.aliyuncs.com', 'open.bigmodel.cn', 'api.x.ai',
  'api.minimax.chat', 'api.stepfun.com', 'api.mistral.ai',
]
let providerBaseUrlCache = null

/** 从 cordis.patch.yml 文本里抽取 llm-pi-ai.providers.<name>.baseURL。 */
function parseProviderBaseUrlsFromPatch(text) {
  const out = {}
  const lines = String(text).split(/\r?\n/)
  let inLlm = false
  let llmIndent = -1
  let providersIndent = -1
  let current = null
  let currentIndent = -1
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, '')
    if (line.trim().length === 0) continue
    const indent = (line.match(/^[ \t]*/) || [''])[0].length
    const trimmed = line.trim()
    if (trimmed.startsWith("- ")) {
      if (inLlm !== true || indent <= llmIndent) {
        const idLine = trimmed.slice(2).trim()
        if (/^id:\s*llm-pi-ai(?:$|\s)/.test(idLine)) {
          inLlm = true; llmIndent = indent; providersIndent = -1; current = null; currentIndent = -1
        } else {
          inLlm = false; providersIndent = -1; current = null; currentIndent = -1
        }
      }
      continue
    }
    if (inLlm !== true) continue
    if (providersIndent < 0) {
      if (trimmed === 'providers:') { providersIndent = indent; current = null; currentIndent = -1 }
      continue
    }
    if (indent <= providersIndent) { inLlm = false; providersIndent = -1; current = null; currentIndent = -1; continue }
    if (current === null) {
      const m = /^([A-Za-z0-9_.-]+):\s*$/.exec(trimmed)
      if (m !== null) { current = m[1]; currentIndent = indent }
      continue
    }
    if (indent <= currentIndent) {
      const m = /^([A-Za-z0-9_.-]+):\s*$/.exec(trimmed)
      if (m !== null) { current = m[1]; currentIndent = indent; continue }
      current = null; currentIndent = -1; continue
    }
    const b = /^baseURL:\s*(.*)$/.exec(trimmed)
    if (b !== null) {
      let value = b[1].trim()
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1)
      out[current] = value
    }
  }
  return out
}
/**
 * 当前 profile 的目录：优先环境变量（Host 启动时会设 DSH_PROFILE_DIR / DSH_PROFILE），
 * 其次从插件自身安装路径反推（`<profile>/node_modules/<包名>`），都没有就返回 null。
 */
function currentProfileDir() {
  const home = dshHome()
  const fromEnv = typeof process.env.DSH_PROFILE_DIR === 'string' && process.env.DSH_PROFILE_DIR.length > 0
    ? process.env.DSH_PROFILE_DIR
    : null
  /* 只在 DSH_PROFILE_DIR 确实位于当前 DSH_HOME 下时才采信：测试/沙箱会改写 DSH_HOME
     而进程环境里仍留着真实 profile 路径，若采信它就会读到别的 profile 的配置。
     必须按路径分隔符边界判断：`/home/user2` 不是 `/home/user` 的子目录。 */
  if (fromEnv !== null) {
    const homeBase = home.length > 1 && home.endsWith(sep) ? home.slice(0, -1) : home
    const lowerHome = homeBase.toLowerCase()
    const lowerEnv = fromEnv.toLowerCase()
    if (lowerEnv === lowerHome || lowerEnv.startsWith(lowerHome + sep.toLowerCase())) return fromEnv
  }
  try {
    const selfDir = resolveSelfDir()
    let current = dirname(selfDir)
    for (let level = 0; level < 6; level += 1) {
      if (basename(dirname(current)) === 'profiles') return current
      const parent = dirname(current)
      if (parent === current) break
      current = parent
    }
  } catch (error) { /* 解析不到安装路径时退回环境变量 */ }
  const name = typeof process.env.DSH_PROFILE === 'string' && process.env.DSH_PROFILE.length > 0
    ? process.env.DSH_PROFILE
    : null
  return name === null ? null : join(dshHome(), 'profiles', name)
}

function providerPatchFiles() {
  const files = []
  const seen = new Set()
  const push = (file) => {
    if (typeof file !== 'string' || file.length === 0) return
    const key = file.toLowerCase()
    if (seen.has(key) === true) return
    seen.add(key)
    files.push(file)
  }
  /* 当前 profile 的补丁优先：多 profile 下同名 provider 可能各有各的 baseURL，
     绝不能把别的 profile 的值读进来（那会把 A profile 的 relay 当成 B profile 的官方地址）。 */
  const profileDir = currentProfileDir()
  if (profileDir !== null) push(join(profileDir, 'cordis.patch.yml'))
  /* 插件自身包根那一份（从安装路径反推）作为兜底；与 profile 目录同一份时自动去重。 */
  try {
    const selfDir = resolveSelfDir()
    push(join(dirname(dirname(selfDir)), 'cordis.patch.yml'))
  } catch (error) { /* 解析不到包根时只靠 profile 兜底 */ }
  return files
}

function providerBaseUrls() {
  if (providerBaseUrlCache !== null) return providerBaseUrlCache
  const out = {}
  const conflicts = []
  const files = providerPatchFiles()
  for (const file of files) {
    let parsed = null
    try { parsed = parseProviderBaseUrlsFromPatch(readFileSync(file, "utf8")) } catch (error) { continue }
    for (const key of Object.keys(parsed)) {
      const value = parsed[key]
      const hasOwn = Object.prototype.hasOwnProperty.call(out, key)
      if (hasOwn === true && out[key] !== value) {
        /* 同名 provider 两个来源给了不同 baseURL：保留先读到的（当前 profile 优先），记日志排查。 */
        conflicts.push(key + ': ' + String(out[key]) + ' ≠ ' + String(value) + '（' + file + '）')
        continue
      }
      out[key] = value
    }
  }
  if (conflicts.length > 0) {
    logHost(ctxRef, 'provider-base-url: 同名 provider 配置冲突，已保留当前 profile 的值：' + conflicts.join('；'))
  }
  providerBaseUrlCache = out
  return out
}

function providerBaseUrlOf(provider) {
  const map = providerBaseUrls()
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (Object.prototype.hasOwnProperty.call(map, provider)) return map[provider]
  const lower = provider.toLowerCase()
  const key = Object.keys(map).find((one) => {
    const k = one.toLowerCase()
    return lower === k || lower.includes('/' + k) || lower.startsWith(k + '/') || lower.includes('-' + k)
  })
  return key === undefined ? undefined : map[key]
}

/* 官方余额适配器已知的 baseURL 域名：provider 为空时只按模型页 baseURL 反查厂商，
   不再从模型名猜（模型名里的厂商词不代表实际计费通道）。 */
const BALANCE_ADAPTER_HOSTS = [
  ['deepseek', ['deepseek.com']],
  ['openrouter', ['openrouter.ai']],
  ['bai', ['b.ai']],
  ['siliconflow', ['siliconflow.com', 'siliconflow.cn']],
  ['moonshot', ['moonshot.ai', 'moonshot.cn']],
  ['xiaomi', ['xiaomimimo.com']],
  ['stepfun', ['stepfun.com', 'stepfun.ai']],
  ['minimax', ['minimax.cn', 'minimax.io', 'minimaxi.com']],
  ['xai', ['x.ai']],
  ['alibaba', ['business.aliyuncs.com', 'dashscope.aliyuncs.com']],
  ['zhipu', ['bigmodel.cn', 'z.ai']],
]

function adapterIdFromBaseUrl(value) {
  let host = ''
  try { host = new URL(String(value)).hostname.toLowerCase() } catch (error) { return null }
  if (host.length === 0) return null
  for (let i = 0; i < BALANCE_ADAPTER_HOSTS.length; i += 1) {
    const id = BALANCE_ADAPTER_HOSTS[i][0]
    const domains = BALANCE_ADAPTER_HOSTS[i][1]
    for (let k = 0; k < domains.length; k += 1) {
      if (host === domains[k] || host.endsWith('.' + domains[k])) return id
    }
  }
  return null
}

/** 模型页 settings 与 cordis.patch.yml 里所有 provider 的 baseURL（只读，不写缓存）。 */
function configuredProviderBaseUrls(ctx) {
  const out = []
  const seen = new Set()
  const push = (provider, baseURL) => {
    if (typeof baseURL !== 'string' || baseURL.trim().length === 0) return
    const key = String(provider) + '\n' + baseURL.trim()
    if (seen.has(key)) return
    seen.add(key)
    out.push({ provider: String(provider), baseURL: baseURL.trim() })
  }
  let svc = null
  try {
    svc = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('settings') : null
  } catch (error) {
    svc = null
  }
  if (svc !== null && svc !== undefined && typeof svc.describe === 'function') {
    try {
      const list = svc.describe()
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i += 1) {
          const descriptor = list[i]
          if (descriptor === null || descriptor === undefined || descriptor.ns !== 'include:llm-pi-ai') continue
          const value = descriptor.value
          const providers = value !== null && value !== undefined
            && typeof value === 'object' && Array.isArray(value) === false ? value.providers : null
          if (providers === null || providers === undefined || typeof providers !== 'object' || Array.isArray(providers)) continue
          for (const provider of Object.keys(providers)) {
            const entry = providers[provider]
            if (entry === null || entry === undefined || typeof entry !== 'object' || Array.isArray(entry)) continue
            push(provider, entry.baseURL)
          }
        }
      }
    } catch (error) {
      /* settings 不可用时退回 patch 文件 */
    }
  }
  const map = providerBaseUrls()
  for (const provider of Object.keys(map)) push(provider, map[provider])
  return out
}

/**
 * provider 为空时按模型页 baseURL 反查适配器：只有**唯一**一个厂商能对应上才算确定。
 * 多个厂商/多个地址并存时返回 null（宁可横杠，也不拿别家余额顶替）。
 */
function inferAdapterFromConfiguredBaseUrls(ctx) {
  const entries = configuredProviderBaseUrls(ctx)
  const adapters = []
  let unknown = 0
  for (let i = 0; i < entries.length; i += 1) {
    const adapterId = adapterIdFromBaseUrl(entries[i].baseURL)
    if (adapterId === null) {
      if (isOfficialProviderBaseUrl(entries[i].baseURL)) unknown += 1
      continue
    }
    entries[i].adapterId = adapterId
    if (adapters.indexOf(adapterId) < 0) adapters.push(adapterId)
  }
  /* 只要还有无法归类的已配置 baseURL，就说明无法确定会话实际用的是哪家。 */
  if (adapters.length !== 1 || unknown > 0) return null
  const candidates = entries.filter((one) => one.adapterId === adapters[0])
  const origins = []
  for (let i = 0; i < candidates.length; i += 1) {
    let origin = ''
    try { origin = new URL(candidates[i].baseURL).origin } catch (error) { origin = candidates[i].baseURL }
    if (origins.indexOf(origin) < 0) origins.push(origin)
  }
  if (origins.length !== 1) return null
  return candidates[0]
}

/** provider 自己的 baseURL：settings 实时配置优先，其次 cordis.patch.yml。 */
function providerBaseUrlFor(ctx, provider) {
  if (typeof provider !== 'string' || provider.trim().length === 0) return null
  const config = providerConfigFromSettings(ctx, provider)
  if (config !== null && typeof config.baseURL === 'string' && config.baseURL.trim().length > 0) {
    return config.baseURL.trim()
  }
  const fromPatch = providerBaseUrlOf(provider)
  return typeof fromPatch === 'string' && fromPatch.trim().length > 0 ? fromPatch.trim() : null
}

/** baseURL 去掉尾斜杠和末尾的 /v1，得到各家 request 拼接端点用的根地址。 */
function adapterBaseRoot(baseURL) {
  return String(baseURL === undefined || baseURL === null ? '' : baseURL).trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
}

function isLocalProviderHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0' || host.endsWith('.localhost')
}

function isOfficialProviderBaseUrl(value) {
  let host = ''
  try { host = new URL(String(value)).hostname.toLowerCase() } catch (error) { return false }
  if (host.length === 0 || isLocalProviderHost(host) === true) return false
  return OFFICIAL_PROVIDER_HOSTS.some((domain) => host === domain || host.endsWith('.' + domain))
}

/**
 * 第三方中转的 provider 名兜底：这些名字即使配置表读不到（换 profile、升级后配置未同步、
 * 老日志里 provider 只剩短名）也必须按 relay 计价，绝不能静默回落到官方价。
 * Magpie 是本机网关、orbi/orbis 是外部中转站；WorkBuddy / Qoder 走上面的 points 分支。
 */
const RELAY_PROVIDER_HINT = /^(?:remote-magpie|magpie|magpie-anthropic|orbi|orbis|selen)(?:[-_/].*)?$/i
/**
 * 第三方中转的模型命名空间：`remote-magpie/...` 是 Magpie 网关的模型标识，
 * `orbi/...` / `orbis/...` 是 Orbi 中转的模型标识。老日志里 provider 可能为空，
 * 只靠 baseURL 查不到，必须按模型前缀兜底判 relay。WorkBuddy 的
 * `remote-magpie/workbuddy/...` 已在 points 分支优先拦下，不会被这里误判。
 */
const RELAY_MODEL_PREFIX = /^(?:remote-magpie|orbis?)\//i

/** provider 归属：official / points / relay（WorkBuddy / CodeBuddy / Qoder 按 provider 或模型标识判定）。 */
function providerAffiliation(provider, model) {
  const providerText = String(provider === undefined || provider === null ? '' : provider)
  const modelText = String(model === undefined || model === null ? '' : model)
  const hint = providerText + '\n' + modelText
  if (/workbuddy|codebuddy|qoder/i.test(hint) === true) return "points"
  /* 模型命名空间、provider 短名是 baseURL 配置之外的第二道判据：
     老日志 provider 为空 / 换 profile 后配置缺失时，仍能把第三方中转认出来。 */
  if (RELAY_MODEL_PREFIX.test(modelText) === true) return 'relay'
  if (RELAY_PROVIDER_HINT.test(providerText) === true) return 'relay'
  const base = providerBaseUrlOf(provider)
  if (base === undefined || base === null || String(base).trim().length === 0) return 'official'
  return isOfficialProviderBaseUrl(base) ? 'official' : 'relay'
}

function relayFeeFingerprint() {
  const config = relayFeeConfig()
  if (config === null) return 'invalid'
  return JSON.stringify(config.channels.map((one) => [one.channelKey, one.feeMultiplier]))
}

function writeRelayConfig(config) {
  const file = relayConfigPath()
  const dir = dirname(file)
  const temp = file + '.' + String(process.pid) + '.' + String(++relayConfigWriteSeq) + '.tmp'
  mkdirSync(dir, { recursive: true })
  try {
    writeFileSync(temp, JSON.stringify(config), 'utf8')
    renameSync(temp, file)
    relayFeeConfigCache = config
    relayFeeConfigCachePath = file
  } catch (error) {
    try { unlinkSync(temp) } catch (nested) { /* best effort */ }
    throw error
  }
}

function relayCredentials(ctx) {
  if (ctx === null || ctx === undefined) return null
  let service = ctx.credentials !== undefined && ctx.credentials !== null ? ctx.credentials : null
  /* 部分测试/宿主只通过 ctx.get('credentials') 暴露服务（与 resolveAdapterKey 的口径一致）。 */
  if (service === null && typeof ctx.get === 'function') {
    try { service = ctx.get('credentials') } catch (error) { service = null }
  }
  return service !== null && service !== undefined
    && typeof service.resolve === 'function' && typeof service.set === 'function'
    && typeof service.unset === 'function' ? service : null
}

async function resolveRelaySecrets(ctx, channelKey) {
  const service = relayCredentials(ctx)
  if (service === null || !relayChannelKeyValid(channelKey) || relayIsMagpie(channelKey)) return null
  const hit = await service.resolve(relaySecretRef(channelKey))
  if (hit === undefined || hit === null) return { token: '', userId: '', headers: {} }
  if (typeof hit.value !== 'string') return null
  try {
    const parsed = JSON.parse(hit.value)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)
      || typeof parsed.token !== 'string' || typeof parsed.userId !== 'string'
      || parsed.headers === null || typeof parsed.headers !== 'object' || Array.isArray(parsed.headers)
      || Object.keys(parsed).some((key) => !['token', 'userId', 'headers'].includes(key))) return null
    const headers = {}
    const seen = new Set()
    for (const name of Object.keys(parsed.headers)) {
      const value = parsed.headers[name]
      const lower = name.toLowerCase()
      if (!relayHeaderNameValid(name) || seen.has(lower) || typeof value !== 'string'
        || value.length > 4096 || /[\r\n\0]/.test(value)) return null
      seen.add(lower)
      headers[name] = value
    }
    if (Object.keys(headers).length > RELAY_HEADER_LIMIT
      || parsed.token.length > 8192 || /[\r\n\0]/.test(parsed.token)
      || parsed.userId.length > 256 || /[\r\n\0]/.test(parsed.userId)) return null
    return { token: parsed.token, userId: parsed.userId, headers }
  } catch (error) {
    return null
  }
}

async function storeRelaySecrets(ctx, channelKey, secrets) {
  const service = relayCredentials(ctx)
  if (service === null) throw new Error('credential-unavailable')
  const ref = relaySecretRef(channelKey)
  /* Store an explicit empty envelope: unset would reveal ambient env/.env fallbacks. */
  const tombstone = {
    token: typeof secrets.token === 'string' ? secrets.token : '',
    userId: typeof secrets.userId === 'string' ? secrets.userId : '',
    headers: secrets.headers !== null && typeof secrets.headers === 'object' && !Array.isArray(secrets.headers)
      ? secrets.headers
      : {},
  }
  await service.set(ref, JSON.stringify(tombstone))
}

function sanitizeRelayHeaders(input) {
  if (input === null) return {}
  if (input === undefined || typeof input !== 'object' || Array.isArray(input)
    || Object.keys(input).length > RELAY_HEADER_LIMIT) return null
  const out = {}
  const seen = new Set()
  for (const name of Object.keys(input)) {
    const value = input[name]
    const lower = name.toLowerCase()
    if (!relayHeaderNameValid(name) || seen.has(lower) || typeof value !== 'string'
      || value.length > 4096 || /[\r\n\0]/.test(value)) return null
    seen.add(lower)
    out[name] = value
  }
  return out
}

async function relayConfigView(ctx, channels, options) {
  /* GET 需要把明文 token/userId 交给本机设置页做手动复制；POST 保存的响应只脱敏回显，
     绝不能把其他平台的明文一并带出去。 */
  const includeSecrets = options === undefined || options === null || options.includeSecrets !== false
  const visible = []
  for (const config of channels) {
    if (relayIsMagpie(config.channelKey)) {
      visible.push({ channelKey: config.channelKey, feeMultiplier: config.feeMultiplier })
      continue
    }
    const secrets = await resolveRelaySecrets(ctx, config.channelKey)
    if (secrets === null) throw new Error('credential-unavailable')
    visible.push({
      channelKey: config.channelKey,
      endpoint: config.endpoint,
      tokenHeader: config.tokenHeader,
      userIdHeader: config.userIdHeader,
      tokenPrefix: config.tokenPrefix,
      balancePath: config.balancePath,
      currency: config.currency,
      feeMultiplier: config.feeMultiplier,
      balanceDivisor: config.balanceDivisor,
      ...(config.balanceKind === undefined ? {} : { balanceKind: config.balanceKind }),
      headerNames: config.headerNames.slice(),
      tokenConfigured: secrets.token.length > 0,
      userIdConfigured: secrets.userId.length > 0,
      ...(includeSecrets ? { token: secrets.token, userId: secrets.userId } : {}),
    })
  }
  return { ok: true, channels: visible }
}

function queueRelayConfigWrite(operation) {
  const result = relayConfigWriteTail.then(operation, operation)
  relayConfigWriteTail = result.then(() => undefined, () => undefined)
  return result
}

async function readLimitedRelayJson(response) {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > RELAY_RESPONSE_LIMIT) throw new Error('response-too-large')
  if (response.body === null || typeof response.body.getReader !== 'function') throw new Error('missing-response-body')
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const part = await reader.read()
      if (part.done === true) break
      size += part.value.byteLength
      if (size > RELAY_RESPONSE_LIMIT) {
        await reader.cancel()
        throw new Error('response-too-large')
      }
      chunks.push(Buffer.from(part.value))
    }
  } finally {
    reader.releaseLock()
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
}

async function queryRelayBalance(ctx, config, now) {
  const secrets = await resolveRelaySecrets(ctx, config.channelKey)
  if (secrets === null) return { ok: false, at: now, reason: 'credential-unavailable', provider: config.channelKey }
  const headers = new Headers({ accept: 'application/json' })
  for (const name of Object.keys(secrets.headers)) headers.set(name, secrets.headers[name])
  if (secrets.token.length > 0) headers.set(config.tokenHeader, config.tokenPrefix + secrets.token)
  if (secrets.userId.length > 0) headers.set(config.userIdHeader, secrets.userId)
  try {
    const response = await fetch(config.endpoint, {
      method: 'GET',
      headers,
      redirect: 'manual',
      signal: AbortSignal.timeout(BALANCE_FETCH_TIMEOUT_MS),
    })
    if (response.status >= 300 && response.status < 400) return { ok: false, at: now, reason: 'redirect-not-allowed', provider: config.channelKey }
    if (!response.ok) return { ok: false, at: now, reason: 'upstream-http-error', provider: config.channelKey }
    const data = await readLimitedRelayJson(response)
    /* 空地址探测命中过 credits 这类“减法”余额时，档案里带 balanceKind；按它用同一个解析器重算，
       否则按默认 balancePath 解析会 invalid-balance。 */
    if (genericRelayKindValid(config.balanceKind)) {
      const generic = parseGenericRelayBalance(config.balanceKind, data)
      if (generic === null) return { ok: false, at: now, reason: 'invalid-balance', provider: config.channelKey }
      return {
        ok: true,
        at: now,
        source: 'relay',
        provider: config.channelKey,
        currency: generic.currency.length > 0 ? generic.currency : config.currency,
        total: generic.total,
        feeMultiplier: config.feeMultiplier,
        parts: [],
        available: true,
      }
    }
    const raw = relayValueAt(data, relayPathSegments(config.balancePath))
    const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim().length > 0 ? Number(raw) : NaN
    if (!Number.isFinite(parsed)) {
      /* 配置的 balancePath 在这份响应上解析不出来（典型：默认 `data.quota`，上游却返回
         `{ balance, unit }`）时，先按通用形状在同一响应上再试一遍，成功就按 generic 结果返回。
         这条对所有自定义中转站生效，不针对任何具体站点。 */
      const generic = parseGenericRelayBalanceAny(data)
      if (generic !== null) {
        return {
          ok: true,
          at: now,
          source: 'relay',
          provider: config.channelKey,
          currency: generic.currency.length > 0 ? generic.currency : config.currency,
          total: generic.total,
          feeMultiplier: config.feeMultiplier,
          parts: [],
          available: true,
        }
      }
      return { ok: false, at: now, reason: 'invalid-balance', provider: config.channelKey }
    }
    /* 只做单位换算，不乘费用倍率：余额是账上真实金额，不是计费口径。 */
    const amount = parsed / config.balanceDivisor
    return {
      ok: true,
      at: now,
      source: 'relay',
      provider: config.channelKey,
      currency: config.currency,
      total: formatBalanceAmount(amount),
      feeMultiplier: config.feeMultiplier,
      parts: [],
      available: true,
    }
  } catch (error) {
    return { ok: false, at: now, reason: 'relay-request-failed', provider: config.channelKey }
  }
}

/** 环境变量是最高优先级的来源；refName 为空时按 DeepSeek 的引用名。 */
function keyFromEnv(refName) {
  const name = typeof refName === 'string' && refName.length > 0 ? refName : 'DEEPSEEK_API_KEY'
  const value = process.env[name]
  return typeof value === 'string' && value.length > 10 ? value : null
}

/**
 * `<DSH_HOME>/.credentials.yaml` 的 refs 段按引用名取值（模型页写入的 key 就落在那里）。
 * 只认引用名本身：records 里的 `secret` 是 client-connection 的授权口令，不是任何平台的
 * API key —— 先前拿它兜底，会让没配 key 的平台把这个口令发给对方接口（实测换回 401）。
 */
function keyFromCredentialsFile(refName) {
  const name = typeof refName === 'string' && refName.length > 0 ? refName : 'DEEPSEEK_API_KEY'
  try {
    const home = process.env.DSH_HOME !== undefined && process.env.DSH_HOME.length > 0
      ? process.env.DSH_HOME
      : join(homedir(), '.dsh')
    const text = readFileSync(join(home, '.credentials.yaml'), 'utf8')
    const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('(?:^|[\\s{,])["\']?' + quoted + '["\']?\\s*:\\s*["\']?([^"\'\\s#}]+)')
    const match = text.match(pattern)
    if (match !== null && typeof match[1] === 'string' && match[1].length > 10) return match[1]
  } catch (error) {
    /* 文件缺失或不可读 */
  }
  return null
}

function keyFromCredentialStore(ctx, refName, storeOverride) {
  const store = storeOverride !== undefined && storeOverride !== null
    ? storeOverride
    : (ctx !== null && ctx !== undefined ? ctx.credentials : null)
  if (store === undefined || store === null) return null
  /* 只按引用名取；没有引用名时才回落到 DeepSeek 的历史 id。
     逐个遍历 store 的键会串到别的凭据上，第三方平台拿到的就不是自己的 key。 */
  const ids = typeof refName === 'string' && refName.length > 0
    ? [refName]
    : ['deepseek-official', 'deepseek']
  for (const id of ids) {
    let credential
    try {
      credential = typeof store.get === 'function' ? store.get(id) : undefined
      if (credential === undefined && typeof store.read === 'function') credential = store.read(id)
    } catch (error) {
      continue
    }
    if (credential === undefined || credential === null) continue
    const payload = credential.payload !== undefined && credential.payload !== null ? credential.payload : credential
    const found = payload.secret ?? payload.apiKey ?? payload.api_key ?? payload.key ?? payload.token
    if (typeof found === 'string' && found.length > 10) return found
  }
  return null
}

/**
 * 按适配器的凭据引用名逐个解析 key。用 credentials 服务的 resolve()（子代理核实：
 * describe() 只回答"配了没"，resolve() 才给出真实值 { value, source }）。
 * ref 在运行时就是普通字符串 —— credentialRef() 只做编译期品牌标记，所以不必 import 它。
 */
async function resolveAdapterKey(ctx, adapter) {
  const refs = Array.isArray(adapter.refs) ? adapter.refs : []
  /* 凭据服务查找本身抛错时**不吞**：宿主服务坏了要如实报错（handler 兜底写 500），
     不能伪装成"没有服务"然后静默显示横杠。只有服务不存在（返回空）才走 env/yaml。 */
  let credentials = ctx !== null && ctx !== undefined && typeof ctx.get === 'function'
    ? ctx.get('credentials')
    : null
  if ((credentials === null || credentials === undefined) && ctx !== null && ctx !== undefined && ctx.credentials !== undefined) {
    credentials = ctx.credentials
  }
  /* 先 credentials 服务：按 refs 顺序逐个引用名试（小米/StepFun 的 provider 名别名在前）。 */
  if (credentials !== null && credentials !== undefined) {
    if (typeof credentials.resolve === 'function') {
      for (let i = 0; i < refs.length; i += 1) {
        try {
          const hit = await credentials.resolve(refs[i])
          if (hit !== undefined && hit !== null && typeof hit.value === 'string' && hit.value.length > 0) {
            return { key: hit.value, source: refs[i] }
          }
        } catch (error) {
          /* 换下一个引用名 */
        }
      }
    } else {
      for (let i = 0; i < refs.length; i += 1) {
        const fromStore = keyFromCredentialStore(ctx, refs[i], credentials)
        if (fromStore !== null) return { key: fromStore, source: 'credentials-service' }
      }
    }
  }
  /* 没有凭据服务时：先环境变量、再 .credentials.yaml，均按 refs 顺序遍历；
     不能只看 refs[0]，否则小米/StepFun 的可选环境变量兜底永远不生效。 */
  for (let i = 0; i < refs.length; i += 1) {
    const fromEnv = keyFromEnv(refs[i])
    if (fromEnv !== null) return { key: fromEnv, source: 'env' }
  }
  for (let i = 0; i < refs.length; i += 1) {
    const fromFile = keyFromCredentialsFile(refs[i])
    if (fromFile !== null) return { key: fromFile, source: 'credentials.yaml' }
  }
  return { key: null, source: null }
}

/**
 * 把两个 AbortSignal 合成一个：谁先 abort 就跟着 abort。
 * 优先用宿主自带的 AbortSignal.any（Node 20.3+）；老宿主没有它时退回手动桥接，
 * 保证"外部掐断"和"自身超时（BALANCE_FETCH_TIMEOUT_MS，55 秒）"任一条件都能生效。
 */
function combineAbortSignals(first, second) {
  if (typeof AbortSignal.any === 'function') {
    try {
      return AbortSignal.any([first, second])
    } catch (error) {
      /* 老实现不认数组参数：落到下面的手动桥接 */
    }
  }
  const controller = new AbortController()
  const forward = (one) => {
    if (controller.signal.aborted !== true) controller.abort(one.reason)
  }
  if (first.aborted === true) {
    forward(first)
    return controller.signal
  }
  if (second.aborted === true) {
    forward(second)
    return controller.signal
  }
  first.addEventListener('abort', () => forward(first), { once: true })
  second.addEventListener('abort', () => forward(second), { once: true })
  return controller.signal
}

/** 从适配器返回的 parts 里按 label 取金额；没有这个 label 就返回 undefined（气泡少一行）。 */
function partAmount(parts, label) {
  const list = Array.isArray(parts) ? parts : []
  for (let i = 0; i < list.length; i += 1) {
    if (list[i] !== null && list[i] !== undefined && list[i].label === label) return list[i].amount
  }
  return undefined
}

/**
 * 用一个适配器查第三方平台的余额，返回与 DeepSeek 那条路一致的形状。
 *
 * `signal`（可选）是**外部**中止信号：适配器链并发发起时，定案后要把还在飞的那几条
 * 立刻掐掉，否则它们会挂到超时（BALANCE_FETCH_TIMEOUT_MS）才释放，每查一次留一个悬挂连接。
 * 外部信号与自身的超时信号合成一个 —— 两个条件谁先到都算数。
 */
async function queryWithAdapter(ctx, adapter, now, signal, baseURL) {
  /* 官方适配器只接受精确官方主机的 HTTPS baseURL：自定义地址（中转站）绝不能拿到
     适配器 refs 里的官方 key。上层已按此规则降级；这里再守一道，防止新增调用方绕过。 */
  const requestBase = adapterBaseRoot(baseURL)
  if (requestBase.length > 0 && officialBaseUrlForAdapter(adapter, requestBase) === null) {
    logHost(ctx, 'balance(' + adapter.id + '): 拒绝把官方凭据发往非官方地址')
    return { ok: false, at: now, reason: 'unsafe-base-url', provider: adapter.id }
  }
  const found = await resolveAdapterKey(ctx, adapter)
  if (found.key === null) {
    logHost(ctx, 'balance(' + adapter.id + '): 没取到 key，试过 ' + adapter.refs.join(' / '))
    return { ok: false, at: now, reason: 'no-credential', provider: adapter.id }
  }
  const spec = adapter.request(found.key, requestBase.length > 0 ? requestBase : undefined)
  /* 有的适配器（xAI 缺 XAI_TEAM_ID / 阿里云缺 Secret）按配置返回 null：
     这不是网络错误，必须报明确的 not-configured，不能去读 spec.url 抛 TypeError。 */
  if (spec === null || spec === undefined || typeof spec.url !== 'string') {
    logHost(ctx, 'balance(' + adapter.id + '): 缺少必要配置，请求未构造')
    return { ok: false, at: now, reason: 'not-configured', provider: adapter.id }
  }
  const timeoutSignal = AbortSignal.timeout(BALANCE_FETCH_TIMEOUT_MS)
  const requestSignal = signal === undefined || signal === null
    ? timeoutSignal
    : combineAbortSignals(timeoutSignal, signal)
  try {
    const response = await fetch(spec.url, {
      method: 'GET',
      headers: spec.headers,
      /* 带凭据的请求绝不跟随重定向：3xx 可能把 Authorization 带到别的域。 */
      redirect: 'manual',
      signal: requestSignal,
    })
    if (response.status >= 300 && response.status < 400) {
      logHost(ctx, 'balance(' + adapter.id + '): 拒绝跟随重定向')
      return { ok: false, at: now, reason: 'redirect-not-allowed', source: found.source, provider: adapter.id }
    }
    if (!response.ok) {
      logHost(ctx, 'balance(' + adapter.id + '): HTTP ' + String(response.status))
      return { ok: false, at: now, reason: 'http-' + String(response.status), source: found.source, provider: adapter.id }
    }
    const parsed = adapter.parse(await response.json())
    if (parsed === null) {
      logHost(ctx, 'balance(' + adapter.id + '): 响应里解析不出余额')
      return { ok: false, at: now, reason: 'no-balance-info', source: found.source, provider: adapter.id }
    }
    return {
      ok: true,
      at: now,
      source: found.source,
      provider: adapter.id,
      /* StepFun 国际站用 USD，由 request spec 指定；其它适配器仍用 parse 的 currency。 */
      currency: typeof spec.currency === 'string' && spec.currency.length > 0 ? spec.currency : parsed.currency,
      total: parsed.total,
      isPercent: parsed.isPercent === true,
      parts: parsed.parts,
      /* 余额气泡那几行读的是顶层字段（与 DeepSeek 那条路保持同一形状），这里按 label 摊平 */
      toppedUp: partAmount(parsed.parts, 'toppedUp'),
      granted: partAmount(parsed.parts, 'granted'),
      spent: partAmount(parsed.parts, 'spent'),
      /* 分币种余额：适配器给就用，没给就**不给这个键**（undefined），
         上层据此退回单币种显示 —— 不能给空数组，那会让人以为"查到了但没有余额"。
         每笔的 toppedUp / granted 也一并透传（适配器没提供就给 '0.00'）：
         客户端要用它们算「充值 : 赠金」的色条比例。 */
      balances: Array.isArray(parsed.balances) && parsed.balances.length > 0
        ? parsed.balances.map((one) => ({
          currency: one.currency === 'USD' ? 'USD' : 'CNY',
          total: one.total,
          toppedUp: one.toppedUp === undefined || one.toppedUp === null ? '0.00' : one.toppedUp,
          granted: one.granted === undefined || one.granted === null ? '0.00' : one.granted,
        }))
        : undefined,
    }
  } catch (error) {
    logHost(ctx, 'balance(' + adapter.id + '): ' + String(error === null || error === undefined ? 'unknown' : error.message))
    return { ok: false, at: now, reason: 'network', source: found.source, provider: adapter.id }
  }
}

function findApiKey(ctx, refName) {
  const fromEnv = keyFromEnv(refName)
  if (fromEnv !== null) return { key: fromEnv, source: 'env' }
  const fromFile = keyFromCredentialsFile(refName)
  if (fromFile !== null) return { key: fromFile, source: 'credentials.yaml' }
  const fromStore = keyFromCredentialStore(ctx, refName)
  if (fromStore !== null) return { key: fromStore, source: 'credentials-service' }
  return { key: null, source: null }
}

/**
 * 官方账号服务里的余额（设置页「账号与余额」用的就是它）：
 * getBalance 返回充值钱包 value[] 与赠金钱包 bonusWallets[]，两者相加正是底栏要的"充值 + 赠送"合计。
 * 只在会话没有 API key、纯账号登录模式时采用；取不到、账号未登录或调用抛错一律返回 null。
 */
async function queryAccountBalance(ctx) {
  if (ctx === null || ctx === undefined || typeof ctx.get !== 'function') {
    accountProbeNote = 'ctx.get 不可用'
    return null
  }
  let account = null
  try {
    account = ctx.get('deepseekAccount')
  } catch (error) {
    accountProbeNote = 'ctx.get("deepseekAccount") 抛错: ' + probeDetail(error)
    return null
  }
  if (account === null || account === undefined) {
    try {
      account = ctx.get('accountController')
    } catch (error) {
      account = null
    }
    if (account === null || account === undefined) {
      accountProbeNote = 'deepseekAccount 与 accountController 都取不到'
      return null
    }
    accountProbeNote = '只取到 accountController'
  } else {
    const proto = Object.getPrototypeOf(account)
    const names = proto === null || proto === undefined ? [] : Object.getOwnPropertyNames(proto)
    accountProbeNote = '取到 deepseekAccount，方法: ' + names.filter((one) => one !== 'constructor').slice(0, 12).join('/')
  }
  if (typeof account.getBalance !== 'function') {
    accountProbeNote += '（没有 getBalance）'
    return null
  }
  try {
    const result = await account.getBalance({ version: '1', locale: 'zh', timezoneOffsetSeconds: 8 * 3600 })
    if (result === null || result === undefined) {
      accountProbeNote += ' → getBalance 返回空'
      return null
    }
    if (result.status !== 'ready') {
      accountProbeNote += ' → status=' + String(result.status)
      return null
    }
    const wallets = Array.isArray(result.value) ? result.value : []
    const bonuses = Array.isArray(result.bonusWallets) ? result.bonusWallets : []
    const pickCny = (list) => list.filter((one) => one !== null && typeof one === 'object' && one.currency === 'CNY')[0] ?? list[0]
    const main = pickCny(wallets)
    if (main === undefined || typeof main.balance !== 'string') {
      accountProbeNote += ' → 没有余额钱包'
      return null
    }
    const bonus = pickCny(bonuses)
    const total = (Number(main.balance) || 0) + (bonus === undefined ? 0 : (Number(bonus.balance) || 0))
    /* 分币种余额（人民币 + 美元共存时底栏显示成「¥14.12+$3.17」）。
       按**币种**把同名钱包的余额加起来再算主币种 + 赠币种；
       只收 > 0 的（0 与负数都不进 —— 用户拍板「负数也不显示」）。
       字段名与 `/api/user/balance` 那条路一致（`{currency, total}`），上层一套代码通吃。
       **每笔还要带自己币种的 toppedUp / granted**：`result.value` 是充值钱包、`result.bonusWallets`
       是赠金钱包，两者都要按币种分别累计 —— 客户端才能把两个币种折汇率后相加，
       算出「充值 : 赠金」的真实比例（顶层 toppedUp/granted 只取人民币那一笔，是历史口径，
       保持不动）。 */
    const walletTotals = new Map()
    const addWallet = (one, kind) => {
      if (one === null || one === undefined || typeof one !== 'object') return
      const amount = Number(one.balance) || 0
      if (!Number.isFinite(amount)) return
      const code = one.currency === 'USD' ? 'USD' : 'CNY'
      const slot = walletTotals.get(code) || { total: 0, toppedUp: 0, granted: 0 }
      slot.total += amount
      if (kind === 'bonus') slot.granted += amount
      else slot.toppedUp += amount
      walletTotals.set(code, slot)
    }
    wallets.forEach((one) => addWallet(one, 'topup'))
    bonuses.forEach((one) => addWallet(one, 'bonus'))
    const balances = []
    walletTotals.forEach((slot, code) => {
      if (slot.total > 0) {
        balances.push({
          currency: code,
          total: String(slot.total),
          /* 格式化与顶层一致（截断到分）；为负数时归零，与"负数不显示"的口径一致 */
          toppedUp: formatBalanceAmount(Math.max(0, slot.toppedUp)),
          granted: formatBalanceAmount(Math.max(0, slot.granted)),
        })
      }
    })
    const value = {
      ok: true,
      at: Date.now(),
      source: 'account-service',
      currency: main.currency ?? 'CNY',
      /* 显示规则与设置页一致：截断到分；不足一分单独标出来（官方显示 <¥0.01） */
      total: formatBalanceAmount(total),
      subCent: total > 0 && total < 0.01,
      granted: bonus === undefined ? '0.00' : formatBalanceAmount(Number(bonus.balance) || 0),
      toppedUp: formatBalanceAmount(Number(main.balance) || 0),
      available: true,
      /* 空数组一律给 undefined：上层据此退回单币种显示，不要给空数组 */
      balances: balances.length === 0 ? undefined : balances,
    }
    accountProbeNote = 'account 服务可用'
    logHost(ctx, 'balance: account 服务 OK ' + value.total + ' ' + value.currency)
    return value
  } catch (error) {
    const detail = probeDetail(error)
    accountProbeNote += ' → 调用抛错: ' + detail
    logHost(ctx, 'balance: account 服务不可用，显示横杠：' + detail)
    return null
  }
}

/**
 * 本机路由取余额的适配器（当前只有 WorkBuddy 积分）。
 *
 * 为什么不直接调上游：WorkBuddy 的凭据由 connect 类插件解密持有，
 * 上游的鉴权头、计费接口与响应解析也都在它那边。它把这些结论挂在本机 Web 路由上，
 * 这里只读那条路由 —— 本插件既不碰凭据，也不用把上游协议再实现一遍。
 *
 * 连的是 loopback，Host 头是 127.0.0.1:port，不带 Origin，正好过对方路由的 loopback 校验。
 */

/** 从 webServer 服务上取本机端口；取不到返回 null。 */
function localWebPort(ctx) {
  /* inject 里声明过 webServer，所以 ctx.webServer 与 ctx.get('webServer') 是同一个对象；
     两条都试，取第一个真带端口号的，免得宿主哪天改注册方式、或某个入口没挂服务时就取不到。 */
  const candidates = []
  if (ctx !== null && ctx !== undefined) {
    if (ctx.webServer !== undefined && ctx.webServer !== null) candidates.push(ctx.webServer)
    if (typeof ctx.get === 'function') {
      try {
        const viaGet = ctx.get('webServer')
        if (viaGet !== undefined && viaGet !== null) candidates.push(viaGet)
      } catch (error) {
        /* 服务没注册时 get 可能抛错，忽略 */
      }
    }
  }
  const withPort = candidates.filter((one) => typeof one.port === 'number' && one.port > 0)[0]
  const port = withPort !== undefined ? withPort.port : Number(process.env.DSH_WEB_PORT)
  return Number.isFinite(port) && port > 0 ? port : null
}

/**
 * 探测一条本机路由：返回 `{ reachable, data }`。
 *
 * `reachable` 的判据来自可行性调研的实测（这一步很关键，否则会误判）：
 *   · 200 + JSON                → 可达，`data` 是解析好的文档
 *   · 405 / 403 / 400 + JSON    → **路由存在**（只是方法/来源/参数不对）⇒ 可达但不可读
 *   · 404 **且**无 Content-Type **且**空体 → 宿主兜底「这条路由没注册」⇒ 不可达
 *   · 其它（网络、超时、5xx）    → 环境问题 ⇒ 不可达，且调用方**不该**据此换下一条路径
 * 为什么 404 要连 Content-Type 与空体一起判：插件自己的 handler 也会返回 404+JSON
 * （本插件的 `/api` 就是），只看状态码会把「插件在、但没这条数据」当成「插件不在」。
 */
async function probeLocalRoute(url) {
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(BALANCE_FETCH_TIMEOUT_MS),
    })
    const type = response.headers === undefined || typeof response.headers.get !== 'function'
      ? null
      : response.headers.get('content-type')
    if (response.status === 404 && (type === null || type.indexOf('json') < 0)) {
      return { reachable: false, data: null, reason: 'http-404' }
    }
    if (!response.ok) {
      return { reachable: true, data: null, reason: 'http-' + String(response.status) }
    }
    let data = null
    try {
      data = await response.json()
    } catch (error) {
      data = null
    }
    return { reachable: true, data: data, reason: null }
  } catch (error) {
    return { reachable: false, data: null, reason: 'network' }
  }
}

/**
 * 候选路径：适配器自己声明的（新旧插件各一条）+ **通用发现**到的（同族插件）。
 *
 * 通用发现读的是宿主 webServer 的 `exact` / `prefixes` 两张路由表。它们是**未公开内部字段**
 * （全宿主没有任何消费方枚举过），所以整段必须 try/catch：拿不到就当"发现不可用"，
 * 静默回退到声明表 —— 宿主哪天改名，这里只是少发现几个插件，不会让余额整块崩掉。
 */
function localCandidatePaths(ctx, adapter, provider) {
  const declared = typeof adapter.pathsOf === 'function'
    ? adapter.pathsOf(provider)
    : [adapter.request(null, null, provider).path]
  const out = declared.slice()
  if (typeof pluginRoutesIn !== 'function') return out
  let found = []
  try {
    const server = ctx === null || ctx === undefined ? null : ctx.webServer
    const tables = server === null || server === undefined ? [] : [server.exact, server.prefixes]
    for (let i = 0; i < tables.length; i += 1) {
      found = found.concat(pluginRoutesIn(tables[i]))
    }
  } catch (error) {
    /* 未公开内部字段：拿不到就只用声明表（正常路径，不是错误） */
    return out
  }
  /* 通用发现只补**同族**（connect 类）的只读路由，且不重复声明过的。
     只认插件 id 里含本适配器 keys 的那些（workbuddy / codebuddy）：
     这样换插件作者、换包名（dsh-workbuddy-connect → dsh-connect-workbuddy）时能自动跟上，
     而不会把无关插件的 /usage 也拉进来盲探 —— 那既慢（实测单次 0.5-0.7s，含上游读取），
     又可能碰到别人的私有路由。 */
  const keys = Array.isArray(adapter.keys) ? adapter.keys : []
  for (let i = 0; i < found.length; i += 1) {
    const one = found[i]
    if (out.indexOf(one.path) >= 0) continue
    const idText = String(one.pluginId).toLowerCase()
    const related = keys.some((key) => idText.indexOf(String(key).toLowerCase()) >= 0)
    if (related !== true) continue
    out.push(one.path)
  }
  return out
}

async function queryLocalAdapter(ctx, adapter, now, provider) {
  const port = localWebPort(ctx)
  if (port === null) {
    logHost(ctx, 'balance(' + adapter.id + '): 拿不到本机 Web 端口')
    return { ok: false, at: now, reason: 'no-local-port', provider: adapter.id }
  }
  const paths = localCandidatePaths(ctx, adapter, provider)
  let last = null
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i]
    const url = 'http://127.0.0.1:' + String(port) + path
    const probed = await probeLocalRoute(url)
    /* 环境类失败（网络/超时）不换下一条：换路径不会变好，反而多发请求、
       还可能把真实的网络问题掩盖成"两个插件都没有"。 */
    if (probed.reachable !== true && probed.reason !== 'http-404') {
      logHost(ctx, 'balance(' + adapter.id + '): 本机路由请求失败 ' + String(probed.reason))
      return { ok: false, at: now, reason: probed.reason, provider: adapter.id }
    }
    if (probed.reachable !== true) {
      /* 这条路径没注册（裸 404）：试下一条候选 */
      last = { ok: false, at: now, reason: 'http-404', provider: adapter.id }
      continue
    }
    if (probed.reason !== null) {
      /* 路由存在但当前读不了（405/403/400）：记下来继续试下一条，最后如实报出 */
      logHost(ctx, 'balance(' + adapter.id + '): 本机路由 ' + path + ' 返回 ' + String(probed.reason))
      last = { ok: false, at: now, reason: probed.reason, provider: adapter.id }
      continue
    }
    const data = probed.data
    /* 未登录时对方给的是 status: 'signed-out'，没有 credits 字段，解析自然落到失败分支 */
    if (data !== null && data !== undefined && data.creditsError !== undefined && data.creditsError !== null) {
      logHost(ctx, 'balance(' + adapter.id + '): 上游积分查询失败 ' + String(data.creditsError).slice(0, 120))
      last = { ok: false, at: now, reason: 'credits-error', provider: adapter.id }
      continue
    }
    const parsed = adapter.parse(data)
    if (parsed === null) {
      logHost(ctx, 'balance(' + adapter.id + '): 本机路由里没有积分（未登录或上游未返回）')
      last = { ok: false, at: now, reason: 'no-credits', provider: adapter.id }
      continue
    }
    logHost(ctx, 'balance(' + adapter.id + '): 积分 ' + String(parsed.total) + '（来自 ' + path + '）')
    return {
      ok: true,
      at: now,
      source: 'local-route',
      provider: adapter.id,
      currency: parsed.currency,
      total: parsed.total,
      isCredits: parsed.isCredits === true,
      isPercent: parsed.isPercent === true,
      parts: parsed.parts,
      /* 积分套餐明细（workbuddy 新插件的 credits.packages 投影，见 balance-api.js 的 parse）。
         字段名固定 rewards；**只有适配器真的给了才带上** —— 老插件/非积分平台没有这个键，
         客户端据此走原来的纯总数显示。失败态（上面几个分支）一律不带。 */
      ...(parsed.rewards === undefined ? {} : { rewards: parsed.rewards }),
      toppedUp: partAmount(parsed.parts, 'toppedUp'),
      granted: partAmount(parsed.parts, 'granted'),
      spent: partAmount(parsed.parts, 'spent'),
    }
  }
  return last !== null ? last : { ok: false, at: now, reason: 'no-credits', provider: adapter.id }
}

/**
 * 并发请求整条适配器链，按**固定优先级**定案（不看谁先返回），定案后掐掉其余在飞请求。
 *
 * 为什么并发（**注意：这不是"加速"手段**）：智谱的"现金余额"与"coding plan 配额"是两条
 * 互斥的路，而优先级把**链尾（配额）**排在前面 —— 链尾没落地就必须继续等它，
 * 所以**链尾慢的时候整次查询照样等满 55 秒超时**，这一点没有变快，也快不了。
 * 并发真正的收益只有两条：
 *   ① 链尾**先**返回时，链首那条慢的不用再串行等一遍（旧写法是"先请求链首、失败才请求
 *      链尾"，链首慢 55 秒就要白等 55 秒才开始第二条）；
 *   ② 链尾返回"解析不出结果"时，链首的结果多半早就在路上了，可以立刻用它，不必再发一趟。
 * 换句话说：并发省掉的是"串行的先后依赖"，不是"最慢那条的耗时"。宁可慢也要拿到配额数据
 * 是用户拍板的取舍。
 *
 * **优先级（用户拍板）**：链尾优先。智谱链是 [zhipu 现金余额, zhipu-quota 配额]，
 * 而 `fallbackOf` 声明的正是"更高优先的那条"。用户理由："有 Coding Plan 的人肯定会先用
 * Coding Plan，而用按量计费的人一般是没有 Coding Plan 的" —— 所以：
 *   · 配额能解析出结果 ⇒ **永远用它**，哪怕现金余额先返回、哪怕现金余额也成功；
 *   · 配额解析不出（no-balance-info）⇒ 才用现金余额；
 *   · 两条都不行 ⇒ 按**原链序**报第一个理由（诊断文案与串行时一致）。
 * 固定优先级的收益是口径一致：同一账号每轮都显示同一种数，不会这轮金额、下轮配额。
 *
 * **成功优先于失败（有意保留）**：某条成功、另一条失败时用成功的那条，不让一次
 * 401/500/网络错误把整次查询判死。代价是**鉴权问题不再显性**：链首 401 会被链尾的成功
 * 掩盖掉，日志里只有一行成功记录；排查"key 是不是过期了"要看日志而不是看底栏。
 *
 * **定案后立刻 abort 其余请求**：不然失败/落选的那条会一直挂到 55 秒超时才释放，
 * 客户端每 60 秒轮询一次，等于每轮都留一个悬挂连接在这边（超时本身是 55 秒）。
 */
function pickChainHit(ctx, targets, now, baseURL) {
  return new Promise((resolve) => {
    /* 优先级顺序：链尾在前（见上面"优先级"一段）。目前链最长就是 2 条。 */
    const order = []
    for (let i = targets.length - 1; i >= 0; i -= 1) order.push(i)
    const results = targets.map(() => null)
    const controllers = targets.map(() => new AbortController())
    let decided = false
    const decide = (index, attempt) => {
      if (decided === true) return
      decided = true
      /* 落选的立刻掐断，别让它挂到超时 */
      for (let i = 0; i < controllers.length; i += 1) {
        if (i !== index) controllers[i].abort()
      }
      resolve({ index: index, attempt: attempt })
    }
    const evaluate = () => {
      if (decided === true) return
      for (let k = 0; k < order.length; k += 1) {
        const i = order[k]
        /* 这条比后面所有候选都优先，还没落地 ⇒ 必须等它（固定优先级的固有代价） */
        if (results[i] === null) return
        if (results[i].ok === true) {
          decide(i, results[i])
          return
        }
      }
      /* 全部落地且没有一条成功 ⇒ 按原链序报第一个理由 */
      let first = 0
      for (let i = 0; i < targets.length; i += 1) {
        if (results[i] !== null) {
          first = i
          break
        }
      }
      decide(first, results[first])
    }
    for (let i = 0; i < targets.length; i += 1) {
      /* 立刻发起，不等前一条：这就是"并发"的全部实现；signal 让定案后能把它掐掉 */
      queryWithAdapter(ctx, targets[i], now, controllers[i].signal, baseURL).then((attempt) => {
        results[i] = attempt
        evaluate()
      }, (error) => {
        /* queryWithAdapter 内部自带 try/catch，正常不会走到这里；但**一旦**它 reject，
           这个槽就永远不落地，整条 /api/balance 会挂住（客户端只看到超时）。
           按 network 记一条，语义与它自己的 catch 分支一致。 */
        results[i] = { ok: false, at: now, reason: 'network', provider: targets[i].id }
        evaluate()
      })
    }
  })
}

/* ---------------------------------------------------------- 通用中转站余额 */

/* 通用中转站探测的超时：每个端点 2.5 秒；候选端点并发探测，全失败也只等一个超时。 */
const GENERIC_RELAY_FETCH_TIMEOUT_MS = 2500
/* 空地址平台自动探测失败后的冷却：同一平台不每轮刷新都重发 7 个候选。 */
const RELAY_DISCOVERY_RETRY_MS = 10 * 60 * 1000
/* 冷却表上限：这是进程级 Map，必须封顶，避免长期运行时无限增长（按插入顺序淘汰最旧的）。 */
const RELAY_DISCOVERY_FAILURES_MAX = 256
const relayDiscoveryFailures = new Map()

/* 冷却指纹：对 baseURL + token + userId 做 sha256，稳定且不泄露原始凭据。
   不能只看长度 —— 同长度但不同值的凭据必须得到不同指纹，否则换了 token 仍被旧冷却挡住。 */
function discoveryFingerprint(baseURL, token, userId) {
  return createHash('sha256')
    .update(String(baseURL)).update('\0')
    .update(String(token)).update('\0')
    .update(String(userId))
    .digest('hex')
}

/* 记录一次探测失败（带容量上限）：同一平台只留最新一条，超过上限按插入顺序淘汰最旧的。 */
function recordRelayDiscoveryFailure(channelKey, fingerprint, now) {
  relayDiscoveryFailures.delete(channelKey)
  relayDiscoveryFailures.set(channelKey, { fingerprint: fingerprint, at: now })
  while (relayDiscoveryFailures.size > RELAY_DISCOVERY_FAILURES_MAX) {
    const oldest = relayDiscoveryFailures.keys().next().value
    relayDiscoveryFailures.delete(oldest)
  }
}

/** 金额字段宽容解析：数字或数字字符串都认，其它返回 null。 */
function genericRelayNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

/** 币种归一：按候选顺序取第一个非空字符串并转大写；一个都没有返回 ''（绝不默认猜 USD/CNY）。 */
function genericRelayCurrency(...values) {
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i]
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (text.length === 0) continue
    const upper = text.toUpperCase()
    if (upper === 'RMB' || text === '¥' || text === '￥' || text === '元') return 'CNY'
    if (text === '$') return 'USD'
    return upper
  }
  return ''
}

/** 按候选字段顺序取第一个可解析为有限数字的金额，并返回命中的字段名（供探测命中后写回 balancePath）；非数字跳过（绝不当 0）。 */
function firstGenericRelayAmountField(object, fields) {
  if (object === null || object === undefined || typeof object !== 'object' || Array.isArray(object)) return null
  for (let i = 0; i < fields.length; i += 1) {
    const amount = genericRelayNumber(object[fields[i]])
    if (amount !== null) return { amount: amount, field: fields[i] }
  }
  return null
}

/* usage / user-self 在既有 balance / quota / remaining 之外追加的余额字段（数组顺序即优先级）。 */
const GENERIC_RELAY_AMOUNT_FIELDS = ['available', 'remaining_balance', 'balance_remaining', 'credit', 'credits']

/**
 * 通用中转站余额响应解析（内部详细版）。仅在首次 endpoint 探测里使用，返回
 * { currency, total, balancePath, balanceDivisor }（total 已按界面口径格式化为两位小数字符串），
 * 解析不出返回 null。
 * balancePath / balanceDivisor 记录“这笔金额来自哪个字段、除了多少”：空地址首次探测命中后要把它
 * 一并写回平台档案，否则第二次查询会按默认 `$.balance` 解析而 invalid-balance。
 * 普通调用者请用下面的 parseGenericRelayBalance（只返回 { currency, total }）。
 * 注意：subscription 的总额度字段不是余额，已从候选与解析中删除。
 */
/* 通用中转站解析支持的响应种类（与 parseGenericRelayBalanceDetailed 的 kind 分支一一对应）。
   parseGenericRelayBalanceAny 与解析器共用这一份，避免两处维护漂移。 */
const GENERIC_RELAY_KINDS = ['usage', 'user-self', 'credit-grants', 'credits']

function parseGenericRelayBalanceDetailed(kind, data) {
  if (data === null || data === undefined || typeof data !== 'object' || Array.isArray(data)) return null
  const objectOf = (value) => value !== null && value !== undefined
    && typeof value === 'object' && Array.isArray(value) !== true ? value : null
  const joinPath = (base, key) => (base.length === 0 ? key : base + '.' + key)
  if (kind === 'usage') {
    /* 兼容 { data: { balance, billing, remaining } } 与顶层扁平两种响应。 */
    const inner = objectOf(data.data) === null ? data : data.data
    const base = inner === data ? '' : 'data'
    const billing = objectOf(inner.billing)
    let amount = genericRelayNumber(inner.balance)
    let balancePath = joinPath(base, 'balance')
    let balanceDivisor = 1
    if (amount === null && billing !== null && genericRelayNumber(billing.balance) !== null) {
      amount = genericRelayNumber(billing.balance)
      balancePath = joinPath(joinPath(base, 'billing'), 'balance')
    }
    if (amount === null && genericRelayNumber(inner.remaining) !== null) {
      amount = genericRelayNumber(inner.remaining)
      balancePath = joinPath(base, 'remaining')
    }
    if (amount === null) {
      const extra = firstGenericRelayAmountField(inner, GENERIC_RELAY_AMOUNT_FIELDS)
      if (extra !== null) { amount = extra.amount; balancePath = joinPath(base, extra.field) }
    }
    if (amount === null) return null
    const currency = genericRelayCurrency(
      data.currency, inner.currency,
      billing === null ? null : billing.currency, billing === null ? null : billing.unit,
      data.unit, inner.unit,
    )
    return { currency: currency, total: amount.toFixed(2), balancePath: balancePath, balanceDivisor: balanceDivisor }
  }
  if (kind === 'user-self') {
    const inner = objectOf(data.data) === null ? data : data.data
    const base = inner === data ? '' : 'data'
    const billing = objectOf(inner.billing)
    let amount = genericRelayNumber(inner.balance)
    let balancePath = joinPath(base, 'balance')
    let balanceDivisor = 1
    if (amount === null) {
      const quota = genericRelayNumber(inner.quota)
      /* 部分中转站的 quota 以 500000 = ¥1 的积分口径返回。
         -1 表示不限量、0 表示没有额度：都不显示负数/0，也不能按 500000 换算。 */
      if (quota !== null && quota > 0) { amount = quota / 500000; balancePath = joinPath(base, 'quota'); balanceDivisor = 500000 }
    }
    if (amount === null && genericRelayNumber(inner.remaining) !== null) {
      amount = genericRelayNumber(inner.remaining)
      balancePath = joinPath(base, 'remaining')
    }
    if (amount === null) {
      const extra = firstGenericRelayAmountField(inner, GENERIC_RELAY_AMOUNT_FIELDS)
      if (extra !== null) { amount = extra.amount; balancePath = joinPath(base, extra.field) }
    }
    if (amount === null) {
      /* 部分站把剩余积分放在顶层 remain_quota：同样按 500000 = ¥1 换算，只在 >0 时认。 */
      const remainQuota = genericRelayNumber(data.remain_quota)
      if (remainQuota !== null && remainQuota > 0) { amount = remainQuota / 500000; balancePath = 'remain_quota'; balanceDivisor = 500000 }
    }
    if (amount === null) return null
    const currency = genericRelayCurrency(
      data.currency, inner.currency,
      billing === null ? null : billing.currency, billing === null ? null : billing.unit,
      data.unit, inner.unit,
    )
    return { currency: currency, total: amount.toFixed(2), balancePath: balancePath, balanceDivisor: balanceDivisor }
  }
  if (kind === 'credit-grants') {
    const amount = genericRelayNumber(data.total_available)
    if (amount === null) return null
    return { currency: genericRelayCurrency(data.currency, data.unit), total: amount.toFixed(2), balancePath: 'total_available', balanceDivisor: 1 }
  }
  if (kind === 'credits') {
    const inner = objectOf(data.data) === null ? data : data.data
    const total = genericRelayNumber(inner.total_credits)
    if (total === null) return null
    const used = genericRelayNumber(inner.total_usage)
    return {
      currency: genericRelayCurrency(data.currency, inner.currency, data.unit, inner.unit),
      total: (total - (used === null ? 0 : used)).toFixed(2),
      /* “总额 - 已用”是减法，无法用单个字段 + 除数表达，故不写回 balancePath（null）；
         探测流程会把 balanceKind='credits' 一并持久化，后续查询按该 kind 重算，余额仍然正确。 */
      balancePath: null,
      balanceDivisor: 1,
    }
  }
  return null
}

/**
 * 通用中转站余额响应解析（公共兼容版）：只返回 { currency, total }，与历史调用方/测试的约定一致。
 * balancePath / balanceDivisor 等详细解析信息只在首次探测（parseGenericRelayBalanceDetailed）内部使用。
 */
function parseGenericRelayBalance(kind, data) {
  const detailed = parseGenericRelayBalanceDetailed(kind, data)
  return detailed === null ? null : { currency: detailed.currency, total: detailed.total }
}

/**
 * 通用中转站「形状未知」时的兜底解析：依次试 usage / user-self / credit-grants / credits，
 * 第一个能解析出余额的胜出，返回同样的 { currency, total }。全失败返回 null。
 *
 * 用途：平台配置了 endpoint、但配置的 balancePath 在这份响应上解析不出来（例如配置了默认
 * `data.quota`，而上游返回的是 `{ balance: 34.5, unit: 'USD' }`）时，先按同一份响应再试一遍通用
 * 形状，命中就用通用结果，避免只因路径不符就 invalid-balance。
 */
function parseGenericRelayBalanceAny(data) {
  for (let i = 0; i < GENERIC_RELAY_KINDS.length; i += 1) {
    const parsed = parseGenericRelayBalance(GENERIC_RELAY_KINDS[i], data)
    if (parsed !== null) return parsed
  }
  return null
}

/**
 * 从 settings 服务的 live config 里找 provider 的接入配置。
 * settings.describe() 返回每个插件 entry 的 SettingsDescriptor，value 是当前配置；
 * DSH 的 LLM provider 在 `include:llm-pi-ai` 的 value.providers 下（也兼容数组/id/name/provider 形态）。
 * 只返回 baseURL 与 apiKeyEnv，绝不读取或记录 key 本身。
 */
function providerConfigFromSettings(ctx, provider) {
  let svc = null
  try {
    svc = ctx !== null && ctx !== undefined && typeof ctx.get === 'function' ? ctx.get('settings') : null
  } catch (error) {
    svc = null
  }
  if (svc === null || svc === undefined || typeof svc.describe !== 'function') return null
  const wanted = typeof provider === 'string' ? provider.trim().toLowerCase() : ''
  if (wanted.length === 0) return null
  let list
  try {
    list = svc.describe()
  } catch (error) {
    return null
  }
  if (Array.isArray(list) !== true) return null
  const seen = new Set()
  const readEntry = (entry) => {
    if (entry === null || entry === undefined || typeof entry !== 'object' || Array.isArray(entry)) return null
    const baseURL = typeof entry.baseURL === 'string' && entry.baseURL.trim().length > 0 ? entry.baseURL.trim() : null
    if (baseURL === null) return null
    const apiKeyEnv = typeof entry.apiKeyEnv === 'string' && entry.apiKeyEnv.trim().length > 0
      ? entry.apiKeyEnv.trim() : null
    return { baseURL: baseURL, apiKeyEnv: apiKeyEnv }
  }
  const matchesName = (entry) => ['id', 'name', 'provider'].some((key) => (
    typeof entry[key] === 'string' && entry[key].trim().toLowerCase() === wanted
  ))
  /* 只在某个插件自己的 providers 表里找：键名优先，其次条目自带的 id/name/provider。
     返回 matched 区分“表里根本没有这个 provider”和“有但没配好 baseURL”：
     后者必须直接返回 null，不能再去别的插件里捞同名配置。 */
  const providerIn = (providers) => {
    if (providers === null || providers === undefined
      || typeof providers !== 'object' || Array.isArray(providers) === true) return { matched: false, value: null }
    for (const key of Object.keys(providers)) {
      if (key.trim().toLowerCase() !== wanted) continue
      return { matched: true, value: readEntry(providers[key]) }
    }
    for (const key of Object.keys(providers)) {
      const entry = providers[key]
      if (entry === null || entry === undefined || typeof entry !== 'object' || Array.isArray(entry)) continue
      if (matchesName(entry) !== true) continue
      return { matched: true, value: readEntry(entry) }
    }
    return { matched: false, value: null }
  }
  const walk = (node) => {
    if (node === null || node === undefined || typeof node !== 'object' || seen.has(node)) return null
    seen.add(node)
    if (Array.isArray(node)) {
      for (const item of node) {
        const hit = walk(item)
        if (hit !== null) return hit
      }
      return null
    }
    if (matchesName(node) === true) {
      const direct = readEntry(node)
      if (direct !== null) return direct
    }
    if (node.providers !== null && node.providers !== undefined
      && typeof node.providers === 'object' && Array.isArray(node.providers) !== true) {
      for (const key of Object.keys(node.providers)) {
        if (key.trim().toLowerCase() !== wanted) continue
        const hit = readEntry(node.providers[key])
        if (hit !== null) return hit
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'providers') continue
      const child = node[key]
      if (child === null || child === undefined || typeof child !== 'object') continue
      if (key.trim().toLowerCase() === wanted) {
        const hit = readEntry(child)
        if (hit !== null) return hit
      }
      const hit = walk(child)
      if (hit !== null) return hit
    }
    return null
  }
  /* 优先只遍历 `include:llm-pi-ai` 的 value.providers：DSH 模型页的权威 provider 配置在这里，
     避免从其它插件 settings 里同名 provider 取到错误的 baseURL。 */
  for (const descriptor of list) {
    if (descriptor === null || descriptor === undefined || typeof descriptor !== 'object') continue
    if (descriptor.ns !== 'include:llm-pi-ai') continue
    const value = descriptor.value
    const providers = value !== null && value !== undefined
      && typeof value === 'object' && Array.isArray(value) !== true ? value.providers : null
    const found = providerIn(providers)
    if (found.matched === true) return found.value
  }
  /* 旧逻辑兜底：兼容非标准 settings 结构（数组 / id / name / provider 条目）。 */
  for (const descriptor of list) {
    if (descriptor === null || descriptor === undefined || typeof descriptor !== 'object') continue
    const hit = walk(descriptor.value)
    if (hit !== null) return hit
  }
  return null
}

/**
 * 按 apiKeyEnv → `<PROVIDER>_API_KEY` 的顺序取 key。
 * 优先 credentials 服务的 resolve()（模型页写入的权威来源），再退回现有 findApiKey（env / .credentials.yaml / 凭据服务）。
 * 取不到返回 null；不记录 key。
 */
async function resolveGenericRelayKey(ctx, provider, apiKeyEnv, baseURL) {
  const refs = []
  /* 显式配置的 apiKeyEnv 是用户对该 baseURL 的专用凭据，优先使用；但官方适配器共享的
     refs 即使被显式写出，也不得用于第三方 baseURL —— 只有 baseURL 属于该 adapter 的
     官方 host 时才放行（自定义 provider 名 + 官方 baseURL + 官方 apiKeyEnv 是合法组合）。 */
  const explicitRef = typeof apiKeyEnv === 'string' ? apiKeyEnv.trim() : ''
  if (explicitRef.length > 0 && officialCredentialAllowedForBaseUrl(explicitRef, baseURL) === true) refs.push(explicitRef)
  const providerName = typeof provider === 'string' ? provider.trim() : ''
  if (providerName.length > 0) {
    const fallbackRef = providerName.toUpperCase().replace(/[^A-Z0-9]+/g, '_') + '_API_KEY'
    /* 推导出的引用名若与官方适配器共享（如 provider=moonshot → MOONSHOT_API_KEY），
       不得用来自动探测第三方 baseURL —— 那等于把官方 key 借给中转站。 */
    if (refs.includes(fallbackRef) !== true && officialCredentialAllowedForBaseUrl(fallbackRef, baseURL) === true) {
      refs.push(fallbackRef)
    }
  }
  if (refs.length === 0) return null
  let credentials = ctx !== null && ctx !== undefined && ctx.credentials !== undefined ? ctx.credentials : null
  if ((credentials === null || credentials === undefined) && ctx !== null && ctx !== undefined && typeof ctx.get === 'function') {
    try {
      credentials = ctx.get('credentials')
    } catch (error) {
      credentials = null
    }
  }
  if (credentials !== null && credentials !== undefined && typeof credentials.resolve === 'function') {
    for (const ref of refs) {
      try {
        const hit = await credentials.resolve(ref)
        if (hit !== null && hit !== undefined && typeof hit.value === 'string' && hit.value.length > 0) {
          return hit.value
        }
      } catch (error) {
        /* 换下一个引用名 */
      }
    }
  }
  for (const ref of refs) {
    try {
      const found = findApiKey(ctx, ref)
      if (found.key !== null) return found.key
    } catch (error) {
      /* ctx 不完整时 findApiKey 可能抛错，换下一个引用名 */
    }
  }
  return null
}

/** baseURL 去掉尾斜杠和末尾的 /v1，得到探测时拼根路径的前缀。 */
function genericRelayRoot(baseURL) {
  return String(baseURL).trim().replace(/\/+$/, '').replace(/\/v1$/i, '')
}

/**
 * 通用中转站的候选余额端点（数组顺序即优先级）。
 * 前 4 个是 OpenAI 兼容站常用路径；后 3 个兼容不带 /v1 前缀的站点。
 */
function genericRelayAttempts(baseURL) {
  const root = genericRelayRoot(baseURL)
  if (root.length === 0) return []
  return [
    { kind: 'usage', url: root + '/v1/usage' },
    { kind: 'user-self', url: root + '/v1/user/self' },
    /* OpenAI 兼容站只探测 credit_grants：total_available 才是剩余额；
       subscription 的总额度字段不是余额，不能当余额。 */
    { kind: 'credit-grants', url: root + '/v1/dashboard/billing/credit_grants' },
    { kind: 'credits', url: root + '/v1/credits' },
    /* B 方案：部分通用中转站的 user/self 与 usage 端点不带 /v1 前缀。
       追加在 4 个原有端点之后，保持原优先级；仍并发探测 + 2.5s 超时 + 首个可解析者胜。 */
    { kind: 'user-self', url: root + '/api/user/self' },
    { kind: 'user-self', url: root + '/api/v1/user/self' },
    { kind: 'usage', url: root + '/api/usage' },
  ]
}

/** 请求一个 JSON 端点；非 ok、解析失败、超时或网络错误一律返回 null。 */
async function fetchGenericRelayJson(url, headers, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), GENERIC_RELAY_FETCH_TIMEOUT_MS)
  const requestSignal = signal === undefined || signal === null
    ? controller.signal
    : combineAbortSignals(controller.signal, signal)
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: headers,
      /* 手动处理重定向：探测请求带着平台 token，绝不能被 3xx 带到别的域；3xx 直接当失败。 */
      redirect: 'manual',
      signal: requestSignal,
    })
    if (response.status >= 300 && response.status < 400) return null
    if (response.ok !== true) return null
    const body = await response.json()
    return body !== null && body !== undefined && typeof body === 'object' ? body : null
  } catch (error) {
    return null
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 并发探测 7 个候选端点，按数组顺序取第一个能解析出余额的。
 * 早退时 abort 剩余请求：否则它们会挂满 2.5 秒，每轮刷新都留一批悬挂请求。
 * 全部失败 / 超时返回 null，不抛错。
 */
async function probeGenericRelayBalance(baseURL, headers) {
  const attempts = genericRelayAttempts(baseURL)
  if (attempts.length === 0) return null
  const controllers = attempts.map(() => new AbortController())
  const probes = attempts.map((attempt, i) => fetchGenericRelayJson(attempt.url, headers, controllers[i].signal))
  for (let i = 0; i < attempts.length; i += 1) {
    const data = await probes[i]
    if (data === null) continue
    const parsed = parseGenericRelayBalanceDetailed(attempts[i].kind, data)
    if (parsed !== null) {
      for (let k = 0; k < controllers.length; k += 1) {
        if (k !== i) controllers[k].abort()
      }
      return { parsed: parsed, endpoint: attempts[i].url, kind: attempts[i].kind }
    }
  }
  return null
}

/**
 * 通用中转站余额查询：按常见 OpenAI 兼容余额接口并发探测。
 * 全部失败返回 null（调用方继续原逻辑）；不抛错，也不记录 key。
 */
async function queryGenericRelayBalance(ctx, now, provider, config) {
  if (config === null || config === undefined || typeof config !== 'object') return null
  const baseURL = typeof config.baseURL === 'string' ? config.baseURL.trim() : ''
  const configuredKey = typeof config.key === 'string' ? config.key : ''
  const key = configuredKey.length > 0
    ? configuredKey
    : await resolveGenericRelayKey(ctx, provider, typeof config.apiKeyEnv === 'string' ? config.apiKeyEnv : null, baseURL)
  if (baseURL.length === 0 || typeof key !== 'string' || key.length === 0) return null
  const hit = await probeGenericRelayBalance(baseURL, { authorization: 'Bearer ' + key, accept: 'application/json' })
  if (hit === null) return null
  logHost(ctx, 'balance(generic): ' + String(provider) + ' → ' + hit.parsed.total + ' ' + hit.parsed.currency)
  return {
    ok: true,
    at: now,
    source: 'generic-relay',
    provider: provider,
    currency: hit.parsed.currency,
    total: hit.parsed.total,
    parts: [],
  }
}

/** 从模型页 settings（其次 cordis.patch.yml）取 provider 的 baseURL；取不到返回 null。 */
function relayProviderBaseUrl(ctx, provider) {
  if (typeof provider !== 'string' || provider.trim().length === 0) return null
  const config = providerConfigFromSettings(ctx, provider)
  const candidates = []
  if (config !== null && typeof config.baseURL === 'string') candidates.push(config.baseURL)
  const fromPatch = providerBaseUrlOf(provider)
  if (typeof fromPatch === 'string') candidates.push(fromPatch)
  for (let i = 0; i < candidates.length; i += 1) {
    const text = candidates[i].trim()
    if (text.length === 0) continue
    try {
      const parsed = new URL(text)
      if ((parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0) return text
    } catch (error) {
      /* 换下一个来源 */
    }
  }
  return null
}

/**
 * 空地址平台自动探测时用的 baseURL：只认**平台自己**的地址。
 * 绝不再回退到会话 provider 的 baseURL —— 那会把本平台的 token/userId 发到另一个
 * provider 的域名（凭据跨域泄露）。取不到平台自身地址就不探测，由调用方报 relay-endpoint-empty。
 */
function relayDiscoveryBaseUrl(ctx, channelKey) {
  return relayProviderBaseUrl(ctx, channelKey)
}

/** 自动探测请求头：平台自定义 header + 平台 token / userId（不记录任何值）。 */
function relayProbeHeaders(channel, secrets) {
  const headers = { accept: 'application/json' }
  const put = (name, value) => {
    const lower = name.toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) delete headers[key]
    }
    headers[name] = value
  }
  for (const name of Object.keys(secrets.headers)) put(name, secrets.headers[name])
  if (secrets.token.length > 0) put(channel.tokenHeader, channel.tokenPrefix + secrets.token)
  if (secrets.userId.length > 0) put(channel.userIdHeader, secrets.userId)
  return headers
}

/**
 * 把探测命中的 endpoint 以及解析这笔金额用到的 balancePath / currency / balanceDivisor 一起写回
 * 平台档案；只填空地址，绝不覆盖并发写入的地址。
 * 只写 endpoint 不写解析字段的话，第二次查询会按默认 `$.balance` 解析而 invalid-balance。
 */
async function writeDiscoveredRelayEndpoint(channelKey, endpoint, fields) {
  const clean = sanitizeRelayEndpoint(endpoint)
  if (clean === null) return false
  const patch = { endpoint: clean }
  if (fields !== null && typeof fields === 'object') {
    if (typeof fields.balancePath === 'string' && relayPathSegments(fields.balancePath) !== null) {
      patch.balancePath = fields.balancePath
    }
    if (typeof fields.currency === 'string' && /^[A-Z]{3}$/.test(fields.currency)) {
      patch.currency = fields.currency
    }
    if (relayBalanceDivisorValid(fields.balanceDivisor)) {
      patch.balanceDivisor = fields.balanceDivisor
    }
    if (genericRelayKindValid(fields.balanceKind)) {
      patch.balanceKind = fields.balanceKind
    }
  }
  return queueRelayConfigWrite(async () => {
    const config = readRelayConfig()
    if (config === null) return false
    const index = config.channels.findIndex((one) => one.channelKey === channelKey && relayIsMagpie(one.channelKey) !== true)
    if (index < 0) return false
    if (config.channels[index].endpoint.length > 0) return false
    const channels = config.channels.slice()
    channels[index] = Object.assign({}, config.channels[index], patch)
    writeRelayConfig({ version: RELAY_CONFIG_VERSION, channels: channels })
    return true
  })
}

/**
 * 空地址平台首次查询：用平台 token/userId/header 并发探测 7 个候选，
 * 命中后写回 endpoint；后续 queryRelayBalance 只请求这一个地址。
 * 探测失败返回 null（调用方报 relay-endpoint-empty），且不触碰 token/userId/平台记录。
 */
async function queryDiscoveredRelayBalance(ctx, now, channel) {
  const baseURL = relayDiscoveryBaseUrl(ctx, channel.channelKey)
  if (baseURL === null) return null
  const secrets = await resolveRelaySecrets(ctx, channel.channelKey)
  if (secrets === null) return null
  const fingerprint = discoveryFingerprint(baseURL, secrets.token, secrets.userId)
  const failed = relayDiscoveryFailures.get(channel.channelKey)
  if (failed !== undefined && failed.fingerprint === fingerprint && now - failed.at < RELAY_DISCOVERY_RETRY_MS) return null
  const hit = await probeGenericRelayBalance(baseURL, relayProbeHeaders(channel, secrets))
  if (hit === null) {
    recordRelayDiscoveryFailure(channel.channelKey, fingerprint, now)
    logHost(ctx, 'balance(relay): ' + channel.channelKey + ' 空地址自动探测未命中（' + baseURL + '）')
    return null
  }
  relayDiscoveryFailures.delete(channel.channelKey)
  try {
    const writeFields = {
      balancePath: hit.parsed.balancePath,
      currency: hit.parsed.currency,
      balanceDivisor: hit.parsed.balanceDivisor,
    }
    /* credits 的余额是 total-usage，balancePath 为 null 表示无法用单一路径表达；
       改持久化解析 kind，让第二次查询按同一解析器重算，余额仍然正确。 */
    if (hit.parsed.balancePath === null) writeFields.balanceKind = hit.kind
    await writeDiscoveredRelayEndpoint(channel.channelKey, hit.endpoint, writeFields)
  } catch (error) {
    logHost(ctx, 'balance(relay): ' + channel.channelKey + ' endpoint 写回失败（' + String(error && error.message ? error.message : error) + '）')
  }
  logHost(ctx, 'balance(relay): ' + channel.channelKey + ' 自动探测命中 ' + hit.endpoint + ' → ' + hit.parsed.total + ' ' + hit.parsed.currency)
  return {
    ok: true,
    at: now,
    source: 'generic-relay',
    provider: channel.channelKey,
    currency: hit.parsed.currency.length > 0 ? hit.parsed.currency : channel.currency,
    total: hit.parsed.total,
    feeMultiplier: channel.feeMultiplier,
    parts: [],
  }
}

/* ------------------------------------------------------------ Magpie 网关余额 */

/** Magpie 网关地址：`MAGPIE_URL` / `MAGPIE_BASE_URL` 优先，默认本机 3425，去掉尾斜杠。 */
function magpieBaseUrl() {
  const raw = process.env.MAGPIE_URL ?? process.env.MAGPIE_BASE_URL
  const text = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : 'http://127.0.0.1:3425'
  return text.replace(/\/+$/, '')
}

function magpieErrorText(error) {
  return error !== null && error !== undefined && typeof error.message === 'string' ? error.message : 'request-failed'
}

async function fetchMagpieJson(path, timeoutMs) {
  const response = await fetch(magpieBaseUrl() + path, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error('http-' + String(response.status))
  return await response.json()
}

/** 这个 provider 在 quotas 里是不是订阅型（用于失败态判断要不要用积分口径）。 */
function isSubscriptionProvider(quotasData, providerName) {
  const list = quotasData !== null && quotasData !== undefined && Array.isArray(quotasData.data) ? quotasData.data : []
  const want = String(providerName === undefined || providerName === null ? '' : providerName).toLowerCase()
  return list.some((one) => one !== null && one !== undefined
    && typeof one.provider === 'string' && one.provider.toLowerCase() === want
    && one.kind === 'subscription')
}

/**
 * provider = magpie / remote-magpie 时的余额查询。
 *
 * 链路：`/v1/magpie/quotas`（零配置、无需 API Key）→ 用模型 `owned_by` / 最近成功请求的
 * 实际 provider 定上游 → 用会话 route 定「具体账号」→ `balance-api.js` 的纯解析归一化。
 * 定位不到账号时按该 provider 的账号池汇总，绝不拿别家的 key / 别家的数字充数。
 */
async function queryMagpieBalance(ctx, now, options) {
  const opts = options === undefined || options === null ? {} : options
  const model = typeof opts.model === 'string' ? opts.model : ''
  const session = typeof opts.session === 'string' ? opts.session : ''
  /* DSH 的 provider 名（如 selen）本身可能就是 Magpie 的上游名；但它只是提示，最终还要
     以 quotas 里真实存在的 provider 为准（见下面解析）。 */
  const providerHint = typeof opts.providerHint === 'string' && opts.providerHint.trim().length > 0
    ? opts.providerHint.trim()
    : ''
  /* 五个只读端点并发：最坏也只等一个 8 秒，而不是串行 40 秒。
     quotas 必须有；models / route / accounts / usage/requests 失败不影响主流程
     （provider 有前缀 / 最近成功请求兜底、账号可退回池汇总；accounts 失败时不过滤停用账号）。 */
  const settled = await Promise.allSettled([
    fetchMagpieJson('/v1/magpie/quotas', MAGPIE_FETCH_TIMEOUT_MS),
    fetchMagpieJson('/v1/models', MAGPIE_FETCH_TIMEOUT_MS),
    session.length > 0
      ? fetchMagpieJson('/v1/magpie/route?session=' + encodeURIComponent(session), MAGPIE_FETCH_TIMEOUT_MS)
      : Promise.resolve(null),
    fetchMagpieJson('/v1/magpie/accounts', MAGPIE_FETCH_TIMEOUT_MS),
    fetchMagpieJson('/v1/magpie/usage/requests?limit=20', MAGPIE_FETCH_TIMEOUT_MS),
  ])
  if (settled[0].status !== 'fulfilled') {
    const why = settled[0].reason
    logHost(ctx, 'balance(magpie): 连不上网关 ' + magpieBaseUrl() + '（' + magpieErrorText(why) + '）')
    return { ok: false, at: now, reason: 'magpie-unreachable', provider: 'magpie' }
  }
  const quotas = settled[0].value
  const models = settled[1].status === 'fulfilled' ? settled[1].value : null
  const routeJson = settled[2].status === 'fulfilled' ? settled[2].value : null
  const accounts = settled[3].status === 'fulfilled' ? settled[3].value : null
  const usageRequests = settled[4].status === 'fulfilled' ? settled[4].value : null
  /* 余额查询本来就会取 route：顺手更新当前档位，供台账按同一档位计价（没带档位就不动旧记录）。 */
  if (routeJson !== null) {
    const tierInfo = magpieTierFromRoute(routeJson)
    if (tierInfo.tier !== null || tierInfo.description !== null) {
      noteMagpieSessionTier(session, tierInfo.tier, tierInfo.description)
    }
  }
  /* 模型归属：/v1/models 的 owned_by 是权威；拿不到再退回模型 id 前缀。
     providerHint **只作提示**：若 quotas 里没有这个 provider，就回退到模型归属，
     避免 hint 把模型算到错的平台（典型：hint=orbi，网关里实际叫 orbis）。
     别名表处理 DSH 与 Magpie 的命名差异。 */
  const providerAlias = (name) => {
    if (typeof name !== 'string') return name
    const text = name.trim()
    return text.toLowerCase() === 'orbi' ? 'orbis' : text
  }
  let providerName = providerHint.length > 0 ? providerAlias(providerHint) : null
  if (providerName !== null && magpieQuotaEntries(quotas, providerName).length === 0) providerName = null
  if (providerName === null) {
    const byModel = magpieModelProvider(models, model)
    providerName = byModel === null ? null : providerAlias(byModel)
  }
  if (providerName === null) {
    const byPrefix = magpieModelPrefix(model)
    providerName = byPrefix === null ? null : providerAlias(byPrefix)
  }
  /* owned_by / 前缀都可能命不中 quotas：`owned_by=work`（前缀也只取第一段=work），
     而 quotas 里是 `work/codex`。此时按「模型 id 的最长前缀」匹配 quotas.provider
     （通用最长前缀逻辑，不写死任何站名；任何 `<provider>/<model>` 形模型都适用）。 */
  if (providerName === null || magpieQuotaEntries(quotas, providerName).length === 0) {
    const byLongest = magpieModelQuotaProvider(quotas, model)
    if (byLongest !== null) providerName = providerAlias(byLongest)
  }
  /* 模型也认不出时保留 hint 作为诊断用的最后候选（让下游如实报 provider-not-found）。 */
  if (providerName === null && providerHint.length > 0) providerName = providerAlias(providerHint)
  /* 路由组（如 group/deepseek-flash）的 /v1/models owned_by 只是静态归属，可能仍写着上一家；
     /v1/magpie/usage/requests 的 rows 最新在前，同一 req 最近一条成功请求的 provider 才是
     当前实际走的上游。只有该 provider 在 quotas 里确有条目才采用（覆盖上面的静态推导），
     读不到或形状不对就完全回退旧逻辑。这里只认 provider，不拿那条请求的账号做绑定。 */
  const accountsValid = accounts !== null && accounts !== undefined && typeof accounts === 'object' && Array.isArray(accounts.data)
  const filteredQuotas = magpieFilterActiveQuotas(quotas, accounts)
  const recentProvider = magpieRecentProvider(usageRequests, model)
  if (recentProvider !== null) {
    const recentName = providerAlias(recentProvider)
    /* 最近 provider 的条目若全是停用账号：不覆盖，保留上面推导出的原 provider（原逻辑），
       不能把本来能显示的余额换成 magpie-no-active-accounts 失败态。 */
    if (magpieQuotaEntries(quotas, recentName).length > 0
      && magpieQuotaEntries(filteredQuotas, recentName).length > 0) providerName = recentName
  }
  if (providerName === null) {
    logHost(ctx, 'balance(magpie): 认不出模型 ' + model + ' 属于哪个上游')
    return { ok: false, at: now, reason: 'magpie-unknown-model', provider: 'magpie' }
  }
  /* 具体账号只认「会话 route」——网关明确回答"这个会话走哪个账号"才用。
     **不再拿 /usage/requests 的全局最新行兜底**：账号池里每次请求都可能换号，
     那条最新行可能是别的会话/子代理刚用过的账号，显示出来就是"别人的额度还跳动"。
     路由拿不到时交给 magpieBalanceOf：单账号用它，多账号稳定显示池合计（气泡逐账号列出）。 */
  const account = magpieAccountFromRoute(routeJson)
  /* 只统计启用账号：accounts 有效时按它过滤 quotas（仅过滤 accounts 中出现的 provider；
     pin 按 provider+pin 隔离优先，其次 provider+user 对 label，无 pin/user 的 provider 级条目看是否有启用账号），
     总数、rewards 行与 route 选中的账号都只来自启用账号；accounts 失败/形状无效则不过滤。 */
  if (accountsValid && magpieQuotaEntries(quotas, providerName).length > 0
    && magpieQuotaEntries(filteredQuotas, providerName).length === 0) {
    logHost(ctx, 'balance(magpie): ' + providerName + ' 没有启用中的账号')
    return {
      ok: false, at: now, reason: 'magpie-no-active-accounts', provider: 'magpie',
      upstream: providerName,
      isCredits: isSubscriptionProvider(quotas, providerName),
    }
  }
  const parsed = magpieBalanceOf(filteredQuotas, { provider: providerName, providerName: providerName, account: account })
  if (parsed.ok !== true) {
    logHost(ctx, 'balance(magpie): ' + providerName + ' 查不到余额（' + String(parsed.reason) + '）')
    return {
      ok: false, at: now, reason: parsed.reason, provider: 'magpie',
      detail: parsed.detail, upstream: providerName,
      /* 订阅型上游失败时也用积分口径（不带货币符号），免得订阅会话失败态冒出 ¥ */
      isCredits: isSubscriptionProvider(quotas, providerName),
    }
  }
  const value = {
    ok: true, at: now, source: 'magpie-quotas', provider: 'magpie',
    upstream: providerName, account: parsed.account,
    currency: parsed.currency, total: parsed.total,
    isCredits: parsed.isCredits === true, isPercent: parsed.isPercent === true,
    parts: parsed.parts,
    ...(parsed.windows === undefined ? {} : { windows: parsed.windows }),
    toppedUp: parsed.toppedUp === undefined ? '0.00' : parsed.toppedUp,
    granted: parsed.granted === undefined ? '0.00' : parsed.granted,
    ...(parsed.rewards === undefined ? {} : { rewards: parsed.rewards }),
  }
  logHost(ctx, 'balance(magpie): ' + providerName + (parsed.account === null ? '(池汇总)' : '(' + parsed.account + ')') + ' → ' + String(value.total))
  return value
}

/* force 目前不改变行为（余额不缓存，每次请求都现查），但客户端点开气泡时会带 force=1
   表达"强制刷新"，保留该形参以维持 HTTP 契约，避免为省一个参数去动客户端回调。 */
async function queryBalance(ctx, force, provider, model, relay, session) {
  const now = Date.now()
  const hasProvider = typeof provider === 'string' && provider.trim().length > 0
  /* Magpie 是本机聚合网关：直接查它的 /v1/magpie/quotas，按模型/账号精准定位。 */
  if (typeof provider === 'string' && relayIsMagpie(provider)) {
    return queryMagpieBalance(ctx, now, { model: model, session: session })
  }
  /* relay 指向 Magpie 类平台时同理：拿会话里实际的模型去定位上游与账号。 */
  if (typeof relay === 'string' && relayIsMagpie(relay)) {
    return queryMagpieBalance(ctx, now, { model: model, session: session })
  }
  /* 第三方平台档案：channelKey 是**平台名**（一个平台一条，可被多个模型复用）。
     查找顺序 relay → provider → model；非法/找不到的档位直接跳过、走下一档与原逻辑。
     Magpie 通道永远不查余额（上面已拦 provider，这里再挡配置键）。 */
  const hasRelay = typeof relay === 'string' && relay.trim().length > 0
  if (hasProvider === true || hasRelay === true) {
    const relayConfig = readRelayConfig()
    const channels = relayConfig === null ? [] : relayConfig.channels
    /* 地址为空的平台档案仍然保留（只按倍率计费 / 等待首次自动探测），首次查询会并发探测候选端点；
       优先用第一个有地址的档位，全部都没有地址时明确返回「无余额端点」，不落到 Magpie 查询。 */
    const emptyEndpoint = (one) => one !== undefined && relayIsMagpie(one.channelKey) !== true
      && (typeof one.endpoint !== 'string' || one.endpoint.length === 0)
    const usable = (one) => one !== undefined && relayIsMagpie(one.channelKey) !== true
      && typeof one.endpoint === 'string' && one.endpoint.length > 0
    const exact = (key) => (typeof key === 'string' && key.trim().length > 0
      ? channels.find((one) => one.channelKey === key)
      : undefined)
    const byRelay = exact(relay)
    /* provider 名只有在宿主确实提供凭据服务时才算平台档案：
       否则一个与全局 relay-balance.json 里同名的 provider（如 orbi）会被当成平台通道，
       抢先拦截本来该走 Magpie providerHint 的查询。显式 relay 参数不受此限。 */
    const providerPlatform = hasProvider === true && relayCredentials(ctx) !== null
    const byProvider = providerPlatform ? exact(provider) : undefined
    /* 模型名回退：先精确，再按紧凑串宽容匹配（前缀/分隔符写法不同也能命中同一模型）。 */
    let byModel = exact(model)
    if (usable(byModel) !== true && typeof model === 'string' && model.trim().length > 0) {
      const compact = compactModelName(model)
      byModel = compact.length > 0
        ? channels.find((one) => relayIsMagpie(one.channelKey) !== true && compactModelName(one.channelKey) === compact)
        : undefined
    }
    const matches = [byRelay, byProvider, byModel]
    /* 直连余额失败时，若该中转站同时配置在 Magpie 里（quotas 有 provider 条目/百分比），
       则透传 Magpie 查到的余额。不写站名、不伪造值：只有 Magpie 明确查不到才返回原 relay 失败。 */
    const magpieFallback = async (channelKey) => {
      const fromMagpie = await queryMagpieBalance(ctx, now, { model: model, session: session, providerHint: channelKey })
      /* 命中值得返回时打 viaMagpie:true（source 仍 'magpie-quotas'），让前端/调用方识别这是 Magpie 兜底。 */
      if (fromMagpie.ok === true) return Object.assign({}, fromMagpie, { viaMagpie: true })
      if (fromMagpie.reason === 'magpie-provider-not-found' || fromMagpie.reason === 'magpie-unknown-model') return null
      return null
    }
    for (const one of matches) {
      if (usable(one) === true) {
        const relayResult = await queryRelayBalance(ctx, one, now)
        if (relayResult !== null && relayResult.ok === true) return relayResult
        const fromMagpie = await magpieFallback(one.channelKey)
        if (fromMagpie !== null) return fromMagpie
        return relayResult
      }
    }
    const emptyHit = matches.find((one) => emptyEndpoint(one) === true)
    if (emptyHit !== undefined) {
      const discovered = await queryDiscoveredRelayBalance(ctx, now, emptyHit)
      if (discovered !== null) return discovered
      /* 首次自动探测失败后，再用该平台自身的 relayProviderBaseUrl + provider 的 key 走一次
         通用中转站探测（不跨站、不拿别家 baseURL）。成功就返回；仍失败原样报 relay-endpoint-empty。 */
      const platformBase = relayProviderBaseUrl(ctx, emptyHit.channelKey)
      if (platformBase !== null) {
        const platformKey = await resolveGenericRelayKey(ctx, emptyHit.channelKey, null, platformBase)
        if (platformKey !== null) {
          const fromGeneric = await queryGenericRelayBalance(ctx, now, emptyHit.channelKey, {
            baseURL: platformBase,
            key: platformKey,
          })
          if (fromGeneric !== null) return fromGeneric
        }
      }
      /* 直连 discovered/generic 都失败：若该平台同时配置在 Magpie 里，透传 Magpie 余额；
         Magpie 明确查不到（provider-not-found/unknown-model）才原样报 relay-endpoint-empty。 */
      const fromMagpie = await queryMagpieBalance(ctx, now, { model: model, session: session, providerHint: emptyHit.channelKey })
      if (fromMagpie.ok === true) return Object.assign({}, fromMagpie, { viaMagpie: true })
      return { ok: false, at: now, reason: 'relay-endpoint-empty', provider: emptyHit.channelKey }
    }
  }

  /* 已知 provider 只按 provider 名匹配；provider 为空时**绝不按模型名猜厂商**：
     先用模型页配置的 baseURL 反查归属，且必须唯一确定，否则直接横杠。 */
  let chain = []
  let adapter = null
  let adapterBaseURL = null
  if (hasProvider === true) {
    chain = adaptersFor(provider, '')
    adapter = chain.length > 0 ? chain[0] : null
    const configuredBaseURL = providerBaseUrlFor(ctx, provider)
    /* 官方适配器只绑定精确官方主机：provider 名恰好含官方关键词、但模型页指向第三方
       自定义 baseURL 时，按中转站处理（走下面的通用探测/平台档案），绝不借官方 key。 */
    if (adapter !== null && adapter.local !== true
      && configuredBaseURL !== null && officialBaseUrlForAdapter(adapter, configuredBaseURL) === null) {
      logHost(ctx, 'balance: ' + provider + ' 的 baseURL 不是 ' + adapter.id + ' 官方地址，按中转站处理')
      chain = []
      adapter = null
    } else if (adapter !== null) {
      adapterBaseURL = configuredBaseURL
    }
  } else {
    const inferred = inferAdapterFromConfiguredBaseUrls(ctx)
    if (inferred === null) {
      logHost(ctx, 'balance: 没有 provider，且模型页 baseURL 无法唯一确定厂商，不显示余额')
      return { ok: false, at: now, reason: 'unknown-platform' }
    }
    chain = adaptersFor(inferred.adapterId, '')
    adapter = chain.length > 0 ? chain[0] : null
    adapterBaseURL = inferred.baseURL
    if (adapter !== null) {
      logHost(ctx, 'balance: 没有 provider，按模型页 baseURL 判定为 ' + inferred.adapterId)
    }
  }
  if (adapter === null && hasProvider === false) {
    return { ok: false, at: now, reason: 'unknown-platform' }
  }
  if (adapter !== null && adapter.local === true) {
    const local = await queryLocalAdapter(ctx, adapter, now, provider)
    /* 这个平台的计量单位是积分，失败态也要带上：客户端据此决定不拼货币符号 */
    const value = local.ok === true ? local : Object.assign({}, local, { isCredits: true })
    return value
  }
  if (adapter !== null && adapter.id !== 'deepseek') {
    /* 本地路由型适配器（积分）不走这条：它没有外部端点，且上面已经单独处理过 */
    const targets = chain.filter((one) => one.local !== true)
    if (targets.length === 0) return { ok: false, at: now, reason: 'unknown-platform' }
    /* **并发**发起整条链（不是逐条 await）：两条路互斥，同一账号只可能有一条能解析出
       结果，所以并发不会串味，却省掉"第一条白等"的那段（旧写法第一条慢就一路慢）。
       定案按**固定优先级**（配额优先，不看谁先返回），见 pickChainHit。 */
    const hit = await pickChainHit(ctx, targets, now, adapterBaseURL)
    if (hit.attempt.ok === true && hit.index > 0) {
      /* 链尾（配额）命中是**主路径**，不是异常回退：配额优先于现金余额是用户拍板的规则 */
      logHost(ctx, 'balance(' + targets[hit.index].id + '): 按固定优先级采用这条（配额优先）')
    }
    return hit.attempt
  }

  /* 会话明确在用别的平台、但这个平台认不出来时不硬凑：硬凑会把 DeepSeek 的余额
     当成对方的余额显示（比不显示更误导）。 */
  if (adapter === null && hasProvider) {
    /* 通用中转站：不依赖 Magpie，从 DSH 的 provider 配置（settings.describe）拿 baseURL + key，
       并发探测 /v1/usage、/v1/user/self、credit_grants、/v1/credits；全失败再走 Magpie 兜底。 */
    const genericConfig = providerConfigFromSettings(ctx, provider)
    if (genericConfig !== null) {
      const genericKey = await resolveGenericRelayKey(ctx, provider, genericConfig.apiKeyEnv, genericConfig.baseURL)
      if (genericKey !== null) {
        const fromGeneric = await queryGenericRelayBalance(ctx, now, provider, {
          baseURL: genericConfig.baseURL,
          key: genericKey,
        })
        if (fromGeneric !== null) return fromGeneric
      }
    } else {
      /* settings 里取不到 provider 配置时（模型页没有该 provider 的条目），用 cordis.patch.yml 的
         baseURL + 按引用名解析的 key 再探一次通用中转站端点。对所有自定义 provider 生效。 */
      const patchBase = providerBaseUrlOf(provider)
      if (typeof patchBase === 'string' && patchBase.trim().length > 0) {
        const patchKey = await resolveGenericRelayKey(ctx, provider, null, patchBase.trim())
        if (patchKey !== null) {
          const fromPatch = await queryGenericRelayBalance(ctx, now, provider, {
            baseURL: patchBase.trim(),
            key: patchKey,
          })
          if (fromPatch !== null) return fromPatch
        }
      }
    }
    /* 内置适配器认不出的自定义 provider 也可能挂在 Magpie 网关：
       拿 provider 名直接问，明确"查不到"才退回未知平台；上游明确报错则原样返回。 */
    const fromMagpie = await queryMagpieBalance(ctx, now, { model: model, session: session, providerHint: provider })
    if (fromMagpie.ok === true) return fromMagpie
    if (fromMagpie.reason !== 'magpie-provider-not-found'
      && fromMagpie.reason !== 'magpie-unknown-model'
      && fromMagpie.reason !== 'magpie-unreachable') {
      return fromMagpie
    }
    const unknown = { ok: false, at: now, reason: 'unknown-platform' }
    logHost(ctx, 'balance: 认不出 ' + provider + ' 属于哪个平台，不显示余额')
    return unknown
  }

  /* DeepSeek 在 DSH 里有两条计费通道，余额必须跟当前会话实际走的那条：
   *   deepseek-account  → 登录账号的额度（官方账号服务）
   *   deepseek-official → 模型页那把 API key 的账户（官方余额接口）
   * 判据只看 provider，与本机配没配 key 无关 —— 装了 key 的机器同样可能在跑账号模式的会话，
   * 反过来拿账号钱包顶替 API key 的账，就会出现「一直在花钱、余额却不动」。 */
  const usesAccountChannel = adapter !== null
    && typeof provider === 'string'
    && provider.toLowerCase().includes('account')
  if (usesAccountChannel) {
    const fromAccount = await queryAccountBalance(ctx)
    if (fromAccount !== null) {
      return fromAccount
    }
    const noAccount = { ok: false, at: now, reason: 'account-unavailable' }
    logHost(ctx, 'balance: 账号通道（' + provider + '）但账号服务不可用')
    return noAccount
  }

  /* 其余 DeepSeek 会话按 API key 计费：余额取这把 key 的账户。
   * 模型页配了 key（credentials 服务 / 环境变量 / .credentials.yaml 任一处有值）就用它；
   * 取不到 key 时**不再**退回 DeepSeek 登录账号钱包 —— 那会把 DeepSeek 账号的余额
   * 当成当前供应商的余额显示（比横杠更误导）。账号通道已在上面单独处理，这里没 key 就显示横杠。 */
  const deepseekAdapter = adapter === null ? adapterFor('deepseek', '') : adapter
  const found = await resolveAdapterKey(ctx, deepseekAdapter)

  if (found.key === null) {
    const missing = { ok: false, at: now, reason: 'no-credential' }
    logHost(ctx, 'balance: 环境变量 / credentials.yaml / credentials 服务都没取到 key，显示横杠')
    return missing
  }

  logHost(ctx, 'balance: 使用来源 ' + String(found.source) + ' 的 key 查询余额')

  try {
    /* 端点与鉴权头也取自 adapter：request 与 parse 都只有一份实现，避免两处漂移。 */
    const spec = deepseekAdapter.request(found.key)
    const response = await fetch(spec.url, {
      method: 'GET',
      headers: spec.headers,
      /* 带凭据的请求绝不跟随重定向。 */
      redirect: 'manual',
      signal: AbortSignal.timeout(BALANCE_FETCH_TIMEOUT_MS),
    })
    if (response.status >= 300 && response.status < 400) {
      const blocked = { ok: false, at: now, reason: 'redirect-not-allowed', source: found.source }
      logHost(ctx, 'balance: 拒绝跟随重定向')
      return blocked
    }
    if (!response.ok) {
      const failed = { ok: false, at: now, reason: 'http-' + String(response.status), source: found.source }
      logHost(ctx, 'balance: HTTP ' + String(response.status))
      return failed
    }
    const data = await response.json()
    /* 与 balance-api.js 的 deepseek adapter 共用同一份解析：两份实现漂移过一次，
       测试打 adapter 那份、生产走这份，绿了也不能证明线上正确。 */
    const parsed = parseDeepSeekBalance(data)
    if (parsed === null) {
      const empty = { ok: false, at: now, reason: 'no-balance-info', source: found.source }
      logHost(ctx, 'balance: 响应里没有 balance_infos')
      return empty
    }
    const grantedRaw = partAmount(parsed.parts, 'granted')
    const toppedUpRaw = partAmount(parsed.parts, 'toppedUp')
    const value = {
      ok: true,
      at: now,
      source: found.source,
      currency: parsed.currency,
      /* 与账号服务那条路同一套显示规则：截断到分，不足一分单独标出 */
      total: formatBalanceAmount(parsed.total),
      subCent: Number(parsed.total) > 0 && Number(parsed.total) < 0.01,
      granted: grantedRaw === undefined ? '0.00' : formatBalanceAmount(grantedRaw),
      toppedUp: toppedUpRaw === undefined ? '0.00' : formatBalanceAmount(toppedUpRaw),
      available: data.is_available === true,
      /* 分币种余额：DeepSeek 的 balance_infos 里可能同时有 CNY 和 USD。
         老字段语义不变；这里额外给底栏拼「¥14.12+$3.17」用。
         只收 total > 0 的（0 与负数都不进 —— 用户拍板「负数也不显示」）。 */
      balances: Array.isArray(parsed.balances)
        ? parsed.balances.map((one) => ({
          currency: one.currency === 'USD' ? 'USD' : 'CNY',
          total: one.total,
          toppedUp: formatBalanceAmount(one.toppedUp),
          granted: formatBalanceAmount(one.granted),
        }))
        : undefined,
    }
    logHost(ctx, 'balance: OK ' + String(value.total) + ' ' + String(value.currency))
    return value
  } catch (error) {
    const detail = error !== null && error !== undefined && typeof error.message === 'string' ? error.message : 'request-failed'
    const failed = { ok: false, at: now, reason: 'request-failed', detail, source: found.source }
    logHost(ctx, 'balance: 请求异常 ' + detail)
    return failed
  }
}

/* ------------------------------------------------------------ 活跃总览 */

/**
 * 峰谷那个字段点开是「活跃总览」：左边看本周每天用了多少，右边看当月每天的活跃度，
 * 而 session 投影只覆盖当前会话，
 * 所以这里扫会话日志把用量收进一份本地台账（`<DSH_HOME>/dsh-status-bar/usage-ledger.json`）。
 *
 * 为什么必须落盘：会话一旦被删除，日志就没了，而周总计必须把已经发生的消耗留住。
 * 台账按「事件」去重（同一 turn/step 只算一次、assistant/message 优先），于是重复扫描不会
 * 重复计数，删掉会话也不会让已记下的数字缩水；窗口是**滚动的「近 7 天」**
 * （见 recentStartMs：今天往前推 6 天，不再对齐自然周）。
 * 全程只读 token 数字，不读正文，台账里也只有数字、没有对话内容。
 */

/**
 * 柱状窗口的起点：**本机时区**今天 00:00 往前推 6 天，也就是「近 7 天」。
 * 这里用的是滚动窗口，不再对齐自然周 —— 用户看到的是最近七天，而不是本周一到现在。
 *
 * 日期一律按**装机者所在时区**算（见 localDateKey 的说明），不再固定 UTC+8。
 */
function recentStartMs(now) {
  const d = new Date(now)
  /* 按**日历字段**回退 6 天，不要写 `本地今天 00:00 - 6*24h`：
     有夏令时的时区里，这 6 天中有一天只有 23 小时（春季拨快），
     减固定毫秒会落到 7 天前的 23:00，被 localDateKey 记成前一天 ——
     于是窗口变成「7 天前…昨天」，「今天」那根柱子消失、当天用量落在窗口外。
     实测纽约/伦敦/悉尼/圣地亚哥各错 18 天/3 年（UTC+8 的机器上永远看不到）。 */
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - 6).getTime()
}

/** 本月 1 号 00:00（本机时区）的毫秒时间戳。 */
function monthStartMs(now) {
  const d = new Date(now)
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime()
}

const padTwo = (value) => (value < 10 ? '0' + String(value) : String(value))

/** 当年 1 月 1 日 00:00（本机时区）的毫秒时间戳 —— 12 个月的统计要从这里扫起。 */
function yearStartMs(now) {
  const d = new Date(now)
  return new Date(d.getFullYear(), 0, 1).getTime()
}

/**
 * 日期键 'YYYY-MM-DD' —— 按**装机者所在时区**取，与客户端同一口径。
 *
 * 曾经固定用北京时间（UTC+8）：那是 DeepSeek 峰谷计价与账单的口径，但**日期归属**
 * 不该跟着它走 —— 使用者看的是自己日历上的「今天/昨天」，UTC+8 装机时两地一致，
 * 非 UTC+8 的机器上活跃总览会整体错一天（今天那格高亮成昨天、未来/过去的灰阶也偏）。
 *
 * 注意区分两件事，别把这里改回去：
 *   · **日期归属**（这条函数）＝ 装机者时区，纯粹是给人看的日历。
 *   · **峰谷计价**（isPeakTime）＝ 北京时间，那是 DeepSeek 的官方计费规则，与装机位置无关。
 */
function localDateKey(ms) {
  const date = new Date(ms)
  return date.getFullYear() + '-' + padTwo(date.getMonth() + 1) + '-' + padTwo(date.getDate())
}

/* 官方参考价（CNY / 每百万 tokens），与客户端价格表同源、与官方定价页一致。
   只列有明确价格的 DeepSeek 模型；其它 provider（智谱、小米等）没有可靠价格，不计入花费。 */
const TOKEN_PRICES = {
  peak: {
    'deepseek-flash': { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
    'deepseek-v4-pro': { input: 9, cacheRead: 0.3, cacheWrite: 0, output: 27 },
  },
  offPeak: {
    'deepseek-flash': { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
    'deepseek-v4-pro': { input: 4.5, cacheRead: 0.15, cacheWrite: 0, output: 13.5 },
  },
}

/**
 * 客户端上报的价格库（localStorage 里那份，用户可增删改）。
 *
 * 为什么 host 要收下它：活跃总览的 cost 是 host 扫会话日志时**当场算好写进台账**的，
 * 以前只认上面那张硬编码表 —— 用户在设置页加的模型（如 WorkBuddy 的
 * `Deepseek-V4.1-Flash`）在底栏能算，在活跃总览却恒为 0（实测 2026-10-07）。
 * 客户端启动/改价时 POST 过来，两边就用同一份价格。
 *
 * 形状：{ 模型名: { peak: {...}, offPeak: {...} } }，与客户端 normalizePrice 之后一致。
 * 为 null 表示还没收到，此时回退到 TOKEN_PRICES。
 */
let clientPrices = null

/* 台账里存在自定义价目、但重启后无法完整恢复：在客户端重新上报之前，不拿内置价
   去给任何用量/欠账定价（宁可先挂未定价，也不能用错价永久结算）。 */
let priceBookUnresolved = false

/* 当前**真正生效**的那份价格库的指纹：只在 queueLedgerJob 里读写。
   价格上报靠它判断"这次上报是不是真的改了价" —— 快照若取在队列外，
   两个并排上报会各拿一份旧快照、双双报"已变更"（实测残留，只影响返回值与日志）。 */
let activePriceFingerprint = null

/* ---------------------------------------- 模型名匹配（与客户端 lib/client.js 同规则） */

/**
 * 模型名切成词元：忽略大小写，分隔符（- . _ 空格等）都当边界。
 * `DeepSeek-V4.1-Flash-SG` → ['deepseek','v4','1','flash','sg']
 */
function modelNameTokens(name) {
  return typeof name === 'string'
    ? name.toLowerCase().split(/[^a-z0-9]+/).filter((one) => one.length > 0)
    : []
}

/** 词元是否对得上：**完全相等**（大小写已经在切词时归一）。 */
function tokenMatches(needle, hay) {
  return needle === hay
}

/**
 * 模型名「紧凑串」：小写 → 取最后一个 `/` 之后（去掉 provider 前缀）→ 只留 [a-z0-9]。
 * 用于宽容匹配：`remote-magpie/group/claude-opus-5-5` 与价格键 `claude-opus-5.5`
 * 都归一化成 `claudeopus55`。必须完全相等才算命中 —— `deepseek-v4` 不会命中 `deepseek-v4-pro`。
 */
function compactModelName(name) {
  if (typeof name !== 'string') return ''
  const lower = name.toLowerCase()
  const slash = lower.lastIndexOf('/')
  return (slash >= 0 ? lower.slice(slash + 1) : lower).replace(/[^a-z0-9]/g, '')
}

/** 一条价格是不是"什么都没填"：两档四项加起来是 0。用来把未定价的条目挡在匹配之外。 */
function priceIsBlank(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return true
  const tier = (one) => (one === null || one === undefined ? 0
    : numOrZero(one.input) + numOrZero(one.cacheRead) + numOrZero(one.cacheWrite) + numOrZero(one.output))
  return tier(entry.peak) + tier(entry.offPeak) === 0
}

/**
 * 这条价格里**有没有任何一格是数字**（= 用户真的填过）。八格全是 null（只在设置页点过
 * 「添加」还没填价就收起了）的条目**两轮匹配都不该算数**，否则第二轮兜底会把它当成
 * "明确设 0"，该模型的费用被静默算成 ¥0。要区分 null 与 0，`sanitizePriceBook`
 * 必须把 null 原样带进来（不能压成 0）。
 */
function hasAnyPriceValue(entry) {
  if (entry === null || entry === undefined || typeof entry !== 'object') return false
  const tiers = [entry.peak, entry.offPeak]
  for (let i = 0; i < tiers.length; i += 1) {
    const one = tiers[i]
    if (one === null || one === undefined || typeof one !== 'object') continue
    if (typeof one.input === 'number' || typeof one.cacheRead === 'number'
      || typeof one.cacheWrite === 'number' || typeof one.output === 'number') return true
  }
  return false
}

/**
 * 一轮匹配：① 同名单独先行；②③（子串命中与词元全含命中）**合并评选**，
 * 按 weight = 词元数 * 1000 + 键名长度 取最具体的那个 —— 不能分档跑，
 * 否则模型名里含一个短键（如 flash）就会把更具体的长键挤掉。
 * 含数字的键只允许子串命中，不走词元档。
 * skipBlank=true 时跳过"还没定价"（整条全 0）的条目。
 */
function matchPriceKeyOnce(book, model, skipBlank) {
  const keys = Object.keys(book)
  const lower = model.toLowerCase()
  /* 空键不参选；八格全 null 的条目两轮都不参选；skipBlank 那轮再跳过"有数字但总和 0"的条目 */
  const usable = (key) => key.length > 0
    && hasAnyPriceValue(book[key]) === true
    && (skipBlank !== true || priceIsBlank(book[key]) !== true)
  /* ① 同名：单独先行，最高优先 */
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i].toLowerCase() === lower && usable(keys[i])) return keys[i]
  }
  /* ①b 紧凑串完全相等：带 provider 前缀（remote-magpie/group/…）或分隔符写法不同
     （claude-opus-5-5 vs 5.5）的模型名命中同一价格条目。
     放在同名词元匹配之前，但用一个更严格的判据（整串相等），不会抢掉更具体的键。 */
  const compactModel = compactModelName(model)
  if (compactModel.length > 0) {
    for (let i = 0; i < keys.length; i += 1) {
      if (usable(keys[i]) === true && compactModelName(keys[i]) === compactModel) return keys[i]
    }
  }
  /* ②③ 一次评选：子串命中的键与词元全含命中的键放在一起比 weight，取最具体的那个。
     不能按"先全部子串、再全部词元"两轮跑 —— 那样模型名里只要含一个短键（如 flash），
     就会把更具体的 deepseek-flash（只能靠词元档命中）挤掉。
     含数字的键（如 deepseek-v4-pro）只允许子串命中，不走词元档。 */
  const tokens = modelNameTokens(model)
  const weightOf = (key) => modelNameTokens(key).length * 1000 + key.length
  let best = null
  let bestWeight = -1
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]
    if (usable(key) !== true) continue
    let hit = lower.indexOf(key.toLowerCase()) !== -1
    if (hit !== true && /[0-9]/.test(key) !== true) {
      const want = modelNameTokens(key)
      if (want.length > 0) {
        hit = true
        for (let k = 0; k < want.length; k += 1) {
          let found = false
          for (let m = 0; m < tokens.length; m += 1) {
            if (tokenMatches(want[k], tokens[m]) === true) { found = true; break }
          }
          if (found !== true) { hit = false; break }
        }
      }
    }
    if (hit !== true) continue
    const weight = weightOf(key)
    if (weight > bestWeight) { bestWeight = weight; best = key }
  }
  return best
}

/**
 * 价格键 → 模型名：① 同名最优先；② 子串命中与③ 词元全含命中**合并评选**，取最具体的那个；
 * 名字里含数字的键（如 `deepseek-v4-pro`）只认子串，不做词元匹配 ——
 * 版本号不同的 pro 是另一个模型、另一个价，不该被旧版号吃掉。
 *
 * 为什么必须有词元档：默认键叫 `deepseek-flash`，而会话日志里记的是
 * `deepseek-v4.1-flash-sg` / `deepseek-v41-flash` —— 版本号插在中间，子串匹配命不中，
 * 那笔用量就会被当成"没有单价"（记欠账），默认价等于白配。
 *
 * **分两轮**：第一轮跳过"还没填价"（整条全 0）的条目 —— 用户加了条目但没填价，
 * 不该把该模型的费用算成 0；第一轮一无所获时才放开，让"明确把某模型定为 0 价"仍算得出来。
 * **必须与客户端 lib/client.js 的 pickPriceKey 逐条同规则**，否则底栏与活跃总览会算出两个价。
 */
function pickPriceKey(book, model) {
  if (book === null || book === undefined || typeof book !== 'object') return null
  if (typeof model !== 'string' || model.length === 0) return null
  const keys = Object.keys(book)
  if (keys.length === 0) return null
  const strict = matchPriceKeyOnce(book, model, true)
  if (strict !== null) return strict
  return matchPriceKeyOnce(book, model, false)
}

/**
 * 在一份价格库里按模型名查单价（匹配规则见 pickPriceKey）。
 *
 * 收 book 而不是直接读全局：迁移回扫要用**台账指纹还原出来的旧价目表**判断
 * "当时这个模型有没有价"，与"现在有没有价"是两回事。
 * 只从 Object.keys 里取键，模型名撞上 'constructor' / 'toString' 这类原型属性也拿不到东西。
 */
function priceEntryIn(book, model) {
  const key = pickPriceKey(book, model)
  return key === null ? null : book[key]
}

/**
 * 回扫描专用：按**当时那套规则**判断"这个模型当时有没有价"。
 *
 * v1/v2 的计价只认精确键名（内置表 `TOKEN_PRICES.peak[model]`、客户端价格库 `book[model]`），
 * 到本次改造之前只多了一步子串匹配；词元匹配与"最具体评选"都是这次才加的。
 * 用新规则回扫，会把"当年因名字对不上而记 0"的用量误判成"当时有价"直接跳过 ——
 * 那批钱就永远补不回来，而它们恰恰是这次加词元匹配要救的那类模型（实测缺陷）。
 */
function legacyPriceEntryIn(book, model) {
  if (book === null || book === undefined || typeof book !== 'object') return null
  if (typeof model !== 'string' || model.length === 0) return null
  if (Object.prototype.hasOwnProperty.call(book, model) === true) return book[model]
  const lower = model.toLowerCase()
  const keys = Object.keys(book)
  for (let i = 0; i < keys.length; i += 1) {
    if (keys[i].length > 0 && lower.indexOf(keys[i].toLowerCase()) !== -1) return book[keys[i]]
  }
  return null
}

/** 当前生效价格库里的单价（记账与补算都走它）。 */
function priceEntryFor(model) {
  return priceEntryIn(activePriceBook(), model)
}

/* 2026 年法定节假日（国务院通知，与 /api/holidays 抓到的是同一份）：这些天全天按空闲价 */
const CN_HOLIDAYS_2026 = [
  '2026-01-01', '2026-01-02', '2026-02-16', '2026-02-17', '2026-02-18', '2026-02-19', '2026-02-20',
  '2026-02-23', '2026-04-06', '2026-05-01', '2026-05-04', '2026-05-05', '2026-06-19', '2026-09-25',
  '2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06', '2026-10-07',
]

/** 高峰时段：北京时间周一至周五 9:00-12:00、14:00-18:00，法定节假日与周末全天按空闲价。 */
const PEAK_WINDOWS = [[9, 12], [14, 18]]

/* 抓到的法定节假日会落到 <DSH_HOME>/dsh-status-bar/holidays.json。
   host 的时段判定必须与客户端用同一份假期表：内置表只覆盖 2026，客户端却能把新一年的
   假期存进配置 —— 两边不一致时，2027 年起同一天底栏按空闲价、活跃总览按高峰价，差一倍
   （实测缺陷，用户点「更新节假峰谷」也修不了 host）。 */
function holidaysPath() {
  return join(dshHome(), 'dsh-status-bar', 'holidays.json')
}

let extraHolidays = null

/** 落盘过的法定节假日（带缓存）；文件不存在或读不动就当没有这回事。 */
function extraHolidayDays() {
  if (extraHolidays !== null) return extraHolidays
  const parsed = readJsonObjectFile(holidaysPath())
  extraHolidays = parsed !== null && Array.isArray(parsed.days)
    ? parsed.days.filter((one) => typeof one === 'string')
    : []
  return extraHolidays
}

/** 把抓到/同步来的节假日并进落盘文件（按日期去重排序），下次启动仍然生效。 */
function saveHolidayDays(days) {
  const merged = extraHolidayDays().slice()
  for (let i = 0; i < days.length; i += 1) {
    if (typeof days[i] === 'string' && merged.indexOf(days[i]) === -1) merged.push(days[i])
  }
  merged.sort()
  try {
    const dir = join(dshHome(), 'dsh-status-bar')
    const target = holidaysPath()
    const temp = target + '.tmp'
    mkdirSync(dir, { recursive: true })
    /* 原子写：直接覆盖时进程被中断会留下截断文件，下次启动读出空表，
       再保存就把原有假期永久丢掉（writeLedger 用的是同一套 temp+rename）。 */
    writeFileSync(temp, JSON.stringify({ updatedAt: Date.now(), days: merged }), 'utf8')
    renameSync(temp, target)
  } catch (error) {
    /* 写不进去不影响本次使用：内存里已经记下了 */
  }
  extraHolidays = merged
  return merged
}

/** 这一天是不是法定节假日：内置 2026 表 ∪ 抓取落盘的表。 */
function isLegalHoliday(key) {
  if (CN_HOLIDAYS_2026.indexOf(key) >= 0) return true
  return extraHolidayDays().indexOf(key) >= 0
}

function isPeakTime(ms) {
  const date = new Date(ms + 8 * 3600 * 1000)
  const key = date.getUTCFullYear() + '-' + padTwo(date.getUTCMonth() + 1) + '-' + padTwo(date.getUTCDate())
  if (isLegalHoliday(key) === true) return false
  const weekday = date.getUTCDay()
  if (weekday === 0 || weekday === 6) return false
  const hour = date.getUTCHours()
  for (let i = 0; i < PEAK_WINDOWS.length; i += 1) {
    if (hour >= PEAK_WINDOWS[i][0] && hour < PEAK_WINDOWS[i][1]) return true
  }
  return false
}

/**
 * 内置参考价 → 价格库的形状（{模型: {peak, offPeak}}）。
 *
 * TOKEN_PRICES 是两张按档分开的表（`peak[模型]` / `offPeak[模型]`），而价格库是
 * 一条模型一份两档。两者混用会让查价静默失败 —— 内置模型也算不出钱、回扫时把
 * 已经计过价的用量当成"当时缺价"再补一遍（费用翻倍）。所以内置表必须先转一次。
 */
let builtinBookCache = null

function builtinPriceBook() {
  if (builtinBookCache !== null) return builtinBookCache
  const out = {}
  const names = Object.keys(TOKEN_PRICES.peak)
  for (let i = 0; i < names.length; i += 1) {
    const peak = TOKEN_PRICES.peak[names[i]]
    const offPeak = TOKEN_PRICES.offPeak[names[i]]
    if (peak === undefined && offPeak === undefined) continue
    out[names[i]] = {
      peak: peak !== undefined ? peak : offPeak,
      offPeak: offPeak !== undefined ? offPeak : peak,
    }
  }
  builtinBookCache = out
  return out
}

/** 当前生效的价格库：收到过客户端上报就用它，否则回退到内置参考价（同一形状）。 */
function activePriceBook() {
  if (clientPrices !== null) return clientPrices
  return priceBookUnresolved === true ? {} : builtinPriceBook()
}

/** 把任意来源的金额压成有限数；给不出数就当 0。 */
function numOrZero(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : 0
}

/**
 * 从客户端价格库里认出一份干净的 {模型: {peak, offPeak}}。
 * 客户端来的东西一律当不可信输入：只收形状对的条目，非数一律压成 0，别的字段丢掉。
 * 空库返回 null（视为"没有信息"，不用它覆盖已有价格）。
 */
function sanitizePriceBook(raw) {
  if (raw === null || raw === undefined || typeof raw !== 'object') return null
  /* 空字符串 / null / undefined 一律保留成 null —— "没填"必须与"明确填 0"区分开，
     压成 0 的话匹配与回扫都会把空条目当成"用户把价定成了 0"。 */
  const keep = (value) => (value === null || value === undefined || value === '' ? null : numOrZero(value))
  const tier = (value) => (value !== null && value !== undefined && typeof value === 'object'
    ? {
      input: keep(value.input),
      cacheRead: keep(value.cacheRead),
      cacheWrite: keep(value.cacheWrite),
      output: keep(value.output),
    }
    : null)
  /* 普通对象字面量，但写入一律走 defineBookEntry：键名是 `__proto__` 时
     `out[name] = {...}` 是**设置原型**而不是建自有属性 —— 那条目会从 Object.keys
     里消失（静默丢条目）、返回对象的原型还被换掉（把不可信输入挂成原型，是原型污染）。
     用 defineProperty 建可枚举的自有属性，行为与其它键名一致。 */
  const out = {}
  const names = Object.keys(raw)
  for (let i = 0; i < names.length; i += 1) {
    /* 空键会命中一切模型名（子串判定里空串人人都"包含"），直接丢掉 */
    if (names[i].length === 0) continue
    const entry = raw[names[i]]
    if (entry === null || entry === undefined || typeof entry !== 'object') continue
    const peak = tier(entry.peak)
    const offPeak = tier(entry.offPeak)
    if (peak === null && offPeak === null) continue
    /* 保留「是否峰谷计价」：没勾的条目是**全天一个价**，计价时两档都要取 peak，
       否则空闲时段会挑到那个没填的档、把费用算成 0（实测缺陷）。缺省按两档。 */
    const code = entry.currency === 'USD' ? 'USD' : (entry.currency === 'CNY' ? 'CNY' : null)
    /* 客户端「中转站」按模型填的费用倍率：非法/缺省按 1；feeConfigured 区分「留空」与「明确填 1」。 */
    const entryFee = relayFeeMultiplierValid(entry.feeMultiplier) ? entry.feeMultiplier : 1
    const feeConfigured = entry.feeConfigured === true
    defineBookEntry(out, names[i], {
      peak: peak !== null ? peak : offPeak,
      offPeak: offPeak !== null ? offPeak : peak,
      tiered: entry.tiered !== false,
      /* 条目币种：**带了就原样保留**（`CNY` / `USD`），没带就**不补**——
         host 算钱只认数值、不看币种（台账与历史都不受影响），币种是客户端用来
         决定"这条按哪种货币填的"；缺省由客户端按它自己的默认币种解释，
         host 不替它决定（否则往返一次多出一个字段，深比较基准会被悄悄改掉）。
         注意：必须保留，不保留就等于清洗时把币种丢了。 */
      ...(code === null ? {} : { currency: code }),
      ...(feeConfigured === true
        ? { feeConfigured: true, feeMultiplier: entryFee }
        : (entryFee === 1 ? {} : { feeMultiplier: entryFee })),
    })
  }
  return Object.keys(out).length === 0 ? null : out
}

/**
 * 价格库指纹：把一份价格库压成一行文本。两个用途 ——
 *   ① 判断"价格有没有变"（变了才去结算欠账）；
 *   ② 迁移回扫时把**当时那份价目表**还原出来（判断某个模型当时有没有价）。
 *
 * 它以前的作用是"不一致就把台账整本丢丢掉重扫"，那会连已经算好的费用一起改掉，
 * 会话日志一旦被删，历史数字就再也算不回来。现在它只读不写、只用来触发补算。
 *
 * 格式（v5 起）：`fp5:` + JSON 数组。`fp4:` 是 3.1.0 的旧格式（null 空单元格被写成 0，
 * 0 与 null 不可分）——只保留 parse 兼容，restore 遇到 fp4 一律按“不确定”等客户端上报。
 * 以前是 `名字:四项:四项|名字:…` 的拼接，两个坑：
 *   · 键名里带 `:`（Ollama 的 `qwen2.5:14b`）或 `|`（`a|b`）会把分隔符吃掉，
 *     `parseFingerprint` 要么整条丢、要么还原出**错的键名** → 回扫把"当年已按自建价
 *     算过钱"的事件误判成"当时缺价"，再补一遍 → 同一笔用量计两次、当天 cost 翻倍；
 *   · 只序列化四项数字，`tiered`（峰谷计价开关）与 `currency` 改了却算不出变化 →
 *     用户把「峰谷计价」改成「全天同价」或换币种时 `changed=false`，欠账一直挂着不结算。
 * JSON 天然带转义，键名不再可能撞上分隔符；`tiered` / `currency` 一起进指纹。
 *
 * 币种按**缺省即 CNY** 归一：host 的 `sanitizePriceBook` 不补默认币种、客户端会落成显式
 * `CNY`，两侧必须算出同一串（见 tests/verify-price-parity.js 的差分断言）。
 * 空单元格记成 JSON null（不是 0）：八格全 null 的空条目与"明确填 0"必须算出不同
 * 指纹，否则改价会被误判成没变。
 */
const FINGERPRINT_MARK = 'fp5:'
const FINGERPRINT_MARK_LEGACY = 'fp4:'

function fingerprintOf(book) {
  const source = book === null || book === undefined ? {} : book
  const names = Object.keys(source).sort()
  const rows = []
  /* null/undefined 是"没填"，0 是"明确填 0"，两者指纹必须不同：都压成 0 的话
     用户把空条目改成 0 价时 changed=false，欠账永远不会结算。 */
  const cellOf = (value) => (value === null || value === undefined || value === ''
    ? null
    : numOrZero(value))
  const tierOf = (t) => (t === null || t === undefined || typeof t !== 'object'
    ? null
    : [cellOf(t.input), cellOf(t.cacheRead), cellOf(t.cacheWrite), cellOf(t.output)])
  for (let i = 0; i < names.length; i += 1) {
    const one = source[names[i]]
    const rawPeak = tierOf(one === null || one === undefined ? null : one.peak)
    const rawOffPeak = tierOf(one === null || one === undefined ? null : one.offPeak)
    if (rawPeak === null && rawOffPeak === null) continue
    /* 两档互相补全，与 `sanitizePriceBook` 同一语义：只给一档的条目（缺省那档为 undefined）
       在库里、在 parse 回来的库里都表现为"两档同价"。不补全的话 `parseFingerprint`
       会把缺档还原成有值的那档，`fingerprintOf(parse(fp)) !== fp` —— 往返不成立，
       而 verify-price-parity 正是靠"指纹往返回到原串"守住格式的。 */
    rows.push([
      names[i],
      rawPeak !== null ? rawPeak : rawOffPeak,
      rawOffPeak !== null ? rawOffPeak : rawPeak,
      one !== null && one !== undefined && one.tiered === false ? 0 : 1,
      one !== null && one !== undefined && one.currency === 'USD' ? 'USD' : 'CNY',
      one !== null && one !== undefined && relayFeeMultiplierValid(one.feeMultiplier) ? one.feeMultiplier : null,
      one !== null && one !== undefined && one.feeConfigured === true ? 1 : 0,
    ])
  }
  return FINGERPRINT_MARK + JSON.stringify(rows)
}

function priceFingerprint() {
  return fingerprintOf(activePriceBook())
}

/**
 * 指纹 → 价格库（fingerprintOf 的逆运算），迁移回扫用它还原"当时的价格库"。
 * 单条形状对不上（不是数组、数字不合法）就跳过那一条；整体为空的返回 null。
 *
 * 三种格式都认：
 *   · `fp5:` 前缀 → 当前格式（JSON，可往返，null 与 0 可区分）；
 *   · `fp4:` 前缀 → 3.1.0/3.1.1 的旧格式（JSON，0 与 null 不可分，只读兼容）；
 *   · 别的（老台账里落盘的旧格式）→ 按老的 `:` / `|` 拼接解析，只为让升级前的
 *     台账还能还原出当年的价目表（解析不出来就返回 null，调用方回退内置表，与旧行为一致）。
 */
function parseFingerprint(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  if (text.startsWith(FINGERPRINT_MARK) === true) return parseFingerprintRows(text.slice(FINGERPRINT_MARK.length))
  if (text.startsWith(FINGERPRINT_MARK_LEGACY) === true) return parseFingerprintRows(text.slice(FINGERPRINT_MARK_LEGACY.length))
  const out = {}
  const segments = text.split('|')
  const tier = (raw) => {
    if (raw === 'x') return null
    const nums = raw.split(',')
    if (nums.length !== 4) return null
    const one = {
      input: Number(nums[0]),
      cacheRead: Number(nums[1]),
      cacheWrite: Number(nums[2]),
      output: Number(nums[3]),
    }
    if (Number.isFinite(one.input) !== true || Number.isFinite(one.cacheRead) !== true
      || Number.isFinite(one.cacheWrite) !== true || Number.isFinite(one.output) !== true) return null
    return one
  }
  for (let i = 0; i < segments.length; i += 1) {
    const fields = segments[i].split(':')
    if (fields.length !== 3) continue
    const peak = tier(fields[1])
    const offPeak = tier(fields[2])
    if (peak === null && offPeak === null) continue
    defineBookEntry(out, fields[0], { peak: peak !== null ? peak : offPeak, offPeak: offPeak !== null ? offPeak : peak })
  }
  return Object.keys(out).length === 0 ? null : out
}

/** 把 `fp5:` / `fp4:` 后面的 JSON 数组还原成价格库。 */
function parseFingerprintRows(text) {
  let rows = null
  try {
    rows = JSON.parse(text)
  } catch (error) {
    return null
  }
  if (Array.isArray(rows) !== true) return null
  const out = {}
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (Array.isArray(row) !== true || row.length < 5) continue
    const name = row[0]
    if (typeof name !== 'string' || name.length === 0) continue
    /* 新指纹把空单元格写成 null；旧指纹是数字（空条目当年被压成 0），两种都认。 */
    const cell = (value) => {
      if (value === null || value === undefined || value === '') return null
      const n = Number(value)
      return Number.isFinite(n) ? n : null
    }
    const tier = (raw) => {
      if (Array.isArray(raw) !== true || raw.length !== 4) return null
      return {
        input: cell(raw[0]),
        cacheRead: cell(raw[1]),
        cacheWrite: cell(raw[2]),
        output: cell(raw[3]),
      }
    }
    const peak = tier(row[1])
    const offPeak = tier(row[2])
    if (peak === null && offPeak === null) continue
    const feeRaw = Array.isArray(row) && row.length > 5 && row[5] !== null && row[5] !== undefined ? Number(row[5]) : null
    const feeConfigured = Array.isArray(row) && row.length > 6 && row[6] === 1
    const entry = {
      peak: peak !== null ? peak : offPeak,
      offPeak: offPeak !== null ? offPeak : peak,
      tiered: row[3] !== 0,
      currency: row[4] === 'USD' ? 'USD' : 'CNY',
    }
    if (feeConfigured === true) {
      entry.feeConfigured = true
      entry.feeMultiplier = relayFeeMultiplierValid(feeRaw) ? feeRaw : 1
    } else if (feeRaw !== null && relayFeeMultiplierValid(feeRaw) && feeRaw !== 1) {
      entry.feeMultiplier = feeRaw
    }
    defineBookEntry(out, name, entry)
  }
  return Object.keys(out).length === 0 ? null : out
}

/** 往价格库里写一条：`__proto__` 这类键名必须建成自有属性（见 sanitizePriceBook 处的说明）。 */
function defineBookEntry(target, name, value) {
  Object.defineProperty(target, name, { value: value, enumerable: true, writable: true, configurable: true })
}

/**
 * 价格条目上的「明确配置过倍率」判据：
 *   · feeConfigured === true → 用 feeMultiplier（非法/缺省按 1）；
 *   · 旧数据没有标记但 feeMultiplier 是非 1 数字 → 按已配置兼容；
 *   · 其余 → null（relay 视为无价，记欠账）。
 */
function relayPriceFee(entry) {
  if (entry === null || entry === undefined) return null
  if (entry.feeConfigured === true) return relayFeeMultiplierValid(entry.feeMultiplier) ? entry.feeMultiplier : 1
  if (relayFeeMultiplierValid(entry.feeMultiplier) && entry.feeMultiplier !== 1) return entry.feeMultiplier
  return null
}

/** 价格条目自己的费用倍率（旧逻辑兼容：没有标记就按 1）。 */
function priceFeeMultiplier(entry) {
  const fee = relayPriceFee(entry)
  return fee === null ? 1 : fee
}

/**
 * 只按价格条目自身单价算「官方参考价」，**不看 provider 归属**。
 * 历史基线（重算前原值）与 v4 按币种重建都必须用它：模型前缀本身现在会把
 * `remote-magpie/...` 判成 relay，若再传 provider='' 走 tokenCost 会得到 0 而不是官方价。
 */
function officialTokenCost(model, at, parts, book) {
  const entry = book === undefined || book === null ? priceEntryFor(model) : priceEntryIn(book, model)
  if (entry === null) return 0
  /* 没勾「峰谷计价」= 全天一个价：两档都取 peak，否则空闲时段会挑到没填的那档、算成 0 */
  const price = entry.tiered === false ? entry.peak : (isPeakTime(at) ? entry.peak : entry.offPeak)
  const use = price !== null && price !== undefined ? price : entry.peak
  if (use === null || use === undefined) return 0
  return ((parts.input * numOrZero(use.input) + parts.cacheRead * numOrZero(use.cacheRead)
    + parts.cacheWrite * numOrZero(use.cacheWrite) + parts.output * numOrZero(use.output)) / 1e6)
}

/**
 * 一笔用量按单价折成该模型条目自己的币种；模型没有价格表就返回 0（不计入花费）。
 * `book` 可选：历史重算必须用**当时记账的那份价目表**（台账指纹还原），不能拿当前价库顶替，
 * 否则已下架/改币种的模型会被当成"没有价格"而漏算，USD 历史就是这么丢的。
 * `tierInfo` 可选：当前 Magpie 档位 `{ tier, description }`，只影响 Magpie 归属的计价。
 */
function tokenCost(model, at, parts, provider, feeMultiplier, book, forceLegacy, tierInfo) {
  const entry = book === undefined || book === null ? priceEntryFor(model) : priceEntryIn(book, model)
  if (entry === null) return 0
  /* 新口径（收到 platformFees 快照后）：倍率只按 provider+model 解析，
     公共价格条目上的 feeMultiplier 不再参与，避免 Orbi 0.3 串到 Magpie/官方/Selen。
     forceLegacy=true 时强制走旧的“条目倍率×通道倍率”口径 —— 供历史重算还原“当时实际记进去的旧值”。 */
  if (forceLegacy !== true && clientPlatformFees !== null) {
    const official = officialTokenCost(model, at, parts, book)
    const platformFee = platformFeeMultiplier(provider, model)
    if (platformFee !== null) return official * platformFee
    if (isMagpieMainUsage(provider, model) === true) {
      const tier = tierInfo !== null && typeof tierInfo === 'object' ? tierInfo : null
      const tierName = tier !== null && typeof tier.tier === 'string' ? tier.tier : null
      const tierDescription = tier !== null && typeof tier.description === 'string' ? tier.description : null
      return official * magpieChannelMultiplier(provider)
        * magpieTierMultiplier(provider, model, tierDescription, tierName)
    }
    if (providerAffiliation(provider, model) !== "relay") return official
    /* 普通 relay 没有平台条目：视为无价（调用方记欠账），绝不按官方价结算。 */
    return 0
  }
  const affiliation = providerAffiliation(provider, model)
  /* official / points 只按官方价：忽略价格条目与通道上的中转倍率。 */
  if (affiliation !== "relay") return officialTokenCost(model, at, parts, book)
  /* 没勾「峰谷计价」= 全天一个价：两档都取 peak，否则空闲时段会挑到没填的那档、算成 0 */
  const price = entry.tiered === false ? entry.peak : (isPeakTime(at) ? entry.peak : entry.offPeak)
  const use = price !== null && price !== undefined ? price : entry.peak
  if (use === null || use === undefined) return 0
  const magpie = isMagpieMainUsage(provider, model)
  /* relay：必须明确配置过价格条目的费用倍率，否则视为无价（由调用方记欠账）。 */
  const entryFeeRaw = relayPriceFee(entry)
  const entryFee = entryFeeRaw === null ? (magpie === true ? 1 : null) : entryFeeRaw
  if (entryFee === null) return 0
  /* Magpie 与子代理路径一致：通道倍率一律取 magpieChannelMultiplier。 */
  const channelMultiplier = magpie === true
    ? magpieChannelMultiplier(provider)
    : (typeof feeMultiplier === 'number' && Number.isFinite(feeMultiplier) && feeMultiplier > 0
      ? feeMultiplier
      : relayFeeMultiplierForProvider(provider))
  /* 旧 relay 通道倍率（兼容存量）× 价格条目倍率（新口径） */
  return ((parts.input * numOrZero(use.input) + parts.cacheRead * numOrZero(use.cacheRead)
    + parts.cacheWrite * numOrZero(use.cacheWrite) + parts.output * numOrZero(use.output)) / 1e6)
    * channelMultiplier * entryFee
}

/** 从价格库取某个模型在某时刻用的那一档单价（四项，按每百万 token）；没条目返回 null。 */
function priceTierFromBook(book, model, at) {
  const entry = book === null || book === undefined ? priceEntryFor(model) : priceEntryIn(book, model)
  if (entry === null) return null
  const price = entry.tiered === false ? entry.peak : (isPeakTime(at) ? entry.peak : entry.offPeak)
  const use = price !== null && price !== undefined ? price : entry.peak
  if (use === null || use === undefined) return null
  return {
    i: numOrZero(use.input),
    cr: numOrZero(use.cacheRead),
    cw: numOrZero(use.cacheWrite),
    o: numOrZero(use.output),
    cur: tokenCostCurrency(model, book),
  }
}

/**
 * 一笔用量**实际用到的**计价要素：单价四段 + 实际倍率（平台×通道×档位）+ 币种。
 * 分支顺序必须与 tokenCost 逐字一致，否则 entry.cost 与 ps 快照会各说各话。
 */
function pricingSnapshotFor(model, at, provider, feeMultiplier, tierInfo, book) {
  const entry = book === undefined || book === null ? priceEntryFor(model) : priceEntryIn(book, model)
  if (entry === null) return null
  const tier = priceTierFromBook(book === undefined ? null : book, model, at)
  if (tier === null) return null
  if (clientPlatformFees !== null) {
    const platformFee = platformFeeMultiplier(provider, model)
    if (platformFee !== null) return { i: tier.i, cr: tier.cr, cw: tier.cw, o: tier.o, mult: platformFee, cur: tier.cur }
    if (isMagpieMainUsage(provider, model) === true) {
      const info = tierInfo !== null && typeof tierInfo === 'object' ? tierInfo : null
      const tierName = info !== null && typeof info.tier === 'string' ? info.tier : null
      const tierDescription = info !== null && typeof info.description === 'string' ? info.description : null
      return {
        i: tier.i, cr: tier.cr, cw: tier.cw, o: tier.o,
        mult: magpieChannelMultiplier(provider) * magpieTierMultiplier(provider, model, tierDescription, tierName),
        cur: tier.cur,
      }
    }
    if (providerAffiliation(provider, model) !== 'relay') {
      return { i: tier.i, cr: tier.cr, cw: tier.cw, o: tier.o, mult: 1, cur: tier.cur }
    }
    /* 普通 relay 没有平台条目：与 tokenCost 一样视为无价，调用方会记欠账。 */
    return null
  }
  if (providerAffiliation(provider, model) !== 'relay') {
    return { i: tier.i, cr: tier.cr, cw: tier.cw, o: tier.o, mult: 1, cur: tier.cur }
  }
  const magpie = isMagpieMainUsage(provider, model)
  const entryFeeRaw = relayPriceFee(entry)
  const entryFee = entryFeeRaw === null ? (magpie === true ? 1 : null) : entryFeeRaw
  if (entryFee === null) return null
  const channelMultiplier = magpie === true
    ? magpieChannelMultiplier(provider)
    : (typeof feeMultiplier === 'number' && Number.isFinite(feeMultiplier) && feeMultiplier > 0
      ? feeMultiplier
      : relayFeeMultiplierForProvider(provider))
  return { i: tier.i, cr: tier.cr, cw: tier.cw, o: tier.o, mult: channelMultiplier * entryFee, cur: tier.cur }
}

/** Magpie 子代理用量是否按「Magpie 模型价」计价：provider 含 magpie，或模型走 remote-magpie/ 命名空间。 */
function isMagpieSubagentUsage(provider, model) {
  if (typeof provider === 'string' && provider.length > 0 && relayIsMagpie(provider) === true) return true
  return typeof model === 'string' && /^(?:remote-magpie|magpie)\//i.test(model) === true
}

/**
 * 主会话（非子代理）用量是否按 Magpie 计价：provider 含 magpie（magpie / remote-magpie 等别名），
 * **或**模型走 `remote-magpie/`、`magpie/` 命名空间（无论 provider 是否为空）。
 *
 * remote-magpie/ 前缀就是局域网 Magpie 的模型命名空间，前缀本身即归属 Magpie，
 * 不能因为 provider 为空就降级成通用 relay。与 isMagpieSubagentUsage 口径一致。
 */
function isMagpieMainUsage(provider, model) {
  const providerText = typeof provider === 'string' ? provider : ''
  if (providerText.length > 0 && relayIsMagpie(providerText) === true) return true
  return typeof model === 'string' && /^(?:remote-magpie|magpie)\//i.test(model) === true
}

/**
 * Magpie 通道倍率：只有 provider 本身命中 Magpie 保留路由（与客户端 `isReservedMagpieProvider` 同门）
 * 才读取配置；先按 channelKey 精确匹配，provider 大小写/别名对不上（magpie vs Magpie）时，
 * 退回配置里唯一的 Magpie 通道（readRelayConfig 保证最多一个）。缺省 1。
 * provider 为空但模型走 `remote-magpie/` 的旧日志只影响「用哪套模型价」，不套通道倍率 ——
 * 客户端此时也拿不到通道倍率（按 1），两边金额才一致。
 */
function magpieChannelMultiplier(provider) {
  const config = relayFeeConfig()
  if (config === null) return 1
  if (isReservedMagpieProvider(provider) !== true) return 1
  const providerText = typeof provider === 'string' ? provider : ''
  const exact = config.channels.find((one) => one.channelKey === providerText)
  if (exact !== undefined && relayFeeMultiplierValid(exact.feeMultiplier)) return exact.feeMultiplier
  const magpie = config.channels.find((one) => relayIsMagpie(one.channelKey))
  return magpie !== undefined && relayFeeMultiplierValid(magpie.feeMultiplier) ? magpie.feeMultiplier : 1
}

/**
 * Magpie 子代理费用：实际模型价（officialTokenCost）× Magpie 通道倍率 × 价格条目倍率。
 * 缺 Magpie 通道倍率 / 价格条目倍率时都默认 1 —— 不像通用 relay 那样缺 feeConfigured 就记 0 欠账
 * （用户规则：Magpie 是本机聚合网关，不套用自建通用 relay 的「缺倍率不计价」门槛）。
 * 只被子代理用量聚合调用，主会话与普通 relay 行为不变。
 */
function magpieSubagentTokenCost(model, at, parts, provider) {
  const entry = priceEntryFor(model)
  const entryFeeRaw = entry === null ? null : relayPriceFee(entry)
  /* 新口径不再读价格条目倍率；旧口径保留以兼容旧客户端/旧测试。 */
  const entryFee = clientPlatformFees === null ? (entryFeeRaw === null ? 1 : entryFeeRaw) : 1
  const tier = clientPlatformFees === null ? 1 : magpieTierMultiplier(provider, model)
  return officialTokenCost(model, at, parts) * magpieChannelMultiplier(provider) * entryFee * tier
}

/**
 * 这个模型的条目是按哪种货币填的（`CNY` / `USD`，缺省 `CNY`）。
 *
 * 只服务于"按币种分桶汇总"：**算钱本身不看币种**（台账、历史数字都不受影响），
 * 客户端拿到分桶后按参考价比例折成底栏显示币种，混币时才能给出一个数字。
 */
function tokenCostCurrency(model, book) {
  const entry = book === undefined || book === null ? priceEntryFor(model) : priceEntryIn(book, model)
  return entry !== null && entry.currency === 'USD' ? 'USD' : 'CNY'
}

/** zstd 帧头（0x28 B5 2F FD）：会话日志是多帧拼接，按它切开逐帧解。 */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd])

/** 解出会话日志文本；运行时不带 zstd 时返回 null（客户端按空数据画）。 */
function zstdText(buf) {
  if (typeof zlib.zstdDecompressSync !== 'function') return null
  const starts = []
  let at = 0
  while ((at = buf.indexOf(ZSTD_MAGIC, at)) >= 0) {
    starts.push(at)
    at += 4
  }
  if (starts.length === 0) return null
  const parts = []
  for (let i = 0; i < starts.length; i += 1) {
    const end = i + 1 < starts.length ? starts[i + 1] : buf.length
    try {
      parts.push(zlib.zstdDecompressSync(buf.subarray(starts[i], end)))
    } catch (error) {
      /* 坏帧跳过，其余帧照常 */
    }
  }
  return parts.length === 0 ? null : Buffer.concat(parts).toString('utf8')
}

/**
 * 上一版的**异步**版本：语义（帧切分、坏帧跳过、返回值形状）与 `zstdText` 逐字对齐，
 * 唯一区别是解压发生在 libuv 线程池里，主线程在解压期间是空的。
 *
 * 为什么要它：同步版是"每处理完一个文件才让出一次"，单文件内部不可分割。实测迁移扫描
 * 385 个文件 / 210.4 MB 时最长同步块 1188.91 ms，其中 101 个文件（26.2%）单文件就超过
 * 50 ms、最大一个 1129.78 ms（8.28 MB）—— 让出点再怎么切也救不了"单个文件本身超预算"。
 * 扔进线程池之后，8 MB 文件的解压不再占用主线程。
 *
 * **帧级并发，不是串行**（2026-10 实测，8.62 MB / 4904 帧那个文件）：
 *   串行逐帧 1482 ms，并发 4 → 877 ms，并发 8 → 766 ms，同步逐帧 495 ms。
 * 串行之所以最差：每帧一次线程池投递，几千次往返的排队开销盖过了并行收益。
 * 并发上限取 `ZSTD_FRAME_CONCURRENCY`：再往上加，收益被调度开销吃掉，
 * 而真正压住主线程的是"每帧回调之间的间隙"（实测并发 8 时最大阻塞 7.65 ms）。
 *
 * 三个必须守住的语义：
 *   · **坏帧只跳过、绝不 reject**：与同步版那句 `catch {}` 等价，其余帧照常拼接；
 *   · **顺序不能乱**：先按帧下标占位、解完再按原序拼（并发完成顺序是乱的）；
 *   · 全部帧都坏才返回 null（与同步版 `parts.length === 0` 一致）。
 */
const ZSTD_FRAME_CONCURRENCY = 8

async function zstdTextAsync(buf) {
  if (typeof zlib.zstdDecompress !== 'function') return null
  const starts = []
  let at = 0
  while ((at = buf.indexOf(ZSTD_MAGIC, at)) >= 0) {
    starts.push(at)
    at += 4
  }
  if (starts.length === 0) return null
  /* 按帧下标占位：并发完成顺序是乱的，拼回去必须按**原序**，否则文本会错乱 */
  const parts = new Array(starts.length).fill(null)
  let next = 0
  const worker = async () => {
    while (next < starts.length) {
      const i = next
      next += 1
      const end = i + 1 < starts.length ? starts[i + 1] : buf.length
      try {
        parts[i] = await zstdDecompressAsync(buf.subarray(starts[i], end))
      } catch (error) {
        /* 坏帧跳过，其余帧照常（与同步版同一条语义）：留 null，最后过滤掉 */
        parts[i] = null
      }
    }
  }
  const workers = []
  const width = Math.min(ZSTD_FRAME_CONCURRENCY, starts.length)
  for (let k = 0; k < width; k += 1) workers.push(worker())
  await Promise.all(workers)
  const kept = parts.filter((part) => part !== null)
  /* ⚠ 已知的**最后一个同步瓶颈**：`Buffer.concat(kept).toString('utf8')` 一次性在主线程跑完。
   *
   * 实测（60 个最大真实日志、升级后的一次性迁移扫描）：
   *   · 单次 `toString` 最长 297 ms（堆较脏时）/ 32 ms（干净堆）
   *   · 真实流程里「超过 40 ms 且中间没有任何让出点」的区间共 60 个，**全部且仅仅**落在这里
   *     （解压本身已异步、字符串解析已按行分块让出，两处都不是了）
   * 现象：它被 `await` 包着，所以不会显示成"代码块"，但 `toString` 本身是同步的。
   *
   * 已验证的解决方向（做过可行性实验，**未落库**）：
   *   · 按 2 MB 字节切片，段间 `await` 让出；
   *   · 切片可能切断多字节 UTF-8 字符 ⇒ 用 `StringDecoder` 承接跨段残字节；
   *   · 实验效果：20/20 文件解出的文本逐字相等，心跳法最长同步块降到 69 ms。
   *
   * **本轮为什么不做**：当前最长同步块实测 76/86/72 ms（三轮），已低于 100 ms 的目标；
   * 而切片 + 多字节边界处理是"正确但脆"的改动，风险明显高于这点收益。
   * 而且这是**升级后一次性**的操作，不是每秒轮询 —— 真要再优化，从这里开始。 */
  return kept.length === 0 ? null : Buffer.concat(kept).toString('utf8')
}

/** 单帧异步解压：把回调式的 `zlib.zstdDecompress` 包成 Promise。 */
function zstdDecompressAsync(frame) {
  return new Promise((resolve, reject) => {
    zlib.zstdDecompress(frame, (error, out) => {
      if (error !== null && error !== undefined) reject(error)
      else resolve(out)
    })
  })
}

/** `<DSH_HOME>/sessions` —— 会话日志根目录。 */
function sessionsRoot() {
  return join(dshHome(), 'sessions')
}

/** 递归收集会话日志文件（目录缺失时给空数组）。 */
function collectSessionFiles(dir, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return out
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectSessionFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.jsonl.zstd')) out.push(full)
  }
  return out
}

/* 会话日志文件清单的缓存。
   为什么要有它：这条路由（/api/subagent-usage）每秒被问 2 次，每次都全量递归
   sessions 目录 + 逐文件 stat，实测 26ms/次 ≈ 52ms/s 白烧在主线程上；而目录内容
   变化极慢（新会话、新队友才会变）。TTL 取 10 秒：既把递归 + 逐文件 stat 从每秒 2 次
   降到最多每 10 秒 1 次，又不会让新会话/新队友的用量等太久才出现。

   **还要叠一道目录 mtime 校验**：只靠 TTL 的话，新开的队友最坏要等 10 秒才被看见
   （它花的钱这段时间算不进来）。真实结构是 `sessions/<workspace>/<session>/`：
   新增一个子会话只改**它所属 workspace 目录**的 mtime，sessions 根目录的 mtime 不变。
   所以每次先 stat 根目录 + 每个 workspace 目录（微秒级、数量个位数），把这一串
   mtime 拼成签名比较；签名一变立刻重建名单，不必等 TTL 到点。
   代价是每次多几个 stat，收益是把递归 + 逐文件 stat 从每秒 2 次降到最多每 10 秒 1 次。
   已知局限（实测过、接受）：**已存在的会话目录里改文件不会改父目录 mtime**，所以
   "某个队友又写了新内容"这条路径不被这道校验覆盖 —— 但那种变化由缓存键里的
   文件 mtime+size 兜着（subagentHeaders / subagentFileUsage 各自按文件指纹失效），
   不需要名单层再兜。

   返回的数组直接共享：调用点都只遍历、不 push / splice，所以不需要每次拷一份。 */
const SESSION_FILES_TTL_MS = 10 * 1000
let sessionFilesCache = { at: 0, dir: null, sig: null, list: null }

/** sessions 目录的"形状签名"：根 mtime + 每个 workspace 子目录的 mtime。 */
function sessionDirsSignature(dir) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (error) {
    return 'missing'
  }
  let rootMtime = -1
  try {
    rootMtime = statSync(dir).mtimeMs
  } catch (error) {
    /* 刚消失：按 -1 记，下一次重建自然会得到空列表 */
  }
  const parts = []
  for (const entry of entries) {
    if (entry.isDirectory() !== true) continue
    let mtimeMs = -1
    try {
      mtimeMs = statSync(join(dir, entry.name)).mtimeMs
    } catch (error) {
      /* 列目录与 stat 之间消失：记 -1，让签名与上一次不同即可 */
    }
    parts.push(entry.name + ':' + String(mtimeMs))
  }
  parts.sort()
  return String(rootMtime) + '|' + parts.join('|')
}

function sessionFilesCached() {
  const dir = sessionsRoot()
  const now = Date.now()
  const sig = sessionDirsSignature(dir)
  const hit = sessionFilesCache
  if (hit.list !== null && hit.dir === dir && hit.sig === sig
    && now - hit.at < SESSION_FILES_TTL_MS) return hit.list
  const list = collectSessionFiles(dir, [])
  sessionFilesCache = { at: now, dir: dir, sig: sig, list: list }
  return list
}

/* ------------------------------------------------- 会话头部（认父子关系用） */

/**
 * 只解压**第一帧**。会话日志是多帧拼接，头部事件一定落在第一帧里；
 * 而一个会话的日志可能几 MB —— 为了读一行 header 把整份解压一遍太贵。
 * 解不出来（帧被截断、运行时没有 zstd）返回 null，调用方退回全量解压。
 */
function firstFrameText(buf) {
  if (typeof zlib.zstdDecompressSync !== 'function') return null
  const start = buf.indexOf(ZSTD_MAGIC)
  if (start < 0) return null
  const next = buf.indexOf(ZSTD_MAGIC, start + 4)
  try {
    return zlib.zstdDecompressSync(buf.subarray(start, next < 0 ? buf.length : next)).toString('utf8')
  } catch (error) {
    return null
  }
}

/**
 * 会话日志第一行的身份：`{ id, parentSession }`。
 * `parentSession` 只在**子智能体**的会话里出现（主会话没有这个字段），
 * 所以它就是"谁是谁的队友"的唯一线索。第一行不是头部事件、或 JSON 解不出来时返回 null。
 */
function sessionHeaderOf(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const end = text.indexOf('\n')
  const line = end < 0 ? text : text.slice(0, end)
  /* 先按子串筛一道：整行 JSON.parse 比 indexOf 贵得多，而绝大多数行都不是头部事件 */
  if (line.indexOf('"session"') < 0) return null
  let event
  try {
    event = JSON.parse(line)
  } catch (error) {
    return null
  }
  if (event === null || typeof event !== 'object' || event.type !== 'session') return null
  if (typeof event.id !== 'string' || event.id.length === 0) return null
  return {
    id: event.id,
    parentSession: typeof event.parentSession === 'string' && event.parentSession.length > 0
      ? event.parentSession
      : null,
  }
}

/* 读头部时先只看文件最前面这么多字节：第一帧几乎总在这一段里，
   而真实会话日志单个能到几 MB —— 为了读一行 header 把整份读进内存太浪费。 */
const HEADER_HEAD_BYTES = 64 * 1024

/** 读文件开头的一小段（拿不到就返回 null，交给调用方退回全文读）。 */
function readFileHead(file, bytes) {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const buf = Buffer.allocUnsafe(bytes)
    const read = readSync(fd, buf, 0, bytes, 0)
    return read > 0 ? buf.subarray(0, read) : null
  } catch (error) {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch (error) {
        /* 关不上不影响已经读到的内容 */
      }
    }
  }
}

/** 读一个会话日志文件的头部。读不出 / 解不出 / 没有头部一律返回 null，绝不抛。 */
function sessionHeaderOfFile(file) {
  /* 快路径：只读前 64 KB。首帧完整落在这一段里时就直接拿到头部；否则退回全文读一遍。 */
  const head = readFileHead(file, HEADER_HEAD_BYTES)
  if (head !== null) {
    const fast = firstFrameText(head)
    const parsed = sessionHeaderOf(fast === null ? '' : fast)
    if (parsed !== null) return parsed
  }
  let buf
  try {
    buf = readFileSync(file)
  } catch (error) {
    return null
  }
  const text = zstdText(buf)
  return text === null ? null : sessionHeaderOf(text)
}

/* ------------------------------------------------- 会话日志的"最后一条事件类型" */

/* 读尾部用这么多字节找最后一帧：会话日志是按帧追加的，一帧通常只有几 KB，
   64 KB 与读头部的量级一致；真遇到更大的帧就返回"不知道"（见 lastEventTypeOfFile）。 */
const TAIL_TAIL_BYTES = 64 * 1024

/**
 * 读文件末尾的一段。`size` 由调用方传进来（索引阶段刚 stat 过，不重复 stat）。
 * 读不到返回 null。
 */
function readFileTail(file, bytes, size) {
  let fd = null
  try {
    fd = openSync(file, 'r')
    const start = Math.max(0, size - bytes)
    const length = size - start
    if (length <= 0) return null
    const buf = Buffer.allocUnsafe(length)
    const read = readSync(fd, buf, 0, length, start)
    return read > 0 ? buf.subarray(0, read) : null
  } catch (error) {
    return null
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch (error) {
        /* 关不上不影响已经读到的内容 */
      }
    }
  }
}

/**
 * 一段日志文本里**最后一条能解析出 type 的事件**的类型；解析不出来给 null。
 *
 * 从后往前扫：末尾可能是半行（队友正在写这一帧），或者空行。**跳过解不出的行**而不是
 * 直接放弃，正是为了这一点 —— 真实的"最后一帧"经常夹着一条还没写完的记录。
 */
function lastEventTypeOfText(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  const lines = text.split('\n')
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]
    if (line.length === 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    if (typeof event.type !== 'string' || event.type.length === 0) continue
    return event.type
  }
  return null
}

/**
 * 一段**文件尾部字节**里最后一条事件的类型：只解压最后一帧。
 *
 * 为什么只认最后一个 zstd 帧：日志按帧追加，最后一帧一定以 EOF 结束，所以从最后一个
 * magic 解到文件末尾拿到的是完整的一帧；前面那些帧在尾部区段里是被截断的半帧，解它
 * 既慢又没有意义（要的是"最后一条事件"）。
 */
function lastEventTypeOfBuf(buf) {
  if (typeof zlib.zstdDecompressSync !== 'function') return null
  const start = buf.lastIndexOf(ZSTD_MAGIC)
  if (start < 0) return null
  let text
  try {
    text = zlib.zstdDecompressSync(buf.subarray(start)).toString('utf8')
  } catch (error) {
    /* 尾部区段的第一帧不完整（一帧比 TAIL_TAIL_BYTES 还大、或末帧正被写一半）：不知道 */
    return null
  }
  return lastEventTypeOfText(text)
}

/**
 * 一个会话日志文件的最后一条事件类型（`turn/end` = 这一轮已经收尾）。
 *
 * 判断"队友还在不在跑"只靠它 —— **不看"最近 N 秒写过 = 在跑"**：用那种时间窗会把
 * 刚结束的会话也当成在跑（它是刚刚才写完 `turn/end` 的），客户端于是永远停不下每秒刷新。
 * mtime 只在**另一头**用：够旧且末事件不是 turn/end 才算结束（见 runningBreakdownOf
 * 里的 isRunningEntry 与 STALE_CHILD_MS）—— 慢思考的队友几分钟不写字节仍算在跑，
 * 但几小时的残尾不算。
 *
 * 性能：走的是 `subagentHeaders` 那份缓存（键 = 文件 + mtime + size），文件没变就一次
 * 读取都不做；变了才读尾部 64 KB 解最后一帧。这条路由每秒被问一次，不能为此解压整份日志。
 *
 * **尾读失败就到此为止，不退回全文读。** 全文降级（整份 readFileSync + 全帧解压）实测
 * 8.43MB / 4720 帧要 593ms，而它会真的被走到：末帧正被写一半时尾帧解不出来，这个状态
 * 每追加一帧就出现一次；5 MB 的文件一秒内问两次就是秒级同步阻塞，界面直接冻住。
 * 而"读不出"的代价只是把这一轮当成还在跑（最多多刷 10 分钟、数字仍然是对的）。
 * 所以这条路径宁可不给答案，也不做全文读 —— 返回 null 就是这个意思。
 *
 * 返回 null 表示"不知道这个文件现在什么状态"：调用方（isRunningEntry）按"还算在跑"
 * 处理 —— 宁可多刷一秒，也不要因为读不出就把正在跑的队友判成结束、让总计停止刷新。
 */
function lastEventTypeOfFile(file, size) {
  const tail = readFileTail(file, Math.min(size, TAIL_TAIL_BYTES), size)
  if (tail === null) return null
  return lastEventTypeOfBuf(tail)
}

/**
 * 一条事件里的 token 用量：`data.usage` 是兜底，stream 里的 usage chunk 才是权威值
 * （与 sessionUsage 投影同口径）。assistant/attempt 这类事件只有 stream 里带 usage。
 */
function usageOfEvent(event) {
  const data = event.data
  if (data === null || data === undefined || typeof data !== 'object') return null
  let usage = data.usage !== undefined ? data.usage : event.usage
  if (Array.isArray(data.stream)) {
    for (const node of data.stream) {
      if (node === null || node === undefined) continue
      if (node.chunk !== undefined && node.chunk !== null && node.chunk.type === 'usage' && node.chunk.usage !== undefined) {
        usage = node.chunk.usage
      }
      if (node.type === 'usage' && node.usage !== undefined) usage = node.usage
    }
  }
  if (usage === undefined || usage === null || typeof usage !== 'object') return null
  return usage
}

/**
 * 一笔消耗在日志里的身份：一次模型调用只该对应一个 key。
 * turn/step 是最自然的粒度（一个 step 一次模型调用）；压缩摘要是独立调用，按 compactionId；
 * 两者都没有时退回 seq。
 */
function usageEventKey(event) {
  const data = event.data !== null && event.data !== undefined && typeof event.data === 'object' ? event.data : {}
  if (event.type === 'compaction/summary') {
    return 'compact:' + String(data.compactionId !== undefined && data.compactionId !== null ? data.compactionId : event.seq)
  }
  if (typeof data.turn === 'number' && typeof data.step === 'number') {
    return 'turn:' + String(data.turn) + ':' + String(data.step)
  }
  return 'seq:' + String(event.seq)
}

function pickedUsageRecord(event, route, parts, feeConfig) {
  const data = event.data !== null && event.data !== undefined && typeof event.data === 'object' ? event.data : {}
  const source = data.message !== null && data.message !== undefined && typeof data.message === 'object'
    && data.message.source !== null && data.message.source !== undefined && typeof data.message.source === 'object'
    ? data.message.source
    : null
  const isMessage = event.type === 'assistant/message'
  const isSummary = event.type === 'compaction/summary'
  const model = isSummary
    ? (typeof data.model === 'string' && data.model.length > 0 ? data.model : null)
    : (isMessage
      ? (source !== null && typeof source.model === 'string' ? source.model : route.model)
      : route.model)
  const provider = isSummary
    ? (typeof data.provider === 'string' ? data.provider : '')
    : (isMessage
      ? (source !== null && typeof source.provider === 'string' ? source.provider : '')
      : (typeof route.provider === 'string' ? route.provider : ''))
  return {
    seq: typeof event.seq === 'number' ? event.seq : Math.round(event.time),
    time: event.time,
    parts,
    isMessage,
    model,
    provider,
    feeMultiplier: relayFeeMultiplierFromConfig(provider, feeConfig),
    /* 事件自带的历史档位（有就作为重建证据；没有则回退旧分录快照）。 */
    tierInfo: magpieTierInfoOfEvent(event),
  }
}

/**
 * 从一段日志文本里挑出窗口内的用量事件。
 * 同一个 key 只留一条，且 `assistant/message` 优先 —— 这样重试的 attempt 与最终消息
 * 不会被算两次，而「压缩摘要」这类独立消耗照常计入。每 200 行按需让出事件循环。
 */
async function pickUsageEventsAsync(text, fromMs) {
  const lines = text.split('\n')
  const picked = new Map()
  const feeConfig = relayFeeConfig()
  let route = { model: null, provider: '' }
  let sliceStart = Date.now()
  for (let i = 0; i < lines.length; i += 1) {
    /* 让出检查必须在**循环体最前面**，不能放在过滤逻辑之后：
       绝大多数行在第一道 `line.indexOf('"usage"')` 就 `continue` 跳走了，
       检查点跟在后面等于「只有命中事件的行才检查」—— 一个 19 MB 文件实测只让出 1 次、
       最长块 115 ms。前置之后每 200 行必然检查一次，与 continue 无关。
       仍然用 `i % 200 === 0`：第 0 行就建立起点（此时差值≈0，不会让出）。 */
    if (i % 200 === 0 && Date.now() - sliceStart >= 8) {
      await new Promise((r) => setImmediate(r))
      sliceStart = Date.now()
    }
    const line = lines[i]
    if (line.indexOf('"usage"') < 0 && line.indexOf('"model/selection"') < 0
      && line.indexOf('"session/title-llm-request"') < 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    const routed = routedModelOf(event)
    if (routed !== null) route = routed
    if (typeof event.time !== 'number' || event.time < fromMs) continue
    const usage = usageOfEvent(event)
    if (usage === null) continue
    const parts = usageParts(usage)
    /* 被中断的尝试会留下一条全 0 的 usage：没花钱，也不该占一次调用 */
    if (parts.input === 0 && parts.cacheRead === 0 && parts.cacheWrite === 0 && parts.output === 0) continue
    const isMessage = event.type === 'assistant/message'
    const key = usageEventKey(event)
    const prev = picked.get(key)
    if (prev === undefined || (prev.isMessage !== true && isMessage)) {
      picked.set(key, pickedUsageRecord(event, route, parts, feeConfig))
    }
  }
  return picked
}

/* ------------------------------------------- 子智能体用量（「总计」要算上队友） */

/* 后代上限：**不是产品限制**，只用来防畸形数据（例如被污染成上千个会话目录的 sessions 树）
   把后台拖死 —— 用户明确要求"所有队友的对话都要算"，所以这个值取得远大于任何真实
   Agent Teams 树（真实场景是几十个会话），正常情况永远不触发；真触发了才带 truncated: true。 */
const SUBAGENT_MAX_DESCENDANTS = 2000

/* file → `{ mtimeMs, size, header }`（header 为 null = 这个文件读不出头部）。
   **失败也缓存**：坏文件、非日志文件、正在写的文件不该每次请求都重读两遍（64KB 快路径 + 全文退回）。
   靠 mtime+size 判断"还是那一份"：文件一变（正常写入都会让 size/mtime 变）就自动重试 ——
   刚建好、header 还没落盘的文件下一次请求就能认出来，而真正的坏文件不会一直被反复读。
   头部里的 id / parentSession 是会话创建时写死的，所以读成功的那份不会失效，只有 stat 变了才重读。
   上限 SUBAGENT_HEADER_CACHE_MAX 条，超出丢最久没被重新写入的（Map 的插入顺序）。 */
/* 会话文件头缓存：每条只有 id/parentSession + 两个数字。上限 4096 覆盖本机常见会话数
   （实测 552 个文件），同时仍是硬上限，防畸形 sessions 树无限增长。 */
const SUBAGENT_HEADER_CACHE_MAX = 4096
const subagentHeaders = new Map()

/* 索引的“全量对账”周期：正常请求只 stat 当前会话相关文件；每 5 分钟把所有文件 stat 一遍，
   兜住“同一路径被替换成另一份日志”这类异常（header 里的 id/parentSession 是不可变的，
   正常写入不会改变它们，所以不需要每次请求都全量读）。 */
const SUBAGENT_INDEX_RECONCILE_MS = 5 * 60 * 1000
let subagentIndexReconcileAt = 0

/** 两份同名会话文件谁更新：先比 mtime，一样再比 size（更大的一般更完整）。 */
function headerEntryNewer(candidate, current) {
  if (candidate.mtimeMs !== current.mtimeMs) return candidate.mtimeMs > current.mtimeMs
  return candidate.size > current.size
}

/**
 * 把**当前请求真正用得到**的条目重新 stat 一遍（当前会话的父日志 + 它自己的后代）。
 * 为什么要单独做：索引层为了省掉每秒 552 次 stat，只在首次见到文件时读头，
 * 缓存里的 mtime/size 可能过期；而“要不要重解压这份日志”和“在不在跑”都依赖最新值。
 * 只 stat 几十个相关文件，代价远小于全量 552 个。
 */
function refreshSubagentEntryStat(one) {
  if (one === null || one === undefined || typeof one.file !== 'string') return one
  try {
    const stat = statSync(one.file)
    if (stat.mtimeMs === one.mtimeMs && stat.size === one.size) return one
    const cached = subagentHeaders.get(one.file)
    const header = cached !== undefined && cached.header !== null ? cached.header : sessionHeaderOfFile(one.file)
    subagentHeaders.delete(one.file)
    subagentHeaders.set(one.file, { mtimeMs: stat.mtimeMs, size: stat.size, header })
    return { ...one, mtimeMs: stat.mtimeMs, size: stat.size }
  } catch (error) {
    /* 文件消失：保留旧条目（读日志时会按 0 处理），下次索引重建自然剔除 */
    return one
  }
}

/**
 * 会话文件 → `parentSession → [子会话]` 邻接表（外加 `duplicates` 计数，只用来打日志）。
 *
 * 为什么要拆成"先建索引、再算用量"：索引只需要读每个文件的**第一帧**（很便宜），
 * 而用量要把后代日志整份解压（很贵）。索引按 `文件 + mtimeMs + size` 增量维护（失败也缓存），
 * 用量那份按 `(父会话, 参与文件 mtime+size, 窗口, 价格指纹)` 缓存，两层各管一层失效。
 */
async function subagentIndexSnapshot(files) {
  const live = new Set(files)
  for (const file of Array.from(subagentHeaders.keys())) {
    if (live.has(file) !== true) subagentHeaders.delete(file)
  }
  const now = Date.now()
  /* 全量对账每 5 分钟一次（或缓存为空时）；其余请求只处理**新出现**的文件。
     旧的实现每个请求都对全部会话文件 stat 一遍（本机 552 个 = 每秒 1104 次 stat），
     而文件头里的 id/parentSession 建好就不会再变 —— 这是这条路由最白烧的一段。 */
  const fullScan = subagentHeaders.size === 0 || now - subagentIndexReconcileAt >= SUBAGENT_INDEX_RECONCILE_MS
  if (fullScan) subagentIndexReconcileAt = now
  let processed = 0
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const cached = subagentHeaders.get(file)
    /* 已成功读过头的文件不用再 stat（id/parentSession 不会变）。
       头部读取失败（header === null）的条目要定期重试：文件修好后必须能恢复正常，
       不能把失败结果永久缓存。 */
    if (fullScan !== true && cached !== undefined && cached.header !== null) continue
    let stat = null
    try {
      stat = statSync(file)
    } catch (error) {
      stat = null
    }
    if (stat === null) {
      /* 文件在遍历中消失：连同缓存一起丢掉，下次它再出现就是新的一份 */
      subagentHeaders.delete(file)
      continue
    }
    if (cached !== undefined && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) continue
    /* 读失败（含"没有头部"）也记下来：同一个 mtime/size 的下一问直接跳过，不再重读 */
    const header = sessionHeaderOfFile(file)
    subagentHeaders.delete(file)
    subagentHeaders.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, header })
    while (subagentHeaders.size > SUBAGENT_HEADER_CACHE_MAX) {
      const oldest = subagentHeaders.keys().next()
      if (oldest.done === true) break
      subagentHeaders.delete(oldest.value)
    }
    /* 首次请求要把所有会话都读一遍头部：每 8 个让出一次事件循环，别把 host 卡住 */
    processed += 1
    if (processed % 8 === 7) await new Promise((resolve) => setImmediate(resolve))
  }
  /* 一个会话 id 可能出现在两个文件里：① 日志格式升级时同目录留下旧版本文件；
     ② 手工复制会话目录；③ 异常产生的重复目录。只认**最新的那一份**参与聚合
     （mtime 相同则取更大的那份）：既防同一批用量算两遍，也不让旧文件里的过期数字
     盖掉新文件。完全相同（mtime 与 size 都一样）时保留先读到的那份，保证结果稳定。 */
  const picked = new Map()
  subagentHeaders.forEach((entry, file) => {
    if (entry.header === null) return
    const one = {
      id: entry.header.id, file: file, parentSession: entry.header.parentSession,
      mtimeMs: entry.mtimeMs, size: entry.size,
    }
    const prev = picked.get(one.id)
    if (prev === undefined || headerEntryNewer(one, prev) === true) picked.set(one.id, one)
  })
  const children = new Map()
  picked.forEach((one) => {
    if (one.parentSession === null) return
    const list = children.get(one.parentSession) ?? []
    /* 把 stat 一起带上：后面算用量时就不必再对同一批文件 stat 一遍
       （队友多时这一遍是实打实的开销），mtime/size 也就是缓存键要用的那两个值 */
    list.push({ id: one.id, file: one.file, parentSession: one.parentSession, mtimeMs: one.mtimeMs, size: one.size })
    children.set(one.parentSession, list)
  })
  let withHeader = 0
  subagentHeaders.forEach((entry) => { if (entry.header !== null) withHeader += 1 })
  return { children, duplicates: withHeader - picked.size, byId: picked }
}

/**
 * 一段父会话日志的**全部本轮事实**，一次 split + 一次逐行扫描折出来：
 *   · `since`：本轮起点（规则见下）
 *   · `lastUsageAt`：最后一条非空 usage 事件的时间（判断"起点之后父会话自己产出过没有"）
 *
 * 为什么合并成一次扫描：父会话日志是整棵树里最大的一份；旧实现缓存失效时要在同一份
 * 文本上跑两趟 split + 逐行 JSON.parse（lastTurnStartOfText / lastUsageEventTimeOfText），
 * 两倍 CPU 与两倍临时对象。合并后每条相关行只解析一次。
 *
 * `since` 的三条时间取 max：
 *   ① 最后一条 `turn/start`；
 *   ② 最后一条**真实用户输入**的 `user/message` —— 但**只有**它落在
 *      「最后一条 `turn/end` 之后、且最后一条 `turn/end` 晚于最后一条 `turn/start`」
 *      这一段里，才算"新一轮已经开始、而它的 `turn/start` 还没落盘"的候选；
 *   ③ 日志里完全没有 `turn/start` 时，退回用最后一条真实用户消息（老兜底）。
 * 都找不到就是 null（调用方据此判 sinceSource='none'）。
 *
 * **为什么只认 `source.kind === 'user'` 的 `user/message`**（2026-10-17 修复）：
 * 同一轮里 DSH 会往父会话日志注入很多**不是用户输入**的 `user/message` ——
 * 子代理结算（`subagent-settled`）、队友消息转发（`team-message` / `agent-message`）、
 * 后台任务完成（`tool-jobs`）、技能目录刷新（`skill-catalog`）、审批回答
 * （`user-approval`）、运行时上下文（`runtime-context`）……它们**都不改轮次**。
 * 旧实现把所有 `user/message` 都算进来，于是"最后一条"常常是这些通知：本轮窗口
 * 起点被推到**子代理结算那一刻**，队友在本轮已经花掉的钱整段被排除（用户实测
 * 「所有子代理运行完之后『本轮』卡住不涨」；本机真实日志复现：本轮应 ¥34.62 →
 * 实际 ¥10.58）。只认真实用户输入才能既保住"新一轮已开始"的兜底，又不被注入
 * 通知推进起点。
 *
 * **为什么真人中途插话（steering）也不能算新轮起点**（2026-10-17 补边界）：
 * DSH 支持同一轮里用户再发消息（本轮日志里就有：唯一一条 `turn/start` 之后 7 分钟
 * 又来了一条 `source.kind='user'` 的消息，`turn/end` 还没出现）。这种消息只改变
 * 这一轮的上下文、**不开新轮**；若把它当起点，「本轮」会从插话那一刻重新算，把插话
 * 之前子代理在本轮花掉的钱再次抹掉（实测：本轮 ¥4.06，而总计 ¥5.03，残差 ¥0.97）。
 * 所以判据是"**轮已经关了**"才认用户消息：看 `turn/end` 是否晚于最后一条
 * `turn/start`（关轮 = 上一轮已结束，此时新 USER 消息代表新轮已起、`turn/start`
 * 还没落盘）；turn 还开着就只认 `turn/start`。
 *
 * 取**最大值**而不是"文件里最后一行"：正常日志是追加写的，两者一致；万一有乱序行，
 * 取最大值更稳。只解析可能相关的行（turn / user / usage）：日志可能几 MB，
 * 逐行 JSON.parse 太贵。坏行跳过，绝不抛。
 */
function parentLogFactsOfText(text) {
  const facts = { since: null, lastUsageAt: null }
  if (typeof text !== 'string' || text.length === 0) return facts
  let lastTurnStart = null
  let lastTurnEnd = null
  let lastUser = null
  let lastUsageAt = null
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    /* 便宜的预筛：只解析可能相关的事件（usage 只认 assistant/message、compaction/summary） */
    if (line.indexOf('"turn/start"') < 0 && line.indexOf('"turn/end"') < 0
      && line.indexOf('"user/message"') < 0 && line.indexOf('"usage"') < 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    if (typeof event.time !== 'number') continue
    if (event.type === 'turn/start') {
      if (lastTurnStart === null || event.time > lastTurnStart) lastTurnStart = event.time
      continue
    }
    if (event.type === 'turn/end') {
      if (lastTurnEnd === null || event.time > lastTurnEnd) lastTurnEnd = event.time
      continue
    }
    if (event.type === 'user/message') {
      /* 只认真实用户输入：source 缺失（老日志/坏行）也宁可不当成新轮 —— 少算一侧
         的代价是多算上一轮末的队友用量（偏大），比"整轮花费被抹掉"可接受。 */
      const data = event.data !== null && event.data !== undefined && typeof event.data === 'object' ? event.data : {}
      const source = data.source !== null && data.source !== undefined && typeof data.source === 'object' ? data.source : null
      if (source !== null && source.kind === 'user' && (lastUser === null || event.time > lastUser)) lastUser = event.time
      continue
    }
    if (event.type === 'assistant/message' || event.type === 'compaction/summary') {
      const usage = usageOfEvent(event)
      if (usage === null) continue
      const parts = usageParts(usage)
      if (parts.input === 0 && parts.cacheRead === 0 && parts.cacheWrite === 0 && parts.output === 0) continue
      if (lastUsageAt === null || event.time > lastUsageAt) lastUsageAt = event.time
    }
  }
  facts.lastUsageAt = lastUsageAt
  /* 完全没有 turn/start：老日志/异常日志的兜底 —— 用最后一条真实用户消息（原来就是这样） */
  if (lastTurnStart === null) {
    facts.since = lastUser
    return facts
  }
  /* 用户消息只有在"上一轮已结束（turn/end 晚于 turn/start）、且消息晚于那个 turn/end"
     时才是"新轮已开始、turn/start 还没落盘"的证据；turn 还开着就只是本轮插话，不算 */
  const turnClosed = lastTurnEnd !== null && lastTurnEnd > lastTurnStart
  const userStartedNewTurn = turnClosed === true && lastUser !== null && lastUser > lastTurnEnd
  facts.since = userStartedNewTurn === true && lastUser > lastTurnStart ? lastUser : lastTurnStart
  return facts
}


/* 父会话日志 → 它自己的"本轮事实"：①本轮起点 ②窗口内有没有它自己的用量事件。
   这个文件每次对话都在写，但只是解压一份日志、折两个标量，代价很低；照样按
   `文件 + mtime + size` 记忆化（内容一变就重折）—— 两件事**共用同一次解压 + 同一次
   逐行扫描**（parentLogFactsOfText），免得多付两趟全文 split/parse。
   缓存按**父文件路径**存快照：文件更新时替换旧版本，不按 mtime 累积一堆历史版本；
   同时限制条目数与估算总字节，防畸形超长日志把内存撑爆。 */
const SUBAGENT_SINCE_CACHE_MAX = 32
const SUBAGENT_SINCE_CACHE_BYTES_MAX = 8 * 1024 * 1024
let subagentSinceCacheBytes = 0
const subagentSinceCache = new Map()

/** 一条父日志事实的估算字节数（用于缓存淘汰；只需要量级正确）。 */
function parentLogFactsBytes(value) {
  return 128
}

function trimSubagentSinceCache() {
  while (subagentSinceCache.size > SUBAGENT_SINCE_CACHE_MAX || subagentSinceCacheBytes > SUBAGENT_SINCE_CACHE_BYTES_MAX) {
    const oldest = subagentSinceCache.keys().next()
    if (oldest.done === true) break
    const entry = subagentSinceCache.get(oldest.value)
    subagentSinceCache.delete(oldest.value)
    if (entry !== undefined) subagentSinceCacheBytes -= entry.bytes
  }
}

async function parentLogFactsOf(one) {
  const key = one.file + '|' + String(one.mtimeMs) + '|' + String(one.size)
  const hit = subagentSinceCache.get(one.file)
  if (hit !== undefined && hit.key === key) return hit.value
  let text = null
  try {
    text = await zstdTextAsync(await fsPromises.readFile(one.file))
  } catch (error) {
    text = null
  }
  const value = text === null ? { since: null, lastUsageAt: null } : parentLogFactsOfText(text)
  if (hit !== undefined) {
    subagentSinceCache.delete(one.file)
    subagentSinceCacheBytes -= hit.bytes
  }
  const bytes = parentLogFactsBytes(value)
  subagentSinceCache.set(one.file, { key: key, value: value, bytes: bytes })
  subagentSinceCacheBytes += bytes
  trimSubagentSinceCache()
  return value
}

/** 父会话日志 → 它自己的"本轮起点"（推不出来给 null）。薄壳，只为既有调用点读起来更直白。 */
async function parentTurnStartOf(one) {
  const facts = await parentLogFactsOf(one)
  return facts.since
}

/* 每个父会话一份结果：`sessionId → { key, value }`，key 见 collectSubagentUsage。
   底栏可能同时开着好几个会话，单槽缓存会被别的会话的请求挤掉 —— 那就等于没有缓存。
   最多留 8 份，超出丢最久没用的（Map 的插入顺序）。 */
const SUBAGENT_CACHE_MAX = 8
const subagentUsageCache = new Map()
/* 同一会话+同一窗口的在飞请求：共享同一个 Promise，避免重复排队/重复解压。 */
const subagentUsageInflight = new Map()

/** 会话日志里的一笔用量折成钱（6 位小数，与台账的金额口径一致）。 */
function roundCost(value) {
  return Math.round(value * 1e6) / 1e6
}

/** 四项 token 的空桶。 */
function zeroTokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
}

/**
 * 给返回值补上 `sinceClamped`：**本次请求**的起点是否被 host 收敛过。
 *
 * 为什么不在缓存里存：收敛后的窗口与"客户端本来就给对了"的窗口是同一个值，
 * 两条请求共用同一条缓存（这是有意的，避免同一窗口算两遍），所以"是否收敛"
 * 是**每次请求自己的事实**，不能烘进缓存对象里 —— 否则先来的那次收敛会把标记
 * 传染给后面给对了起点的请求。不收敛时原样返回（走缓存的那条零拷贝路径）。
 */
function withClampFlag(value, clamped) {
  if (clamped !== true) return value
  return Object.assign({}, value, { sinceClamped: true })
}

/**
 * 一条会话日志的「首字 / 解码」累计：给底栏那三项（首字平均、综合速度、缓存命中）里
 * 属于子智能体的那一份用。
 *
 * 子会话借不到官方 `sessionStats`（那是 **per-session** 的），只能照 `sessionTimingProjection`
 * 那套逐次折法自己再来一遍，规则必须与它**逐条一致**，否则底栏那个"会话级"数字
 * 与气泡里的极值会是两套口径：
 *   · `step/start` 记下 startTime；
 *   · 首个 token 时间来自 `assistant/attempt` / `assistant/message` 的 stream（工具调用分片也算）；
 *   · `ttft = 首个 token 时间 − startTime`，每个组装出 message 的 step 记一次；
 *   · `decode = message 时间 − 首个 token 时间`，`output` 取 `data.usage.outputTokens`；
 *     只把「非纯工具调用、decode > 0、有 output」的 step 计入速度分子分母（纯工具调用的分片
 *     时间戳挤在同一刻，算出来是假值 —— 首字照旧统计）。
 * 与投影一样只在有对应 `step/start` 的前提下计数，重试的第二条 message 不会重复计入。
 * 速度累计（`speedMs/speedTokens`）与主会话投影同一套逐次 measuredMs 判据：
 * 跟踪 step/start、assistant/attempt、tool/call、tool/result、assistant/message，
 * 并在 step/end、turn/end 清掉未完成的 step 边界（取消/失败后的迟到消息不计），
 * 有可见 reasoning 且解码可信取解码窗口，否则取请求窗口（扣工具区间并集）；
 * 只计 output>0、非工具首片、measuredMs≥300ms 的样本。
 * 返回 `{ ttftMs, ttftSteps, decodeMs, decodeTokens, speedMs, speedTokens }`；坏行/坏 JSON 一律跳过。
 */
function foldSessionTiming(text) {
  const out = { ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0, speedMs: 0, speedTokens: 0 }
  if (typeof text !== 'string' || text.length === 0) return out
  const lines = text.split('\n')
  let open = null
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    /* 先按类型子串筛一道：整份日志里绝大多数行都不是计时相关事件，
       逐行 JSON.parse 太贵 */
    if (line.indexOf('"step/start"') < 0 && line.indexOf('"assistant/') < 0
      && line.indexOf('"tool/call"') < 0 && line.indexOf('"tool/result"') < 0
      && line.indexOf('"step/end"') < 0 && line.indexOf('"turn/end"') < 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    const data = event.data !== null && event.data !== undefined && typeof event.data === 'object' ? event.data : null
    if (event.type === 'step/start') {
      open = data === null || typeof event.time !== 'number' || typeof data.turn !== 'number'
        ? null
        : {
          turn: data.turn, step: data.step, startTime: event.time,
          firstTokenTime: null, firstTokenTool: false, reasoning: false,
          toolStarts: {}, toolIntervals: [],
        }
      continue
    }
    if (event.type === 'step/end' || event.type === 'turn/end') {
      /* 取消或失败的步骤不会组装 message：边界清掉，迟到的同 step 消息不再计入（与投影一致） */
      open = null
      continue
    }
    if (open === null || data === null) continue
    /* 与投影一样：只认当前这个 step 的事件（跨轮/跨步的事件不参与） */
    if (data.turn !== open.turn || data.step !== open.step) continue
    if (event.type === 'assistant/attempt') {
      /* 已记下首 token 也要更新 reasoning（与投影一致） */
      const reasoning = open.reasoning === true || streamHasReasoning(data.stream)
      const first = firstStreamToken(data.stream)
      const missingFirst = open.firstTokenTime === null && first !== undefined && typeof first.time === 'number'
      if (missingFirst !== true && reasoning === open.reasoning) continue
      open.reasoning = reasoning
      if (missingFirst === true) {
        open.firstTokenTime = first.time
        open.firstTokenTool = first.tool === true
      }
      continue
    }
    if (event.type === 'tool/call') {
      if (typeof data.callId !== 'string' || data.callId.length === 0 || typeof event.time !== 'number') continue
      open.toolStarts[data.callId] = event.time
      continue
    }
    if (event.type === 'tool/result') {
      if (typeof event.time !== 'number') continue
      const message = data.message !== null && data.message !== undefined && typeof data.message === 'object' ? data.message : null
      const source = message !== null && message.source !== null && message.source !== undefined ? message.source : null
      const callId = message !== null && typeof message.toolCallId === 'string'
        ? message.toolCallId
        : source !== null && typeof source.callId === 'string' ? source.callId : ''
      if (callId.length === 0 || typeof open.toolStarts[callId] !== 'number') continue
      const start = open.toolStarts[callId]
      delete open.toolStarts[callId]
      open.toolIntervals.push([start, Math.max(start, event.time)])
      continue
    }
    if (event.type !== 'assistant/message') continue
    const step = open
    open = null
    const started = step.startTime
    const first = step.firstTokenTime !== null
      ? { time: step.firstTokenTime, tool: step.firstTokenTool === true }
      : firstStreamToken(data.stream)
    if (first === undefined || typeof first.time !== 'number' || typeof event.time !== 'number') continue
    out.ttftMs += Math.max(0, first.time - started)
    out.ttftSteps += 1
    const output = stepOutputTokens(data.usage)
    const decode = Math.max(0, event.time - first.time)
    if (output !== null && decode > 0 && first.tool !== true) {
      out.decodeMs += decode
      out.decodeTokens += output
    }
    if (output !== null && output > 0 && first.tool !== true) {
      /* 窗口净时长：先按窗口起点裁剪工具区间，再扣并集（与主会话投影同一算法） */
      const windowMs = (from) => Math.max(0, event.time - from - toolIntervalUnionMs(step, from, event.time))
      const decodeMs = windowMs(first.time)
      const requestMs = windowMs(started)
      const reasoning = step.reasoning === true || streamHasReasoning(data.stream)
      const decodeTrusted = decodeMs >= TPS_MIN_WINDOW_MS && decodeMs >= TPS_DECODE_SHARE_MIN * requestMs
      const measuredMs = reasoning === true && decodeTrusted === true ? decodeMs : requestMs
      if (measuredMs >= TPS_MIN_WINDOW_MS) {
        out.speedMs += measuredMs
        out.speedTokens += output
      }
    }
  }
  return out
}

/* 单个后代文件在"某个 mtime/size + 某个窗口起点 + 某个价格指纹"下的汇总。
   队友一边写、底栏一边每秒一问：一次变化只该重解压**变了的那一份**，
   其余文件直接复用上次的结果 —— 否则每问一次就要把所有队友的日志重解一遍。
   键里带 mtime/size（文件一变就换键）与价格指纹（改价后必须按新价重算，
   否则「总计」里本会话用新价、队友用旧价，一个数字混两套价）。
   上限必须 ≥「后代数 × 窗口数」：客户端固定问两个窗口（整会话 + 本轮），
   所以 64 这种小上限在几十个队友时就会互相驱逐，**每次有文件变化都退化成全量解压**
   （实测 120 个队友改 1 个文件：上限 64 时读 121 份 / 75ms）。取 4096 = 后代上限 2000 × 2，
   正常永远不淘汰；每个条目只有几个数字，就算填满也就几十万个数字量级的内存。
   注：review-final 曾建议降到 1024（理由是"活跃键 28 秒写满、每次新键触发淘汰"），
   经复核**不采纳**：淘汰取 `Map.keys().next()` 是常数时间、不是全表遍历（实测 <1ms/次），
   收益接近零；而 1024 < 4000 会让正常场景就开始误删仍有用的键。 */
const SUBAGENT_FILE_CACHE_MAX = 4096
const subagentFileCache = new Map()
/* 事件缓存按“估算字节数”再做一道总上限：条目数上限只数文件个数，不数每个文件里存了多少
   条 usage 事件。一个跑了几千次模型调用的队友日志，单条就可能几 MB；4096 个这样的条目
   会吃掉数百 MB。按 160 字节/事件估算，64 MB 总预算内正常场景永远不淘汰。 */
const SUBAGENT_FILE_CACHE_BYTES_MAX = 64 * 1024 * 1024
const SUBAGENT_FILE_EVENT_EST_BYTES = 160
let subagentFileCacheBytes = 0

function subagentFileEntryBytes(entry) {
  const events = entry !== null && entry !== undefined && Array.isArray(entry.events) ? entry.events.length : 0
  return 64 + events * SUBAGENT_FILE_EVENT_EST_BYTES
}

function trimSubagentFileCache() {
  while (subagentFileCache.size > SUBAGENT_FILE_CACHE_MAX || subagentFileCacheBytes > SUBAGENT_FILE_CACHE_BYTES_MAX) {
    const oldest = subagentFileCache.keys().next()
    if (oldest.done === true) break
    const value = subagentFileCache.get(oldest.value)
    subagentFileCache.delete(oldest.value)
    subagentFileCacheBytes -= subagentFileEntryBytes(value)
  }
}

/** 写入/替换一条文件缓存并做淘汰。替换旧键时先扣掉旧条目字节，避免账目漂移。 */
function putSubagentFileCacheEntry(aggKey, entry) {
  const previousEntry = subagentFileCache.get(aggKey)
  if (previousEntry !== undefined) {
    subagentFileCacheBytes -= subagentFileEntryBytes(previousEntry)
    subagentFileCache.delete(aggKey)
  }
  subagentFileCacheBytes += subagentFileEntryBytes(entry)
  subagentFileCache.set(aggKey, entry)
  trimSubagentFileCache()
}

/* `file|mtime|size` → 该日志**最后一条事件的类型**（`turn/end` = 这一轮已收尾）。
   与 subagentHeaders 同一套失效口径（文件一变就换键），但**只对当前会话的后代**按需读：
   队友在跑时这条路由每秒被问一次，文件没变就一次 IO 都不做。
   上限与文件用量缓存一致，正常永远不淘汰。 */
const SUBAGENT_LAST_EVENT_CACHE_MAX = 4096
const subagentLastEventCache = new Map()

function lastEventTypeCached(one) {
  const key = one.file + '|' + String(one.mtimeMs) + '|' + String(one.size)
  if (subagentLastEventCache.has(key) === true) return subagentLastEventCache.get(key)
  const type = lastEventTypeOfFile(one.file, one.size)
  subagentLastEventCache.set(key, type)
  while (subagentLastEventCache.size > SUBAGENT_LAST_EVENT_CACHE_MAX) {
    const oldest = subagentLastEventCache.keys().next()
    if (oldest.done === true) break
    subagentLastEventCache.delete(oldest.value)
  }
  return type
}

/* 「最后一个子会话结束距今多久算陈旧」—— 超过这个年龄、且末事件不是 `turn/end` 的会话，
   一律按「已结束」处理。为什么需要这道门槛：真实会话日志里存在大量**残尾**（本机 246 份
   里有 7 个父会话带 3～5 天前的尾巴，末事件是 tool/call / step/start / session/title /
   session/end-seed）。它们永远等不到 turn/end，只按事件类型判就会被**永久**当成"在跑"，
   于是客户端时钟永不降档、每秒 2 次打这条路由，白烧主线程。

   为什么是 10 分钟：真在思考的队友不会 10 分钟不写一个字节（写日志的粒度是"帧"，
   一次工具调用、一次模型输出都会落帧）；而误判的代价远小于永久每秒空转 ——
   真出现一个真在跑但静默超过 10 分钟的队友，最坏结果只是最坏情况下总计时钟提前降档，
   点开气泡仍会强制刷新，数字不会错，只是不再每秒跳动。 */
const STALE_CHILD_MS = 10 * 60 * 1000

/* 「在不在跑」的结论节流：同一次 1 秒内、同一批会话，直接复用上次算出来的数字。
   为什么需要它：`lastEventTypeCached` 的键含 mtime+size，而活跃队友每帧都在写日志 ⇒
   键一直在变 ⇒ 基本不命中，实测 146 个活跃文件 103ms/轮、每秒 2 轮 ≈ 207ms/s。
   这条路由每秒被问 2 次（整会话 + 本轮各一次），两次的 reading 集合完全一样，
   所以第二次几乎必然能命中。

   失效靠 key：key 由「子会话 id + mtime + size」拼成 —— 换会话（BFS 结果变了）或
   任何一个文件写了新内容，key 就变，必须重算。因此**不会**出现「A 会话的结论被 B 会话
   复用」；也不会出现「刚结束的队友还被算 1 秒在跑」被无限延长 —— 只宽限 999ms。 */
const SUBAGENT_RUNNING_CACHE_MS = 1000
let subagentRunningCache = { at: 0, key: null, value: null }

/* 「团队外的独立子智能体」id 集合的缓存（键 = 父会话文件 + mtime + size）。
   为什么要缓存：父会话（Lead）日志是整棵树里最大的一份（实测几 MB），解压全文再扫一遍
   是几十毫秒级的同步开销，而这条路由每秒被问 2 次 —— 绝不能每请求解一遍。
   为什么容量取 64 而不是 4096：这里缓存的不是"每个子会话"，而是"每个**父**会话"，
   一个人同时开的会话数量是个位数，64 已经非常宽裕；条目里也只有一组 uuid，
   不像文件用量缓存那样需要几百上千条。 */
const SUBAGENT_SPAWN_CACHE_MAX = 64
const subagentSpawnCache = new Map()

/* 工具返回文本里"这次真的起了一个独立子智能体"的标记：`started subagent <uuid>`。
   为什么只认这一种文本：团队成员由 `spawn_teammate` 创建，它的返回里**没有**这句话；
   而 `subagent` / `subagent_fork` 起独立子智能体的返回里有。312 个真实会话目录核对过，
   两者的日志头部字段完全一样（parentSession + origin:"subagent" + delegationDepth:1），
   所以除了这条文本没有别的可靠判据。 */
const SPAWNED_ID_PATTERN = /started subagent ([0-9a-f-]{36})/g

/**
 * 扫一份父会话日志的文本，取出**团队外独立子智能体**的 id 集合。
 *
 * 两趟扫（都很便宜，只是 JSON.parse 那些 tool/call、tool/result 行；
 * PTC 会话再加 tool/ptc-dispatch-start / tool/ptc-dispatch 两类）：
 *   ① `tool/call` / `tool/ptc-dispatch-start` 且 `data.name` 是 subagent / subagent_fork
 *      → 记下 `data.callId`（PTC 是 `data.subCallId`）；
 *   ② `tool/result` / `tool/ptc-dispatch` 命中上面那些 id → 把返回文本
 *      （`data.message.content[].text`，PTC 是 `data.content[].text`）拼起来，用 SPAWNED_ID_PATTERN 抓 uuid。
 * 只看这两类工具：别的工具就算返回了 "started subagent" 也不是"起子会话"的意思，
 * 收窄范围能少解析大量无关行、也少一份误判来源。
 */
function spawnedIdsOfText(text) {
  const out = new Set()
  if (typeof text !== 'string' || text.length === 0) return out
  const callIds = new Set()
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    /* 便宜的预筛：只有这两类事件可能带我们要的东西 */
    if (line.indexOf('"tool/call"') < 0 && line.indexOf('"tool/result"') < 0 && line.indexOf('"tool/ptc-dispatch') < 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data === null || data === undefined || typeof data !== 'object') continue
    if (event.type === 'tool/call') {
      if (data.name !== 'subagent' && data.name !== 'subagent_fork') continue
      if (typeof data.callId === 'string' && data.callId.length > 0) callIds.add(data.callId)
      continue
    }
    /* PTC 会话里 subagent / subagent_fork 是 tool/ptc-dispatch-start，结果事件
       tool/ptc-dispatch 共用同一个 subCallId（都没有 turn/step）。 */
    if (event.type === 'tool/ptc-dispatch-start') {
      if (data.name !== 'subagent' && data.name !== 'subagent_fork') continue
      if (typeof data.subCallId === 'string' && data.subCallId.length > 0) callIds.add(data.subCallId)
      continue
    }
    let content
    if (event.type === 'tool/result') {
      if (typeof data.toolCallId !== 'string' || callIds.has(data.toolCallId) !== true) continue
      /* 返回结构：data.message.content[] 里每块可能有 text；拼起来再抓（跨块断开也能抓到） */
      const message = data.message !== null && data.message !== undefined && typeof data.message === 'object'
        ? data.message
        : null
      content = message !== null && Array.isArray(message.content) ? message.content : []
    } else if (event.type === 'tool/ptc-dispatch') {
      if (typeof data.subCallId !== 'string' || callIds.has(data.subCallId) !== true) continue
      /* PTC 的结果把内容直接放在 data.content[]（不是 data.message.content） */
      content = Array.isArray(data.content) ? data.content : []
    } else {
      continue
    }
    let joined = ''
    for (let k = 0; k < content.length; k += 1) {
      const block = content[k]
      if (block === null || block === undefined || typeof block !== 'object') continue
      if (typeof block.text === 'string') joined += block.text
    }
    /* 另外兜一层：有些返回把文本直接放在 data.output / data.text 上 */
    if (typeof data.output === 'string') joined += data.output
    if (typeof data.text === 'string') joined += data.text
    if (joined.length === 0) continue
    SPAWNED_ID_PATTERN.lastIndex = 0
    let match = SPAWNED_ID_PATTERN.exec(joined)
    while (match !== null) {
      out.add(match[1])
      match = SPAWNED_ID_PATTERN.exec(joined)
    }
  }
  return out
}

/** 父会话日志 → 团队外独立子智能体的 id 集合（带 file|mtime|size 缓存，失败也缓存空集）。 */
function subagentSpawnedIdsOf(parentEntry) {
  if (parentEntry === undefined || parentEntry === null) return new Set()
  const key = parentEntry.file + '|' + String(parentEntry.mtimeMs) + '|' + String(parentEntry.size)
  const hit = subagentSpawnCache.get(key)
  if (hit !== undefined) {
    /* delete + set：让它变成 Map 里最新的一个（按插入顺序淘汰最久没被用到的） */
    subagentSpawnCache.delete(key)
    subagentSpawnCache.set(key, hit)
    return hit
  }
  let text = null
  try {
    text = zstdText(readFileSync(parentEntry.file))
  } catch (error) {
    /* 读不出就当"没有独立子智能体"：所有直接后代都按团队成员算（与下面的兜底一致） */
    text = null
  }
  const ids = text === null ? new Set() : spawnedIdsOfText(text)
  subagentSpawnCache.set(key, ids)
  while (subagentSpawnCache.size > SUBAGENT_SPAWN_CACHE_MAX) {
    const oldest = subagentSpawnCache.keys().next()
    if (oldest.done === true) break
    subagentSpawnCache.delete(oldest.value)
  }
  return ids
}

/* 「明确的收尾事件」白名单 —— **判定以它为主**：末事件在这里 ⇒ 结束；其余一律算在跑。
 *
 * 设计演进（记下来，免得后来人又改回去）：
 *   ① 最初是「末事件 ≠ turn/end 就算在跑」—— 正向排除。上游每加一种回合后的元事件
 *      （起标题、写种子、切模型…）就漏一个。实测 `session-ba3730c2` 末三条是
 *      `turn/end` → `session/end-seed` → `session/title`，末事件是 `session/title`
 *      ⇒ 被判成在跑 ⇒ 父会话底栏白转 10 分钟。这是用户报的"没人在跑却蓝色转圈"。
 *   ② 中间试过反向判据（只有 BUSY 名单里的事件才算在跑）。**这个方向是错的**：
 *      实测把正在写代码的会话（末事件 `job/registered`，mtime 只有 7 秒前）判成了死。
 *      逐个往 BUSY 里打补丁（加 job/registered、再加 user/message…）永远追不上上游。
 *   ③ 现在这版：**白名单为主**。
 *
 * 为什么方向选"默认活着"：两个方向的代价不对称 ——
 *   · 误判成**在跑**：圆环多转几分钟、时钟多跳几秒，烧点电，**数据是对的**；
 *   · 误判成**结束**：总计冻结、队友花费不再更新，**数据是错的**（正是用户报过的原始缺陷）。
 * 所以不认识的末事件一律先当活着，由 STALE_CHILD_MS（10 分钟）兜住所有陈旧的尾巴。
 * 代价是将来上游新增"收尾类"元事件时要往这里加一条；加漏了只是多转 10 分钟，不是数据错误。 */
const IDLE_EVENT_TYPES = new Set([
  'turn/end',
  'session/title',
  'session/end-seed',
  'session/title-llm-request',
  'model/selection',
])

/**
 * 一个后代条目（`{id,file,mtimeMs,size}`）现在是不是"在跑"。
 *
 * 判定顺序：
 *   ① 末事件在 IDLE_EVENT_TYPES 里 ⇒ **结束**（这是唯一的"判定死"的入口）
 *   ② 末事件读不出来（null）⇒ 当作不知道 ⇒ 按在跑（仅受年龄门槛约束）
 *   ③ 其余任何类型（busy 事件、`job/registered`、`user/message`、以及上游将来新增的）
 *      ⇒ **在跑**，除非日志超过 STALE_CHILD_MS 没动过（残尾兜底）
 *
 * 抽出来给"直接后代"与"孙会话"共用 —— 两边必须是同一套判定，否则会出现
 * 「成员已结束、它的孙会话还在跑」这种经典形态被漏算。
 */
function isRunningEntry(one, now) {
  const last = lastEventTypeCached(one)
  const ageOk = typeof one.mtimeMs !== 'number' || now - one.mtimeMs <= STALE_CHILD_MS
  /* 读不出来 ⇒ 不知道 ⇒ 按在跑（宁可多刷一秒，也别把真在跑的判成结束） */
  if (last === null) return ageOk
  if (IDLE_EVENT_TYPES.has(last) === true) return false
  /* 其余一律算在跑：白名单之外全部默认活着，让年龄门槛去兜陈旧的 */
  return ageOk
}

/* 仅供测试：把在跑判定与两份名单暴露出来。
   为什么值得开这个口子：`isRunningEntry` 的输入是 `{id,file,mtimeMs,size}`，
   而其中"文件读不出来 ⇒ lastEventTypeCached 返回 null ⇒ 按在跑"这条分支，
   **没法用真实夹构造**（header 与首个 turn/start 压在同一 zstd 帧里，
   header 可读就必然能读到 turn/start）。传一个不存在的 file 路径就能精确命中它。
   宿主只消费 `apply`，多导出一个纯函数不影响加载。 */
/* 仅测试用的内部入口（与 isRunningEntry 同样的先例）：
   verify-subagent-total / verify-timing / verify-host 直接驱动这些纯逻辑与缓存，
   避免为了测试再造一套会话日志。生产路径不会调用它们。 */
export {
  isRunningEntry,
  IDLE_EVENT_TYPES,
  parentLogFactsOf,
  parentLogFactsOfText,
  currentProfileDir,
  subagentFileEntryBytes,
  putSubagentFileCacheEntry,
  /* Magpie 余额的 host 端入口：verify-magpie-quota 用它打真实生产路径（纯查询，无副作用）。 */
  queryBalance as queryBalanceForTest,
  /* Magpie 服务档位倍率纯函数（verify-provider-fees 直接断言 priority 1.5/2/1.5 与未知档=1）。 */
  magpieTierMultiplier as magpieTierMultiplierForTest,
  /* 通用中转站余额：测试直接驱动纯解析、settings 服务发现与本地 mock fetch。 */
  providerConfigFromSettings,
  /* relaySettings 合并逻辑（仅测试：验证改地址/解析字段清 balanceKind、无关更新保留）。 */
  relaySettings as relaySettingsForTest,
  parseGenericRelayBalance,
  parseGenericRelayBalanceAny,
  queryGenericRelayBalance,
  /* 空地址探测的冷却表与指纹（仅测试：验证同长度不同凭据不共享冷却、Map 容量上限）。 */
  relayDiscoveryFailures as relayDiscoveryFailuresForTest,
  recordRelayDiscoveryFailure,
  discoveryFingerprint,
  RELAY_DISCOVERY_FAILURES_MAX,
  /* relay-balance-config GET 的来源校验纯函数（仅回环），供 verify-host 直接驱动。 */
  isLocalRequestHost as isLocalRequestHostForTest,
  isLocalOriginHeader as isLocalOriginHeaderForTest,
  isCrossSiteFetchSite as isCrossSiteFetchSiteForTest,
  isLoopbackAddress as isLoopbackAddressForTest,
  isLocalSourceRequest as isLocalSourceRequestForTest,
}

/* 「上下文占用百分比」的缓存（键 = 子会话文件 + mtime + size）。
   为什么要它：算这个数要拿到**最后一条** usage 与 **最后一条** request/context，
   尾部 64KB 的帧不一定覆盖得到，只能整份解压 —— 而这条路由每秒被问 2 次。
   慢是真实的：活跃队友的文件每秒都在变，缓存对它们命中率低。所以这条路径只对
   **在跑的子会话**做（通常个位数），绝不对全部后代做，这是本功能能接受的前提。
   上限 512：只缓存"在跑"的那些，一个人在跑的时候同时活跃的会话也就几十个。 */
const SUBAGENT_CONTEXT_CACHE_MAX = 512
const subagentContextCache = new Map()

/**
 * 一份子会话日志 → 上下文占用百分比（0~100，一位小数）；算不出给 null。
 *
 * 两个输入（都是"最后一条" —— 同一会话会写多条，只有最后那条代表当前状态）：
 *   ① `request/context` 的 `data.contextWindow`（模型的上下文窗口大小，如 1000000）；
 *   ② `assistant/message` 的 `data.usage.totalTokens`。
 *      **只取 totalTokens，不要再把 input/cacheRead/output 加一遍**：实测上游给的
 *      totalTokens 已经是这三者之和（629 + 252416 + 103 = 253148），再加就翻倍。
 *
 * 两个值缺一不可：contextWindow 缺失或 ≤0 ⇒ **返回 null 让调用方跳过这个会话**，
 * 绝不当成 0 —— 0 会参与 teamContextPercent / deepContextPercent 的"取最大"，
 * 把两个数都污染成 0（算不出来的会话压根不该参与比较）。
 */
function contextPercentOfText(text) {
  if (typeof text !== 'string' || text.length === 0) return null
  let contextWindow = null
  let totalTokens = null
  let messageTime = -Infinity
  let contextTime = -Infinity
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    /* 便宜的预筛：只有这两类事件相关 */
    if (line.indexOf('"request/context"') < 0 && line.indexOf('"assistant/message"') < 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch (error) {
      continue
    }
    if (event === null || typeof event !== 'object') continue
    const data = event.data
    if (data === null || data === undefined || typeof data !== 'object') continue
    const at = typeof event.time === 'number' ? event.time : i
    if (event.type === 'request/context') {
      const size = Number(data.contextWindow)
      /* 只认正数：0 / 负数 / NaN 都不是有效窗口 */
      if (Number.isFinite(size) !== true || size <= 0) continue
      if (at >= contextTime) {
        contextTime = at
        contextWindow = size
      }
      continue
    }
    if (event.type !== 'assistant/message') continue
    const usage = data.usage
    if (usage === null || usage === undefined || typeof usage !== 'object') continue
    const total = Number(usage.totalTokens)
    if (Number.isFinite(total) !== true || total < 0) continue
    if (at >= messageTime) {
      messageTime = at
      totalTokens = total
    }
  }
  if (contextWindow === null || totalTokens === null) return null
  const percent = (totalTokens / contextWindow) * 100
  if (Number.isFinite(percent) !== true) return null
  /* clamp 0~100：上游偶尔给出超过窗口的数（窗口改小过 / totalTokens 含未计入部分），
     大于 100 在圆环上没有意义，夹住比显示 137% 更合理 */
  return Math.round(Math.min(100, Math.max(0, percent)) * 10) / 10
}

/** 一个子会话文件 → 上下文占用百分比（带 `file|mtime|size` 缓存；算不出缓存 null）。 */
function contextPercentOf(one) {
  const key = one.file + '|' + String(one.mtimeMs) + '|' + String(one.size)
  const hit = subagentContextCache.get(key)
  if (hit !== undefined) {
    subagentContextCache.delete(key)
    subagentContextCache.set(key, hit)
    return hit
  }
  let text = null
  try {
    text = zstdText(readFileSync(one.file))
  } catch (error) {
    text = null
  }
  const value = text === null ? null : contextPercentOfText(text)
  subagentContextCache.set(key, value)
  while (subagentContextCache.size > SUBAGENT_CONTEXT_CACHE_MAX) {
    const oldest = subagentContextCache.keys().next()
    if (oldest.done === true) break
    subagentContextCache.delete(oldest.value)
  }
  return value
}

/**
 * 「在跑」的分层计数 + 分层上下文占用：返回
 * `{ running, teamRunning, deepRunning, teamContextPercent, deepContextPercent }`，
 * 且恒有 `running === teamRunning + deepRunning`。
 *
 * 为什么要分层（用户新功能）：上下文占用圆环**颜色**表示"谁在跑" ——
 * 团队成员在跑 = 蓝色，只有更深一层的子智能体在跑 = 紫色，Lead 也在跑 = 绿色；
 * 圆环**弧长**表示"那一级里谁的上下文占用"。两件事相互独立，所以要成对的数。
 *
 * 两个 percent 的取值方向**一致**：都取最大值。
 *   · `teamContextPercent` 取在跑成员里的**最大**值（多个成员同时跑时，圆环显示最满的那个）；
 *   · `deepContextPercent` 取在跑更深会话里的**最大**值。
 *     这一条用户改过口径：最初要求取最小（"上下文占用要显示最少的那个"），
 *     后来改成取最大，原话：「紫色旋转也要占用最高的那个。」
 *     所以现在两层同向 —— 谁占用最高就显示谁，圆环不会因为"这一级里最闲的那个"
 *     而显得很空。
 * 注意：**方向一致不代表可以合并**。两个数来自不同的会话集合（团队成员 vs 更深一层），
 * 各自独立折叠，不能拿一个去顶另一个。
 *
 * 分类规则（靠"有没有出现在父日志的 `started subagent` 名单里"）：
 *   · 直接后代中、id 在名单里 ⇒ 团队外的独立子智能体 ⇒ `deep`；
 *   · 直接后代中、id 不在名单里 ⇒ 团队成员（`spawn_teammate` 不写那条文本）⇒ `team`；
 *   · 在跑的后代的**直接子会话**（孙会话）⇒ 一律 `deep`（任何层级的下派都算"更深"）。
 *
 * 性能四条（这条路由每秒被问 2 次，缺一条都会白烧主线程）：
 *   ① 父日志按 `file|mtime|size` 缓存，文件不变就一次都不解压（见 subagentSpawnedIdsOf）；
 *   ② **一个在跑的都没有时，根本不去碰任何日志** —— 直接 0/0/0/null/null 返回；
 *   ③ 整批结论（五个值一起）走同一份 1 秒节流缓存，不为多算两个数再来一遍；
 *   ④ 上下文占用只对**在跑**的会话算（通常个位数），且按文件指纹缓存。
 */
function runningBreakdownOf(sessionId, reading, parentEntry, index) {
  const now = Date.now()
  /* key 要同时覆盖：直接后代集合、以及父会话文件指纹（父日志变了 ⇒ 名单可能变了，
     分类要重算）。含 id 保证换会话一定换 key，不会被别的会话复用。 */
  const readingKey = reading.length === 0
    ? 'empty'
    : reading.map((one) => one.id + '|' + String(one.mtimeMs) + '|' + String(one.size)).join(';')
  const parentTag = parentEntry === undefined || parentEntry === null
    ? 'parent:none'
    : 'parent:' + String(parentEntry.mtimeMs) + ':' + String(parentEntry.size)
  const key = sessionId + '#' + readingKey + '#' + parentTag
  if (subagentRunningCache.key === key && now - subagentRunningCache.at < SUBAGENT_RUNNING_CACHE_MS) {
    return subagentRunningCache.value
  }
  const idle = { running: 0, teamRunning: 0, deepRunning: 0, teamContextPercent: null, deepContextPercent: null }
  /* 先只判"在跑"：这一步只读每个后代日志的尾部 64 KB（文件没变时命中缓存不读） */
  const runningKids = []
  for (let i = 0; i < reading.length; i += 1) {
    if (isRunningEntry(reading[i], now) === true) runningKids.push(reading[i])
  }
  /* 优化②：没有直接后代在跑时，孙会话也不可能在跑（它们的父会话已结束/已陈旧），
     所以五个值直接给空 —— **完全不去读父会话日志**（那是这份树上最大的文件）。 */
  if (runningKids.length === 0) {
    subagentRunningCache = { at: now, key: key, value: idle }
    return idle
  }
  /* 优化①：到了这里才需要父日志里的"独立子智能体名单"（缓存命中时不解压） */
  const spawned = subagentSpawnedIdsOf(parentEntry)
  let team = 0
  let deep = 0
  let teamMax = null
  let deepMax = null
  /* 把一个"在跑"的会话收进某一层：先计数，再按各层的方向折叠上下文占用 */
  const addTeam = (one) => {
    team += 1
    const percent = contextPercentOf(one)
    if (percent === null) return
    /* 团队层取**最大**：多个成员同时跑时，圆环要显示最满的那个 */
    if (teamMax === null || percent > teamMax) teamMax = percent
  }
  const addDeep = (one) => {
    deep += 1
    const percent = contextPercentOf(one)
    if (percent === null) return
    /* 深层也取**最大**（与团队层同向，用户后来改的口径：「紫色旋转也要占用最高的那个。」）；
       算不出百分比的会话在这一步就被跳过了，不会被当成 0 拉低结果 */
    if (deepMax === null || percent > deepMax) deepMax = percent
  }
  for (let i = 0; i < runningKids.length; i += 1) {
    const one = runningKids[i]
    if (spawned.has(one.id) === true) {
      /* 团队外的独立子智能体：自己算深的，它下派的孙会话也算深的 */
      addDeep(one)
      continue
    }
    /* 不在名单里 ⇒ 团队成员（兜底：父日志里没有任何 subagent 记录时全部落到这里，
       与"团队会话里子会话默认是成员"的常识一致） */
    if (one.parentSession === sessionId) addTeam(one)
    else addDeep(one)
  }
  const value = {
    running: team + deep,
    teamRunning: team,
    deepRunning: deep,
    teamContextPercent: teamMax,
    deepContextPercent: deepMax,
  }
  subagentRunningCache = { at: now, key: key, value: value }
  return value
}

/**
 * 一个后代文件的**原始 usage 事件轴**（带记忆化）。
 *
 * 为什么缓存的是事件而不是算好的金额 —— 这是本函数最关键的设计点：
 *
 *   · 旧实现把**窗口起点 `fromMs`** 也放进缓存键，然后缓存"已按窗口过滤并算好金额"的结果。
 *     可 `fromMs` 是"本轮起点"、由客户端每秒推着走 ⇒ 键每秒都变 ⇒ **每个文件每秒重解压一遍**。
 *     实测：72 个文件全量重算 2593ms，其中 69 个是 5 分钟没动过的**静态历史**（28.0 MB）
 *     —— 它们一辈子都不会再变，却每次都在被重新解压。这就是用户说的
 *     「之前已经计算好的费用不是说了不变了吗？后续不应该就一直处于增量的状态吗？」
 *   · 现在键里只留**文件身份**（路径 + mtime + size + 价格指纹），缓存值是
 *     `{ events, stats }` —— 全部 usage 事件的时间轴（不按窗口筛）+ 与会话时长相关的统计。
 *     窗口筛选与计价都挪到调用侧、每次现算（在内存数组上跑，微秒级）。
 *
 * **金额绝不能存进缓存**：用户改单价后，历史金额要按**新价**重算，这是既有语义。
 * 存成死金额会让改价对历史不生效（或者得靠价格指纹把整批缓存打掉、白丢一次收益）。
 * 这里存的是"用量事实"（时间 + 模型 + token 数），金额永远由当前的 `tokenCost` 现算。
 *
 * `stats`（首字/解码累计）只依赖文件内容、与窗口和价格都无关，所以搭同一次读一起折出来并存下 ——
 * 旧实现每次 fromMs 变都把它重跑一遍（实测 575ms / 72 文件），纯浪费。
 */
function subagentFileUsage(one, fromMs, fingerprint) {
  const aggKey = one.file + '|' + String(one.mtimeMs) + '|' + String(one.size) + '|' + fingerprint
  const entry = subagentFileCache.get(aggKey)
  /* 缓存未命中 → 交给异步版去读盘 + 解压（这条路由每秒被问两次，不能整份日志同步解）。
     返回 Promise 是**新契约**：唯一调用点已经 await，命中缓存时仍是同步返回的成品值。 */
  if (entry === undefined) return subagentFileUsageAsync(one, fromMs, fingerprint)
  return usageAggOfEntry(entry, fromMs)
}

/**
 * 冷路径的异步本体：读文件与解压都在 libuv 线程池里，主线程在 8 MB 日志解压期间是空的。
 *
 * 缓存语义一个字都没改：键仍是 `文件 + mtime + size + 价格指纹`，解不动 → 当 0。
 * 缓存写入挪到 await 之后 —— 并发两个请求都算一遍再各自写同一份值，结果等价
 * （同一份文件 → 同一个值），代价是极端情况下多解一次，换取"绝不把半成品写进缓存"。
 */
async function subagentFileUsageAsync(one, fromMs, fingerprint) {
  const aggKey = one.file + '|' + String(one.mtimeMs) + '|' + String(one.size) + '|' + fingerprint
  const entry = { events: [], stats: { ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0, speedMs: 0, speedTokens: 0 } }
  let text = null
  try {
    text = await zstdTextAsync(await fsPromises.readFile(one.file))
  } catch (error) {
    /* 解不动 / 文件没了：这一份当 0，其余后代照算 */
    text = null
  }
  if (text !== null) {
    /* 传 0 = 不做窗口筛选，把整份日志的 usage 事件都收下来 */
    const picked = await pickUsageEventsAsync(text, 0)
    picked.forEach((event) => {
      entry.events.push({ time: event.time, model: event.model, provider: event.provider, parts: event.parts })
    })
    entry.stats = foldSessionTiming(text)
  }
  putSubagentFileCacheEntry(aggKey, entry)
  return usageAggOfEntry(entry, fromMs)
}

/** 缓存条目 → 本窗口的金额聚合。按窗口筛 + 按**当前**价格现算：事件留在缓存里，金额每次重算。 */
function usageAggOfEntry(entry, fromMs) {
  const agg = { cost: 0, byCurrency: {}, tokens: zeroTokens(), calls: 0, stats: entry.stats }
  for (const event of entry.events) {
    if (event.time < fromMs) continue
    const parts = event.parts
    agg.tokens.input += parts.input
    agg.tokens.cacheRead += parts.cacheRead
    agg.tokens.cacheWrite += parts.cacheWrite
    agg.tokens.output += parts.output
    /* 一次 usage 事件 = 一次调用（pickUsageEventsAsync 已按 turn/step 去过重、全 0 的不算） */
    agg.calls += 1
    /* 子代理用量聚合的 Magpie 分支：按实际模型价计，缺倍率默认 1；其余走原 tokenCost（普通 relay 缺倍率仍记 0）。 */
    const amount = isMagpieSubagentUsage(event.provider, event.model) === true
      ? magpieSubagentTokenCost(event.model, event.time, parts, event.provider)
      : tokenCost(event.model, event.time, parts, event.provider, relayFeeMultiplierForProvider(event.provider))
    agg.cost += amount
    /* 同一笔同时按"模型条目的币种"分桶：客户端混币时要折成一个数字（见 tokenCostCurrency） */
    const code = tokenCostCurrency(event.model)
    agg.byCurrency[code] = (agg.byCurrency[code] ?? 0) + amount
  }
  return agg
}

/** 测试用：清空两份子智能体缓存并复位字节账，避免用例之间互相污染。 */
export function resetSubagentCachesForTest() {
  subagentFileCache.clear()
  subagentFileCacheBytes = 0
  subagentSinceCache.clear()
  subagentSinceCacheBytes = 0
}

/** 测试用：读缓存规模/字节账（只读，不改状态）。 */
export function subagentCacheStatsForTest() {
  return {
    fileSize: subagentFileCache.size,
    fileBytes: subagentFileCacheBytes,
    sinceSize: subagentSinceCache.size,
    sinceBytes: subagentSinceCacheBytes,
  }
}

/**
 * 从 `sessionId` 出发，把它**全部后代**（多层：队友再开队友）的用量汇总起来。
 *
 * 只统计后代，不统计父会话自己 —— 本会话的费用客户端已经算在「总计」里了。
 * 计价走当前价格库（`tokenCost` → `priceEntryFor`），与底栏、台账同一套单价。
 *
 * 窗口起点（`sinceMs`，毫秒）的三种来源，见 `sinceSource`：
 *   · `client`：客户端传了（它精确知道自己那一轮）→ 只看 `event.time >= sinceMs`；
 *     **但客户端的起点可能过期**（新一轮已写 `turn/start`、客户端节点还没跟上，
 *     它会把上一轮的起点送上来），所以再用父会话日志推的起点**按 max 收敛一道**
 *     （只收紧、不放大；`since=0` 是显式整会话，不收敛）；真收敛了会带
 *     `sinceClamped: true`（`sinceSource` 仍是 `client`）；
 *   · `host`：没传 → host 读**父会话自己**的日志推一个起点（最后一条 `turn/start`，
 *     但和最后一条**真实用户输入**的 `user/message` 取较新的那个 —— 后者更新说明新一轮
 *     已开始、其 `turn/start` 还没落盘，沿用旧起点会把上一轮算进来；同轮注入的
 *     subagent-settled / team-message / tool-jobs 等通知不算，见 parentLogFactsOfText 的 since 规则）；
 *     而且**推出来的起点之后必须真的有用量事件**，否则说明起点无从验证，同样当
 *     `none`（宁少不多）；
 *   · `none`：父会话日志缺失/读不出，或推出来的起点事后没有事件 → 本轮**什么都不并**
 *     （整条返回零值），绝不退回整会话 —— 用户规则：本轮只能小不能大；
 *     要整会话（「总计」那一项）就显式传 `since=0`。
 * 全程只读会话日志，不碰台账、不写任何文件。
 *
 * **排进台账队列**（不是怕写冲突，是怕混价）：价格库的换入换出发生在 `queueLedgerJob` 里，
 * 排在同一条队列上就不会"扫到一半换了价"（否则同一个数字里前几笔按旧价、后几笔按新价）。
 * 顺带还解决了并发去重：客户端一次到期会并发问两个窗口，串行执行时后一个必然命中
 * 前一个刚写好的缓存，同一批日志不会被重复冷解压。
 */
function collectSubagentUsage(sessionId, sinceMs) {
  /* 同一会话、同一窗口的并发请求直接共享一个 Promise：客户端一次到期会并发问两个窗口
     （整会话 since=0 + 本轮 since=...），React 严格模式下还可能重复发同一问。
     共享后同键请求只排一次台账队列、只跑一次聚合。 */
  const shareKey = String(sessionId) + '|' + String(sinceMs)
  const pending = subagentUsageInflight.get(shareKey)
  if (pending !== undefined) return pending
  const run = queueLedgerJob(() => collectSubagentUsageNow(sessionId, sinceMs))
  subagentUsageInflight.set(shareKey, run)
  const clear = () => { if (subagentUsageInflight.get(shareKey) === run) subagentUsageInflight.delete(shareKey) }
  void run.then(clear, clear)
  return run
}

async function collectSubagentUsageNow(sessionId, sinceMs) {
  /* 价格指纹：并进两个缓存键。改价后必须按新价重算 —— 否则队友那段会一直挂着旧价，
     同一个「总计」里本会话用新价、队友用旧价（实测缺陷）。 */
  const fingerprint = billingFingerprint()
  const clientSince = typeof sinceMs === 'number' && Number.isFinite(sinceMs) && sinceMs >= 0 ? sinceMs : null
  const files = sessionFilesCached()
  const index = await subagentIndexSnapshot(files)
  /* BFS 收全部后代：环形日志（A→B→A）靠 visited 兜住，不会转不出来 */
  const found = []
  const visited = new Set([sessionId])
  const queue = [sessionId]
  let truncated = false
  while (queue.length > 0) {
    const parent = queue.shift()
    const kids = index.children.get(parent)
    if (kids === undefined) continue
    for (let i = 0; i < kids.length; i += 1) {
      const child = kids[i]
      if (visited.has(child.id) === true) continue
      visited.add(child.id)
      if (found.length >= SUBAGENT_MAX_DESCENDANTS) {
        truncated = true
        break
      }
      found.push(child)
      queue.push(child.id)
    }
    if (truncated === true) break
  }

  /* 窗口起点从哪来：① 客户端给了（它精确知道自己那一轮）→ `client`；
     ② 没给就问 host 自己 —— 读**父会话自己**的日志取最后一条 turn/start（或更新的
     真实用户 user/message，见 parentLogFactsOfText；同轮注入的通知不算）→ `host`；
     ③ 两者都没有（父会话文件缺失/读不出）→ `none`：**本轮什么都不并**
     （用户规则：本轮只能小不能大，绝不能拿整会话的量顶上）。
     另外 host 推的起点还要过一道"事后有事件"的验证（见下面聚合之后的那段）。 */
  const parentEntry = refreshSubagentEntryStat(index.byId.get(sessionId))
  let sinceSource = 'none'
  let fromMs = null
  let clamped = false
  if (clientSince !== null) {
    sinceSource = 'client'
    fromMs = clientSince
    /* 客户端给的起点**可能已经过期**：它折叠的是对话节点，而新一轮从父会话写
       `turn/start` 到"本轮第一个 assistant 节点出现"之间有延迟（首字延迟量级，
       长思考/失败时更久），这期间客户端还会把**上一轮的起点**当 since 送上来，
       于是上一轮的队友用量被算进"本轮"（偏大）。这里用父会话日志推出来的起点
       兜一道：**只在收紧方向**生效（取较新的那个），绝不把窗口放大。
       `since=0` 是客户端显式要的整会话（「总计」那一问），不参与收敛。 */
    if (clientSince > 0 && parentEntry !== undefined) {
      const hostSince = await parentTurnStartOf(parentEntry)
      if (hostSince !== null && hostSince > fromMs) {
        fromMs = hostSince
        clamped = true
      }
    }
  } else if (parentEntry !== undefined) {
    const hostSince = await parentTurnStartOf(parentEntry)
    if (hostSince !== null) {
      sinceSource = 'host'
      fromMs = hostSince
    }
  }
  let hasWindow = fromMs !== null

  /* 每个后代文件的 mtime+size 直接用索引里刚 stat 到的那一份：它既是"要不要重算"的缓存键，
     也顺手滤掉了已经消失的文件（索引阶段已经 stat 过一遍，这里不再重复 statSync ——
     队友上百个时那一遍是实打实的开销）。索引与这里只差几微秒，真在这中间被写入的话，
     下一次请求（每秒一回）就会重新 stat 到。 */
  const parts = []
  const reading = []
  for (let i = 0; i < found.length; i += 1) {
    /* 只对“当前会话真正相关”的条目重新 stat：索引里的 mtime/size 可能停在上次读头时。
       `parentSession` 一并带上：分层计数要区分「直接后代（团队成员 / 团队外子智能体）」
       与「更深一层（成员下派的孙会话）」，判据就是 parentSession 是不是当前会话。
       注意 `found` 是**全部后代**（BFS，含孙辈及以上），所以这里不需要再单独查子表。 */
    const fresh = refreshSubagentEntryStat(found[i])
    reading.push({
      id: fresh.id, file: fresh.file, mtimeMs: fresh.mtimeMs, size: fresh.size,
      parentSession: fresh.parentSession,
    })
    parts.push(fresh.id + ':' + String(fresh.mtimeMs) + ':' + String(fresh.size))
  }
  /* 这几个字段**不受窗口影响**，所以在缓存检查之前就算好，命中缓存时也能带上：
     · running / teamRunning / deepRunning / 两个 ContextPercent：谁在跑、以及那一级的
       上下文占用（判据见 runningBreakdownOf：只读尾部一帧判在跑、按文件缓存，
       running 为 0 时连父日志都不读）；
     · hostTurnStart：host 推出来的本轮起点（内部 parentTurnStartOf 那个值），推不出来是 null。
       它还要过一道 sinceSource 的语义关 —— 本轮都不并队友（none）时没有"起点"可言，
       必须给 null，见下面的 turnStartFor。 */
  const runInfo = runningBreakdownOf(sessionId, reading, parentEntry, index)
  const running = runInfo.running
  const hostTurnStart = parentEntry === undefined ? null : await parentTurnStartOf(parentEntry)
  /* 语义与 sinceSource 对齐：none（推不出 / 推出来事后没证据）时给 null。 */
  const turnStartFor = (source) => (source === 'none' ? null : hostTurnStart)
  /* 新出现的子会话会改变文件集合（索引重建后出现在 found 里），键自然就变了；
     价格指纹也在键里：改价后这一段必须按新价重算，否则队友那段会一直挂着旧价。
     例外：窗口是 **host 推的**（含推不出来）时，父会话日志也必须进键 ——
     否则"新一轮开始了"改变不了键，缓存会一直沿用旧窗口（或一直沿用推不出来的空结果）。 */
  const parentTag = parentEntry === undefined
    ? 'parent:none'
    : 'parent:' + String(parentEntry.mtimeMs) + ':' + String(parentEntry.size)
  const cacheKey = sessionId + '@' + (hasWindow ? String(fromMs) : 'none') + '#' + fingerprint
  const keyParts = sinceSource === 'client' ? parts : parts.concat([parentTag])
  const key = cacheKey + '|' + keyParts.join('|')
  const cached = subagentUsageCache.get(cacheKey)
  if (cached !== undefined && cached.key === key) {
    /* 缓存里那份值是按**当时**的 sinceSource 存的；running 那一组也可能已经变了
       （队友刚跑完），所以这几个字段一律用本次算好的值覆盖，不读缓存那份。 */
    return withClampFlag(
      Object.assign({}, cached.value, {
        running: running,
        teamRunning: runInfo.teamRunning,
        deepRunning: runInfo.deepRunning,
        teamContextPercent: runInfo.teamContextPercent,
        deepContextPercent: runInfo.deepContextPercent,
        turnStartMs: turnStartFor(cached.value.sinceSource),
      }),
      clamped
    )
  }

  const total = { cost: 0, byCurrency: {}, tokens: zeroTokens(), calls: 0, stats: { ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0, speedMs: 0, speedTokens: 0 } }
  const children = []
  for (let i = 0; i < reading.length; i += 1) {
    if (hasWindow !== true) {
      /* 没有窗口（sinceSource='none'）：一个字节都不读 —— 本轮为空，但队友仍然列出来（都是 0），
         与"窗口里没有事件"保持同一种形状。total.stats 也随之为 0（它只服务于会话级那三项，
         客户端只从**整会话**那一份里读它）。 */
      children.push({ id: reading[i].id, cost: 0, tokens: zeroTokens(), calls: 0 })
      continue
    }
    const agg = await subagentFileUsage(reading[i], fromMs, fingerprint)
    children.push({ id: reading[i].id, cost: roundCost(agg.cost), tokens: agg.tokens, calls: agg.calls })
    total.cost += agg.cost
    /* 分币种累计：客户端按参考价比例折成底栏显示币种后再相加（混币时一个数字） */
    for (const code of Object.keys(agg.byCurrency)) {
      total.byCurrency[code] = (total.byCurrency[code] ?? 0) + agg.byCurrency[code]
    }
    total.tokens.input += agg.tokens.input
    total.tokens.cacheRead += agg.tokens.cacheRead
    total.tokens.cacheWrite += agg.tokens.cacheWrite
    total.tokens.output += agg.tokens.output
    total.calls += agg.calls
    /* 首字 / 解码的累计：这三项客户端只用在"会话级"那三个数上，
       所以它是**整会话**口径、与 since 窗口无关（窗口那边客户端不看它）。 */
    total.stats.ttftMs += agg.stats.ttftMs
    total.stats.ttftSteps += agg.stats.ttftSteps
    total.stats.decodeMs += agg.stats.decodeMs
    total.stats.decodeTokens += agg.stats.decodeTokens
    total.stats.speedMs += agg.stats.speedMs
    total.stats.speedTokens += agg.stats.speedTokens
    /* 每 16 个让出一次事件循环：146+ 个队友时 4 个一让太碎，宿主每秒都在被问，
       让出次数少一点能明显压低单次聚合的调度开销（文件用量已按文件缓存，重算只是少数）。 */
    if (i % 16 === 15) await new Promise((resolve) => setImmediate(resolve))
  }
  /* host 推出来的起点必须有"事后证据"才算有效。**证据有两条，任一条成立即可**：
     ① 父会话**自己**在窗口内有用量事件（fromMs 之后有 assistant/message 或
        compaction/summary 且带非空 usage）；
     ② 队友在窗口内有用量事件（`total.calls`，就是上面聚合出来的事件数）。
     为什么必须补上 ①：`total` 只累加**队友**，不含父会话自己。于是"新一轮已起、
     父会话主模型已产出、队友还没产出"这几秒里 `total.calls === 0`，旧实现把起点
     判成无效（sinceSource 从 host 掉成 none）—— 实测复现的缺陷。父会话自己那条
     assistant/message 就是"这个 turn/start 是活的"的直接证据。
     为什么保留 ②：**不许因此丢掉真实存在的队友用量**。队友在窗口内已经花了钱，
     说明这个起点确实是本轮起点（否则那笔钱会被静默抹掉，方向正是"少算"）。
     实测约束（2026-10-08，本机 41 份会话日志）：父会话最后一条 turn/start 之后
     "队友有、父会话自己没有用量事件"的窗口 0 个，但用例夹具 p-1 就是这一形态，
     且它钉住的契约是"host 代推 = 客户端传同一起点"—— 保留 ② 才能两边都不破。
     两条都不成立时才按用户的"宁少不多"当没有窗口 —— 本轮不含队友。
     判断只用已经折好的标量（父会话日志的最大用量时间、同一个窗口的聚合结果），
     没有再解压一遍。 */
  const parentFacts = sinceSource === 'host' && parentEntry !== undefined ? await parentLogFactsOf(parentEntry) : null
  const parentProduced = parentFacts !== null && parentFacts.lastUsageAt !== null
    && fromMs !== null && parentFacts.lastUsageAt >= fromMs
  if (sinceSource === 'host' && parentProduced !== true && total.calls === 0) {
    sinceSource = 'none'
    hasWindow = false
    fromMs = null
    children.length = 0
    for (let i = 0; i < reading.length; i += 1) {
      children.push({ id: reading[i].id, cost: 0, tokens: zeroTokens(), calls: 0 })
    }
    total.cost = 0
    total.byCurrency = {}
    total.tokens = zeroTokens()
    total.calls = 0
    total.stats = { ttftMs: 0, ttftSteps: 0, decodeMs: 0, decodeTokens: 0, speedMs: 0, speedTokens: 0 }
  }
  /* 分币种那几笔一起舍入（与 total.cost 同一口径）：客户端据此折算 */
  const costByCurrency = {}
  for (const code of Object.keys(total.byCurrency)) costByCurrency[code] = roundCost(total.byCurrency[code])
  const value = {
    ok: true,
    sessionId,
    /* 窗口起点来自哪里：client（客户端传的）/ host（host 按父会话日志推的）/
       none（都没有，或 host 推出来的起点事后没有任何用量事件 → 本轮不并队友）。
       `sinceSource` 说不出"客户端给的起点被 host 收紧了"，那个事实用 `sinceClamped` 表达
       （只在真收敛时才出现，风格与 truncated 一致）。既有字段形状不变。 */
    sinceSource,
    /* 新增字段（老客户端不看它们，既有字段语义一个字都没动）：
       · `running`：仍有几个后代会话在跑（判据见 runningBreakdownOf：最后一条事件不是
         turn/end、且日志在 10 分钟内写过）；恒等于下面两个数之和；
       · `teamRunning` / `deepRunning`：在跑的直接后代里，团队成员 / 更深一层
         （成员下派的孙会话 + 团队外独立子智能体）各几个 —— 客户端据此给圆环换颜色；
       · `teamContextPercent` / `deepContextPercent`：那一级的上下文占用百分比
         （两层都取最大值，理由见 runningBreakdownOf）；算不出给 null；
       · `turnStartMs`：host 推出来的本轮起点，推不出来（含 sinceSource='none'）是 null。
       五个 running/percent 字段**始终存在**：没有就跑给 0 / null，绝不省略。 */
    running,
    teamRunning: runInfo.teamRunning,
    deepRunning: runInfo.deepRunning,
    teamContextPercent: runInfo.teamContextPercent,
    deepContextPercent: runInfo.deepContextPercent,
    turnStartMs: turnStartFor(sinceSource),
    children,
    /* `costByCurrency` 是这次新增的可选字段：按每个队友模型**自己条目的币种**分桶。
       客户端混币时用它折成底栏显示币种；老客户端不看它，`total.cost` 语义不变。 */
    total: {
      cost: roundCost(total.cost),
      tokens: total.tokens,
      calls: total.calls,
      stats: total.stats,
      costByCurrency: costByCurrency,
    },
  }
  if (truncated === true) value.truncated = true
  /* 只在这条路径上打一行：命中缓存时不说话。队友在干活时它出现的频率就是"重算"的频率，
     排查"总计怎么没变"时看这一行就知道 host 是算了还是直接用缓存给了旧结果。
     只写会话 id 与数字，不碰日志正文。 */
  logHost(ctxRef, 'subagent-usage: 会话 ' + sessionId + ' 的队友 ' + String(children.length)
    + ' 个，重算 ¥' + String(value.total.cost)
    + '（窗口来源 ' + sinceSource + (hasWindow ? ' @' + String(fromMs) : '')
    + (clamped === true ? '，sinceClamped（客户端起点被 host 收紧到父会话日志推的起点）' : '') + '）'
    + (index.duplicates > 0 ? '（同 id 重复文件 ' + String(index.duplicates) + ' 份，已取最新）' : '')
    + (truncated === true ? '（超过上限已截断）' : ''))
  /* delete + set：让这条键变成 Map 里最新的一个（Map 按插入顺序淘汰）。
     键含窗口起点：同一个会话的"整会话"与"本轮"各占一条，互不挤掉。 */
  subagentUsageCache.delete(cacheKey)
  subagentUsageCache.set(cacheKey, { key, value })
  if (subagentUsageCache.size > SUBAGENT_CACHE_MAX) {
    const oldest = subagentUsageCache.keys().next()
    if (oldest.done !== true) subagentUsageCache.delete(oldest.value)
  }
  return withClampFlag(value, clamped)
}

/** `<DSH_HOME>`。 */
function dshHome() {
  return process.env.DSH_HOME !== undefined && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
}

/** 台账文件：与状态栏其它数据同目录（`<DSH_HOME>/dsh-status-bar/`）。 */
function ledgerPath() {
  return join(dshHome(), 'dsh-status-bar', 'usage-ledger.json')
}

/**
 * 台账形状（v4，单一份账）：
 *   days[日期]   **权威日合计**：cost / costByCurrency / input / cacheRead / cacheWrite /
 *                output / calls / peak。日常记账直接累加，老台账的旧值原样保留。
 *   entries[]    轻量明细镜像（t/sid/p/m/k/tok/cur/cost/st，可选 pv/fv/seq/fm）。
 *                只为记录明细与手动重算定位；不参与日合计，滚动时直接删除。
 *   frozenThroughMs 旧账冻结边界：time ≤ 此值的事件早已含在 days 里，日常扫描一律跳过。
 *   priceBookVersion 价目版本；billingFingerprint 计费指纹；formulaVersion 计价公式版本。
 *   unpricedBackfill 'pending' = 一次性回扫历史缺价事件（只补明细，不改金额）。
 *   seen / sessions / files 沿用。
 *
 * **绝不在加载/升级/改价时自动重算历史** —— 只有 POST /api/recompute-history 显式触发。
 */
const LEDGER_VERSION = 4
/* `ledger.files` 上限：会话文件只增不减，必须给扫描标记一个硬上限（见 pruneLedger）。 */
const LEDGER_FILES_MAX = 4000
/* 逐条分录保留一年（days 合计里早已含它们，滚动只删明细，不回改任何日桶）。 */
const ENTRY_KEEP_DAYS = 365
/* 分录硬上限：正常一年远到不了；超了先滚动最老的，避免台账无限膨胀。 */
const ENTRY_MAX = 500000
/* 当前计价公式版本：只用于给新分录打 fv、以及手动纠错后推进版本。 */
const CURRENT_FORMULA_VERSION = (() => {
  const raw = Number(process.env.DSH_STATUS_FORMULA_VERSION)
  return Number.isInteger(raw) && raw >= 1 ? raw : 1
})()

function emptyLedger() {
  return {
    version: LEDGER_VERSION,
    updatedAt: 0,
    frozenThroughMs: 0,
    priceFingerprint: '',
    unpricedBackfill: '',
    priceBookVersion: 0,
    billingFingerprint: '',
    formulaVersion: CURRENT_FORMULA_VERSION,
    entries: [],
    priceSnapshots: {},
    repairAudit: [],
    days: {},
    seen: {},
    sessions: {},
    files: {},
  }
}

function isPlainObject(value) {
  return value !== null && value !== undefined && typeof value === 'object' && Array.isArray(value) !== true
}

/* ------------------------------------------------ 日合计与明细 */

/** 日桶里"费用"那一组字段按需补出来（老台账/新建桶都可能没有）。 */
function ensureCostBucket(day) {
  if (typeof day.cost !== 'number' || Number.isFinite(day.cost) !== true) day.cost = 0
  if (day.costByCurrency === null || day.costByCurrency === undefined
    || typeof day.costByCurrency !== 'object' || Array.isArray(day.costByCurrency)) {
    day.costByCurrency = {}
  }
  /* 老日桶没有分币种：历史金额都是 CNY，先用 cost 对齐，新增的才不会被显示成只有新增那点。 */
  if (Object.keys(day.costByCurrency).length === 0 && day.cost !== 0) day.costByCurrency.CNY = day.cost
  return day
}

/** 把一笔钱按它自己的币种记进日桶：cost（混合数，兼容用）与 costByCurrency（正确的那份）。
 *  currency 显式传入时用它（手动重算/重建按 entry 币种），否则按模型当前价目。 */
function addDayCost(day, model, amount, currency) {
  ensureCostBucket(day)
  day.cost += amount
  const code = typeof currency === 'string' && currency.length > 0 ? currency : tokenCostCurrency(model)
  const book = day.costByCurrency
  const hasOwn = Object.prototype.hasOwnProperty.call(book, code)
  const next = (hasOwn === true ? book[code] : 0) + amount
  if (next === 0) delete book[code]
  else book[code] = next
  /* 记下当天第一次用到的非 CNY 汇率：历史金额不能跟着常量改而整体漂移。
     同一币种当天只读一次汇率文件，不能每条明细都去读盘。 */
  if (code !== 'CNY') {
    if (isPlainObject(day.rateAt) !== true) day.rateAt = {}
    if (Object.prototype.hasOwnProperty.call(day.rateAt, code) !== true) {
      const current = currentExchangeRate()
      if (current !== null) day.rateAt[code] = current
    }
  }
}

/** 取（或创建）一个干净的日桶：七个数字 + peak。坏值一律换成新桶。 */
function ensureDay(ledger, key) {
  const raw = isPlainObject(ledger.days) ? ledger.days[key] : null
  const day = isPlainObject(raw) ? raw : {}
  ensureCostBucket(day)
  for (const field of ['input', 'cacheRead', 'cacheWrite', 'output', 'calls']) {
    if (typeof day[field] !== 'number' || Number.isFinite(day[field]) !== true) day[field] = 0
  }
  if (isPlainObject(day.peak) !== true) day.peak = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  ledger.days[key] = day
  return day
}

/** 一条 entry 的 token 四段（坏值按 0）。 */
function entryTokens(entry) {
  const tok = isPlainObject(entry) ? entry.tok : null
  return {
    input: numOrZero(tok === null ? 0 : tok.i),
    cacheRead: numOrZero(tok === null ? 0 : tok.cr),
    cacheWrite: numOrZero(tok === null ? 0 : tok.cw),
    output: numOrZero(tok === null ? 0 : tok.o),
  }
}

/**
 * 一条 entry 对应日志事件的去重指纹：`sid + t + provider/model + token 四段`。
 * entries 是轻量镜像，不参与日合计；但 seen 丢失/损坏时用它兜住"这笔已记过"，
 * 避免同一批旧明细在日志追加后被重收。同会话同毫秒同 token 的两次真实调用会撞键，
 * 概率极低；命中时只是少记一条，不会把旧账翻倍。
 */
function entryEventStamp(entry) {
  if (isPlainObject(entry) !== true || typeof entry.t !== 'number' || Number.isFinite(entry.t) !== true) return ''
  const tok = entryTokens(entry)
  return [String(entry.sid || ''), String(entry.t), String(entry.p || ''), String(entry.m || ''),
    String(tok.input), String(tok.cacheRead), String(tok.cacheWrite), String(tok.output)].join('\u0000')
}

function usageEventStamp(sessionId, one) {
  return [String(sessionId || ''), String(one.time), String(one.provider || ''), String(one.model || ''),
    String(numOrZero(one.parts.input)), String(numOrZero(one.parts.cacheRead)),
    String(numOrZero(one.parts.cacheWrite)), String(numOrZero(one.parts.output))].join('\u0000')
}

/** 遍历台账里可参与事件去重的分录；筛选规则只在这里维护一份。 */
function forEachEntryEventStamp(ledger, visit) {
  const entries = isPlainObject(ledger) && Array.isArray(ledger.entries) ? ledger.entries : []
  for (const entry of entries) {
    if (isPlainObject(entry) !== true || typeof entry.sid !== 'string' || entry.sid.length === 0) continue
    const stamp = entryEventStamp(entry)
    if (stamp === '') continue
    visit(entry.sid, stamp, entry)
  }
}

/** 按会话汇总 entries 里已记过的事件指纹：sessionId → Map<stamp, 剩余条数>。 */
function buildEntryEventStamps(ledger) {
  const bySession = new Map()
  forEachEntryEventStamp(ledger, (sessionId, stamp) => {
    let counts = bySession.get(sessionId)
    if (counts === undefined) {
      counts = new Map()
      bySession.set(sessionId, counts)
    }
    counts.set(stamp, (counts.get(stamp) || 0) + 1)
  })
  return bySession
}

/** entries 的事件指纹 → 分录列表（重建时按事件取回同一条旧分录的锁定快照）。 */
function buildEntryEventEntryIndex(ledger) {
  const bySession = new Map()
  forEachEntryEventStamp(ledger, (sessionId, stamp, entry) => {
    let map = bySession.get(sessionId)
    if (map === undefined) {
      map = new Map()
      bySession.set(sessionId, map)
    }
    const list = map.get(stamp)
    if (list === undefined) map.set(stamp, [entry])
    else list.push(entry)
  })
  return bySession
}

/** 从旧分录索引里取走一条匹配事件的分录（同 stamp 多条按顺序一一对应）。 */
function takeOldEntryForEvent(index, sessionId, one) {
  const map = index.get(sessionId)
  if (map === undefined) return null
  const list = map.get(usageEventStamp(sessionId, one))
  if (list === undefined || list.length === 0) return null
  return list.shift()
}

/** `YYYY-MM-DD`（本地日期）→ 当天 00:00 的毫秒数。 */
function dayStartMsOfKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key))
  if (match === null) return Date.now()
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3])).getTime()
}

/** `YYYY-MM-DD` 的次日 00:00（本地时区，按日历加一天，跨夏令时不会错）。 */
function nextDayStartMsOfKey(key) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key))
  if (match === null) return Date.now() + 24 * 3600 * 1000
  return new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]) + 1).getTime()
}

/* ------------------------------------------------ 读写与迁移 */

/**
 * 读一个 JSON 对象文件；不存在、读不出或不是合法 JSON 对象时返回 null。
 * 名字**刻意不叫** readLedgerFile：`holidays.json` 也走这里。
 */
function readJsonObjectFile(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : null
  } catch (error) {
    return null
  }
}

/**
 * 老版本台账 → 当前版本。版本号**保持 4**：entries/frozenThroughMs 只是 v4 的可选字段扩展。
 *   · days 原样保留，不建 base、不改任何金额；
 *   · 没有 entries 的老台账补 entries=[]，并用可信的 updatedAt 冻结旧账（不可信则用 now）；
 *   · 旧 day.unpriced* 欠账桶搬成 st='unpriced' 明细（它们本来不含在 cost 里，金额不动）。
 */
function migrateLedger(parsed) {
  const pick = (value) => (value !== null && value !== undefined && typeof value === 'object' ? value : {})
  const ledger = {
    version: LEDGER_VERSION,
    updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
    frozenThroughMs: typeof parsed.frozenThroughMs === 'number' && Number.isFinite(parsed.frozenThroughMs)
      && parsed.frozenThroughMs > 0 ? parsed.frozenThroughMs : 0,
    priceFingerprint: typeof parsed.priceFingerprint === 'string' ? parsed.priceFingerprint : '',
    unpricedBackfill: typeof parsed.unpricedBackfill === 'string' ? parsed.unpricedBackfill : '',
    priceBookVersion: Number.isInteger(parsed.priceBookVersion) ? parsed.priceBookVersion : 0,
    billingFingerprint: typeof parsed.billingFingerprint === 'string' ? parsed.billingFingerprint : '',
    formulaVersion: Number.isInteger(parsed.formulaVersion) ? parsed.formulaVersion : 1,
    entries: Array.isArray(parsed.entries) ? parsed.entries : [],
    priceSnapshots: isPlainObject(parsed.priceSnapshots) ? parsed.priceSnapshots : {},
    repairAudit: Array.isArray(parsed.repairAudit) ? parsed.repairAudit : [],
    days: pick(parsed.days),
    seen: pick(parsed.seen),
    sessions: pick(parsed.sessions),
    files: pick(parsed.files),
  }
  if (typeof parsed.version !== 'number' || parsed.version < LEDGER_VERSION) {
    if (ledger.unpricedBackfill !== 'done') ledger.unpricedBackfill = 'pending'
  }
  const dayKeys = Object.keys(ledger.days)
  const now = Date.now()
  /* 旧账冻结边界：只有"真实毫秒、不晚于现在、且不早于账本里最新一天"的 updatedAt 可信。
     不可信时退回 now：宁可把盘上现有日志都当旧账，也不能让空 seen 的旧台账翻倍。 */
  const latestDayStart = dayKeys.reduce((latest, key) => Math.max(latest, dayStartMsOfKey(key)), 0)
  const trustedUpdatedAt = typeof ledger.updatedAt === 'number' && Number.isFinite(ledger.updatedAt)
    && ledger.updatedAt > 1000000000000 && ledger.updatedAt <= now && latestDayStart <= ledger.updatedAt
    ? ledger.updatedAt
    : 0
  if (ledger.frozenThroughMs <= 0 && dayKeys.length > 0 && ledger.entries.length === 0) {
    ledger.frozenThroughMs = trustedUpdatedAt > 0 ? trustedUpdatedAt : now
  }
  /* 旧欠账桶搬家；已经由 entries 表示过的部分自动扣掉，不会复制成第二条。 */
  if (migrateLegacyUnpriced(ledger) === true) ledger.unpricedBackfill = 'done'
  pruneEntries(ledger)
  return ledger
}

/**
 * 旧欠账桶 → st='unpriced' 明细（token 本来已含在 days 里，这里只搬明细）。
 * 已经由 entries 表示过的部分先扣掉，避免同一批 token 复制成第二条。
 */
function migrateLegacyUnpriced(ledger) {
  let moved = false
  const poolKey = (key, provider, model, tier) => [key, String(provider || ''), String(model || ''), tier].join('\u0000')
  /* 已由 entries 或先前搬过的旧桶表示的 token：同一笔 day.unpriced 与 day.unpricedByProvider
     重复出现时只迁一次，不把同一批 token 记成两份。 */
  const represented = new Map()
  for (const entry of ledger.entries) {
    if (isPlainObject(entry) !== true || entry.st !== 'unpriced') continue
    if (typeof entry.t !== 'number' || Number.isFinite(entry.t) !== true) continue
    const key = poolKey(localDateKey(entry.t), entry.p, entry.m, entry.k === 'peak' ? 'peak' : 'offPeak')
    const tok = entryTokens(entry)
    const pool = represented.get(key) || { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    pool.input += tok.input
    pool.cacheRead += tok.cacheRead
    pool.cacheWrite += tok.cacheWrite
    pool.output += tok.output
    represented.set(key, pool)
  }
  const push = (key, provider, model, tier, tok, feeMultiplier) => {
    const slot = poolKey(key, provider, model, tier)
    const pool = represented.get(slot)
    if (pool !== undefined) {
      tok = {
        input: Math.max(0, tok.input - pool.input),
        cacheRead: Math.max(0, tok.cacheRead - pool.cacheRead),
        cacheWrite: Math.max(0, tok.cacheWrite - pool.cacheWrite),
        output: Math.max(0, tok.output - pool.output),
      }
    }
    if (tok.input + tok.cacheRead + tok.cacheWrite + tok.output <= 0) return false
    const entry = {
      t: dayStartMsOfKey(key),
      sid: 'legacy-unpriced',
      p: typeof provider === 'string' ? provider : '',
      m: typeof model === 'string' && model.length > 0 ? model : '(未知模型)',
      k: tier,
      tok: { i: tok.input, cr: tok.cacheRead, cw: tok.cacheWrite, o: tok.output },
      cur: tokenCostCurrency(model),
      pv: ledger.priceBookVersion,
      fv: CURRENT_FORMULA_VERSION,
      cost: null,
      st: 'unpriced',
    }
    if (typeof feeMultiplier === 'number' && Number.isFinite(feeMultiplier) && feeMultiplier > 0) {
      entry.fm = feeMultiplier
    }
    ledger.entries.push(entry)
    const used = represented.get(slot) || { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    used.input += tok.input
    used.cacheRead += tok.cacheRead
    used.cacheWrite += tok.cacheWrite
    used.output += tok.output
    represented.set(slot, used)
    moved = true
    return true
  }
  for (const key of Object.keys(ledger.days)) {
    const day = ledger.days[key]
    if (isPlainObject(day) !== true) continue
    if (isPlainObject(day.unpriced) === true) {
      for (const model of Object.keys(day.unpriced)) {
        const one = day.unpriced[model]
        if (isPlainObject(one) !== true) continue
        push(key, '', model, 'peak', legacyTierTokens(one.peak), 1)
        push(key, '', model, 'offPeak', legacyTierTokens(one.offPeak), 1)
      }
      delete day.unpriced
    }
    if (Array.isArray(day.unpricedByProvider) === true) {
      for (const debt of day.unpricedByProvider) {
        if (isPlainObject(debt) !== true || typeof debt.model !== 'string') continue
        const fm = typeof debt.feeMultiplier === 'number' && Number.isFinite(debt.feeMultiplier) && debt.feeMultiplier > 0
          ? debt.feeMultiplier : 1
        push(key, debt.provider, debt.model, 'peak', legacyTierTokens(debt.peak), fm)
        push(key, debt.provider, debt.model, 'offPeak', legacyTierTokens(debt.offPeak), fm)
      }
      delete day.unpricedByProvider
    }
  }
  return moved
}

function legacyTierTokens(tier) {
  if (isPlainObject(tier) !== true) return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
  return {
    input: numOrZero(tier.input),
    cacheRead: numOrZero(tier.cacheRead),
    cacheWrite: numOrZero(tier.cacheWrite),
    output: numOrZero(tier.output),
  }
}

/** 读台账时手边没有 ctx，宿主日志函数用不了，就直接写一行 stderr（失败也不影响功能）。 */
function logLedgerNote(message) {
  try {
    if (typeof process !== 'undefined' && process.stderr !== undefined && typeof process.stderr.write === 'function') {
      process.stderr.write('[dsh-desktop-statusbar] ' + message + '\n')
    }
  } catch (error) {
    /* 日志失败不影响记账 */
  }
}

/** 台账顶层结构校验：v1-v4 都有 days；`[]` / `{}` 不是台账，不能拿来覆盖旧账。 */
function isValidLedgerObject(parsed) {
  if (isPlainObject(parsed) !== true) return false
  if (Object.prototype.hasOwnProperty.call(parsed, 'days') !== true) return false
  if (parsed.version !== undefined) {
    if (Number.isInteger(parsed.version) !== true || parsed.version < 1 || parsed.version > LEDGER_VERSION) return false
  }
  return true
}

function isMissingFileError(error) {
  return error !== null && error !== undefined && error.code === 'ENOENT'
}

/**
 * 台账专用读：把"文件不存在"与"读失败/内容不是台账"分开。
 * 只有主备都 ENOENT 才算首次可建；权限/占用/损坏一律上报，绝不写回覆盖。
 * 返回 { state: 'ok'|'missing'|'invalid'|'error'|'unsupported', value?, error? }。
 */
function readLedgerObjectFile(file) {
  let raw
  try {
    raw = readFileSync(file, 'utf8')
  } catch (error) {
    return isMissingFileError(error) === true ? { state: 'missing' } : { state: 'error', error }
  }
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return { state: 'invalid' }
  }
  /* 比本版本新的台账结构未知：当成不可读，绝不回退备份后覆盖掉未来版本的账。 */
  if (isPlainObject(parsed) === true && Number.isInteger(parsed.version) === true
    && parsed.version > LEDGER_VERSION) return { state: 'unsupported' }
  return isValidLedgerObject(parsed) === true ? { state: 'ok', value: parsed } : { state: 'invalid' }
}

/**
 * 读台账。**任何情况下都不清空 days** —— 台账一旦记账就是历史，
 * 改价格、删对话、删工作区都不许把它抹掉。
 */
function readLedger() {
  const primary = readLedgerObjectFile(ledgerPath())
  if (primary.state === 'error' || primary.state === 'unsupported') throw new Error('usage-ledger-read-failed')
  if (primary.state === 'ok') {
    const parsed = primary.value
    const beforeFrozen = typeof parsed.frozenThroughMs === 'number' ? parsed.frozenThroughMs : 0
    const beforeEntries = Array.isArray(parsed.entries) ? parsed.entries.length : -1
    const ledger = migrateLedger(parsed)
    /* 迁移写出的冻结边界 / 旧欠账明细必须落盘，否则每次加载都重算一遍。 */
    if (ledger.frozenThroughMs !== beforeFrozen || ledger.entries.length !== beforeEntries) {
      if (writeLedger(ledger) !== true) throw new Error('usage-ledger-write-failed')
    }
    return ledger
  }
  const backup = readLedgerObjectFile(ledgerPath() + '.bak')
  if (backup.state === 'error' || backup.state === 'unsupported') throw new Error('usage-ledger-backup-read-failed')
  if (backup.state === 'ok') {
    logLedgerNote('usage-ledger: 主文件读不出来，已回退到自动备份')
    const recovered = migrateLedger(backup.value)
    if (writeLedger(recovered) !== true) throw new Error('usage-ledger-write-failed')
    return recovered
  }
  /* 正常双缺失 = 首次运行可以建；只要存在过但读不出/结构坏，就不许用空账覆盖。 */
  if (primary.state === 'missing' && backup.state === 'missing') return emptyLedger()
  throw new Error('usage-ledger-unreadable')
}

/** 台账里是否存过一套无法用内置价代表的自定义价目（用来判断能否安全回退内置价）。 */
function hasUnrecoverableCustomPriceHistory(ledger) {
  const stored = typeof ledger.priceFingerprint === 'string' ? ledger.priceFingerprint : ''
  if (stored.length === 0) return false
  const parsed = parseFingerprint(stored)
  if (parsed === null) return true
  return fingerprintOf(parsed) !== fingerprintOf(builtinPriceBook())
}

/**
 * 启动预扫前恢复上一进程最后提交的价目表；返回 'restored' / 'none' / 'unknown'。
 *
 * `billingFingerprint` 在每次价格提交时随台账落盘，含完整价格数据；`priceFingerprint`
 * 只记"上次记账用的价目表"，改价后会滞后，绝不能拿来当当前价目。若只有它且确实
 * 代表自定义价目，则先挂未定价，等客户端上报后再结算。
 */
function restoreCommittedPriceBook(ledger) {
  if (clientPrices !== null) return 'restored'
  const storedBilling = typeof ledger.billingFingerprint === 'string' ? ledger.billingFingerprint : ''
  /* 3.1.0 的旧 fp4 指纹把 null 空单元格写成 0，0 与 null 不可分：不能拿它恢复价目
     （否则全空条目会被当成明确 0 价永久结算、priceBookVersion 假涨），按不确定处理，
     等客户端上报真实价目后再结算。 */
  if (billingFingerprintPricePart(storedBilling).startsWith(FINGERPRINT_MARK_LEGACY) === true) {
    priceBookUnresolved = true
    return 'unknown'
  }
  const committed = priceBookFromBillingFingerprint(storedBilling)
  if (committed !== null) {
    clientPrices = committed
    priceBookUnresolved = false
    /* 用恢复后的价目重新算一次指纹：和台账里那份完全一致才算内存态（平台倍率 /
       通道倍率快照）也与台账一致；差一段说明快照缺失或过期，按 unknown 等客户端
       上报，不能拿 legacy 1× 口径永久结算。 */
    const restoredFingerprint = billingFingerprint()
    if (restoredFingerprint !== storedBilling) {
      clientPrices = null
      activePriceFingerprint = null
      priceBookUnresolved = true
      return 'unknown'
    }
    activePriceFingerprint = restoredFingerprint
    return 'restored'
  }
  if (hasUnrecoverableCustomPriceHistory(ledger) === true) {
    priceBookUnresolved = true
    return 'unknown'
  }
  return 'none'
}

/**
 * 先写临时文件再改名，避免读到写了一半的 JSON；改名之前把上一份留成 .bak。
 * 台账是会话日志被删之后**唯一**留得住历史的地方，所以这层备份不省。
 */
function writeLedger(ledger) {
  pruneEntries(ledger)
  const target = ledgerPath()
  const temp = target + '.tmp'
  try {
    mkdirSync(join(dshHome(), 'dsh-status-bar'), { recursive: true })
    const existing = readLedgerObjectFile(target)
    /* 现有主账读不出来（占用/权限/坏 JSON）时绝不写：写下去就盖掉了唯一的数据。 */
    if (existing.state === 'error' || existing.state === 'unsupported') {
      const detail = existing.error !== null && existing.error !== undefined && typeof existing.error.message === 'string'
        ? existing.error.message
        : String(existing.error)
      logLedgerNote('usage-ledger: 当前台账不可读，拒绝覆盖（' + target + '）：' + detail)
      return false
    }
    let kept = false
    if (existing.state === 'ok') {
      try {
        copyFileSync(target, target + '.bak')
        kept = true
      } catch (error) {
        /* 复制失败不影响本次落盘 */
      }
    }
    writeFileSync(temp, JSON.stringify(ledger), 'utf8')
    renameSync(temp, target)
    if (kept !== true) {
      try {
        copyFileSync(target, target + '.bak')
      } catch (error) {
        /* 备份失败不影响本次落盘 */
      }
    }
    return true
  } catch (error) {
    const detail = error !== null && error !== undefined && typeof error.message === 'string'
      ? error.message
      : String(error)
    logLedgerNote('usage-ledger: 写盘失败（' + target + '）：' + detail)
    if (ctxRef !== null) logHost(ctxRef, 'usage-ledger: 写盘失败（' + target + '）：' + detail)
    return false
  }
}

/* ------------------------------------------------ 缺价用量（欠账）与补算 */

/** 一档用量按一档单价折成钱（用量或单价缺失按 0 算）。 */
function costOfTokensAtPrices(tok, price) {
  if (isPlainObject(tok) !== true || price === null || price === undefined) return 0
  return (numOrZero(tok.input) * numOrZero(price.input) + numOrZero(tok.cacheRead) * numOrZero(price.cacheRead)
    + numOrZero(tok.cacheWrite) * numOrZero(price.cacheWrite) + numOrZero(tok.output) * numOrZero(price.output)) / 1e6
}

/** 取价格条目里某一档的单价；tiered===false 的两档同价。 */
function priceTierOfEntry(entry, tier) {
  if (entry === null || entry === undefined) return null
  const peakPrice = entry.peak !== null && entry.peak !== undefined ? entry.peak : entry.offPeak
  if (tier === 'peak') return peakPrice === undefined ? null : peakPrice
  if (entry.tiered === false) return peakPrice === undefined ? null : peakPrice
  return entry.offPeak !== null && entry.offPeak !== undefined ? entry.offPeak : entry.peak
}

/**
 * 结算一笔欠账时的实际倍率。分支与 tokenCost 一致：
 * 平台倍率 → Magpie 通道×档位 → 普通 relay（缺倍率继续挂账，只有旧账 fm≠1 才放行）。
 * 返回 null = 仍算不出价，继续留在欠账里。
 */
function settlementMultiplierFor(entry, priceEntry, fallbackMultiplier) {
  const provider = typeof entry.p === 'string' ? entry.p : ''
  const model = typeof entry.m === 'string' ? entry.m : ''
  const fallback = typeof fallbackMultiplier === 'number' && Number.isFinite(fallbackMultiplier) && fallbackMultiplier > 0
    ? fallbackMultiplier : 1
  const affiliation = providerAffiliation(provider, model)
  const magpie = isMagpieMainUsage(provider, model)
  const evidence = entry.ti !== null && entry.ti !== undefined && typeof entry.ti === 'object' ? entry.ti : null
  const tierName = evidence !== null && typeof evidence.tier === 'string' && evidence.tier.length > 0 ? evidence.tier : null
  const tierDescription = evidence !== null && typeof evidence.description === 'string' && evidence.description.length > 0
    ? evidence.description : null
  if (clientPlatformFees !== null) {
    const platformFee = platformFeeMultiplier(provider, model)
    if (platformFee !== null) return platformFee
    if (magpie === true) {
      return magpieChannelMultiplier(provider) * magpieTierMultiplier(provider, model, tierDescription, tierName)
    }
    if (affiliation === 'relay') return fallback !== 1 ? fallback : null
    return fallback
  }
  if (provider === '') return fallback * priceFeeMultiplier(priceEntry)
  if (magpie === true) {
    const fee = relayPriceFee(priceEntry)
    return fallback * (fee === null ? 1 : fee)
  }
  const relayFee = affiliation === 'relay' ? relayPriceFee(priceEntry) : null
  if (affiliation === 'relay' && relayFee === null && fallback === 1) return null
  return fallback * (affiliation === 'relay' && relayFee !== null ? relayFee : 1)
}

/** 结算欠账：所有 st='unpriced' 条目只要当前有可用价就补算成钱（不分新老）；已算对的 st='ok' 一律不动。 */
function settleUnpriced(ledger) {
  let count = 0
  let amount = 0
  const byCurrency = {}
  const entries = Array.isArray(ledger.entries) ? ledger.entries : []
  for (const entry of entries) {
    if (isPlainObject(entry) !== true || entry.st !== 'unpriced') continue
    if (typeof entry.t !== 'number' || Number.isFinite(entry.t) !== true) continue
    const priceEntry = priceEntryFor(entry.m)
    if (priceEntry === null) continue
    const tier = entry.k === 'peak' ? 'peak' : 'offPeak'
    const price = priceTierOfEntry(priceEntry, tier)
    if (price === null || price === undefined) continue
    const multiplier = settlementMultiplierFor(entry, priceEntry, entry.fm)
    if (multiplier === null) continue
    const cost = roundCost(costOfTokensAtPrices(entryTokens(entry), price) * multiplier)
    const key = localDateKey(entry.t)
    const day = ledger.days[key]
    if (isPlainObject(day) !== true) continue
    /* 币种以**最终用来计价的那条价格**为准：欠账创建时还没有价，当时的 entry.cur
       只是占位（旧版还会默认 CNY），不能拿它给后来的 USD 价格记账。 */
    const code = priceEntry.currency === 'USD' ? 'USD' : 'CNY'
    addDayCost(day, entry.m, cost, code)
    entry.cost = cost
    entry.st = 'ok'
    entry.cur = code
    entry.pv = Number.isInteger(ledger.priceBookVersion) ? ledger.priceBookVersion : 0
    entry.ps = ensurePriceSnapshot(ledger, {
      i: numOrZero(price.input), cr: numOrZero(price.cacheRead), cw: numOrZero(price.cacheWrite),
      o: numOrZero(price.output), mult: multiplier, cur: entry.cur,
    })
    delete entry.fm
    count += 1
    amount += cost
    byCurrency[code] = roundCost((byCurrency[code] || 0) + cost)
  }
  return { entries: count, amount: Math.round(amount * 1e6) / 1e6, byCurrency: byCurrency }
}

/** 结算日志的金额文案：按币种分别展示，避免把 USD 金额并进 ¥ 合计。 */
function settledAmountText(settled) {
  const by = settled !== null && settled !== undefined && isPlainObject(settled.byCurrency) === true
    ? settled.byCurrency
    : null
  if (by === null) return '0'
  const codes = Object.keys(by).filter((code) => numOrZero(by[code]) !== 0).sort()
  if (codes.length === 0) return '0'
  return codes.map((code) => (code === 'USD' ? '$' : '¥') + String(by[code])).join(' + ')
}

/**
 * 追加一条 st='unpriced' 明细（模型名只当字符串字段，天然避开 JS 原型属性键问题）。
 * 只给历史回扫/迁移用；它不参与日合计，等补价时由 settleUnpriced 成对调回。
 */
function appendLegacyUnpricedEntry(ledger, entriesByDay, detail) {
  const key = localDateKey(detail.t)
  if (isPlainObject(ledger.days) !== true || isPlainObject(ledger.days[key]) !== true) return false
  const raw = isPlainObject(detail.tok) ? detail.tok : {}
  const entry = {
    t: detail.t,
    sid: typeof detail.sid === 'string' ? detail.sid : '',
    p: typeof detail.p === 'string' ? detail.p : '',
    m: typeof detail.m === 'string' && detail.m.length > 0 ? detail.m : '(未知模型)',
    k: detail.k === 'peak' ? 'peak' : 'offPeak',
    tok: {
      i: numOrZero(raw.i !== undefined ? raw.i : raw.input),
      cr: numOrZero(raw.cr !== undefined ? raw.cr : raw.cacheRead),
      cw: numOrZero(raw.cw !== undefined ? raw.cw : raw.cacheWrite),
      o: numOrZero(raw.o !== undefined ? raw.o : raw.output),
    },
    cur: tokenCostCurrency(detail.m),
    pv: Number.isInteger(ledger.priceBookVersion) ? ledger.priceBookVersion : 0,
    fv: CURRENT_FORMULA_VERSION,
    cost: null,
    st: 'unpriced',
  }
  if (typeof detail.fm === 'number' && Number.isFinite(detail.fm) && detail.fm > 0) entry.fm = detail.fm
  ledger.entries.push(entry)
  if (entriesByDay instanceof Map) {
    const list = entriesByDay.get(key)
    if (list === undefined) entriesByDay.set(key, [entry])
    else list.push(entry)
  }
  return true
}

/**
 * 一次性回扫（升级后只做一次）：老台账没记过"哪些 token 当时没有单价"，只有日志里找得到。
 * 只补 st='unpriced' 明细；历史 token 与 cost 一个都不动。
 */
async function backfillUnpriced(ledger) {
  const parsedBook = parseFingerprint(ledger.priceFingerprint)
  const historyBook = parsedBook !== null ? parsedBook : builtinPriceBook()
  const files = sessionFilesCached()
  const keepFrom = Date.now() - 400 * 24 * 3600 * 1000
  const stamps = buildEntryEventStamps(ledger)
  let scanned = 0
  let failed = 0
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    const mark = ledger.files[file]
    let stat = null
    try {
      stat = statSync(file)
    } catch (error) {
      if (isMissingFileError(error) !== true) failed += 1
      continue
    }
    if (mark === undefined && stat.mtimeMs < keepFrom) continue
    if (mark !== undefined && mark !== null && mark.unpricedAt === LEDGER_VERSION) continue
    let text = null
    try {
      text = zstdText(readFileSync(file))
    } catch (error) {
      if (isMissingFileError(error) !== true) failed += 1
      continue
    }
    /* 读取/解压失败不写 unpricedAt，下一次启动还要再试（8518 的 done 只能在全量成功后落）。 */
    if (text === null) {
      failed += 1
      continue
    }
    scanned += 1
    const sessionId = basename(dirname(file))
    const seen = new Set(Array.isArray(ledger.seen[sessionId]) ? ledger.seen[sessionId] : [])
    let sessionStamps = stamps.get(sessionId)
    if (sessionStamps === undefined) {
      sessionStamps = new Map()
      stamps.set(sessionId, sessionStamps)
    }
    const picked = await pickUsageEventsAsync(text, keepFrom)
    for (const one of picked.values()) {
      if (seen.has(one.seq) !== true) continue
      if (legacyPriceEntryIn(historyBook, one.model) !== null) continue
      const stamp = usageEventStamp(sessionId, one)
      if ((sessionStamps.get(stamp) || 0) > 0) continue
      const tok = {
        input: numOrZero(one.parts.input), cacheRead: numOrZero(one.parts.cacheRead),
        cacheWrite: numOrZero(one.parts.cacheWrite), output: numOrZero(one.parts.output),
      }
      if (tok.input + tok.cacheRead + tok.cacheWrite + tok.output <= 0) continue
      appendLegacyUnpricedEntry(ledger, null, {
        t: one.time,
        sid: sessionId,
        p: one.provider,
        m: one.model,
        k: isPeakTime(one.time) ? 'peak' : 'offPeak',
        tok,
      })
    }
    const next = isPlainObject(mark) ? mark : { mtimeMs: 0, size: 0, fromMs: 0 }
    next.unpricedAt = LEDGER_VERSION
    ledger.files[file] = next
    if (i % 4 === 3) await new Promise((resolve) => setImmediate(resolve))
  }
  return { files: files.length, scanned, failed }
}

/* ------------------------------------------------ 日常记账 */

/**
 * 一个事件按当前价目算出的钱；算不出价返回 null（缺模型价或普通 relay 缺倍率）。
 * 日常记账与手动日志重建共用这一处，避免两套口径。
 */
function eventCostIn(one, book, tierInfo) {
  const priceEntry = book === undefined || book === null ? priceEntryFor(one.model) : priceEntryIn(book, one.model)
  if (priceEntry === null) return null
  const affiliation = providerAffiliation(one.provider, one.model)
  if (affiliation === 'relay' && isMagpieMainUsage(one.provider, one.model) !== true) {
    if (clientPlatformFees !== null) {
      if (platformFeeMultiplier(one.provider, one.model) === null) return null
    } else if (relayPriceFee(priceEntry) === null) return null
  }
  return {
    cost: roundCost(tokenCost(one.model, one.time, one.parts, one.provider, one.feeMultiplier, book, undefined, tierInfo)),
    cur: tokenCostCurrency(one.model, book),
  }
}

/**
 * 日常增量扫描：只把 time>frozenThroughMs 且 seen 里没有的新事件记进台账。
 * 有价 → addDayCost（权威合计）+ push 一条 st='ok' 明细；无价 → 欠账索引 + st='unpriced' 明细。
 * **绝不重建历史**：加载、改价、日常扫描都不碰旧账。
 */
async function collectIntoLedger(ledger, fromMs) {
  const files = sessionFilesCached()
  const entryStamps = buildEntryEventStamps(ledger)
  let scannedFiles = 0
  let skippedFiles = 0
  let added = 0
  for (let i = 0; i < files.length; i += 1) {
    const file = files[i]
    let stat
    try {
      stat = statSync(file)
    } catch (error) {
      continue
    }
    const mark = ledger.files[file]
    /* 跳过条件连"上次扫描用了多早的窗口"一起比：窗口放宽后必须重扫，否则会永久漏数据。 */
    const upToDate = mark !== undefined && mark !== null && mark.mtimeMs === stat.mtimeMs && mark.size === stat.size
      && typeof mark.fromMs === 'number' && mark.fromMs <= fromMs
    const beforeWindow = stat.mtimeMs < fromMs && mark === undefined
    if (upToDate === true || beforeWindow === true) {
      skippedFiles += 1
      continue
    }
    let text = null
    try {
      text = await zstdTextAsync(await fsPromises.readFile(file))
    } catch (error) {
      /* 读取失败不打标：文件没变也要在下一次扫描时重试，否则这段用量永久丢失。 */
      continue
    }
    if (text === null) continue
    /* 连同窗口起点一起记；unpricedAt 是回扫标记，不能丢。 */
    const nextMark = { mtimeMs: stat.mtimeMs, size: stat.size, fromMs }
    if (mark !== undefined && mark !== null && typeof mark.unpricedAt === 'number') nextMark.unpricedAt = mark.unpricedAt
    added += await collectFileIntoLedger(ledger, file, text, fromMs, entryStamps)
    ledger.files[file] = nextMark
    scannedFiles += 1
  }
  return { files: files.length, scannedFiles, skippedFiles, added }
}

/**
 * 把一个文件的用量记进台账。返回新增事件条数。
 * 返回 `{ added, tokensByDay }` 的旧形状已不需要：调用方只关心条数。
 */
async function collectFileIntoLedger(ledger, file, text, fromMs, entryStampsBySession) {
  const sessionId = basename(dirname(file))
  const magpieTier = magpieSessionTierFor(sessionId)
  if (Array.isArray(ledger.entries) !== true) ledger.entries = []
  const picked = await pickUsageEventsAsync(text, fromMs)
  if (picked.size === 0) return 0
  const frozenThroughMs = typeof ledger.frozenThroughMs === 'number' && Number.isFinite(ledger.frozenThroughMs)
    && ledger.frozenThroughMs > 0 ? ledger.frozenThroughMs : 0
  /* entries 反推的事件身份兜底：entries 比 seen 多 = seen 缺 seq（空/部分损坏/手动重建没回写），
     此时 seq 不在 seen 但 entries 已有同一事件就视为已记过，避免旧 entries 被重收翻倍。 */
  const rawSeen = ledger.seen[sessionId]
  const seen = new Set(Array.isArray(rawSeen) ? rawSeen : [])
  let entryStamps = entryStampsBySession instanceof Map ? entryStampsBySession.get(sessionId) : null
  if (entryStamps === undefined || entryStamps === null) {
    entryStamps = new Map()
    if (entryStampsBySession instanceof Map) entryStampsBySession.set(sessionId, entryStamps)
  }
  let entryCount = 0
  for (const left of entryStamps.values()) entryCount += left
  const seenMayBePartial = entryCount > seen.size
  const record = ledger.sessions[sessionId]
  let last = record !== undefined && typeof record.last === 'number' ? record.last : 0
  let added = 0
  for (const one of picked.values()) {
    last = Math.max(last, one.time)
    /* 升级前就存在的事件一律视为已结清：不进 entries，也不依赖 seen 去重。 */
    if (frozenThroughMs > 0 && one.time <= frozenThroughMs) continue
    if (seen.has(one.seq)) continue
    if (seenMayBePartial === true) {
      const stamp = usageEventStamp(sessionId, one)
      const stampLeft = entryStamps.get(stamp) || 0
      if (stampLeft > 0) {
        entryStamps.set(stamp, stampLeft - 1)
        seen.add(one.seq)
        continue
      }
    }
    seen.add(one.seq)
    const key = localDateKey(one.time)
    const day = ensureDay(ledger, key)
    day.input += numOrZero(one.parts.input)
    day.cacheRead += numOrZero(one.parts.cacheRead)
    day.cacheWrite += numOrZero(one.parts.cacheWrite)
    day.output += numOrZero(one.parts.output)
    day.calls += 1
    const peakTime = isPeakTime(one.time)
    if (peakTime === true) {
      day.peak.input = numOrZero(day.peak.input) + numOrZero(one.parts.input)
      day.peak.cacheRead = numOrZero(day.peak.cacheRead) + numOrZero(one.parts.cacheRead)
      day.peak.cacheWrite = numOrZero(day.peak.cacheWrite) + numOrZero(one.parts.cacheWrite)
      day.peak.output = numOrZero(day.peak.output) + numOrZero(one.parts.output)
    }
    const detail = {
      t: one.time,
      sid: sessionId,
      p: typeof one.provider === 'string' ? one.provider : '',
      m: one.model,
      k: peakTime ? 'peak' : 'offPeak',
      tok: {
        i: numOrZero(one.parts.input), cr: numOrZero(one.parts.cacheRead),
        cw: numOrZero(one.parts.cacheWrite), o: numOrZero(one.parts.output),
      },
      cur: tokenCostCurrency(one.model),
      pv: Number.isInteger(ledger.priceBookVersion) ? ledger.priceBookVersion : 0,
      fv: CURRENT_FORMULA_VERSION,
      cost: null,
      st: 'unpriced',
    }
    /* 事件自带的真实档位优先于会话缓存：重启后 / 还没调过 /api/magpie-tier 时，
       日志里的 serviceTier 是唯一能还原 priority 等档位的证据。 */
    const eventTier = one.tierInfo !== null && one.tierInfo !== undefined && typeof one.tierInfo === 'object'
      ? one.tierInfo : magpieTier
    if (eventTier !== null && eventTier !== undefined && typeof eventTier === 'object') {
      const tierName = typeof eventTier.tier === 'string' && eventTier.tier.length > 0 ? eventTier.tier : null
      const tierDescription = typeof eventTier.description === 'string' && eventTier.description.length > 0
        ? eventTier.description : null
      if (tierName !== null || tierDescription !== null) detail.ti = { tier: tierName, description: tierDescription }
    }
    const priced = eventCostIn(one, null, eventTier)
    if (priced !== null) {
      detail.cost = priced.cost
      detail.cur = priced.cur
      detail.st = 'ok'
      const snapshot = pricingSnapshotFor(one.model, one.time, one.provider, one.feeMultiplier, eventTier)
      if (snapshot !== null) detail.ps = ensurePriceSnapshot(ledger, snapshot)
      addDayCost(day, one.model, priced.cost, priced.cur)
    }
    ledger.entries.push(detail)
    added += 1
  }
  ledger.seen[sessionId] = Array.from(seen)
  ledger.sessions[sessionId] = { last }
  return added
}

/**
 * 逐条分录滚动：只保留最近 ENTRY_KEEP_DAYS 天；超过 ENTRY_MAX 条时先滚最老的。
 * **直接删除，不并入任何 base** —— days 合计早已含它们，历史不缩水。
 */
function pruneEntries(ledger) {
  if (Array.isArray(ledger.entries) !== true) {
    ledger.entries = []
    return
  }
  const cutoff = Date.now() - ENTRY_KEEP_DAYS * 24 * 3600 * 1000
  /* 无价欠账是"还没算钱"的债，不按明细年龄滚掉；有价后还要能补。 */
  const keep = ledger.entries.filter((entry) => isPlainObject(entry) !== true
    || typeof entry.t !== 'number' || Number.isFinite(entry.t) !== true
    || entry.st === 'unpriced' || entry.t >= cutoff)
  if (keep.length > ENTRY_MAX) {
    /* 超量时先滚有价明细；无价欠账排在最后，尽量不丢。 */
    keep.sort((a, b) => {
      const au = isPlainObject(a) === true && a.st === 'unpriced' ? 1 : 0
      const bu = isPlainObject(b) === true && b.st === 'unpriced' ? 1 : 0
      if (au !== bu) return au - bu
      return numOrZero(isPlainObject(a) ? a.t : 0) - numOrZero(isPlainObject(b) ? b.t : 0)
    })
    keep.splice(0, keep.length - ENTRY_MAX)
  }
  ledger.entries = keep
  /* 快照只服务还留着的分录；滚掉旧分录后把没人引用的快照一并清掉。 */
  if (isPlainObject(ledger.priceSnapshots) !== true) {
    ledger.priceSnapshots = {}
    return
  }
  const used = new Set()
  for (const entry of keep) {
    if (isPlainObject(entry) === true && typeof entry.ps === 'string') used.add(entry.ps)
  }
  for (const id of Object.keys(ledger.priceSnapshots)) {
    if (used.has(id) !== true) delete ledger.priceSnapshots[id]
  }
}

/* ------------------------------------------------ 手动重算 / 重建 */

/** 把一份计价要素洗成快照（非法数字按 0），非法输入返回 null。 */
function cleanPriceSnapshot(raw) {
  if (isPlainObject(raw) !== true) return null
  const take = (value) => {
    const n = Number(value)
    return Number.isFinite(n) ? n : 0
  }
  return {
    i: take(raw.i), cr: take(raw.cr), cw: take(raw.cw), o: take(raw.o),
    mult: raw.mult === undefined || raw.mult === null ? 1 : take(raw.mult),
    cur: raw.cur === 'USD' ? 'USD' : 'CNY',
  }
}

function samePriceSnapshot(a, b) {
  return a.i === b.i && a.cr === b.cr && a.cw === b.cw && a.o === b.o && a.mult === b.mult && a.cur === b.cur
}

/** 按「单价四段 + 倍率 + 币种」去重存快照，返回 entry.ps 用的 id。 */
function ensurePriceSnapshot(ledger, raw) {
  const snap = cleanPriceSnapshot(raw)
  if (snap === null) return null
  if (isPlainObject(ledger.priceSnapshots) !== true) ledger.priceSnapshots = {}
  const map = ledger.priceSnapshots
  for (const id of Object.keys(map)) {
    const one = cleanPriceSnapshot(map[id])
    if (one !== null && samePriceSnapshot(one, snap)) return id
  }
  let next = 1
  for (const id of Object.keys(map)) {
    const n = Number(id)
    if (Number.isInteger(n) === true && n >= next) next = n + 1
  }
  const id = String(next)
  map[id] = snap
  return id
}

/** 取 entry.ps 指向的快照；坏引用返回 null（宁可跳过，不按错数据算钱）。 */
function priceSnapshotById(ledger, id) {
  if (typeof id !== 'string' || isPlainObject(ledger.priceSnapshots) !== true) return null
  if (Object.prototype.hasOwnProperty.call(ledger.priceSnapshots, id) !== true) return null
  return cleanPriceSnapshot(ledger.priceSnapshots[id])
}

/** 当前计价公式：`tok × 单价 / 1e6 × 倍率`。 */
function costFromSnapshot(tok, snap) {
  if (isPlainObject(tok) !== true || snap === null || snap === undefined) return 0
  return (numOrZero(tok.i) * numOrZero(snap.i) + numOrZero(tok.cr) * numOrZero(snap.cr)
    + numOrZero(tok.cw) * numOrZero(snap.cw) + numOrZero(tok.o) * numOrZero(snap.o)) / 1e6 * numOrZero(snap.mult)
}

/** 某天日桶的七个数字快照（用于比较手动重建前后是否变化）。 */
function dayNumbersOf(day) {
  if (isPlainObject(day) !== true) return { cost: 0, costByCurrency: {}, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
  return {
    cost: roundCost(numOrZero(day.cost)),
    costByCurrency: cleanCurrencyBook(day.costByCurrency),
    input: numOrZero(day.input),
    cacheRead: numOrZero(day.cacheRead),
    cacheWrite: numOrZero(day.cacheWrite),
    output: numOrZero(day.output),
    calls: numOrZero(day.calls),
  }
}

function sameDayNumbers(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function entryListSignature(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => {
    if (isPlainObject(entry) !== true) return ''
    const tok = entryTokens(entry)
    return [entry.t, entry.sid, entry.p, entry.m, entry.k, tok.input, tok.cacheRead, tok.cacheWrite,
      tok.output, entry.cur, entry.pv, entry.fv, entry.cost, entry.st].join('\u0001')
  }).join('\u0002')
}

/**
 * 手动重算的范围（POST /api/recompute-history）：
 *   { pv } / { fv } / { model, from?, to? }，可组合（AND）。日期含首尾。
 */
function recomputeRangeOf(body) {
  if (body === null || body === undefined || typeof body !== 'object' || Array.isArray(body)) return null
  const out = {}
  let any = false
  if (body.pv !== undefined) {
    if (Number.isInteger(body.pv) !== true || body.pv < 0) return null
    out.pv = body.pv
    any = true
  }
  if (body.fv !== undefined) {
    if (Number.isInteger(body.fv) !== true || body.fv < 1) return null
    out.fv = body.fv
    any = true
  }
  if (body.model !== undefined) {
    if (typeof body.model !== 'string' || body.model.length === 0 || body.model.length > 256) return null
    out.model = body.model
    any = true
  }
  const dateKey = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (body.from !== undefined) {
    if (dateKey(body.from) !== true) return null
    out.from = body.from
    any = true
  }
  if (body.to !== undefined) {
    if (dateKey(body.to) !== true) return null
    out.to = body.to
    any = true
  }
  if (any !== true) return null
  /* 只给日期区间没有模型 = 整本历史，太容易误操作；必须带上 model。 */
  if ((out.from !== undefined || out.to !== undefined) && out.model === undefined) return null
  if (out.from !== undefined && out.to !== undefined && out.from > out.to) return null
  return out
}

/**
 * 手动“从日志重建某段”的范围：
 *   { mode:'rebuild-from-logs', from:'YYYY-MM-DD', to:'YYYY-MM-DD' }，含首尾。
 */
function rebuildFromLogsRangeOf(body) {
  if (body === null || body === undefined || typeof body !== 'object' || Array.isArray(body)) return null
  if (body.mode !== 'rebuild-from-logs') return null
  const dateKey = (value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  if (dateKey(body.from) !== true || dateKey(body.to) !== true) return null
  if (body.from > body.to) return null
  return { from: body.from, to: body.to }
}

function recordRepairAudit(ledger, record) {
  if (Array.isArray(ledger.repairAudit) !== true) ledger.repairAudit = []
  ledger.repairAudit.push(record)
  if (ledger.repairAudit.length > 50) ledger.repairAudit.splice(0, ledger.repairAudit.length - 50)
}

/**
 * 手动重算的唯一入口（内部）：只处理 `st === 'ok'` 且命中范围的分录。
 *   · pv 模式：按 settings.book / 当前价目表的新单价 + 原倍率重算；
 *   · fv / model 模式：按 entry.ps 记下的原单价 + 当前公式重算，不碰价目；
 * 所有改动只写 entry.cost / entry.ps / entry.pv / entry.fv，并用 `addDayCost(day, Δ)`
 * 成对调回当天合计。
 */
function recomputeEntriesInLedger(ledger, range, options) {
  const entries = Array.isArray(ledger.entries) ? ledger.entries : []
  const settings = options !== null && typeof options === 'object' ? options : {}
  let matched = 0
  let changed = 0
  let skipped = 0
  const changes = []
  const dayBefore = new Map()
  let totalDelta = 0
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (isPlainObject(entry) !== true || entry.st !== 'ok') continue
    if (range.pv !== undefined && entry.pv !== range.pv) continue
    if (range.fv !== undefined && entryFormulaVersion(entry) !== range.fv) continue
    if (range.model !== undefined && entry.m !== range.model) continue
    if (range.from !== undefined || range.to !== undefined) {
      if (typeof entry.t !== 'number' || Number.isFinite(entry.t) !== true) continue
      const key = localDateKey(entry.t)
      if (range.from !== undefined && key < range.from) continue
      if (range.to !== undefined && key > range.to) continue
    }
    matched += 1
    const day = ledger.days[localDateKey(entry.t)]
    if (isPlainObject(day) !== true) {
      skipped += 1
      continue
    }
    const oldSnap = priceSnapshotById(ledger, entry.ps)
    if (oldSnap === null) {
      skipped += 1
      continue
    }
    let nextSnap = oldSnap
    if (range.pv !== undefined) {
      const book = settings.book !== undefined && settings.book !== null ? settings.book : activePriceBook()
      const tier = priceTierFromBook(book, entry.m, entry.t)
      if (tier === null) {
        skipped += 1
        continue
      }
      nextSnap = cleanPriceSnapshot({ i: tier.i, cr: tier.cr, cw: tier.cw, o: tier.o, mult: oldSnap.mult, cur: tier.cur })
      if (nextSnap === null) {
        skipped += 1
        continue
      }
      if (settings.multiplier !== undefined) {
        if (relayFeeMultiplierValid(settings.multiplier) !== true) {
          skipped += 1
          continue
        }
        nextSnap.mult = settings.multiplier
      }
    }
    const newCost = roundCost(costFromSnapshot(entry.tok, nextSnap))
    const oldCost = roundCost(numOrZero(entry.cost))
    const delta = roundCost(newCost - oldCost)
    const oldCurrency = oldSnap.cur
    const newCurrency = nextSnap.cur
    const nextFv = range.pv !== undefined ? entryFormulaVersion(entry) : CURRENT_FORMULA_VERSION
    const nextPv = range.pv !== undefined
      ? (Number.isInteger(ledger.priceBookVersion) ? ledger.priceBookVersion : 0)
      : entry.pv
    const newPs = ensurePriceSnapshot(ledger, nextSnap)
    const psChanged = entry.ps !== newPs
    const fvChanged = range.pv === undefined && entry.fv !== nextFv
    const pvChanged = range.pv !== undefined && entry.pv !== nextPv
    if (delta === 0 && psChanged !== true && fvChanged !== true && pvChanged !== true) continue
    const key = localDateKey(entry.t)
    if (dayBefore.has(key) !== true) dayBefore.set(key, roundCost(numOrZero(day.cost)))
    entry.cost = newCost
    entry.ps = newPs
    if (range.pv !== undefined) {
      entry.pv = nextPv
      entry.cur = nextSnap.cur
    } else {
      entry.fv = nextFv
    }
    /* 币种变了要先把旧金额从旧桶扣掉，再按新币种记新值，分币种桶才不会混。 */
    if (oldCurrency !== newCurrency) {
      addDayCost(day, entry.m, -oldCost, oldCurrency)
      addDayCost(day, entry.m, newCost, newCurrency)
    } else {
      addDayCost(day, entry.m, delta, newCurrency)
    }
    totalDelta = roundCost(totalDelta + delta)
    changed += 1
    if (changes.length < 200) {
      changes.push({ t: entry.t, sid: entry.sid, m: entry.m, before: oldCost, after: newCost })
    }
  }
  const days = []
  for (const [key, before] of dayBefore) {
    const after = roundCost(numOrZero(ledger.days[key].cost))
    days.push({ date: key, before, after, delta: roundCost(after - before) })
  }
  if (changed > 0) {
    if (range.fv !== undefined || range.pv === undefined) {
      const current = Number.isInteger(ledger.formulaVersion) ? ledger.formulaVersion : 1
      if (current < CURRENT_FORMULA_VERSION) ledger.formulaVersion = CURRENT_FORMULA_VERSION
    }
    recordRepairAudit(ledger, {
      type: range.pv !== undefined ? 'price' : 'formula',
      at: Date.now(),
      range: Object.assign({}, range),
      matched,
      changed,
      skipped,
      delta: totalDelta,
      days,
      entries: changes,
    })
  }
  return { matched, changed, skipped, delta: totalDelta, days }
}

/** 老分录没有 fv 时按 1 算。 */
function entryFormulaVersion(entry) {
  return entry !== null && typeof entry === 'object' && Number.isInteger(entry.fv) ? entry.fv : 1
}

/** 历史重算用的价目表：优先用台账指纹还原的记账当时那份，缺的键再用当前价库补。 */
function auditPriceBook(ledger) {
  const stored = parseFingerprint(ledger.priceFingerprint)
  if (stored === null) return activePriceBook()
  const current = activePriceBook()
  const out = {}
  for (const name of Object.keys(stored)) defineBookEntry(out, name, stored[name])
  for (const name of Object.keys(current)) {
    if (Object.prototype.hasOwnProperty.call(out, name) !== true) defineBookEntry(out, name, current[name])
  }
  return out
}

/** 重建暂存：日期 → { entries, input, cacheRead, cacheWrite, output, calls, peak, flags }。 */
function rebuildDayBucket(store, key) {
  const hit = store.get(key)
  if (hit !== undefined) return hit
  const made = {
    entries: [], input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0,
    peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
    relayFeeMissing: false, missingPriceModel: false, magpieTierMissing: false,
  }
  store.set(key, made)
  return made
}

/** 四段 token 逐段比较：`left` 每一段都不小于 `right`（容差 1e-6）。 */
function tokenTotalsAtLeast(left, right) {
  const near = (a, b) => numOrZero(a) + 1e-6 >= numOrZero(b)
  return near(left.input, right.input) && near(left.cacheRead, right.cacheRead)
    && near(left.cacheWrite, right.cacheWrite) && near(left.output, right.output)
}

/**
 * Magpie 历史重建的一笔计价：优先用同一事件的旧分录锁定快照倍率，
 * 其次用日志事件自带的真实档位；两者都没有时返回 null（调用方整天跳过，
 * 保留原金额，绝不拿当前会话档位或默认 1× 顶替）。
 *
 * 旧分录没有 ps 但有历史 cost 时直接保留该金额：这是“无法确定档位时保留原金额”。
 * 返回 { kind:'ok', cost, cur, snapshot?, snapshotId? } 或 { kind:'unpriced', cur }。
 */
function historicalMagpieCharge(ledger, oldEntry, one, book) {
  if (oldEntry !== null && oldEntry !== undefined) {
    if (oldEntry.st === 'unpriced') {
      return {
        kind: 'unpriced',
        cur: typeof oldEntry.cur === 'string' && oldEntry.cur.length > 0 ? oldEntry.cur : tokenCostCurrency(one.model, book),
      }
    }
    if (oldEntry.st === 'ok' || oldEntry.st === undefined) {
      const rawSnapshot = isPlainObject(ledger.priceSnapshots) === true && typeof oldEntry.ps === 'string'
        ? ledger.priceSnapshots[oldEntry.ps]
        : null
      const snap = priceSnapshotById(ledger, oldEntry.ps)
      /* 必须是**旧分录真正锁定的倍率**，不能拿 cleanPriceSnapshot 的默认 1 当证据。 */
      const snapMult = isPlainObject(rawSnapshot) === true ? Number(rawSnapshot.mult) : NaN
      if (snap !== null && Number.isFinite(snapMult) && snapMult > 0) {
        const price = priceTierFromBook(book, one.model, one.time)
        if (price !== null) {
          const tokenPrice = { input: price.i, cacheRead: price.cr, cacheWrite: price.cw, output: price.o }
          return {
            kind: 'ok',
            cost: roundCost(costOfTokensAtPrices(one.parts, tokenPrice) * snapMult),
            cur: price.cur,
            snapshot: { i: price.i, cr: price.cr, cw: price.cw, o: price.o, mult: snapMult, cur: price.cur },
          }
        }
      }
      if (typeof oldEntry.cost === 'number' && Number.isFinite(oldEntry.cost) === true) {
        return {
          kind: 'ok',
          cost: oldEntry.cost,
          cur: typeof oldEntry.cur === 'string' && oldEntry.cur.length > 0 ? oldEntry.cur : tokenCostCurrency(one.model, book),
          snapshotId: typeof oldEntry.ps === 'string' && oldEntry.ps.length > 0 ? oldEntry.ps : undefined,
        }
      }
    }
  }
  const tierInfo = one.tierInfo !== null && one.tierInfo !== undefined && typeof one.tierInfo === 'object'
    ? one.tierInfo
    : null
  if (tierInfo !== null) {
    const price = priceTierFromBook(book, one.model, one.time)
    if (price === null) return null
    const multiplier = magpieChannelMultiplier(one.provider)
      * magpieTierMultiplier(one.provider, one.model, tierInfo.description, tierInfo.tier)
    const tokenPrice = { input: price.i, cacheRead: price.cr, cacheWrite: price.cw, output: price.o }
    return {
      kind: 'ok',
      cost: roundCost(costOfTokensAtPrices(one.parts, tokenPrice) * multiplier),
      cur: price.cur,
      snapshot: { i: price.i, cr: price.cr, cw: price.cw, o: price.o, mult: multiplier, cur: price.cur },
    }
  }
  return null
}

/**
 * **手动**从会话日志重建一段历史（POST /api/recompute-history 的 mode='rebuild-from-logs'）。
 * 只读 [from, to] 内的事件；日志 token 少于台账已记 token 的天跳过（证据不全，原值冻结）；
 * 缺模型价 / 普通 relay 缺倍率 / Magpie 缺历史档位证据的天跳过；区间外一个字节都不动。
 */
async function rebuildHistoryFromLogs(ledger, from, to, options) {
  const settings = options !== null && typeof options === 'object' ? options : {}
  const fromMs = dayStartMsOfKey(from)
  const toMs = nextDayStartMsOfKey(to)
  const book = settings.book !== undefined && settings.book !== null
    ? settings.book
    : (clientPrices !== null ? activePriceBook() : auditPriceBook(ledger))
  const rebuild = new Map()
  const eventKeys = new Set()
  const oldEntryIndex = buildEntryEventEntryIndex(ledger)
  const files = sessionFilesCached()
  let scannedFiles = 0
  for (const file of files) {
    let text = null
    try {
      text = await zstdTextAsync(await fsPromises.readFile(file))
    } catch (error) {
      continue
    }
    if (text === null) continue
    scannedFiles += 1
    const sessionId = basename(dirname(file))
    try {
      const picked = await pickUsageEventsAsync(text, fromMs)
      for (const one of picked.values()) {
        if (one.time < fromMs || one.time >= toMs) continue
        const identity = sessionId + '\u0000' + String(one.seq)
        if (eventKeys.has(identity) === true) continue
        eventKeys.add(identity)
        const key = localDateKey(one.time)
        const slot = rebuildDayBucket(rebuild, key)
        slot.input += numOrZero(one.parts.input)
        slot.cacheRead += numOrZero(one.parts.cacheRead)
        slot.cacheWrite += numOrZero(one.parts.cacheWrite)
        slot.output += numOrZero(one.parts.output)
        slot.calls += 1
        const peakTime = isPeakTime(one.time)
        if (peakTime === true) {
          slot.peak.input += numOrZero(one.parts.input)
          slot.peak.cacheRead += numOrZero(one.parts.cacheRead)
          slot.peak.cacheWrite += numOrZero(one.parts.cacheWrite)
          slot.peak.output += numOrZero(one.parts.output)
        }
        const detail = {
          t: one.time,
          sid: sessionId,
          p: typeof one.provider === 'string' ? one.provider : '',
          m: one.model,
          k: peakTime ? 'peak' : 'offPeak',
          tok: {
            i: numOrZero(one.parts.input), cr: numOrZero(one.parts.cacheRead),
            cw: numOrZero(one.parts.cacheWrite), o: numOrZero(one.parts.output),
          },
          cur: tokenCostCurrency(one.model, book),
          pv: Number.isInteger(ledger.priceBookVersion) ? ledger.priceBookVersion : 0,
          fv: CURRENT_FORMULA_VERSION,
          cost: null,
          st: 'unpriced',
        }
        /* 只有“新口径 + Magpie + 没有平台倍率”这条分支才会读当前会话档位；
           历史重建绝不能用当前档位，先找同一事件的旧分录快照，再找事件自带档位。 */
        /* 没有 platform-fees 快照的旧安装也要走历史档位/快照路径：此时
           platformFeeMultiplier 自身会返回 null，不能再用 clientPlatformFees !== null 短路。 */
        const magpieTierSensitive = isMagpieMainUsage(one.provider, one.model) === true
          && platformFeeMultiplier(one.provider, one.model) === null
        if (magpieTierSensitive === true) {
          const historical = historicalMagpieCharge(ledger, takeOldEntryForEvent(oldEntryIndex, sessionId, one), one, book)
          if (historical === null) {
            slot.magpieTierMissing = true
          } else if (historical.kind === 'unpriced') {
            detail.cost = null
            detail.st = 'unpriced'
            detail.cur = historical.cur
          } else {
            detail.cost = historical.cost
            detail.cur = historical.cur
            detail.st = 'ok'
            if (historical.snapshot !== undefined) detail.ps = ensurePriceSnapshot(ledger, historical.snapshot)
            else if (historical.snapshotId !== undefined) detail.ps = historical.snapshotId
          }
        } else {
          const priced = eventCostIn(one, book, one.tierInfo === undefined ? null : one.tierInfo)
          if (priced === null) {
            if (priceEntryIn(book, one.model) === null) slot.missingPriceModel = true
            else slot.relayFeeMissing = true
          } else {
            detail.cost = priced.cost
            detail.cur = priced.cur
            detail.st = 'ok'
            const snapshot = pricingSnapshotFor(one.model, one.time, one.provider, one.feeMultiplier, one.tierInfo === undefined ? null : one.tierInfo, book)
            if (snapshot !== null) detail.ps = ensurePriceSnapshot(ledger, snapshot)
          }
        }
        slot.entries.push(detail)
      }
    } catch (error) {
      logLedgerNote('usage-ledger: 手动日志重建跳过单个文件（' + file + '）：'
        + String(error !== null && error !== undefined && typeof error.message === 'string' ? error.message : error))
    }
  }

  const changes = []
  let rebuiltDays = 0
  let skippedDays = 0
  let missingFeeDays = 0
  let missingPriceDays = 0
  let missingTierDays = 0
  const skippedDates = []
  const skipDay = (key, kind) => {
    skippedDays += 1
    if (kind === 'fee') missingFeeDays += 1
    if (kind === 'price') missingPriceDays += 1
    if (kind === 'tier') missingTierDays += 1
    if (skippedDates.length < 8) skippedDates.push(key)
  }
  const oldEntriesByDay = new Map()
  for (const entry of Array.isArray(ledger.entries) ? ledger.entries : []) {
    if (isPlainObject(entry) !== true || typeof entry.t !== 'number' || Number.isFinite(entry.t) !== true) continue
    const key = localDateKey(entry.t)
    const list = oldEntriesByDay.get(key)
    if (list === undefined) oldEntriesByDay.set(key, [entry])
    else list.push(entry)
  }
  const keepFrom = Date.now() - ENTRY_KEEP_DAYS * 24 * 3600 * 1000
  const rebuiltDates = new Set()
  for (const [key, slot] of rebuild.entries()) {
    if (key < from || key > to) continue
    const day = ledger.days[key]
    if (isPlainObject(day) === true) {
      const baseline = {
        input: numOrZero(day.input), cacheRead: numOrZero(day.cacheRead),
        cacheWrite: numOrZero(day.cacheWrite), output: numOrZero(day.output),
      }
      if (tokenTotalsAtLeast(slot, baseline) !== true) {
        skipDay(key, 'tokens')
        continue
      }
    }
    if (slot.relayFeeMissing === true) {
      skipDay(key, 'fee')
      continue
    }
    if (slot.missingPriceModel === true) {
      skipDay(key, 'price')
      continue
    }
    if (slot.magpieTierMissing === true) {
      /* 既没有旧分录快照/历史金额，也没有事件自带档位：保留原金额，绝不猜。 */
      skipDay(key, 'tier')
      continue
    }
    const beforeNumbers = isPlainObject(day) === true ? dayNumbersOf(day) : null
    const beforeEntries = oldEntriesByDay.get(key) || []
    const structureChanged = entryListSignature(beforeEntries) !== entryListSignature(slot.entries)
    /* 重建结果会立刻被滚动删掉的旧日：数字一致就是 no-op，避免第二次重写台账。 */
    const wouldPrune = slot.entries.length > 0 && slot.entries.every((entry) => entry.t < keepFrom)
    if (beforeNumbers !== null) {
      const cost = slot.entries.reduce((sum, entry) => sum + (entry.st === 'ok' ? entry.cost : 0), 0)
      const sample = {
        cost: roundCost(cost),
        costByCurrency: cleanCurrencyBook(slot.entries.reduce((book, entry) => {
          if (entry.st === 'ok') book[entry.cur] = numOrZero(book[entry.cur]) + entry.cost
          return book
        }, {})),
        input: slot.input, cacheRead: slot.cacheRead, cacheWrite: slot.cacheWrite,
        output: slot.output, calls: slot.calls,
      }
      if (sameDayNumbers(beforeNumbers, sample) === true) {
        if (structureChanged !== true || (beforeEntries.length === 0 && wouldPrune === true)) continue
      }
    }
    /* 命中：日桶按同一批明细重算（只改指定天）；旧 entry 在循环后统一过滤一次，
       不能每重建一天就把整张 entries 表扫一遍。 */
    const target = ensureDay(ledger, key)
    target.cost = 0
    target.costByCurrency = {}
    target.input = slot.input
    target.cacheRead = slot.cacheRead
    target.cacheWrite = slot.cacheWrite
    target.output = slot.output
    target.calls = slot.calls
    target.peak = {
      input: slot.peak.input, cacheRead: slot.peak.cacheRead,
      cacheWrite: slot.peak.cacheWrite, output: slot.peak.output,
    }
    for (const entry of slot.entries) {
      if (entry.st === 'ok') addDayCost(target, entry.m, entry.cost, entry.cur)
    }
    rebuiltDates.add(key)
    rebuiltDays += 1
    changes.push({ date: key, before: beforeNumbers, after: dayNumbersOf(target) })
  }
  if (rebuiltDates.size > 0) {
    const kept = []
    for (const entry of Array.isArray(ledger.entries) ? ledger.entries : []) {
      if (isPlainObject(entry) === true && typeof entry.t === 'number' && Number.isFinite(entry.t) === true
        && rebuiltDates.has(localDateKey(entry.t))) continue
      kept.push(entry)
    }
    ledger.entries = kept
    for (const key of rebuiltDates) {
      const slot = rebuild.get(key)
      if (slot === undefined) continue
      for (const entry of slot.entries) ledger.entries.push(entry)
    }
  }
  return {
    mode: 'rebuild-from-logs',
    from,
    to,
    files: files.length,
    scannedFiles,
    rebuiltDays,
    skippedDays,
    missingFeeDays,
    missingPriceDays,
    missingTierDays,
    skippedDates,
    changes,
  }
}

/** 丢掉太久以前的日桶与去重记录。保留期是滚动的「今天往前 400 天」，与统计窗口无关。 */
function pruneLedger(ledger) {
  const keepFrom = localDateKey(Date.now() - 400 * 24 * 3600 * 1000)
  const keepFromMs = Date.now() - 400 * 24 * 3600 * 1000
  for (const key of Object.keys(ledger.days)) {
    if (key < keepFrom) delete ledger.days[key]
  }
  for (const sessionId of Object.keys(ledger.sessions)) {
    const one = ledger.sessions[sessionId]
    if (one === undefined || typeof one.last !== 'number' || localDateKey(one.last) < keepFrom) {
      delete ledger.sessions[sessionId]
      delete ledger.seen[sessionId]
    }
  }
  /* `ledger.files` 是“文件路径 → 扫描标记”：会话文件只增不减，这个对象会随使用无限长大。
     两道清理：① 标记里 mtime 已超出保留期的直接丢；② 总数超过上限时只留最近写过的 N 条。
     上限 4000 远大于本机常见会话文件数（实测 552），正常不会触发。 */
  const marks = Object.keys(ledger.files)
  if (marks.length > 0) {
    const kept = []
    for (const file of marks) {
      const mark = ledger.files[file]
      if (mark === null || mark === undefined || typeof mark !== 'object'
        || (typeof mark.mtimeMs === 'number' && mark.mtimeMs < keepFromMs)) {
        delete ledger.files[file]
        continue
      }
      kept.push([file, mark])
    }
    if (kept.length > LEDGER_FILES_MAX) {
      kept.sort((a, b) => (Number(b[1].mtimeMs) || 0) - (Number(a[1].mtimeMs) || 0))
      for (let i = LEDGER_FILES_MAX; i < kept.length; i += 1) delete ledger.files[kept[i][0]]
    }
  }
}

/** 把一份 `{ CNY: n, USD: n }` 的书洗成干净对象：只留有限正数，其余丢弃。
 *  为什么"正数"：0 / 负数 / NaN 在显示层是要被隐藏的（用户要求"为 0 就不显示 +"），
 *  在数据层就过滤掉可以让客户端少一层判断，也避免把脏值累加进 totals。 */
function cleanCurrencyBook(book) {
  const out = {}
  if (book === null || book === undefined || typeof book !== 'object' || Array.isArray(book)) return out
  for (const code of Object.keys(book)) {
    const value = Number(book[code])
    if (Number.isFinite(value) !== true || value === 0) continue
    out[code] = Math.round(value * 10000) / 10000
  }
  return out
}

/** 把一份币种书累加进另一份（都按 6 位精度避免浮点尾巴）。 */
function addCurrencyBook(target, source) {
  if (source === null || source === undefined || typeof source !== 'object') return target
  for (const code of Object.keys(source)) {
    const value = Number(source[code])
    if (Number.isFinite(value) !== true) continue
    target[code] = (target[code] || 0) + value
  }
  return target
}

/** 把台账日桶里的 costByCurrency 取成干净对象（老台账没有这个字段 ⇒ 空对象）。 */
function dayCurrencyBook(day) {
  if (day === null || day === undefined || typeof day !== 'object') return {}
  return cleanCurrencyBook(day.costByCurrency)
}

/** 把台账里的日桶铺成「近 7 天」固定 7 格（最早一天在最左、今天是最后一格），并算合计；另附当月与全年。 */
function weekUsagePayload(ledger, rangeStart, monthStart, meta) {
  const days = []
  const totals = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, calls: 0, cost: 0, costByCurrency: {} }
  /* 逐日按**日历**推进，不用 rangeStart + i*24h：后者在夏令时切换日会重复/跳天
     （同 monthUsagePayload 的说明）。rangeStart 本身已是本地 00:00。 */
  const startDate = new Date(rangeStart)
  for (let i = 0; i < 7; i += 1) {
    const at = new Date(startDate.getFullYear(), startDate.getMonth(), startDate.getDate() + i).getTime()
    const key = localDateKey(at)
    const raw = ledger.days[key]
    /* 日桶逐个字段兜底：台账被外部改坏（不是对象、或字段缺失/非数字）时，
       直接相加会得到 NaN，整个 totals 都变成 NaN、JSON 里还丢键。
       monthUsagePayload / yearUsagePayload 一直有兜底，只有这里没有。 */
    const bucket = raw !== null && raw !== undefined && typeof raw === 'object'
      ? {
        input: Number(raw.input) || 0,
        cacheRead: Number(raw.cacheRead) || 0,
        cacheWrite: Number(raw.cacheWrite) || 0,
        output: Number(raw.output) || 0,
        calls: Number(raw.calls) || 0,
        cost: Number(raw.cost) || 0,
        peak: raw.peak,
      }
      : { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0, cost: 0, peak: undefined }
    const total = bucket.input + bucket.cacheRead + bucket.cacheWrite + bucket.output
    const cost = typeof bucket.cost === 'number' && Number.isFinite(bucket.cost) ? bucket.cost : 0
    /* 高峰那一份：老台账没有 peak 字段时按 0 处理 */
    const pk = bucket.peak ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
    const peak = {
      input: Number(pk.input) || 0,
      cacheRead: Number(pk.cacheRead) || 0,
      cacheWrite: Number(pk.cacheWrite) || 0,
      output: Number(pk.output) || 0,
    }
    peak.total = peak.input + peak.cacheRead + peak.cacheWrite + peak.output
    /* 分币种：这一天各自花了多少（客户端按它显示 `¥145.66+$7.77`）。
       老台账没有这个字段 ⇒ 空对象，客户端退回"取 cost 走老路径"。 */
    const byCurrency = dayCurrencyBook(raw)
    days.push({
      date: key,
      input: bucket.input,
      cacheRead: bucket.cacheRead,
      cacheWrite: bucket.cacheWrite,
      output: bucket.output,
      total,
      calls: bucket.calls,
      /* 高峰时段那一份（四项 + 合计），客户端把它截出来画在柱子顶部 */
      peak,
      /* 混合币种的旧字段（保留原语义：老客户端只认它），保留 4 位小数 */
      cost: Math.round(cost * 10000) / 10000,
      /* 分币种金额（正确的那份），形如 { CNY: 145.66, USD: 7.77 } */
      costByCurrency: byCurrency,
    })
    totals.input += bucket.input
    totals.cacheRead += bucket.cacheRead
    totals.cacheWrite += bucket.cacheWrite
    totals.output += bucket.output
    totals.calls += bucket.calls
    totals.total += total
    totals.cost += cost
    addCurrencyBook(totals.costByCurrency, byCurrency)
  }
  totals.cost = Math.round(totals.cost * 10000) / 10000
  totals.costByCurrency = cleanCurrencyBook(totals.costByCurrency)
  return Object.assign({
    ok: true,
    at: Date.now(),
    rangeStart,
    days,
    totals,
    month: monthUsagePayload(ledger, monthStart),
    year: yearUsagePayload(ledger, Date.now()),
  }, meta)
}

/**
 * 当月活跃度日历：从「1 号所在那一周的周一」排到「月末所在那一周的周日」。
 * 跨月的头尾几天照样带上（周底条要统计整周，不能只看当月），用 inMonth 标出归属；
 * 「月内最高的一天」（要标紫的那天）只在当月天里评，避免被上月的量抢走。
 */
function monthUsagePayload(ledger, monthStart) {
  /* 一律按本机时区读年月日，与 localDateKey 同口径（别在这里加 8 小时偏移） */
  const first = new Date(monthStart)
  const year = first.getFullYear()
  const month = first.getMonth() + 1
  const daysInMonth = new Date(year, month, 0).getDate()
  const firstWeekday = (first.getDay() + 6) % 7 /* 周一=0 */
  const monthEnd = new Date(year, month - 1, daysInMonth).getTime()
  const lastWeekday = (new Date(year, month - 1, daysInMonth).getDay() + 6) % 7
  const gridDays = daysInMonth + firstWeekday + (6 - lastWeekday)
  /* 网格起点：当月 1 号往前退 firstWeekday 天。
     用**日历逐日构造**而不是 `起点 + i * 24h` —— 后者在有夏令时的时区会错：
     切换日本地时间整体挪 1 小时，+24h 可能落回同一天（出现两格同一天、另一天缺失），
     实测纽约 / 伦敦 / 悉尼 / 圣地亚哥都会中（UTC+8 的机器上永远看不到）。
     逐日构造让每格都稳稳落在本地 00:00。 */
  const gridStartDate = new Date(year, month - 1, 1 - firstWeekday)
  const dayAt = (i) => new Date(
    gridStartDate.getFullYear(),
    gridStartDate.getMonth(),
    gridStartDate.getDate() + i
  ).getTime()
  const days = []
  let max = 0
  let maxDate = null
  for (let i = 0; i < gridDays; i += 1) {
    const at = dayAt(i)
    const key = localDateKey(at)
    const inMonth = at >= monthStart && at <= monthEnd
    const bucket = ledger.days[key]
    /* 日桶被外部改坏（null / 字符串 / 数字 / 数组）时一律当"这一天没有数据"：
       只判 undefined 会让 null 在下面 `bucket.input` 直接抛 TypeError，整个
       /api/daily-usage 退化成 ledger-failed（J-1：周末坏桶只在月/年聚合里被读到）。 */
    const hasBucket = bucket !== null && bucket !== undefined
      && typeof bucket === 'object' && Array.isArray(bucket) !== true
    /* 三段明细一并带上：客户端悬停每天的方块时要显示命中 / 未命中 / 输出 */
    const input = hasBucket ? bucket.input || 0 : 0
    const cacheRead = hasBucket ? bucket.cacheRead || 0 : 0
    const cacheWrite = hasBucket ? bucket.cacheWrite || 0 : 0
    const output = hasBucket ? bucket.output || 0 : 0
    const total = input + cacheRead + cacheWrite + output
    const calls = hasBucket ? bucket.calls || 0 : 0
    const rawCost = hasBucket ? bucket.cost : 0
    const cost = typeof rawCost === 'number' && Number.isFinite(rawCost) ? rawCost : 0
    days.push({
      date: key,
      inMonth,
      total,
      calls,
      cost: Math.round(cost * 10000) / 10000,
      /* 分币种金额（task-52）；老台账没有这个字段 ⇒ 空对象 */
      costByCurrency: dayCurrencyBook(hasBucket ? bucket : null),
      input,
      cacheRead,
      cacheWrite,
      output,
    })
    if (inMonth && total > max) {
      max = total
      maxDate = key
    }
  }
  return { year, month, max, maxDate, days }
}

/**
 * 当年的 12 个月聚合：每月的三段 token、调用次数与花费。
 * 客户端拿它画「活跃总览」标题下面那 12 个方块（配色规则与右侧月历一致）。
 */
function yearUsagePayload(ledger, now) {
  /* 一律按本机时区读年月日，与 localDateKey 同口径 */
  const year = new Date(now).getFullYear()
  const months = []
  let max = 0
  let maxMonth = null
  for (let m = 1; m <= 12; m += 1) {
    const daysInMonth = new Date(year, m, 0).getDate()
    let input = 0
    let cacheRead = 0
    let cacheWrite = 0
    let output = 0
    let calls = 0
    let cost = 0
    /* 本月各币种合计（task-52）：客户端按它显示「¥145.66+$7.77」 */
    const byCurrency = {}
    for (let d = 1; d <= daysInMonth; d += 1) {
      const bucket = ledger.days[localDateKey(new Date(year, m - 1, d).getTime())]
      /* 非对象（null / 字符串 / 数字 / 数组）一律当"这一天没有数据"，与 weekUsagePayload 同口径。 */
      if (bucket === null || bucket === undefined
        || typeof bucket !== 'object' || Array.isArray(bucket) === true) continue
      input += bucket.input || 0
      cacheRead += bucket.cacheRead || 0
      cacheWrite += bucket.cacheWrite || 0
      output += bucket.output || 0
      calls += bucket.calls || 0
      const raw = bucket.cost
      cost += typeof raw === 'number' && Number.isFinite(raw) ? raw : 0
      addCurrencyBook(byCurrency, dayCurrencyBook(bucket))
    }
    const total = input + cacheRead + cacheWrite + output
    months.push({
      month: m,
      total,
      calls,
      cost: Math.round(cost * 10000) / 10000,
      costByCurrency: cleanCurrencyBook(byCurrency),
      input,
      cacheRead,
      cacheWrite,
      output,
    })
    if (total > max) {
      max = total
      maxMonth = m
    }
  }
  return { year, max, maxMonth, months }
}

/**
 * 气泡定位诊断：客户端把「模式 / 基准 / 结果」回传到这里，落到
 * `<DSH_HOME>/dsh-status-bar/tip-diag.log`。用途是在没有控制台的环境下核对气泡为什么越界。
 * 只收几个数字与短字符串，不写任何会话内容；超过 64KB 就重开，避免无限增长。
 */
function appendTipDiag(body) {
  if (body === null || body === undefined || typeof body !== 'object') return
  const num = (value) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null)
  const text = (value) => (typeof value === 'string' ? value.slice(0, 40) : null)
  const line = JSON.stringify({
    at: Date.now(),
    tip: text(body.tip),
    mode: text(body.mode),
    left: num(body.left),
    ring: num(body.ring),
    ringFound: body.ringFound === true,
    anchor: num(body.anchor),
    bar: num(body.bar),
    width: num(body.width),
    viewport: num(body.viewport),
  }) + '\n'
  try {
    const dir = join(dshHome(), 'dsh-status-bar')
    const file = join(dir, 'tip-diag.log')
    let size = 0
    try {
      size = statSync(file).size
    } catch (error) {
      size = 0
    }
    mkdirSync(dir, { recursive: true })
    if (size > 65536) writeFileSync(file, line, 'utf8')
    else appendFileSync(file, line, 'utf8')
  } catch (error) {
    /* 落盘失败不影响功能 */
  }
}

/**
 * 从 pnpm 的原始输出里挑出「有意义的错误行」。
 *
 * 为什么不整段贴：pnpm 的 append-only 输出里绝大多数是进度行（`Progress: resolved 12,
 * reused 0, downloaded 0`）和 `Packages: +3` 这类统计，真正的错误通常只有一两行，
 * 混在一大段里反而看不清。这里只认三类信号：
 *   · pnpm 的错误码：`ERR_PNPM_*` / `ERR_SQLITE_ERROR` / `ERR_INVALID_*`（统一前缀 ERR_）
 *   · Node 的系统错误码：行首或空白后的 `E` + 大写字母组合 + 冒号（ENOSPC / EPERM: …）
 *   · 通用异常：`Error:` / `ELIFECYCLE`（脚本失败）
 *
 * 输不出任何一条时退回「输出的最后一行非空内容」—— 那时至少给出一句人话可读的原文，
 * 比只写「安装失败」强。**这个保底只给 stderr 用**：stdout 里最后一行多半是
 * `Packages: +3` 这类统计，拿它当"错误行"反而误导。
 *
 * @param {string} text stdout 或 stderr
 * @param {number} limit 最多取几条
 * @param {boolean} [allowFallback] 没有匹配行时是否退回最后一行（默认 true）
 * @returns {string[]}
 */
function pickPnpmErrorLines(text, limit, allowFallback) {
  const raw = String(text === null || text === undefined ? '' : text)
  const lines = raw.split(/\r?\n/).map((one) => one.trim()).filter((one) => one.length > 0)
  const hit = lines.filter((one) => /ERR_[A-Z0-9_]+|\bE[A-Z]{2,}\b|Error:|ELIFECYCLE/.test(one))
  const allowLast = allowFallback !== false
  const picked = hit.length > 0 ? hit : (allowLast === true && lines.length > 0 ? [lines[lines.length - 1]] : [])
  /* 去重（stdout 与 stderr 里常出现同一行）+ 截断，最多 limit 条 */
  const seen = new Set()
  const out = []
  for (const line of picked) {
    const clean = line.length > 300 ? line.slice(0, 300) + '…' : line
    if (seen.has(clean) === true) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= limit) break
  }
  return out
}

/**
 * 把宿主自己那次安装失败（self-update.js 的 `result.failureReport`）写成一句可读摘要。
 *
 * 与客户端失败不同，这里的字段**宿主全都知道**（它自己跑的 pnpm），所以能给出
 * 「哪个阶段、退出码多少、pnpm 原话是什么、有没有回滚」这四件对排查最有用的事实。
 * 用户拿着这句话就能直接搜错误码，不用先翻一整屏日志。
 *
 * @param {object} body failureReport
 * @returns {string}
 */
function describeHostInstallFailure(body) {
  const src = body !== null && body !== undefined && typeof body === 'object' ? body : {}
  const repair = src.mode === 'repair'
  const head = repair ? '修复安装阶段失败' : '安装阶段失败'
  const reasons = []
  if (typeof src.exitCode === 'number' && Number.isFinite(src.exitCode)) reasons.push('exit ' + String(src.exitCode))
  else if (src.timedOut === true) reasons.push('超时')
  const reason = typeof src.reason === 'string' && src.reason.length > 0 ? src.reason : null
  if (reason !== null) reasons.push(reason)
  /* pnpm 的真实错误行优先从 stderr 取，再从 stdout 补（有的版本把错误写在 stdout）；
     stdout 不做"取最后一行"的保底 —— 那一行通常是 `Packages: +3` 这种统计。 */
  const errLines = pickPnpmErrorLines(src.stderr, 2, true).concat(pickPnpmErrorLines(src.stdout, 2, false))
  const unique = []
  for (const line of errLines) {
    if (unique.indexOf(line) < 0) unique.push(line)
    if (unique.length >= 3) break
  }
  const where = reasons.length > 0 ? '（' + reasons.join('，') + '）' : ''
  const detail = unique.length > 0 ? '：' + unique.join(' | ') : ''
  const rollback = src.rolledBack === true
    ? '已回滚配置，环境未被改动。'
    : '未能回滚配置，环境可能仍处于中间状态。'
  return head + where + detail + '；' + rollback
}

/**
 * 最近一条更新失败记录（客户端上报或宿主自更新失败），给状态接口读。
 *
 * 为什么要留最近一条而不是只写日志：日志是给开发者 tail 的，用户手上没有；
 * 而 GET /api/self-update 要把「失败之后能做什么」告诉界面时，需要这份结构化数据
 * （尤其是 `stage` 与 `rolledBack`：是宿主装挂了并已回滚，还是浏览器那边请求
 * 没发出去/回包解不开）。只留一条足够 —— 用户关心的是"刚刚这一次为什么失败"。
 */
let lastUpdateFailure = null

/**
 * 更新失败的统一落地点：写一条日志 + 记下最近一条。
 *
 * 两个来源共用它，保证「日志里有什么」与「状态接口里有什么」永远同源：
 *   1. 客户端 POST /api/update-failure（浏览器侧失败：fetch 被拦、回包解不开、HTTP 4xx）；
 *   2. 宿主自己跑 pnpm 失败时内部直接调用（body = self-update.js 的 failureReport）。
 *
 * 为什么宿主那一侧是**直接函数调用**而不是 HTTP 回环到自己：
 *   · 这个路由的全部效果就是「写日志 + 存一条」，纯进程内状态，没有任何需要走网络的理由；
 *   · 回环会多一次 socket 往返，还要依赖 webServer 端口/监听状态，失败时反而会
 *     把一个诊断动作变成新的失败点（还得再兜一层 try）。
 *
 * @param {object} ctx 插件上下文（拿 logger）
 * @param {object|null} body 上报体 / failureReport
 */
function recordUpdateFailure(ctx, body) {
  const src = body !== null && body !== undefined && typeof body === 'object' ? body : {}
  /* 体量上限：stdout/stderr 各 64KB（见 self-update.js 的 OUTPUT_LIMIT），
     这里整体再压一层，避免把一整份输出塞进内存里的"最近一条"。

     **原文也要留**：summary 是提炼过的中文摘要，用户排查时最需要的恰恰是 pnpm 的原话
     （哪一步、哪个包、什么错误码）。以前只留 summary，界面上就只剩「更新失败」四个字。
     尾部优先 —— pnpm 的失败结论总在最后几行。 */
  const tail = (text, limit) => {
    if (typeof text !== 'string' || text.length === 0) return ''
    return text.length <= limit ? text : text.slice(-limit)
  }
  lastUpdateFailure = {
    stage: typeof src.stage === 'string' ? src.stage.slice(0, 60) : 'unknown',
    mode: src.mode === 'repair' ? 'repair' : 'update',
    reason: typeof src.reason === 'string' ? src.reason.slice(0, 120) : null,
    rolledBack: src.rolledBack === true,
    at: Date.now(),
    summary: describeClientUpdateFailure(src),
    /* 界面直接把这两段原样摊在按钮下方（不滚动、不展开），所以这里就是"给人看的那份"。 */
    stdout: tail(src.stdout, UPDATE_FAILURE_OUTPUT_LIMIT),
    stderr: tail(src.stderr, UPDATE_FAILURE_OUTPUT_LIMIT),
    exitCode: typeof src.exitCode === 'number' ? src.exitCode : null,
  }
  logHost(ctx, 'update: 失败 ' + lastUpdateFailure.summary)
}

/** 最近一条更新失败记录里保留的原始输出长度（尾部）。界面那块也是按这个量级展示的。 */
const UPDATE_FAILURE_OUTPUT_LIMIT = 12000

/** 最近一条更新失败记录；没失败过就是 null。 */
function lastUpdateFailureRecord() {
  return lastUpdateFailure
}

/**
 * 日志里打印更新结果时用的紧凑版。
 *
 * 为什么不能直接 `JSON.stringify(value)`：`failureReport.stdout/stderr` 是 pnpm 的
 * 原始输出（各上限 64000 字符），一次失败会把几十 KB 灌进日志，同一次失败的
 * 可读摘要反而被淹掉。日志里只留结论字段，原文只在状态接口/诊断面按需取。
 *
 * @param {object} value selfUpdateOnce 的返回值
 * @returns {object}
 */
function compactUpdateResult(value) {
  const src = value !== null && value !== undefined && typeof value === 'object' ? value : {}
  const out = {
    ok: src.ok === true,
    mode: src.mode === 'repair' ? 'repair' : 'update',
    reason: src.reason === undefined ? null : src.reason,
    from: src.from === undefined ? null : src.from,
    to: src.to === undefined ? null : src.to,
    rolledBack: src.rolledBack === true,
  }
  if (src.failureReport !== undefined && src.failureReport !== null) {
    out.failureReport = '[已记入 update-failure] ' + describeClientUpdateFailure(src.failureReport)
  }
  return out
}

/**
 * 把客户端上报的「更新失败」描述成一条能直接拿去问 AI 的日志文本。
 *
 * 字段都是**客户端自己知道、宿主不知道**的：它在哪个环节失败、目标版本是谁、
 * 浏览器抛了什么异常。刻意不在这里做任何判断或修复 —— 只把事实摊平成一行，
 * 让用户把日志贴给 AI 时信息是完整的（这是用户提「补日志」的原始诉求）。
 *
 * 只取有限长度的字符串，避免恶意/异常的超长 body 把日志撑爆。
 *
 * `stage === 'host-install'` 是另一类：那时 body 就是 self-update.js 产出的
 * `failureReport`（宿主自己跑 pnpm 失败），字段完全不同（exitCode / stdout /
 * stderr / command / rolledBack），要按它自己的口径解读，不能套客户端那套。
 *
 * @param {object|null} body 客户端 POST 上来的 JSON，或宿主内部的 failureReport
 * @returns {string}
 */
function describeClientUpdateFailure(body) {
  const src = body !== null && body !== undefined && typeof body === 'object' ? body : {}
  /* 宿主安装失败优先：它有准确语义（退出码 + pnpm 原话 + 回滚结果），
     比客户端泛泛的「失败」信息量大得多，别再拼一串 target/current 冲淡它。 */
  if (src.stage === 'host-install') return describeHostInstallFailure(src)
  const text = (value, max) => {
    if (value === null || value === undefined) return null
    const raw = typeof value === 'string' ? value : String(value)
    const limit = max === undefined ? 200 : max
    return raw.length > limit ? raw.slice(0, limit) + '…' : raw
  }
  const parts = []
  const reason = text(src.reason, 60)
  parts.push('reason=' + (reason === null ? 'unknown' : reason))
  parts.push('target=' + (text(src.target, 40) ?? 'null'))
  parts.push('current=' + (text(src.current, 40) ?? 'null'))
  /* 时间戳取客户端那一刻：宿主收到的时间可能晚很多（比如用户在断网时才点） */
  parts.push('at=' + (typeof src.at === 'number' && Number.isFinite(src.at) ? new Date(src.at).toISOString() : 'null'))
  const stage = text(src.stage, 60)
  if (stage !== null) parts.push('stage=' + stage)
  /* HTTP 状态码：fetch 对 4xx/5xx 是 resolve 不是 reject，必须单独记 */
  if (typeof src.httpStatus === 'number' && Number.isFinite(src.httpStatus)) parts.push('http=' + String(src.httpStatus))
  const detail = text(src.detail, 300)
  if (detail !== null && detail.length > 0) parts.push('detail=' + detail)
  /* 失败那一次尝试了多久：能区分"秒失败（被拒/被拦）"与"等很久才超时" */
  if (typeof src.elapsedMs === 'number' && Number.isFinite(src.elapsedMs)) parts.push('elapsed=' + String(Math.round(src.elapsedMs)) + 'ms')
  return parts.join(' ')
}

/* 台账只在「有新数据」时才重扫（文件 mtime+size 没变就跳过），因此这层只是省掉重复的 stat。
   不挂定时器：打开活跃总览面板时会带 force=1 现扫一次，数据只在被看的时候才需要最新。 */
const WEEK_USAGE_CACHE_MS = 30000
let weekUsageCache = { at: 0, value: null }
/* 扫描可能被并发触发：复用同一次进行中的扫描。 */
let weekUsageScan = null

/* 台账是"读进来 → 改 → 写回去"。扫描与补算（价格上报）可能同时发生，
   串成一条队列逐个跑，免得两边各读到同一份旧内容、后写的把先写的盖掉。 */
let ledgerQueue = Promise.resolve()

function queueLedgerJob(job) {
  const run = ledgerQueue.then(job, job)
  ledgerQueue = run.then(() => undefined, () => undefined)
  return run
}

async function refreshWeekUsage(force, ctx) {
  const now = Date.now()
  const rangeStart = recentStartMs(now)
  const monthStart = monthStartMs(now)
  const yearStart = yearStartMs(now)
  /* 扫描与保留窗口取「近 7 天起点」「本月 1 号」「当年 1 月 1 日」里最早的那个：
     柱要看近 7 天、活跃度要整月、12 个月统计要整年。
     台账一旦记过就留着（保留期已放宽），所以全量解压只在首次或很久没开时发生。 */
  const windowStart = Math.min(rangeStart, monthStart, yearStart)
  const note = (message) => { if (ctx !== undefined && ctx !== null) logHost(ctx, message) }
  if (force !== true && weekUsageCache.value !== null && now - weekUsageCache.at < WEEK_USAGE_CACHE_MS) {
    return weekUsageCache.value
  }
  if (weekUsageScan === null) {
    const run = queueLedgerJob(async () => {
      const ledger = readLedger()
      /* 启动预热发生在客户端上报价格之前：先恢复上一进程最后提交的价目表，
         否则用户自定义价的欠账会被内置价永久结算掉。 */
      const priceState = restoreCommittedPriceBook(ledger)
      if (priceState === 'unknown') {
        note('usage-ledger: 自定义价目无法恢复，等客户端上报后再结算')
      }
      /* 升级后第一次扫描：回扫一遍日志，把"当时缺价、没算钱"的用量找出来。
         只补欠账清单，历史 token 与 cost 一个都不动。价目未知时先不做回扫，
         否则用内置价判断"当时有没有价"会把已按自定义价记过的用量再记成欠账。 */
      let backfilled = null
      if (priceState !== 'unknown' && ledger.unpricedBackfill === 'pending') {
        backfilled = await backfillUnpriced(ledger)
        /* 只有全部日志都读过才允许落 done；读取失败的文件下轮继续重扫（entries 指纹保证不重复）。 */
        if (backfilled.failed === 0) {
          ledger.unpricedBackfill = 'done'
          note('usage-ledger: 回扫补全缺价明细，处理了 ' + String(backfilled.scanned) + ' 个日志文件')
        } else {
          ledger.unpricedBackfill = 'pending'
          note('usage-ledger: 回扫有 ' + String(backfilled.failed) + ' 个日志读取失败，保留待重试')
        }
      }
      /* 价格补上来了就把欠账结算掉（只碰欠账，不重算已经算好的费用） */
      const settled = priceState === 'unknown'
        ? { entries: 0, amount: 0, byCurrency: {} }
        : settleUnpriced(ledger)
      if (settled.entries > 0) {
        note('usage-ledger: 结算欠账 ' + String(settled.entries) + ' 项，补记 ' + settledAmountText(settled))
      }
      /* 没有客户端价目表时，指纹记内置表（历史行为）。但旧台账还揣着上次记账用的
         完整价目表：这时若改写成内置表，历史模型价格就丢了（手动重建/回扫要用）。
         先冻结旧指纹，等客户端价格上来再更新。 */
      const preserveStoredFingerprint = clientPrices === null
        && typeof ledger.priceFingerprint === 'string' && ledger.priceFingerprint.length > 0
      if (preserveStoredFingerprint !== true) ledger.priceFingerprint = priceFingerprint()
      const stats = await collectIntoLedger(ledger, windowStart)
      pruneLedger(ledger)
      if (stats.added > 0 || stats.scannedFiles > 0 || ledger.updatedAt === 0
        || settled.entries > 0 || backfilled !== null) {
        ledger.updatedAt = Date.now()
        if (writeLedger(ledger) !== true) throw new Error('usage-ledger-write-failed')
      }
      return { ledger, stats }
    })
    weekUsageScan = run
    const clear = () => { if (weekUsageScan === run) weekUsageScan = null }
    void run.then(clear, clear)
  }
  const result = await weekUsageScan
  const value = weekUsagePayload(result.ledger, rangeStart, monthStart, {
    files: result.stats.files,
    scannedFiles: result.stats.scannedFiles,
    skippedFiles: result.stats.skippedFiles,
    added: result.stats.added,
    zstd: typeof zlib.zstdDecompressSync === 'function',
  })
  weekUsageCache = { at: Date.now(), value }
  return value
}

/* ------------------------------------------------------------ 节假日抓取 */

const GOV_SEARCH_URL = 'https://sousuo.www.gov.cn/search-gov/data'
const GOV_TITLE_PREFIX = '国务院办公厅关于'
const HOLIDAY_FETCH_TIMEOUT_MS = 15000
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'

/**
 * 抓「国务院办公厅关于<year>年部分节假日安排的通知」并解析出放假日。
 * 两步：先走政府网政策文件库的搜索接口拿通知页 URL，再取正文解析（解析在 lib/holiday.js）。
 * 未发布、HTTP 失败、解析为空都返回 { ok: false, reason }，交给客户端提示后重试。
 */
async function fetchHolidayDays(year) {
  const title = GOV_TITLE_PREFIX + String(year) + '年部分节假日安排的通知'
  const search = new URL(GOV_SEARCH_URL)
  search.searchParams.set('t', 'zhengcelibrary_gw')
  search.searchParams.set('q', title)
  search.searchParams.set('searchfield', 'title')
  search.searchParams.set('p', '1')
  search.searchParams.set('n', '5')
  search.searchParams.set('sort', 'score')
  search.searchParams.set('sortType', '1')
  const headers = { 'user-agent': BROWSER_UA }
  /* 每次请求各自设超时：AbortSignal 不能复用 */
  const timeout = () => AbortSignal.timeout(HOLIDAY_FETCH_TIMEOUT_MS)

  const found = await fetch(search.toString(), { headers, signal: timeout() })
  if (found.ok !== true) return { ok: false, reason: 'search-http-' + String(found.status) }
  const payload = await found.json()
  const list = payload !== null && payload !== undefined && payload.searchVO !== null && payload.searchVO !== undefined
    && Array.isArray(payload.searchVO.listVO)
    ? payload.searchVO.listVO
    : []
  /* 搜索是按相关度排的，标题里必须正好有这一年的年份，否则宁可当没搜到。
     标题可能带 <em> 高亮标签，比较前先剥掉。 */
  const wanted = String(year) + '年部分节假日安排'
  const plainTitle = (item) => String(item.title).replace(/<[^>]+>/g, '')
  const hit = list.filter((item) => item !== null && typeof item === 'object'
    && typeof item.title === 'string' && plainTitle(item).indexOf(wanted) !== -1
    && typeof item.url === 'string')[0]
  if (hit === undefined) return { ok: false, reason: 'not-found' }

  const page = await fetch(hit.url, { headers, signal: timeout() })
  if (page.ok !== true) return { ok: false, reason: 'page-http-' + String(page.status) }
  const days = parseHolidayNotice(holidayHtmlToText(await page.text()), year)
  if (days.length === 0) return { ok: false, reason: 'parse-empty' }
  return { ok: true, year, days, title: plainTitle(hit), source: hit.url }
}

/* --------------------------------------------------------------- 版本自检 */

/** registry 的最新版条目地址：只读它的 version 字段，不下载包、不写任何文件。 */
const REGISTRY_LATEST_URL = 'https://registry.npmjs.org/dsh-desktop-statusbar/latest'
const VERSION_CHECK_TIMEOUT_MS = 15000

/* 启动自检一次的结果。查不到（离线、被墙、包没发过）时 latest 为 null，界面什么都不显示。 */
let latestVersion = { checkedAt: 0, latest: null, error: null }
let versionCheck = null

async function checkLatestVersion() {
  try {
    const response = await fetch(REGISTRY_LATEST_URL, {
      headers: { 'user-agent': BROWSER_UA },
      signal: AbortSignal.timeout(VERSION_CHECK_TIMEOUT_MS),
    })
    if (response.ok !== true) {
      return { checkedAt: Date.now(), latest: null, error: 'http-' + String(response.status) }
    }
    const payload = await response.json()
    const latest = payload !== null && typeof payload === 'object' && typeof payload.version === 'string'
      ? payload.version
      : null
    return { checkedAt: Date.now(), latest, error: latest === null ? 'no-version' : null }
  } catch (error) {
    return { checkedAt: Date.now(), latest: null, error: 'fetch-failed' }
  }
}

/* ------------------------------------------------------------------ apply */

/**
 * 注册一个 session projection，并把注册结果（Promise<ProjectionHandle>）等到真正 ready，
 * 卸载时调用 handle.dispose()。
 *
 * 为什么必须这样做：`sessionProjections.register` 是**异步**的，返回的是 awaitable handle；
 * 旧写法 `() => register(...)` 把 Promise 当成了清理函数 —— 注册失败无人知道，
 * 卸载时也不会 dispose，投影单元会一直留在注册表里（重复加载插件就重复计数）。
 */
function registerProjection(ctx, definition, label) {
  ctx.effect(() => {
    let disposed = false
    let handle = null
    const release = () => {
      disposed = true
      if (handle !== null && handle !== undefined && typeof handle.dispose === 'function') {
        try { void Promise.resolve(handle.dispose()).catch(() => undefined) } catch (error) { /* 卸载失败不阻断 */ }
      }
    }
    const ready = ctx.sessionProjections.register(definition)
    if (ready !== null && ready !== undefined && typeof ready.then === 'function') {
      /* 注册是异步的（可能做校验/恢复），失败要留日志，不能让投影静默缺席。 */
      ready.then((value) => {
        handle = value
        if (disposed === true) release()
      }, (error) => {
        logHost(ctxRef, 'session projection 注册失败（' + label + '）：' + probeDetail(error))
      })
      /* effect 的清理函数保持**同步**：这样无论宿主怎么处理 Promise，卸载时都会走到 dispose。 */
      return release
    }
    /* 兼容旧宿主返回的 callable runtime value（已废弃，但老版本仍可能给） */
    return typeof ready === 'function' ? ready : undefined
  }, label)
}

export function apply(ctx) {
  ctxRef = ctx
  registerProjection(ctx, sessionModelProjection, 'dsh-desktop-statusbar: sessionModel projection')
  registerProjection(ctx, sessionCapacityProjection, 'dsh-desktop-statusbar: sessionCapacity projection')
  registerProjection(ctx, sessionProgressProjection, 'dsh-desktop-statusbar: sessionProgress projection')
  registerProjection(ctx, sessionUsageProjection, 'dsh-desktop-statusbar: sessionUsage projection')
  registerProjection(ctx, sessionTimeRangeProjection, 'dsh-desktop-statusbar: sessionTimeRange projection')
  registerProjection(ctx, sessionTimingProjection, 'dsh-desktop-statusbar: sessionTiming projection')

  /* 会话日志一旦被删就没了，台账是唯一留得住的地方：启动时先并一次作为预热，
     之后只在用户打开活跃总览面板时（带 force=1）现扫。 */
  ctx.effect(() => {
    void refreshWeekUsage(false, ctx).catch(() => {})
  }, 'dsh-desktop-statusbar: usage ledger')

  /* 启动自检一次：只问 registry 最新版号是多少（不下载包）。结果给 /api/version 用，
     决定导航项后面那颗「发现新版本」胶囊显不显示。查不到就安静地什么都不显示。 */
  ctx.effect(() => {
    versionCheck = checkLatestVersion().then((result) => {
      latestVersion = result
      logHost(ctxRef, result.latest === null
        ? 'version: 自检没拿到结果（' + String(result.error) + '）'
        : 'version: registry 最新版 ' + String(result.latest))
      return result
    })
  }, 'dsh-desktop-statusbar: version self-check')

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: '/dsh-desktop-statusbar/api',
    /* 整体兜底：handler 里任何一处抛错（如 ctx.get('credentials') 在 try 之外被
       queryBalance 调到、读盘/解压意外抛出）原本会让这个 Promise reject ——
       webServer 不替我们收尾，于是既不写响应也不关连接，客户端 fetch **永久 pending**
       （底栏余额永远停在「查询中」）。这里统一写 500 并结束响应；已经写过响应头
       （headersSent）时不再二次写，只结束连接，避免 ERR_HTTP_HEADERS_SENT。 */
    handler: async (req, res) => {
      try {
        await handleApi(req, res, ctx)
      } catch (error) {
        logHost(ctx, 'api: 未捕获异常 ' + probeDetail(error))
        try {
          if (res.headersSent === true) res.end()
          else sendJson(res, 500, { ok: false, reason: 'internal-error' })
        } catch (nested) {
          /* 连接已经断了，没什么可做的 */
        }
      }
    },
  }), 'dsh-desktop-statusbar: balance api')
}

async function updateRelayConfig(ctx, body) {
  const invalid = { status: 400, body: { ok: false, reason: 'bad-relay-config' } }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return invalid
  const current = readRelayConfig()
  if (current === null) throw new Error('relay-config-unavailable')
  if (body.remove !== undefined && body.remove !== true && body.remove !== false) return invalid
  const channelKey = body.channelKey
  if (!relayChannelKeyValid(channelKey)) return invalid
  const magpie = relayIsMagpie(channelKey)
  const existing = current.channels.find((channel) => magpie
    ? relayIsMagpie(channel.channelKey)
    : channel.channelKey === channelKey) || null

  if (body.remove === true) {
    if (Object.keys(body).some((key) => key !== 'remove' && key !== 'channelKey')) return invalid
    const channels = magpie
      ? current.channels.filter((channel) => !relayIsMagpie(channel.channelKey))
      : current.channels.filter((channel) => channel.channelKey !== channelKey)
    /* 先构造响应视图：凭据服务异常时在改动任何状态前失败。 */
    const view = await relayConfigView(ctx, channels, { includeSecrets: false })
    if (magpie !== true) {
      const service = relayCredentials(ctx)
      if (service === null) throw new Error('credential-unavailable')
      const ref = relaySecretRef(channelKey)
      /* 先写配置、再删凭据：写盘失败时旧档案与 key 都还在；unset 失败则回滚旧档案，
         保证失败路径不会只删掉其中一份。 */
      writeRelayConfig({ version: RELAY_CONFIG_VERSION, channels })
      try {
        await service.unset(ref)
      } catch (error) {
        try { writeRelayConfig(current) } catch (nested) { /* preserve the original failure */ }
        throw error
      }
      relayDiscoveryFailures.delete(channelKey)
    } else {
      writeRelayConfig({ version: RELAY_CONFIG_VERSION, channels })
    }
    return { status: 200, body: view }
  }

  const allowed = magpie
    ? new Set(['channelKey', 'feeMultiplier', 'remove'])
    : new Set([
      'channelKey', 'endpoint', 'tokenHeader', 'userIdHeader', 'tokenPrefix',
      'balancePath', 'currency', 'feeMultiplier', 'balanceDivisor', 'balanceKind', 'token', 'userId', 'headers', 'remove',
    ])
  if (Object.keys(body).some((key) => !allowed.has(key))) return invalid

  if (magpie) {
    const feeMultiplier = body.feeMultiplier === undefined
      ? (existing === null ? 1 : existing.feeMultiplier)
      : body.feeMultiplier
    if (!relayFeeMultiplierValid(feeMultiplier)) return invalid
    const channels = current.channels.filter((channel) => !relayIsMagpie(channel.channelKey))
    channels.push({ channelKey, feeMultiplier })
    const next = { version: RELAY_CONFIG_VERSION, channels }
    writeRelayConfig(next)
    return { status: 200, body: await relayConfigView(ctx, channels, { includeSecrets: false }) }
  }

  /* 新建（含删除后同名重建）不得继承任何“上一份”凭据：credentials.resolve 可能回退到
     env/.env 的 ambient 值，沿用会把别人的令牌写进新平台。仅已有平台才继承其已存 envelope。 */
  const previousSecrets = existing === null
    ? { token: '', userId: '', headers: {} }
    : await resolveRelaySecrets(ctx, channelKey)
  if (previousSecrets === null) throw new Error('credential-unavailable')
  let token = previousSecrets.token
  if (body.token !== undefined) {
    if (body.token === null || body.token === '') token = ''
    else if (typeof body.token !== 'string' || body.token.length > 8192 || /[\r\n\0]/.test(body.token)) return invalid
    else token = body.token
  }
  let userId = previousSecrets.userId
  if (body.userId !== undefined) {
    if (body.userId === null || body.userId === '') userId = ''
    else if (typeof body.userId !== 'string' || body.userId.length > 256 || /[\r\n\0]/.test(body.userId)) return invalid
    else userId = body.userId
  }
  let headers = previousSecrets.headers
  if (body.headers !== undefined) {
    headers = sanitizeRelayHeaders(body.headers)
    if (headers === null) return invalid
  }
  /* 地址为空就保持空：平台可能晚点再自动探测余额端点（见 queryBalance），
     绝不能因为地址没填就把已填的 token / userId / 其它字段清掉。 */
  const effectiveBody = body.endpoint === undefined
    ? Object.assign({}, body, { endpoint: existing === null ? '' : existing.endpoint })
    : body
  const settings = relaySettings(effectiveBody, existing, Object.keys(headers))
  if (settings === null) return invalid
  const channels = current.channels.slice()
  const index = channels.findIndex((channel) => channel.channelKey === channelKey)
  if (index === -1) channels.push(settings)
  else channels[index] = settings
  const next = { version: RELAY_CONFIG_VERSION, channels }
  writeRelayConfig(next)
  try {
    await storeRelaySecrets(ctx, channelKey, { token, userId, headers })
    relayDiscoveryFailures.delete(channelKey)
  } catch (error) {
    try { writeRelayConfig(current) } catch (nested) { /* preserve the original failure */ }
    throw error
  }
  return { status: 200, body: await relayConfigView(ctx, channels, { includeSecrets: false }) }
}

async function handleApi(req, res, ctx) {
  /* 带跨站 Origin 的写请求一律拒绝：浏览器里任意网页都能对本机发简单请求，
     必须在**改任何状态之前**挡住（判定见 isCrossSiteWrite 的说明）。 */
  if (isCrossSiteWrite(req, ctx) === true) {
    logHost(ctx, 'api: 拒绝跨站写请求 origin=' + String(req.headers.origin))
    sendJson(res, 403, { ok: false, reason: 'cross-origin' })
    return
  }
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/dsh-desktop-statusbar/api/relay-balance-config') {
    if (req.method === 'GET') {
      /* 这个 GET 回明文 token/userId：必须先校验来源是本机页面，再读配置。 */
      if (isLocalSourceRequest(req, ctx) !== true) {
        logHost(ctx, 'api: 拒绝非本机来源读取 relay-balance-config')
        sendJson(res, 403, { ok: false, reason: 'forbidden-host' })
        return
      }
      try {
        const view = await queueRelayConfigWrite(async () => {
          const config = readRelayConfig()
          if (config === null) throw new Error('relay-config-unavailable')
          return relayConfigView(ctx, config.channels)
        })
        sendJson(res, 200, view)
      } catch (error) {
        sendJson(res, 500, { ok: false, reason: 'relay-config-failed' })
      }
      return
    }
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed' })
      return
    }
    /* 保存同样会把 token/userId 写入凭据并回显脱敏视图：必须与 GET 共用本机来源校验。
       没有 Origin 的 CLI 调用只要 TCP 对端与 Host 都是本机，仍放行。 */
    if (isLocalSourceRequest(req, ctx) !== true) {
      logHost(ctx, 'api: 拒绝非本机来源写入 relay-balance-config')
      sendJson(res, 403, { ok: false, reason: 'forbidden-host' })
      return
    }
    try {
      const body = await readJsonBody(req)
      if (body === null) {
        sendJson(res, 400, { ok: false, reason: 'bad-relay-config' })
        return
      }
      const result = await queueRelayConfigWrite(() => updateRelayConfig(ctx, body))
      sendJson(res, result.status, result.body)
    } catch (error) {
      sendJson(res, 500, { ok: false, reason: 'relay-config-failed' })
    }
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/recompute-history') {
    /* 手动纠错入口：只有收到这个 POST 才重算/重建历史，加载/升级/改价一律不自动重算。
       两种模式（可选 {prices} 修正后的价目表）：
         · 默认 {pv} / {fv} / {model, from?, to?}：按当前价目重算**已有 entries** 的 cost，
           Δ 成对补回当天合计；
         · {mode:'rebuild-from-logs', from, to}：读该区间的会话日志，重建区间内各天的
           日合计 + entries，区间外一律不动。
       {multiplier} 只在确认倍率也填错时随 pv 重算使用。 */
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed' })
      return
    }
    const body = await readJsonBody(req)
    /* body 可选 {prices}：手动重建/重算时用户修正后的价目表；两条模式都共用。 */
    let book
    if (body !== null && body !== undefined && body.prices !== undefined) {
      book = sanitizePriceBook(body.prices)
      if (book === null) {
        sendJson(res, 400, { ok: false, reason: 'bad-prices' })
        return
      }
    }
    /* 模式二：从会话日志手动重建指定日期区间（只有显式调用才执行）。 */
    if (body !== null && body !== undefined && body.mode === 'rebuild-from-logs') {
      const rebuildRange = rebuildFromLogsRangeOf(body)
      if (rebuildRange === null) {
        sendJson(res, 400, { ok: false, reason: 'bad-range' })
        return
      }
      try {
        const result = await queueLedgerJob(async () => {
          const ledger = readLedger()
          const out = await rebuildHistoryFromLogs(ledger, rebuildRange.from, rebuildRange.to, { book })
          if (out.rebuiltDays > 0) {
            ledger.updatedAt = Date.now()
            /* 写盘失败（如 ENOSPC）不能对外报成功，也不许把内存结果当已发布。 */
            if (writeLedger(ledger) !== true) throw new Error('usage-ledger-write-failed')
            weekUsageCache = { at: 0, value: null }
            weekUsageScan = null
          }
          return out
        })
        sendJson(res, 200, Object.assign({ ok: true }, result))
      } catch (error) {
        logHost(ctx, 'usage-ledger: 手动日志重建失败 ' + probeDetail(error))
        sendJson(res, 500, { ok: false, reason: 'rebuild-failed' })
      }
      return
    }
    const range = recomputeRangeOf(body)
    if (range === null) {
      sendJson(res, 400, { ok: false, reason: 'bad-range' })
      return
    }
    let multiplier
    if (body.multiplier !== undefined) {
      if (relayFeeMultiplierValid(body.multiplier) !== true) {
        sendJson(res, 400, { ok: false, reason: 'bad-multiplier' })
        return
      }
      multiplier = body.multiplier
    }
    try {
      const result = await queueLedgerJob(async () => {
        const ledger = readLedger()
        const out = recomputeEntriesInLedger(ledger, range, { book: book, multiplier: multiplier })
        if (out.changed > 0) {
          ledger.updatedAt = Date.now()
          if (writeLedger(ledger) !== true) throw new Error('usage-ledger-write-failed')
          /* 面板数字要重新取 */
          weekUsageCache = { at: 0, value: null }
          weekUsageScan = null
        }
        return out
      })
      sendJson(res, 200, Object.assign({ ok: true }, result))
    } catch (error) {
      logHost(ctx, 'usage-ledger: 手动重算失败 ' + probeDetail(error))
      sendJson(res, 500, { ok: false, reason: 'recompute-failed' })
    }
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/prices') {
    /* POST = 客户端把它的价格库（localStorage 那份，用户可增删改）报上来。
       活跃总览的 cost 由 host 记账时算出，必须用同一份价格，否则用户在设置页
       加/改的单价只对底栏生效、活跃总览恒为旧值（实测 2026-10-07）。 */
    if (req.method === 'POST') {
      const body = await readJsonBody(req)
      const book = body === null ? null : sanitizePriceBook(body.models)
      if (book === null) {
        sendJson(res, 400, { ok: false, reason: 'bad-models' })
        return
      }
      /* 判断"价格是否变了"用的快照在队列里取（见下）：并排上报不会双双报"已变更" */
      /* **在队列里换价格库**：换库必须与"读台账→结算→写盘"是同一段原子操作，
         否则在途扫描会一半用旧价、一半用新价，同一天的数字混两套价（实测缺陷）。 */
      let settled = { entries: 0, amount: 0 }
      let settledByCurrency = {}
      let changed = false
      let swapped
      try {
        swapped = await queueLedgerJob(async () => {
          const ledger = readLedger()
          /* 重启后 activePriceFingerprint 是空的：先读台账里持久化的上一次计费指纹。
             `priceBookVersion` 只有“价目/倍率真的变化”才 +1 —— 同价目每进程首次上报
             不能再因为内存态为空而误涨（实测 8→9）。 */
          const storedFingerprint = typeof ledger.billingFingerprint === 'string' ? ledger.billingFingerprint : ''
          const before = activePriceFingerprint !== null
            ? activePriceFingerprint
            : (storedFingerprint.length > 0 ? storedFingerprint : billingFingerprintFrom(ledger.priceFingerprint))
          const previousPrices = clientPrices
          const previousPlatformFees = clientPlatformFees
          const previousFingerprint = activePriceFingerprint
          const previousUnresolved = priceBookUnresolved
          let feesSnapshotTouched = false
          try {
            clientPrices = book
            priceBookUnresolved = false
            /* 客户端脱敏平台倍率快照：只存内存，绝不落 token/userId/endpoint。收到即切新口径。
               只有请求里带 platformFees 键才更新（旧客户端不带 → 保持 null，走兼容旧路径）。 */
            if (body !== null && body.platformFees !== undefined) {
              const sanitizedFees = sanitizePlatformFees(body.platformFees)
              clientPlatformFees = sanitizedFees === null ? {} : sanitizedFees
              /* 落盘：下次启动后用户手动 rebuild-from-logs 也能拿到同一份平台倍率快照。 */
              writePlatformFeesSnapshot(clientPlatformFees)
              feesSnapshotTouched = true
            }
            const nowFingerprint = billingFingerprint()
            activePriceFingerprint = nowFingerprint
            /* 上一次启动因价目无法恢复而挂起时，客户端这次上报即使指纹与旧
               priceFingerprint 相同，也必须走一次结算并把 billingFingerprint 落盘；
               但价格本身没有变化，不能平白涨 priceBookVersion。 */
            const recovered = previousUnresolved === true
            /* 未恢复状态下的首报只是补上客户端真相（可能只是 fp4→fp5 的格式迁移），
               不算一次“价目真的变了”，不能涨 priceBookVersion。 */
            const priceChanged = recovered !== true && before !== nowFingerprint
            /* 价格变了只做一件事：把"当时没有单价、还没算钱"的欠账按新价结算掉。
               已经算好的费用一律不动，台账也不重建 —— 所以会话日志被删也不影响已有数字。 */
            if (priceChanged !== true && recovered !== true) {
              /* 首次收到同一份价目时把持久指纹补上，下一次重启才能继续认出“同价”。 */
              if (storedFingerprint !== nowFingerprint) {
                ledger.billingFingerprint = nowFingerprint
                ledger.updatedAt = Date.now()
                if (writeLedger(ledger) !== true) throw new Error('usage-ledger-write-failed')
              }
              return { changed: false, settled: { entries: 0, amount: 0 }, settledByCurrency: {} }
            }
            /* 价目/倍率真的变了才 +1：后续 entry 用它标记"这笔按第几版价目算的"。
               旧台账没有这个字段（默认 0）→ 第一次变更从 1 开始。 */
            if (priceChanged === true) {
              ledger.priceBookVersion = (Number.isInteger(ledger.priceBookVersion) ? ledger.priceBookVersion : 0) + 1
            }
            ledger.billingFingerprint = nowFingerprint
            const done = settleUnpriced(ledger)
            /* 价目版本变了必须落盘；不再额外读一遍整本账（那是多余 I/O）。
               **绝不改写 priceFingerprint** —— 那个字段记的是"上次记账用的那份价目表"，
               是回扫判断"当时有没有价"的唯一依据；价格上报抢先改写它，历史缺价明细就永远补不出来。 */
            ledger.updatedAt = Date.now()
            if (writeLedger(ledger) !== true) throw new Error('usage-ledger-write-failed')
            return {
              changed: priceChanged === true || done.entries > 0,
              settled: { entries: done.entries, amount: done.amount },
              settledByCurrency: done.byCurrency,
            }
          } catch (error) {
            /* 写盘失败：内存里的价目/指纹必须回滚，否则下一次同价重报会被判成"没变"，
               永远没有机会把新价目落盘。 */
            clientPrices = previousPrices
            clientPlatformFees = previousPlatformFees
            activePriceFingerprint = previousFingerprint
            priceBookUnresolved = previousUnresolved
            if (feesSnapshotTouched === true) restorePlatformFeesSnapshot(previousPlatformFees)
            throw error
          }
        })
      } catch (error) {
        logHost(ctx, 'prices: 价格库落盘失败 ' + probeDetail(error))
        sendJson(res, 500, { ok: false, reason: 'ledger-write-failed' })
        return
      }
      changed = swapped.changed
      settled = swapped.settled
      settledByCurrency = swapped.settledByCurrency === undefined ? {} : swapped.settledByCurrency
      if (changed) {
        /* 面板的数字要重新取一次（payload 缓存在上面） */
        weekUsageCache = { at: 0, value: null }
        weekUsageScan = null
      }
      logHost(ctx, 'prices: 收到客户端价格库 ' + String(Object.keys(book).length) + ' 条'
        + (changed
          ? '（已变更，结算欠账 ' + String(settled.entries) + ' 项 ' + settledAmountText({ byCurrency: settledByCurrency }) + '）'
          : '（与当前一致）'))
      sendJson(res, 200, { ok: true, changed: changed, count: Object.keys(book).length, settled: settled })
      return
    }
    /* GET = 官方参考价（价格库为空时客户端拿它自愈），与用户价格库无关 */
    sendJson(res, 200, {
      models: {
        'deepseek-flash': TOKEN_PRICES.peak['deepseek-flash'] === undefined ? null : {
          peak: TOKEN_PRICES.peak['deepseek-flash'],
          offPeak: TOKEN_PRICES.offPeak['deepseek-flash'],
        },
        'deepseek-v4-pro': {
          peak: TOKEN_PRICES.peak['deepseek-v4-pro'],
          offPeak: TOKEN_PRICES.offPeak['deepseek-v4-pro'],
        },
      },
      note: 'CNY per 1M tokens, 高峰=北京时间周一至周五 9-12、14-18（法定节假日与周末全天按空闲价）',
    })
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/holidays') {
    const raw = url.searchParams.get('year')
    const year = raw === null ? NaN : Number(raw)
    if (Number.isInteger(year) !== true || year < 2020 || year > 2100) {
      sendJson(res, 400, { ok: false, reason: 'bad-year' })
      return
    }
    try {
      const result = await fetchHolidayDays(year)
      if (result.ok === true) {
        /* 落盘：host 自己也要用这份假期表判峰谷，否则 2027 年起底栏与活跃总览口径不一致 */
        const merged = saveHolidayDays(result.days)
        logHost(ctxRef, 'holidays: ' + String(year) + ' 年 ' + String(result.days.length)
          + ' 天（累计 ' + String(merged.length) + ' 天，已落盘）')
      }
      sendJson(res, 200, result)
    } catch (error) {
      const detail = error !== null && error !== undefined && typeof error.message === 'string' ? error.message : 'fetch-failed'
      logHost(ctxRef, 'holidays: 抓取失败 ' + detail)
      sendJson(res, 200, { ok: false, reason: 'fetch-failed' })
    }
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/magpie-tier') {
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed' })
      return
    }
    const session = url.searchParams.get('session') || ''
    if (session.length === 0 || session.length > 200) {
      sendJson(res, 400, { ok: false, reason: 'session-required' })
      return
    }
    try {
      const route = await fetchMagpieJson('/v1/magpie/route?session=' + encodeURIComponent(session), MAGPIE_FETCH_TIMEOUT_MS)
      const tierInfo = magpieTierFromRoute(route)
      /* 这是客户端正在看的「当前档位」：Host 同步记住，台账记账时按会话取同一个倍率。 */
      noteMagpieSessionTier(session, tierInfo.tier, tierInfo.description)
      sendJson(res, 200, { ok: true, tier: tierInfo.tier, description: tierInfo.description })
    } catch (error) {
      sendJson(res, 200, { ok: false, reason: magpieErrorText(error) })
    }
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/version') {
    /* 启动自检可能还没回来：等这一次在途的查询，别让客户端误判成「没有新版」 */
    if (latestVersion.checkedAt === 0 && versionCheck !== null) {
      try {
        latestVersion = await versionCheck
      } catch (error) {
        /* 保持 latest 为 null，下面按「查不到」处理 */
      }
    }
    const raw = url.searchParams.get('current')
    const current = raw === null ? '' : raw.trim()
    sendJson(res, 200, {
      ok: latestVersion.latest !== null,
      current,
      latest: latestVersion.latest,
      /* 只有确实拿到版本号、且它比本地这个新，才算「有更新」 */
      hasUpdate: latestVersion.latest !== null && current.length > 0
        && compareVersions(latestVersion.latest, current) > 0,
      checkedAt: latestVersion.checkedAt,
      error: latestVersion.error,
      /* 最近一次失败的原文一并带回去：界面要把它摊在更新按钮下方。
         走这个接口而不是单独加一个路由 —— 客户端每次刷新本来就会问它一次，
         多一个字段比多一次请求划算，也不会出现「自检回来了、报错还没回来」的半态。 */
      lastFailure: lastUpdateFailureRecord(),
    })
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/self-update') {
    /* 一键更新：由本插件自己完成，不依赖「插件管理器」这个别的插件，也不走
       pnpm 的 24 小时发布年龄策略（做法见 self-update.js 顶部说明）。
       GET = 问当前状态（界面挂在更新中途刷新时能接上）；POST = 发起一次更新。
       `?mode=repair` = 修复安装：不装新版本，只让 pnpm 按现有清单把 node_modules
       对齐（升级失败后 package.json / 锁文件 / 实物互相矛盾的场景）。 */
    const mode = url.searchParams.get('mode') === 'repair' ? 'repair' : 'update'
    if (req.method !== 'POST') {
      const last = lastUpdateResult()
      const failure = lastUpdateFailureRecord()
      sendJson(res, 200, {
        ok: true,
        busy: isUpdating(),
        last: last === null ? null : {
          ok: last.ok === true,
          mode: last.mode === 'repair' ? 'repair' : 'update',
          reason: last.reason === undefined ? null : last.reason,
          from: last.from === undefined ? null : last.from,
          to: last.to === undefined ? null : last.to,
          /* 找不到 pnpm 时把「试过哪些路径」一并交给界面：排查这类问题时最费时间的就是
             手工逐条 Test-Path，这里直接摊开。其它失败原因下是空数组。 */
          tried: Array.isArray(last.tried) === true ? last.tried : [],
        },
        /* 最近一次失败的**可读摘要**（宿主装挂了会带 pnpm 的错误行；客户端失败则带
           它自己报上来的 stage/detail）。界面不强制用它，排查时它是最短的一条线索。 */
        lastFailure: failure,
      })
      return
    }
    const body = await readJsonBody(req)
    /* repair 模式不需要目标版本：它装的是"现有清单里写的那些"，所以整段版本校验跳过。 */
    let target = ''
    if (mode !== 'repair') {
      const raw = body === null || typeof body.version !== 'string' ? '' : body.version.trim()
      /* 目标版本必须是明确的三段式版本号：不接受 latest/tag/范围，避免装到别的东西。
         空则不传 —— host 会自己问 registry 的最新版。 */
      if (raw.length > 0 && /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(raw) !== true) {
        sendJson(res, 400, { ok: false, reason: 'bad-version' })
        return
      }
      if (isUpdating() === true) {
        sendJson(res, 409, { ok: false, reason: 'busy' })
        return
      }
      target = raw
      if (target.length === 0) {
        /* 客户端没带版本就自己查一次最新的 */
        const checked = await checkLatestVersion()
        latestVersion = checked
        if (checked.latest === null) {
          sendJson(res, 200, { ok: false, reason: checked.error === null ? 'no-version' : checked.error })
          return
        }
        target = checked.latest
      }
    } else if (isUpdating() === true) {
      sendJson(res, 409, { ok: false, reason: 'busy' })
      return
    }
    const selfDir = resolveSelfDir()
    logHost(ctxRef, mode === 'repair'
      ? 'update: 收到修复安装请求（mode=repair，当前目录 ' + selfDir + '）'
      : 'update: 收到更新请求 → ' + target + '（当前目录 ' + selfDir + '）')
    const value = await selfUpdateOnce({
      selfDir,
      version: target,
      mode,
      logger: (message) => logHost(ctxRef, message),
    })
    logHost(ctxRef, 'update: 结果 ' + JSON.stringify(compactUpdateResult(value)))
    /* M2 的收尾：失败时把结构化 failureReport 落到同一个诊断面（/api/update-failure）。
       这里**不走 HTTP 自己请求自己** —— 那要多一次回环、还可能被跨站防护/端口变化挡掉，
       而且它要做的两件事（写日志 + 记最近一条失败）本来就是本进程内的纯函数调用。
       下面 recordUpdateFailure 与 update-failure 路由共用同一个落地点。 */
    if (value.ok !== true && value.failureReport !== undefined && value.failureReport !== null) {
      recordUpdateFailure(ctx, value.failureReport)
    }
    sendJson(res, 200, value)
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/active-model') {
    if (req.method === 'POST') {
      const body = await readJsonBody(req)
      const model = body !== null && typeof body.model === 'string' ? body.model.trim() : ''
      if (model.length === 0) {
        sendJson(res, 400, { ok: false, reason: 'model-required' })
        return
      }
      activeModel = {
        provider: typeof body.provider === 'string' && body.provider.length > 0 ? body.provider : null,
        model: model,
        at: Date.now(),
      }
      sendJson(res, 200, { ok: true })
      return
    }
    sendJson(res, 200, {
      ok: true,
      provider: activeModel.provider,
      model: activeModel.model,
      at: activeModel.at,
    })
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/subagent-usage') {
    /* 底栏「总计」和「本轮」的队友部分：子智能体是独立会话，它的用量只能这样按 parentSession
       找回来。`since` 是可选的窗口起点（毫秒）：客户端拿"本轮起点"传进来，「本轮」就只算
       本轮里队友花了多少；不传就是整会话（「总计」用）。
       参数不对（客户端拿不到会话 id / 传了别的东西）给 400；会话没有队友、或队友日志
       全都解不出来时给零值而不是 404 —— 客户端按"加上 0"处理，界面不该因此报错。 */
    const raw = url.searchParams.get('sessionId')
    const sessionId = raw === null ? '' : raw.trim()
    if (sessionId.length === 0 || sessionId.length > 200) {
      sendJson(res, 400, { ok: false, reason: 'bad-session' })
      return
    }
    /* 非法/缺失的 since 一律当"没传"：空串、非有限数、负数、以及**未来时刻**。
       本轮起点必然在过去，未来时刻只可能是客户端传了坏值；真按它过滤会把队友的
       数字静默清零（少算钱），所以宁可忽略。留 5 分钟余量容忍时钟抖动。
       "当没传"的新语义（task-18 起）：由 host 读父会话日志代推起点；连父会话都没有
       就本轮为空（`sinceSource='none'`），**不**退回整会话 —— 要整会话就显式传 `since=0`。 */
    const rawSince = url.searchParams.get('since')
    const sinceText = rawSince === null ? '' : rawSince.trim()
    const parsedSince = sinceText.length === 0 ? NaN : Number(sinceText)
    const usableSince = Number.isFinite(parsedSince) === true && parsedSince >= 0
      && parsedSince <= Date.now() + 5 * 60 * 1000
     /* 这个接口会排队（collectSubagentUsage 内部走 queueLedgerJob）——
        别按「只读、不排队」去理解它的时序。此处原先的注释与实现矛盾，已改正。 */
    let value
    try {
      value = await collectSubagentUsage(sessionId, usableSince === true ? parsedSince : undefined)
    } catch (error) {
      logHost(ctx, 'subagent-usage: 汇总失败 ' + probeDetail(error))
      value = { ok: false, reason: 'scan-failed' }
    }
    sendJson(res, 200, value)
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/daily-usage') {
    let value
    try {
      value = await refreshWeekUsage(url.searchParams.get('force') === '1', ctx)
    } catch (error) {
      logHost(ctx, 'usage: 台账刷新失败 ' + probeDetail(error))
      value = { ok: false, reason: 'ledger-failed' }
    }
    sendJson(res, 200, value)
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/tip-diag') {
    if (req.method === 'POST') appendTipDiag(await readJsonBody(req))
    sendJson(res, 200, { ok: true })
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/update-failure') {
    /* 更新失败的上报口（诊断面）。为什么需要它：宿主自己跑 pnpm 的那次失败已经由
       `update: 结果 {...}` 记了，但**客户端自己**的失败（fetch 被代理拦、响应解不出来、
       网络断）发生在浏览器里，宿主完全不知道 —— 用户点完只看到「更新失败」，
       日志里查不到任何痕迹，想用 AI 排查也无从下手。
       这里把它补成一条**结构化记录**：既有给人看的中文摘要，也留一份最近记录
       给 GET /api/self-update 用（见 recordUpdateFailure）。
       不做状态变更、不重试安装，所以是纯诊断面。
       **宿主自己的 failureReport 不走这里**（同一个函数由 self-update 那条路由
       直接调用）：回环 HTTP 只是把进程内调用包装成一次多余的 socket 往返。 */
    if (req.method === 'POST') {
      const body = await readJsonBody(req)
      recordUpdateFailure(ctx, body)
    }
    sendJson(res, 200, { ok: true })
    return
  }
  if (url.pathname === '/dsh-desktop-statusbar/api/balance-provider-setup') {
    /* 只读接口：只接受 GET。其它方法返回 405，且不返回任何配置内容
       （即便将来有人误加写逻辑，也不让 POST/PUT 拿到 providers 结构）。 */
    if (req.method !== 'GET') {
      sendJson(res, 405, { ok: false, reason: 'method-not-allowed' })
      return
    }
    /* 只读：告诉前端 xAI / 阿里云余额各需要哪些环境变量、是否已配齐。
       只回变量名与布尔值，**绝不回变量值**（secret 一旦进响应就会进前端/日志）。 */
    const providers = {}
    for (const id of Object.keys(BALANCE_PROVIDER_ENV)) {
      const required = BALANCE_PROVIDER_ENV[id]
      providers[id] = {
        required: required.slice(),
        configured: required.every((name) => typeof process.env[name] === 'string' && process.env[name].trim().length > 0),
      }
    }
    sendJson(res, 200, { ok: true, providers })
    return
  }
  if (url.pathname !== '/dsh-desktop-statusbar/api/balance') {
    sendJson(res, 404, { ok: false, reason: 'not-found' })
    return
  }
  const force = url.searchParams.get('force') === '1'
  /* 每日汇率：搭在余额查询这条已有的 60 秒轮询上，**不新增定时器**。
     判据是「缓存为空 / 缓存早于今天 9:00」—— 9:00 之前一次都不拉，9:00 之后第一拍拉一次，
     当天再也不会重复。失败完全静默：汇率是显示用的辅助数据，拉不到就用上次那份。 */
  if (shouldRefresh(readCachedRate(), Date.now()) === true) {
    fetchAndCacheRate({ logger: (message) => logHost(ctx, message) })
      .catch(() => { /* 静默：汇率拉不到不影响余额 */ })
  }
  const value = await queryBalance(ctx, force, url.searchParams.get('provider'), url.searchParams.get('model'),
    url.searchParams.get('relay'), url.searchParams.get('session'))
  /* 把当前汇率一并交给客户端：余额是「当下的钱」，它要用**当前**汇率折算，
     而汇率由 host 统一维护（每天 9:00 拉一次），客户端不必自己发请求。 */
  sendJson(res, 200, Object.assign({}, value, { probe: accountProbeNote, exchangeRate: currentExchangeRate() }))
}
