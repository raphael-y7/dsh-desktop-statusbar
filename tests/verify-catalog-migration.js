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
	'\t\texports.__test = { STORAGE_KEY, CATALOG_RESET_VERSION, CATALOG_BACKFILL_MODELS, CATALOG_RETIRED_MODELS, CATALOG_PRICE_UPDATES, PRICE_VERSION, PRICE_BACKFILL_VERSION, PRICE_BACKFILL_ADDED, MODEL_PRESENTATION, MODEL_MANUFACTURERS, DEFAULT_CATALOG_ORDER, REFERENCE_RATE, normalizeCatalogOrder, catalogModelsOfVendor, catalogModelNames, refreshOfficialPrices, loadConfig, snapshot, setConfig, SettingsSection, priceOf, costOf, liveRate, setModelCurrency, resetPriceBook, zh };\n' + marker);

const CONFIG_KEY = 'dsh.desktopStatusBar.v1';
const plain = (value) => JSON.parse(JSON.stringify(value));
/* 3.1.2 新增 13 个 Qwen 主模型（PRICE_BACKFILL_ADDED version 11 名单）；Alibaba 16 条最终按 AA 指数重排。
 * 3.1.3 新增 gemini-helium（PRICE_BACKFILL_ADDED version 12 名单）。 */
const QWEN_OLD = ['qwen4-max', 'qwen3.8-flash', 'qwen3.8-27b'];
const QWEN_NEW = [
	'qwen3.8-max', 'qwen3.8-2.4t-a95b', 'qwen4-35b-a3b', 'qwen3.7-max', 'qwen3.6-27b',
	'qwen3.6-35b-a3b', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.6-plus', 'qwen3.6-flash',
	'qwen3.5-omni-plus', 'qwen3.5-omni-flash', 'qwen3.8-omni-flash'
];
/** 3.1.2 按 AA 智力指数重排后的 Alibaba 16 条完整顺序（.team/rank312/scores.json 的 alibabaOrder）。 */
const ALIBABA_ORDER = [
	'qwen4-max', 'qwen3.8-max', 'qwen4-35b-a3b', 'qwen3.8-flash', 'qwen3.8-27b', 'qwen3.8-2.4t-a95b',
	'qwen3.7-max', 'qwen3.6-27b', 'qwen3.6-35b-a3b', 'qwen3.7-plus', 'qwen3.7-flash', 'qwen3.6-plus',
	'qwen3.6-flash', 'qwen3.5-omni-plus', 'qwen3.5-omni-flash', 'qwen3.8-omni-flash'
];
const QWEN_ALL = ALIBABA_ORDER;

