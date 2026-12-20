/**
 * 客户端混币累计 + 平台选择回归（3.1.1 task-7）。
 *
 * A 旧账本：同会话同倍率，先 7 CNY 再 2 USD。显示币种切到 USD（汇率 7）时应为
 *   3.00，不是把 7 当 USD 的 9.00；切回 CNY 应为 21.00。账本必须按原币分桶。
 * B 既有规则：同会话同倍率不重复累计；倍率变化（含降低）整账按新倍率重算一次。
 * C 计费指纹：同毫秒同模型同 token、不同 provider 的两条调用必须各算各的。
 * D 队友按原币桶并入；本轮粘性下限跨币种不能拿旧币种的数字硬压。
 * E platformOfBook：provider 精确优先，再唯一子串，最后仅模型归属唯一才推断；
 *   alpha / alpha-pro 同模型不得按对象顺序错选。
 * F 账本里无用的 scan* 缓存字段已移除。
 *
 * Run: node tests/verify-client-money.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const CLIENT = path.join(__dirname, '..', 'lib', 'client.js');
const source = fs.readFileSync(CLIENT, 'utf8');

function loadClient() {
	let code = source;
	const marker = '\t\texports.apply = apply;';
	assert.ok(code.includes(marker), 'client.js 的 exports.apply 标记找不到');
	code = code.replace(marker,
		'\t\texports.__test = { segmentView, applyTotalFloor, applyTurnFloor, platformOfBook,'
		+ ' setConfig, REFERENCE_RATE };\n' + marker);

	const fakeWindow = {
		localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
		setInterval: () => 0,
		clearInterval: () => {},
		setTimeout: () => 0,
		clearTimeout: () => {},
		fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) })
	};
	let captured = null;
	fakeWindow.__ModuleLoader__ = { load: (entry) => { captured = entry; } };
	const sandbox = {
		window: fakeWindow,
		document: { querySelector: () => null, createElement: () => ({ dataset: {}, style: {}, appendChild() {} }), head: { appendChild() {} } },
		console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error
	};
	sandbox.globalThis = sandbox;
	const reactStub = {
		createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
		useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
		useEffect: () => {}, useRef: (init) => ({ current: init === undefined ? null : init }),
		useSyncExternalStore: (subscribe, snapshot) => snapshot(),
		useCallback: (fn) => fn, useMemo: (fn) => fn(), Fragment: Symbol('Fragment')
	};
	vm.createContext(sandbox);
	vm.runInContext(code, sandbox, { filename: 'client.js' });
	return captured.factory((name) => {
		if (name === 'react') return reactStub;
		throw new Error('unexpected require: ' + name);
	}).__test;
}

const api = loadClient();
const TEMPLATES = { f_cost: '总计 {symbol}{cost}', f_lastCost: '本轮 {symbol}{cost}' };
const t = (key, params) => {
	let out = TEMPLATES[key] !== undefined ? TEMPLATES[key] : '<' + key + '>';
	if (params) out = out.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
	return out;
};

const priceEntry = (currency, input) => {
	const tier = { input, cacheRead: 0, cacheWrite: 0, output: 0 };
	return { tiered: false, currency, peak: { ...tier }, offPeak: { ...tier } };
};
const platform = (fees) => ({
	endpoint: '', tokenHeader: 'authorization', userIdHeader: '', balancePath: '',
	currency: '', balanceDivisor: null,
	models: Object.keys(fees).map((model) => ({ model, feeMultiplier: fees[model] }))
});
const callOf = (model, input, provider, at) => ({
	at, model, provider, input, cacheRead: 0, cacheWrite: 0, output: 0
});
const emptyHold = () => ({
	sessionId: null, seen: new Map(), cost: 0, tokens: null, priced: false,
	subCostSettled: 0, debts: new Map(), feeFingerprint: ''
});
const FEE_EMPTY = JSON.stringify([[], []]);

/* ================================================================ A 旧账本混币
 * 先 7 CNY，显示币种切到 USD 后新增 2 USD：按原币桶 7 CNY / 7 + 2 USD = 3 USD。 */
{
	const models = { 'cny-model': priceEntry('CNY', 7), 'usd-model': priceEntry('USD', 2) };
	api.setConfig({ models, relayPlatforms: {}, currency: 'CNY' });
	const cnyCall = callOf('cny-model', 1000000, 'official', 1000);
	const usdCall = callOf('usd-model', 1000000, 'official', 2000);
	const base = {
		fallbackModel: null, overflow: {}, subCost: 0, tokens: null, magpieTier: null,
		models, relayPlatforms: {}, defaultCurrency: 'CNY', rate: 7
	};

	const hold = emptyHold();
	const first = api.applyTotalFloor(hold, 'sess-a', { ...base, calls: [cnyCall], displayCurrency: 'CNY' });
	assert.strictEqual(first.cost, 7, 'A1 首拍 7 CNY');
	assert.deepStrictEqual(Object.fromEntries(first.hold.costByCurrency), { CNY: 7 }, 'A2 首拍按原币记 CNY 桶');

	const second = api.applyTotalFloor(hold, 'sess-a', { ...base, calls: [cnyCall, usdCall], displayCurrency: 'USD' });
	assert.strictEqual(second.cost, 3, 'A3 同会话同倍率、切 USD 后应为 7/7+2=3（不是 9）');

	const third = api.applyTotalFloor(hold, 'sess-a', { ...base, calls: [cnyCall, usdCall], displayCurrency: 'CNY' });
	assert.strictEqual(third.cost, 21, 'A4 切回 CNY 应为 7+2×7=21');

	/* 老账本（升级前只有混合的 cost 数字）：默认币种是 CNY，不能把 7 当成 USD。 */
	const legacy = {
		sessionId: 'sess-legacy', seen: new Map(), cost: 7, tokens: null, priced: true,
		subCostSettled: 0, debts: new Map(), feeFingerprint: FEE_EMPTY
	};
	const migrated = api.applyTotalFloor(legacy, 'sess-legacy', {
		...base, calls: [usdCall], displayCurrency: 'USD'
	});
	assert.strictEqual(migrated.cost, 3, 'A5 老账本 7 也按 CNY 桶迁移后再折算（7/7+2=3）');
}

