/**
 * 测试工具：把 `lib/` 复制到 tests/ 下的临时目录，并 patch 出一份"导出内部符号"的 index.js，
 * 让测试能**直接调用** host 的模块级函数（sanitizePriceBook / pickPriceKey / isPeakTime / ...）。
 *
 * 为什么要复制：`lib/index.js` 有相对导入（`./balance-api.js`、`./holiday.js`），挪到别处就解析不了；
 * 而测试的写范围只允许 `tests/`，所以复制到 `tests/` 下的临时目录，并自带一份
 * `package.json`（`type: module`），免得继承 `tests/package.json` 的 commonjs。
 *
 * 用法：
 *   const source = hostLib.prepare(TMP, ['sanitizePriceBook', 'isPeakTime']);
 *   try { const host = await hostLib.loadHost(source, 'case-1'); ... }
 *   finally { hostLib.cleanup(TMP); }
 *
 * 注意：`loadHost` 的 tag 不同 → 拿到的是**新的模块实例**（模块级缓存如 `extraHolidays`
 * 会重新读盘），用来验"改盘上的文件之后重新加载会怎样"。
 */
const fs = require('fs');
const path = require('path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

const LIB = path.join(__dirname, '..', 'lib');

/** 复制 lib/ 到 dir 并 patch index.js 导出 names；返回 index.js 的绝对路径。 */
function prepare(dir, names) {
	fs.rmSync(dir, { recursive: true, force: true });
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
	/* 复制 lib 下的**全部**文件（含 vendor 等所有子目录），而不是列一份固定清单：
	   index.js 的相对导入会随功能增删（self-update.js / release-age.js），
	   并且还依赖 `./vendor/zod/index.js` 这类第三方包。只复制顶层 .js 时，
	   vendor 下的文件不会被带上，测试就会以 ERR_MODULE_NOT_FOUND 失败，
	   且报错信息看不出是测试工具没同步 —— 这条曾经真的踩到过。 */
	fs.cpSync(LIB, dir, { recursive: true });
	let code = fs.readFileSync(path.join(LIB, 'index.js'), 'utf8');
	code += '\nexport { ' + names.join(', ') + ' };\n';
	const target = path.join(dir, 'index.js');
	fs.writeFileSync(target, code, 'utf8');
	return target;
}

/** 导入 patch 过的 host；tag 不同就是不同模块实例（模块级缓存会重来）。 */
function loadHost(sourcePath, tag) {
	return import('file:///' + sourcePath.replace(/\\/g, '/') + '?tag=' + encodeURIComponent(String(tag)));
}

/** 删掉临时目录。 */
function cleanup(dir) {
	fs.rmSync(dir, { recursive: true, force: true });
}

/**
 * 加载真实 host（lib/index.js），捕获并返回它注册的 API handler。
 *
 * 台账类测试原先各自复制了一份 `hit` + `loadHost`（三个文件逐字重复）。抽到这里
 * 共用，避免改动一处漏掉另一处；行为与原来完全一致：
 *   · `DSH_HOME` 指向临时目录；
 *   · 关掉 setInterval（假 ctx 不会跑 cleanup，定时器会吊住进程）；
 *   · 加载期间把 fetch 换成固定 503，避免测试意外出网；
 *   · 不同 tag = 不同模块实例（模块级缓存重来）。
 *
 * @param {string} indexPath 真实 lib/index.js 的绝对路径
 * @param {string} home 临时 DSH_HOME
 * @param {string} tag 模块实例 tag（缓存键）
 * @param {object} [options]
 * @param {string} [options.api] 要捕获的路由前缀（默认 /dsh-desktop-statusbar/api）
 * @param {number} [options.formulaVersion] 传入则临时设置 DSH_STATUS_FORMULA_VERSION（undefined 表示删除）
 * @returns {Promise<Function>} API handler
 */
async function loadApi(indexPath, home, tag, options) {
	const opts = options || {};
	process.env.DSH_HOME = home;
	const hasFormula = Object.prototype.hasOwnProperty.call(opts, 'formulaVersion');
	const previousFormula = process.env.DSH_STATUS_FORMULA_VERSION;
	if (hasFormula) {
		if (opts.formulaVersion === undefined) delete process.env.DSH_STATUS_FORMULA_VERSION;
		else process.env.DSH_STATUS_FORMULA_VERSION = String(opts.formulaVersion);
	}
	globalThis.setInterval = () => 0;
	let mod;
	try {
		mod = await import(pathToFileURL(indexPath).href + '?host-api=' + encodeURIComponent(tag));
	} finally {
		if (hasFormula) {
			if (previousFormula === undefined) delete process.env.DSH_STATUS_FORMULA_VERSION;
			else process.env.DSH_STATUS_FORMULA_VERSION = previousFormula;
		}
	}
	const API = opts.api || '/dsh-desktop-statusbar/api';
	let handler = null;
	const realFetch = globalThis.fetch;
	globalThis.fetch = async () => new Response(null, { status: 503 });
	try {
		mod.apply({
			logger: { info() {}, warn() {}, error() {} },
			effect: (fn) => fn(),
			sessionProjections: { register: () => () => {} },
			webServer: {
				register: (route) => {
					if (route.path === API) handler = route.handler;
					return () => {};
				},
			},
			credentials: {
				resolve: async () => null,
				set: async () => {},
				unset: async () => {},
			},
			get: () => undefined,
		});
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.equal(typeof handler, 'function', 'Host API route captured through mod.apply');
	return handler;
}

/**
 * 调一次 host API handler（模拟 http 请求），返回 { status, body }。
 * 与三个台账测试原先各自的实现一致：GET 默认、可选 body、JSON 解析响应。
 */
function hit(handler, pathname, options) {
	const opts = options || {};
	return new Promise((resolve, reject) => {
		const listeners = {};
		const req = {
			url: pathname,
			method: opts.method || 'GET',
			headers: { host: '127.0.0.1:19387' },
			socket: { remoteAddress: '127.0.0.1' },
			on(name, fn) {
				listeners[name] = (listeners[name] || []).concat(fn);
				return req;
			},
			destroy() {},
		};
		let status = null;
		let text = null;
		const res = {
			writeHead(code) { status = code; },
			end(body) { text = body; },
		};
		Promise.resolve(handler(req, res)).then(() => {
			resolve({ status: status, body: text === null ? null : JSON.parse(text) });
		}, reject);
		if (opts.body !== undefined) {
			for (const fn of listeners.data || []) fn(opts.body);
		}
		for (const fn of listeners.end || []) fn();
	});
}

module.exports = { prepare: prepare, loadHost: loadHost, cleanup: cleanup, loadApi: loadApi, hit: hit };
