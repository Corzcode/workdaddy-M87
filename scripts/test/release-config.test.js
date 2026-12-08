'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const { checkReleaseConfig } = require('../check-release-config.js');
const { planRelease, EXPECTED_ASSETS } = require('../release-plan.js');

const ROOT = path.resolve(__dirname, '../..');
const PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];
const PS1_FILES = ['install-win.ps1', 'uninstall-win.ps1', 'apply-update.ps1'];
// 不同终端的 PATH 差异很大：Windows 上 python 可能是商店占位符，
// py 启动器反而可用；这里逐个探测，避免钩子因工具缺失误报测试失败。
function resolvePython() {
  const candidates = process.env.PYTHON
    ? [process.env.PYTHON]
    : (process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']);
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['-c', 'import sys; sys.exit(0)'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const PYTHON = resolvePython();
const SKIP_NO_PYTHON = '未找到可用的 Python，跳过构建 staging 测试（CI 会执行）';

function resolveBash() {
  const candidates = [];
  if (process.env.WORKDADDY_BASH) candidates.push(process.env.WORKDADDY_BASH);
  if (process.platform === 'win32') {
    for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
      if (base) candidates.push(path.join(base, 'Git', 'bin', 'bash.exe'));
    }
  }
  candidates.push('bash');
  for (const candidate of candidates) {
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return candidate;
  }
  return null;
}

const BASH = resolveBash();
const SKIP_NO_BASH = '未找到可用的 Bash（已优先探测 Git Bash），跳过 Bash 契约测试（CI 会执行）';

function source(name) {
  return fs.readFileSync(path.join(ROOT, name), 'utf8');
}

function temporaryRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-release-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function profileStagingCode() {
  const build = source('scripts/build-win-zip.sh');
  const match = build.match(/PROFILE="\$PROFILE" BUILD_VERSION="\$VERSION" "\$PYTHON_BIN"[^\n]*<<'PY'\n([\s\S]*?)\nPY\n/);
  assert.ok(match, 'build-win-zip.sh 必须保留可验证的 profile staging Python 块');
  return match[1];
}

function runPython(code, args, env = {}) {
  return spawnSync(PYTHON, ['-c', code, ...args], {
    cwd: ROOT,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', ...env },
    encoding: 'utf8',
  });
}

function seedStaging(root, version) {
  const scripts = path.join(root, 'scripts');
  fs.mkdirSync(scripts, { recursive: true });
  for (const name of [...PS1_FILES, 'daemon.js', 'win-launcher.js', 'watchdog.js']) {
    fs.copyFileSync(path.join(ROOT, 'scripts', name), path.join(scripts, name));
  }
  // package.json 是可选的；用临时元数据验证同步逻辑，不依赖仓库是否提供它。
  fs.writeFileSync(path.join(scripts, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0' }));
  return { scripts, version };
}

test('install/uninstall source defaults use only the build placeholder', () => {
  for (const name of ['install-win.ps1', 'uninstall-win.ps1']) {
    const text = source(`scripts/${name}`);
    assert.equal((text.match(/\[string\]\$Profile = '__WBS_DEFAULT_PROFILE__'/g) || []).length, 1, name);
    assert.doesNotMatch(text, /\[string\]\$Profile = 'workbuddy-cn'/, name);
    assert.match(text, /\$Profile -eq '__WBS_DEFAULT_PROFILE__'/, name);
  }
});

for (const profile of PROFILES) {
  test(`staging replaces the placeholder for ${profile} without changing source`, t => {
    if (!PYTHON) { t.skip(SKIP_NO_PYTHON); return; }
    const root = temporaryRoot(t);
    const { version } = checkReleaseConfig();
    const { scripts } = seedStaging(root, version);
    const originals = new Map(PS1_FILES.map(name => [name, fs.readFileSync(path.join(scripts, name))]));
    const result = runPython(profileStagingCode(), [scripts], { PROFILE: profile, BUILD_VERSION: version });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    for (const name of PS1_FILES) {
      const output = fs.readFileSync(path.join(scripts, name));
      assert.ok(output.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])), `${name}: BOM preserved`);
      const text = output.toString('utf8');
      assert.ok(text.includes(`[string]$Profile = '${profile}'`), `${name}: default profile`);
      assert.match(text, /\$Profile -eq '__WBS_DEFAULT_PROFILE__'/, `${name}: source fallback retained`);
      assert.deepEqual(fs.readFileSync(path.join(ROOT, 'scripts', name)), originals.get(name), `${name}: source untouched`);
    }
    const daemon = fs.readFileSync(path.join(scripts, 'daemon.js'), 'utf8');
    assert.ok(daemon.includes(`const DAEMON_VERSION = '${version}';`));
    assert.match(daemon, new RegExp(`const DAEMON_BUILD_ID = 'release-${version.replace(/\./g, '\\.')}(?:-[^']*)?';`));
    const packageJson = JSON.parse(fs.readFileSync(path.join(scripts, 'package.json'), 'utf8'));
    assert.equal(packageJson.version, version);
  });
}

test('staging rejects a missing placeholder instead of shipping a CN default', t => {
  if (!PYTHON) { t.skip(SKIP_NO_PYTHON); return; }
  const root = temporaryRoot(t);
  const { version } = checkReleaseConfig();
  const { scripts } = seedStaging(root, version);
  const target = path.join(scripts, 'uninstall-win.ps1');
  fs.writeFileSync(target, fs.readFileSync(target, 'utf8').replace("'__WBS_DEFAULT_PROFILE__'", "'workbuddy-cn'"));
  const result = runPython(profileStagingCode(), [scripts], { PROFILE: 'codebuddy-intl', BUILD_VERSION: version });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /必须且只能包含一个/);
});

