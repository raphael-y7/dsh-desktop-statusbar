/**
 * 存储键迁移验证：改名前配置存在旧键 dsh.miniStatusBar.v1 里，
 * 新版本要能读到它、搬到新键，并且旧键保留（方便回退旧版本）。
 * 用法：node verify-migration.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..', 'lib', 'client.js');
const OLD_KEY = 'dsh.miniStatusBar.v1';
const NEW_KEY = 'dsh.desktopStatusBar.v1';

/** 用给定的 localStorage 内容加载一次插件，返回它的内部快照。
 *  `options.locale` = 宿主界面语言（'zh' / 'en' / 'ja' …）：给了就走一遍真实挂载 `apply(ctx)`，
 *  宿主语言只能在 `ctx.locale.getSnapshot().active` 里读到（模块工厂顶层执行时它还不可靠）。 */
function loadWith(entries, options) {
	let code = fs.readFileSync(PLUGIN, 'utf8');
	const marker = '\t\texports.apply = apply;';
	code = code.replace(marker, '\t\texports.__test = { STORAGE_KEY, LEGACY_STORAGE_KEY, CATALOG_RESET_VERSION, snapshot, setModelCurrency, costOf, refreshOfficialPrices, REFERENCE_RATE };\n' + marker);

	const store = new Map(Object.keys(entries).map((key) => [key, entries[key]]));
	const timers = options !== undefined && options !== null && options.timers !== undefined ? options.timers : null;
	const fakeWindow = {
		localStorage: {
			getItem: (k) => (store.has(k) ? store.get(k) : null),
			setItem: (k, v) => { store.set(k, v); },
			removeItem: (k) => { store.delete(k); }
		},
		setInterval: () => 0,
		clearInterval: () => {},
		setTimeout: (fn, ms) => (timers !== null && typeof timers.setTimeout === "function" ? timers.setTimeout(fn, ms) : 0),
		clearTimeout: (id) => { if (timers !== null && typeof timers.clearTimeout === "function") timers.clearTimeout(id); },
		fetch: () => Promise.resolve({ json: () => Promise.resolve({}) })
	};
	let captured = null;
	fakeWindow.__ModuleLoader__ = { load: (entry) => { captured = entry; } };

	const sandbox = {
		window: fakeWindow,
		document: {
			querySelector: () => null,
			querySelectorAll: () => [],
			createElement: () => ({ dataset: {}, style: {}, appendChild() {} }),
			head: { appendChild() {} },
			body: {}
		},
		console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error,
		MutationObserver: function () { this.observe = () => {}; this.disconnect = () => {}; }
	};
	sandbox.globalThis = sandbox;
	vm.createContext(sandbox);
	vm.runInContext(code, sandbox, { filename: 'client.js' });

	const reactStub = {
		createElement: () => ({}),
		useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
		useEffect: () => {},
		useRef: () => ({ current: null }),
		useSyncExternalStore: (subscribe, snapshot) => snapshot(),
		useCallback: (fn) => fn,
		useMemo: (fn) => fn(),
		Fragment: Symbol('Fragment')
	};
	const mod = captured.factory((name) => {
		if (name === 'react') return reactStub;
		throw new Error('unexpected require: ' + name);
	});
	const api = mod.__test;
	if (options !== undefined && options !== null && typeof options.locale === 'string') {
		const active = options.locale;
		mod.apply({
			effect: (fn) => { fn(); },
			locale: {
				register: () => () => {},
				bind: () => (key) => key,
				getSnapshot: () => ({ active: active, locales: [{ id: 'zh', label: '中文', fallback: 'en' }, { id: 'en', label: 'English' }], revision: 0 })
			},
			slots: { inject: (name, run) => run(), register: () => {} }
		});
	}
	return { api, store, mod };
}

const LEGACY_CONFIG = JSON.stringify({
	version: 6, enabled: true, wrap: false, hidden: ['balance'], currency: 'CNY',
	models: { 'my-model': { tiered: false, peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }, offPeak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 } } },
	modelOrder: ['my-model']
});

