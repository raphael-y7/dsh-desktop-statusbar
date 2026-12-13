/**
 * 更新安全回归：快照读取错误、修复版本解析、回滚自身失败。
 *
 * 全部用临时目录 + 注入的 runCommand 模拟，不执行真实 pnpm、不联网、不碰真实 profile：
 *   1. snapshotFile 只有 ENOENT 能记「原本不存在」；EBUSY/EPERM/EISDIR 等必须
 *      在修改前安全失败，否则回滚会把真实文件当成「新建的」删掉。
 *   2. repair 的 `^3.0.9` / `~3.1.0` 必须解析成精确的锁定版/原装版，
 *      确定不了就停止，绝不退回 `@latest` 静默升级。
 *   3. 回滚自身失败不能中断其余文件的恢复，也不能吞掉原始失败原因。
 *
 * 用法：node tests/verify-update-safe.mjs；退出码 0 = 通过。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const mod = await import('../lib/self-update.js')
const { findProfileDir } = await import('../lib/release-age.js')
const {
  installedVersionInProfile,
  resolveRepairTarget,
  runSelfUpdate,
} = mod

/** 每个用例一个临时根目录，结束时统一删。 */
const temps = []
function makeTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  temps.push(dir)
  return dir
}

/** 写一个最小的 profile：可控制声明版本、锁文件、实际安装物。 */
function makeProfile(options = {}) {
  const root = makeTemp('dsb-safe-profile-')
  const profile = join(root, 'profile')
  /* 默认把“运行中的插件目录”放在 profile 之外的一层，避免它被误当成
     node_modules 里的实际安装物；需要测实际安装物时用 installed 显式创建。 */
  const selfDir = options.selfDir === undefined
    ? join(profile, 'plugin-src')
    : options.selfDir
  mkdirSync(selfDir, { recursive: true })
  const dependencies = options.dependencies === undefined
    ? { 'dsh-desktop-statusbar': options.declared === undefined ? '3.1.0' : options.declared }
    : options.dependencies
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'dsb-test-profile', private: true, dependencies }), 'utf8')
  writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n', 'utf8')
  if (options.lockText !== undefined && options.lockText !== null) {
    writeFileSync(join(profile, 'pnpm-lock.yaml'), options.lockText, 'utf8')
  }
  if (options.installed !== undefined && options.installed !== null) {
    const live = join(profile, 'node_modules', 'dsh-desktop-statusbar')
    mkdirSync(live, { recursive: true })
    writeFileSync(join(live, 'package.json'), JSON.stringify({ name: 'dsh-desktop-statusbar', version: options.installed }), 'utf8')
  }
  /* selfVersion === null 表示连当前运行目录都读不到版本（用于“完全无法确定”的用例）。 */
  if (options.selfVersion !== null) {
    writeFileSync(join(selfDir, 'package.json'), JSON.stringify({
      name: 'dsh-desktop-statusbar',
      version: options.selfVersion === undefined ? '3.1.0' : options.selfVersion,
    }), 'utf8')
  }
  return { root, profile, selfDir }
}

/** 生成一段 pnpm lock（importer 里锁定本插件版本）。 */
function lockText(version, specifier = '^3.0.9') {
  return [
    "lockfileVersion: '9.0'",
    '',
    'importers:',
    '',
    '  .:',
    '    dependencies:',
    '      dsh-desktop-statusbar:',
    '        specifier: ' + specifier,
    '        version: ' + version,
    '',
    'packages:',
    '',
    '  dsh-desktop-statusbar@' + version + ':',
    '    resolution: {integrity: sha512-placeholder}',
    '',
  ].join('\n')
}

const savedCustom = process.env.DSH_DESKTOP_STATUSBAR_PNPM
const savedHost = process.env.DSH_DESKTOP_PNPM_ENTRY
/** 定位阶段只认环境变量，不真的执行 —— 测试里的 runCommand 全部是注入的假实现。 */
process.env.DSH_DESKTOP_STATUSBAR_PNPM = JSON.stringify([process.execPath, '-e', 'process.exit(0)'])
delete process.env.DSH_DESKTOP_PNPM_ENTRY