/** 3.1.1 旧目录（35 条）价格书夹具：从当前 docs 目录去掉 13 个新增 Qwen 后按官方价造出。 */
function old311Models() {
	const docs = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'official-models.json'), 'utf8'));
	const tierOf = (tier) => ({
		input: tier.input === undefined ? null : tier.input,
		cacheRead: tier.cacheRead === undefined ? null : tier.cacheRead,
		cacheWrite: tier.cacheWrite === undefined ? null : tier.cacheWrite,
		output: tier.output === undefined ? null : tier.output
	});
	const convertTier = (tier) => {
		const convert = (value) => (value === null || value === undefined ? null : conv(value));
		return { input: convert(tier.input), cacheRead: convert(tier.cacheRead), cacheWrite: convert(tier.cacheWrite), output: convert(tier.output) };
	};
	const book = {};
	docs.vendors.forEach((vendor) => {
		vendor.models.forEach((model) => {
			if (QWEN_NEW.indexOf(model.name) !== -1 || model.name === 'gemini-helium') return;
			const tiered = model.tiered === true;
			const rawPeak = tierOf(tiered ? model.peak : model);
			const rawOffPeak = tiered ? tierOf(model.offPeak) : Object.assign({}, rawPeak);
			const currency = model.currency === undefined ? 'CNY' : model.currency;
			if (currency === 'USD') {
				const peak = convertTier(rawPeak);
				const offPeak = tiered ? convertTier(rawOffPeak) : Object.assign({}, peak);
				book[model.name] = {
					tiered: tiered, currency: 'CNY', peak: peak, offPeak: offPeak,
					base: { currency: 'USD', peak: rawPeak, offPeak: rawOffPeak }
				};
			} else {
				book[model.name] = {
					tiered: tiered, currency: 'CNY', peak: rawPeak, offPeak: rawOffPeak,
					base: { currency: 'CNY', peak: Object.assign({}, rawPeak), offPeak: Object.assign({}, rawOffPeak) }
				};
			}
		});
	});
	return book;
}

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
	priceVersion: 12,
	currency: 'CNY',
	contextMeter: true,
	priceConfigured: true,
	segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
	hidden: [],
	models: {
		'claude-fable-5.1': { tiered: false, currency: 'CNY', peak: { input: 67.42, cacheRead: 1.69, cacheWrite: 84.28, output: 337.12 }, offPeak: { input: 67.42, cacheRead: 1.69, cacheWrite: 84.28, output: 337.12 } },
		'gemini-4-argon': oldArgonEntry(),
		'gemini-3.8-flash': { tiered: false, currency: 'CNY', peak: { input: 5.06, cacheRead: 0.51, cacheWrite: null, output: 25.28 }, offPeak: { input: 5.06, cacheRead: 0.51, cacheWrite: null, output: 25.28 } },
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
			models: [{ model: 'my-custom-model', feeMultiplier: 1 }]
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
		'anthropic', 'openai', 'google', 'deepseek', 'alibaba', 'minimax', 'moonshot', 'muse', 'zhipu', 'xai', 'xiaomi'
	], '3.1.3 厂商常用排序：前五 anthropic, openai, google, deepseek, alibaba 固定');
	const EXPECTED_MODELS = {
		anthropic: ['claude-fable-5.2', 'claude-opus-5.5', 'claude-sonnet-5.5', 'claude-fable-5.1', 'claude-haiku-5.5'],
		openai: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6-astra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6-luna'],
		google: ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon'],
		minimax: ['MiniMax-M4'],
		moonshot: ['kimi-k3.1-pro-highspeed', 'kimi-k3.1-pro', 'kimi-k3'],
		muse: ['muse-wonder-1.0', 'muse-spark-1.3'],
		alibaba: QWEN_ALL,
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
		'gemini-helium': ['USD', 1.5, 0.075, null, 7.5],
		'gemini-4-hydrogen': ['USD', 1.5, 0.075, null, 7.5],
		'gemini-4-argon': ['USD', 4, 0.2, null, 20],
		'qwen4-max': ['CNY', 10, 0.5, 20, 30],
		'qwen3.8-flash': ['CNY', 0.8, null, null, 2.7],
		'qwen3.8-27b': ['CNY', 3, null, null, 12],
		'qwen4-35b-a3b': ['CNY', 0.4, 0.02, 0.5, 2.4],
		'qwen3.8-max': ['CNY', 12, 1.5, 15, 36],
		'qwen3.8-2.4t-a95b': ['CNY', 12, 1.5, 15, 36],
		'qwen3.7-max': ['CNY', 12, 2.4, 15, 36],
		'qwen3.7-plus': ['CNY', 2, 0.4, 2.5, 8],
		'qwen3.7-flash': ['CNY', 0.6, 0.12, 0.75, 2.4],
		'qwen3.6-plus': ['CNY', 2, 0.2, 2.5, 12],
		'qwen3.6-flash': ['CNY', 1.2, 0.12, 1.5, 7.2],
		'qwen3.6-27b': ['CNY', 3, null, null, 18],
		'qwen3.6-35b-a3b': ['CNY', 1.8, null, null, 10.8],
		'qwen3.5-omni-plus': ['CNY', 7, null, null, 40],
		'qwen3.5-omni-flash': ['CNY', 2.2, null, null, 13.3],
		'qwen3.8-omni-flash': ['CNY', 0.8, 0.1, null, 2.7]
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

/* ---------------------------------------------------------------- 1b. gemini-3.8-flash 仅当仍是旧官方默认价且无自定义才清 */
{
	/* 有平台绑定 → 保留条目与绑定 */
	const boundCfg = oldConfig();
	boundCfg.relayPlatforms['my-relay'].models.push({ model: 'gemini-3.8-flash', feeMultiplier: 2 });
	const bound = boot(boundCfg).api.snapshot();
	assert.ok(bound.models['gemini-3.8-flash'] !== undefined, '1b 有平台绑定的 gemini-3.8-flash 条目保留');
	assert.ok(bound.relayPlatforms['my-relay'].models.some((one) => one.model === 'gemini-3.8-flash'), '1b 平台绑定保留');
	/* 用户改过价 → 保留 */
	const pricedCfg = oldConfig();
	pricedCfg.models['gemini-3.8-flash'].peak.input = 6;
	pricedCfg.models['gemini-3.8-flash'].offPeak.input = 6;
	const priced = boot(pricedCfg).api.snapshot();
	assert.ok(priced.models['gemini-3.8-flash'] !== undefined, '1b 用户改价的 gemini-3.8-flash 条目保留');
	assert.strictEqual(priced.models['gemini-3.8-flash'].peak.input, 6, '1b 用户改价数值保留');
	/* 用户改过倍率 → 保留 */
	const feeCfg = oldConfig();
	feeCfg.models['gemini-3.8-flash'].feeMultiplier = 2.5;
	const fee = boot(feeCfg).api.snapshot();
	assert.ok(fee.models['gemini-3.8-flash'] !== undefined, '1b 用户改过倍率的 gemini-3.8-flash 条目保留');
	assert.strictEqual(fee.models['gemini-3.8-flash'].feeMultiplier, 2.5, '1b 用户倍率保留');
	/* 条目已不在价目表、但平台绑定仍残留：清掉孤儿绑定 */
	const orphanCfg = oldConfig();
	delete orphanCfg.models['gemini-3.8-flash'];
	orphanCfg.relayPlatforms['my-relay'].models.push({ model: 'gemini-3.8-flash', feeMultiplier: 2 });
	const orphan = boot(orphanCfg).api.snapshot();
	assert.strictEqual(orphan.relayPlatforms['my-relay'].models.some((one) => one.model === 'gemini-3.8-flash'), false,
		'1b 条目缺失时清除 gemini-3.8-flash 的孤儿平台绑定');
	assert.strictEqual(orphan.relayPlatforms['my-relay'].models.some((one) => one.model === 'my-custom-model'), true,
		'1b 清孤儿绑定不影响其它平台绑定');
	console.log('1b gemini-3.8-flash：改价 / 改倍率 / 平台绑定 → 保留；默认无自定义才清');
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
	persisted.catalogOrder = ['xiaomi', 'anthropic', 'openai', 'google', 'deepseek', 'alibaba', 'minimax', 'moonshot', 'muse', 'zhipu', 'xai', '__custom'];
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
	assert.strictEqual(Object.keys(docsModels).length, 49, 'docs 官方目录总条目数应为 49');
	assert.strictEqual(Object.keys(api.MODEL_PRESENTATION).length, 49, '客户端官方目录总条目数应为 49');
	const docsFlat = [];
	docs.vendors.forEach((vendor) => { vendor.models.forEach((model) => { docsFlat.push(model.name); }); });
	assert.deepStrictEqual(Object.keys(api.MODEL_PRESENTATION), docsFlat, '客户端 MODEL_PRESENTATION 键序 = docs 厂商顺序 + 厂商内顺序');
	assert.deepStrictEqual(plain(api.snapshot().modelOrder), docsFlat, '新装默认 modelOrder = 常用厂商顺序展开');
	assert.deepStrictEqual(plain(api.DEFAULT_CATALOG_ORDER), docs.vendors.map((vendor) => vendor.id).concat(['__custom']), 'DEFAULT_CATALOG_ORDER = docs 厂商常用顺序 + __custom');
	assert.strictEqual(api.catalogModelsOfVendor('alibaba').length, 16, 'Alibaba 应为 16 条');
	assert.strictEqual(docs.vendors.filter((vendor) => vendor.id === 'alibaba')[0].models.length, 16, 'docs Alibaba 应为 16 条');
	assert.strictEqual(docs.generatedAt, '2026-12-20', 'docs JSON 快照日期 generatedAt=2026-12-20');
	assert.strictEqual(docs.verifiedAt, '2026-12-20', 'docs JSON 快照日期 verifiedAt=2026-12-20');
	assert.ok(String(docs.pruning).indexOf('49 款模型') !== -1, 'docs JSON pruning 汇总应为 49 款模型');
	assert.ok(String(docs.pruning).includes('厂商默认顺序按常用排序') && !String(docs.pruning).includes('默认顺序参考 Artificial Analysis'), 'docs JSON pruning 不再称默认顺序参考 AA 指数');
	const alibabaVendor = docs.vendors.filter((vendor) => vendor.id === 'alibaba')[0];
	assert.ok(String(alibabaVendor.retention).indexOf('16') !== -1, 'docs JSON alibaba.retention 应写明 16 条');
	assert.deepStrictEqual(docs.vendors.map((vendor) => vendor.id), [
		'anthropic', 'openai', 'google', 'deepseek', 'alibaba', 'minimax', 'moonshot', 'muse', 'zhipu', 'xai', 'xiaomi'
	], 'docs 厂商顺序为 3.1.3 常用排序（前五 anthropic, openai, google, deepseek, alibaba）');
	assert.deepStrictEqual(alibabaVendor.models.map((model) => model.name), ALIBABA_ORDER, 'docs Alibaba 16 条严格按 AA 分数重排');
	const aaModelOf = (name) => docsModels[name];
	assert.strictEqual(aaModelOf('qwen3.8-max').aaIndex, 33.6861915246676, 'qwen3.8-max AA index');
	assert.strictEqual(aaModelOf('qwen4-35b-a3b').aaIndex, 24.714610711491, 'qwen4-35b-a3b AA index');
	assert.strictEqual(aaModelOf('deepseek-flash').aaIndex, 40.6424255197576, 'deepseek-flash AA index 1214');
	assert.strictEqual(aaModelOf('deepseek-flash').aaModel, 'DeepSeek V4.1 Flash 1214 (Max)', 'deepseek-flash AA model 1214');
	assert.strictEqual(aaModelOf('deepseek-flash').aaSlug, 'deepseek-v4-1-flash', 'deepseek-flash AA slug');
	assert.strictEqual(aaModelOf('deepseek-flash').aaVerifiedAt, '2026-12-17', 'deepseek-flash AA verified date');
	const heliumDoc = aaModelOf('gemini-helium');
	assert.ok(heliumDoc !== undefined, 'docs 收录 gemini-helium');
	assert.deepStrictEqual([heliumDoc.currency, heliumDoc.input, heliumDoc.cacheRead, heliumDoc.cacheWrite, heliumDoc.output], ['USD', 1.5, 0.075, null, 7.5], 'gemini-helium 价格与 docs 一致');
	assert.strictEqual(heliumDoc.verifiedAt, '2026-12-20', 'gemini-helium 核实日期 2026-12-20');
	assert.strictEqual(heliumDoc.priceStatus, 'official', 'gemini-helium priceStatus official');
	assert.strictEqual(heliumDoc.note, '仅隐式缓存。', 'gemini-helium 备注');
	assert.strictEqual(heliumDoc.aaStatus, 'verified', 'gemini-helium aaStatus verified');
	assert.strictEqual(heliumDoc.aaIndex, 55, 'gemini-helium aaIndex 55');
	assert.strictEqual(heliumDoc.aaModel, 'Gemini Helium (Xhigh)', 'gemini-helium aaModel');
	assert.strictEqual(heliumDoc.aaSlug, 'gemini-helium', 'gemini-helium aaSlug');
	assert.strictEqual(heliumDoc.aaConfig, 'Xhigh', 'gemini-helium aaConfig');
	assert.strictEqual(heliumDoc.aaSource, 'https://artificialanalysis.ai/models/gemini-helium', 'gemini-helium aaSource');
	assert.strictEqual(heliumDoc.aaVerifiedAt, '2026-12-20', 'gemini-helium aaVerifiedAt');
	assert.deepStrictEqual(plain(api.catalogModelsOfVendor('google')), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-argon'], 'Google 5 条按 AA 顺序：gemini-helium 排在 carbon 后、hydrogen 前');
	const vendorOrder = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'vendor-intelligence-order.json'), 'utf8'));
	assert.deepStrictEqual(vendorOrder.map((one) => one.vendorId), [
		'anthropic', 'openai', 'google', 'deepseek', 'alibaba', 'minimax', 'moonshot', 'muse', 'zhipu', 'xai', 'xiaomi'
	], 'vendor-intelligence-order.json 厂商顺序 3.1.3 常用排序');
	const expectedVendorLabels = ['Anthropic', 'OpenAI', 'Google', 'DeepSeek', 'Alibaba', 'MiniMax', 'Moonshot', 'Meta', 'Zhipu', 'xAI', 'Xiaomi'];
	assert.deepStrictEqual(docs.vendors.map((vendor) => vendor.label), expectedVendorLabels,
		'docs JSON 厂商 label 统一为 UI 英文短名');
	assert.deepStrictEqual(vendorOrder.map((one) => one.vendorLabel), expectedVendorLabels,
		'vendor-intelligence-order.json vendorLabel 统一为 UI 英文短名');
	assert.deepStrictEqual(aaModelOf('gpt-6.3-astra').inferredFields, ['cacheWrite'],
		'gpt-6.3-astra 的推定 cacheWrite 用 inferredFields 标出（与 MD 推定一致）');
	assert.ok(String(docs.inferredFields).includes('推定'), 'docs JSON 顶层说明 inferredFields 为推定字段标记');
	const deepseekRow = vendorOrder.filter((one) => one.vendorId === 'deepseek')[0];
	assert.strictEqual(deepseekRow.model, 'DeepSeek V4.1 Flash 1214 (Max)', 'vendor-order deepseek 最高分模型 1214');
	assert.strictEqual(deepseekRow.aaModelSlug, 'deepseek-v4-1-flash', 'vendor-order deepseek 最高分模型 slug');
	assert.strictEqual(deepseekRow.aaIndex, 40.6424255197576, 'vendor-order deepseek 最高分');
	assert.strictEqual(deepseekRow.verifiedAt, '2026-12-17', 'vendor-order deepseek 核实日期');
	const vendorMd = fs.readFileSync(path.join(__dirname, '..', 'docs', 'vendor-intelligence-order.md'), 'utf8');
	assert.ok(vendorMd.includes('# 厂商默认排序参考（3.1.3，数据快照 2026-12-17）'), 'vendor-intelligence-order.md 标题含 3.1.3 与快照日期');
	assert.ok(vendorMd.includes('前五固定为 `anthropic`、`openai`、`google`、`deepseek`、`alibaba`'), 'vendor-intelligence-order.md 写明前五固定');
	assert.ok(vendorMd.includes('不再由该表指数决定'), 'vendor-intelligence-order.md 写明不再由 AA 指数决定');
	assert.ok(vendorMd.includes('厂商顺序与指数从高到低一致') === false, 'vendor-intelligence-order.md 不再声称厂商顺序与指数一致');
	assert.ok(vendorMd.includes('["anthropic","openai","google","deepseek","alibaba","minimax","moonshot","muse","zhipu","xai","xiaomi"]'), 'vendor-intelligence-order.md 厂商标识顺序为 3.1.3 常用排序');
	const vendorMdRows = vendorMd.split('\n')
		.filter((line) => /^\|\s*\d+\s*\|/.test(line))
		.map((line) => line.split('|')[3].trim().replace(/`/g, ''));
	assert.deepStrictEqual(vendorMdRows, ['anthropic', 'openai', 'google', 'deepseek', 'alibaba', 'minimax', 'moonshot', 'muse', 'zhipu', 'xai', 'xiaomi'], 'vendor-intelligence-order.md 主表行顺序与编号 = 3.1.3 常用排序');

	/* docs/official-models.md：版本标题、汇总、Alibaba 行数与顺序 */
	const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
	assert.strictEqual(pkg.version, '3.1.3', '发布版本已升 3.1.3');
	const md = fs.readFileSync(path.join(__dirname, '..', 'docs', 'official-models.md'), 'utf8');
	assert.ok(md.includes('# 官方模型价格参考（3.1.3，数据快照 2026-12-20）'), 'official-models.md 标题含 3.1.3 与快照日期 2026-12-20');
	assert.ok(md.includes('厂商顺序按常用排序（前五固定为 Anthropic、OpenAI、Google、DeepSeek、Alibaba，其余沿用旧序），厂商内顺序仍按 AA 指数/既有规则'), 'official-models.md 第3行说明 3.1.3 厂商常用排序规则');
	assert.ok(md.includes('覆盖 11 家厂商共 49 款模型'), 'official-models.md 汇总为 11 家厂商 49 款模型');
	assert.ok(md.includes('DeepSeek 在简体中文新装 / 人民币默认下沿用内嵌 CNY 参考价'),
		'official-models.md 补 DeepSeek 中文 CNY 默认注记');
	const mdSummaryIds = md.split('\n')
		.filter((line) => /^\|\s*\d+\s*\|/.test(line))
		.map((line) => line.split('|')[3].trim().replace(/`/g, ''));
	assert.deepStrictEqual(mdSummaryIds, ['anthropic', 'openai', 'google', 'deepseek', 'alibaba', 'minimax', 'moonshot', 'muse', 'zhipu', 'xai', 'xiaomi'], 'official-models.md 厂商汇总表顺序 = 3.1.3 常用排序');
	const summaryLine = md.split('\n').filter((line) => /^\|\s*5\s*\|\s*Alibaba\s*\|/.test(line))[0];
	assert.ok(summaryLine !== undefined, 'official-models.md 汇总表应有 Alibaba 行');
	assert.strictEqual(summaryLine.split('|').map((cell) => cell.trim())[4], '16', 'official-models.md 汇总表 Alibaba 条目数应为 16');
	const alibabaSection = md.split(/^## 5\. Alibaba\s*$/m)[1].split(/^## 6\./m)[0];
	assert.ok(alibabaSection.includes('共 16 条'), 'official-models.md Alibaba 小节说明应为共 16 条');
	const mdRows = [];
	alibabaSection.split('\n').forEach((line) => {
		const hit = /^\|\s*`([^`]+)`\s*\|/.exec(line);
		if (hit !== null) mdRows.push(hit[1]);
	});
	assert.strictEqual(mdRows.length, 16, 'official-models.md Alibaba 表格应为 16 行');
	assert.deepStrictEqual(mdRows, QWEN_ALL, 'official-models.md Alibaba 行顺序应与目录一致');
	console.log('7 docs 一致性：49 条 / Alibaba 16 条；JSON 与 MD 的版本、快照日期、汇总、顺序逐项一致');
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

/* ---------------------------------------------------------------- 11b. 3.1.0 缺 fxRate、按非参考汇率折算的旧条目仍能认出官方价（3.1.1 client S7） */
{
	const seed = boot(undefined);
	seed.api.setConfig({}); /* 先落盘当前默认配置，再模拟 3.1.0 老配置改写 */
	const stored = JSON.parse(seed.store.get(CONFIG_KEY));
	delete stored.fxRate;
	/* 3.1.0 在余额刷新拿到 7 后用 setModelCurrency 折算过：base 仍是 USD / CNY 原值，展示值按 7 折，但没落盘 fxRate */
	const neon = stored.models['gemini-4-neon'];
	neon.peak = { input: 21, cacheRead: 1.05, cacheWrite: null, output: 105 };
	neon.offPeak = Object.assign({}, neon.peak);
	const qwen = stored.models['qwen4-max'];
	qwen.currency = 'USD';
	qwen.peak = { input: 1.428571, cacheRead: 0.071429, cacheWrite: 2.857143, output: 4.285714 };
	qwen.offPeak = Object.assign({}, qwen.peak);
	/* 手动改过一格的条目不能被反推汇率误判成官方值 */
	const manualGpt = stored.models['gpt-6.3-astra'];
	manualGpt.peak = { input: 99, cacheRead: 2.8, cacheWrite: 70, output: 280 };
	manualGpt.offPeak = Object.assign({}, manualGpt.peak);

	const reloaded = boot(stored);
	const before = reloaded.api.snapshot();
	assert.strictEqual(before.fxRate, undefined, '3.1.0 老配置仍无 fxRate');
	assert.strictEqual(before.models['gemini-4-neon'].peak.input, 21, '载入时保留旧 7 折算展示值');
	reloaded.api.refreshOfficialPrices(reloaded.api.REFERENCE_RATE, 7.2);
	const after = reloaded.api.snapshot();
	assert.strictEqual(after.models['gemini-4-neon'].peak.input, 21.6, '按 7 折算的旧 USD 条目在 7.2 刷新 input');
	assert.strictEqual(after.models['gemini-4-neon'].peak.cacheRead, 1.08, '旧 USD 条目在 7.2 刷新 cacheRead');
	assert.strictEqual(after.models['gemini-4-neon'].peak.output, 108, '旧 USD 条目在 7.2 刷新 output');
	assert.strictEqual(after.models['gemini-4-neon'].base.currency, 'USD', '旧条目 base 仍保持 USD 原值');
	assert.strictEqual(after.models['qwen4-max'].currency, 'USD', 'CNY 官方条目仍按 USD 展示');
	assert.strictEqual(after.models['qwen4-max'].peak.input, 1.388889, '按 7 折算的 CNY→USD 旧条目在 7.2 刷新');
	assert.strictEqual(after.models['qwen4-max'].peak.output, 4.166667, 'CNY→USD 旧条目 output 在 7.2 刷新');
	assert.strictEqual(after.models['gpt-6.3-astra'].peak.input, 99, '手动改过的条目不被反推汇率误判');
	assert.strictEqual(after.fxRate, 7.2, '刷新后保存实际汇率');
	console.log('11b 3.1.0 缺 fxRate 旧条目（按 7 折算）：反推汇率识别并在 7.2 刷新，手动改价不动');
}

/* ---------------------------------------------------------------- 12. 3.1.1 → 3.1.2 升级补播（priceVersion 10 → 11） */
{
	const inst = boot(undefined);
	const api = inst.api;
	assert.strictEqual(api.PRICE_VERSION, 12, 'PRICE_VERSION 应为 12');
	assert.strictEqual(api.PRICE_BACKFILL_VERSION, 12, 'PRICE_BACKFILL_VERSION 应为 12');
	const v11 = api.PRICE_BACKFILL_ADDED.filter((one) => one.version === 11);
	assert.strictEqual(v11.length, 1, 'PRICE_BACKFILL_ADDED 有且只有一条 version 11');
	assert.deepStrictEqual(plain(v11[0].names), QWEN_NEW, 'version 11 补播名单 = 13 个新增 Qwen 主模型（保持原序，不随 Alibaba 重排）');
	const v12 = api.PRICE_BACKFILL_ADDED.filter((one) => one.version === 12);
	assert.strictEqual(v12.length, 1, 'PRICE_BACKFILL_ADDED 有且只有一条 version 12');
	assert.deepStrictEqual(plain(v12[0].names), ['gemini-helium'], 'version 12 补播名单 = gemini-helium');

	const oldBook = old311Models();
	assert.strictEqual(Object.keys(oldBook).length, 35, '3.1.1 旧目录夹具应为 35 条');
	assert.deepStrictEqual(QWEN_OLD.filter((name) => oldBook[name] === undefined), [], '旧目录夹具含旧三项 Qwen');
	const oldOrder = ['xiaomi', 'anthropic', 'openai', 'google', 'minimax', 'moonshot', 'muse', 'alibaba', 'zhipu', 'xai', 'deepseek', '__custom'];
	/* 目录版本已是当前（3），这里只验证 priceVersion 10→11 的补播路径；3.1.1/3.1.2 的真实目录重排见 15/16。 */
	const oldConfig311 = {
		version: 6, priceVersion: 10, catalogResetVersion: 3, currency: 'CNY',
		contextMeter: true, priceConfigured: true,
		segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
		hidden: [],
		models: oldBook,
		modelOrder: Object.keys(oldBook),
		catalogOrder: oldOrder,
		holidayDays: []
	};
	const upgraded = boot(oldConfig311);
	const cfg = upgraded.api.snapshot();
	assert.strictEqual(cfg.priceVersion, 12, '3.1.1（priceVersion=10）升级后 priceVersion 升到 12');
	assert.strictEqual(cfg.catalogResetVersion, inst.api.CATALOG_RESET_VERSION, 'priceVersion 补播不改 catalogResetVersion');
	assert.deepStrictEqual(plain(cfg.catalogOrder), oldOrder, 'priceVersion 补播不重置用户手动厂商顺序');
	assert.deepStrictEqual(plain(cfg.models['qwen4-max']), plain(oldBook['qwen4-max']), '已有 qwen4-max 价格不被覆盖');
	assert.strictEqual(cfg.models['qwen4-max'].peak.cacheWrite, 20, '已有 qwen4-max cacheWrite 保持 20，不被改成 12.5');
	assert.strictEqual(cfg.models['qwen4-max'].base.peak.cacheWrite, 20, 'qwen4-max 基准价 cacheWrite 仍 20');
	assert.deepStrictEqual(plain(cfg.models['qwen3.8-flash']), plain(oldBook['qwen3.8-flash']), '已有 qwen3.8-flash 价格不被覆盖');
	assert.strictEqual(cfg.models['qwen3.8-flash'].peak.cacheRead, null, 'qwen3.8-flash 既有 cacheRead null 不被补成 0.1');
	assert.strictEqual(cfg.models['qwen3.8-flash'].peak.cacheWrite, null, 'qwen3.8-flash 既有 cacheWrite null 不被补成 1.25');
	assert.strictEqual(cfg.models['qwen3.8-27b'].peak.cacheRead, null, 'qwen3.8-27b 既有 cacheRead null 不被覆盖');
	QWEN_ALL.forEach((name) => {
		assert.ok(cfg.models[name] !== undefined, '升级后 16 个 Qwen 主模型都在：' + name);
	});
	assert.deepStrictEqual(Object.keys(cfg.models).sort(), Object.keys(upgraded.api.MODEL_PRESENTATION).sort(),
		'升级后模型集合 = 旧 35 + 新增 13 + gemini-helium = 官方目录 49 条');
	QWEN_NEW.forEach((name) => {
		assert.ok(plain(cfg.modelOrder).indexOf(name) !== -1, '新增 Qwen 模型进入 modelOrder：' + name);
	});
	/* 抽查新增价格（顺序 input/cacheRead/cacheWrite/output；base 为官方原值） */
	const spot = {
		'qwen4-35b-a3b': [0.4, 0.02, 0.5, 2.4],
		'qwen3.8-max': [12, 1.5, 15, 36],
		'qwen3.8-2.4t-a95b': [12, 1.5, 15, 36],
		'qwen3.7-max': [12, 2.4, 15, 36],
		'qwen3.7-plus': [2, 0.4, 2.5, 8],
		'qwen3.7-flash': [0.6, 0.12, 0.75, 2.4],
		'qwen3.6-plus': [2, 0.2, 2.5, 12],
		'qwen3.6-flash': [1.2, 0.12, 1.5, 7.2],
		'qwen3.6-27b': [3, null, null, 18],
		'qwen3.6-35b-a3b': [1.8, null, null, 10.8],
		'qwen3.5-omni-plus': [7, null, null, 40],
		'qwen3.5-omni-flash': [2.2, null, null, 13.3],
		'qwen3.8-omni-flash': [0.8, 0.1, null, 2.7]
	};
	Object.keys(spot).forEach((name) => {
		const want = spot[name];
		const entry = cfg.models[name];
		assert.deepStrictEqual(
			[entry.peak.input, entry.peak.cacheRead, entry.peak.cacheWrite, entry.peak.output],
			want, '补播价格：' + name);
		assert.deepStrictEqual(
			[entry.base.peak.input, entry.base.peak.cacheRead, entry.base.peak.cacheWrite, entry.base.peak.output],
			want, '补播基准价：' + name);
	});

	/* 12b. 用户改过的 qwen4-max / qwen3.8-flash（价格、倍率、币种）升级不覆盖 */
	const userBook = old311Models();
	userBook['qwen4-max'] = {
		tiered: false, currency: 'USD', feeConfigured: true, feeMultiplier: 2.5,
		peak: { input: 99, cacheRead: 0.5, cacheWrite: 20, output: 30 },
		offPeak: { input: 99, cacheRead: 0.5, cacheWrite: 20, output: 30 },
		base: { currency: 'USD', peak: { input: 99, cacheRead: 0.5, cacheWrite: 20, output: 30 }, offPeak: { input: 99, cacheRead: 0.5, cacheWrite: 20, output: 30 } }
	};
	userBook['qwen3.8-flash'] = {
		tiered: false, currency: 'CNY', feeConfigured: true, feeMultiplier: 3,
		peak: { input: 1.5, cacheRead: null, cacheWrite: null, output: 4.5 },
		offPeak: { input: 1.5, cacheRead: null, cacheWrite: null, output: 4.5 },
		base: { currency: 'CNY', peak: { input: 1.5, cacheRead: null, cacheWrite: null, output: 4.5 }, offPeak: { input: 1.5, cacheRead: null, cacheWrite: null, output: 4.5 } }
	};
	const userUpgraded = boot(Object.assign({}, oldConfig311, { models: userBook, modelOrder: Object.keys(userBook) }));
	const userCfg = userUpgraded.api.snapshot();
	assert.deepStrictEqual(plain(userCfg.models['qwen4-max']), plain(userBook['qwen4-max']),
		'用户改过的 qwen4-max（价格 + 倍率 + USD 币种）升级后逐字段不动');
	assert.deepStrictEqual(plain(userCfg.models['qwen3.8-flash']), plain(userBook['qwen3.8-flash']),
		'用户改过的 qwen3.8-flash（价格 + 倍率 + 币种）升级后逐字段不动');
	assert.strictEqual(userCfg.models['qwen4-max'].currency, 'USD', 'qwen4-max 币种保持 USD');
	assert.strictEqual(userCfg.models['qwen4-max'].feeMultiplier, 2.5, 'qwen4-max 倍率保持 2.5');
	assert.strictEqual(userCfg.models['qwen3.8-flash'].feeMultiplier, 3, 'qwen3.8-flash 倍率保持 3');
	assert.strictEqual(userCfg.models['qwen4-35b-a3b'].peak.input, 0.4, '同次升级仍补播新模型');
	assert.deepStrictEqual(Object.keys(userCfg.models).sort(), Object.keys(userUpgraded.api.MODEL_PRESENTATION).sort(),
		'用户改价场景：新增 13 条补齐，模型集合仍是 49 条');
	console.log('12 3.1.1 → 3.1.2 升级补播：13 个新 Qwen 出现；旧三项原价（qwen4-max cacheWrite 20、qwen3.8-flash null）与用户改价/倍率/币种均不动');
}

/* ---------------------------------------------------------------- 12c. v11 → v12 升级：补 gemini-helium，不复活已删模型 */
{
	const fresh = boot(undefined).api.snapshot();
	const v11Models = plain(fresh.models);
	delete v11Models['gemini-helium'];
	delete v11Models['gemini-4-argon'];
	const v11Order = plain(fresh.modelOrder).filter((name) => name !== 'gemini-helium' && name !== 'gemini-4-argon');
	const v11 = Object.assign({}, plain(fresh), { priceVersion: 11, models: v11Models, modelOrder: v11Order });
	const upgraded = boot(v11);
	const upCfg = upgraded.api.snapshot();
	assert.strictEqual(upCfg.priceVersion, 12, 'v11 → v12 升级后 priceVersion 升到 12');
	assert.deepStrictEqual(plain(upCfg.models['gemini-helium']), plain(fresh.models['gemini-helium']), 'v11 → v12 升级按官方价补上 gemini-helium');
	assert.strictEqual(upCfg.models['gemini-4-argon'], undefined, 'v11 → v12 只补 gemini-helium，不复活用户删掉的 gemini-4-argon');
	assert.strictEqual(Object.keys(upCfg.models).length, 48, 'v11 → v12 升级后 = 49 - 1 条（用户删的 argon 不复活）');
	assert.ok(upCfg.modelOrder.indexOf('gemini-helium') >= 0, 'v11 → v12 补播的 gemini-helium 进入 modelOrder');
	assert.strictEqual(upCfg.modelOrder.indexOf('gemini-4-argon'), -1, 'v11 → v12 已删的 gemini-4-argon 不在 modelOrder');

	/* 升到 v12 之后用户再删 gemini-helium，重新加载不复活 */
	const afterDelete = plain(upCfg);
	delete afterDelete.models['gemini-helium'];
	afterDelete.modelOrder = afterDelete.modelOrder.filter((name) => name !== 'gemini-helium');
	const reloaded = boot(afterDelete).api.snapshot();
	assert.strictEqual(reloaded.models['gemini-helium'], undefined, 'v12 用户删掉 gemini-helium 不再补回');
	console.log('12c v11 → v12 升级补上 gemini-helium（carbon 后、hydrogen 前）；已删模型不复活，v12 后再删也不复活');
}

/* ---------------------------------------------------------------- 13. 新装 / 恢复默认：16 个 Qwen 全在 + 默认价格抽查 */
{
	const inst = boot(undefined);
	const api = inst.api;
	const fresh = api.snapshot().models;
	assert.strictEqual(Object.keys(fresh).length, 49, '新装价格库应为 49 条官方模型');
	QWEN_ALL.forEach((name) => {
		assert.ok(fresh[name] !== undefined, '新装包含 Qwen 主模型：' + name);
	});
	const pricesOf = (name) => [fresh[name].peak.input, fresh[name].peak.cacheRead, fresh[name].peak.cacheWrite, fresh[name].peak.output];
	assert.deepStrictEqual(pricesOf('qwen4-max'), [10, 0.5, 20, 30], '新装 qwen4-max 保持 10/0.5/20/30');
	assert.deepStrictEqual(pricesOf('qwen3.8-flash'), [0.8, null, null, 2.7], '新装 qwen3.8-flash 保持 0.8/null/null/2.7');
	assert.deepStrictEqual(pricesOf('qwen3.8-27b'), [3, null, null, 12], '新装 qwen3.8-27b 保持 3/null/null/12');
	assert.deepStrictEqual(pricesOf('qwen4-35b-a3b'), [0.4, 0.02, 0.5, 2.4], '新装 qwen4-35b-a3b 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.8-max'), [12, 1.5, 15, 36], '新装 qwen3.8-max 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.8-2.4t-a95b'), [12, 1.5, 15, 36], '新装 qwen3.8-2.4t-a95b 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.7-max'), [12, 2.4, 15, 36], '新装 qwen3.7-max 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.7-plus'), [2, 0.4, 2.5, 8], '新装 qwen3.7-plus 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.7-flash'), [0.6, 0.12, 0.75, 2.4], '新装 qwen3.7-flash 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.6-plus'), [2, 0.2, 2.5, 12], '新装 qwen3.6-plus 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.6-flash'), [1.2, 0.12, 1.5, 7.2], '新装 qwen3.6-flash 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.6-27b'), [3, null, null, 18], '新装 qwen3.6-27b 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.6-35b-a3b'), [1.8, null, null, 10.8], '新装 qwen3.6-35b-a3b 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.5-omni-plus'), [7, null, null, 40], '新装 qwen3.5-omni-plus 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.5-omni-flash'), [2.2, null, null, 13.3], '新装 qwen3.5-omni-flash 默认价');
	assert.deepStrictEqual(pricesOf('qwen3.8-omni-flash'), [0.8, 0.1, null, 2.7], '新装 qwen3.8-omni-flash 默认价');
	/* 恢复默认：删掉/改乱的新 Qwen 条目按官方目录找回 */
	const models = plain(fresh);
	delete models['qwen3.8-max'];
	models['qwen4-35b-a3b'].peak = { input: 99, cacheRead: 99, cacheWrite: 99, output: 99 };
	api.setConfig({ models: models, modelOrder: Object.keys(models) });
	const reset = api.resetPriceBook();
	QWEN_ALL.forEach((name) => {
		assert.ok(reset.models[name] !== undefined, '恢复默认包含 Qwen 主模型：' + name);
	});
	assert.strictEqual(reset.models['qwen3.8-max'].peak.input, 12, '恢复默认找回 qwen3.8-max 官方价');
	assert.strictEqual(reset.models['qwen3.8-max'].peak.output, 36, '恢复默认找回 qwen3.8-max 输出价');
	assert.strictEqual(reset.models['qwen4-35b-a3b'].peak.input, 0.4, '恢复默认覆盖被改乱的 qwen4-35b-a3b');
	assert.ok(plain(reset.modelOrder).indexOf('qwen3.8-max') !== -1, '恢复默认后 qwen3.8-max 进入 modelOrder');
	console.log('13 新装/恢复默认：16 个 Qwen 主模型齐全，旧三项与新增抽查价格正确');
}

/* ---------------------------------------------------------------- 13b. 恢复默认后官方非分档条目 offPeak:null，打开即保存不改 base（3.1.1 client S4） */
{
	const inst = boot({ fxRate: 7, models: {} });
	const api = inst.api;
	const reset = api.resetPriceBook();
	api.setConfig({ models: reset.models, modelOrder: reset.modelOrder, fxRate: api.liveRate() });
	const before = plain(api.snapshot().models['gemini-4-neon']);
	assert.ok(before !== undefined, '前置：恢复默认包含 gemini-4-neon');
	assert.strictEqual(before.base.currency, 'USD', '前置：base 锚定 USD');
	assert.strictEqual(before.peak.input, 21, '前置：恢复默认按当前汇率 7 播种 Neon 21');

	const DICT = api.zh;
	const t = (key) => (DICT[key] !== undefined ? DICT[key] : key);
	const hookBucket = inst.makeHooks();
	const props = { t: t, useProjection: () => undefined, useSession: () => undefined, useSessions: () => undefined, useChat: () => undefined, sessionId: 'catalog-migration-reset' };
	const render = () => inst.withHooks(hookBucket, () => api.SettingsSection(props));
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
	const buttonByLabel = (node, label) => collect(node, 'dsb-action').filter((one) => textOf(one) === label)[0];
	const cardOf = (tree, name) => collect(tree, 'dsb-model').filter((one) => one.props.key === name)[0];

	const tree0 = render();
	const editButton = buttonByLabel(cardOf(tree0, 'gemini-4-neon'), t('priceEdit'));
	assert.ok(editButton !== undefined && typeof editButton.props.onClick === 'function', '价格卡应有「修改」按钮');
	editButton.props.onClick();
	const tree1 = render();
	const saveButton = buttonByLabel(cardOf(tree1, 'gemini-4-neon'), t('priceSave'));
	assert.ok(saveButton !== undefined && typeof saveButton.props.onClick === 'function', '编辑态应有「保存」按钮');
	saveButton.props.onClick();
	const after = plain(api.snapshot().models['gemini-4-neon']);
	assert.deepStrictEqual(after.base, before.base, '打开即保存保留官方 USD base（不被 offPeak:null 重新锚定）');
	api.refreshOfficialPrices(api.REFERENCE_RATE, 7.2);
	const refreshed = plain(api.snapshot().models['gemini-4-neon']);
	assert.strictEqual(refreshed.peak.input, 21.6, '保存后汇率 7.2 仍按官方价刷新');
	assert.strictEqual(refreshed.base.peak.input, 3, '刷新后 base 仍是 USD 原值');
	console.log('13b 恢复默认（offPeak:null）后打开即保存不改 base，汇率刷新仍生效');
}

/* ---------------------------------------------------------------- 14. 老用户 priceVersion=5 升级：v5 清理不误删新收录的 Qwen 官方模型 */
{
	const legacyBook = old311Models();
	legacyBook['qwen3.8-max-0902'] = {
		tiered: false, currency: 'CNY',
		peak: { input: 12, cacheRead: 1.5, cacheWrite: 15, output: 36 },
		offPeak: { input: 12, cacheRead: 1.5, cacheWrite: 15, output: 36 },
		base: { currency: 'CNY', peak: { input: 12, cacheRead: 1.5, cacheWrite: 15, output: 36 }, offPeak: { input: 12, cacheRead: 1.5, cacheWrite: 15, output: 36 } }
	};
	const legacy = boot({
		version: 6, priceVersion: 5, catalogResetVersion: 3, currency: 'CNY',
		models: legacyBook, modelOrder: Object.keys(legacyBook), holidayDays: []
	});
	const cfg = legacy.api.snapshot();
	assert.strictEqual(cfg.priceVersion, 12, 'priceVersion=5 老用户升级后到 12');
	QWEN_ALL.forEach((name) => {
		assert.ok(cfg.models[name] !== undefined, 'v5 清理不误删新增官方 Qwen 模型：' + name);
	});
	assert.strictEqual(cfg.models['qwen3.8-max-0902'], undefined, '已下架的 Qwen 快照仍按清理名单移除');
	assert.strictEqual(cfg.models['qwen3.8-max'].peak.input, 12, '主线 qwen3.8-max 补播后保留');
	assert.strictEqual(Object.keys(cfg.models).length, 49, 'priceVersion=5 老用户升级后也是 49 条官方目录');
	console.log('14 priceVersion=5 老用户升级：v11 补播 + v5 清理后 16 个 Qwen 全在，已下架快照仍被清理');
}

/* ---------------------------------------------------------------- 15. CATALOG_RESET_VERSION 3：3.1.2 的旧 catalogOrder / modelOrder 按 3.1.3 常用排序重排 */
{
	const inst = boot(undefined);
	const api = inst.api;
	assert.strictEqual(api.CATALOG_RESET_VERSION, 3, 'CATALOG_RESET_VERSION 应为 3（3.1.3 厂商常用排序重排）');
	const docs = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'official-models.json'), 'utf8'));
	const namesByVendor = {};
	docs.vendors.forEach((vendor) => { namesByVendor[vendor.id] = vendor.models.map((model) => model.name); });
	/* 3.1.2 的旧 AA 厂商顺序：deepseek 第 9，xai 第 10。 */
	const oldVendorOrder = ['anthropic', 'openai', 'google', 'minimax', 'moonshot', 'muse', 'alibaba', 'zhipu', 'deepseek', 'xai', 'xiaomi'];
	const oldModelOrder = [];
	oldVendorOrder.forEach((id) => { oldModelOrder.push(...namesByVendor[id]); });
	assert.ok(oldVendorOrder.indexOf('deepseek') === 8 && oldVendorOrder.indexOf('xai') === 9, '前提：旧 3.1.2 的 catalogOrder 里 deepseek 第 9、xai 第 10');

	const legacyModels = plain(api.snapshot().models);
	legacyModels['qwen4-max'].peak.input = 99;
	legacyModels['qwen4-max'].offPeak.input = 99;
	legacyModels['qwen4-max'].feeConfigured = true;
	legacyModels['qwen4-max'].feeMultiplier = 2.5;
	const userEdited = plain(legacyModels['qwen4-max']);
	const legacy = boot({
		version: 6, priceVersion: 11, catalogResetVersion: 2, currency: 'CNY',
		contextMeter: true, priceConfigured: true,
		segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
		hidden: [], models: legacyModels, modelOrder: oldModelOrder,
		catalogOrder: oldVendorOrder.concat(['__custom']), holidayDays: []
	});
	const cfg = legacy.api.snapshot();
	assert.strictEqual(cfg.catalogResetVersion, 3, '旧 3.1.2（catalogResetVersion=2）升级后 catalogResetVersion 升到 3');
	assert.deepStrictEqual(plain(cfg.catalogOrder), plain(legacy.api.DEFAULT_CATALOG_ORDER),
		'旧 3.1.2 的 catalogOrder 重新按 3.1.3 常用排序生成');
	assert.strictEqual(cfg.catalogOrder.indexOf('deepseek'), 3, '重排后 deepseek 第 4 位（ index 3 ）');
	assert.strictEqual(cfg.catalogOrder.indexOf('alibaba'), 4, '重排后 alibaba 第 5 位（ index 4 ）');
	assert.deepStrictEqual(plain(cfg.modelOrder), Object.keys(legacy.api.MODEL_PRESENTATION),
		'旧 3.1.2 的 modelOrder 重新按新目录顺序生成');
	assert.deepStrictEqual(plain(cfg.modelOrder).filter((name) => QWEN_ALL.indexOf(name) !== -1), ALIBABA_ORDER,
		'modelOrder 中 Alibaba 16 条按 AA 新序不变');
	assert.deepStrictEqual(plain(cfg.models['qwen4-max']), userEdited, '旧 3.1.2 的用户改价在重排后仍保留');
	console.log('15 CATALOG_RESET_VERSION 3：3.1.2 的旧 catalogOrder/modelOrder 按 3.1.3 常用排序重排，用户改价保留');
}

/* ---------------------------------------------------------------- 16. 3.1.1 用户删 GLM-5.4 后 3.1.2/3.1.3 升级不复活（3.1.2 S2 回归） */
{
	const deletedBook = old311Models();
	const deletedNames = ['gpt-6.3-astra', 'MiniMax-M4', 'GLM-5.4', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-argon', 'qwen4-max'];
	deletedNames.forEach((name) => { delete deletedBook[name]; });
	assert.strictEqual(deletedBook['GLM-5.4'], undefined, '前提：3.1.1 用户删了 GLM-5.4');

	/* case A：3.1.1 用户（catalogResetVersion=1，priceVersion=10）升 3.1.3 —— priceVersion 10→11 只补 13 个 Qwen，
	   不跑 3.1.1 的 CATALOG_BACKFILL_MODELS，已删的 8 个旧补播模型不复活。 */
	const from311 = boot({
		version: 6, priceVersion: 10, catalogResetVersion: 1, currency: 'CNY',
		contextMeter: true, priceConfigured: true,
		segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
		hidden: [], models: plain(deletedBook), modelOrder: Object.keys(deletedBook),
		catalogOrder: ['anthropic', 'openai', 'google', 'minimax', 'moonshot', 'muse', 'alibaba', 'zhipu', 'deepseek', 'xai', 'xiaomi', '__custom'],
		holidayDays: []
	});
	const after311 = from311.api.snapshot();
	assert.strictEqual(after311.models['GLM-5.4'], undefined, '3.1.1 用户删的 GLM-5.4 升 3.1.3 不复活');
	deletedNames.forEach((name) => {
		assert.strictEqual(after311.models[name], undefined, '3.1.1 用户删的旧补播模型升 3.1.3 不复活：' + name);
	});
	assert.strictEqual(after311.models['qwen3.8-max'] !== undefined, true, '3.1.1 用户升 3.1.3 仍按 v11 补播新增 Qwen');
	assert.strictEqual(after311.catalogResetVersion, 3, '3.1.1 用户升 3.1.3 后 catalogResetVersion 到 3');
	assert.deepStrictEqual(plain(after311.catalogOrder), plain(from311.api.DEFAULT_CATALOG_ORDER),
		'3.1.1 用户升 3.1.3 的 catalogOrder 按 3.1.3 常用排序');
	assert.strictEqual(Object.keys(after311.models).length, 41, '3.1.1 用户删 8 条 + 13 条新 Qwen + gemini-helium 后 = 49 - 8 条');

	/* case B：3.1.2 用户（catalogResetVersion=2，priceVersion=11）升 3.1.3 只重排，同样不复活。 */
	const fullDeletedBook = plain(from311.api.snapshot().models);
	deletedNames.forEach((name) => { delete fullDeletedBook[name]; });
	const from312 = boot({
		version: 6, priceVersion: 11, catalogResetVersion: 2, currency: 'CNY',
		contextMeter: true, priceConfigured: true,
		segments: ['status', 'counts', 'cacheHit', 'tps', 'ttft', 'sessionTime', 'lastCost', 'cost', 'balance'],
		hidden: [], models: fullDeletedBook, modelOrder: Object.keys(fullDeletedBook),
		catalogOrder: ['anthropic', 'openai', 'google', 'minimax', 'moonshot', 'muse', 'alibaba', 'zhipu', 'deepseek', 'xai', 'xiaomi', '__custom'],
		holidayDays: []
	});
	const after312 = from312.api.snapshot();
	assert.strictEqual(after312.models['GLM-5.4'], undefined, '3.1.2 用户删的 GLM-5.4 升 3.1.3 不复活');
	assert.strictEqual(Object.keys(after312.models).length, 41, '3.1.2 用户升 3.1.3 不补回已删模型（41 条）');

	/* 对照：3.1.0 旧用户（catalogResetVersion 缺失）仍走 3.1.1 全量迁移：GLM-5.4 会被补回。 */
	const from310 = boot(oldConfig());
	assert.ok(from310.api.snapshot().models['GLM-5.4'] !== undefined, '3.1.0 旧用户（catalogResetVersion 缺失）仍走全量迁移：GLM-5.4 补回');
	/* 3.1.1 data S5：gemini-4-argon 只是改价，不放进补播名单；3.1.0 用户删掉后升级不得回填 */
	assert.strictEqual(from310.api.CATALOG_BACKFILL_MODELS.indexOf('gemini-4-argon'), -1,
		'CATALOG_BACKFILL_MODELS 不含已有改价模型 gemini-4-argon');
	assert.ok(from310.api.CATALOG_PRICE_UPDATES['gemini-4-argon'] !== undefined,
		'gemini-4-argon 改价仍由 CATALOG_PRICE_UPDATES 负责');
	const argonDeletedBook = oldConfig();
	delete argonDeletedBook.models['gemini-4-argon'];
	argonDeletedBook.modelOrder = argonDeletedBook.modelOrder.filter((name) => name !== 'gemini-4-argon');
	const argonDeleted = boot(argonDeletedBook);
	assert.strictEqual(argonDeleted.api.snapshot().models['gemini-4-argon'], undefined,
		'3.1.0 用户删掉的 gemini-4-argon 升级不回填');
	assert.ok(argonDeleted.api.snapshot().models['gemini-4-neon'] !== undefined,
		'3.1.1 真正新增的模型（gemini-4-neon）仍补播');
	console.log('16 3.1.1 用户删 GLM-5.4 → 3.1.2/3.1.3 升级不复活；3.1.0 缺失标记仍走全量补播');
}

console.log('\nCATALOG MIGRATION CHECKS PASSED');
