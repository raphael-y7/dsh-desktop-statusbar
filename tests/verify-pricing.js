/**
 * 峰谷分时计价测试。
 * 口径（官方 2026-09 价格页）：高峰时段 = 北京时间周一至周五 9:00-12:00、14:00-18:00，
 * 空闲价为高峰价的一半；deepseek-flash 空闲价 = 输入 1 / 缓存命中 0.02 / 输出 4 元每 1M token。
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..', 'lib', 'client.js');
let code = fs.readFileSync(PLUGIN, 'utf8');
const marker = '\t\texports.apply = apply;';
code = code.replace(marker,
  '\t\texports.__test = { isPeakTime, normalizePrice, priceOf, costOf, costOfTier, costText, segmentView, segmentText, SEGMENTS, StatusBar, setConfig, providerFeeMultiplier, magpieServiceMultiplier, platformFeesOf };\n' + marker);

const fakeWindow = {
	localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
	setInterval: () => 0,
	clearInterval: () => {},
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

const reactStub = {
	createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) }),
	useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
	useRef: (init) => ({ current: init === undefined ? null : init }),
	useSyncExternalStore: (subscribe, snapshot) => snapshot(),
	useCallback: (fn) => fn,
	useMemo: (fn) => fn(),
	useEffect: () => {},
	Fragment: Symbol('Fragment')
};

vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'client.js' });
const api = captured.factory((name) => {
	if (name === 'react') return reactStub;
	throw new Error('unexpected require: ' + name);
}).__test;

const TEMPLATES = {
	f_cost: '总计 {symbol}{cost}',
	f_lastCost: '本轮 {symbol}{cost}',
	f_status_running: '运行中',
	segCounts: '轮次与步数'
};
const t = (key, params) => {
	let out = TEMPLATES[key] !== undefined ? TEMPLATES[key] : '<' + key + '>';
	if (params) out = out.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
	return out;
};

/** 北京时间某日某时 → epoch ms（UTC+8） */
function beijingMs(y, m, d, hour, minute) {
	return Date.UTC(y, m - 1, d, hour - 8, minute || 0, 0);
}

/* 2026-09-14 是周一 */
const peakTimes = [
	['周一 09:00', beijingMs(2026, 9, 14, 9, 0), true],
	['周一 11:59', beijingMs(2026, 9, 14, 11, 59), true],
	['周一 12:00', beijingMs(2026, 9, 14, 12, 0), false],
	['周一 13:59', beijingMs(2026, 9, 14, 13, 59), false],
	['周一 14:00', beijingMs(2026, 9, 14, 14, 0), true],
	['周一 17:59', beijingMs(2026, 9, 14, 17, 59), true],
	['周一 18:00', beijingMs(2026, 9, 14, 18, 0), false],
	['周一 23:30', beijingMs(2026, 9, 14, 23, 30), false],
	['周二 03:00', beijingMs(2026, 9, 15, 3, 0), false],
	['周五 10:00', beijingMs(2026, 9, 18, 10, 0), true],
	['周六 10:00', beijingMs(2026, 9, 19, 10, 0), false],
	['周日 15:00', beijingMs(2026, 9, 20, 15, 0), false]
];
for (const [label, ms, want] of peakTimes) {
	assert.strictEqual(api.isPeakTime(ms), want, label + ' peak=' + String(want));
}
console.log('时段判定 ' + peakTimes.length + ' 项通过');

/* 价格取值：缓存命中 0.02（空闲）/ 0.04（高峰）；输出 4 / 8 */
const offPeakAt = beijingMs(2026, 9, 14, 22, 0);   // 周一晚 空闲
const peakAt = beijingMs(2026, 9, 14, 10, 0);      // 周一上午 高峰
const call = { at: offPeakAt, model: 'deepseek-flash', input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 };

const flatPrice = { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 };
assert.strictEqual(api.normalizePrice(flatPrice).peak.input, 1, 'flat structure mirrors into both tiers');

/* costOf 返回未舍入数值（显示交给 costText），所以这里用数值断言 */
const cacheOff = api.costOf({ cacheRead: 1000000 }, 'deepseek-flash', offPeakAt);
const cachePeak = api.costOf({ cacheRead: 1000000 }, 'deepseek-flash', peakAt);
console.log('缓存命中 1M：空闲 ¥' + cacheOff + ' / 高峰 ¥' + cachePeak);
assert.strictEqual(cacheOff, 0.02, 'off-peak cache read price');
assert.strictEqual(cachePeak, 0.04, 'peak cache read price');