test('Node version resolves one immutable URL/SHA pair and rejects mismatches', t => {
  if (!BASH) { t.skip(SKIP_NO_BASH); return; }
  const build = source('scripts/build-win-zip.sh');
  const match = build.match(/(resolve_node_runtime\(\) \{[\s\S]*?\n\})/);
  assert.ok(match, 'Node URL/SHA 必须来自版本映射');
  const run = (version, extra = {}) => spawnSync(BASH, ['-c', `${match[1]}\nresolve_node_runtime "$WORKDADDY_NODE_VERSION"`], {
    env: { ...process.env, WORKDADDY_NODE_VERSION: version, ...extra },
    encoding: 'utf8',
  });
  const pinned = run('22.23.1');
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.deepEqual(pinned.stdout.trim().split(/\r?\n/), [
    'https://npmmirror.com/mirrors/node/v22.23.1/node-v22.23.1-win-x64.zip',
    '7df0bc9375723f4a86b3aa1b7cc73342423d9677a8df4538aca31a049e309c29',
  ]);
  const overridden = run('22.23.1', {
    WORKDADDY_NODE_URL: 'https://invalid.example/wrong.zip',
    WORKDADDY_NODE_SHA256: '0'.repeat(64),
  });
  assert.equal(overridden.stdout, pinned.stdout, 'independent URL/SHA overrides must be ignored');
  assert.notEqual(run('99.0.0').status, 0);
  assert.notEqual(run('22.23.1;echo bad').status, 0);
  assert.doesNotMatch(build, /NODE_URL="\$\{WORKDADDY_NODE_URL/);
  assert.doesNotMatch(build, /NODE_SHA256="\$\{WORKDADDY_NODE_SHA256/);
});

test('repository release versions and build IDs agree', () => {
  const result = checkReleaseConfig();
  assert.deepEqual(result.errors, []);
  // 不写死具体版本：版本号由 daemon.js 决定，写死会让每次发版都误报；
  // 一致性由上面的 errors 断言保证（README / build ID 漂移都会命中）。
  assert.match(result.version, /^\d+\.\d+\.\d+(?:\.\d+)?$/);
  assert.match(result.buildId, new RegExp('^release-' + result.version.replace(/\./g, '\\.') + '-'));
  assert.equal(checkReleaseConfig({ tag: `v${result.version}` }).ok, true);
  assert.equal(checkReleaseConfig({ tag: 'v0.0.0' }).ok, false);
  assert.equal(checkReleaseConfig({ version: '0.0.0' }).ok, false);
});

test('version checker rejects README, daemon and build ID drift in a temporary tree', t => {
  const root = temporaryRoot(t);
  fs.mkdirSync(path.join(root, 'scripts'));
  fs.copyFileSync(path.join(ROOT, 'scripts/daemon.js'), path.join(root, 'scripts/daemon.js'));
  const readme = source('README.md');
  fs.writeFileSync(path.join(root, 'README.md'), readme);
  assert.equal(checkReleaseConfig({ root }).ok, true);

  const mutate = (transform) => {
    fs.writeFileSync(path.join(root, 'README.md'), transform(readme));
    const result = checkReleaseConfig({ root });
    assert.equal(result.ok, false);
    assert.ok(result.errors.length > 0);
  };
  mutate(text => text.replace(/- 当前版本：`[^`]+`/, '- 当前版本：`0.0.0`'));
  mutate(text => text.replace(/DAEMON_BUILD_ID = release-[^\s`）]+/, 'DAEMON_BUILD_ID = release-0.0.0-stale'));
  mutate(text => text.replace(/-Version\s+\d+\.\d+\.\d+(?:\.\d+)?/, '-Version 0.0.0'));
  fs.writeFileSync(path.join(root, 'README.md'), readme);
  fs.writeFileSync(path.join(root, 'scripts/daemon.js'), fs.readFileSync(path.join(root, 'scripts/daemon.js'), 'utf8').replace(/const DAEMON_VERSION = '[^']+';/, "const DAEMON_VERSION = '0.0.0';"));
  assert.equal(checkReleaseConfig({ root }).ok, false);
});

test('workflow and ignore rules enforce non-empty tests and tracked JS syntax checks', () => {
  const workflow = source('.github/workflows/release-windows.yml');
  assert.match(workflow, /git ls-files -- '\*\.js'/);
  assert.match(workflow, /node --check \$file/);
  assert.match(workflow, /\$files\.Count -eq 0\) \{ throw '未找到 scripts\/test\/\*\.test\.js，拒绝零测试发布'/);
  assert.match(workflow, /node --test --test-timeout=\d+ @files/);
  assert.match(workflow, /check-release-config\.js/);
  assert.match(workflow, /--tag/);
  assert.match(workflow, /Get-FileHash[\s\S]*?Algorithm SHA256/);
  const ignore = source('.gitignore');
  assert.doesNotMatch(ignore, /^scripts\/test\/$/m);
  assert.match(ignore, /^!\.github\/$/m);
  assert.match(ignore, /^!\.github\/\*\*$/m);
});

test('release plan builds on a version bump and skips an already published version', () => {
  assert.equal(EXPECTED_ASSETS, 13);
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: false, assetCount: -1 }), {
    release: true,
    reason: 'version-changed',
  });
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: true, assetCount: 12 }), {
    release: true,
    reason: 'incomplete-assets',
  });
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: true, assetCount: 13 }), {
    release: false,
    reason: 'already-released',
  });
  assert.deepEqual(planRelease({ version: '5.2.0.5', tagExists: true, assetCount: 13, force: true }), {
    release: true,
    reason: 'forced',
  });
  assert.throws(() => planRelease({ version: '', tagExists: true, assetCount: 13 }), /版本号无效/);
});

