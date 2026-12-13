/**
 * 3.1.1 价格目录与强制迁移验收。
 *
 * 覆盖：当前版本（迁移标记已存在）、从 3.1.0 升级、priceVersion 更高/已是当前值、
 * 用户改价与倍率保护、删除项清理、Argon 旧默认价更新与持久化、重复加载后手动排序保留、
 * 目录厂商/厂商内模型顺序与平台下拉候选顺序一致。
 *
 * 用法：node tests/verify-catalog-migration.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..', 'lib', 'client.js');
let code = fs.readFileSync(PLUGIN, 'utf8');
const marker = '\t\texports.apply = apply;';
assert.ok(code.includes(marker), 'exports.apply marker not found');
code = code.replace(marker,
	'\t\texports.__test = { STORAGE_KEY, CATALOG_RESET_VERSION, CATALOG_BACKFILL_MODELS, CATALOG_RETIRED_MODELS, CATALOG_PRICE_UPDATES, MODEL_PRESENTATION, MODEL_MANUFACTURERS, DEFAULT_CATALOG_ORDER, REFERENCE_RATE, normalizeCatalogOrder, catalogModelsOfVendor, catalogModelNames, refreshOfficialPrices, loadConfig, snapshot, setConfig, SettingsSection, priceOf, costOf, liveRate, setModelCurrency, resetPriceBook, zh };\n' + marker);

const CONFIG_KEY = 'dsh.desktopStatusBar.v1';
const plain = (value) => JSON.parse(JSON.stringify(value));

/* ---------------------------------------------------------------- 通用加载器 */
function boot(stored) {
	const store = new Map();
	if (stored !== undefined) store.set(CONFIG_KEY, JSON.stringify(stored));
	let writeCount = 0;
	let captured = null;
	const fakeWindow = {
		localStorage: {
			getItem: (k) => (store.has(k) ? store.get(k) : null),
			setItem: (k, v) => { writeCount += 1; store.set(k, v); },
			removeItem: (k) => { store.delete(k); }
		},
		fetch: () => Promise.resolve({ json: () => Promise.resolve({ ok: false }) }),
		setInterval: () => 0, clearInterval: () => {},
		setTimeout: () => 0, clearTimeout: () => {},
		addEventListener: () => {}, removeEventListener: () => {},
		innerWidth: 1280, innerHeight: 800
	};
	fakeWindow.__ModuleLoader__ = { load: (entry) => { captured = entry; } };

	let activeHooks = null;
	function makeHooks() { return { values: [], index: 0 }; }
	function withHooks(bucket, fn) {
		const prev = activeHooks;
		activeHooks = bucket;
		bucket.index = 0;
		try { return fn(); } finally { activeHooks = prev; }
	}
	const hookSlot = (init) => {
		if (activeHooks === null) return { get: () => undefined, set: () => {} };
		const bucket = activeHooks;
		const at = bucket.index;
		bucket.index += 1;
		if (bucket.values.length <= at) bucket.values[at] = typeof init === 'function' ? init() : init;
		return { get: () => bucket.values[at], set: (value) => { bucket.values[at] = value; } };
	};
	const reactStub = {
		createElement: (type, props, ...children) => {
			const node = {
				type: type,
				props: props === null || props === undefined ? {} : props,
				children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
			};
			if (type === 'input' && typeof node.props.className === 'string' && node.props.className.indexOf('dsb-select-btn') !== -1) {
				const anchor = {
					getBoundingClientRect: () => ({ left: 0, top: 0, right: 200, bottom: 24, width: 200, height: 24 }),
					closest: () => null
				};
				node.closest = () => anchor;
			}
			return node;
		},
		useState: (init) => { const slot = hookSlot(init); return [slot.get(), slot.set]; },
		useEffect: () => {},
		useLayoutEffect: () => {},
		useRef: (init) => hookSlot({ current: init === undefined ? null : init }).get(),
		useSyncExternalStore: (subscribe, snapshot) => { hookSlot(undefined); return snapshot(); },
		useCallback: (fn) => { hookSlot(undefined); return fn; },
		useMemo: (fn) => { hookSlot(undefined); return fn(); },
		Fragment: Symbol('Fragment')
	};
	const sandbox = {
		window: fakeWindow,
		document: {
			querySelector: () => null,
			querySelectorAll: () => [],
			createElement: () => ({ dataset: {}, style: {}, appendChild() {} }),
			head: { appendChild() {} },
			addEventListener: () => {}, removeEventListener: () => {}
		},
		console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error,
		setTimeout: () => 0, clearTimeout: () => {}
	};
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(code, sandbox, { filename: 'client.js' });
	const api = captured.factory((name) => {
		if (name === 'react') return reactStub;
		throw new Error('unexpected require: ' + name);
	}).__test;
	return { api, store, makeHooks, withHooks, writes: () => writeCount };
}