try {
  /* ================================================================ 1. 快照失败 */
  {
    const { profile, selfDir } = makeProfile({ declared: '3.1.0', installed: '3.1.0' })
    /* 用一个目录冒充 pnpm-lock.yaml：readFileSync 会报 EISDIR（非 ENOENT）。 */
    mkdirSync(join(profile, 'pnpm-lock.yaml'))
    const packageBefore = readFileSync(join(profile, 'package.json'), 'utf8')
    const workspaceBefore = readFileSync(join(profile, 'pnpm-workspace.yaml'), 'utf8')
    let calls = 0
    const result = await runSelfUpdate({
      selfDir,
      version: '9.9.9',
      runCommand: async () => { calls += 1; return { exitCode: 0, stdout: '', stderr: '', timedOut: false } },
    })
    assert.strictEqual(result.ok, false, '快照读不到时必须失败')
    assert.strictEqual(result.reason, 'snapshot-failed', '给出 snapshot-failed，而不是继续当成文件不存在')
    assert.ok(String(result.detail).includes('pnpm-lock.yaml'), 'detail 指明读不到的文件')
    assert.strictEqual(calls, 0, '快照失败必须在任何安装命令之前停止')
    assert.strictEqual(readFileSync(join(profile, 'package.json'), 'utf8'), packageBefore, 'package.json 一个字节都不能变')
    assert.strictEqual(readFileSync(join(profile, 'pnpm-workspace.yaml'), 'utf8'), workspaceBefore, 'pnpm-workspace.yaml 一个字节都不能变')
    console.log('快照失败：非 ENOENT 读取失败在修改前停止，文件原样')
  }

  /* 文件真的不存在（ENOENT）仍然允许继续 —— 修复模式不写豁免，只跑注入命令。 */
  {
    const { profile, selfDir } = makeProfile({ declared: '3.1.0', installed: '3.1.0' })
    assert.strictEqual(existsSync(join(profile, 'pnpm-lock.yaml')), false, '前置：没有 pnpm-lock.yaml')
    const result = await runSelfUpdate({
      selfDir,
      mode: 'repair',
      runCommand: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
    })
    assert.strictEqual(result.ok, true, '缺 pnpm-lock.yaml 属正常（ENOENT），修复仍可继续：' + JSON.stringify(result))
    console.log('快照缺失：真正的 ENOENT 不阻塞修复')
  }

  /* ============================================================ 2. 修复版本解析 */
  {
    const exact = makeProfile({ declared: '3.1.0' })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(exact.profile)),
      { ok: true, version: '3.1.0', source: 'declared-exact' },
      '声明写精确版本 → 直接用原装精确版',
    )

    const ranged = makeProfile({ declared: '^3.0.9', installed: '3.0.8', lockText: lockText('3.0.9') })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(ranged.profile)),
      { ok: true, version: '3.0.9', source: 'lockfile' },
      '^3.0.9 → 取锁文件里的 3.0.9，而不是 latest',
    )

    const tilde = makeProfile({ declared: '~3.1.0', installed: '3.1.0' })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(tilde.profile)),
      { ok: true, version: '3.1.0', source: 'installed' },
      '~3.1.0 无锁文件 → 取实际安装物的精确版本',
    )

    /* P1：过期锁文件不能把实际安装的新版降级 */
    const noDowngrade = makeProfile({ declared: '^3.0.9', installed: '3.1.0', lockText: lockText('2.0.0') })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(noDowngrade.profile)),
      { ok: true, version: '3.1.0', source: 'installed' },
      '实际安装 3.1.0 符合 ^3.0.9 时优先用它，不能被锁文件 2.0.0 降级',
    )

    const outOfRange = makeProfile({ declared: '^3.0.9', installed: '2.0.0', lockText: lockText('2.0.0') })
    const outOfRangeResult = resolveRepairTarget(outOfRange.profile)
    assert.strictEqual(outOfRangeResult.ok, false, '实际安装物和锁文件都不符合声明范围时必须停止')
    assert.strictEqual(outOfRangeResult.reason, 'repair-version-unknown', '范围不满足给 repair-version-unknown')

    const exactWins = makeProfile({ declared: '3.0.9', installed: '3.1.0', lockText: lockText('2.0.0') })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(exactWins.profile)),
      { ok: true, version: '3.0.9', source: 'declared-exact' },
      '声明是精确版本时优先级最高，不因实际安装物/锁文件改变',
    )

    const unsupportedRange = makeProfile({ declared: '>=3.0.9', installed: '3.1.0' })
    const unsupportedResult = resolveRepairTarget(unsupportedRange.profile)
    assert.strictEqual(unsupportedResult.ok, false, '不支持的声明范围必须停止，不自造 semver')
    assert.strictEqual(unsupportedResult.reason, 'repair-version-unknown', '不支持的声明范围给 repair-version-unknown')

    const prerelease = makeProfile({ declared: '^3.1.0', installed: '3.1.0-beta.1', selfVersion: null })
    const prereleaseResult = resolveRepairTarget(prerelease.profile)
    assert.strictEqual(prereleaseResult.ok, false, '稳定范围不应把预发布版当成满足')
    assert.strictEqual(prereleaseResult.reason, 'repair-version-unknown', '预发布版不满足稳定范围时停止')

    /* ^3.1.0-beta.1 的预发布基点不能把更低的 3.1.0-alpha.1 当成满足；
       不支持完整 semver 范围时安全拒绝，不猜。 */
    const prereleaseRange = makeProfile({ declared: '^3.1.0-beta.1', installed: '3.1.0-alpha.1', selfVersion: null })
    const prereleaseRangeResult = resolveRepairTarget(prereleaseRange.profile)
    assert.strictEqual(prereleaseRangeResult.ok, false, '预发布基点范围不应选中更低的 alpha')
    assert.strictEqual(prereleaseRangeResult.reason, 'repair-version-unknown', '无法证明满足预发布范围时停止')

    const tildePrereleaseRange = makeProfile({ declared: '~3.1.0-beta.1', installed: '3.1.0-alpha.1', selfVersion: null })
    const tildePrereleaseRangeResult = resolveRepairTarget(tildePrereleaseRange.profile)
    assert.strictEqual(tildePrereleaseRangeResult.ok, false, '~ 预发布基点范围同样不应选中 alpha')
    assert.strictEqual(tildePrereleaseRangeResult.reason, 'repair-version-unknown', '~ 预发布范围无法证明时停止')

    /* 精确给出的预发布版本仍然优先，不受上面的范围拒绝影响。 */
    const exactPrerelease = makeProfile({ declared: '3.1.0-alpha.1', installed: null, selfVersion: null })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(exactPrerelease.profile)),
      { ok: true, version: '3.1.0-alpha.1', source: 'declared-exact' },
      '精确预发布版本照样直接使用',
    )

    const selfOnly = makeProfile({ declared: '~3.1.0', installed: null })
    assert.deepStrictEqual(
      (({ ok, version, source }) => ({ ok, version, source }))(resolveRepairTarget(selfOnly.profile, selfOnly.selfDir)),
      { ok: true, version: '3.1.0', source: 'installed' },
      '顶层 node_modules 不可读时退回当前运行目录的原装版本',
    )

    const unknown = makeProfile({ declared: '^3.0.9', installed: null, selfVersion: null })
    const unknownResult = resolveRepairTarget(unknown.profile)
    assert.strictEqual(unknownResult.ok, false, '范围且无锁文件/实际安装物时必须停止')
    assert.strictEqual(unknownResult.reason, 'repair-version-unknown', '给出 repair-version-unknown')

    /* packages 段里的 dsh-desktop-statusbar@9.9.9 不能被误当成 importer 的锁定版 */
    const onlyPackages = makeProfile({
      declared: '^3.0.9',
      installed: null,
      selfVersion: null,
      lockText: [
        "lockfileVersion: '9.0'",
        '',
        'packages:',
        '',
        '  dsh-desktop-statusbar@9.9.9:',
        '    resolution: {integrity: sha512-placeholder}',
        '',
      ].join('\n'),
    })
    const onlyPackagesResult = resolveRepairTarget(onlyPackages.profile)
    assert.strictEqual(onlyPackagesResult.ok, false, 'packages 段的条目不是锁定版，不能拿来当修复目标')

    /* peer 后缀必须剥掉 */
    const withPeer = makeProfile({
      declared: '^3.0.9',
      installed: null,
      lockText: lockText('3.0.9(react@19.0.0)'),
    })
    assert.strictEqual(resolveRepairTarget(withPeer.profile).version, '3.0.9', '锁定版的 peer 后缀被剥离')
    console.log('修复版本解析：精确优先 / 范围不降级 / 锁定版 / 无法确定停止 / 不误读 packages 段')
  }

  /* isolated 布局：实际安装物看 profile 顶层的 node_modules/<包名>，不是 selfDir 旧目录 */
  {
    const root = makeTemp('dsb-safe-isolated-')
    const profile = join(root, 'profile')
    const isolatedSelf = join(profile, 'node_modules', '.pnpm', 'dsh-desktop-statusbar@3.0.9', 'node_modules', 'dsh-desktop-statusbar')
    mkdirSync(isolatedSelf, { recursive: true })
    mkdirSync(join(profile, 'node_modules', 'dsh-desktop-statusbar'), { recursive: true })
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'p', dependencies: { 'dsh-desktop-statusbar': '^3.0.9' } }), 'utf8')
    writeFileSync(join(profile, 'pnpm-workspace.yaml'), 'packages:\n  - .\n', 'utf8')
    writeFileSync(join(isolatedSelf, 'package.json'), JSON.stringify({ name: 'dsh-desktop-statusbar', version: '3.0.9' }), 'utf8')
    writeFileSync(join(profile, 'node_modules', 'dsh-desktop-statusbar', 'package.json'), JSON.stringify({ name: 'dsh-desktop-statusbar', version: '3.1.0' }), 'utf8')
    assert.strictEqual(installedVersionInProfile(profile), '3.1.0', 'isolated 布局下读顶层链接指向的实际版本')
    assert.strictEqual(findProfileDir(isolatedSelf), profile, '从 .pnpm 深层目录也能向上找到 profile')
    console.log('isolated 路径：实际安装物取顶层 node_modules，profile 向上查找正常')
  }

  /* ====================================================== 3. 修复执行 + 实际安装物核验 */
  {
    const { profile, selfDir } = makeProfile({ declared: '^3.0.9', installed: '3.0.8', lockText: lockText('3.0.9') })
    let calls = 0
    let targetArg = null
    const result = await runSelfUpdate({
      selfDir,
      mode: 'repair',
      runCommand: async (command, args) => {
        calls += 1
        targetArg = args[args.length - 1]
        /* 模拟 pnpm 装好锁定版：更新 profile 顶层的实际安装物。 */
        writeFileSync(join(profile, 'node_modules', 'dsh-desktop-statusbar', 'package.json'), JSON.stringify({
          name: 'dsh-desktop-statusbar', version: '3.0.9',
        }), 'utf8')
        return { exitCode: 0, stdout: 'added 1 package', stderr: '', timedOut: false }
      },
    })
    assert.strictEqual(calls, 1, '修复命令执行一次')
    assert.strictEqual(targetArg, 'dsh-desktop-statusbar@3.0.9', '传给 pnpm 的是锁定精确版，不是 latest')
    assert.strictEqual(result.ok, true, '修复成功：' + JSON.stringify(result))
    assert.strictEqual(result.to, null, 'repair 模式没有目标版本，to 必须是 null')
    assert.strictEqual(installedVersionInProfile(profile), '3.0.9', '修复后实际安装物是锁定版')
    console.log('修复执行：pnpm 收到精确锁定版，修完回读实际安装物')
  }

  /* P1 端到端：runSelfUpdate 不能把符合范围的 3.1.0 降级到旧锁文件 2.0.0 */
  {
    const { profile, selfDir } = makeProfile({ declared: '^3.0.9', installed: '3.1.0', lockText: lockText('2.0.0') })
    let targetArg = null
    const result = await runSelfUpdate({
      selfDir,
      mode: 'repair',
      runCommand: async (command, args) => {
        targetArg = args[args.length - 1]
        return { exitCode: 0, stdout: '', stderr: '', timedOut: false }
      },
    })
    assert.strictEqual(targetArg, 'dsh-desktop-statusbar@3.1.0', 'pnpm 收到的目标必须是符合范围的实际版本')
    assert.strictEqual(result.ok, true, '修复成功：' + JSON.stringify(result))
    assert.strictEqual(installedVersionInProfile(profile), '3.1.0', '实际安装物保持 3.1.0，没有降级')
    console.log('修复不降级：过期锁文件不会覆盖符合声明的实际版本')
  }

  /* 修复目标确定不了：必须在任何命令前停止 */
  {
    const { profile, selfDir } = makeProfile({ declared: '^3.0.9', installed: null, selfVersion: null })
    let calls = 0
    const result = await runSelfUpdate({
      selfDir,
      mode: 'repair',
      runCommand: async () => { calls += 1; return { exitCode: 0, stdout: '', stderr: '', timedOut: false } },
    })
    assert.strictEqual(result.ok, false, '无法确定修复版本必须失败')
    assert.strictEqual(result.reason, 'repair-version-unknown', '原因是 repair-version-unknown')
    assert.strictEqual(calls, 0, '没有执行 pnpm')
    console.log('修复停止：确定不了版本时不执行任何安装')
  }

  /* ============================================================ 4. 回滚自身失败 */
  {
    const { profile, selfDir } = makeProfile({ declared: '3.1.0', installed: '3.1.0' })
    const lockFile = join(profile, 'pnpm-lock.yaml')
    writeFileSync(lockFile, 'original-lock\n', 'utf8')
    const packageFile = join(profile, 'package.json')
    const lockBefore = readFileSync(lockFile, 'utf8')
    const result = await runSelfUpdate({
      selfDir,
      version: '9.9.9',
      runCommand: async () => {
        /* 让 package.json 变成目录：回滚写回它必然失败。 */
        rmSync(packageFile, { recursive: true, force: true })
        mkdirSync(packageFile)
        /* 锁文件被改脏：另一个文件必须仍能恢复。 */
        writeFileSync(lockFile, 'corrupted-lock\n', 'utf8')
        return { exitCode: 1, stdout: '', stderr: 'ERR_PNPM_FAKE failure', timedOut: false }
      },
    })
    assert.strictEqual(result.ok, false, '更新失败')
    assert.strictEqual(result.reason, 'rollback-failed', '回滚自身失败要如实报 rollback-failed')
    assert.strictEqual(result.originalReason, 'install-failed', '原始失败原因保留在 result 上')
    assert.ok(String(result.detail).includes('原始失败原因'), 'detail 里有原始失败原因')
    assert.ok(String(result.rollbackError).includes('package.json'), 'rollbackError 指明哪个文件回滚失败')
    assert.strictEqual(readFileSync(lockFile, 'utf8'), lockBefore, '单个文件回滚失败不能阻断其它文件恢复')
    console.log('回滚自身失败：报告 rollback-failed，其余文件仍恢复，原始失败原因不丢')
  }

  /* 原本不存在（ENOENT）的文件在回滚时仍应删除 */
  {
    const { profile, selfDir } = makeProfile({ declared: '3.1.0', installed: '3.1.0' })
    const lockFile = join(profile, 'pnpm-lock.yaml')
    assert.strictEqual(existsSync(lockFile), false, '前置：没有锁文件')
    const result = await runSelfUpdate({
      selfDir,
      version: '9.9.9',
      runCommand: async () => {
        writeFileSync(lockFile, 'created-by-pnpm\n', 'utf8')
        return { exitCode: 1, stdout: '', stderr: 'fake failure', timedOut: false }
      },
    })
    assert.strictEqual(result.ok, false, '更新失败')
    assert.strictEqual(result.reason, 'install-failed', '失败原因如实')
    assert.strictEqual(existsSync(lockFile), false, '快照时不存在、运行后被创建的文件，回滚必须删掉')
    console.log('回滚删除：真正的 missing 文件仍按原语义删除')
  }

  console.log('\nUPDATE SAFE CHECKS PASSED')
} finally {
  if (savedCustom === undefined) delete process.env.DSH_DESKTOP_STATUSBAR_PNPM
  else process.env.DSH_DESKTOP_STATUSBAR_PNPM = savedCustom
  if (savedHost === undefined) delete process.env.DSH_DESKTOP_PNPM_ENTRY
  else process.env.DSH_DESKTOP_PNPM_ENTRY = savedHost
  for (const dir of temps) {
    try { rmSync(dir, { recursive: true, force: true }) } catch (error) { /* 清理失败不影响结论 */ }
  }
}
