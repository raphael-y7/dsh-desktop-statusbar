/**
 * host `/api/holidays` 的入参校验：年份必须是合理的数字。
 * 只测不联网的分支；真抓取 + 解析由 verify-holidays.js（通知原文样本）覆盖。
 * 默认**隔离外网**（把 fetch 换成直接拒绝），需要真实抓取联调时设 HOLIDAY_ROUTE_LIVE=1。
 * 用法：node verify-holiday-route.js
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const os = require('os');

const INDEX = path.join(__dirname, '..', 'lib', 'index.js');

/* apply() 会预热扫一次台账（读会话日志、必要时落盘）。把 DSH_HOME 指到 tests/ 下的
   隔离目录，别让测试读写这台机器上的真实台账 ~/.dsh/dsh-status-bar/ 。 */
const TEMP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-test-home-'));
process.env.DSH_HOME = TEMP_HOME;

/* 假 ctx 不会跑 effect 的 cleanup，插件的用量刷新定时器会把进程吊住不退出：让它别真的起定时器 */
globalThis.setInterval = () => 0;

/* 默认隔离外网：这里只验证入参（坏年份在抓取前就返回 400），不该访问任何外部服务。
   把 fetch 换成直接拒绝，防止 apply 预热或其它路径意外出网；确需联网联调设 HOLIDAY_ROUTE_LIVE=1。 */
const REAL_FETCH = globalThis.fetch;
if (process.env.HOLIDAY_ROUTE_LIVE !== '1') {
	globalThis.fetch = async () => { throw new Error('network disabled in verify-holiday-route'); };
}

(async () => {
	const mod = await import('file:///' + INDEX.replace(/\\/g, '/'));
	assert.strictEqual(typeof mod.apply, 'function', 'apply exported');

	let handler = null;
	mod.apply({
		logger: { info: () => {} },
		effect: (fn) => fn(),
		sessionProjections: { register: () => () => {} },
		webServer: {
			register: (route) => {
				if (route.path === '/dsh-desktop-statusbar/api') handler = route.handler;
				return () => {};
			}
		},
		credentials: undefined
	});
	assert.ok(handler !== null, 'host 路由已注册');

	const call = (query) => new Promise((resolve) => {
		const req = { url: '/dsh-desktop-statusbar/api/holidays' + query, method: 'GET' };
		const res = {
			writeHead: (status) => { res.status = status; },
			end: (text) => { resolve({ status: res.status, body: JSON.parse(text) }); }
		};
		handler(req, res);
	});

	const cases = [['?year=abc', 'abc'], ['', '缺参数'], ['?year=99999', '99999'], ['?year=20.5', '20.5']];
	for (const one of cases) {
		const got = await call(one[0]);
		assert.strictEqual(got.status, 400, one[1] + ' 应被拒绝');
		assert.strictEqual(got.body.ok, false, one[1] + ' 返回 ok:false');
		assert.strictEqual(got.body.reason, 'bad-year', one[1] + ' 返回 bad-year');
		console.log('= ' + one[1] + ' → 400 bad-year');
	}

	console.log('');
	console.log('HOLIDAY ROUTE CHECKS PASSED');
})().finally(() => {
	globalThis.fetch = REAL_FETCH;
	try { fs.rmSync(TEMP_HOME, { recursive: true, force: true }); } catch (error) { /* best effort */ }
}).catch((error) => {
	console.error('HOLIDAY ROUTE CHECKS FAILED: ' + (error !== null && error !== undefined && error.message ? error.message : error));
	process.exitCode = 1;
});
