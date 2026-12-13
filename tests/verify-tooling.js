/*
 * 开发工具 & 打包测试专用验收（不联网、不碰真实安装目录 / 主项目）。
 *
 * 覆盖 task-11 的工具层要求：
 *   A. tools/plugin-dir.cjs —— 显式路径无效必须报错、校验真实目录与包名；
 *      Windows junction 必须解析到真实目标；多个 profile 都装了插件时必须报错
 *      （不自动挑一个乱写）；单 profile / local-plugins / 由 tools 位置推导都能正确定位。
 *   B. tools/consistency.cjs —— 独立"已装检查"两个方向（缺 / 多 / 内容不一致）都报错；
 *      source-only 模式跳过已装检查。
 *   C. tools/sync-to-plugin.cjs —— 源与目标相同（含 junction 别名）显示跳过且不写；
 *      错误目标（包名不符 / 缺 package.json）必须报错；正常同步只写临时目标。
 *   D. tools/sync-from-plugin.cjs —— 反向同步冲突保护（项目较新跳过、--force 覆盖）；
 *      junction 别名跳过；错误目标必须报错。
 *   E. tools/../tests/verify-release.js —— 包内无 package-lock 也能跑；源码缺锁仍报错。
 *   F. CLI —— 环境变量指向 junction 别名时提示跳过；指向错误目标时失败且不写入。
 *
 * 全部使用 os.tmpdir() 的临时假目录，跑完即删；不会向真实安装目录或主项目写任何文件。
 * 运行：node tests/verify-tooling.js
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const TOOLS = path.join(__dirname, '..', 'tools')
const PKG = 'dsh-desktop-statusbar'

const pluginDirMod = require(path.join(TOOLS, 'plugin-dir.cjs'))
const consistency = require(path.join(TOOLS, 'consistency.cjs'))
const syncTo = require(path.join(TOOLS, 'sync-to-plugin.cjs'))
const syncFrom = require(path.join(TOOLS, 'sync-from-plugin.cjs'))

const temps = []
const junctions = []
function tmp(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsb-tooling-' + name + '-'))
  temps.push(dir)
  return dir
}
/** 创建 Windows junction（不需要管理员权限），目标必须是绝对路径。 */
function makeJunction(target, name) {
  const link = path.join(tmp(name), 'link')
  fs.symlinkSync(target, link, 'junction')
  junctions.push(link)
  return link
}
function cleanupAll() {
  for (const link of junctions) {
    try { fs.rmdirSync(link) } catch (error) { /* best effort */ }
  }
  for (const dir of temps) {
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch (error) { /* best effort */ }
  }
}
process.on('exit', cleanupAll)

function writeFile(root, rel, text) {
  const target = path.join(root, rel)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, 'utf8')
}
function makePackageDir(root, name) {
  writeFile(root, 'package.json', JSON.stringify({ name: name === undefined ? PKG : name, version: '9.9.9' }))
  fs.mkdirSync(path.join(root, 'lib'), { recursive: true })
}