/* 1. 只有旧键：内容要读得到，并搬到新键 */
{
	const { api, store } = loadWith({ [OLD_KEY]: LEGACY_CONFIG });
	assert.strictEqual(api.STORAGE_KEY, NEW_KEY, '插件应使用新键');
	assert.strictEqual(api.LEGACY_STORAGE_KEY, OLD_KEY, '应保留旧键常量用于迁移');
	const models = api.snapshot().models;
	assert.ok(models['my-model'] !== undefined, '旧键里的价格库应被读到');
	assert.ok(store.get(NEW_KEY) !== undefined, '迁移应把内容写进新键');
	const migrated = JSON.parse(store.get(NEW_KEY));
	assert.strictEqual(migrated.catalogResetVersion, api.CATALOG_RESET_VERSION, '3.1.1 目录迁移应写回新键');
	assert.ok(migrated.models['my-model'] !== undefined, '迁移后旧键里的价格条目仍在');
	assert.strictEqual(store.get(OLD_KEY), LEGACY_CONFIG, '旧键应保留（可回退旧版本）');
	console.log('旧键迁移：读到并搬到新键（含 3.1.1 目录迁移），旧键保留');
}

/* 2. 两个键都有：以新键为准 */
{
	const newer = JSON.stringify({ version: 6, wrap: true, hidden: [], models: {}, modelOrder: [] });
	const { api, store } = loadWith({ [OLD_KEY]: LEGACY_CONFIG, [NEW_KEY]: newer });
	assert.strictEqual(api.snapshot().models['my-model'], undefined, '不应混入旧键内容');
	assert.strictEqual(api.snapshot().contextMeter, true, '历史配置里没有 contextMeter 时默认开启');
	assert.strictEqual(store.get(OLD_KEY), LEGACY_CONFIG, '旧键不应被改写');
	console.log('新键优先：两键并存时用新键');
}

/* 3. 两个键都没有：走默认值，不报错 */
{
	const { api } = loadWith({});
	assert.ok(Array.isArray(api.snapshot().segments) && api.snapshot().segments.length > 0, '应有出厂默认段序');
	assert.strictEqual(api.snapshot().models['deepseek-flash'] !== undefined, true, '应有内嵌默认价格');
	console.log('全新安装：走默认值');
}

/* 4. 旧配置里还留着已下线的 tokens 段：读进来要丢掉，顺序与勾选不受影响 */
{
	const withTokens = JSON.stringify({
		version: 6, enabled: true, wrap: true, currency: 'CNY', models: {}, modelOrder: [],
		segments: ['status', 'tokens', 'counts', 'cost'],
		hidden: ['tokens', 'counts']
	});
	const { api } = loadWith({ [NEW_KEY]: withTokens });
	const segments = Array.prototype.slice.call(api.snapshot().segments);
	const hidden = Array.prototype.slice.call(api.snapshot().hidden);
	assert.strictEqual(segments.indexOf('tokens'), -1, 'tokens 段已下线，读进来要丢掉');
	assert.deepStrictEqual(segments.slice(0, 3), ['status', 'counts', 'cost'], '其余段的顺序不变');
	assert.strictEqual(segments.length, 9, '缺的段补到末尾（共 9 段），实际 ' + segments.length);
	assert.strictEqual(hidden.indexOf('tokens'), -1, '勾选状态里也不该留下 tokens');
	assert.deepStrictEqual(hidden, ['counts'], '其余勾选状态原样保留');
	console.log('下线字段：旧配置里的 tokens 被丢掉，顺序与勾选不受影响');
}