const inputOff = api.costOf({ input: 1000000 }, 'deepseek-flash', offPeakAt);
const inputPeak = api.costOf({ input: 1000000 }, 'deepseek-flash', peakAt);
assert.strictEqual(inputOff, 1, 'off-peak input');
assert.strictEqual(inputPeak, 2, 'peak input');

const outOff = api.costOf({ output: 1000000 }, 'deepseek-flash', offPeakAt);
const outPeak = api.costOf({ output: 1000000 }, 'deepseek-flash', peakAt);
assert.strictEqual(outOff, 4, 'off-peak output');
assert.strictEqual(outPeak, 8, 'peak output');

/* pro 模型：高峰输入 9 元 / 空闲 4.5 元 */
assert.strictEqual(api.costOf({ input: 1000000 }, 'deepseek-v4-pro', peakAt), 9, 'pro peak input');
assert.strictEqual(api.costOf({ input: 1000000 }, 'deepseek-v4-pro', offPeakAt), 4.5, 'pro off-peak input');

/* 回归：单条调用不能先舍入。745K 缓存命中 = 0.0149 元/条，十条累加应是 0.15；逐条砍到分只有 0.10。 */
const tinyCall = { cacheRead: 745000 };
assert.strictEqual(api.costOf(tinyCall, 'deepseek-flash', offPeakAt).toFixed(4), '0.0149', '单条保留原始精度');
assert.strictEqual(api.costText(api.costOf(tinyCall, 'deepseek-flash', offPeakAt) * 10), '0.15', '十条累加后再舍入 = 0.15');
console.log('精度回归：单条 0.0149，十条累加 → ¥' + api.costText(api.costOf(tinyCall, 'deepseek-flash', offPeakAt) * 10));

/* 旧格式价格库（两档同价）不应因峰谷而变价 */
const legacy = { input: 3, cacheRead: 0, cacheWrite: 0, output: 6 };
const legacyPeak = api.isPeakTime(peakAt) ? 3 : 1;
console.log('旧格式兜底（同价）按 ' + legacyPeak + ' 元/1M 输入计');
assert.strictEqual(api.normalizePrice(legacy).peak.input, api.normalizePrice(legacy).offPeak.input, 'legacy flat stays flat');

/* 会话总费用：跨时段的三条调用 */
const usageCalls = [
	{ at: offPeakAt, model: 'deepseek-flash', input: 0, cacheRead: 1000000, cacheWrite: 0, output: 0 },  // 0.02
	{ at: peakAt, model: 'deepseek-flash', input: 0, cacheRead: 1000000, cacheWrite: 0, output: 0 },     // 0.04
	{ at: peakAt, model: 'deepseek-flash', input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 }      // 2.00
];
const src = {
	sessionUsage: { models: { 'deepseek-flash': { input: 1000000, cacheRead: 2000000, cacheWrite: 0, output: 0 } }, calls: usageCalls, current: null, last: null },
	sessionModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
	currency: 'CNY', now: peakAt
};
const costView = api.segmentView('cost', src, t);
console.log('会话总费用：', JSON.stringify(costView));
assert.ok(costView !== null && costView.text.indexOf('2.06') >= 0, 'total mixes peak and off-peak: ' + JSON.stringify(costView));

/* 本轮费用：current.calls 两条（高峰） */
const srcTurn = {
	sessionUsage: { models: {}, calls: usageCalls, current: { calls: [usageCalls[1], usageCalls[2]] }, last: null },
	sessionModel: { provider: 'deepseek-official', model: 'deepseek-flash' },
	currency: 'CNY', now: peakAt, turnUsage: null
};
const turnView = api.segmentView('lastCost', srcTurn, t);
console.log('本轮费用：', JSON.stringify(turnView));
assert.ok(turnView !== null && turnView.text.indexOf('2.04') >= 0, 'turn cost sums its own calls: ' + JSON.stringify(turnView));

