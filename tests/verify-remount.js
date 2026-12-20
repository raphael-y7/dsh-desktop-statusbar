/**
 * task-30 同会话卸载/重挂载保留最后有效显示值（3.1.1 增量回归）。
 *
 * 覆盖：
 *  - 同会话卸载后宿主暂时无投影：本轮 / 总计 / 圆环按 sessionId 回放；
 *  - A→B→A：B 从未成功仍为空，回 A 恢复；
 *  - 间歇缺投影 + 正常低值与零价替换（不能被缓存钉死）；
 *  - 只有 last、没有 calls 时：本轮用 last，总计保留已有缓存；
 *  - 跨币种：重挂载后金额与符号都保持原币种；
 *  - sessionStorage 只写数值、有界、非每帧写；
 *  - 正常场景 UI 与 3.1.0 基线的已知预期值一致（不依赖包外 base-client.js）。
 *
 * 全程离线：不访问网络、不读写真实 DSH_HOME。
 * Run: node tests/verify-remount.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const CLIENT = path.join(__dirname, '..', 'lib', 'client.js');
const STORAGE_KEY = 'dsh.desktopStatusBar.v1';
const REMOUNT_KEY = 'dsh.desktopStatusBar.remount.v1';

const MODELS = {
	'cny-model': { tiered: false, currency: 'CNY', peak: { input: 7, cacheRead: 1, cacheWrite: 1, output: 14 }, offPeak: { input: 7, cacheRead: 1, cacheWrite: 1, output: 14 } },
	'usd-model': { tiered: false, currency: 'USD', peak: { input: 2, cacheRead: 0.5, cacheWrite: 0.5, output: 4 }, offPeak: { input: 2, cacheRead: 0.5, cacheWrite: 0.5, output: 4 } },
	'free-model': { tiered: false, currency: 'CNY', peak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }, offPeak: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }
};
const CONFIG = {
	version: 6, priceVersion: 999, priceConfigured: true, contextMeter: true,
	segments: ['lastCost', 'cost'],
	hidden: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'balance'],
	currency: 'CNY', models: MODELS, modelOrder: Object.keys(MODELS),
	relayPlatforms: {}, relayPlatformOrder: [], harmony: false, holidayDays: []
};

function makeHooks() { return { values: [], deps: [], index: 0, pending: [] }; }
let activeHooks = null;
function withHooks(bucket, fn) {
	const prev = activeHooks;
	activeHooks = bucket;
	bucket.index = 0;
	bucket.pending = [];
	let out;
	try { out = fn(); } finally { activeHooks = prev; }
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
	return { get: () => bucket.values[at], set: (value) => { bucket.values[at] = typeof value === 'function' ? value(bucket.values[at]) : value; } };
}
const reactStub = {
	createElement(type, props, ...children) { return { type: type, props: props === null || props === undefined ? {} : props, children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false) }; },
	useState: (init) => { const slot = hookSlot(init); return [slot.get(), slot.set]; },
	useEffect: () => { hookSlot(undefined); },
	useLayoutEffect: () => { hookSlot(undefined); },
	useRef: (init) => hookSlot({ current: init === undefined ? null : init }).get(),
	useSyncExternalStore: (subscribe, snapshot) => { hookSlot(undefined); return snapshot(); },
	useCallback: (fn) => { hookSlot(undefined); return fn; },
	useMemo: (fn) => { hookSlot(undefined); return fn(); },
	Fragment: Symbol('Fragment')
};

function loadClient(clientPath, options) {
	const opts = options || {};
	let code = fs.readFileSync(clientPath, 'utf8');
	const marker = '\t\texports.apply = apply;';
	assert.ok(code.includes(marker), clientPath + ' 的 exports.apply 标记找不到');
	code = code.replace(marker, '\t\texports.__test = { StatusBar, segmentView, setConfig, REFERENCE_RATE };\n' + marker);
	const local = new Map([[STORAGE_KEY, JSON.stringify(CONFIG)]]);
	const storage = opts.storage || {
		map: new Map(), writes: 0,
		getItem: (k) => (storage.map.has(k) ? storage.map.get(k) : null),
		setItem: (k, v) => { storage.writes += 1; storage.map.set(k, String(v)); },
		removeItem: (k) => { storage.map.delete(k); }
	};
	const fakeWindow = {
		localStorage: {
			getItem: (k) => (local.has(k) ? local.get(k) : null),
			setItem: (k, v) => { local.set(k, v); },
			removeItem: (k) => { local.delete(k); }
		},
		fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ ok: false, reason: 'offline-test' }) }),
		setInterval: () => 0, clearInterval: () => {},
		setTimeout: () => 0, clearTimeout: () => {},
		addEventListener: () => {}, removeEventListener: () => {},
		innerWidth: 1280, innerHeight: 800
	};
	if (opts.sessionStorage !== false) fakeWindow.sessionStorage = storage;
	const documentStub = {
		querySelector: () => null, querySelectorAll: () => [],
		createElement: () => ({ dataset: {}, style: {}, appendChild() {} }),
		head: { appendChild() {} }, body: {},
		addEventListener: () => {}, removeEventListener: () => {}
	};
	const sandbox = {
		window: fakeWindow, document: documentStub,
		console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error,
		setTimeout: () => 0, clearTimeout: () => 0,
		AbortController: AbortController, AbortSignal: AbortSignal
	};
	sandbox.globalThis = sandbox;
	let captured = null;
	fakeWindow.__ModuleLoader__ = { load: (entry) => { captured = entry; } };
	vm.createContext(sandbox);
	vm.runInContext(code, sandbox, { filename: path.basename(clientPath) });
	const api = captured.factory((name) => {
		if (name === 'react') return reactStub;
		throw new Error('unexpected require: ' + name);
	}).__test;
	api.setConfig({ models: MODELS, currency: 'CNY' });
	return { api: api, storage: storage };
}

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
const ringPercent = (tree) => {
	const nodes = collectByClass(tree, 'dsb-ring-percent');
	return nodes.length === 0 ? null : textOf(nodes[0]);
};
const callOf = (model, input, at) => ({ at: at, provider: 'official', model: model, input: input, cacheRead: 0, cacheWrite: 0, output: 0 });
function usageOf(calls, currentCalls, lastCalls, turn) {
	const models = {};
	calls.forEach((one) => {
		if (models[one.model] === undefined) models[one.model] = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
		models[one.model].input += one.input || 0;
		models[one.model].cacheRead += one.cacheRead || 0;
		models[one.model].cacheWrite += one.cacheWrite || 0;
		models[one.model].output += one.output || 0;
	});
	const win = (list) => (list === null || list === undefined ? null : { calls: list });
	return { models: models, calls: calls, current: win(currentCalls), last: win(lastCalls), turn: turn };
}
const pressureOf = (used, windowSize) => ({ projectedTokens: used, contextWindow: windowSize });
const sessionState = { running: false, partial: null, runningCalls: [], lastAgentError: null, pendingApprovals: [] };
const chatState = { timeline: undefined, partial: null, runningCalls: [] };
const sessionHook = (selector) => (typeof selector === 'function' ? selector(sessionState) : sessionState);
const chatHook = (selector) => (typeof selector === 'function' ? selector(chatState) : chatState);

function makeBar(api, projections, sessionId, hooks) {
	const bucket = hooks || makeHooks();
	let current = projections;
	const props = () => ({
		t: t, useProjection: (name) => current[name], useSession: sessionHook,
		useSessions: () => undefined, useChat: chatHook, sessionId: sessionId
	});
	return {
		render: () => withHooks(bucket, () => api.StatusBar(props())),
		update: (next) => { current = next; },
		remount: () => withHooks(makeHooks(), () => api.StatusBar(props()))
	};
}
let checks = 0;
function ok(cond, message) { assert.ok(cond, message); checks += 1; }
function eq(actual, expected, message) { assert.strictEqual(actual, expected, message); checks += 1; }
function has(text, part, message) { ok(text.includes(part), message + '（实际：' + text + '）'); }
function lacks(text, part, message) { ok(text.indexOf(part) === -1, message + '（实际：' + text + '）'); }

const loaded = loadClient(CLIENT);
const api = loaded.api;
const storage = loaded.storage;
const callA = callOf('cny-model', 1000000, 1700000000000);
const usageA = usageOf([callA], [callA], null, 1);
const projA = {
	desktopStatusbarUsage: usageA,
	desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
	contextPressure: pressureOf(620000, 1000000),
	contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }
};

/* ================================================================ 一、同会话卸载重挂载 */
{
	const bar = makeBar(api, projA, 's1');
	let tree = bar.render();
	let text = textOf(tree);
	has(text, '本轮 ¥7.00', 'A1 初始本轮');
	has(text, '总计 ¥7.00', 'A1 初始总计');
	eq(ringPercent(tree), '62', 'A1 初始圆环');
	const writesAfterFirst = storage.writes;
	for (let i = 0; i < 5; i += 1) bar.render();
	eq(storage.writes, writesAfterFirst, 'A2 同值连续渲染不重复写 sessionStorage');
	tree = bar.remount();
	text = textOf(tree);
	has(text, '本轮 ¥7.00', 'A3 同会话卸载重挂载（宿主无投影）保持本轮');
	has(text, '总计 ¥7.00', 'A3 同会话卸载重挂载保持总计');
	eq(ringPercent(tree), '62', 'A3 同会话卸载重挂载保持圆环');
	const raw = storage.map.get(REMOUNT_KEY) || '';
	ok(raw.includes('"sessions"') && raw.includes('"s1"'), 'A4 sessionStorage 保存会话键');
	ok(raw.includes('"calls"') === false && raw.includes('"messages"') === false && raw.includes('"content"') === false
		&& raw.includes('"apiKey"') === false && raw.includes('"authorization"') === false, 'A5 不持久化调用记录/对话/凭据');
	const reloaded = loadClient(CLIENT, { storage: storage });
	text = textOf(makeBar(reloaded.api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 's1').remount());
	has(text, '本轮 ¥7.00', 'A6 同一份 sessionStorage（模拟页面重载）恢复本轮');
	has(text, '总计 ¥7.00', 'A6 同一份 sessionStorage（模拟页面重载）恢复总计');
	console.log('一 同会话卸载重挂载：本轮/总计/圆环保持，写入有界且不每帧');
}

