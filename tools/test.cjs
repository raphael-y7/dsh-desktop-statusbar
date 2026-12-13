/**
 * 跑 tests/ 下所有 verify*.js / verify*.mjs 并汇总结果。
 * 用法：node tools/test.cjs；退出码 0 = 全部通过。
 *
 * 两个刻意的写法（都是踩过坑才改的）：
 *
 * 1. 子进程用 **stdio: 'inherit'**，不用管道捕获。
 *    原先用 `spawnSync(..., { encoding: 'utf8' })`（默认 pipe）在某些受限环境下会直接
 *    EPERM：进程根本没起来，`run.status` 是 null，于是**每个测试都被判失败**，而失败
 *    原因那一栏是空的 —— 看起来像"40 个测试全挂了"，其实一个都没跑。
 *    inherit 让子进程直接写本终端的输出，不受这条限制，失败时也能就地看到完整上下文。
 *
 * 2. 通配符用 `/^verify.*\.(?:js|mjs)$/`，**显式包含 verify.js**。
 *    如果写成 `verify-*.js`（多个连字符）会漏掉 `verify.js` —— 那是最大的一个测试，
 *    漏跑它时总数看起来"少一个"却不容易察觉。
 *    需要 ESM 的测试必须用 **.mjs** 扩展名：tests/package.json 是 commonjs，
 *    同内容的 .js 会被 Node 当成 CJS 直接报 "Cannot use import statement outside a module"。
 *
 * 另加超时：单个测试挂住时不能把整个汇总永久卡住。
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, '..', 'tests');
/* 单测超时（毫秒）：正常都远小于它，只有挂住时才会触发 */
const TIMEOUT_MS = 300000;

const files = fs.readdirSync(DIR).filter((name) => /^verify.*\.(?:js|mjs)$/.test(name)).sort();

let failed = 0;
for (const name of files) {
	const run = spawnSync(process.execPath, [path.join(DIR, name)], {
		stdio: 'inherit',
		timeout: TIMEOUT_MS,
	});
	if (run.status === 0) {
		console.log('= ' + name + '  通过');
		continue;
	}
	failed += 1;
	/* 失败原因要能一眼看出是什么：超时 / 被信号杀 / 非零退出码 / 进程都没起来。
	   原先只打 stderr 第一行，而 EPERM 那种情况 stderr 是空的，于是什么都没显示。 */
	let why;
	if (run.error !== undefined && run.error !== null) why = '无法启动：' + String(run.error.message);
	else if (run.signal !== null && run.signal !== undefined) why = '被信号终止：' + String(run.signal);
	else if (run.status === null) why = '退出码不可用（很可能超时）';
	else why = '退出码 ' + String(run.status);
	console.log('× ' + name + '  ' + why);
}

console.log('');

/* 一致性守卫：测试跑的都是项目 lib/ 的源码，而 DSH 实际加载的是插件目录那份。
 * 两边不一致（忘了同步）时这里直接判失败，避免"测试全绿但界面上没变化"。
 * 插件目录由 tools/plugin-dir.cjs 自动定位（换机器/换用户名都不必改代码）。
 *
 * 检查逻辑抽在 tools/consistency.cjs，便于专用测试用临时假目录验证（不必跑全量）。
 * 显式 source-only 模式（`--source-only` 或 DSH_STATUS_SOURCE_ONLY=1）跳过"已装插件"
 * 检查：根集成前插件可能还没安装/同步，此时只跑源码测试。
 */
const PROJECT_ROOT = path.join(__dirname, '..');
const consistency = require('./consistency.cjs');

if (!consistency.shouldCheckInstalled(process.argv, process.env)) {
	console.log('= 已跳过"已装插件"一致性检查（source-only 模式：只跑源码测试）。');
} else {
	let pluginRoot = null;
	let lookupError = null;
	try {
		pluginRoot = require('./plugin-dir.cjs').pluginDir();
	} catch (error) {
		lookupError = error;
	}
	if (lookupError !== null) {
		failed += 1;
		console.log('× 定位已装插件目录失败：' + (lookupError !== null && lookupError !== undefined && lookupError.message ? lookupError.message : lookupError));
		console.log('  可用 DSH_STATUS_BAR_PLUGIN_DIR 显式指定有效的插件目录；或加 --source-only 只跑源码测试。');
	} else if (pluginRoot === null) {
		console.log('! 找不到已安装的插件目录，跳过一致性检查。');
		console.log('  可用环境变量 DSH_STATUS_BAR_PLUGIN_DIR 指向它，或把 tools/ 放在插件目录里运行。');
		console.log('  根集成前可用 `node tools/test.cjs --source-only` 只跑源码测试。');
	} else if (path.resolve(PROJECT_ROOT) === path.resolve(pluginRoot)) {
		/* 源与目标相同（如在已装包内直接跑 tests，或 tools 位于插件目录）：没有可比的另一份，跳过。 */
		console.log('= 项目与插件目录相同（同一目录），跳过一致性检查。');
	} else {
		const result = consistency.compare(PROJECT_ROOT, pluginRoot);
		if (result.issues.length > 0) {
			failed += 1;
			console.log('× 两边文件不一致（lib + package.json + locale）—— ' + result.issues.join('；'));
			console.log('  项目 → 插件：node tools/sync-to-plugin.cjs');
			console.log('  插件 → 项目：node tools/sync-from-plugin.cjs');
		} else {
			console.log('= 插件目录已同步（项目 ' + result.projectFiles.length + ' 个文件 / 插件 ' + result.pluginFiles.length + ' 个，' + pluginRoot + '）');
		}
	}
}
console.log(failed === 0 ? files.length + ' 个测试全部通过' : failed + ' 项失败（含测试与同步检查）');
process.exit(failed === 0 ? 0 : 1);