/* ---------------------------------------------------------------- 夹具 */
const conv = (v) => Math.round(Number(v) * 6.742424242424242 * 100) / 100;
const oldArgonEntry = () => ({
	tiered: false,
	currency: 'CNY',
	peak: { input: conv(2), cacheRead: conv(0.1), cacheWrite: null, output: conv(10) },
	offPeak: { input: conv(2), cacheRead: conv(0.1), cacheWrite: null, output: conv(10) },
	base: { currency: 'USD', peak: { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 }, offPeak: { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 } }
});
const DEEPSEEK_FLASH = {
	tiered: true, currency: 'CNY', feeMultiplier: 2,
	peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 },
	offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 },
	base: { currency: 'CNY', peak: { input: 2, cacheRead: 0.04, cacheWrite: 0, output: 8 }, offPeak: { input: 1, cacheRead: 0.02, cacheWrite: 0, output: 4 } }
};
const CUSTOM_MODEL = {
	tiered: false, currency: 'USD', feeMultiplier: 3,
	peak: { input: 7, cacheRead: 0.7, cacheWrite: 0, output: 11 },
	offPeak: { input: 7, cacheRead: 0.7, cacheWrite: 0, output: 11 },
	base: { currency: 'USD', peak: { input: 7, cacheRead: 0.7, cacheWrite: 0, output: 11 }, offPeak: { input: 7, cacheRead: 0.7, cacheWrite: 0, output: 11 } }
};
const oldConfig = (extra) => Object.assign({
	version: 6,
	priceVersion: 10,
	currency: 'CNY',
	contextMeter: true,
	priceConfigured: true,
	segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
	hidden: [],
	models: {
		'claude-fable-5.1': { tiered: false, currency: 'CNY', peak: { input: 67.42, cacheRead: 1.69, cacheWrite: 84.28, output: 337.12 }, offPeak: { input: 67.42, cacheRead: 1.69, cacheWrite: 84.28, output: 337.12 } },
		'gemini-4-argon': oldArgonEntry(),
		'gemini-3.8-flash': { tiered: false, currency: 'CNY', peak: { input: 5.06, cacheRead: 0.51, cacheWrite: null, output: 25.29 }, offPeak: { input: 5.06, cacheRead: 0.51, cacheWrite: null, output: 25.29 } },
		'deepseek-flash': Object.assign({}, DEEPSEEK_FLASH),
		'my-custom-model': Object.assign({}, CUSTOM_MODEL)
	},
	modelOrder: ['claude-fable-5.1', 'gemini-4-argon', 'gemini-3.8-flash', 'deepseek-flash', 'my-custom-model'],
	relayPlatforms: {
		'my-relay': {
			endpoint: 'https://relay.example.com/balance',
			tokenHeader: 'authorization',
			userIdHeader: '',
			balancePath: 'data.quota',
			currency: 'CNY',
			balanceDivisor: 500000,
			models: [{ model: 'gemini-3.8-flash', feeMultiplier: 2 }, { model: 'my-custom-model', feeMultiplier: 1 }]
		}
	},
	relayPlatformOrder: ['my-relay'],
	catalogOrder: ['zhipu', 'openai', 'anthropic', 'google', 'moonshot', 'muse', 'xai', 'alibaba', 'deepseek', 'xiaomi', '__custom'],
	holidayDays: []
}, extra === undefined ? {} : extra);
/** 旧 Argon：按 3.0.x→3.1.0 迁移后的形态造条目（base=USD / CNY / 无 base）。 */
function oldArgonWithBase(baseCurrency) {
	const book = oldConfig();
	const peak = { input: 13.48, cacheRead: 0.67, cacheWrite: null, output: 67.42 };
	const entry = { tiered: false, currency: 'CNY', peak: Object.assign({}, peak), offPeak: Object.assign({}, peak) };
	if (baseCurrency === 'USD') {
		const usd = { input: 2, cacheRead: 0.1, cacheWrite: null, output: 10 };
		entry.base = { currency: 'USD', peak: Object.assign({}, usd), offPeak: Object.assign({}, usd) };
	} else if (baseCurrency === 'CNY') {
		entry.base = { currency: 'CNY', peak: Object.assign({}, peak), offPeak: Object.assign({}, peak) };
	}
	book.models['gemini-4-argon'] = entry;
	return book;
}