/* 4. 空闲价被写坏（旧版取消勾选「峰谷计价」时把空闲价复制成高峰价）→ 按参考价补回 */
{
	const flat = (input, cacheRead, output) => ({ input: input, cacheRead: cacheRead, cacheWrite: 0, output: output });
	const broken = JSON.stringify({
		version: 6, priceVersion: 2, hidden: [], modelOrder: ['deepseek-v4-pro'],
		models: { 'deepseek-v4-pro': { tiered: true, peak: flat(9, 0.3, 27), offPeak: flat(9, 0.3, 27) } }
	});
	const { api } = loadWith({ [NEW_KEY]: broken });
	const one = api.snapshot().models['deepseek-v4-pro'];
	assert.strictEqual(one.offPeak.input, 4.5, '空闲输入价按参考价补回，实际 ' + one.offPeak.input);
	assert.strictEqual(one.offPeak.cacheRead, 0.15, '空闲缓存价补回，实际 ' + one.offPeak.cacheRead);
	assert.strictEqual(one.offPeak.output, 13.5, '空闲输出价补回，实际 ' + one.offPeak.output);
	assert.strictEqual(one.peak.input, 9, '高峰价不动');
	/* 全天同价的模型不修：两档本来就该一样 */
	const flatOne = JSON.stringify({
		version: 6, priceVersion: 2, hidden: [], modelOrder: ['my-model'],
		models: { 'my-model': { tiered: false, peak: flat(3, 0.3, 6), offPeak: flat(3, 0.3, 6) } }
	});
	const other = loadWith({ [NEW_KEY]: flatOne }).api.snapshot().models['my-model'];
	assert.strictEqual(other.peak.input, 3, '用户自建的模型不受影响');
	console.log('价格自愈：被写坏的空闲价按参考价补回，自建模型不动');
}

/* 5. 计价单位：**已有配置**（没有「首次按宿主语言初始化」标记）的默认币种恒为 CNY，
   与宿主语言无关；旧配置里的 USD / 非法值不当新安装处理。 */
{
	const usd = JSON.stringify({ version: 6, currency: 'USD', hidden: [], models: {}, modelOrder: [] });
	assert.strictEqual(loadWith({ [NEW_KEY]: usd }).api.snapshot().currency, 'CNY', '已有配置的默认币种恒为 CNY（旧 USD 不当新安装）');
	const junk = JSON.stringify({ version: 6, currency: 'JPY', hidden: [], models: {}, modelOrder: [] });
	assert.strictEqual(loadWith({ [NEW_KEY]: junk }).api.snapshot().currency, 'CNY', '非法币种同样回落 CNY');
	const none = JSON.stringify({ version: 6, hidden: [], models: {}, modelOrder: [] });
	assert.strictEqual(loadWith({ [NEW_KEY]: none }).api.snapshot().currency, 'CNY', '没配过就是 CNY');
	assert.strictEqual(loadWith({ [NEW_KEY]: usd }, { locale: 'en' }).api.snapshot().currency, 'CNY', '旧配置在英文宿主下仍是 CNY（不当新安装）');
	console.log('计价单位：已有配置默认恒 CNY（旧 USD / 非法值 / 缺省 / 英文宿主都一样）');
}

/* 5b. 条目币种：没带的条目按默认币种落成显式值；**条目自带的币种读回原样保留**
   （手选过币种的条目重载后不能被折回默认币种），数值、倍率、手动 0 价一字不动。 */
{
	const legacyCur = JSON.stringify({ version: 6, currency: 'USD', hidden: [], modelOrder: ['my-model'],
		models: { 'my-model': { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }, offPeak: null } } });
	const migratedCur = loadWith({ [NEW_KEY]: legacyCur }).api.snapshot();
	assert.strictEqual(migratedCur.currency, 'CNY', '全局字段固定 CNY（3.0.4 基线口径）');
	assert.strictEqual(migratedCur.models['my-model'].currency, 'CNY', '无币种条目按默认 CNY 落成显式 currency');
	const mixedCur = JSON.stringify({ version: 6, currency: 'CNY', hidden: [], modelOrder: ['a', 'b'],
		models: {
			a: { currency: 'USD', feeMultiplier: 2.5, peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }, offPeak: null },
			b: { peak: { input: 1, cacheRead: 0, cacheWrite: 0, output: 2 }, offPeak: null }
		} });
	const mixedSnap = loadWith({ [NEW_KEY]: mixedCur }, { locale: 'en' }).api.snapshot();
	assert.strictEqual(mixedSnap.models.a.currency, 'USD', '条目自带 USD 读回仍是 USD（不折成 CNY）');
	assert.strictEqual(mixedSnap.models.a.peak.input, 1, 'USD 条目数值原样（不按汇率折算）');
	assert.strictEqual(mixedSnap.models.a.peak.cacheWrite, 0, '手动填的 0 价保留');
	assert.strictEqual(mixedSnap.models.a.feeMultiplier, 2.5, '倍率保留');
	assert.strictEqual(mixedSnap.models.a.base.currency, 'USD', '基准价与条目同为 USD');
	assert.strictEqual(mixedSnap.models.a.base.peak.input, 1, 'base 保留原始 USD 值');
	assert.strictEqual(mixedSnap.models.b.currency, 'CNY', '没带的条目落成默认币种');
	assert.strictEqual(mixedSnap.currency, 'CNY', '默认币种字段不被条目值改写');
	console.log('条目币种：无币种落 CNY · 自带 USD 读回仍是 USD（数值/0 价/倍率不动）· 默认字段不被改写');
}