/* ================================================================ 二、A→B→A */
{
	const blank = () => makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 's2').remount();
	let text = textOf(blank());
	has(text, '本轮 -', 'B1 从未成功的新会话本轮为空');
	has(text, '总计 -', 'B1 从未成功的新会话总计为空');
	eq(ringPercent(blank()), null, 'B1 从未成功的新会话圆环为空');
	text = textOf(makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 's1').remount());
	has(text, '本轮 ¥7.00', 'B2 A→B→A 回到 A 恢复本轮');
	has(text, '总计 ¥7.00', 'B2 回到 A 恢复总计');
	eq(ringPercent(makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 's1').remount()), '62', 'B2 回到 A 恢复圆环');
	console.log('二 A→B→A：新会话仍为空，回 A 恢复');
}

/* ================================================================ 三、间歇缺投影 + 正常低值替换 */
{
	const bar = makeBar(api, projA, 's1');
	bar.render();
	bar.update({ desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined });
	let text = textOf(bar.render());
	has(text, '本轮 ¥7.00', 'C1 同组件间歇缺投影保持本轮');
	const lowCall = callOf('cny-model', 100000, 1700000600000);
	const lowUsage = usageOf([callA, lowCall], [lowCall], null, 2);
	bar.update({
		desktopStatusbarUsage: lowUsage,
		desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
		contextPressure: pressureOf(200000, 1000000),
		contextBreakdown: { systemTokens: 1000, toolsTokens: 2000, messageTokens: 50000 }
	});
	text = textOf(bar.render());
	has(text, '本轮 ¥0.70', 'C2 正常低值替换为本轮 ¥0.70');
	has(text, '总计 ¥7.70', 'C2 正常低值下总计累计 ¥7.70');
	bar.update({ desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined });
	text = textOf(bar.render());
	has(text, '本轮 ¥0.70', 'C3 低值之后再次缺投影仍保持 ¥0.70');
	text = textOf(makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 's1').remount());
	has(text, '本轮 ¥0.70', 'C4 卸载重挂载保留替换后的低值');
	/* 先重挂载回放旧高值，再收到真实低值：不能让回放值变成粘性下限 */
	const seedHigh = makeBar(api, projA, 's-low');
	seedHigh.render();
	const freshLow = makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 's-low');
	has(textOf(freshLow.render()), '本轮 ¥7.00', 'C5 重挂载先回放旧高值');
	freshLow.update({
		desktopStatusbarUsage: lowUsage,
		desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
		contextPressure: pressureOf(200000, 1000000),
		contextBreakdown: { systemTokens: 1000, toolsTokens: 2000, messageTokens: 50000 }
	});
	has(textOf(freshLow.render()), '本轮 ¥0.70', 'C6 重挂载后真实低值仍能替换旧高值');
	console.log('三 间歇缺投影：低值正常替换，重挂载保留替换后值');
}