/* ---------------------------------------------------------------- 1. 从 3.1.0 升级（priceVersion 已是当前值） */
{
	const inst = boot(oldConfig());
	const cfg = inst.api.snapshot();
	/* 官方目录：厂商顺序与逐厂商型号顺序（用户 2026-12-13 确认：无独立分的高速/极速版紧挨基础版前面） */
	assert.deepStrictEqual(plain(inst.api.MODEL_MANUFACTURERS), [
		'anthropic', 'openai', 'google', 'minimax', 'moonshot', 'muse', 'alibaba', 'zhipu', 'xai', 'deepseek', 'xiaomi'
	], '厂商顺序按 scope');
	const EXPECTED_MODELS = {
		anthropic: ['claude-fable-5.2', 'claude-opus-5.5', 'claude-sonnet-5.5', 'claude-fable-5.1', 'claude-haiku-5.5'],
		openai: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
		google: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon'],
		minimax: ['MiniMax-M4'],
		moonshot: ['kimi-k3.1-pro-highspeed', 'kimi-k3.1-pro', 'kimi-k3'],
		muse: ['muse-wonder-1.0', 'muse-spark-1.3'],
		alibaba: ['qwen4-max', 'qwen3.8-flash', 'qwen3.8-27b'],
		zhipu: ['GLM-5.4', 'GLM-5.3', 'GLM-5.3-FlashX', 'GLM-5.3-Flash'],
		xai: ['grok-4.7'],
		deepseek: ['deepseek-flash', 'deepseek-v4-pro'],
		xiaomi: ['mimo-v2.6-pro-ultraspeed', 'mimo-v2.6-pro', 'mimo-v2.6-flash']
	};
	Object.keys(EXPECTED_MODELS).forEach((vendor) => {
		assert.deepStrictEqual(plain(inst.api.catalogModelsOfVendor(vendor)), EXPECTED_MODELS[vendor], '厂商内型号顺序：' + vendor);
	});
	/* 新模型官方原值（base 保留原币种；顺序 input/cacheRead/cacheWrite/output） */
	const EXPECTED_PRICE = {
		'gpt-6.3-astra': ['USD', 8, 0.4, 10, 40],
		'MiniMax-M4': ['CNY', 5, 0.3, null, 20],
		'GLM-5.4': ['CNY', 8, 2, null, 28],
		'gemini-4-neon': ['USD', 3, 0.15, null, 15],
		'gemini-4-carbon': ['USD', 4, 0.2, null, 20],
		'gemini-4-hydrogen': ['USD', 1.5, 0.075, null, 7.5],
		'gemini-4-argon': ['USD', 4, 0.2, null, 20],
		'qwen4-max': ['CNY', 10, 0.5, 20, 30]
	};
	Object.keys(EXPECTED_PRICE).forEach((name) => {
		const want = EXPECTED_PRICE[name];
		const presentation = inst.api.MODEL_PRESENTATION[name];
		assert.ok(presentation !== undefined, '目录缺少模型：' + name);
		const tier = presentation.price.peak;
		assert.strictEqual(presentation.price.currency, want[0], name + ' 币种');
		assert.strictEqual(tier.input, want[1], name + ' input');
		assert.strictEqual(tier.cacheRead, want[2], name + ' cacheRead');
		assert.strictEqual(tier.cacheWrite, want[3], name + ' cacheWrite');
		assert.strictEqual(tier.output, want[4], name + ' output');
	});
	assert.strictEqual(cfg.catalogResetVersion, inst.api.CATALOG_RESET_VERSION, '迁移后写入独立标记');
	assert.deepStrictEqual(plain(cfg.catalogOrder), plain(inst.api.DEFAULT_CATALOG_ORDER), '厂商顺序强制重置为 3.1.1 默认顺序');
	assert.strictEqual(cfg.models['gemini-3.8-flash'], undefined, 'gemini-3.8-flash 从价格库清除');
	assert.strictEqual(cfg.modelOrder.indexOf('gemini-3.8-flash'), -1, 'gemini-3.8-flash 从 modelOrder 清除');
	assert.strictEqual(cfg.relayPlatforms['my-relay'].models.some((one) => one.model === 'gemini-3.8-flash'), false, '平台绑定清除 gemini-3.8-flash');
	assert.strictEqual(cfg.relayPlatforms['my-relay'].models.some((one) => one.model === 'my-custom-model'), true, '平台其它绑定保留');
	assert.strictEqual(cfg.models['my-custom-model'].feeMultiplier, 3, '用户自建条目倍率不动');
	assert.deepStrictEqual(plain(cfg.models['deepseek-flash']), plain(DEEPSEEK_FLASH), 'DeepSeek 双表条目一字不动');
	/* Argon 旧官方默认价 → 新官方默认价 */
	const argonPresentation = inst.api.MODEL_PRESENTATION['gemini-4-argon'];
	assert.ok(argonPresentation !== undefined, 'Gemini 4 Argon 在官方目录中');
	const raw = argonPresentation.price;
	const rawPeak = raw.peak === undefined ? raw : raw.peak;
	const expectArgon = {
		tiered: raw.tiered === true,
		currency: 'CNY',
		peak: {
			input: conv(rawPeak.input), cacheRead: conv(rawPeak.cacheRead),
			cacheWrite: rawPeak.cacheWrite === null || rawPeak.cacheWrite === undefined ? null : conv(rawPeak.cacheWrite),
			output: conv(rawPeak.output)
		},
		offPeak: {
			input: conv(rawPeak.input), cacheRead: conv(rawPeak.cacheRead),
			cacheWrite: rawPeak.cacheWrite === null || rawPeak.cacheWrite === undefined ? null : conv(rawPeak.cacheWrite),
			output: conv(rawPeak.output)
		},
		base: { currency: 'USD', peak: { input: rawPeak.input, cacheRead: rawPeak.cacheRead, cacheWrite: rawPeak.cacheWrite === undefined ? null : rawPeak.cacheWrite, output: rawPeak.output }, offPeak: { input: rawPeak.input, cacheRead: rawPeak.cacheRead, cacheWrite: rawPeak.cacheWrite === undefined ? null : rawPeak.cacheWrite, output: rawPeak.output } }
	};
	if (raw.tiered === false) {
		expectArgon.offPeak = Object.assign({}, expectArgon.peak);
		expectArgon.base.offPeak = Object.assign({}, expectArgon.base.peak);
	}
	assert.deepStrictEqual(plain(cfg.models['gemini-4-argon']), expectArgon, '旧 Argon 默认价更新到新官方默认价（USD 基准 + CNY 展示）');
	/* 补齐新模型 */
	const missing = inst.api.CATALOG_BACKFILL_MODELS.filter((name) => inst.api.MODEL_PRESENTATION[name] !== undefined && cfg.models[name] === undefined);
	assert.deepStrictEqual(plain(missing), [], '新增官方模型全部补齐：' + missing.join(', '));
	const notInCatalog = inst.api.CATALOG_BACKFILL_MODELS.filter((name) => inst.api.MODEL_PRESENTATION[name] === undefined);
	assert.deepStrictEqual(plain(notInCatalog), [], 'CATALOG_BACKFILL_MODELS 全部能在 MODEL_PRESENTATION 找到：' + notInCatalog.join(', '));
	/* 用户定稿值必须逐字钉死，避免资料员把待定 12.5 当成默认值带进来 */
	assert.strictEqual(inst.api.MODEL_PRESENTATION['qwen4-max'].price.peak.cacheWrite, 20, 'Qwen4-Max 默认 cacheWrite 必须是 20（用户选一小时档）');
	assert.strictEqual(cfg.models['qwen4-max'].peak.cacheWrite, 20, '升级后 Qwen4-Max 的 cacheWrite 是 20');
	assert.strictEqual(cfg.models['qwen4-max'].base.peak.cacheWrite, 20, 'Qwen4-Max 原始基准价 cacheWrite 也是 20');
	/* 持久化 */
	const stored = JSON.parse(inst.store.get(CONFIG_KEY));
	assert.strictEqual(stored.catalogResetVersion, inst.api.CATALOG_RESET_VERSION, '迁移结果已写回 localStorage（标记持久化）');
	assert.deepStrictEqual(plain(stored.catalogOrder), plain(inst.api.DEFAULT_CATALOG_ORDER), '迁移结果已写回 localStorage（顺序持久化）');
	console.log('1 从 3.1.0 升级（priceVersion 已是当前值）：顺序重置 / 补新 / 清 3.8-flash / Argon 改价 / DeepSeek 不动 / 当场持久化');
}

