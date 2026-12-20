/**
 * 3.1.1 task-4：任务中断时底栏保留本会话最后有效值（本轮 / 总计 / 上下文圆环）。
 *
 * 用户口径：
 *   · 因额度用尽、子代理失败、异常中断终止，或下一轮没有拿到有效用量时，
 *     底栏「本轮」「总计」及其明细、上下文圆环保留**本会话最后一次有效值**；
 *     只有从未成功用量过的会话才允许为空（横杠 / 空环）。
 *   · 用实际有效字段判定：缺省投影、错误投影、0 / 空快照都算「这次没拿到」；
 *     合法零价（真实 tokens、单价为 0）不能被抹成横杠。
 *   · 正常新轮拿到真实结果后必须替换（不能把旧值永久当高水位，也不能串会话）。
 *   · 换会话时上一会话的队友数据、余额轮询不得跟过来；在途请求要能清理。
 *   · 队友请求超时用 AbortSignal.timeout，且必须认得 AbortSignal 是**构造器（function）**。
 *
 * 全程离线：不访问网络、不读写真实 DSH_HOME / 用户配置。
 * 用法：node tests/verify-interruption.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..', 'lib', 'client.js');
let code = fs.readFileSync(PLUGIN, 'utf8');
const marker = '\t\texports.apply = apply;';
assert.ok(code.includes(marker), 'client.js 的 exports.apply 标记找不到');
code = code.replace(marker,
	'\t\texports.__test = { StatusBar, segmentView, applyTotalFloor, applyTurnFloor, resolveUsageHold,'
	+ ' usageSnapshotHasReal, resolveMeterHold, meterView, subagentTimeoutSignal };\n' + marker);

/* ------------------------------------------------------------ React hooks 替身 */
let activeHooks = null;
function makeHooks() { return { values: [], deps: [], index: 0, pending: [] }; }
function withHooks(bucket, fn) {
	const prev = activeHooks;
	activeHooks = bucket;
	bucket.index = 0;
	bucket.pending = [];
	let out;
	try {
		out = fn();
	} finally {
		activeHooks = prev;
	}
	const queued = bucket.pending;
	bucket.pending = [];
	queued.forEach((one) => one());
	return out;
}
function hookSlot(init) {
	if (activeHooks === null) return { get: () => undefined, set: () => {} };
	const bucket = activeHooks;
	const at = bucket.index;
	bucket.index += 1;
	if (bucket.values.length <= at) bucket.values[at] = typeof init === 'function' ? init() : init;
	return {
		get: () => bucket.values[at],
		set: (value) => { bucket.values[at] = typeof value === 'function' ? value(bucket.values[at]) : value; }
	};
}
const reactStub = {
	createElement(type, props, ...children) {
		return {
			type: type,
			props: props === null || props === undefined ? {} : props,
			children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
		};
	},
	useState: (init) => { const slot = hookSlot(init); return [slot.get(), slot.set]; },
	/* 本文件只做渲染断言，不跑副作用；effect 只占一个稳定的 hook 槽位。 */
	useEffect: () => { hookSlot(undefined); },
	useLayoutEffect: () => { hookSlot(undefined); },
	useRef: (init) => hookSlot({ current: init === undefined ? null : init }).get(),
	useSyncExternalStore: (subscribe, snapshot) => { hookSlot(undefined); return snapshot(); },
	useCallback: (fn) => { hookSlot(undefined); return fn; },
	useMemo: (fn) => { hookSlot(undefined); return fn(); },
	Fragment: Symbol('Fragment')
};