/* ================================================================ 三b、失败回退上下文快照（3.1.2） */
{
	const badProj = {
		desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined,
		contextPressure: { projectedTokens: 20, contextWindow: 272000 },
		contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 84839 }
	};
	/* 同会话组件有 held：失败快照不覆盖 62% */
	const heldBar = makeBar(api, projA, 'bad-held');
	eq(ringPercent(heldBar.render()), '62', 'H1 初始有效圆环 62%');
	heldBar.update(badProj);
	eq(ringPercent(heldBar.render()), '62', 'H2 同会话收到 20/272K（分项 94,039）失败快照仍保持 62%');
	/* 卸载重挂载（组件内 held 已丢）收到同一失败快照：用 remount 缓存兜底 62% */
	eq(ringPercent(makeBar(api, badProj, 'bad-held').remount()), '62',
		'H3 重挂载无 held、只有 remount 缓存 → 失败快照仍显示缓存 62%');
	/* 失败快照不能把 remount 缓存里的有效快照覆盖掉 */
	eq(ringPercent(makeBar(api, {
		desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined,
		contextPressure: undefined, contextBreakdown: undefined
	}, 'bad-held').remount()), '62', 'H4 失败快照不污染 remount 缓存，再次重挂载仍 62%');
	/* 正常压缩（200,000 与分项 190,200 一致）仍替换并写入 remount 缓存 */
	const compressBar = makeBar(api, projA, 'compress');
	eq(ringPercent(compressBar.render()), '62', 'H5 压缩前 62%');
	compressBar.update({
		desktopStatusbarUsage: projA.desktopStatusbarUsage,
		desktopStatusbarModel: projA.desktopStatusbarModel,
		contextPressure: pressureOf(200000, 1000000),
		contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 }
	});
	eq(ringPercent(compressBar.render()), '20', 'H6 真实压缩 200,000/分项 190,200 正常替换为 20%');
	eq(ringPercent(makeBar(api, {
		desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined,
		contextPressure: undefined, contextBreakdown: undefined
	}, 'compress').remount()), '20', 'H7 压缩后的 20% 写入 remount 缓存');
	/* 新会话无缓存收到失败快照：不串旧会话缓存，也不显示 0% */
	eq(ringPercent(makeBar(api, badProj, 'bad-new').remount()), null,
		'H8 新会话无缓存收到失败快照 → 空环（不串旧会话 62%，也不显示 0%）');
	console.log('三b 失败回退上下文快照：同会话 held 保留 · 重挂载 remount 缓存兜底 · 不污染缓存 · 真实压缩替换 · 新会话不串');
}

