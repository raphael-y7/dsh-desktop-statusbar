/**
 * 上下文占用（对齐官方 ContextMeter 口径）测试：
 *   - 占用量：projectedTokens 优先，缺省退回 pressureTokens；除以 contextWindow 取整、封顶 100
 *   - 精确数字：千分位、不缩写
 *   - 分项面板：三行构成 + 按比例的分段宽度；没有 breakdown 时退化成单段
 *   - 段渲染：状态段带圆环数据；token 段变成"小条 + 百分比"，没有占用数据时退回 token 总数
 * 用法：node verify-context.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..', 'lib', 'client.js');
let code = fs.readFileSync(PLUGIN, 'utf8');
const marker = '\t\texports.apply = apply;';
code = code.replace(marker,
	'\t\texports.__test = { contextOccupancy, formatTokensExact, meterView, compactPercent, meterBreakdownFallback, dashMeter, resolveMeterHold, segmentView, segmentText, contextRing, SEGMENTS };\n' + marker);

const fakeWindow = {
	localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
	setInterval: () => 0, clearInterval: () => {},
	setTimeout: () => 0, clearTimeout: () => {},
	fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) })
};
let captured = null;
fakeWindow.__ModuleLoader__ = { load: (e) => { captured = e; } };
const sandbox = {
	window: fakeWindow,
	document: { querySelector: () => null, createElement: () => ({ dataset: {}, style: {}, appendChild() {} }), head: { appendChild() {} } },
	console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error
};
sandbox.globalThis = sandbox;
/* 记录型 createElement：圆环的 SVG 属性要能被断言 */
const reactStub = {
	createElement: (type, props, ...children) => ({ type: type, props: props || {}, children: children }),
	useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
	useEffect: () => {}, useRef: () => ({ current: null }),
	useSyncExternalStore: (s, snap) => snap(), useCallback: (fn) => fn, useMemo: (fn) => fn(),
	Fragment: Symbol('Fragment')
};
vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'client.js' });
const api = captured.factory((name) => {
	if (name === 'react') return reactStub;
	throw new Error('unexpected require: ' + name);
}).__test;

/* 只放这次用得到的键，缺失的键渲染成 <key> 便于发现漏配 */
const DICT = {
	contextAria: '上下文已用 {percent}', contextSystem: '系统提示词', contextTools: '工具定义', contextMessages: '对话消息',
	numThousand: '{value}K', numMillion: '{value}M',
	f_peak: '高峰', f_valley: '低谷', f_tokens: '{total} tokens',
	f_tokensHit: '输入(命中缓存)', f_tokensMiss: '输入(未命中缓存)', f_tokensOut: '输出'
};
const t = (key, params) => {
	let out = DICT[key] !== undefined ? DICT[key] : ('<' + key + '>');
	if (params) out = out.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
	return out;
};

/* ------------------------------------------------------------- 占用计算 */
const cases = [
	{ name: 'projectedTokens 优先', input: { projectedTokens: 300000, pressureTokens: 900000, contextWindow: 1000000 }, percent: 30 },
	{ name: '没有 projected 就用 pressure', input: { pressureTokens: 620000, contextWindow: 1000000 }, percent: 62 },
	{ name: '超过窗口封顶 100', input: { pressureTokens: 2000000, contextWindow: 1000000 }, percent: 100 },
	{ name: '四舍五入', input: { pressureTokens: 308400, contextWindow: 1000000 }, percent: 31 }
];
cases.forEach((one) => {
	const got = api.contextOccupancy(one.input);
	assert.strictEqual(got.percent, one.percent, one.name);
	console.log('= ' + one.name + ' → ' + got.percent + '%（' + got.usedTokens + ' / ' + got.contextWindow + '）');
});
[[null], [undefined], [{}], [{ pressureTokens: 100 }], [{ contextWindow: 1000 }], [{ projectedTokens: null, contextWindow: 1000 }]].forEach((args, index) => {
	assert.strictEqual(api.contextOccupancy(args[0]), null, '缺数据应返回 null（第 ' + index + ' 例）');
});
console.log('= 缺用量或缺窗口：口径层返回 null（渲染层再用空环兜底，不让底栏缺项）');