/* 运行状态不再挂在峰谷段上：圆环拆成独立开关，自己算颜色 */
const statusView = api.segmentView('status', { running: true }, t);
assert.strictEqual(statusView.state, undefined, 'status view no longer carries the run state');
assert.strictEqual(statusView.meter, undefined, 'status view no longer carries the context ring');
const rendered = [];
api.SEGMENTS.filter((s) => s.def).forEach((s) => rendered.push(api.segmentText(s.id, api.segmentView(s.id, { running: true, currency: 'CNY', now: Date.now() }, t), t)));
assert.ok(rendered[0] === t('f_peak') || rendered[0] === t('f_valley'), 'status segment carries the period text, got ' + rendered[0]);

/* ---- provider-aware 平台倍率隔离：Orbi 0.3 不得污染 Magpie / 官方 / Selen 同名模型 ---- */
const flashPrice = { tiered: true, currency: 'CNY', peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 }, offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 } };
const platformOf = (fees) => ({ endpoint: '', tokenHeader: 'authorization', userIdHeader: '', balancePath: '', currency: '', balanceDivisor: null, models: Object.keys(fees).map((model) => ({ model, feeMultiplier: fees[model] })) });
api.setConfig({
	models: { 'deepseek-flash': flashPrice },
	relayPlatforms: { Orbi: platformOf({ 'deepseek-flash': 0.3 }), Selen: platformOf({ 'deepseek-flash': 2 }) }
});
const costAt = (provider) => api.costOf({ output: 1000000 }, 'deepseek-flash', offPeakAt, provider);
assert.strictEqual(costAt('orbi'), 4 * 0.3, 'Orbi 0.3 只作用于 Orbi');
assert.strictEqual(costAt('orbis'), 4 * 0.3, 'orbi/orbis 归一');
assert.strictEqual(costAt('selen'), 4 * 2, 'Selen 2 只作用于 Selen');
assert.strictEqual(costAt('remote-selen'), 4 * 2, 'provider 含唯一平台名 remote-selen 命中 Selen');
assert.strictEqual(costAt('magpie'), 4, 'Magpie 不被 Orbi/Selen 倍率污染，按 1');
assert.strictEqual(costAt('remote-magpie'), 4, 'remote-magpie 按 1，不得匹配 Orbi/Selen');
assert.strictEqual(costAt('magpie-responses'), 4, 'magpie-responses 按 1');
assert.strictEqual(costAt('deepseek-official'), 4, '官方按 1');
assert.strictEqual(costAt(undefined), 4, 'provider 为空按 1');
assert.strictEqual(costAt('some-ambiguous'), 4, '未命中平台按 1');
assert.notStrictEqual(costAt('orbi'), costAt('selen'), '同模型不同 provider 得到不同费用');
/* 公共旧 feeMultiplier 不参与 provider-aware 计费 */
api.setConfig({ models: { 'deepseek-flash': Object.assign({}, flashPrice, { feeMultiplier: 0.3 }) } });
assert.strictEqual(api.costOf({ output: 1000000 }, 'deepseek-flash', offPeakAt, 'deepseek-official'), 4, '公共旧 feeMultiplier 不参与官方计费');
assert.strictEqual(api.costOf({ output: 1000000 }, 'deepseek-flash', offPeakAt, 'orbi'), 4 * 0.3, '平台倍率仍按 relayPlatforms 生效');