/* ---------------------------------------------------------------- 2. priceVersion 更高也必须迁移 */
{
	const inst = boot(oldConfig({ priceVersion: 999 }));
	const cfg = inst.api.snapshot();
	assert.strictEqual(cfg.catalogResetVersion, inst.api.CATALOG_RESET_VERSION, 'priceVersion 更高也会执行目录迁移');
	assert.deepStrictEqual(plain(cfg.catalogOrder), plain(inst.api.DEFAULT_CATALOG_ORDER), 'priceVersion 更高也会重置厂商顺序');
	console.log('2 priceVersion=999：仍执行一次目录迁移');
}

/* ---------------------------------------------------------------- 2b. 旧试装 catalogLayoutVersion 1~3 不能阻止迁移 */
{
	const inst = boot(oldConfig({ catalogLayoutVersion: 3 }));
	assert.strictEqual(inst.api.snapshot().catalogResetVersion, inst.api.CATALOG_RESET_VERSION, '旧试装字段不参与判定，仍按 catalogResetVersion 迁移');
	assert.deepStrictEqual(plain(inst.api.snapshot().catalogOrder), plain(inst.api.DEFAULT_CATALOG_ORDER), '旧试装配置的厂商顺序也会重置');
	console.log('2b catalogLayoutVersion=3 旧试装：新标记缺失仍强制迁移一次');
}

/* ---------------------------------------------------------------- 3. 用户改过价 / 倍率不被覆盖 */
{
	const book = oldConfig();
	book.models['gemini-4-argon'] = {
		tiered: false, currency: 'CNY', feeMultiplier: 2.5,
		peak: { input: 99, cacheRead: 0.5, cacheWrite: null, output: 120 },
		offPeak: { input: 99, cacheRead: 0.5, cacheWrite: null, output: 120 },
		base: { currency: 'CNY', peak: { input: 99, cacheRead: 0.5, cacheWrite: null, output: 120 }, offPeak: { input: 99, cacheRead: 0.5, cacheWrite: null, output: 120 } }
	};
	const inst = boot(book);
	const cfg = inst.api.snapshot();
	assert.strictEqual(cfg.models['gemini-4-argon'].peak.input, 99, '用户改过的 Argon 价格不动');
	assert.strictEqual(cfg.models['gemini-4-argon'].feeMultiplier, 2.5, '用户改过的 Argon 倍率不动');
	assert.strictEqual(cfg.models['my-custom-model'].feeMultiplier, 3, '自建模型倍率不动');
	console.log('3 用户改价/倍率：Argon 与自建条目原样保留');
}

/* ---------------------------------------------------------------- 3b. 老 Argon 没有 base 时按旧人民币显示值识别 */
{
	const book = oldConfig();
	const entry = book.models['gemini-4-argon'];
	delete entry.base;
	entry.currency = 'CNY';
	entry.peak = { input: 13.48, cacheRead: 0.67, cacheWrite: null, output: 67.42 };
	entry.offPeak = Object.assign({}, entry.peak);
	const inst = boot(book);
	inst.api.refreshOfficialPrices(inst.api.REFERENCE_RATE, 7);
	const cfg = inst.api.snapshot();
	assert.strictEqual(cfg.models['gemini-4-argon'].peak.input, 28, '缺 base 的旧 Argon 在新汇率 7 下更新到 28');
	assert.strictEqual(cfg.models['gemini-4-argon'].peak.cacheRead, 1.4, '缺 base 的旧 Argon cacheRead 更新到 1.4');
	assert.strictEqual(cfg.models['gemini-4-argon'].peak.output, 140, '缺 base 的旧 Argon output 更新到 140');
	assert.strictEqual(cfg.models['gemini-4-argon'].base.currency, 'USD', '更新后补回 USD 原始基准');
	assert.strictEqual(cfg.models['gemini-4-argon'].base.peak.input, 4, '新 USD 基准保留');
	console.log('3b 旧 Argon（无 base、CNY 显示）：新汇率 7 下更新到 28/1.4/140 + USD 基准');
}

/* ---------------------------------------------------------------- 3c. Argon 仍是旧官方默认价但带用户倍率：更新价、保倍率 */
{
	const book = oldConfig();
	book.models['gemini-4-argon'].feeConfigured = true;
	book.models['gemini-4-argon'].feeMultiplier = 2.5;
	const inst = boot(book);
	const argon = inst.api.snapshot().models['gemini-4-argon'];
	assert.strictEqual(argon.feeMultiplier, 2.5, 'Argon 更新官方价时保留用户费用倍率');
	assert.strictEqual(argon.feeConfigured, true, '保留 feeConfigured 标记');
	assert.strictEqual(argon.peak.input, conv(4), 'Argon 价格仍更新到新官方默认价');
	console.log('3c Argon 旧默认价 + 用户倍率：只换官方价，倍率保留');
}