/* ------------------------------------------------------------- 精确数字 */
[['999', 999], ['1,500', 1500], ['308,400', 308400], ['1,000,000', 1000000], ['0', 0]].forEach((one) => {
	assert.strictEqual(api.formatTokensExact(one[1]), one[0], one[1] + ' → ' + one[0]);
});
console.log('= 精确数字（千分位）：999 / 1,500 / 308,400 / 1,000,000 都对');

/* ------------------------------------------------------------- 分项面板数据 */
const meter = api.meterView({ pressureTokens: 308400, contextWindow: 1000000 }, { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }, null, t);
assert.strictEqual(meter.percent, 31, '占用百分比');
assert.strictEqual(meter.used, '308,400', '已用（精确到个位）');
assert.strictEqual(meter.window, '1M', '窗口（整百万缩写到 M）');
assert.strictEqual(meter.rows.length, 3, '三行构成');
assert.deepStrictEqual(Array.from(meter.rows, (r) => r.label), ['系统提示词', '工具定义', '对话消息'], '行顺序与官方一致');
assert.strictEqual(meter.rows[0].value, '1,900', '图例数值精确到个位、不带约等于号');
assert.strictEqual(meter.rows[1].value, '7,300', '工具定义');
assert.strictEqual(meter.rows[2].value, '181,000', '对话消息');
const sumWidth = meter.segments.reduce((sum, one) => sum + one.width, 0);
assert.ok(Math.abs(sumWidth - 31) < 0.01, '各段宽度合计 = 占用比例 31（不是 100）');
assert.ok(Math.abs(meter.segments[2].width - 31 * 181000 / 190200) < 0.01, '对话消息段按占比切分这 31%');
console.log('= 分项面板：31% 308,400 / 1,000,000，三行 1,900 / 7,300 / 181,000，条只填到 31%');

const noBreakdown = api.meterView({ pressureTokens: 500000, contextWindow: 1000000 }, undefined, null, t);
assert.deepStrictEqual(Array.from(noBreakdown.segments, (s) => Math.round(s.width)), [50], '没有 breakdown 时单段宽度 = 占用比例');
assert.deepStrictEqual(Array.from(noBreakdown.rows), [], '没有 breakdown 就没有图例行');
console.log('= 没有 breakdown 时退化成单段，宽度是占用比例');

/* 缺数据必须仍然出空环：圆环是固定底栏项，不能时有时无（会话刚发出就中断时最容易撞上） */
const dash = api.dashMeter();
assert.strictEqual(dash.percent, 0, '空态圆环进度为 0（只画底环）');
assert.strictEqual(dash.empty, true, '空态带 empty 标记，面板据此区分“没数据”与“0%”');
assert.strictEqual(dash.used, '-', '空态已用给横杠');
assert.strictEqual(dash.window, '-', '空态窗口给横杠');
assert.deepStrictEqual(Array.from(dash.rows), [], '空态没有图例行');
assert.deepStrictEqual(Array.from(dash.segments), [], '空态没有分段');
assert.strictEqual(dash.compact, null, '空态没有压缩点缺口');
/* ring 现在是外层 span（.dsb-ring-wrap）；SVG 与数字都是它的子节点，先解构出来 */
const ringParts = (wrap) => {
	const kids = Array.from(wrap.children).flat(Infinity);
	const svg = kids.find((k) => k && k.props && typeof k.props.className === 'string' && k.props.className.indexOf('dsb-ring') === 0 && k.type === 'svg');
	const pct = kids.find((k) => k && k.props && k.props.className === 'dsb-ring-percent');
	const circles = svg ? Array.from(svg.children) : [];
	return { wrap, svg, circles, pct };
};
const dashRing = ringParts(api.contextRing(dash.percent, 'idle'));
assert.strictEqual(dashRing.wrap.type, 'span', '圆环外层是 span（HTML 覆盖层）');
assert.strictEqual(dashRing.circles.length, 2, 'SVG = 底环 + 进度弧');
assert.strictEqual(dashRing.circles[1].props.strokeDashoffset, 2 * Math.PI * 5.5, '0% 时进度弧整段留空');
/* 空态（没有占用数据）不渲染数字 span：contextMeter.empty === true / 没有数据时都不显示数字 */
assert.strictEqual(dashRing.pct, undefined, '空态环心不渲染数字 span');
assert.strictEqual(ringParts(api.contextRing(0, 'idle', null, null)).pct, undefined, '没有 labelPercent 数据时环心也不渲染数字');

