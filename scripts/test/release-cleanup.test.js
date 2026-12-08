'use strict';

// 构建产物清场 + 原生启动器命名守卫。
// 两个都属于「一改就静默坏掉」的类型：产物没清干净会让人以为新包没生效；
// 启动器文件名写死旧名会让 CodeDaddy 包直接报「无法验证 Windows 启动权限」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { cleanRelease, assertSafeRoot, main, DEFAULT_KEEP } = require('../clean-release.js');
const boundary = require('../windows-process-boundary.js');
const { productFileBaseFor } = require('../profiles.js');

const root = path.join(__dirname, '..', '..');
function read(file) {
  return fs.readFileSync(path.join(root, file), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

function makeReleaseFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-release-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'windows'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'windows', 'old-Setup-1.0.0.exe'), 'x');
  fs.writeFileSync(path.join(dir, 'old-portable.zip'), 'x');
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'workbuddy-cn');
  fs.mkdirSync(path.join(dir, '.cache', 'go'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.cache', 'go', 'go.exe'), 'x');
  return dir;
}

test('构建前清场：删除全部旧产物，只保留 .cache 缓存', (t) => {
  const dir = makeReleaseFixture(t);
  const result = cleanRelease({ root: dir });
  assert.equal(result.ok, true, result.failures.map((f) => f.message).join('; '));
  assert.deepEqual(fs.readdirSync(dir), ['.cache']);
  assert.ok(fs.existsSync(path.join(dir, '.cache', 'go', 'go.exe')), '缓存必须保留，否则每次构建都要重下工具链');
  assert.deepEqual(DEFAULT_KEEP, ['.cache']);
  assert.deepEqual(result.kept, ['.cache']);
});

test('--dry-run 不删除任何东西，只报告待清理项', (t) => {
  const dir = makeReleaseFixture(t);
  const result = cleanRelease({ root: dir, dryRun: true });
  assert.equal(result.ok, true);
  assert.ok(result.removed.includes('old-portable.zip'));
  assert.ok(fs.existsSync(path.join(dir, 'old-portable.zip')), 'dry-run 不能真的删');
  assert.ok(fs.existsSync(path.join(dir, 'windows', 'old-Setup-1.0.0.exe')));
});

test('--all 连构建缓存一起清空', (t) => {
  const dir = makeReleaseFixture(t);
  const result = cleanRelease({ root: dir, all: true });
  assert.equal(result.ok, true);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('拒绝清理仓库根目录、用户目录等非产物目录', () => {
  assert.throws(() => assertSafeRoot(root), /拒绝清理/);
  assert.throws(() => assertSafeRoot(os.homedir()), /拒绝清理/);
  // 白名单：源码目录也必须拒绝。旧实现只做黑名单比对，会把 scripts/ 整棵删掉。
  assert.throws(() => assertSafeRoot(path.join(root, 'scripts')), /拒绝清理/);
  assert.throws(() => assertSafeRoot(path.join(os.homedir(), 'Pictures')), /拒绝清理/);
  assert.throws(() => assertSafeRoot(path.join(os.homedir(), 'Desktop', 'x')), /拒绝清理/);
});

test('--keep / --root 缺值直接报错，不会让 .cache 静默进入待删列表', () => {
  const messages = [];
  const originalError = console.error;
  console.error = (...args) => messages.push(args.join(' '));
  try {
    assert.equal(main(['--keep']), 2, '--keep 末尾缺值必须报错');
    assert.equal(main(['--keep=']), 2, '--keep= 空值必须报错');
    assert.equal(main(['--root', '--dry-run']), 2, '--root 后面跟着选项时必须报错，不能把 --dry-run 当路径');
    assert.equal(main(['--root']), 2);
  } finally {
    console.error = originalError;
  }
  assert.equal(messages.length, 4);
  assert.ok(messages.every((line) => /缺少/.test(line)), messages.join(' | '));
});

test('四产品构建入口都在构建前清场', () => {
  const zip = read('scripts/build-win-zip.sh');
  const release = read('scripts/build-win-release.ps1');
  // 全量构建（未指定 profile 的分支）必须先清场，再进入逐产品循环。
  const loopIndex = zip.indexOf('for profile in $PROFILE_IDS');
  const cleanIndex = zip.indexOf('node "$DIR/scripts/clean-release.js"');
  assert.ok(cleanIndex > 0, 'build-win-zip.sh 全量构建必须调用 clean-release.js');
  assert.ok(cleanIndex < loopIndex, '清场必须发生在逐产品构建之前');
  assert.match(zip, /WORKDADDY_CLEAN_RELEASE/);
  // 单产品 staging 不能顺手清掉其它产品刚生成的产物。
  assert.ok(
    zip.indexOf('if [ "${WORKDADDY_CLEAN_RELEASE:-0}" = "1" ]') < zip.indexOf('OUT="release/windows/'),
    '单产品清场必须是显式开关',
  );
  assert.match(release, /clean-release\.js/, 'build-win-release.ps1 必须调用同一个清场脚本');
  assert.ok(
    release.indexOf('clean-release.js') < release.indexOf('Invoke-WindowsZipBuild'),
    '发布构建必须先清场再打包',
  );
});

test('原生启动器文件名跟随产品，回退旧名兼容开发目录', (t) => {
  for (const profile of ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl']) {
    const base = productFileBaseFor(profile);
    assert.equal(boundary.nativeLauncherFileName(profile), `${base}Launcher.exe`);
  }
  assert.equal(boundary.nativeLauncherFileName('unknown-profile'), 'WorkDaddyLauncher.exe');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-launcher-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  // 只有旧名（开发目录/历史包）：回退到旧名，不能因为改名而无法启动。
  fs.writeFileSync(path.join(dir, 'WorkDaddyLauncher.exe'), 'x');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'WorkDaddyLauncher.exe'));
  // 产品名存在时优先产品名。
  fs.writeFileSync(path.join(dir, 'CodeDaddyCNLauncher.exe'), 'x');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'CodeDaddyCNLauncher.exe'));

  // 源码里不能再出现写死的旧启动器名（否则 CodeDaddy 启动时直接失败）。
  assert.doesNotMatch(read('scripts/windows-process-boundary.js'), /path\.join\(appDir, 'WorkDaddyLauncher\.exe'\)/);
  const go = read('scripts/windows-native/main.go');
  assert.doesNotMatch(go, /expectedLauncher := filepath\.Join\(appDir, "WorkDaddyLauncher\.exe"\)/);
  assert.match(go, /os\.Executable\(\)/, '停止生命周期必须用自身可执行文件推断启动器名');
});

test('同目录解压了两个产品时，不回退到另一个产品的启动器', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-launcher-mixed-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'WorkDaddyLauncher.exe'), 'x');
  fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'workbuddy-cn');
  assert.equal(
    boundary.resolveNativeLauncher(dir, 'codebuddy-cn'),
    path.join(dir, 'CodeDaddyCNLauncher.exe'),
    '目录属于 WorkDaddy 时，CodeDaddy 不能用它的启动器回答 --launch-context'
  );
  // 目录确实属于当前 profile（旧包只有旧名）时仍要能回退，否则老安装包装完起不来。
  fs.writeFileSync(path.join(dir, 'scripts', 'profile-id.txt'), 'codebuddy-cn');
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'WorkDaddyLauncher.exe'));
  // 没有 profile-id.txt 的老开发目录保持原行为。
  fs.rmSync(path.join(dir, 'scripts', 'profile-id.txt'));
  assert.equal(boundary.resolveNativeLauncher(dir, 'codebuddy-cn'), path.join(dir, 'WorkDaddyLauncher.exe'));
});
