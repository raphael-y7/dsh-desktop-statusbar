/**
 * 让 pnpm 放行「刚发布、还没到发布年龄门槛」的新版本。
 *
 * 背景：pnpm 11 自带一条供应链策略 `minimumReleaseAge`（默认 1440 分钟 = 24 小时）：
 * 发布时间不满 24 小时的版本会被跳过或直接拒绝。这是 pnpm 自己写死的默认值，
 * DSH 没有设置它，profile 里也不会出现这个键。
 *
 * 三种表现（已在 pnpm 11.7.0 上实测）：
 *   - 按包名装 `pkg` / `pkg@latest`：**静默装成旧的成熟版**，退出码 0，什么都不提示。
 *   - 精确版本 `pkg@2.2.0`：报 `ERR_PNPM_NO_MATURE_MATCHING_VERSION`，什么都没装。
 *   - 精确版本 + 该版本出现在 `minimumReleaseAgeExclude` 里：**正常装上**。
 *
 * 所以绕过方式就是在安装前把这个精确版本写进 profile 的 `minimumReleaseAgeExclude`。
 * 这是 pnpm 自己支持的豁免机制（pnpm 在没有显式设置该键时也是靠自动往这里追加来放行），
 * 不是绕过校验的后门：写入的是「包名@精确版本」，只对一个版本生效。
 *
 * 两个必须处理的坑：
 *   1. pnpm 对同一个包名**只认第一条** `minimumReleaseAgeExclude` 规则，后面的会被忽略
 *      （dshmarket 记录的 #732）。所以同一个名字的多条规则必须合并成一条，
 *      否则我们追加的那条会因为是第二条而失效。
 *   2. 这条规则要写在 profile 的 `pnpm-workspace.yaml` 里；文件不存在时，
 *      安装走 pnpm 自己的自动豁免，也不会失败，所以这里按「尽力而为」处理。
 *
 * @module dsh-desktop-statusbar/release-age
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { compareVersions } from './version.js'

/** 本插件的包名。 */
export const SELF_NAME = 'dsh-desktop-statusbar'

/** 允许写入的版本号形态：正式版或带预发布后缀。 */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/

/**
 * 从一个 `包名@版本` 选择器里拆出包名。
 * 作用域包（`@scope/name@1.0.0`）前面还有一个 `@`，所以从下标 1 开始找。
 * @param {string} selector
 * @returns {string}
 */
export function nameOfSelector(selector) {
  const text = String(selector).trim()
  const at = text.indexOf('@', 1)
  return at === -1 ? text : text.slice(0, at)
}

/**
 * 从一个选择器里拆出版本部分（可能形如 `1.0.0 || 2.0.0`）。
 * @param {string} selector
 * @returns {string}
 */
export function versionOfSelector(selector) {
  const text = String(selector).trim()
  const at = text.indexOf('@', 1)
  return at === -1 ? '' : text.slice(at + 1).trim()
}

/**
 * 解析 `minimumReleaseAgeExclude` 块里的每一行。
 *
 * 返回项保留原始行文本，便于把「不需要动的行」原样写回去 —— 用户写的注释、
 * 引号写法、缩进都不该被我们顺手改掉。
 *
 * @param {string} block 块的正文（不含 `minimumReleaseAgeExclude:` 那一行）
 * @returns {Array<{kind: 'entry', line: string, selector: string}|{kind: 'comment', line: string}|{kind: 'other', line: string}>}
 */