test('release plan CLI emits a machine-readable decision', () => {
  const result = spawnSync(process.execPath, [
    'scripts/release-plan.js',
    '--version', '5.2.0.5',
    '--tag-exists', 'false',
    '--asset-count', '-1',
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^release=true$/m);
  assert.match(result.stdout, /^reason=version-changed$/m);
});

test('workflow verifies every push and publishes only version changes', () => {
  const workflow = source('.github/workflows/release-windows.yml');
  assert.match(workflow, /^  push:\r?\n    branches:\r?\n      - '\*\*'/m);
  assert.match(workflow, /^  pull_request:/m);
  assert.match(workflow, /^  verify:/m);
  assert.match(workflow, /needs: verify/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/master'/);
  assert.match(workflow, /node scripts\/release-plan\.js/);
  assert.match(workflow, /gh release view \$tag --json assets/);
  assert.match(workflow, /tag_name: \$\{\{ steps\.plan\.outputs\.tag \}\}/);
  assert.match(workflow, /if: steps\.plan\.outputs\.release == 'true'/);
});

test('pre-push hook blocks pushes when version or tests fail', () => {
  const hook = source('.githooks/pre-push');
  assert.match(hook, /node scripts\/check-release-config\.js/);
  assert.match(hook, /--test-reporter=dot/);
  assert.match(hook, /node --test --test-timeout=\d+ \$reporter/);
  assert.match(hook, /exit 1/);
  const ignore = source('.gitignore');
  assert.match(ignore, /^!\.githooks\/$/m);
  assert.match(ignore, /^!\.githooks\/\*\*$/m);
});

test('build entry points run the release version checker', () => {
  for (const name of ['build-win-release.ps1', 'build-win-installer.ps1', 'build-win-zip.sh']) {
    assert.match(source(`scripts/${name}`), /check-release-config\.js/, name);
  }
});

test('gitattributes pins JavaScript to LF so Windows checkouts match source assertions', () => {
  const rules = source('.gitattributes').replace(/\r\n/g, '\n').split('\n').map(line => line.trim());
  assert.ok(rules.includes('*.js text eol=lf'), '.gitattributes 必须把 *.js 固定为 LF');
  assert.ok(rules.includes('*.sh text eol=lf'), '.gitattributes 必须把 *.sh 固定为 LF');
});