/* 3.0.9：失败/中断导致 pressure 暂时为空时，当前会话沿用最近一次有效 meterView；
   换会话或从未取到有效值时给空环（不串旧会话数据）。 */
const mvA = { percent: 62, used: '620,000', window: '1M', rows: [], segments: [], compact: null };
const held1 = api.resolveMeterHold({ sessionId: null, view: null }, 's1', mvA);
assert.strictEqual(held1.view, mvA, '首次取到有效数据 → 直接用');
assert.strictEqual(held1.hold.sessionId, 's1', 'hold 记下所属会话');
assert.strictEqual(held1.hold.view, mvA, 'hold 记下有效快照');
const held2 = api.resolveMeterHold(held1.hold, 's1', null);
assert.strictEqual(held2.view, mvA, '同一会话暂时缺数据 → 沿用上次有效 meterView');
assert.strictEqual(held2.hold, held1.hold, '沿用时不改写 hold');
const zeroView = { percent: 0, used: '0', window: '1.05M', rows: [], segments: [], compact: null };
const heldZero = api.resolveMeterHold(held1.hold, 's1', zeroView);
assert.strictEqual(heldZero.view, mvA, '失败状态收到 projectedTokens=0 → 沿用上次有效 meterView');
const repeatedZero = api.resolveMeterHold(held1.hold, 's1', zeroView);
assert.strictEqual(repeatedZero.view, mvA, '同一会话已有有效值时，后续 0% 不覆盖历史圆环');
const held3 = api.resolveMeterHold(held1.hold, 's2', null);
assert.strictEqual(held3.view, null, '切换 sessionId → 不串用旧会话数据（空环）');
const mvB = { percent: 30, used: '300,000', window: '1M', rows: [], segments: [], compact: null };
const held4 = api.resolveMeterHold(held1.hold, 's2', mvB);
assert.strictEqual(held4.view, mvB, '新会话取到有效数据 → 用自己的');
assert.strictEqual(held4.hold.sessionId, 's2', 'hold 更新到新会话');
console.log('= 暂时缺数据/失败 0% 沿用上次有效 meterView；换会话不串数据');

/* 3.1.2：额度耗尽后 Host 回退快照可能把占用报成 20/272K（0%），但分项合计约 94K。
   20 ≤ 极小占位阈值 ⇒ 失败回退快照，不覆盖同会话旧值；正常估算差异不误判。 */
const mvHigh = api.meterView(
	{ projectedTokens: 620000, contextWindow: 1000000 },
	{ systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }, null, t);
const heldHigh = api.resolveMeterHold({ sessionId: null, view: null }, 's1', mvHigh);
assert.strictEqual(heldHigh.view, mvHigh, '先拿到 62% 有效快照');
const badShot = api.meterView(
	{ projectedTokens: 20, contextWindow: 272000 },
	{ systemTokens: 1900, toolsTokens: 7300, messageTokens: 84839 }, null, t);
assert.strictEqual(badShot.used, '20', '截图形状：已用 20');
assert.strictEqual(badShot.window, '272K', '截图形状：窗口 272K');
assert.strictEqual(badShot.percent, 0, '截图形状：圆环 0%');
assert.strictEqual(api.resolveMeterHold(heldHigh.hold, 's1', badShot).view, mvHigh,
	'20 vs 分项合计 94,039（<50%）⇒ 失败回退快照不覆盖旧值 62%');
const compressed = api.meterView(
	{ projectedTokens: 200000, contextWindow: 1000000 },
	{ systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }, null, t);
assert.strictEqual(compressed.percent, 20, '真实压缩后占用 20%');
assert.strictEqual(api.resolveMeterHold(heldHigh.hold, 's1', compressed).view, compressed,
	'真实压缩 200,000 与分项合计 190,200 一致 ⇒ 正常替换为 20%');
/* 3.1.2 S1：不许再拿 breakdown 合计当尺子；合法的估算差异（used 低于分项一半但 >100）必须正常采纳 */
const estimatedLow = api.meterView(
	{ projectedTokens: 30000, contextWindow: 272000 },
	{ systemTokens: 1900, toolsTokens: 7300, messageTokens: 84839 }, null, t);
assert.strictEqual(api.resolveMeterHold(heldHigh.hold, 's1', estimatedLow).view, estimatedLow,
	'合法估算差异 30,000 vs 分项 94,039（<50%）不是失败快照，正常采纳');