export function parseExcludeBlock(block) {
  const items = []
  for (const raw of String(block).split(/\r?\n/)) {
    const line = raw.replace(/\s+$/, '')
    if (line.trim().length === 0) continue
    /* 文档分隔符不是列表项；当作 other，让调用方拒绝编辑。 */
    if (/^[ \t]*(?:---|\.\.\.)[ \t]*$/.test(line)) {
      items.push({ kind: 'other', line })
      continue
    }
    const match = /^([ \t]*)-[ \t]*(.*)$/.exec(line)
    if (match === null) {
      items.push({ kind: /^[ \t]*#/.test(line) ? 'comment' : 'other', line })
      continue
    }
    /* 去掉行尾注释：只在值不是引号包裹时才剥，避免把 '#1.2.3' 里的 # 当成注释 */
    let value = match[2].trim()
    if (value.startsWith("'") !== true && value.startsWith('"') !== true) {
      const hash = value.indexOf(' #')
      if (hash !== -1) value = value.slice(0, hash).trim()
    }
    if (value.startsWith("'") && value.endsWith("'") && value.length > 1) value = value.slice(1, -1).replace(/''/g, "'")
    if (value.startsWith('"') && value.endsWith('"') && value.length > 1) value = value.slice(1, -1)
    items.push({ kind: 'entry', line, selector: value })
  }
  return items
}

/**
 * 把多个同一包名的选择器合成一条规则。
 *
 * 版本之间用 ` || ` 连接（pnpm 的版本选择器语法）；全部对齐去重，顺序按首次出现。
 * 一个包名写成一条，绕开 pnpm「只认第一条」的行为。
 *
 * @param {string[]} selectors
 * @returns {string}
 */
export function unionSelectors(selectors) {
  const versions = []
  for (const selector of selectors) {
    const parts = versionOfSelector(selector).split('||')
    for (const one of parts) {
      const trimmed = one.trim()
      if (trimmed.length > 0 && versions.includes(trimmed) !== true) versions.push(trimmed)
    }
  }
  return versions.join(' || ')
}

/**
 * 本插件在豁免列表里**最多保留几个版本**。
 *
 * 为什么要裁：早先的实现是只追加不清理，每更新一次就往同一条规则里多塞一个版本，
 * 于是磁盘上长成 `2.0.0 || 2.0.1 || 2.1.0 || 2.1.1 || 2.1.2 || …`。它不会让安装失败
 * （pnpm 认 `||` 并集），但有两个实际坏处：
 *   · 规则无限变长，用户看不懂这一行在干什么；
 *   · 更要紧的是当时还只保留**最早那条**，一旦某次真的写成两条同名规则，
 *     pnpm 只认第一条 —— 新版本会被 24 小时发布年龄挡下。
 *
 * 保留 2 个（本次目标 + 上一次）而不是只留 1 个：用户升级后发现新版有问题，
 * 想退回上一版时，上一版仍在豁免里，回滚不会被发布年龄策略拦。
 * 更老的版本没有再回滚的现实意义（跨大版本回滚本就要手工处理配置/台账）。
 */
export const MAX_EXEMPT_VERSIONS = 2;

/**
 * 从一堆版本号里挑出该保留的：**目标版本必留**，再按出现顺序留最近的若干个。
 *
 * 不假设输入是升序（`||` 里的顺序是历史写入顺序，早期实现还可能乱序），
 * 所以这里按**语义版本**排序后取最大的几个 —— 对于「最近」这个语义，
 * 版本号大小比写入顺序更可靠。
 *
 * @param {string[]} versions 已有的版本号（可能乱序、可能重复）
 * @param {string} target 本次要放行的版本
 * @param {number} [keep] 最多保留几个
 * @returns {string[]} 要保留的版本；目标版本排在最后（书写顺序：旧 → 新）
 */
export function keepRecentVersions(versions, target, keep = MAX_EXEMPT_VERSIONS) {
  const all = []
  const push = (one) => {
    const text = String(one).trim()
    if (text.length > 0 && all.includes(text) !== true) all.push(text)
  }
  versions.forEach(push)
  push(target)
  const limit = keep > 0 ? keep : 1
  if (all.length <= limit) return all
  /* 语义版本比较：数字段 + 预发布标识；与 /api/version 自检共用同一实现。 */
  const sorted = all.slice().sort(compareVersions)
  /* 从最大的往下取 limit 个，再按升序写回去（读起来自然是旧 → 新） */
  const picked = sorted.slice(Math.max(0, sorted.length - limit))
  /* 目标版本必须在里面 —— 极端情况下（目标版本号小于已保留的那些）也要保住它 */
  if (picked.includes(target) !== true) {
    picked.sort(compareVersions)
    picked.shift()
    picked.push(target)
  }
  return picked.filter((one) => one.length > 0)
}

/** 去掉包裹标量的引号（成对才剥，与 parseExcludeBlock 同规则）。 */
function unquoteScalar(value) {
  const text = String(value).trim()
  if (text.startsWith("'") && text.endsWith("'") && text.length > 1) return text.slice(1, -1).replace(/''/g, "'")
  if (text.startsWith('"') && text.endsWith('"') && text.length > 1) return text.slice(1, -1)
  return text
}

/** 找 flow 数组的闭合 `]`（考虑多行、嵌套与引号）。找不到返回 -1。 */
function findCloseBracket(text) {
  let depth = 0
  let quote = null
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1
        else quote = null
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

/** 一行里 `[` 与 `]` 的数量差（用于判断 flow 数组是否还没闭合）。 */
function bracketDepth(text) {
  let depth = 0
  let quote = null
  const source = String(text)
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (quote === "'") {
      if (ch === "'") {
        if (source[i + 1] === "'") i += 1
        else quote = null
      }
      continue
    }
    if (quote === '"') {
      if (ch === '\\') i += 1
      else if (ch === '"') quote = null
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; continue }
    if (ch === '[') depth += 1
    else if (ch === ']') depth -= 1
  }
  return depth
}

/**
 * 把 flow 数组的内部文本按逗号拆开，尊重单/双引号与嵌套括号。
 * 解析不了（引号/括号不配对）时返回 null —— 调用方会安全跳过，不猜。
 * @param {string} inner
 * @returns {string[]|null}
 */
function splitFlowItems(inner) {
  const parts = []
  let current = ''
  let quote = null
  let depth = 0
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i]
    if (quote === "'") {
      current += ch
      if (ch === "'") {
        if (inner[i + 1] === "'") { current += inner[i + 1]; i += 1 }
        else quote = null
      }
      continue
    }
    if (quote === '"') {
      current += ch
      if (ch === '\\') {
        if (i + 1 < inner.length) { current += inner[i + 1]; i += 1 }
      } else if (ch === '"') {
        quote = null
      }
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; current += ch; continue }
    if (ch === '[' || ch === '{') { depth += 1; current += ch; continue }
    if (ch === ']' || ch === '}') { depth -= 1; current += ch; continue }
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; continue }
    current += ch
  }
  if (quote !== null || depth !== 0) return null
  parts.push(current)
  return parts
}