/* ------------------------------------------------------------ 配置与 fetch 替身 */
const STORAGE_KEY = 'dsh.desktopStatusBar.v1';
const PRICE = {
	tiered: false, currency: 'CNY',
	peak: { input: 3, cacheRead: 1, cacheWrite: 0, output: 6 },
	offPeak: { input: 3, cacheRead: 1, cacheWrite: 0, output: 6 }
};
const FREE_PRICE = {
	tiered: false, currency: 'CNY',
	peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 },
	offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
};
const CONFIG = {
	version: 6, priceVersion: 999, priceConfigured: true, contextMeter: true,
	segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
	hidden: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'balance'],
	currency: 'CNY',
	models: { 'test-model': PRICE, 'free-model': FREE_PRICE },
	modelOrder: ['test-model', 'free-model'],
	relayPlatforms: {}, relayPlatformOrder: [], harmony: false,
	holidayDays: []
};
const store = new Map([[STORAGE_KEY, JSON.stringify(CONFIG)]]);
const fetchCalls = [];
function fakeFetch(url, options) {
	const opts = options === undefined || options === null ? {} : options;
	fetchCalls.push({ url: String(url), options: opts });
	return Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: false, reason: 'offline-test' }) });
}
const fakeWindow = {
	localStorage: {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => { store.set(k, v); },
		removeItem: (k) => { store.delete(k); }
	},
	fetch: fakeFetch,
	setInterval: () => 0, clearInterval: () => {},
	setTimeout: () => 0, clearTimeout: () => {},
	addEventListener: () => {}, removeEventListener: () => {},
	innerWidth: 1280, innerHeight: 800
};
const documentStub = {
	querySelector: () => null,
	querySelectorAll: () => [],
	createElement: () => ({ dataset: {}, style: {}, appendChild() {} }),
	head: { appendChild() {} },
	body: {},
	addEventListener: () => {}, removeEventListener: () => {}
};
const sandbox = {
	window: fakeWindow,
	document: documentStub,
	console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error,
	setTimeout: () => 0, clearTimeout: () => 0,
	AbortController: AbortController,
	AbortSignal: AbortSignal
};
sandbox.globalThis = sandbox;
fakeWindow.__ModuleLoader__ = { load: (entry) => { captured = entry; } };
let captured = null;

vm.createContext(sandbox);
vm.runInContext(code, sandbox, { filename: 'client.js' });
const api = captured.factory((name) => {
	if (name === 'react') return reactStub;
	throw new Error('unexpected require: ' + name);
}).__test;
assert.ok(api !== undefined, '__test export missing');

/* ------------------------------------------------------------ i18n 替身 */
const DICT = {
	f_cost: '总计 {symbol}{cost}', f_lastCost: '本轮 {symbol}{cost}',
	f_tokensTotal: '总计用量', f_tokensTurn: '本轮用量',
	f_tokensHit: '输入(命中缓存)', f_tokensMiss: '输入(未命中缓存)', f_tokensOut: '输出'
};
const t = (key, params) => {
	let out = DICT[key] === undefined ? '<' + key + '>' : DICT[key];
	if (params) out = out.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
	return out;
};

/* ------------------------------------------------------------ 工具 */
const textOf = (node) => {
	if (node === null || node === undefined || node === false) return '';
	if (typeof node === 'string' || typeof node === 'number') return String(node);
	if (Array.isArray(node)) return node.map(textOf).join('');
	return textOf(node.children);
};
const collectByClass = (node, cls) => {
	const out = [];
	(function walk(one) {
		if (one === null || one === undefined || typeof one !== 'object') return;
		if (Array.isArray(one)) { one.forEach(walk); return; }
		const className = one.props === undefined || one.props.className === undefined ? '' : String(one.props.className);
		if (className.split(/\s+/).indexOf(cls) !== -1) out.push(one);
		walk(one.children);
	})(node);
	return out;
};
const callOf = (input, output) => ({
	at: 1700000000000, provider: 'test', model: 'test-model',
	input: input || 0, cacheRead: 0, cacheWrite: 0, output: output || 0
});
const usageOf = (calls, turn, current) => ({
	models: { 'test-model': { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } },
	calls: calls, current: current === undefined ? null : current, last: null, turn: turn
});
const emptyUsage = (turn) => ({ models: {}, calls: [], current: null, last: null, turn: turn });
const totalHoldOf = () => ({
	sessionId: null, seen: new Map(), cost: 0, tokens: null,
	priced: false, subCostSettled: 0, debts: new Map(), feeFingerprint: ''
});

/* ============================================================ 一、有效字段判定 */
const CALL = callOf(1000000, 0);                       /* input 1M × ¥3 = ¥3 */
const VALID = usageOf([CALL], 1, { calls: [CALL] });
const ZERO_CALL = callOf(0, 0);
const ZERO_SNAPSHOT = usageOf([ZERO_CALL], 2, { calls: [ZERO_CALL] });
const modelsOnly = {
	models: { 'test-model': { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 } },
	calls: [], current: null, last: null, turn: 1
};