/* 6. 全新安装：默认币种跟随宿主界面语言（apply(ctx) 里读 ctx.locale.getSnapshot().active） */
{
	const zh = loadWith({}, { locale: 'zh' });
	assert.strictEqual(zh.api.snapshot().currency, 'CNY', '简中首次安装默认 CNY');
	assert.strictEqual(JSON.parse(zh.store.get(NEW_KEY)).localeCurrency, true, '首次按语言初始化要落盘标记');
	assert.strictEqual(zh.api.snapshot().models['qwen4-max'].peak.input, 10, 'CNY 默认：国内官方价原样');

	const en = loadWith({}, { locale: 'en' });
	const models = en.api.snapshot().models;
	assert.strictEqual(en.api.snapshot().currency, 'USD', '英文首次安装默认 USD');
	assert.strictEqual(JSON.parse(en.store.get(NEW_KEY)).currency, 'USD', '选定的默认币种落盘');
	assert.strictEqual(models['gpt-6.3-astra'].currency, 'USD', '官方 USD 条目在 USD 默认下就是 USD');
	assert.strictEqual(models['gpt-6.3-astra'].peak.input, 8, '官方 USD 价逐格原样');
	assert.strictEqual(models['claude-haiku-5.5'].peak.cacheWrite, 0.125, 'USD 原价精度：三位小数不被取整');
	assert.strictEqual(models['deepseek-flash'].peak.input, 0.3, 'DeepSeek 用官方 USD 表');
	assert.strictEqual(models['deepseek-flash'].offPeak.cacheRead, 0.003, 'DeepSeek 空闲档 USD 原值');
	/* 官方人民币价折美元：6 位小数，0.025 元的缓存读不能舍成 0；基准价保留人民币原值 */
	assert.strictEqual(models['mimo-v2.6-pro'].currency, 'USD', '官方 CNY 条目在 USD 默认下折成 USD');
	assert.strictEqual(models['mimo-v2.6-pro'].peak.cacheRead, 0.003708, '0.025 元 ÷ 参考汇率 = 0.003708 美元（不舍成 0），实际 ' + models['mimo-v2.6-pro'].peak.cacheRead);
	assert.strictEqual(models['mimo-v2.6-pro'].base.currency, 'CNY', '基准价保留官方人民币');
	assert.strictEqual(models['mimo-v2.6-pro'].base.peak.cacheRead, 0.025, '基准价保留 0.025 原值');
	const cacheCost = en.api.costOf({ input: 0, cacheRead: 1000000, cacheWrite: 0, output: 0 }, 'mimo-v2.6-pro', Date.now(), 'official', 'peak', '');
	assert.ok(cacheCost > 0 && Math.abs(cacheCost - 0.003708) < 1e-12, '计价按折算后的美元单价，缓存读不为 0，实际 ' + cacheCost);
	/* 汇率晚到：官方人民币价折出的美元值跟着重算（仍是 6 位、不舍成 0），基准价不动 */
	en.api.refreshOfficialPrices(en.api.REFERENCE_RATE, 7);
	const mimoAfterRate = en.api.snapshot().models['mimo-v2.6-pro'];
	assert.strictEqual(mimoAfterRate.peak.cacheRead, Math.round(0.025 / 7 * 1e6) / 1e6, '汇率 7 下 0.025 元 = 0.003571 美元，实际 ' + mimoAfterRate.peak.cacheRead);
	assert.strictEqual(mimoAfterRate.base.peak.cacheRead, 0.025, '汇率刷新不动基准价（仍是人民币原值）');

	assert.strictEqual(loadWith({}, { locale: 'ja' }).api.snapshot().currency, 'USD', '日文首次安装默认 USD');
	console.log('全新安装：zh→CNY · en/ja→USD（USD 原价逐格原样 · DeepSeek 用 USD 表 · 人民币价折 USD 六位不舍 0）');
}