/* ================================================================ 三c、冷启动上下文圆环恢复（3.1.3） */
{
	const coldUsage = usageOf([callA], [callA], null, 1);
	const coldProj = {
		desktopStatusbarUsage: coldUsage,
		desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
		contextPressure: { projectedTokens: 20, contextWindow: 272000 },
		contextBreakdown: { systemTokens: 6163, toolsTokens: 10656, messageTokens: 77220 },
		desktopStatusbarCapacity: { contextWindow: 272000, maxOutputTokens: null }
	};
	eq(ringPercent(makeBar(api, coldProj, 'cold-1').render()), '35', 'C1 冷启动可疑快照 + 有成功历史 → breakdown 三项和 35%');
	eq(ringPercent(makeBar(api, coldProj, 'cold-1').render()), '35', 'C2 再渲染一次仍 35%');
	const noRealUsage = Object.assign({}, coldProj, { desktopStatusbarUsage: usageOf([], [], null, 1) });
	eq(ringPercent(makeBar(api, noRealUsage, 'cold-nousage').render()), null, 'C3 usageSnapshotHasReal 门：无成功用量 → 空环');
	eq(ringPercent(makeBar(api, Object.assign({}, coldProj, { contextBreakdown: undefined }), 'cold-nobreak').render()), '0', 'C4 无 breakdown → 不触发 35% 兜底（原 0% 快照仍走 fresh）');
	eq(ringPercent(makeBar(api, Object.assign({}, coldProj, { contextBreakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } }), 'cold-zerobreak').render()), '0', 'C5 breakdown 全 0 → 不触发 35% 兜底（原 0% 快照仍走 fresh）');
	const coldCached = JSON.parse(storage.map.get(REMOUNT_KEY) || '{"sessions":{}}').sessions['cold-1'];
	eq(coldCached === undefined ? undefined : coldCached.meter, undefined, 'C6 fallback 不写 remount 缓存（写入条件未改）');
	eq(ringPercent(makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 'cold-1').remount()), null, 'C6 重挂载无投影 → 空环');
	const coldHeld = makeBar(api, projA, 'cold-held');
	eq(ringPercent(coldHeld.render()), '62', 'C7 有 held 时先显示 62%');
	coldHeld.update(coldProj);
	eq(ringPercent(coldHeld.render()), '62', 'C7 held 优先：有同会话 held 62% 不被 breakdown 35% 抢');
	makeBar(api, projA, 'cold-rem').render();
	eq(ringPercent(makeBar(api, coldProj, 'cold-rem').remount()), '62', 'C8 remount 优先：缓存 62% 不被 breakdown 35% 抢');
	/* 3.1.3 S2：pressure.contextWindow 无效（0/负/NaN/Infinity）时不能遮蔽有效的 capacity.contextWindow */
	[0, -1, NaN, Infinity].forEach((badWindow, index) => {
		const projBadWindow = Object.assign({}, coldProj, {
			contextPressure: { projectedTokens: 20, contextWindow: badWindow }
		});
		eq(ringPercent(makeBar(api, projBadWindow, 'cold-bad-window-' + index).render()), '35',
			'C9 pressure.contextWindow=' + String(badWindow) + ' 无效 → 回退 capacity.contextWindow 得 35%');
	});
	console.log('三c 冷启动上下文圆环恢复：breakdown 三项和 94,039 → 35% · usageSnapshotHasReal 门 · held/remount 优先 · 无 breakdown 不兜底');
}