assert.strictEqual(api.usageSnapshotHasReal(undefined), false, '缺省投影 → 无效');
assert.strictEqual(api.usageSnapshotHasReal(null), false, 'null → 无效');
assert.strictEqual(api.usageSnapshotHasReal({ ok: false, reason: 'scan-failed' }), false, '错误投影 → 无效');
assert.strictEqual(api.usageSnapshotHasReal(emptyUsage(1)), false, '空快照 → 无效');
assert.strictEqual(api.usageSnapshotHasReal(ZERO_SNAPSHOT), false, '全 0 用量快照 → 无效');
assert.strictEqual(api.usageSnapshotHasReal(VALID), true, '真实 tokens → 有效（与金额无关）');
assert.strictEqual(api.usageSnapshotHasReal(modelsOnly), true, '老缓存只有 models 累计 → 也按有效字段认');
console.log('一 有效字段：缺省 / 错误 / 空 / 0 快照都无效；真实 tokens（含只有 models 的老缓存）有效');

/* ============================================================ 二、会话级用量兜底 */
let usageHold = { sessionId: null, usage: null };
let step = api.resolveUsageHold(usageHold, 's1', VALID);
assert.strictEqual(step.usage, VALID, '初次拿到有效投影 → 直接用');
usageHold = step.hold;
assert.strictEqual(usageHold.sessionId, 's1', 'hold 记下所属会话');
step = api.resolveUsageHold(usageHold, 's1', undefined);
assert.strictEqual(step.usage, VALID, '同会话缺省投影 → 沿用最后一次有效值');
step = api.resolveUsageHold(step.hold, 's1', ZERO_SNAPSHOT);
assert.strictEqual(step.usage, VALID, '同会话 0 / 空快照 → 不覆盖');
step = api.resolveUsageHold(step.hold, 's1', { ok: false, reason: 'error' });
assert.strictEqual(step.usage, VALID, '同会话错误投影 → 不覆盖');
const other = api.resolveUsageHold(step.hold, 's2', undefined);
assert.strictEqual(other.usage, null, '换到从未成功过的新会话 → 为空，不串旧会话');
assert.strictEqual(other.hold.sessionId, 's2', 'hold 归属切到新会话');
/* S2 回归：s1 → s2(undefined 空拍) → s2(旧对象 VALID) 不得采纳旧 usage */
assert.strictEqual(api.resolveUsageHold(other.hold, 's2', VALID).usage, null,
	'换会话中间夹 undefined 空拍后，下一拍迟到的旧对象仍不得被新会话采纳');
assert.strictEqual(api.resolveUsageHold(api.resolveUsageHold(other.hold, 's2', VALID).hold, 's2', VALID).usage, null,
	'空拍后的旧对象连续残留 → 仍保持为空');
const OTHER_VALID = usageOf([CALL], 2, { calls: [CALL] });
assert.strictEqual(api.resolveUsageHold(other.hold, 's2', OTHER_VALID).usage, OTHER_VALID,
	'空拍后新会话拿到自己的真实用量 → 用新的');
const staleSameObject = api.resolveUsageHold(step.hold, 's2', VALID);
assert.strictEqual(staleSameObject.usage, null, '换会话那一拍投影还是上一个会话的同一份对象 → 不拿它顶新会话');
assert.strictEqual(api.resolveUsageHold(staleSameObject.hold, 's2', VALID).usage, null,
	'同一份旧对象连续两拍都还在 → 仍保持为空（不会第二拍又串进来）');
assert.strictEqual(api.resolveUsageHold(staleSameObject.hold, 's1', VALID).usage, VALID,
	'切回原会话时，原来那份对象重新属于自己 → 允许恢复');
