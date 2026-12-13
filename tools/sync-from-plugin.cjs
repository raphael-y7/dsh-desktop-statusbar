/**
 * 把已安装的插件源码同步进项目（改完插件跑一次，再跑 tests/）。
 * 用法：node tools/sync-from-plugin.cjs [--force]
 *
 * **文件清单自动扫描，不写死**。与 tools/sync-to-plugin.cjs 对称，覆盖：
 *   · lib/ 下全部文件（含 vendor 子目录）；
 *   · package.json 与 locale/*.json（版本、导出入口、界面文案等元数据）。
 * 插件目录里新增的模块（self-update.js / release-age.js）或 vendor 里的第三方包
 * 都会被搬回项目，避免"插件里改了、项目里没有"，下次推回去时又被覆盖。
 *
 * 安全阀（反向同步冲突保护）：项目文件比插件文件新 ⇒ 跳过（很可能项目里刚改过、
 * 还没推回插件）；确认要以插件版为准时加 --force。
 * 源与目标相同（同一目录，或 junction 指向同一处）时**只提示跳过**，绝不自己写自己。
 * 插件目录由 tools/plugin-dir.cjs 自动定位（换机器/换用户名都不必改代码）：
 * 可用环境变量 DSH_STATUS_BAR_PLUGIN_DIR 显式指定。显式路径无效会直接报错，不会乱写别处。
 */
const fs = require('fs');
const path = require('path');
const { syncedFiles } = require('./consistency.cjs');
const { realPath, requirePluginDir } = require('./plugin-dir.cjs');

/**
 * 执行反向同步（插件 → 项目）。
 * @param {object} options
 * @param {string} [options.projectRoot] 项目根（默认 tools 的上一级）
 * @param {string} options.pluginRoot 已安装插件根（必填）
 * @param {boolean} [options.force] 以插件版为准覆盖项目较新的文件
 * @param {(line: string) => void} [options.log]
 * @returns {{changed: number, skipped: number, skippedSame: boolean}}
 */
function syncFromPlugin(options) {
  const opts = options || {};
  const log = typeof opts.log === 'function' ? opts.log : (line) => console.log(line);
  const projectRoot = opts.projectRoot || path.join(__dirname, '..');
  const FORCE = opts.force === true;
  if (typeof opts.pluginRoot !== 'string' || opts.pluginRoot.length === 0) {
    throw new Error('syncFromPlugin 缺少 pluginRoot');
  }
  const pluginRoot = requirePluginDir(opts.pluginRoot, 'syncFromPlugin 的 pluginRoot');
  const projectReal = realPath(projectRoot);
  if (projectReal === pluginRoot) {
    log('= 源与目标相同（同一目录或 junction 指向同一处），跳过同步：' + projectReal);
    return { changed: 0, skipped: 0, skippedSame: true };
  }

  const sources = syncedFiles(pluginRoot).filter((rel) => fs.existsSync(path.join(pluginRoot, rel)));

  let changed = 0;
  let skipped = 0;
  sources.forEach((rel) => {
    const from = path.join(pluginRoot, rel);
    const to = path.join(projectReal, rel);
    const before = fs.existsSync(to) ? fs.readFileSync(to, 'utf8') : null;
    const now = fs.readFileSync(from, 'utf8');
    if (before === now) {
      log('= ' + rel + '（一致）');
      return;
    }
    /* 安全阀：项目文件比插件文件新 ⇒ 很可能项目里刚改过、还没推送到插件。
       绝不能用旧插件版本覆盖新项目文件（2026-11 实测踩过：一跑就吞掉未提交改动）。
       确认要以插件版为准时加 --force。 */
    if (FORCE !== true && before !== null && fs.statSync(to).mtimeMs > fs.statSync(from).mtimeMs + 1000) {
      skipped += 1;
      log('! ' + rel + '（项目较新，跳过；确认用插件版覆盖请加 --force）');
      return;
    }
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, now, 'utf8');
    changed += 1;
    log('→ ' + rel + ' 已更新' + (before === null ? '（项目原先没有）' : ''));
  });

  log('');
  if (skipped > 0) {
    log('跳过 ' + skipped + ' 个项目较新的文件（确认要以插件版为准请加 --force）');
  }
  log(changed === 0
    ? '项目已是最新（' + sources.length + ' 个文件）'
    : '同步了 ' + changed + ' / ' + sources.length + ' 个文件；接着跑：node tools/test.cjs');
  return { changed: changed, skipped: skipped, skippedSame: false };
}

if (require.main === module) {
  let pluginRoot = null;
  try {
    pluginRoot = require('./plugin-dir.cjs').pluginDir();
  } catch (error) {
    console.log('× ' + (error !== null && error !== undefined && error.message ? error.message : error));
    process.exit(1);
  }
  if (pluginRoot === null) {
    console.log('× 找不到已安装的插件目录：请设置 DSH_STATUS_BAR_PLUGIN_DIR 指向它，');
    console.log('  或把 tools/ 放在插件目录里运行。');
    process.exit(1);
  }
  syncFromPlugin({
    projectRoot: path.join(__dirname, '..'),
    pluginRoot: pluginRoot,
    force: process.argv.includes('--force'),
  });
}

module.exports = { syncFromPlugin: syncFromPlugin };