/* ---------------------------------------------------------------- 3d. 旧 Argon 的 CNY / USD 基准在汇率 7 下都更新到 28 */
{
	['CNY', 'USD'].forEach((baseCurrency) => {
		const inst = boot(oldArgonWithBase(baseCurrency));
		inst.api.refreshOfficialPrices(inst.api.REFERENCE_RATE, 7);
		const argon = inst.api.snapshot().models['gemini-4-argon'];
		assert.strictEqual(argon.peak.input, 28, 'base=' + baseCurrency + ' 的旧 Argon 新汇率 7 下 input=28');
		assert.strictEqual(argon.peak.cacheRead, 1.4, 'base=' + baseCurrency + ' 的旧 Argon cacheRead=1.4');
		assert.strictEqual(argon.peak.cacheWrite, null, 'base=' + baseCurrency + ' 的旧 Argon cacheWrite=null');
		assert.strictEqual(argon.peak.output, 140, 'base=' + baseCurrency + ' 的旧 Argon output=140');
		assert.deepStrictEqual(plain(argon.base.peak), { input: 4, cacheRead: 0.2, cacheWrite: null, output: 20 }, 'base=' + baseCurrency + ' 保留新 USD 基准');
	});
	console.log('3d 旧 Argon（base=CNY / USD）：汇率 7 下都更新到 28/1.4/null/140 并保留新 USD 基准');
}

/* ---------------------------------------------------------------- 4. 当前版本再次加载：手动排序 & 删除项保留 */
{
	const first = boot(oldConfig());
	const persisted = JSON.parse(first.store.get(CONFIG_KEY));
	persisted.catalogOrder = ['xiaomi', 'anthropic', 'openai', 'google', 'minimax', 'moonshot', 'muse', 'alibaba', 'zhipu', 'xai', 'deepseek', '__custom'];
	persisted.modelOrder = ['my-custom-model', 'deepseek-flash'].concat(persisted.modelOrder.filter((name) => name !== 'my-custom-model' && name !== 'deepseek-flash'));
	delete persisted.models['MiniMax-M4'];
	const second = boot(persisted);
	const cfg = second.api.snapshot();
	assert.deepStrictEqual(plain(cfg.catalogOrder), persisted.catalogOrder, '已有迁移标记：手动厂商排序保留');
	assert.strictEqual(cfg.models['MiniMax-M4'], undefined, '已有迁移标记：用户删掉的新模型不会被重新补回');
	assert.strictEqual(cfg.modelOrder[0], 'my-custom-model', '已有迁移标记：modelOrder 手动顺序保留');
	console.log('4 当前版本重复加载：手动排序与主动删除保留，不重复迁移');
}

/* ---------------------------------------------------------------- 5. 目录行与下拉候选顺序 */
{
	const inst = boot(undefined);
	const api = inst.api;
	/* 新装默认价格库全部官方模型；再补一个自建条目看自定义组 */
	const models = Object.assign({}, api.snapshot().models, { 'my-custom-model': Object.assign({}, CUSTOM_MODEL) });
	api.setConfig({ models: models, modelOrder: Object.keys(models) });
	/* 直接用客户端真实 zh 字典，避免 mock 与实际标签各写一份、测到自己写的假值。 */
	const DICT = inst.api.zh;
	const t = (key) => (DICT[key] !== undefined ? DICT[key] : key);
	const hookBucket = inst.makeHooks();
	const tree = inst.withHooks(hookBucket, () => api.SettingsSection({ t: t, useProjection: () => undefined, useSession: () => undefined, useSessions: () => undefined, useChat: () => undefined, sessionId: 'catalog-migration' }));
	const collect = (node, className) => {
		const out = [];
		(function walk(current) {
			if (current === null || current === undefined || typeof current !== 'object') return;
			if (Array.isArray(current)) { current.forEach(walk); return; }
			const cls = current.props === undefined ? undefined : current.props.className;
			if (typeof cls === 'string' && cls.split(' ').indexOf(className) !== -1) out.push(current);
			walk(current.children);
		})(node);
		return out;
	};
	const textOf = (node) => {
		if (node === null || node === undefined || node === false) return '';
		if (typeof node === 'string' || typeof node === 'number') return String(node);
		if (Array.isArray(node)) return node.map(textOf).join('');
		return textOf(node.children);
	};
	const vendorNodes = collect(tree, 'dsb-catalog-vendor');
	const vendorKeys = vendorNodes.map((node) => node.props.key);
	const expectedVendors = plain(api.DEFAULT_CATALOG_ORDER).filter((id) => id !== '__custom').concat(['__custom']);
	assert.deepStrictEqual(vendorKeys, expectedVendors, '目录厂商分组顺序 = 默认厂商顺序 + 自定义组末尾');
	const vendorSummaryText = (vendorId) => {
		const node = vendorNodes.filter((one) => one.props.key === vendorId)[0];
		const summary = collect(node, 'dsb-catalog-summary')[0];
		return summary === undefined ? null : textOf(summary);
	};
	assert.deepStrictEqual(
		['zhipu', 'alibaba', 'moonshot', 'xiaomi'].map(vendorSummaryText),
		['Zhipu', 'Alibaba', 'Moonshot', 'Xiaomi'],
		'四个厂商的中文目录标签使用纯字母品牌名'
	);
	assert.strictEqual(vendorSummaryText('__custom'), '自定义模型', '自定义组标签保持中文');
	vendorKeys.forEach((vendorId) => {
		const node = vendorNodes.filter((one) => one.props.key === vendorId)[0];
		const rendered = collect(node, 'dsb-model').map((one) => one.props.key);
		const expected = vendorId === '__custom'
			? ['my-custom-model']
			: plain(api.catalogModelsOfVendor(vendorId)).filter((name) => models[name] !== undefined);
		assert.deepStrictEqual(rendered, expected, '厂商内模型行顺序 = 官方目录顺序：' + vendorId);
	});
	const officialOrder = api.catalogModelNames();
	const renderedFlat = [];
	vendorKeys.forEach((vendorId) => {
		if (vendorId === '__custom') return;
		const node = vendorNodes.filter((one) => one.props.key === vendorId)[0];
		collect(node, 'dsb-model').forEach((one) => renderedFlat.push(one.props.key));
	});
	assert.deepStrictEqual(renderedFlat, plain(officialOrder).filter((name) => models[name] !== undefined), '目录所有官方行 = 同一份目录顺序');
	/* 平台编辑区「适用模型」下拉也走同一份官方目录顺序：直接打开下拉读候选 */
	api.setConfig({
		relayPlatforms: {
			'my-relay': { endpoint: '', tokenHeader: 'authorization', userIdHeader: '', balancePath: '', currency: 'CNY', balanceDivisor: 500000, models: [{ model: '', feeMultiplier: 1 }] }
		},
		relayPlatformOrder: ['my-relay']
	});
	const hookBucket2 = inst.makeHooks();
	const renderSettings = () => inst.withHooks(hookBucket2, () => api.SettingsSection({ t: t, useProjection: () => undefined, useSession: () => undefined, useSessions: () => undefined, useChat: () => undefined, sessionId: 'catalog-migration' }));
	let platformTree = renderSettings();
	const platformRow = collect(platformTree, 'dsb-platform-row').filter((one) => one.props.key === 'my-relay')[0];
	assert.ok(platformRow !== undefined, '平台行应渲染');
	const platformHead = collect(platformRow, 'dsb-platform-head')[0];
	assert.ok(platformHead !== undefined && typeof platformHead.props.onClick === 'function', '平台行应可点开');
	platformHead.props.onClick();
	platformTree = renderSettings();
	const platformRow2 = collect(platformTree, 'dsb-platform-row').filter((one) => one.props.key === 'my-relay')[0];
	const trigger = collect(platformRow2, 'dsb-select-btn').filter((one) => one.type === 'input')[0];
	assert.ok(trigger !== undefined, '平台编辑区应有模型下拉输入框');
	trigger.props.onFocus({ currentTarget: trigger });
	platformTree = renderSettings();
	const menu = collect(platformTree, 'dsb-select-menu')[0];
	assert.ok(menu !== undefined, '模型下拉应展开');
	const menuKeys = menu.children.map((one) => one.props.key);
	const expectedMenu = plain(officialOrder).filter((name) => models[name] !== undefined).concat(['my-custom-model']);
	assert.deepStrictEqual(menuKeys, expectedMenu, '平台下拉候选顺序 = 目录顺序（含自建组末尾）');
	console.log('5 展示顺序：厂商分组顺序、厂商内模型行与 catalogModelNames 完全一致');
}