const otherValid = api.resolveUsageHold(other.hold, 's2', OTHER_VALID);
assert.strictEqual(otherValid.usage, OTHER_VALID, '新会话首次拿到真实用量 → 用自己的');
const back = api.resolveUsageHold(otherValid.hold, 's1', undefined);
assert.strictEqual(back.usage, null, '再切回旧会话（本次无有效投影）→ 也不从别的会话借值');
const backValid = api.resolveUsageHold(back.hold, 's1', VALID);
assert.strictEqual(backValid.usage, VALID, '旧会话重新拿到自身有效投影 → 恢复');
const unknownId = api.resolveUsageHold(backValid.hold, null, VALID);
assert.strictEqual(unknownId.usage, null, '会话身份未知（空白会话）→ 不拿别的会话的值顶');
console.log('二 usage hold：同会话缺省/错误/0 沿用；换会话从空开始；重新有真实投影才恢复');

/* ============================================================ 三、总计 / 本轮与明细 */
const baseSrc = (sessionUsage, sessionId) => ({
	usage: undefined,
	sessionUsage: sessionUsage,
	sessionModel: { provider: 'test', model: 'test-model' },
	subagent: null,
	currency: 'CNY', defaultCurrency: 'CNY', models: CONFIG.models,
	now: 1700000000000, magpieTier: null
});
const totalHold = totalHoldOf();
const totalSrc = (sessionUsage, sessionId) => Object.assign(baseSrc(sessionUsage, sessionId), {
	sessionId: sessionId, totalHold: totalHold
});
const total1 = api.segmentView('cost', totalSrc(VALID, 's1'), t);
assert.strictEqual(total1.text, '总计 ¥3.00', '总计先算出真实金额');
const totalTip1 = JSON.stringify(total1.tip);
const totalEmpty = api.segmentView('cost', totalSrc(undefined, 's1'), t);
assert.strictEqual(totalEmpty.text, total1.text, '同会话投影缺失：总计保持最后有效值');
assert.strictEqual(JSON.stringify(totalEmpty.tip), totalTip1, '同会话投影缺失：总计明细也保持');
const totalZero = api.segmentView('cost', totalSrc(ZERO_SNAPSHOT, 's1'), t);
assert.strictEqual(totalZero.text, total1.text, '同会话收到 0 快照：总计不被抹掉');
const totalOther = api.segmentView('cost', totalSrc(undefined, 's2'), t);
assert.strictEqual(totalOther.text, '总计 -', '换到从未成功的新会话：总计允许横杠');
const zeroOnlyHold = totalHoldOf();
const zeroOnlyTotal = api.segmentView('cost', Object.assign(baseSrc(ZERO_SNAPSHOT, 'zero-session'), { sessionId: 'zero-session', totalHold: zeroOnlyHold }), t);
assert.strictEqual(zeroOnlyTotal.text, '总计 -', '只有全 0 失败 attempt 的会话：总计仍是横杠（不算成功用量）');

/* 本轮：先有真实 current；随后下一轮 turn/start 把 current 搬进 last（current=null），
   本轮该保持最后有效值；真实新轮结果回来时替换，不能被旧值锁高。 */
const turnHold = { sessionId: null, turnKey: null, value: 0, lastTurn: null };
const turnSrc = (sessionUsage, sessionId) => Object.assign(baseSrc(sessionUsage, sessionId), {
	running: false, partial: null, runningCalls: [],
	turnUsage: null, turnUsageTurn: null, currentTurn: sessionUsage !== null && sessionUsage !== undefined ? sessionUsage.turn : null,
	sessionId: sessionId, lastCostTurn: sessionUsage !== null && sessionUsage !== undefined ? sessionUsage.turn : null,
	lastCostHold: turnHold, lastAgentError: null
});
const turn1 = api.segmentView('lastCost', turnSrc(VALID, 's1'), t);
assert.strictEqual(turn1.text, '本轮 ¥3.00', '本轮先显示真实金额');
const turnTip1 = JSON.stringify(turn1.tip);
const turn2Usage = {
	models: VALID.models, calls: [CALL], current: null, turn: 2,
	last: { provider: 'test', model: 'test-model', time: 1700000000000, input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0, calls: [CALL] }
};
const turn2 = api.segmentView('lastCost', turnSrc(turn2Usage, 's1'), t);
assert.strictEqual(turn2.text, '本轮 ¥3.00', '下一轮暂无有效用量：本轮保持最后有效值');
assert.strictEqual(JSON.stringify(turn2.tip), turnTip1, '下一轮暂无有效用量：本轮明细也保持');
const NEW_CALL = callOf(100000, 0);                    /* 0.1M × ¥3 = ¥0.30（低于上一轮） */
const turn2Real = {
	models: VALID.models, calls: [CALL, NEW_CALL], current: { calls: [NEW_CALL] }, last: turn2Usage.last, turn: 2
};
const turn2RealView = api.segmentView('lastCost', turnSrc(turn2Real, 's1'), t);
assert.strictEqual(turn2RealView.text, '本轮 ¥0.30', '正常新轮有真实结果 → 替换为更低的新值（不永久锁高）');
const totalAfterNew = api.segmentView('cost', totalSrc(turn2Real, 's1'), t);
assert.strictEqual(totalAfterNew.text, '总计 ¥3.30', '总计按新增调用累计（¥3 + ¥0.30）');