/* ================================================================ 三e、3.1.3 M1：fallback usage 门用已解析 sessionUsage（切会话 stale 投影） */
{
	const bucket = makeHooks();
	let activeSid = 'm1-s1';
	let activeProj = projA;
	const props = () => ({
		t: t, useProjection: (name) => activeProj[name], useSession: sessionHook,
		useSessions: () => undefined, useChat: chatHook, sessionId: activeSid
	});
	const render = () => withHooks(bucket, () => api.StatusBar(props()));
	eq(ringPercent(render()), '62', 'M1-1 初始 s1 有真实用量 → 62%');
	activeSid = 'm1-s2';
	activeProj = {
		desktopStatusbarUsage: usageA, /* 投影晚一拍：还是 s1 的同一份真实 usage 对象 */
		desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
		contextPressure: { projectedTokens: 20, contextWindow: 272000 },
		contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 84839 }
	};
	eq(ringPercent(render()), null, 'M1-2 切 s2 但 usage 投影仍沿用 s1 旧对象 → fallback 门用解析后的 sessionUsage(null) → 空环（不是 35%）');
	activeProj = Object.assign({}, activeProj, { desktopStatusbarUsage: usageOf([], [], null, 2) });
	eq(ringPercent(render()), null, 'M1-3 下一拍 s2 usage 为空 → 仍空环（不因 recovered 写入 hold 而持续 35%）');
	activeProj = Object.assign({}, activeProj, { desktopStatusbarUsage: usageOf([callA], [callA], null, 1) });
	eq(ringPercent(render()), '35', 'M1-4 s2 带来自己的真实 usage → breakdown 兜底恢复 35%');
	console.log('三e 3.1.3 M1：fallback 的 usage 门用解析后的 sessionUsage；切会话 stale 投影不绕过、不持续 35%');
}

