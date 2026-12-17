/** 验证速度单位与余额悬停清理结果。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PLUGIN = path.join(__dirname, '..', 'lib', 'client.js');
const code = fs.readFileSync(PLUGIN, 'utf8');

/* 1. 源码层面：模板与单位都不带空格 */
const zhSpeed = code.match(/f_speed: "([^"]+)"/)[1];
const enSpeed = code.match(/f_speed: "([^"]+)"/g)[1];
console.log('zh f_speed =', JSON.stringify(zhSpeed), '| en =', JSON.stringify(enSpeed));
assert.ok(!/ \}?t\/s|\} t\/s/.test(zhSpeed), 'zh speed template has no space: ' + zhSpeed);
assert.ok(code.indexOf('unitSpeed: " t/s"') < 0, 'no unitSpeed with leading space');

/* 2. 运行层面：渲染出的速度段不带空格 */
let mod = code.replace('\t\texports.apply = apply;',
	'\t\texports.__t = { segmentView, segmentText };\n\t\texports.apply = apply;');
const fakeWindow = {
	localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
	setInterval: () => 0, clearInterval: () => {},
	fetch: () => Promise.resolve({ json: () => Promise.resolve({}) })
};
let captured = null;
fakeWindow.__ModuleLoader__ = { load: (e) => { captured = e; } };
const sb = {
	window: fakeWindow,
	document: { querySelector: () => null, createElement: () => ({ dataset: {}, style: {} }), head: { appendChild() {} } },
	console, Promise, Date, Math, JSON, Object, Array, Number, String, Boolean, Symbol, Set, Map, Error
};
sb.globalThis = sb;
vm.createContext(sb);
vm.runInContext(mod, sb, { filename: 'client.js' });
const api = captured.factory((n) => {
	if (n !== 'react') throw new Error('unexpected require: ' + n);
	return { createElement: () => ({}), useState: (v) => [v, () => {}], useRef: () => ({}), useSyncExternalStore: (s, g) => g(), useEffect: () => {}, Fragment: Symbol('F') };
}).__t;

const t = (key, params) => {
	const dict = { f_speed: '综合速度 {throughput}t/s' };
	let out = dict[key] !== undefined ? dict[key] : key;
	if (params) out = out.replace(/\{(\w+)\}/g, (m, n) => (n in params ? String(params[n]) : m));
	return out;
};

const speedView = api.segmentView('tps', { stats: { decodeMs: 1000, decodeTokens: 261 }, currency: 'CNY', now: Date.now() }, t);
console.log('速度段显示:', JSON.stringify(speedView.text));
assert.ok(/261t\/s$/.test(speedView.text), 'no space between number and unit: ' + speedView.text);

/* 2b. 3.1.2 综合速度：优先用 timing 全会话 speed 累计，不用官方 decodeMs/decodeTokens。
       官方 decode 故意给很高（100000 tokens/1s），timing measured 只有 2000 tokens/2s。 */
const timingSpeed = api.segmentView('tps', {
	stats: { decodeMs: 1000, decodeTokens: 100000 },
	timing: { speedMs: 2000, speedTokens: 2000 },
	currency: 'CNY', now: Date.now()
}, t);
console.log('timing 综合速度:', JSON.stringify(timingSpeed.text));
assert.strictEqual(timingSpeed.text, '综合速度 1000t/s',
	'综合速度按 timing measured 加权（2000/2s），忽略官方 decode 的 100000t/s');

/* 2c. 再加一个子智能体加权样本：子 speed 1000ms / 3000 tokens，官方 decode 50000t/s 被忽略；
       (2000 + 3000) / ((2000 + 1000)/1000) = 1666.67 → 1667t/s。 */
const subSpeed = api.segmentView('tps', {
	stats: { decodeMs: 1000, decodeTokens: 90000 },
	timing: { speedMs: 2000, speedTokens: 2000 },
	subagent: {
		session: {
			ok: true,
			total: { stats: { decodeMs: 1000, decodeTokens: 50000, speedMs: 1000, speedTokens: 3000 } }
		},
		turn: null
	},
	currency: 'CNY', now: Date.now()
}, t);
console.log('子智能体加权综合速度:', JSON.stringify(subSpeed.text));
assert.strictEqual(subSpeed.text, '综合速度 1667t/s',
	'综合速度 = (本会话 2000 + 子 3000) tokens / (2000 + 1000)ms = 1667t/s');

/* 2d. 旧宿主/旧夹具只给 stats（timing 为 null 或缺 speed 字段）仍回退官方 decode 口径。 */
const noTimingSpeed = api.segmentView('tps', {
	stats: { decodeMs: 1000, decodeTokens: 261 }, timing: null, currency: 'CNY', now: Date.now()
}, t);
assert.strictEqual(noTimingSpeed.text, '综合速度 261t/s', 'timing 为 null 时回退 stats decode');

/* 2e. 旧宿主子会话缺 speedMs/speedTokens 时回退其 decodeMs/decodeTokens；
       timing 本会话 2000/2s + 子 decode 1000/1s = 3000 tokens / 3s = 1000t/s。 */
const oldSubSpeed = api.segmentView('tps', {
	stats: { decodeMs: 1000, decodeTokens: 90000 },
	timing: { speedMs: 2000, speedTokens: 2000 },
	subagent: {
		session: { ok: true, total: { stats: { decodeMs: 1000, decodeTokens: 1000 } } },
		turn: null
	},
	currency: 'CNY', now: Date.now()
}, t);
assert.strictEqual(oldSubSpeed.text, '综合速度 1000t/s', '旧宿主子会话缺 speed 字段时回退 decode');

/* 3. 余额悬停残留已清空 */
for (const gone of ['balanceAtRow', 'balanceAtLabel', 'balanceAt:']) {
	assert.strictEqual(code.indexOf(gone), -1, 'leftover: ' + gone);
}
console.log('余额悬停残留: 已清空');

const balanceView = api.segmentView('balance', { sessionModel: { provider: 'deepseek-official', model: 'deepseek-flash' }, balance: { ok: true, at: Date.now(), total: '9.54', currency: 'CNY' }, currency: 'CNY' }, t);
assert.strictEqual(balanceView.rows, undefined, 'balance has no hover rows');
console.log('余额段:', JSON.stringify(balanceView));

console.log('\nSPEED & CLEANUP CHECKS PASSED');