const zeroTurnHold = { sessionId: null, turnKey: null, value: 0, lastTurn: null };
const freeCall = { at: 1700000000000, provider: 'test', model: 'free-model', input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 };
const freeUsage = { models: { 'free-model': { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 } }, calls: [freeCall], current: { calls: [freeCall] }, last: null, turn: 1 };
const freeTotalHold = totalHoldOf();
const freeTotal = api.segmentView('cost', Object.assign(baseSrc(freeUsage, 's1'), { sessionId: 's1', totalHold: freeTotalHold }), t);
assert.strictEqual(freeTotal.text, '总计 ¥0.00', '合法零价（真实 tokens、单价 0）显示 ¥0.00，不能当没数据给横杠');
const freeTurn = api.segmentView('lastCost', Object.assign(turnSrc(freeUsage, 's1'), { lastCostHold: zeroTurnHold, sessionModel: { provider: 'test', model: 'free-model' } }), t);
assert.strictEqual(freeTurn.text, '本轮 ¥0.00', '合法零价的本轮同样显示 ¥0.00');
const zeroOnlyTurnHold = { sessionId: null, turnKey: null, value: 0, lastTurn: null };
const zeroOnlyTurn = api.segmentView('lastCost', Object.assign(turnSrc(ZERO_SNAPSHOT, 'zero-session'), { lastCostHold: zeroOnlyTurnHold }), t);
assert.strictEqual(zeroOnlyTurn.text, '本轮 -', '只有全 0 失败 attempt 的新会话：本轮是横杠');
console.log('三 总计/本轮：投影缺失与 0 快照保持最后有效值 · 新轮真实结果替换（¥3.00→¥0.30）· 合法零价 ¥0.00');

/* ============================================================ 四、上下文圆环保留 */
const mvA = { percent: 62, used: '620,000', window: '1M', rows: [], segments: [], compact: null };
let meter = api.resolveMeterHold({ sessionId: null, view: null }, 's1', mvA);
assert.strictEqual(meter.view, mvA, '圆环首次有效值');
const heldMeter = api.resolveMeterHold(meter.hold, 's1', null);
assert.strictEqual(heldMeter.view, mvA, '同会话 pressure 缺失 → 圆环沿用最后有效值');
const zeroMeter = { percent: 0, used: '0', window: '1M', rows: [], segments: [], compact: null };
assert.strictEqual(api.resolveMeterHold(meter.hold, 's1', zeroMeter).view, mvA, '同会话 0 快照 → 不抹圆环');
const mvLower = { percent: 20, used: '200,000', window: '1M', rows: [], segments: [], compact: null };
assert.strictEqual(api.resolveMeterHold(meter.hold, 's1', mvLower).view, mvLower, '正常上下文变小（如压缩）→ 真实值替换，不锁高');
assert.strictEqual(api.resolveMeterHold(meter.hold, 's2', null).view, null, '换会话且无有效值 → 空环，不串旧会话');
const meterRaw = { projectedTokens: 620000, contextWindow: 1000000 };
const meterWithRaw = api.resolveMeterHold({ sessionId: null, view: null, raw: null }, 's1', mvA, meterRaw);
const staleMeter = api.resolveMeterHold(meterWithRaw.hold, 's2', mvA, meterRaw);
assert.strictEqual(staleMeter.view, null,
	'换会话那一拍仍是上一会话的同一份 pressure 对象 → 空环，不串旧会话');