const zeroNoParts = api.meterView({ projectedTokens: 0, contextWindow: 272000 }, undefined, null, t);
assert.strictEqual(zeroNoParts.used, '0', '没有分项时 used=0');
assert.strictEqual(api.resolveMeterHold(heldHigh.hold, 's1', zeroNoParts).view, mvHigh,
	'没有分项时 used=0 仍按失败快照保留旧值');
console.log('= 3.1.2 失败回退快照：20/272K 极小占位不覆盖旧值；合法估算差异 30,000/94,039 正常采纳；无分项 used=0 保留');

/* ------------------------------------------------------------- 段渲染 */
const baseSrc = {
	usage: { uncachedInputTokens: 29631, cacheReadTokens: 1900000, cacheWriteTokens: 0, outputTokens: 41007 },
	pressure: { pressureTokens: 620000, contextWindow: 1000000 },
	breakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 },
	running: false, partial: null, runningCalls: [], lastAgentError: null, pendingApprovals: null,
	now: Date.UTC(2026, 8, 21, 2, 0), currency: 'CNY'
};
/* 圆环已拆成独立开关：峰谷段只出文字，运行状态交给圆环自己上色（组件层测） */
const statusView = api.segmentView('status', baseSrc, t);
assert.strictEqual(statusView.meter, undefined, '状态段不再背圆环数据');
assert.strictEqual(statusView.state, undefined, '运行状态不再挂在峰谷段上');
assert.ok(statusView.text === '高峰' || statusView.text === '低谷', '峰谷文字，实际 ' + statusView.text);
console.log('= 状态段：只出峰谷文字，圆环改由独立开关控制');

assert.strictEqual(api.SEGMENTS.filter((seg) => seg.id === 'tokens')[0], undefined, 'token 计数段已从字段表移除');
const contextMeter = api.meterView(baseSrc.pressure, baseSrc.breakdown, null, t);
assert.strictEqual(contextMeter.percent, 62, '圆环与面板同一口径（62%）');
/* 压缩点：窗口必填；显式输出上限优先（1M 窗口 / 384K 输出 → 550,464，即 55.0464%） */
const withCapacity = api.meterView(baseSrc.pressure, baseSrc.breakdown, { contextWindow: 1000000, maxOutputTokens: 384000 }, t);
assert.ok(Math.abs(withCapacity.compact - 55.0464) < 1e-6, '压缩点百分比，实际 ' + withCapacity.compact);
assert.strictEqual(contextMeter.compact, null, '没有 capacity 时压缩点为空（圆环上不开缺口）');
/* 3.1.3：maxOutputTokens 缺失按 0（无输出预留）算缺口；显式 number 仍优先；负值/无效容量仍 null */
const noOutput1m = api.compactPercent({ contextWindow: 1000000 });
assert.ok(Math.abs(noOutput1m - 80) < 1e-9, '1,000,000 窗口 + 无输出预留 → 80%，实际 ' + noOutput1m);
const noOutput272 = api.compactPercent({ contextWindow: 272000 });
assert.ok(Math.abs(noOutput272 - 75.90588235294118) < 1e-9,
	'272,000 窗口 + 无输出预留（默认 ratio 0.8 / headroom 65536）→ 75.905882...%，实际 ' + noOutput272);
const nullOutput272 = api.compactPercent({ contextWindow: 272000, maxOutputTokens: null });
assert.ok(Math.abs(nullOutput272 - 75.90588235294118) < 1e-9,
	'272,000 窗口 + maxOutputTokens=null → 75.905882...%，实际 ' + nullOutput272);
const defaultCapacityMeter = api.meterView(baseSrc.pressure, baseSrc.breakdown, { contextWindow: 1000000 }, t);
assert.ok(Math.abs(defaultCapacityMeter.compact - 80) < 1e-9, 'meterView 缺 maxOutputTokens 也按 0 输出预留算 80%');
assert.ok(Math.abs(api.compactPercent({ contextWindow: 1000000, maxOutputTokens: 384000 }) - 55.0464) < 1e-6,
	'显式 maxOutputTokens 仍以其为准（384000 → 55.0464，不是 80）');