/* ================================================================ A6 segmentView 真实调用链 */
{
	const models = { 'cny-model': priceEntry('CNY', 7), 'usd-model': priceEntry('USD', 2) };
	api.setConfig({ models, relayPlatforms: {}, currency: 'CNY' });
	const cnyCall = callOf('cny-model', 1000000, 'official', 1000);
	const usdCall = callOf('usd-model', 1000000, 'official', 2000);
	const src = {
		sessionUsage: { models: {}, calls: [cnyCall], current: null, last: null, overflow: {}, summaryParts: null },
		sessionModel: { provider: 'official', model: 'cny-model' },
		usage: null, subagent: null, currency: 'CNY', defaultCurrency: 'CNY',
		models, relayPlatforms: {}, magpieTier: null, now: 3000, sessionId: 'sess-view',
		totalHold: emptyHold()
	};
	const first = api.segmentView('cost', src, t);
	assert.strictEqual(first.text, '总计 ¥7.00', 'A6 首拍 7 CNY');
	src.currency = 'USD';
	src.sessionUsage.calls = [cnyCall, usdCall];
	const second = api.segmentView('cost', src, t);
	const expected = (7 / api.REFERENCE_RATE + 2).toFixed(2);
	assert.strictEqual(second.text, '总计 $' + expected, 'A7 真实渲染链路：7 CNY + 2 USD 按汇率折成 $' + expected);
}

/* ================================================================ B 既有防重复 + 倍率重算 */
{
	const models = { m: priceEntry('CNY', 1) };
	const withFee = (fee) => ({ models, relayPlatforms: { alpha: platform({ m: fee }) } });
	api.setConfig(withFee(2));
	const box = emptyHold();
	const base = {
		fallbackModel: null, overflow: {}, subCost: 0, tokens: null, magpieTier: null,
		models, defaultCurrency: 'CNY'
	};
	const calls = [callOf('m', 1000000, 'alpha', 5000)];
	const first = api.applyTotalFloor(box, 'sess-b', { ...base, calls, relayPlatforms: { alpha: platform({ m: 2 }) }, displayCurrency: 'CNY' });
	assert.strictEqual(first.cost, 2, 'B1 首次按 ×2 结算');
	const again = api.applyTotalFloor(box, 'sess-b', { ...base, calls, relayPlatforms: { alpha: platform({ m: 2 }) }, displayCurrency: 'CNY' });
	assert.strictEqual(again.cost, 2, 'B2 同会话同倍率不重复累计');
	/* 倍率降低：既有规则是整账按新倍率重算一次（不是只对新调用生效）。 */
	api.setConfig(withFee(0.5));
	const lowered = api.applyTotalFloor(box, 'sess-b', { ...base, calls, relayPlatforms: { alpha: platform({ m: 0.5 }) }, displayCurrency: 'CNY' });
	assert.strictEqual(lowered.cost, 0.5, 'B3 倍率降低后整账重算为 ×0.5');
}

/* ================================================================ C 计费指纹带 provider */
{
	const models = { m: priceEntry('CNY', 1) };
	const relayPlatforms = { alpha: platform({ m: 2 }), beta: platform({ m: 3 }) };
	api.setConfig({ models, relayPlatforms });
	const sameAt = 777000;
	const calls = [callOf('m', 1000000, 'alpha', sameAt), callOf('m', 1000000, 'beta', sameAt)];
	const box = emptyHold();
	const out = api.applyTotalFloor(box, 'sess-c', {
		calls, fallbackModel: null, overflow: {}, subCost: 0, tokens: null, magpieTier: null,
		models, relayPlatforms, displayCurrency: 'CNY', defaultCurrency: 'CNY'
	});
	assert.strictEqual(out.cost, 5, 'C1 同毫秒同模型同 token 不同 provider：2+3=5，不能被合并成 4/6');
}