assert.strictEqual(api.resolveMeterHold(staleMeter.hold, 's2', mvA, meterRaw).view, null,
	'同一份旧 pressure 对象连续两拍都还在 → 仍为空环');
assert.strictEqual(api.resolveMeterHold(staleMeter.hold, 's1', mvA, meterRaw).view, mvA,
	'切回原会话时，原 pressure 对象重新属于自己 → 允许恢复');
console.log('四 圆环 hold：缺 pressure / 0 快照沿用；真实更小值替换；换会话不串');
/* 3.1.3 冷启动 breakdown 兜底：suspect 且无 held/remount 时第 6 参 recovered 生效；held/remount 仍优先。 */
const recoveredView = api.meterView(
	{ projectedTokens: 94039, contextWindow: 272000 },
	{ systemTokens: 6163, toolsTokens: 10656, messageTokens: 77220 }, null, t);
assert.strictEqual(recoveredView.percent, 35, 'recovered view：breakdown 三项和 94,039 / 272K → 35%');
const suspectView = api.meterView(
	{ projectedTokens: 20, contextWindow: 272000 },
	{ systemTokens: 6163, toolsTokens: 10656, messageTokens: 77220 }, null, t);
const noPrevHold = { sessionId: null, view: null, raw: null };
assert.strictEqual(api.resolveMeterHold(noPrevHold, 's1', suspectView, null, null, recoveredView).view, recoveredView,
	'6 参：suspect 且无 held/remount → 用 recovered 兜底');
assert.strictEqual(api.resolveMeterHold(noPrevHold, 's1', suspectView, null, null, undefined).view, null,
	'第 6 参 undefined 不被当作有效 view（旧调用不受影响）');
assert.strictEqual(api.resolveMeterHold(noPrevHold, 's1', suspectView, null, null).view, null,
	'旧 5 参调用仍回 null（兼容）');
assert.strictEqual(api.resolveMeterHold(meter.hold, 's1', suspectView, null, null, recoveredView).view, mvA,
	'held 优先：有 held 时仍用 62%，不用 recovered');
assert.strictEqual(api.resolveMeterHold(noPrevHold, 's1', suspectView, null, mvA, recoveredView).view, mvA,
	'remount 优先：有 remount 时仍用 62%，不用 recovered');
assert.strictEqual(api.resolveMeterHold(noPrevHold, 's1', suspectView, null, null, suspectView).view, null,
	'recovered 自身可疑时不采用');
console.log('四b 冷启动 breakdown 兜底：6 参 recovered 生效；held/remount 仍优先；旧调用兼容');

/* ============================================================ 五、真实 StatusBar 渲染回归 */
const callA = callOf(1000000, 0);
const usageA = {
	models: { 'test-model': { input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 } },
	calls: [callA], current: { calls: [callA] }, last: null, turn: 1
};
const pressureA = { projectedTokens: 620000, contextWindow: 1000000 };
const sessionState = { running: false, partial: null, runningCalls: [], lastAgentError: null, pendingApprovals: [] };
let projections = {
	desktopStatusbarUsage: usageA,
	tokenUsage: { uncachedInputTokens: 1000000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
	desktopStatusbarModel: { provider: 'test', model: 'test-model' },
	contextPressure: pressureA,
	contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }
};
let barSessionId = 's1';
const barProps = () => ({
	t: t,
	useProjection: (name) => projections[name],
	useSession: () => sessionState,
	useSessions: () => undefined,
	useChat: () => ({ timeline: undefined }),
	sessionId: barSessionId
});
const barHooks = makeHooks();
const renderBar = () => withHooks(barHooks, () => api.StatusBar(barProps()));
const barText = (tree) => textOf(tree);
const barRingPercent = (tree) => {
	const nodes = collectByClass(tree, 'dsb-ring-percent');
	return nodes.length === 0 ? null : textOf(nodes[0]);
};
const rendered1 = renderBar();
const text1 = barText(rendered1);
assert.ok(text1.includes('总计 ¥3.00'), 'StatusBar 初次渲染应有总计 ¥3.00，实际：' + text1);
assert.ok(text1.includes('本轮 ¥3.00'), 'StatusBar 初次渲染应有本轮 ¥3.00');
assert.strictEqual(barRingPercent(rendered1), '62', 'StatusBar 初次渲染圆环数字 62');