const explicit128k272 = api.compactPercent({ contextWindow: 272000, maxOutputTokens: 128000 });
assert.ok(Math.abs(explicit128k272 - 28.847058823529416) < 1e-9,
	'272,000 窗口 + 显式 128000 输出 → 28.847058...%，实际 ' + explicit128k272);
assert.strictEqual(api.compactPercent({ contextWindow: 1000000, maxOutputTokens: -1 }), null,
	'maxOutputTokens 为负仍返回 null');
[null, undefined, {}, { contextWindow: 0 }, { contextWindow: -1 }, { contextWindow: '1000000' }, { maxOutputTokens: 384000 }].forEach((capacity) => {
	assert.strictEqual(api.compactPercent(capacity), null, 'capacity 无效仍 null：' + JSON.stringify(capacity));
});
/* 3.1.3：动态压缩阈值 —— thresholdRatio / headroomTokens 优先读 capacity 的新字段，非法回退旧默认 */
const ratioHalf = api.compactPercent({ contextWindow: 1000000, maxOutputTokens: 384000, thresholdRatio: 0.5, headroomTokens: 65536 });
assert.ok(Math.abs(ratioHalf - 50) < 1e-9, 'thresholdRatio=0.5 → 50%，实际 ' + ratioHalf);
const ratioHalfNoOutput = api.compactPercent({ contextWindow: 1000000, thresholdRatio: 0.5 });
assert.ok(Math.abs(ratioHalfNoOutput - 50) < 1e-9, 'thresholdRatio=0.5 + 无输出预留 → 50%，实际 ' + ratioHalfNoOutput);
const ratioHalf272NoOutput = api.compactPercent({ contextWindow: 272000, thresholdRatio: 0.5 });
assert.ok(Math.abs(ratioHalf272NoOutput - 50) < 1e-9,
	'272,000 窗口 + thresholdRatio=0.5 + 无输出预留 → 50%（截图会话口径），实际 ' + ratioHalf272NoOutput);
const ratioHalf272Output = api.compactPercent({ contextWindow: 272000, thresholdRatio: 0.5, maxOutputTokens: 128000 });
assert.ok(Math.abs(ratioHalf272Output - 28.847058823529416) < 1e-9,
	'272,000 窗口 + thresholdRatio=0.5 + 显式 128000 输出 → 28.847058...%，实际 ' + ratioHalf272Output);
const headroomChanged = api.compactPercent({ contextWindow: 1000000, maxOutputTokens: 384000, thresholdRatio: 0.8, headroomTokens: 200000 });
assert.ok(Math.abs(headroomChanged - 41.6) < 1e-9, 'headroomTokens=200000 → 41.6%，实际 ' + headroomChanged);
const dynamicMeter = api.meterView(baseSrc.pressure, baseSrc.breakdown, { contextWindow: 1000000, maxOutputTokens: 384000, thresholdRatio: 0.5, headroomTokens: 65536 }, t);
assert.ok(Math.abs(dynamicMeter.compact - 50) < 1e-9, 'meterView 的 compact 也用 thresholdRatio=0.5 → 50%');
[null, 0, -0.1, 1.2, NaN, '0.5'].forEach((bad) => {
	assert.ok(Math.abs(api.compactPercent({ contextWindow: 1000000, maxOutputTokens: 384000, thresholdRatio: bad }) - 55.0464) < 1e-6,
		'thresholdRatio 非法 → 回退 0.8 默认：' + String(bad));
});
[null, -1, NaN, '1'].forEach((bad) => {
	assert.ok(Math.abs(api.compactPercent({ contextWindow: 1000000, maxOutputTokens: 384000, headroomTokens: bad }) - 55.0464) < 1e-6,
		'headroomTokens 非法 → 回退 65536 默认：' + String(bad));
});
console.log('= 3.1.3 动态压缩阈值：thresholdRatio 0.5 → 50%；headroom 200000 → 41.6%；缺 maxOutputTokens 按 0（272K 默认 75.91%）；非法值回退默认');

