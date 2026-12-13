/**
 * 比较 `x.y.z` / `x.y.z-pre`：数字段按数值；预发布按 semver 基本规则，
 * 数字标识低于字母标识，同号预发布低于正式版。
 * @param {string} a
 * @param {string} b
 * @returns {number} a 比 b 新返回正数，相等返回 0，否则负数
 */
export function compareVersions(a, b) {
  const parse = (value) => {
    const text = String(value).trim().split('+')[0]
    const dash = text.indexOf('-')
    const core = dash === -1 ? text : text.slice(0, dash)
    const pre = dash === -1 ? null : text.slice(dash + 1).split('.')
    return {
      numbers: core.split('.').map((part) => Number(part) || 0),
      pre,
    }
  }
  const left = parse(a)
  const right = parse(b)
  for (let i = 0; i < 3; i += 1) {
    const one = left.numbers[i] === undefined ? 0 : left.numbers[i]
    const other = right.numbers[i] === undefined ? 0 : right.numbers[i]
    if (one !== other) return one - other
  }
  if (left.pre === null && right.pre === null) return 0
  if (left.pre === null) return 1
  if (right.pre === null) return -1
  const length = Math.max(left.pre.length, right.pre.length)
  for (let i = 0; i < length; i += 1) {
    if (left.pre[i] === undefined) return -1
    if (right.pre[i] === undefined) return 1
    const leftNumber = /^\d+$/.test(left.pre[i])
    const rightNumber = /^\d+$/.test(right.pre[i])
    if (leftNumber === true && rightNumber === true) {
      if (Number(left.pre[i]) !== Number(right.pre[i])) return Number(left.pre[i]) > Number(right.pre[i]) ? 1 : -1
    } else if (leftNumber === true) {
      return -1
    } else if (rightNumber === true) {
      return 1
    } else if (left.pre[i] !== right.pre[i]) {
      return left.pre[i] > right.pre[i] ? 1 : -1
    }
  }
  return 0
}