/* ================================================================ D 队友原币桶 + 轮下限 */
{
	const box = emptyHold();
	const base = {
		calls: [], fallbackModel: null, overflow: {}, tokens: null, magpieTier: null,
		models: {}, relayPlatforms: {}, defaultCurrency: 'CNY', rate: 7
	};
	const first = api.applyTotalFloor(box, 'sess-d', {
		...base, subCost: 21, subCostByCurrency: { CNY: 7, USD: 2 }, displayCurrency: 'USD'
	});
	assert.strictEqual(first.cost, 3, 'D1 队友按原币桶折算：7 CNY/7 + 2 USD = 3 USD');
	const second = api.applyTotalFloor(box, 'sess-d', {
		...base, subCost: 21, subCostByCurrency: { CNY: 7, USD: 2 }, displayCurrency: 'CNY'
	});
	assert.strictEqual(second.cost, 21, 'D2 队友切回 CNY 不被重复累计：7+2×7=21');

	const turnHold = { sessionId: null, turnKey: null, value: 0 };
	const turn1 = api.applyTurnFloor(turnHold, 'sess-d', 'turn-1', 7, 'CNY', 7);
	assert.strictEqual(turn1.value, 7, 'D3 本轮 CNY 7');
	turnHold.sessionId = turn1.hold.sessionId;
	turnHold.turnKey = turn1.hold.turnKey;
	turnHold.value = turn1.hold.value;
	turnHold.currency = turn1.hold.currency;
	const turn2 = api.applyTurnFloor(turnHold, 'sess-d', 'turn-1', 2, 'USD', 7);
	assert.strictEqual(turn2.value, 2, 'D4 跨币种旧下限 7 CNY 只等于 1 USD，不能压住 2 USD');
}

/* ================================================================ E platformOfBook */
{
	const book = {
		'claude-opus-5.5': priceEntry('USD', 1),
		'unique-model': priceEntry('CNY', 1)
	};
	/* alpha-pro 故意排在 alpha 前面，旧实现会先按模型命中 alpha-pro。 */
	const platforms = {
		'alpha-pro': platform({ 'claude-opus-5.5': 1 }),
		alpha: platform({ 'claude-opus-5.5': 1 }),
		beta: platform({ 'unique-model': 1 })
	};
	assert.strictEqual(api.platformOfBook(book, platforms, 'claude-opus-5.5', 'alpha'), 'alpha', 'E1 provider 精确命中 alpha');
	assert.strictEqual(api.platformOfBook(book, platforms, 'claude-opus-5.5', 'alpha-pro'), 'alpha-pro', 'E2 provider 精确命中 alpha-pro');
	assert.strictEqual(api.platformOfBook(book, platforms, 'claude-opus-5.5', ''), null, 'E3 同模型属于两个平台且无 provider：不得推断');
	assert.strictEqual(api.platformOfBook(book, platforms, 'unique-model', 'beta-gateway'), 'beta', 'E4 provider 唯一子串命中');
	assert.strictEqual(api.platformOfBook(book, platforms, 'unique-model', ''), 'beta', 'E5 仅模型归属唯一时才推断');
	assert.strictEqual(api.platformOfBook(book, platforms, 'missing-model', ''), null, 'E6 不认识的模型不猜平台');
	/* 3.1.1 client S3：保留路由（workbuddy/codebuddy/qoder/magpie）与短平台名不得靠 provider 子串误配 */
	const reservedPlatforms = {
		buddy: platform({ 'other-model': 1 }),
		ai: platform({ 'other-model': 1 })
	};
	assert.strictEqual(api.platformOfBook(book, reservedPlatforms, 'missing-model', 'workbuddy'), null,
		'E7 workbuddy 保留路由不匹配平台 buddy');
	assert.strictEqual(api.platformOfBook(book, reservedPlatforms, 'missing-model', 'codebuddy'), null,
		'E8 codebuddy 保留路由不匹配平台 buddy');
	assert.strictEqual(api.platformOfBook(book, reservedPlatforms, 'missing-model', 'qoder'), null,
		'E9 qoder 保留路由不匹配平台');
	assert.strictEqual(api.platformOfBook(book, reservedPlatforms, 'missing-model', 'magpie'), null,
		'E10 magpie 保留路由不匹配平台');
	assert.strictEqual(api.platformOfBook(book, reservedPlatforms, 'missing-model', 'openai'), null,
		'E11 短平台名 ai 不靠子串误配 openai');
	assert.strictEqual(api.platformOfBook(book, reservedPlatforms, 'missing-model', 'ai'), 'ai',
		'E12 平台名与 provider 精确相同仍可命中');
	assert.strictEqual(api.platformOfBook(book, { buddy: platform({ 'unique-model': 1 }) }, 'unique-model', 'workbuddy'), null,
		'E13 workbuddy 保留路由即使模型绑定平台也不带 relay');
}

/* ================================================================ F 无用 scan* */
assert.ok(/scanCalls|scanCounts|scanFirsts|scanLen|scanFallback/.test(source) === false, 'F1 账本里不应再有 scan* 缓存字段');

console.log('CLIENT MONEY CHECKS PASSED');