/* 3.1.3 冷启动兜底：contextBreakdown 三项之和 → meterView（35% 锚点） */
const coldFallback = api.meterBreakdownFallback({ systemTokens: 6163, toolsTokens: 10656, messageTokens: 77220 }, 272000, null, t);
assert.ok(coldFallback !== null && coldFallback.percent === 35, 'breakdown 三项和 94,039 / 272K → 35%，实际 ' + (coldFallback && coldFallback.percent));
assert.strictEqual(coldFallback.used, '94,039', '冷启动兜底 used 用三项和精确值');
assert.strictEqual(coldFallback.window, '272K', '冷启动兜底 window');
assert.strictEqual(coldFallback.rows.length, 3, '冷启动兜底保留 breakdown 三行');
assert.strictEqual(api.meterBreakdownFallback({ systemTokens: 0, toolsTokens: 0, messageTokens: 0 }, 272000, null, t), null, 'breakdown 全 0 → null');
assert.strictEqual(api.meterBreakdownFallback(undefined, 272000, null, t), null, '无 breakdown → null');
assert.strictEqual(api.meterBreakdownFallback({ systemTokens: 1 }, 0, null, t), null, '窗口无效 → null');
console.log('= 3.1.3 冷启动兜底：breakdown 三项和 94,039 / 272K → 35%；无 breakdown 仍 null');

console.log('= 圆环带上下文占用气泡；压缩点随模型自适应；token 计数段已并入总计，峰谷可点');

/* ------------------------------------------------------------- 圆环几何 */
const ring = ringParts(api.contextRing(62, 'idle', null, 62));
assert.strictEqual(ring.wrap.type, 'span', '圆环外层是 span');
assert.ok(String(ring.wrap.props.className).indexOf('dsb-ring-wrap') === 0, '外层类名 dsb-ring-wrap');
assert.strictEqual(ring.svg.type, 'svg', '内部是 svg');
assert.strictEqual(ring.svg.props.className, 'dsb-ring', 'SVG 类名 dsb-ring');
assert.strictEqual(ring.svg.props.viewBox, '0 0 14 14', 'SVG viewBox 不变');
const circles = ring.circles;
assert.strictEqual(circles[0].props.className, 'dsb-ring-track', '底环');
assert.strictEqual(circles[1].props.className, 'dsb-ring-fill', '进度弧');
assert.strictEqual(circles[1].props.transform, 'rotate(-90 7 7)', '起点在 12 点方向（整体转 -90°）');
assert.strictEqual(Math.round(circles[1].props.strokeDasharray), Math.round(2 * Math.PI * 5.5), '周长 = 2πr');
assert.strictEqual(Math.round(circles[1].props.strokeDashoffset), Math.round(2 * Math.PI * 5.5 * 0.38), '62% 时留 38% 的缺口');
/* 环心数字：HTML span 覆盖层，显示**主会话自己**的占用（第 4 参 labelPercent），与弧长不同源。 */
assert.strictEqual(ring.pct.props.className, 'dsb-ring-percent', '环心是占用数字 span');
assert.strictEqual(String(ring.pct.children[0]), '62', '环心数字 = labelPercent（无 % 号）');
assert.strictEqual(ring.pct.props['aria-hidden'], 'true', '环心数字对读屏隐藏（气泡已读百分比）');
/* 不再依赖 SVG 基线：数字不是 SVG text，不带 dy / dominantBaseline / fontSize */
assert.strictEqual(ring.pct.type, 'span', '环心数字是 HTML span 而非 svg text');
assert.strictEqual(ring.pct.props.dy, undefined, '不再写 SVG dy 基线微调');
assert.strictEqual(ring.pct.props.dominantBaseline, undefined, '不再写 dominantBaseline');
assert.strictEqual(ring.pct.props.fontSize, undefined, '不再写动态 fontSize（字号只由 CSS 固定 6px）');
/* 主会话百分比 vs 团队弧长不同源：弧长 55% 但环心数字显示主会话自己的 20 */
const mixed = ringParts(api.contextRing(55, 'teamRunning', null, 20));
assert.ok(Math.abs(mixed.circles[1].props.strokeDashoffset - 2 * Math.PI * 5.5 * 0.45) < 1e-9, '弧长按第 1 参 55%（团队级）');
assert.strictEqual(String(mixed.pct.children[0]), '20', '环心数字按第 4 参 20（主会话自己），不是团队的 55');
/* 小数取整：32.6 → 33（四舍五入，不显示小数点） */
assert.strictEqual(String(ringParts(api.contextRing(32.6, 'idle', null, 32.6)).pct.children[0]), '33', '小数四舍五入成整数');
assert.strictEqual(String(ringParts(api.contextRing(33.4, 'idle', null, 33.4)).pct.children[0]), '33', '33.4 向下取整为 33');
/* 100 留空：14px 环心塞不下三位 */
assert.strictEqual(ringParts(api.contextRing(100, 'idle', null, 100)).pct, undefined, '达到 100 时不渲染数字');
assert.strictEqual(ringParts(api.contextRing(99.6, 'idle', null, 99.6)).pct, undefined, '99.6 四舍五入成 100 后同样不留数字');
assert.ok(String(api.contextRing(62, 'running').props.className).includes('dsb-ring-running'), '运行中 → 绿色（state class 挂在外层 wrap）');
assert.ok(String(api.contextRing(62, 'error').props.className).includes('dsb-ring-error'), '报错 → 红色');
assert.ok(String(api.contextRing(62, 'approval').props.className).includes('dsb-ring-approval'), '待审批 → 黄色');
/* 底环：没有压缩点时整圈（不旋转、不设 dasharray）；有压缩点时在压缩点处开一个圆头缺口 */
assert.strictEqual(circles[0].props.transform, undefined, '没有压缩点时底环不旋转');
assert.strictEqual(circles[0].props.strokeDasharray, undefined, '没有压缩点时底环整圈');
const notchTrack = ringParts(api.contextRing(62, 'idle', 55.0464)).circles[0];
assert.strictEqual(notchTrack.props.transform, 'rotate(-90 7 7)', '开缺口时底环转到 12 点起（与进度弧同一口径）');
assert.strictEqual(notchTrack.props.strokeLinecap, 'round', '缺口两端是圆头');
const notchDashes = notchTrack.props.strokeDasharray.split(' ').map(Number);
assert.strictEqual(notchDashes.length, 3, '缺口 = 画-空-画 三段');
assert.strictEqual(notchDashes[1], 3, '空洞 = 净宽 1 + 描边 2（圆头各向洞内啃半个线宽）');
assert.ok(Math.abs(notchDashes[0] + notchDashes[1] + notchDashes[2] - 2 * Math.PI * 5.5) < 1e-12, '三段之和精确等于周长');
assert.ok(Math.abs((notchDashes[0] + notchDashes[1] / 2) - 2 * Math.PI * 5.5 * 0.550464) < 1e-12, '缺口中心落在压缩点上');
console.log('= 圆环：外层 span + 内部 SVG/数字 span；12 点起、周长与进度正确、颜色随状态；压缩点处开圆头缺口；环心同源显示占用数字');