/* ---------------------------------------------------------------- 6. 同一份已迁移配置重复加载（持久化后的默认价不漂） */
{
	const first = boot(oldConfig());
	const once = JSON.parse(JSON.stringify(first.api.snapshot().models['gemini-4-argon']));
	const again = boot(JSON.parse(first.store.get(CONFIG_KEY)));
	const twice = plain(again.api.snapshot().models['gemini-4-argon']);
	assert.deepStrictEqual(twice, once, '迁移后的 Argon 新默认价重复加载不再变化（不重复按汇率折算）');
	assert.strictEqual(again.api.snapshot().catalogResetVersion, first.api.CATALOG_RESET_VERSION, '重复加载标记保持');
	console.log('6 重复加载：迁移后的默认价稳定、不漂移');
}

/* ---------------------------------------------------------------- 7. 客户端内嵌目录与 docs/official-models.json 一致 */
{
	const inst = boot(undefined);
	const api = inst.api;
	const docs = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'official-models.json'), 'utf8'));
	const docsModels = {};
	docs.vendors.forEach((vendor) => {
		const names = [];
		vendor.models.forEach((model) => {
			docsModels[model.name] = model;
			names.push(model.name);
		});
		assert.deepStrictEqual(plain(api.catalogModelsOfVendor(vendor.id)), names, 'docs 厂商内顺序与客户端目录一致：' + vendor.id);
	});
	Object.keys(api.MODEL_PRESENTATION).forEach((name) => {
		const doc = docsModels[name];
		assert.ok(doc !== undefined, 'docs 缺少客户端目录模型：' + name);
		const price = api.MODEL_PRESENTATION[name].price;
		const tier = price.peak;
		const docTier = doc.tiered === true ? doc.peak : doc;
		assert.strictEqual(doc.currency, price.currency, name + ' 币种与 docs 一致');
		['input', 'cacheRead', 'cacheWrite', 'output'].forEach((field) => {
			const docValue = docTier[field] === undefined ? null : docTier[field];
			assert.strictEqual(tier[field], docValue, name + ' ' + field + ' 与 docs 一致');
		});
	});
	assert.deepStrictEqual(Object.keys(api.MODEL_PRESENTATION).sort(), Object.keys(docsModels).sort(), '客户端与 docs 模型集合一致');
	console.log('7 docs 一致性：厂商内顺序与每个模型的币种/价格逐字段一致');
}

/* ---------------------------------------------------------------- 8. Qwen4-Max 真实计费：无显式写时不多算 20 */
{
	const inst = boot(undefined);
	const api = inst.api;
	/* 生产字段：input = 未命中输入，cacheRead = 命中输入，cacheWrite = 显式缓存写入，output = 输出。 */
	const normal = api.costOf({ input: 1000, cacheRead: 2000, cacheWrite: 0, output: 1000 }, 'qwen4-max', Date.now(), 'official', 'peak', '');
	assert.ok(Math.abs(normal - 0.041) < 1e-12, 'Qwen4-Max 普通调用实算 0.041 元，实际 ' + normal);
	const hitOnly = api.costOf({ input: 0, cacheRead: 2000, cacheWrite: 0, output: 0 }, 'qwen4-max', Date.now(), 'official', 'peak', '');
	assert.ok(Math.abs(hitOnly - 0.001) < 1e-12, 'Qwen4-Max 纯缓存命中实算 0.001 元，实际 ' + hitOnly);
	const price = api.priceOf('qwen4-max');
	assert.strictEqual(price.peak.cacheWrite, 20, '价格库里的 Qwen4-Max cacheWrite = 20');
	console.log('8 Qwen4-Max 计费：普通调用 0.041 元（1000 miss + 2000 hit + 1000 out），纯缓存命中 0.001 元，无显式写不多算 20');
}