/* ================================================================ 三d、remount capacity 新字段（3.1.3） */
{
	const capProj = {
		desktopStatusbarUsage: usageOf([callA], [callA], null, 1),
		desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
		contextPressure: pressureOf(620000, 1000000),
		contextBreakdown: { systemTokens: 1900, toolsTokens: 7300, messageTokens: 181000 },
		desktopStatusbarCapacity: { contextWindow: 1000000, maxOutputTokens: 384000, thresholdRatio: 0.5, headroomTokens: 65536 }
	};
	const first = makeBar(api, capProj, 'cap-serial').render();
	eq(ringPercent(first), '62', 'D1 动态阈值不改变占用百分比');
	const capCached = JSON.parse(storage.map.get(REMOUNT_KEY) || '{"sessions":{}}').sessions['cap-serial'];
	ok(capCached !== undefined && capCached.meter !== undefined && capCached.meter.capacity !== undefined, 'D2 remount 缓存有 capacity');
	eq(capCached.meter.capacity.thresholdRatio, 0.5, 'D3 remount 缓存序列化 thresholdRatio');
	eq(capCached.meter.capacity.headroomTokens, 65536, 'D3 remount 缓存序列化 headroomTokens');
	const trackDash = (tree) => {
		const node = collectByClass(tree, 'dsb-ring-track')[0];
		return node === undefined ? undefined : node.props.strokeDasharray;
	};
	ok(trackDash(first) !== undefined, 'D4 首次渲染的圆环带压缩缺口');
	const again = makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 'cap-serial').remount();
	eq(trackDash(again), trackDash(first), 'D5 remount 后仍按 thresholdRatio=0.5 的缺口（旧版只存 0.8 会不等）');
	console.log('三d remount capacity 新字段：thresholdRatio 0.5 / headroomTokens 65536 序列化并在重挂载后仍生效');
}

/* ================================================================ 四、只有 last、没有 calls */
{
	const seed = makeBar(api, projA, 's1');
	seed.render();
	const lastPayload = { calls: [callA], input: 1000000, cacheRead: 0, cacheWrite: 0, output: 0 };
	const lastOnly = {
		models: usageA.models, calls: [], current: null,
		last: lastPayload, turn: 2
	};
	const text = textOf(makeBar(api, {
		desktopStatusbarUsage: lastOnly,
		desktopStatusbarModel: { provider: 'official', model: 'cny-model' },
		contextPressure: undefined, contextBreakdown: undefined
	}, 's1').remount());
	has(text, '本轮 ¥7.00', 'D1 只有 last：本轮从最后完成轮恢复');
	has(text, '总计 ¥7.00', 'D2 只有 last 无 calls：总计保留已有缓存');
	console.log('四 只有 last 无 calls：本轮恢复、总计保留');
}