/**
 * 解析键的同行值（可能跨行）：flow、空数组、行尾注释、引号标量。
 * flow 项原文（含引号）必须保留，作用域包的裸 `@` 在 YAML 里非法；
 * 解析不可靠时返回 ok:false，调用方跳过。
 *
 * @param {string} raw 冒号之后到该键结束（含跨行）的原始文本
 * @param {string} itemPrefix 重写成块风格时的条目缩进前缀
 * @returns {{ok: true, items: Array<object>}|{ok: false, reason: string}}
 */
function parseInlineValue(raw, itemPrefix) {
  const text = String(raw)
  const firstLine = text.split(/\r?\n/)[0].trim()
  if (firstLine.length === 0) return { ok: true, items: [] }
  /* 整个值是注释：保留成注释条目，重排时统一放到块首 */
  if (firstLine.startsWith('#')) return { ok: true, items: [{ kind: 'comment', line: itemPrefix + firstLine }] }

  const trimmed = text.trim()
  if (trimmed.startsWith('[')) {
    /* 先定位闭合括号，避免把值里的 `#` 当成行尾注释。 */
    const close = findCloseBracket(trimmed)
    if (close === -1) return { ok: false, reason: 'unsupported-inline' }
    const inner = trimmed.slice(1, close).trim()
    const after = trimmed.slice(close + 1).trim()
    if (after.length > 0 && after.startsWith('#') !== true) return { ok: false, reason: 'unsupported-inline' }
    const comments = after.length > 0 ? [{ kind: 'comment', line: itemPrefix + after }] : []
    if (inner.length === 0) return { ok: true, items: comments }
    /* flow 数组里允许注释，但解析/保留它没有可靠写法；遇到就跳过，不改这份文件。 */
    if (inner.includes('#')) return { ok: false, reason: 'unsupported-inline' }
    const parts = splitFlowItems(inner)
    if (parts === null) return { ok: false, reason: 'unsupported-inline' }
    const out = []
    for (const part of parts) {
      const token = part.trim()
      if (token.length === 0) continue
      if (token.includes('\n') || token.startsWith('[') || token.startsWith('{')
        || token.startsWith('&') || token.startsWith('*')) {
        return { ok: false, reason: 'unsupported-inline' }
      }
      const selector = unquoteScalar(token)
      if (selector.length > 0) out.push({ kind: 'entry', line: itemPrefix + '- ' + token, selector })
    }
    return { ok: true, items: comments.concat(out) }
  }

  /* 标量也要剥引号，否则会被当成另一条规则，导致归并失效且不幂等。 */
  if (/^[{\[&*|>!]/.test(trimmed)) {
    /* 映射 / 锚点 / 别名 / 标签 / 块标量：不是本键期望的字符串/列表形态，安全跳过。 */
    return { ok: false, reason: 'unsupported-inline' }
  }
  const selector = unquoteScalar(trimmed)
  if (selector.length === 0) return { ok: true, items: [] }
  /* 未加引号的布尔/数字/null/纯版本号不是合法选择器；带引号仍是字符串。 */
  const quoted = trimmed.startsWith("'") || trimmed.startsWith('"')
  if (quoted !== true && /^(?:true|false|null|~|\d+(?:\.\d+)*)$/i.test(selector)) {
    return { ok: false, reason: 'unsupported-inline' }
  }
  if (selector.includes('\n')) return { ok: false, reason: 'unsupported-inline' }
  return { ok: true, items: [{ kind: 'entry', line: itemPrefix + '- ' + trimmed, selector }] }
}

/**
 * 匹配一行的 `minimumReleaseAgeExclude` 键；裸键与单/双引号键都算同一个键。
 * `key:value`（冒号后无空白）在 YAML 里不是映射，不能误认。
 */
function matchKeyLine(line) {
  const text = String(line)
  const match = /^([ \t]*)(minimumReleaseAgeExclude|'minimumReleaseAgeExclude'|"minimumReleaseAgeExclude")[ \t]*:/.exec(text)
  if (match === null) return null
  const after = text.slice(match[0].length)
  /* `key:value`（冒号后没有空白）在 YAML 里不是映射，是普通标量，不能误认。 */
  if (after.length > 0 && /^\S/.test(after)) return null
  return {
    indent: match[1],
    keyText: match[0].slice(match[1].length),
    inline: after,
  }
}

/**
 * 一次扫描同时统计可识别键数，并标出无法可靠识别的键形态（如 `key:value`、`? key`、
 * `&anchor key:`）。后者必须跳过，否则可能追加第二个同名键。
 * @param {string} source
 * @returns {{count: number, unrecognized: boolean}}
 */
function scanKeyLines(source) {
  const text = String(source)
  let count = 0
  let unrecognized = false
  let lineStart = 0
  let first = true
  while (lineStart <= text.length) {
    const nl = text.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? text.length : nl
    let line = text.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (first === true) { line = line.replace(/^\uFEFF/, ''); first = false }
    if (matchKeyLine(line) !== null) {
      count += 1
    } else if (/^[ \t]*#/.test(line) !== true) {
      const keyLike = /^[ \t]*(?:[&!][^\s]+[ \t]+)?['"]?minimumReleaseAgeExclude['"]?[ \t]*:/.test(line)
        || /^[ \t]*\?[ \t]+['"]?minimumReleaseAgeExclude['"]?[ \t]*$/.test(line)
      if (keyLike === true) unrecognized = true
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return { count, unrecognized }
}

/**
 * 定位 `minimumReleaseAgeExclude:` 键，返回同行值、下方块正文与原文位置。
 * 支持块/flow/跨行/引号标量、末行无换行和 BOM；这些形态漏认都会写出重复键。
 */
function locateExcludeBlock(source) {
  /* 逐行定位键。行首允许 BOM（只在第一行可能），也允许前导空白（YAML 里顶层键通常顶格，
     但缩进写法不该因此漏掉）。裸键与单/双引号键都算同一个键。 */
  let lineStart = 0
  while (lineStart <= source.length) {
    const nl = source.indexOf('\n', lineStart)
    const lineEnd = nl === -1 ? source.length : nl
    const rawLine = source.slice(lineStart, lineEnd).replace(/\r$/, '')
    const line = lineStart === 0 ? rawLine.replace(/^\uFEFF/, '') : rawLine
    const matched = matchKeyLine(line)
    if (matched !== null) {
      let inline = matched.inline
      let scanFrom = nl === -1 ? source.length : nl + 1
      /* 同行值是未闭合的 flow 数组：继续吃后续行，直到括号配平 */
      if (inline.trim().startsWith('[') && bracketDepth(inline) > 0) {
        while (scanFrom < source.length && bracketDepth(inline) > 0) {
          const nextNl = source.indexOf('\n', scanFrom)
          const nextEnd = nextNl === -1 ? source.length : nextNl
          inline += '\n' + source.slice(scanFrom, nextEnd).replace(/\r$/, '')
          scanFrom = nextNl === -1 ? source.length : nextNl + 1
        }
      }
      /* 下方块：连续的「- 条目」或注释行；遇到别的键或空行结束。
         条目允许零缩进（`- a@1.0.0` 顶格在 YAML 里是合法的）。
         另外把「缩进比键更深的任何行」都纳入块正文，交给 parseExcludeBlock
         标成 other，再由 mergeExcludeIntoYaml 拒绝 —— 否则 `foo: 1.0.0`
         这种 mapping 会留在替换区外，重写成「序列 + mapping」的非法 YAML。 */
      const keyIndent = matched.indent.length
      const isBlockContinuation = (line) => {
        if (/^[ \t]*#/.test(line)) return true
        const indent = /^[ \t]*/.exec(line)[0].length
        return indent > keyIndent || /^[ \t]*-/.test(line)
      }
      let blockEnd = scanFrom
      for (;;) {
        if (blockEnd >= source.length) break
        const bNl = source.indexOf('\n', blockEnd)
        const bEnd = bNl === -1 ? source.length : bNl
        const bLine = source.slice(blockEnd, bEnd).replace(/\r$/, '')
        const trimmed = bLine.trim()
        if (trimmed.length === 0) {
          /* 空行本身不结束 YAML 块：只有当后续第一个非空行不再属于本块时才停。 */
          let look = bNl === -1 ? source.length : bNl + 1
          let nextLine = null
          while (look < source.length) {
            const nextNl = source.indexOf('\n', look)
            const nextEnd = nextNl === -1 ? source.length : nextNl
            const candidate = source.slice(look, nextEnd).replace(/\r$/, '')
            if (candidate.trim().length > 0) { nextLine = candidate; break }
            look = nextNl === -1 ? source.length : nextNl + 1
          }
          if (nextLine === null || isBlockContinuation(nextLine) !== true) break
          blockEnd = bNl === -1 ? source.length : bNl + 1
          continue
        }
        if (isBlockContinuation(bLine)) {
          blockEnd = bNl === -1 ? source.length : bNl + 1
          continue
        }
        break
      }
      return {
        inline,
        block: source.slice(scanFrom, blockEnd),
        start: lineStart,
        end: blockEnd,
        indent: matched.indent,
        keyText: matched.keyText,
      }
    }
    if (nl === -1) break
    lineStart = nl + 1
  }
  return null
}

/**
 * 在 `pnpm-workspace.yaml` 的正文里确保本插件的目标版本被豁免。
 *
 * 纯函数：只做字符串进出，方便直接测。
 *
 * @param {string} text 文件全文
 * @param {string} name 包名
 * @param {string} version 要放行的精确版本
 * @param {string} eol 换行符（保持文件原有风格）
 * @returns {{ok: boolean, text: string, changed: boolean, reason: string|null}}
 */
export function mergeExcludeIntoYaml(text, name, version, eol = '\n') {
  const source = String(text)
  /* 共享文件写坏会让整个 profile 起不来；重复键或无法识别的键形态时什么都不做。 */
  const keyScan = scanKeyLines(source)
  if (keyScan.count > 1) {
    return { ok: false, text: source, changed: false, reason: 'duplicate-key' }
  }
  if (keyScan.unrecognized === true) {
    return { ok: false, text: source, changed: false, reason: 'unsupported-key' }
  }
  const found = locateExcludeBlock(source)

  if (found === null) {
    /* 文件里还没有这个键：追加一个块。缩进用两个空格，与 pnpm 自己写出来的样式一致。 */
    const trimmed = source.replace(/\s+$/, '')
    const block = 'minimumReleaseAgeExclude:' + eol + '  - ' + name + '@' + version + eol
    return { ok: true, text: trimmed.length === 0 ? block : trimmed + eol + eol + block, changed: true, reason: null }
  }

  /* 重排后整个块统一用两个空格缩进（有缩进键时相对键再缩两格），
     否则同一个序列里混着两种缩进，YAML 直接解析失败（实测过）。 */
  const itemPrefix = found.indent + '  '
  const inlineParsed = parseInlineValue(found.inline, itemPrefix)
  if (inlineParsed.ok !== true) {
    /* flow 写法超出可靠解析范围：这份共享文件一个字节都不动。 */
    return { ok: false, text: source, changed: false, reason: inlineParsed.reason }
  }
  const items = inlineParsed.items.concat(parseExcludeBlock(found.block))
  if (items.some((item) => item.kind === 'other')) {
    /* 键下面不是列表（例如 mapping `foo: 1.0.0`）：保留原文，拒绝编辑。 */
    return { ok: false, text: source, changed: false, reason: 'unsupported-block' }
  }
  const byName = new Map()
  const order = []
  /* 每个包名对应的一组「原始行」：块风格解析出来的条目带着逐字节原样的 `line`，
     flow 风格的条目没有（它本来就要从 flow 重写成块），记 null。
     别人的规则能用原始行时**必须原样写回** —— 早先每个条目都重新生成一遍，
     结果 `dshmarket@1.66.22 || 1.66.32` 被加上引号变成 `'dshmarket@1.66.22 || 1.66.32'`。
     语义虽然等价，但那是**别人的配置**，我们没有任何理由去改写它（用户的 diff 会脏）。 */
  const rawLines = new Map()
  for (const item of items) {
    if (item.kind !== 'entry' || item.selector.length === 0) continue
    const groupName = nameOfSelector(item.selector)
    if (byName.has(groupName) !== true) {
      byName.set(groupName, [])
      rawLines.set(groupName, [])
      order.push(groupName)
    }
    byName.get(groupName).push(item.selector)
    rawLines.get(groupName).push(typeof item.line === 'string' ? item.line : null)
  }

  const mine = byName.get(name) ?? []
  const versions = mine.flatMap((selector) => versionOfSelector(selector).split('||').map((one) => one.trim())).filter((one) => one.length > 0)
  /* 裸包名（`- dsh-desktop-statusbar`，无 @版本）在 pnpm 里的语义是**放行该包所有版本**。
     这种情况什么都不用做：它已经比我们要的更宽，收窄成 `名字@目标版本` 反而是倒退 ——
     会把用户原本"整包放行"的意图静默改成"只放行这一个版本"。原样返回。
     （实测缺陷：早先无条件重排，用户写的裸名被改成 `名字@2.1.2`。） */
  if (mine.length === 1 && versionOfSelector(mine[0]) === '') {
    return { ok: true, text: source, changed: false, reason: null }
  }
  /* 本插件的规则要**裁剪**：只留目标版本 + 最近一个（见 MAX_EXEMPT_VERSIONS）。
     早先只追加不清理，历史版本会永久累积成一条越来越长的 `||` 列表。 */
  const keptVersions = keepRecentVersions(versions, version)
  const keptSelector = name + '@' + keptVersions.join(' || ')
  if (mine.length === 1) {
    const already = versionOfSelector(mine[0]).split('||').map((one) => one.trim()).filter((one) => one.length > 0)
    /* 目标版本已在、且集合没变（不需要裁剪）→ 一个字节都不动，保持幂等 */
    if (already.length === keptVersions.length && keptVersions.every((one) => already.includes(one))) {
      return { ok: true, text: source, changed: false, reason: null }
    }
  }
  /* 用裁剪后的版本集合替换该包名的条目（不是追加） */
  byName.set(name, [keptSelector])
  /* 我们这条要**重新生成**（没有可原样复用的原始行），所以原始行记 null */
  rawLines.set(name, [null])
  if (order.indexOf(name) === -1) order.push(name)

  /* 重排这个块：每个包名一条，位置取它首次出现的地方；注释原样保留在最前。 */
  const comments = items.filter((item) => item.kind === 'comment')
  const lines = []
  for (const item of comments) lines.push(itemPrefix + item.line.replace(/^[ \t]*/, ''))
  for (const groupName of order) {
    const selectors = byName.get(groupName) ?? []
    const raws = rawLines.get(groupName) ?? []
    /* 我们自己的那条：用裁剪后的版本集合重新生成 */
    if (groupName === name) {
      const merged = versionOfSelector(keptSelector)
      const selector = merged.length === 0 ? groupName : groupName + '@' + merged
      lines.push(itemPrefix + '- ' + (selector.startsWith('@') || selector.includes(' || ') ? "'" + selector.replace(/'/g, "''") + "'" : selector))
      continue
    }
    /* 别人的规则：只要它还是**一条且原始行可用**，就原样写回。
       唯一例外是缩进 —— 重排后整个块统一用两空格缩进，零缩进的旧条目必须跟着对齐，
       否则同一个序列里混着两种缩进，YAML 直接解析失败（实测过）。
       所以这里只动**前导空白**，`-` 之后的正文（含引号、`||`、大小写）一个字节都不改。 */
    if (raws.length === 1 && typeof raws[0] === 'string' && raws[0].length > 0) {
      const body = raws[0].replace(/^[ \t]*/, '')
      lines.push(itemPrefix + body)
      continue
    }
    const merged = unionSelectors(selectors)
    /* pnpm 把同名的多条并成一条；只有一个版本时保持 `name@version` 的朴素写法 */
    const selector = merged.length === 0 ? groupName : groupName + '@' + merged
    /* 以 @ 开头的标量在 YAML 里非法，作用域包要加引号 —— pnpm 自己也是这么写的 */
    lines.push(itemPrefix + '- ' + (selector.startsWith('@') || selector.includes(' || ') ? "'" + selector.replace(/'/g, "''") + "'" : selector))
  }

  /* 用定位到的起止下标替换整段 —— 不用正则 replace，避免正则再次因为写法差异漏配。 */
  const blockText = found.indent + found.keyText + eol + lines.join(eol) + eol
  const rewritten = source.slice(0, found.start) + blockText + source.slice(found.end)
  return { ok: true, text: rewritten, changed: rewritten !== source || versions.includes(version) !== true, reason: null }
}

/**
 * 从插件目录往上找到 profile 目录（含 `pnpm-workspace.yaml` 的那一层）。
 *
 * 不猜固定层数：pnpm 的 hoisted 布局是 `<profile>/node_modules/<包名>`，
 * isolated 布局会经过 `.pnpm/<包名>@<版本>/node_modules/<包名>`，
 * 两种都能靠「向上找第一个带 pnpm-workspace.yaml 的目录」覆盖。
 *
 * @param {string} startDir 起点（一般是本插件的包根目录）
 * @param {number} [maxLevels] 最多往上找几层
 * @returns {string|null}
 */
export function findProfileDir(startDir, maxLevels = 6) {
  let current = resolve(startDir)
  for (let level = 0; level < maxLevels; level += 1) {
    try {
      if (existsSync(join(current, 'pnpm-workspace.yaml'))) return current
    } catch (error) {
      return null
    }
    const parent = dirname(current)
    if (parent === current) return null
    current = parent
  }
  return null
}

/**
 * 把本插件的目标版本写进 profile 的 `minimumReleaseAgeExclude`。
 *
 * 尽力而为：文件不存在、读不出来、写不进去都返回结构化失败，不抛异常。
 * 调用方即使在失败时也应当继续安装 —— profile 没显式设置该策略时，
 * pnpm 自己会自动豁免精确版本，安装本就能成。
 *
 * @param {string} profileDir
 * @param {string} version
 * @param {{name?: string}} [options]
 * @returns {{ok: boolean, changed: boolean, reason: string|null, path: string|null}}
 */
export function ensureReleaseAgeExclude(profileDir, version, options = {}) {
  const name = options.name === undefined ? SELF_NAME : options.name
  if (typeof profileDir !== 'string' || profileDir.length === 0) return { ok: false, changed: false, reason: 'no-profile-dir', path: null }
  if (VERSION_PATTERN.test(String(version)) !== true) return { ok: false, changed: false, reason: 'bad-version', path: null }

  const file = join(profileDir, 'pnpm-workspace.yaml')
  let original
  try {
    original = readFileSync(file, 'utf8')
  } catch (error) {
    return { ok: false, changed: false, reason: 'unreadable', path: file }
  }

  const eol = original.includes('\r\n') ? '\r\n' : '\n'
  const merged = mergeExcludeIntoYaml(original, name, String(version), eol)
  if (merged.ok !== true) return { ok: false, changed: false, reason: merged.reason, path: file }
  if (merged.changed !== true) return { ok: true, changed: false, reason: null, path: file }

  try {
    writeFileSync(file, merged.text, 'utf8')
  } catch (error) {
    return { ok: false, changed: false, reason: 'unwritable', path: file }
  }
  return { ok: true, changed: true, reason: null, path: file }
}