/* ---------------------------------------------------------------- 9. 汇率晚到：6.742 -> 7，以及重启后 7 -> 7.2 */
{
	const inst = boot(undefined);
	const api = inst.api;
	assert.strictEqual(api.snapshot().models['gemini-4-neon'].peak.input, conv(3), '播种先用内置 6.742');
	const writesBefore = inst.writes();
	api.refreshOfficialPrices(api.REFERENCE_RATE, 7);
	const cfg = api.snapshot().models;
	assert.strictEqual(cfg['gemini-4-neon'].peak.input, 21, '汇率 7：Neon CNY 21');
	assert.strictEqual(cfg['gemini-4-neon'].peak.cacheRead, 1.05, '汇率 7：Neon cacheRead 1.05');
	assert.strictEqual(cfg['gemini-4-neon'].peak.cacheWrite, null, '汇率 7：Neon cacheWrite 保持 null');
	assert.strictEqual(cfg['gemini-4-neon'].peak.output, 105, '汇率 7：Neon output 105');
	assert.strictEqual(cfg['gemini-4-neon'].base.peak.input, 3, 'Neon USD base 保持 3');
	assert.strictEqual(cfg['gpt-6.3-astra'].peak.input, 56, '汇率 7：GPT 6.3 CNY 56');
	assert.strictEqual(cfg['gpt-6.3-astra'].base.peak.input, 8, 'GPT 6.3 USD base 保持 8');
	assert.strictEqual(cfg['qwen4-max'].peak.input, 10, '国内 CNY 价不随汇率换算');
	assert.strictEqual(cfg['deepseek-flash'].peak.input, 2, 'DeepSeek 内嵌 CNY 参考价不动');
	assert.ok(inst.writes() > writesBefore, '汇率变化时只写一次配置');
	const writesAfterRate = inst.writes();
	api.refreshOfficialPrices(7, 7);
	assert.strictEqual(inst.writes(), writesAfterRate, '同一汇率重复调用不写盘');
	/* 模拟重启：持久化的是 7 的展示价，下一次余额返回 7.2 仍须更新 */
	const restarted = boot(JSON.parse(inst.store.get(CONFIG_KEY)));
	assert.strictEqual(restarted.api.snapshot().models['gemini-4-neon'].peak.input, 21, '重启先读持久化的 7 展示价');
	restarted.api.refreshOfficialPrices(restarted.api.REFERENCE_RATE, 7.2);
	const afterRestart = restarted.api.snapshot().models;
	assert.strictEqual(afterRestart['gemini-4-neon'].peak.input, 21.6, '重启后 7.2：Neon 21.6');
	assert.strictEqual(afterRestart['gemini-4-neon'].peak.cacheRead, 1.08, '重启后 7.2：Neon cacheRead 1.08');
	assert.strictEqual(afterRestart['gemini-4-neon'].peak.output, 108, '重启后 7.2：Neon output 108');
	assert.strictEqual(afterRestart['gpt-6.3-astra'].peak.input, 57.6, '重启后 7.2：GPT 57.6');
	assert.strictEqual(afterRestart['gemini-4-neon'].base.peak.input, 3, '重启后 base 仍是 USD 原值');
	console.log('9 汇率晚到：6.742→7 与重启后 7→7.2 都按官方 USD base 重算，同汇率不重复写盘');
}

/* ---------------------------------------------------------------- 10. 汇率刷新保护手动改价/0/倍率/本币选择 */
{
	const inst = boot(undefined);
	const api = inst.api;
	const models = plain(api.snapshot().models);
	models['gemini-4-neon'] = {
		tiered: false, currency: 'CNY', feeConfigured: true, feeMultiplier: 2.5,
		peak: { input: 99, cacheRead: 0, cacheWrite: 0, output: 199 },
		offPeak: { input: 99, cacheRead: 0, cacheWrite: 0, output: 199 },
		base: { currency: 'CNY', peak: { input: 99, cacheRead: 0, cacheWrite: 0, output: 199 }, offPeak: { input: 99, cacheRead: 0, cacheWrite: 0, output: 199 } }
	};
	models['gpt-6.3-astra'] = Object.assign({}, models['gpt-6.3-astra'], {
		currency: 'USD',
		peak: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
		offPeak: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 },
		base: { currency: 'USD', peak: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 }, offPeak: { input: 8, cacheRead: 0.4, cacheWrite: 10, output: 40 } }
	});
	api.setConfig({ models: models });
	api.refreshOfficialPrices(api.REFERENCE_RATE, 7);
	const after = api.snapshot().models;
	assert.strictEqual(after['gemini-4-neon'].peak.input, 99, '手动改价不动');
	assert.strictEqual(after['gemini-4-neon'].peak.cacheWrite, 0, '手动填 0 不动');
	assert.strictEqual(after['gemini-4-neon'].feeMultiplier, 2.5, '倍率不动');
	assert.strictEqual(after['gpt-6.3-astra'].currency, 'USD', '本币选择不动');
	assert.strictEqual(after['gpt-6.3-astra'].peak.input, 8, '本币选择后按 USD 原值显示');
	assert.strictEqual(after['qwen4-max'].peak.input, 10, '国内价不动');
	assert.strictEqual(after['deepseek-flash'].peak.input, 2, 'DeepSeek 内嵌 CNY 参考价不动');