/* 模拟异常中断：usage 投影、tokenUsage、contextPressure 同时缺失（Host 重置/错误拍） */
projections = { desktopStatusbarUsage: undefined, tokenUsage: undefined, desktopStatusbarModel: projections.desktopStatusbarModel, contextPressure: undefined, contextBreakdown: undefined };
const rendered2 = renderBar();
const text2 = barText(rendered2);
assert.ok(text2.includes('总计 ¥3.00'), '中断拍：总计保持最后有效值，实际：' + text2);
assert.ok(text2.includes('本轮 ¥3.00'), '中断拍：本轮保持最后有效值，实际：' + text2);
assert.strictEqual(barRingPercent(rendered2), '62', '中断拍：圆环保持最后有效值 62');

/* Host 把失败拍报成 0 / 空快照（而不是缺失）：同样不能抹掉显示 */
projections = {
	desktopStatusbarUsage: emptyUsage(2),
	tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
	desktopStatusbarModel: { provider: 'test', model: 'test-model' },
	contextPressure: { projectedTokens: 0, contextWindow: 1000000 },
	contextBreakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 }
};
const rendered2b = renderBar();
const text2b = barText(rendered2b);
assert.ok(text2b.includes('总计 ¥3.00'), '0 / 空快照：总计保持最后有效值，实际：' + text2b);
assert.ok(text2b.includes('本轮 ¥3.00'), '0 / 空快照：本轮保持最后有效值，实际：' + text2b);
assert.strictEqual(barRingPercent(rendered2b), '62', '0 / 空快照：圆环保持最后有效值 62');

/* 3.1.2 实机：额度耗尽后 Host 回退快照把占用报成 20/272K，但分项合计 94,039（约 94K）。
   20 远小于分项合计（<50%）⇒ 视为失败回退快照，圆环保持旧值 62，不显示 0%。 */
