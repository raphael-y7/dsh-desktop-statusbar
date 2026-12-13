/**
 * 源码 ↔ 已装插件 的一致性检查（lib/** + package.json + locale/*.json）。
 *
 * 为什么单独成一个模块：
 *   · `tools/test.cjs` 的"已装检查"要复用同一套文件清单（不能各写一份，否则迟早漂移）；
 *   · 专用测试（tests/verify-tooling.js）可以用**临时假目录**验证这套比对逻辑，
 *     而不必真的去跑全量测试或碰安装目录。
 *
 * 检查范围 = lib/ 下**全部文件**（含 vendor/** 逐文件比较）+ package.json + locale/*.json：
 * index.js 依赖 ./vendor/zod/index.js，vendor 漏同步时测试全绿但插件启动就崩；
 * package.json / locale 漏同步时版本与界面文案会与项目漂移。
 */
const fs = require('fs');
const path = require('path');

/** 递归列出 root 下的全部文件（相对路径，统一用 / 分隔，顺序稳定）。 */
function listFiles(root, prefix = '') {
  const out = [];
  const entries = fs.readdirSync(root, { withFileTypes: true })
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const rel = prefix === '' ? entry.name : prefix + '/' + entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(root, entry.name), rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

/** 同步检查的元数据文件：package.json + locale/*.json（与 sync-to-plugin.cjs 一致）。 */
function metaFiles(root) {
  const out = ['package.json'];
  const localeDir = path.join(root, 'locale');
  if (fs.existsSync(localeDir)) {
    listFiles(localeDir).forEach((name) => out.push('locale/' + name));
  }
  return out;
}

/** 一个插件根目录下参与一致性检查的全部文件（lib/** + 元数据）。 */
function syncedFiles(root) {
  const libDir = path.join(root, 'lib');
  const out = fs.existsSync(libDir) ? listFiles(libDir).map((rel) => 'lib/' + rel) : [];
  return out.concat(metaFiles(root));
}

/**
 * 对比项目与插件目录。
 * 两个方向都看：项目→插件（漏同步）、插件→项目（多出来的），再逐字节比内容。
 * @returns {{issues: string[], projectFiles: string[], pluginFiles: string[]}}
 */
function compare(projectRoot, pluginRoot) {
  const projectFiles = syncedFiles(projectRoot);
  const pluginFiles = syncedFiles(pluginRoot);

  const missingInPlugin = projectFiles.filter((rel) => !pluginFiles.includes(rel));
  const extraInPlugin = pluginFiles.filter((rel) => !projectFiles.includes(rel));
  const different = projectFiles.filter((rel) => {
    if (!pluginFiles.includes(rel)) return false;
    return !fs.readFileSync(path.join(projectRoot, rel)).equals(fs.readFileSync(path.join(pluginRoot, rel)));
  });

  const issues = [];
  if (missingInPlugin.length > 0) issues.push('插件目录缺：' + missingInPlugin.join(', '));
  if (extraInPlugin.length > 0) issues.push('插件目录多出：' + extraInPlugin.join(', '));
  if (different.length > 0) issues.push('内容不一致：' + different.join(', '));
  return { issues: issues, projectFiles: projectFiles, pluginFiles: pluginFiles };
}

/**
 * 是否执行"已装插件"检查。
 * 显式 source-only 模式（根集成前、插件尚未安装/尚未同步时）跳过：
 *   · 命令行 `--source-only`
 *   · 环境变量 `DSH_STATUS_SOURCE_ONLY=1`
 */
function shouldCheckInstalled(argv = process.argv, env = process.env) {
  if (Array.isArray(argv) && argv.includes('--source-only')) return false;
  if (String(env.DSH_STATUS_SOURCE_ONLY || '') === '1') return false;
  return true;
}

module.exports = {
  listFiles: listFiles,
  metaFiles: metaFiles,
  syncedFiles: syncedFiles,
  compare: compare,
  shouldCheckInstalled: shouldCheckInstalled,
};