/* 7. 手选条目币种后重载同一份 localStorage 仍保留；首次选定语言后再切换语言不改币种 */
{
	const first = loadWith({}, { locale: 'zh' });
	assert.notStrictEqual(first.api.setModelCurrency('deepseek-flash', 'USD'), null, '手选切到 USD');
	assert.strictEqual(first.api.snapshot().models['deepseek-flash'].peak.input, 0.3, '切换后按官方 USD 表显示');
	const saved = first.store.get(NEW_KEY);
	const same = loadWith({ [NEW_KEY]: saved }, { locale: 'zh' }).api.snapshot();
	assert.strictEqual(same.currency, 'CNY', '重载不改默认币种');
	assert.strictEqual(same.models['deepseek-flash'].currency, 'USD', '手选条目币种重载后仍在');
	assert.strictEqual(same.models['deepseek-flash'].peak.input, 0.3, '手选后的 USD 官方价原样');
	const switched = loadWith({ [NEW_KEY]: saved }, { locale: 'en' }).api.snapshot();
	assert.strictEqual(switched.currency, 'CNY', '首次选定语言后切换语言不改默认币种');
	assert.strictEqual(switched.models['deepseek-flash'].currency, 'USD', '切换语言也不改手选条目');
	assert.strictEqual(switched.models['qwen4-max'].peak.input, 10, '切换语言不改其它条目');
	console.log('重载与切语言：手选 USD 条目保留，首次选定的默认币种不被后续语言切换改写');
}

/* 8. 官方条目切到 USD：与新装 USD 逐格一致，小额（0.025 元）不舍成 0 */
{
	const plain = (value) => JSON.parse(JSON.stringify(value));
	const freshUsd = loadWith({}, { locale: 'en' }).api.snapshot().models;
	const zh = loadWith({}, { locale: 'zh' });
	Object.keys(freshUsd).forEach((name) => {
		assert.notStrictEqual(zh.api.setModelCurrency(name, 'USD'), null, name + ' 应可切到 USD');
		const got = zh.api.snapshot().models[name];
		assert.strictEqual(got.currency, 'USD', name + ' 切换后币种为 USD');
		assert.deepStrictEqual(plain(got.peak), plain(freshUsd[name].peak),
			name + ' 切换后与新装 USD 逐格一致，实际 ' + JSON.stringify(plain(got.peak)));
		assert.deepStrictEqual(plain(got.offPeak), plain(freshUsd[name].offPeak), name + ' 空闲档与新装 USD 一致');
	});
	const mimo = zh.api.snapshot().models['mimo-v2.6-pro'];
	assert.strictEqual(mimo.peak.cacheRead, 0.003708, '切换后 0.025 元缓存读 = 0.003708 美元（不舍成 0），实际 ' + mimo.peak.cacheRead);
	assert.strictEqual(mimo.base.peak.cacheRead, 0.025, '切换不动基准价（仍是人民币原值）');
	console.log('切换币种：' + Object.keys(freshUsd).length + ' 个官方条目切到 USD 后与新装 USD 逐格一致，0.025 元不舍成 0');
}