projections = {
	desktopStatusbarUsage: emptyUsage(3),
	tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
	desktopStatusbarModel: { provider: 'test', model: 'test-model' },
	contextPressure: { projectedTokens: 20, contextWindow: 272000 },
	contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 84839 }
};
const rendered2c = renderBar();
const text2c = barText(rendered2c);
assert.strictEqual(barRingPercent(rendered2c), '62', '失败回退快照 20/272K（分项 94,039）不覆盖圆环旧值 62');
assert.ok(text2c.includes('总计 ¥3.00'), '失败回退快照拍：总计仍保持 ¥3.00，实际：' + text2c);
/* 没有分项时 used=0 仍按失败快照保留旧值 */
projections = {
	desktopStatusbarUsage: emptyUsage(4),
	tokenUsage: { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
	desktopStatusbarModel: { provider: 'test', model: 'test-model' },
	contextPressure: { projectedTokens: 0, contextWindow: 1000000 },
	contextBreakdown: undefined
};
const rendered2d = renderBar();
assert.strictEqual(barRingPercent(rendered2d), '62', '没有分项时 used=0 仍保留旧圆环 62');

/* 换到从未成功过的新会话：同一个组件、不重新挂载 */
barSessionId = 's2';
/* 投影晚一拍才会换：这里故意继续给 s1 的同一份 usage 对象，验证不会被当成 s2 的有效值 */
projections = { desktopStatusbarUsage: usageA, tokenUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined };
const rendered3 = renderBar();
const text3 = barText(rendered3);
assert.ok(text3.includes('总计 -'), '新会话没有任何成功用量：总计横杠，实际：' + text3);
assert.ok(text3.includes('本轮 -'), '新会话没有任何成功用量：本轮横杠，实际：' + text3);
assert.strictEqual(barRingPercent(rendered3), null, '新会话没有上下文：圆环为空（不串旧会话）');
const rendered3b = renderBar();
const text3b = barText(rendered3b);
assert.ok(text3b.includes('总计 -') && text3b.includes('本轮 -'), '旧投影连续残留两拍：仍不能串入新会话，实际：' + text3b);
assert.strictEqual(barRingPercent(rendered3b), null, '旧圆环投影连续残留两拍：仍为空环');

/* 初次挂载的空白会话（从未成功用量）：允许为空 */
const blankHooks = makeHooks();
const blankTree = withHooks(blankHooks, () => api.StatusBar({
	t: t,
	useProjection: () => undefined,
	useSession: () => sessionState,
	useSessions: () => undefined,
	useChat: () => ({ timeline: undefined }),
	sessionId: 'blank-session'
}));
const blankText = barText(blankTree);
assert.ok(blankText.includes('总计 -'), '初次空白会话：总计横杠，实际：' + blankText);
assert.ok(blankText.includes('本轮 -'), '初次空白会话：本轮横杠，实际：' + blankText);
assert.strictEqual(barRingPercent(blankTree), null, '初次空白会话：空环');

/* 回到 s1，正常新轮真实结果：证明 hold 不是永久的高水位 */
barSessionId = 's1';
const callB = callOf(100000, 0);
const usageB = {
	models: { 'test-model': { input: 1100000, cacheRead: 0, cacheWrite: 0, output: 0 } },
	calls: [callA, callB], current: { calls: [callB] }, last: null, turn: 2
};
projections = {
	desktopStatusbarUsage: usageB,
	tokenUsage: { uncachedInputTokens: 1100000, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
	desktopStatusbarModel: { provider: 'test', model: 'test-model' },
	contextPressure: { projectedTokens: 200000, contextWindow: 1000000 },
	contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }
};
const rendered4 = renderBar();
const text4 = barText(rendered4);
assert.ok(text4.includes('总计 ¥3.30'), '真实新结果：总计 ¥3.30，实际：' + text4);
assert.ok(text4.includes('本轮 ¥0.30'), '真实新结果：本轮替换为 ¥0.30（不锁高），实际：' + text4);
assert.strictEqual(barRingPercent(rendered4), '20', '真实上下文 20% 替换旧 62%');
/* 真实压缩到 20%（used 200,000 与分项合计 190,200 一致）之后，再来同样的失败回退快照仍保留 20%。 */
projections = Object.assign({}, projections, {
	contextPressure: { projectedTokens: 20, contextWindow: 272000 },
	contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 84839 }
});
const rendered4b = renderBar();
assert.strictEqual(barRingPercent(rendered4b), '20', '真实压缩到 20% 后失败回退快照 20/272K 仍保留 20%');
console.log('五 StatusBar 实渲染：首次 ¥3.00/¥3.00/62% → 中断保持 → 新会话横杠+空环 → 新结果 ¥3.30/¥0.30/20%');

/* ============================================================ 六、超时信号与请求清理 */
let sawTimeout = null;
const RealAbortSignal = AbortSignal;
function FactorySignal() {}
FactorySignal.timeout = (ms) => { sawTimeout = ms; return { timeout: ms }; };
sandbox.AbortSignal = FactorySignal;
assert.deepStrictEqual(api.subagentTimeoutSignal(20000), { timeout: 20000 }, 'AbortSignal 是 function（构造器）时必须走 AbortSignal.timeout');
assert.strictEqual(sawTimeout, 20000, '超时参数原样传给 AbortSignal.timeout');
sandbox.AbortSignal = { timeout: () => ({ wrong: true }) };
assert.strictEqual(api.subagentTimeoutSignal(20000), undefined, 'AbortSignal 只是普通对象（非构造器）时不冒充 timeout');
sandbox.AbortSignal = RealAbortSignal;
const source = fs.readFileSync(PLUGIN, 'utf8');
assert.ok(source.includes('typeof AbortSignal !== "function"'), '源码必须按构造器（function）判定 AbortSignal');
assert.ok(source.includes('.abort()'), '队友 / 余额等过期请求要有 abort 清理');
assert.ok(source.includes('setSubagentTiers(SUBAGENT_TIERS_EMPTY)'), '换会话时必须清掉上一会话的队友分层状态');
assert.ok(source.includes('[wantsBalance, balanceProvider, balanceModel, balanceRelay, devActive, devState.round, devBalanceCount, sessionId]'),
	'余额轮询依赖必须带 sessionId（否则换会话后仍轮询旧会话）');
console.log('六 超时与隔离：AbortSignal 构造器类型判定正确 · 过期请求可 abort · 队友分层换会话清空 · 余额轮询跟随会话');

console.log('');
console.log('INTERRUPTION CHECKS PASSED');