/* ---- Magpie 服务档位：无明确 tierDescription → 1（route 无 tier，不能按模型名默认乘2）---- */
assert.strictEqual(api.providerFeeMultiplier('magpie', 'orbis/gpt-6.1-sol'), 1, '无 tier description → 1（orbis/gpt-6.1-sol）');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'work/codex/gpt-6.2-sol'), 1, '无 tier description → 1（work/codex/gpt-6.2-sol，关闭快速不乘2）');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'work/codex/gpt-6-luna'), 1, '无 tier description → 1（work/codex/gpt-6-luna）');
assert.strictEqual(api.providerFeeMultiplier('remote-magpie', 'work/codex/gpt-6.2-sol'), 1, 'remote-magpie 无 tier → 1');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'gpt-6-astra'), 1, '未声明档位=1');
assert.strictEqual(api.providerFeeMultiplier('deepseek-official', 'work/codex/gpt-6.2-sol'), 1, '非 Magpie provider 不套 Magpie 档位');
/* 显式 description 写明 Nx 才生效 */
assert.strictEqual(api.magpieServiceMultiplier('magpie', 'work/codex/gpt-6.2-sol', 'Priority 2x'), 2, '显式 2x → 2');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'work/codex/gpt-6.2-sol', '2x'), 2, 'providerFeeMultiplier 传 description 2x → 2');
assert.strictEqual(api.magpieServiceMultiplier('magpie', 'orbis/gpt-6.1-sol', 'Fast 1.5x'), 1.5, '显式 1.5x → 1.5');
assert.strictEqual(api.magpieServiceMultiplier('magpie', 'work/codex/gpt-6.2-sol', 'Priority 3x'), 3, 'description 明确 Nx 优先');
assert.strictEqual(api.magpieServiceMultiplier('magpie', 'work/codex/gpt-6.2-sol', 'priority'), 1, 'description 无具体数值 → 1');
/* M6：tier 名明确为 priority 时才按客户端内置表给倍率；未知 tier 仍按 1。 */
assert.strictEqual(api.providerFeeMultiplier('magpie', 'work/codex/gpt-6.2-sol', null, 'priority'), 2, 'priority + gpt-6.2-sol → 2');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'work/codex/gpt-6-luna', null, 'priority'), 1.5, 'priority + gpt-6-luna → 1.5');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'orbis/gpt-6.1-sol', null, 'priority'), 1.5, 'priority + orbis/gpt-6.1-sol → 1.5');
assert.strictEqual(api.providerFeeMultiplier('magpie', 'work/codex/gpt-6.2-sol', null, 'unknown'), 1, '未知 tier 名 → 1（不按模型名猜）');
/* costOf 的调用口径（空闲「本轮」也传同一组 tier 参数）：priority ×2，无 tier ×1。 */
api.setConfig({ models: { 'work/codex/gpt-6.2-sol': flashPrice }, relayPlatforms: {} });
assert.strictEqual(api.costOf({ output: 1000000 }, 'work/codex/gpt-6.2-sol', offPeakAt, 'magpie', 'priority'), 8, 'costOf priority ×2');
assert.strictEqual(api.costOf({ output: 1000000 }, 'work/codex/gpt-6.2-sol', offPeakAt, 'magpie'), 4, 'costOf 无 tier 按 1');
assert.strictEqual(JSON.stringify(api.platformFeesOf({ Orbi: platformOf({ 'gpt-6.2-sol': 0.3 }) })), JSON.stringify({ Orbi: { 'gpt-6.2-sol': 0.3 } }), 'platformFees 快照形状');

/* ---- provider-aware overflow（host 新形状 key=provider\0model，value 带 provider/model）：按 provider 倍率计 ---- */
api.setConfig({ models: { 'deepseek-flash': flashPrice }, relayPlatforms: { Orbi: platformOf({ 'deepseek-flash': 0.3 }) } });
const ovHold = { sessionId: null, seen: new Map(), cost: 0, tokens: null, priced: false, subCostSettled: 0, debts: new Map(), feeFingerprint: '' };
const ovSrc = {
	sessionUsage: { models: {}, calls: [], overflow: { 'orbi\u0000deepseek-flash': { provider: 'orbi', model: 'deepseek-flash', peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 1000000 }, offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } } }, summaryParts: null },
	sessionModel: { provider: 'orbi', model: 'deepseek-flash' },
	usage: null, subagent: null, currency: 'CNY', defaultCurrency: 'CNY', models: { 'deepseek-flash': flashPrice }, relayPlatforms: { Orbi: platformOf({ 'deepseek-flash': 0.3 }) }, now: offPeakAt,
	sessionId: 'ov-sess', totalHold: ovHold
};
const ovView = api.segmentView('cost', ovSrc, t);
assert.ok(ovView !== null && ovView.text.indexOf('2.40') >= 0, 'provider-aware overflow 按 provider 倍率计（8×0.3=2.40）：' + JSON.stringify(ovView));
console.log('provider 隔离 12 项 + Magpie 档位（无 tier=1 / 显式 Nx）11 项 + provider-aware overflow 通过');

console.log('\nPEAK/OFF-PEAK CHECKS PASSED');