/* 9. Web 已存偏好晚到：浏览器中文、已存 en；新装等 settings 读取结束后按 en 定 USD，刷新不再改 */
(async () => {
	let active = 'zh';
	let registered = 0;
	const ctxOf = (ensure) => ({
		effect: (fn) => { fn(); },
		locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: active }) },
		slots: { inject: (name, run) => run(), register: () => { registered += 1; } },
		get: (name) => (name === 'configForms' ? { describe: () => ({ getSnapshot: () => ({ status: 'loading' }), ensure: ensure }) } : undefined)
	});
	const web = loadWith({});
	const pending = web.mod.apply(ctxOf(() => Promise.resolve().then(() => { active = 'en'; })));
	assert.strictEqual(typeof pending.then, 'function', 'Web 首读应等 settings：apply 返回 Promise');
	assert.strictEqual(registered, 0, '等待 settings 期间不注册槽');
	await pending;
	assert.strictEqual(registered, 3, '读取结束后注册全部槽');
	assert.strictEqual(web.api.snapshot().currency, 'USD', '采纳 en 后新装默认 USD');
	assert.strictEqual(JSON.parse(web.store.get(NEW_KEY)).localeCurrency, true, '首次初始化落盘标记');
	assert.strictEqual(loadWith({ [NEW_KEY]: web.store.get(NEW_KEY) }, { locale: 'zh' }).api.snapshot().currency, 'USD', '刷新（临时 zh）不改已定币种');
	/* 读取失败：按当时 active（zh）→ CNY，仍注册 */
	active = 'zh';
	registered = 0;
	const failed = loadWith({});
	await failed.mod.apply(ctxOf(() => Promise.reject(new Error('describe failed'))));
	assert.strictEqual(registered, 3, '读取失败也照常注册');
	assert.strictEqual(failed.api.snapshot().currency, 'CNY', '读取失败按当时语言（zh）定 CNY');
	console.log('9 Web 晚到语言：临时 zh → 采纳 en 后新装 USD 并落盘；刷新不改；读取失败按当时语言');

	/* 9b. 3.1.1 client S1：ensure 永不 resolve → 短超时后按当前 active 继续注册；
	       await 返回后 fiber 已 dispose → 直接返回，不注册、不写配置。 */
	{
		let fired = null;
		let timerMs = null;
		const cleared = [];
		const webTimeout = loadWith({}, {
			timers: {
				setTimeout: (fn, ms) => { fired = fn; timerMs = ms; return 42; },
				clearTimeout: (id) => { cleared.push(id); }
			}
		});
		let registeredTimeout = 0;
		const timeoutCtx = {
			effect: (fn) => { fn(); },
			locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: 'en' }) },
			slots: { inject: (name, run) => run(), register: () => { registeredTimeout += 1; } },
			get: (name) => (name === 'configForms' ? { describe: () => ({ getSnapshot: () => ({ status: 'loading' }), ensure: () => new Promise(() => {}) }) } : undefined)
		};
		const hanging = webTimeout.mod.apply(timeoutCtx);
		assert.strictEqual(registeredTimeout, 0, 'ensure 挂起期间不注册槽');
		assert.ok(typeof fired === 'function', 'apply 应通过 window.setTimeout 设置短超时');
		assert.ok(timerMs > 0 && timerMs <= 3000, '超时应为短超时（实际 ' + timerMs + 'ms）');
		fired();
		await hanging;
		assert.strictEqual(registeredTimeout, 3, '超时后仍注册全部槽');
		assert.strictEqual(webTimeout.api.snapshot().currency, 'USD', '超时按当前 active（en）定 USD');
		assert.ok(cleared.indexOf(42) !== -1, '完成后清理超时定时器');
		console.log('9b ensure 挂起：短超时 ' + timerMs + 'ms 后按当前 active 继续注册（en → USD），定时器已清理');

		/* await 后 fiber 已 dispose：直接返回，什么都不注册/不写 */
		const fiber = { uid: 'alive' };
		let registeredDisposed = 0;
		const disposed = loadWith({});
		const disposedCtx = {
			fiber: fiber,
			effect: (fn) => { fn(); },
			locale: { register: () => () => {}, bind: () => (k) => k, getSnapshot: () => ({ active: 'en' }) },
			slots: { inject: (name, run) => run(), register: () => { registeredDisposed += 1; } },
			get: (name) => (name === 'configForms' ? {
				describe: () => ({
					getSnapshot: () => ({ status: 'loading' }),
					ensure: () => Promise.resolve().then(() => { fiber.uid = null; })
				})
			} : undefined)
		};
		await disposed.mod.apply(disposedCtx);
		assert.strictEqual(registeredDisposed, 0, 'fiber 已 dispose：不注册任何槽');
		assert.strictEqual(disposed.api.snapshot().currency, 'CNY', 'fiber 已 dispose：不按 en 写 USD 配置');
		assert.strictEqual(disposed.api.snapshot().localeCurrency, undefined, 'fiber 已 dispose：不落盘首次初始化标记');
		console.log('9b await 后 fiber 已 dispose：直接返回，不注册槽也不写配置');
	}
	console.log('\nMIGRATION CHECKS PASSED');
})().catch((error) => { console.error(error); process.exitCode = 1; });