console.log('10 汇率刷新：手动改价/0/倍率/本币选择/国内价/DeepSeek 均不动');
}

/* ---------------------------------------------------------------- 11. 实际保存汇率跨重启/重置/切币种 */
{
	const round2 = (value) => Math.round(Number(value) * 100) / 100;
	const storedAt = (rate) => {
		const inst = boot({ fxRate: rate, models: {} });
		return { inst: inst, saved: JSON.parse(inst.store.get(CONFIG_KEY)) };
	};
	const fresh = boot(undefined);
	assert.strictEqual(fresh.api.snapshot().fxRate, fresh.api.REFERENCE_RATE, '新装播种保存参考汇率');
	assert.strictEqual(fresh.api.snapshot().models['gemini-4-neon'].peak.input, conv(3), '新装按参考汇率播种 Neon');

	/* 6.9001 播种 → 重启 → 7.2：Neon 20.70 -> 21.60 */
	const first = storedAt(6.9001);
	assert.strictEqual(first.inst.api.snapshot().fxRate, 6.9001, '播种保存 fxRate=6.9001');
	assert.strictEqual(first.inst.api.snapshot().models['gemini-4-neon'].peak.input, 20.7, '6.9001 播种 Neon 20.70');
	const second = boot(first.saved);
	assert.strictEqual(second.api.snapshot().models['gemini-4-neon'].peak.input, 20.7, '重启先保留 6.9001 展示值');
	assert.strictEqual(second.api.liveRate(), 6.9001, '重启恢复上次展示汇率 6.9001');
	second.api.refreshOfficialPrices(second.api.REFERENCE_RATE, 7.2);
	assert.strictEqual(second.api.snapshot().models['gemini-4-neon'].peak.input, 21.6, '6.9001 重启后 7.2 Neon 21.60');
	assert.strictEqual(second.api.snapshot().fxRate, 7.2, '刷新后保存 fxRate=7.2');

	/* GPT 6.9004：重启后 7.2 仍按整组官方价更新 */
	const gpt = storedAt(6.9004);
	const gptRestart = boot(gpt.saved);
	assert.strictEqual(gptRestart.api.snapshot().models['gpt-6.3-astra'].peak.input, 55.2, '6.9004 播种 GPT 55.20');
	gptRestart.api.refreshOfficialPrices(gptRestart.api.REFERENCE_RATE, 7.2);
	assert.strictEqual(gptRestart.api.snapshot().models['gpt-6.3-astra'].peak.input, 57.6, '6.9004 重启后 7.2 GPT 57.60');
	assert.strictEqual(gptRestart.api.snapshot().models['gpt-6.3-astra'].peak.cacheRead, 2.88, 'GPT cacheRead 2.88');

	/* 单格改 0.01：不能被精确汇率误判为官方值 */
	const manual = storedAt(6.975);
	const edited = plain(manual.inst.api.snapshot().models);
	edited['gemini-4-neon'].peak.input = round2(edited['gemini-4-neon'].peak.input + 0.01);
	edited['gemini-4-neon'].offPeak.input = edited['gemini-4-neon'].peak.input;
	manual.inst.api.setConfig({ models: edited });
	manual.inst.api.refreshOfficialPrices(manual.inst.api.REFERENCE_RATE, 7.2);
	assert.strictEqual(manual.inst.api.snapshot().models['gemini-4-neon'].peak.input, edited['gemini-4-neon'].peak.input,
		'单格 +0.01 的自定义价必须保留');

	/* 旧配置无 fxRate：只认参考价/明确旧默认，不凭空补 fxRate */
	const legacy = boot({ models: {} });
	assert.strictEqual(legacy.api.snapshot().fxRate, undefined, '3.1.0 无 fxRate 不回填空值');
	legacy.api.refreshOfficialPrices(legacy.api.REFERENCE_RATE, 7.2);
	assert.strictEqual(legacy.api.snapshot().models['gemini-4-neon'].peak.input, 21.6, '旧配置参考价条目可更新');
	assert.strictEqual(legacy.api.snapshot().fxRate, 7.2, '旧配置刷新后记录实际汇率');

	/* 恢复默认 / 新播种：保存当前实际汇率，而不是参考价 */
	const resetInst = storedAt(7);
	const reset = resetInst.inst.api.resetPriceBook();
	resetInst.inst.api.setConfig({ models: reset.models, modelOrder: reset.modelOrder, fxRate: resetInst.inst.api.liveRate() });
	assert.strictEqual(resetInst.inst.api.liveRate(), 7, '重置前保留实际汇率 7');
	assert.strictEqual(resetInst.inst.api.snapshot().fxRate, 7, '恢复默认保存 fxRate=7');
	assert.strictEqual(resetInst.inst.api.snapshot().models['gemini-4-neon'].peak.input, 21, '恢复默认按 7 播种 Neon 21');

	/* 切币种：CNY→USD→CNY 使用保存的实际汇率，不漂移 */
	const switchInst = storedAt(6.9001);
	switchInst.inst.api.setModelCurrency('gemini-4-neon', 'USD');
	switchInst.inst.api.setModelCurrency('gemini-4-neon', 'CNY');
	const switched = switchInst.inst.api.snapshot();
	assert.strictEqual(switched.fxRate, 6.9001, '切币种不丢已保存汇率');
	assert.strictEqual(switched.models['gemini-4-neon'].peak.input, 20.7, 'CNY→USD→CNY 回到 6.9001 的 20.70');

	console.log('11 实际保存汇率：6.9001/GPT 6.9004 跨重启刷新、0.01 手动价保留、旧配置兼容、恢复默认/切币种正确');
}

console.log('\nCATALOG MIGRATION CHECKS PASSED');