/* ================================================================ 五、零价与跨币种 */
{
	const freeCall = callOf('free-model', 1000000, 1700000000000);
	const freeUsage = usageOf([freeCall], [freeCall], null, 1);
	const freeProj = {
		desktopStatusbarUsage: freeUsage,
		desktopStatusbarModel: { provider: 'official', model: 'free-model' },
		contextPressure: pressureOf(100000, 1000000), contextBreakdown: undefined
	};
	let text = textOf(makeBar(api, freeProj, 'free').render());
	has(text, '本轮 ¥0.00', 'E1 合法零价本轮 ¥0.00');
	has(text, '总计 ¥0.00', 'E1 合法零价总计 ¥0.00');
	text = textOf(makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 'free').remount());
	has(text, '本轮 ¥0.00', 'E2 零价卸载重挂载仍 ¥0.00，不变成横杠');
	has(text, '总计 ¥0.00', 'E2 零价卸载重挂载总计仍 ¥0.00');

	const cnyCall = callOf('cny-model', 1000000, 1700000000000);
	const usdCall = callOf('usd-model', 2000000, 1700000600000);
	const usdUsage = usageOf([cnyCall, usdCall], [usdCall], null, 2);
	const usdProj = {
		desktopStatusbarUsage: usdUsage,
		desktopStatusbarModel: { provider: 'official', model: 'usd-model' },
		contextPressure: pressureOf(300000, 1000000), contextBreakdown: undefined
	};
	text = textOf(makeBar(api, usdProj, 'usd').render());
	const rate = api.REFERENCE_RATE;
	const expectedTotal = (7 / rate + 4).toFixed(2);
	has(text, '本轮 $4.00', 'E3 跨币种初始本轮 $4.00');
	has(text, '总计 $' + expectedTotal, 'E3 跨币种初始总计 $' + expectedTotal);
	text = textOf(makeBar(api, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 'usd').remount());
	has(text, '本轮 $4.00', 'E4 跨币种重挂载保持 $4.00');
	has(text, '总计 $' + expectedTotal, 'E4 跨币种重挂载保持 $' + expectedTotal);
	lacks(text, '¥', 'E4 跨币种重挂载不落回 ¥');
	console.log('五 零价与跨币种：零价不被当空，重挂载保持原币种');
}

/* ================================================================ 六、sessionStorage 有界 & 无存储回退 */
{
	for (let i = 0; i < 10; i += 1) {
		const one = makeBar(api, projA, 'bounded-' + String(i));
		one.render();
	}
	const stored = JSON.parse(storage.map.get(REMOUNT_KEY));
	const ids = Object.keys(stored.sessions);
	ok(ids.length <= 8, 'F1 sessionStorage 会话数有界（<=8，实际 ' + String(ids.length) + '）');

	const bare = loadClient(CLIENT, { sessionStorage: false });
	const bareApi = bare.api;
	const first = makeBar(bareApi, projA, 'memory-s1');
	first.render();
	const text = textOf(makeBar(bareApi, { desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined, contextPressure: undefined, contextBreakdown: undefined }, 'memory-s1').remount());
	has(text, '本轮 ¥7.00', 'F2 无 sessionStorage 时模块内存回退仍保持本轮');
	has(text, '总计 ¥7.00', 'F2 无 sessionStorage 时模块内存回退仍保持总计');
	console.log('六 存储：有界、无 sessionStorage 时回退模块内存');
}

/* ================================================================ 七、UI 保持 */
{
	const tree = makeBar(api, projA, 'ui').render();
	eq(collectByClass(tree, 'dsb-seg').length, 2, 'G1 正常场景仍是两个可见段');
	eq(ringPercent(tree), '62', 'G2 正常场景圆环不变');
	/* 3.1.0 基线正常场景的已知拼接文本（task-39 已用原版实际渲染核对）。 */
	eq(textOf(tree), '62本轮 ¥7.00|总计 ¥7.00', 'G3 正常场景文本与基线一致');
	/* G4 不再重复 G1 的正常场景计数，改锁同会话重挂载回放后的段数。 */
	const remountTree = makeBar(api, {
		desktopStatusbarUsage: undefined, desktopStatusbarModel: undefined,
		contextPressure: undefined, contextBreakdown: undefined
	}, 'ui').remount();
	eq(collectByClass(remountTree, 'dsb-seg').length, 2, 'G4 重挂载回放后段数仍为 2');
	console.log('七 UI：正常场景文本/段数/圆环保持');
}

console.log('');
console.log('REMOUNT CHECKS PASSED (' + String(checks) + ' assertions)');