/* 点击与收起的契约：圆环包在按钮里（hover/展开有灰底），面板点别处收起 */
const source = fs.readFileSync(PLUGIN, 'utf8');
assert.ok(source.includes('className: "dsb-ring-btn"'), '圆环包在按钮里（点击范围带灰底）');
assert.ok(source.includes('.dsb-ring-btn:hover,.dsb-ring-btn[aria-expanded="true"]'), 'hover 与展开态都有灰底');
assert.ok(source.includes('addEventListener("click", onDocClick)'), '点别处收起面板');
assert.ok(source.includes('onMouseEnter:'), '悬停气泡：鼠标移到段上给活跃总览');
assert.ok(source.includes('|| dashMeter()'), '拿不到占用数据时兜底成空环，不整块消失');
/* 3.0.9 圆环数字定位：绝对 50% 锚点 + translate(-50%,-50%)，以几何中心对齐，不再用 flex 基线居中 */
assert.ok(source.includes('.dsb-ring-percent{position:absolute;left:50%;top:50%'), '环心数字用绝对 50% 锚点');
assert.ok(source.includes('transform:translate(-50%,-50%) scale(0.5)'), '环心数字用 translate(-50%,-50%) 居中');
assert.ok(source.indexOf('.dsb-ring-percent{position:absolute;inset:0;display:flex') === -1, '环心不再用 flex 居中（旧写法已移除）');
const posRing = ringParts(api.contextRing(62, 'idle', null, 62));
assert.strictEqual(String(posRing.wrap.props.className).indexOf('dsb-ring-wrap'), 0, '数字与 SVG 同挂在外层 wrap');
assert.strictEqual(posRing.pct.type, 'span', '环心数字是 wrap 内的 span（可被绝对定位到中心）');
console.log('= 点击范围灰底、点别处收起、悬停给活跃总览；环心数字几何居中');

console.log('');
console.log('CONTEXT METER CHECKS PASSED');