/** 在给定环境变量下执行 fn，结束后还原（undefined 表示删除）。 */
function withEnv(vars, fn) {
  const saved = {}
  for (const key of Object.keys(vars)) {
    saved[key] = process.env[key]
    const value = vars[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return fn()
  } finally {
    for (const key of Object.keys(vars)) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
  }
}

/** 跑 tools/ 下的 CLI，用文件 fd 收输出（避免受限环境下管道 EPERM）。 */
function runCli(script, extraEnv) {
  const logPath = path.join(tmp('cli-log'), 'out.txt')
  const fd = fs.openSync(logPath, 'w')
  let run
  try {
    run = spawnSync(process.execPath, [path.join(TOOLS, script)], {
      cwd: path.join(TOOLS, '..'),
      env: Object.assign({}, process.env, extraEnv),
      stdio: ['ignore', fd, 'ignore'],
    })
  } finally {
    fs.closeSync(fd)
  }
  return { status: run.status, output: fs.readFileSync(logPath, 'utf8') }
}

/* ---------------------------------------------------------------- A：plugin-dir */
function testPluginDir() {
  /* 显式路径不存在 → 报错（不能悄悄回退到其它目录） */
  const holder = tmp('explicit')
  withEnv({ DSH_STATUS_BAR_PLUGIN_DIR: path.join(holder, 'missing') }, () => {
    assert.throws(() => pluginDirMod.pluginDir(), /不存在/, '显式路径不存在必须报错')
  })

  /* 显式路径是文件、不是目录 → 报错 */
  const asFile = path.join(tmp('explicit-file'), 'not-a-dir')
  fs.writeFileSync(asFile, 'x', 'utf8')
  withEnv({ DSH_STATUS_BAR_PLUGIN_DIR: asFile }, () => {
    assert.throws(() => pluginDirMod.pluginDir(), /不是目录/, '显式路径不是目录必须报错')
  })

  /* 显式路径存在但包名不符 → 报错（防止写到任意目录） */
  const wrong = tmp('explicit-wrong')
  writeFile(wrong, 'package.json', JSON.stringify({ name: 'some-other-plugin' }))
  withEnv({ DSH_STATUS_BAR_PLUGIN_DIR: wrong }, () => {
    assert.throws(() => pluginDirMod.pluginDir(), /不是 dsh-desktop-statusbar/, '包名不符必须报错')
  })

  /* 显式路径有效 → 返回真实路径 */
  const good = tmp('explicit-good')
  makePackageDir(good)
  withEnv({ DSH_STATUS_BAR_PLUGIN_DIR: good }, () => {
    assert.equal(pluginDirMod.pluginDir(), fs.realpathSync.native(good), '有效显式路径应返回真实路径')
  })

  /* 显式路径是 junction → 必须解析到真实目标（Windows 的 fs.realpathSync 不展开 junction） */
  const junctionTarget = tmp('explicit-junction-target')
  makePackageDir(junctionTarget)
  const junctionLink = makeJunction(junctionTarget, 'explicit-junction-link')
  withEnv({ DSH_STATUS_BAR_PLUGIN_DIR: junctionLink }, () => {
    assert.equal(pluginDirMod.pluginDir(), fs.realpathSync.native(junctionTarget),
      'junction 必须解析到真实目标，不能返回链接路径')
  })

  /* 单 profile 自动定位 */
  const homeOne = tmp('home-one')
  const onePlugin = path.join(homeOne, 'profiles', 'desktop', 'node_modules', PKG)
  makePackageDir(onePlugin)
  withEnv({ DSH_HOME: homeOne, DSH_STATUS_BAR_PLUGIN_DIR: '' }, () => {
    assert.equal(pluginDirMod.pluginDir(), fs.realpathSync.native(onePlugin), '单 profile 应自动定位到它')
  })

  /* 多 profile 都装了 → 报错，不自动挑一个乱写 */
  const homeMany = tmp('home-many')
  makePackageDir(path.join(homeMany, 'profiles', 'a', 'node_modules', PKG))
  makePackageDir(path.join(homeMany, 'profiles', 'b', 'node_modules', PKG))
  withEnv({ DSH_HOME: homeMany, DSH_STATUS_BAR_PLUGIN_DIR: '' }, () => {
    assert.throws(() => pluginDirMod.pluginDir(), /多个 profile/, '多 profile 必须报错')
  })

  /* local-plugins 布局 */
  const homeLocal = tmp('home-local')
  const localPlugin = path.join(homeLocal, 'local-plugins', PKG)
  makePackageDir(localPlugin)
  withEnv({ DSH_HOME: homeLocal, DSH_STATUS_BAR_PLUGIN_DIR: '' }, () => {
    assert.equal(pluginDirMod.pluginDir(), fs.realpathSync.native(localPlugin), 'local-plugins 布局应命中')
  })

  /* 由 tools 位置推导（没有 DSH_HOME 安装时回退到 tools/ 上一级） */
  const homeEmpty = tmp('home-empty')
  withEnv({ DSH_HOME: homeEmpty, DSH_STATUS_BAR_PLUGIN_DIR: '' }, () => {
    assert.equal(pluginDirMod.pluginDir(), path.resolve(TOOLS, '..'), '无安装时应回退到 tools/ 上一级')
  })

  console.log('A) plugin-dir：显式无效报错、junction 解析真实目标、多 profile 报错、定位正确')
}

/* ---------------------------------------------------------------- B：consistency */
function testConsistency() {
  const project = tmp('proj')
  const plugin = tmp('plug')
  for (const root of [project, plugin]) {
    writeFile(root, 'package.json', JSON.stringify({ name: PKG, version: '1.0.0' }))
    writeFile(root, 'lib/a.js', 'A')
    writeFile(root, 'locale/zh.json', '{}')
  }
  assert.deepEqual(consistency.compare(project, plugin).issues, [], '完全一致应无问题')

  writeFile(plugin, 'lib/a.js', 'B')
  assert.ok(consistency.compare(project, plugin).issues.some((s) => s.indexOf('内容不一致') >= 0),
    '内容不一致应报错')

  fs.rmSync(path.join(plugin, 'lib', 'a.js'))
  assert.ok(consistency.compare(project, plugin).issues.some((s) => s.indexOf('插件目录缺') >= 0),
    '插件缺文件应报错')
  writeFile(plugin, 'lib/extra.js', 'X')
  assert.ok(consistency.compare(project, plugin).issues.some((s) => s.indexOf('多出') >= 0),
    '插件多文件应报错')

  assert.equal(consistency.shouldCheckInstalled([], {}), true, '默认执行已装检查')
  assert.equal(consistency.shouldCheckInstalled(['--source-only'], {}), false, '--source-only 跳过已装检查')
  assert.equal(consistency.shouldCheckInstalled([], { DSH_STATUS_SOURCE_ONLY: '1' }), false, 'DSH_STATUS_SOURCE_ONLY=1 跳过')
  console.log('B) consistency：缺失/多出/不一致都报错，source-only 正确跳过')
}

/* ---------------------------------------------------------------- C：sync-to-plugin */
function testSyncTo() {
  const sameRoot = tmp('sync-to-same')
  makePackageDir(sameRoot)
  const sameResult = syncTo.syncToPlugin({ projectRoot: sameRoot, pluginRoot: sameRoot, log: () => {} })
  assert.equal(sameResult.skippedSame, true, '源与目标相同应跳过')
  assert.equal(sameResult.failed, 0, '源与目标相同不算失败')

  const project = tmp('sync-to-proj')
  writeFile(project, 'package.json', JSON.stringify({ name: PKG, version: '2.0.0' }))
  writeFile(project, 'lib/x.js', 'X')
  writeFile(project, 'lib/vendor/dep.js', 'DEP')
  writeFile(project, 'locale/zh.json', '{"a":1}')
  const plugin = tmp('sync-to-plugin')
  makePackageDir(plugin)
  const result = syncTo.syncToPlugin({ projectRoot: project, pluginRoot: plugin, log: () => {} })
  assert.equal(result.failed, 0, '正常同步不应失败')
  assert.equal(fs.readFileSync(path.join(plugin, 'lib', 'x.js'), 'utf8'), 'X', 'lib 文件应同步到临时插件目录')
  assert.equal(fs.readFileSync(path.join(plugin, 'lib', 'vendor', 'dep.js'), 'utf8'), 'DEP', 'vendor 子目录应同步')
  assert.equal(fs.readFileSync(path.join(plugin, 'package.json'), 'utf8'), fs.readFileSync(path.join(project, 'package.json'), 'utf8'), 'package.json 应同步')
  assert.equal(fs.readFileSync(path.join(plugin, 'locale', 'zh.json'), 'utf8'), '{"a":1}', 'locale 应同步')

  /* junction 指向项目（插件→源方向）：必须识别为同一目录跳过，不能假装同步成功 */
  const aliasProject = tmp('sync-to-alias-proj')
  makePackageDir(aliasProject)
  writeFile(aliasProject, 'lib/only.js', 'ONLY')
  const pluginAlias = makeJunction(aliasProject, 'sync-to-alias-link')
  const aliasLogs = []
  const aliasResult = syncTo.syncToPlugin({
    projectRoot: aliasProject,
    pluginRoot: pluginAlias,
    log: (line) => aliasLogs.push(line),
  })
  assert.equal(aliasResult.skippedSame, true, 'junction 指向项目时应跳过')
  assert.ok(!aliasLogs.some((line) => line.includes('插件目录已同步')), 'junction 指向项目时不得显示同步成功')

  /* junction 作为项目路径（源→插件方向）：同样必须识别为同一目录 */
  const reversePlugin = tmp('sync-to-reverse-plugin')
  makePackageDir(reversePlugin)
  const projectAlias = makeJunction(reversePlugin, 'sync-to-reverse-link')
  const reverseResult = syncTo.syncToPlugin({ projectRoot: projectAlias, pluginRoot: reversePlugin, log: () => {} })
  assert.equal(reverseResult.skippedSame, true, '项目路径是 junction 时也应识别为同一目录')

  /* 错误目标：包名不符 / 缺 package.json → 必须报错且不写入 */
  const wrongName = tmp('sync-to-wrong-name')
  writeFile(wrongName, 'package.json', JSON.stringify({ name: 'other-plugin' }))
  assert.throws(() => syncTo.syncToPlugin({ projectRoot: project, pluginRoot: wrongName, log: () => {} }),
    /不是 dsh-desktop-statusbar/, '包名不符的目标必须报错')
  assert.equal(fs.existsSync(path.join(wrongName, 'lib')), false, '错误目标不得被写入')

  const noPackage = tmp('sync-to-no-package')
  assert.throws(() => syncTo.syncToPlugin({ projectRoot: project, pluginRoot: noPackage, log: () => {} }),
    /不是 dsh-desktop-statusbar/, '缺 package.json 的目标必须报错')

  console.log('C) sync-to-plugin：同目录/junction 双向跳过；错误目标报错；正常只写临时目标')
}

/* ---------------------------------------------------------------- D：sync-from-plugin */
function testSyncFrom() {
  const sameRoot = tmp('sync-from-same')
  makePackageDir(sameRoot)
  const sameResult = syncFrom.syncFromPlugin({ projectRoot: sameRoot, pluginRoot: sameRoot, log: () => {} })
  assert.equal(sameResult.skippedSame, true, '源与目标相同应跳过')

  const project = tmp('sync-from-proj')
  const plugin = tmp('sync-from-plugin')
  writeFile(plugin, 'package.json', JSON.stringify({ name: PKG, version: '3.0.0' }))
  writeFile(plugin, 'lib/a.js', 'PLUGIN-OLD')
  writeFile(project, 'lib/a.js', 'PROJECT-NEW')
  /* 让项目文件明显比插件文件新（安全阀依据 mtime） */
  const now = Date.now() / 1000
  fs.utimesSync(path.join(project, 'lib', 'a.js'), now, now)
  fs.utimesSync(path.join(plugin, 'lib', 'a.js'), now - 1000, now - 1000)

  const guarded = syncFrom.syncFromPlugin({ projectRoot: project, pluginRoot: plugin, log: () => {} })
  assert.equal(guarded.skipped, 1, '项目较新的文件应被跳过')
  assert.equal(fs.readFileSync(path.join(project, 'lib', 'a.js'), 'utf8'), 'PROJECT-NEW', '项目较新时不得被覆盖')

  const forced = syncFrom.syncFromPlugin({ projectRoot: project, pluginRoot: plugin, force: true, log: () => {} })
  assert.equal(forced.changed, 1, '--force 应覆盖')
  assert.equal(fs.readFileSync(path.join(project, 'lib', 'a.js'), 'utf8'), 'PLUGIN-OLD', '--force 后以插件版为准')

  /* junction 指向项目（插件→源方向）：跳过，不能显示同步结果 */
  const aliasProject = tmp('sync-from-alias-proj')
  makePackageDir(aliasProject)
  writeFile(aliasProject, 'lib/a.js', 'SAME')
  const pluginAlias = makeJunction(aliasProject, 'sync-from-alias-link')
  const aliasLogs = []
  const aliasResult = syncFrom.syncFromPlugin({
    projectRoot: aliasProject,
    pluginRoot: pluginAlias,
    log: (line) => aliasLogs.push(line),
  })
  assert.equal(aliasResult.skippedSame, true, 'junction 指向项目时应跳过')
  assert.ok(!aliasLogs.some((line) => line.includes('项目已是最新') || line.includes('同步了')),
    'junction 指向项目时不得显示同步结果')

  /* junction 作为项目路径（源→插件方向）：同样必须识别为同一目录 */
  const reversePlugin = tmp('sync-from-reverse-plugin')
  makePackageDir(reversePlugin)
  const projectAlias = makeJunction(reversePlugin, 'sync-from-reverse-link')
  const reverseResult = syncFrom.syncFromPlugin({ projectRoot: projectAlias, pluginRoot: reversePlugin, log: () => {} })
  assert.equal(reverseResult.skippedSame, true, '项目路径是 junction 时也应识别为同一目录')

  /* 错误目标：包名不符 / 缺 package.json → 必须报错 */
  const wrongName = tmp('sync-from-wrong-name')
  writeFile(wrongName, 'package.json', JSON.stringify({ name: 'other-plugin' }))
  assert.throws(() => syncFrom.syncFromPlugin({ projectRoot: project, pluginRoot: wrongName, log: () => {} }),
    /不是 dsh-desktop-statusbar/, '包名不符的目标必须报错')
  const noPackage = tmp('sync-from-no-package')
  assert.throws(() => syncFrom.syncFromPlugin({ projectRoot: project, pluginRoot: noPackage, log: () => {} }),
    /不是 dsh-desktop-statusbar/, '缺 package.json 的目标必须报错')

  console.log('D) sync-from-plugin：同目录/junction 双向跳过；错误目标报错；冲突保护与 --force 保持')
}

/* ---------------------------------------------------------------- E：verify-release */
function makeReleaseFixture(name, opts) {
  const root = tmp(name)
  const version = '1.2.3'
  writeFile(root, 'package.json', JSON.stringify({
    name: PKG,
    version: version,
    type: 'module',
    main: './lib/index.js',
    exports: {
      '.': { default: './lib/index.js' },
      './client': { default: './lib/client.js' },
    },
    icon: 'icon.svg',
    files: ['lib', 'tests', 'tools', 'docs', 'locale', 'cordis.patch.yml', 'icon.svg', 'README.md', 'README.en.md', 'LICENSE'],
    dependencies: {},
    engines: { dsh: '>=0.2.0-rc.2' },
    dsh: { bundle: { patch: './cordis.patch.yml' }, client: { inject: ['@deepseek-ai/dsh-client-runtime'] } },
  }))
  writeFile(root, 'lib/index.js', 'export const ready = 1\n')
  writeFile(root, 'lib/client.js', 'const VERSION = "' + version + '";\n')
  writeFile(root, 'locale/zh.json', '{}')
  writeFile(root, 'locale/en.json', '{}')
  writeFile(root, 'tests/package.json', JSON.stringify({ type: 'commonjs' }))
  fs.mkdirSync(path.join(root, 'tools'), { recursive: true })
  writeFile(root, 'docs/pricing.png', 'png')
  writeFile(root, 'cordis.patch.yml', 'patch')
  writeFile(root, 'icon.svg', '<svg/>')
  writeFile(root, 'LICENSE', 'MIT')
  writeFile(root, 'README.md', '![x](docs/pricing.png)')
  writeFile(root, 'README.en.md', '![x](docs/pricing.png)')
  /* 把真实的 verify-release.js 复制进 fixture，让它以 fixture 为 ROOT 运行 */
  fs.copyFileSync(path.join(__dirname, 'verify-release.js'), path.join(root, 'tests', 'verify-release.js'))
  if (opts.lock === true) {
    writeFile(root, 'package-lock.json', JSON.stringify({
      name: PKG, version: version, lockfileVersion: 3, requires: true,
      packages: { '': { name: PKG, version: version, dependencies: {} } },
    }))
  }
  if (opts.git === true) writeFile(root, '.git', 'gitdir: ../../.git/worktrees/fixture\n')
  if (opts.gitignore === true) writeFile(root, '.gitignore', 'node_modules\n')
  return root
}

function runReleaseFixture(root) {
  const run = spawnSync(process.execPath, [path.join(root, 'tests', 'verify-release.js')], { stdio: 'ignore' })
  return run.status
}

function testVerifyRelease() {
  /* 发布包：没有 package-lock、没有 .git/.gitignore → 跳过锁检查，通过 */
  const pkgOnly = makeReleaseFixture('release-pkg', { lock: false, git: false, gitignore: false })
  assert.equal(runReleaseFixture(pkgOnly), 0, '包内无锁也应能跑通过（跳过锁检查）')

  /* 源码检出：有 .git 但缺 package-lock → 必须报错 */
  const srcNoLock = makeReleaseFixture('release-src-nolock', { lock: false, git: true })
  assert.notEqual(runReleaseFixture(srcNoLock), 0, '源码检出缺 package-lock 必须报错')

  /* 源码检出：有锁 → 通过 */
  const srcWithLock = makeReleaseFixture('release-src-lock', { lock: true, git: true })
  assert.equal(runReleaseFixture(srcWithLock), 0, '源码带锁应通过')
  console.log('E) verify-release：包内无锁可跑；源码缺锁报错；源码带锁通过')
}

/* ---------------------------------------------------------------- F：CLI */
function testCliValidation() {
  /* CLI：环境变量指向源码仓库的 junction → 按真实路径识别为同目录，提示跳过 */
  const repoRoot = path.join(TOOLS, '..')
  const alias = makeJunction(repoRoot, 'cli-alias')
  const toAlias = runCli('sync-to-plugin.cjs', { DSH_STATUS_BAR_PLUGIN_DIR: alias })
  assert.equal(toAlias.status, 0, 'CLI 同目录应正常退出')
  assert.ok(toAlias.output.includes('跳过同步'), 'CLI 应提示跳过')
  assert.ok(!toAlias.output.includes('插件目录已同步'), 'CLI 同目录不得显示同步成功')

  const fromAlias = runCli('sync-from-plugin.cjs', { DSH_STATUS_BAR_PLUGIN_DIR: alias })
  assert.equal(fromAlias.status, 0, 'CLI 同目录应正常退出')
  assert.ok(fromAlias.output.includes('跳过同步'), 'CLI 应提示跳过')
  assert.ok(!fromAlias.output.includes('同步了'), 'CLI 同目录不得显示同步结果')

  /* CLI：错误目标（包名不符）→ 必须失败且不写入 */
  const wrong = tmp('cli-wrong')
  writeFile(wrong, 'package.json', JSON.stringify({ name: 'other-plugin' }))
  for (const script of ['sync-to-plugin.cjs', 'sync-from-plugin.cjs']) {
    const run = runCli(script, { DSH_STATUS_BAR_PLUGIN_DIR: wrong })
    assert.notEqual(run.status, 0, script + ' 指向错误目标必须失败')
    assert.ok(run.output.includes('不是 dsh-desktop-statusbar'), script + ' 应说明包名不符')
  }
  assert.equal(fs.existsSync(path.join(wrong, 'lib')), false, 'CLI 不得向错误目标写入')
  console.log('F) CLI：junction 别名提示跳过；错误目标失败且不写入')
}

function main() {
  testPluginDir()
  testConsistency()
  testSyncTo()
  testSyncFrom()
  testVerifyRelease()
  testCliValidation()
  console.log('\n= verify-tooling 通过')
}

try {
  main()
} catch (error) {
  console.error(error)
  process.exitCode = 1
}
