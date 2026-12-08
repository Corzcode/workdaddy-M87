'use strict';

// 去重副本的「隔离区」。
//
// 开启共享池时会删除同源副本的消息文件；备份只覆盖 workbuddy.db 与 meta.json，
// 不含 .jsonl 正文。一旦用户随后点「恢复备份」，数据库行回来了但正文已经没了，
// 会话打开是空的。因此去重不再直接删除，而是把文件搬进备份目录内的隔离区：
//   <备份目录>/quarantine/<operationId>/<sessionId>/<相对数据根的路径>
// 隔离区随备份目录一起被下一次备份的原子替换淘汰，不额外增长磁盘占用。
//
// 本模块只做文件搬运，不接触数据库，方便单元测试。

const fs = require('node:fs');
const path = require('node:path');

const QUARANTINE_DIR_NAME = 'quarantine';

function text(value) {
  return value == null ? '' : String(value).trim();
}

// 必须与 daemon.js 的 isValidSessionId 完全一致。这里如果比 daemon 更严，含
// @、+、非 ASCII 等字符的合法会话 id 会在「数据库行已删、文件该搬走」的
// 阶段抛错，把整个开启流程拖进 RECOVERY_REQUIRED。
const MAX_SESSION_ID_LENGTH = 200;

function isValidSessionId(id) {
  if (typeof id !== 'string' || !id || id.length > MAX_SESSION_ID_LENGTH) return false;
  if (id === '.' || id === '..' || /[\\/\x00-\x1f\x7f]/.test(id)) return false;
  if (/^[ .]|[ .]$/.test(id) || /[<>:"|?*]/.test(id)) return false;
  if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)) return false;
  if (/^[A-Za-z]:/.test(id) || path.posix.isAbsolute(id) || path.win32.isAbsolute(id)) return false;
  return true;
}

function quarantineRoot(backupDir, operationId) {
  const base = text(backupDir);
  const op = text(operationId);
  if (!base || !op) throw new Error('缺少隔离区路径参数');
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(op)) throw new Error('无效的去重操作标识');
  return path.join(base, QUARANTINE_DIR_NAME, op);
}

function quarantineSessionDir(backupDir, operationId, sessionId) {
  if (!isValidSessionId(sessionId)) throw new Error('无效的会话 ID');
  return path.join(quarantineRoot(backupDir, operationId), sessionId);
}

function assertInside(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target));
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw new Error('会话文件目标不在数据根内');
  }
  return relative;
}

// 与 daemon 的 managed directory 校验一致：父级逐层拒绝符号链接，避免把数据根
// 外的内容搬进隔离区（或搬回时写到根外）。
function assertNoSymlinkParents(root, target) {
  const relative = assertInside(root, target);
  const parts = relative.split(path.sep);
  let current = path.resolve(root);
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (error && error.code === 'ENOENT') return false; throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error('会话目录包含符号链接或非目录: ' + current);
    }
  }
  return true;
}

// 同一分区内 rename 是原子的；备份目录与数据根跨分区时退化为复制后删除。
// 复制先写到同目录的临时名再 rename：GB 级文件复制到一半失败时，直接在目标
// 位置留半截文件会被恢复流程当成完整正文搬回数据根。
function movePath(source, target, stat) {
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    fs.renameSync(source, target);
    return;
  } catch (error) {
    if (!error || error.code !== 'EXDEV') throw error;
  }
  const staging = path.join(
    path.dirname(target),
    '.' + path.basename(target) + '.wbpart-' + process.pid + '-' + Date.now()
  );
  try {
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      fs.cpSync(source, staging, { recursive: true, dereference: false, errorOnExist: true, force: false });
    } else if (stat.isSymbolicLink()) {
      fs.symlinkSync(fs.readlinkSync(source), staging);
    } else {
      fs.copyFileSync(source, staging, fs.constants.COPYFILE_EXCL);
    }
    fs.renameSync(staging, target);
  } catch (error) {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
    throw error;
  }
  fs.rmSync(source, { recursive: true, force: true });
}

// 搬回时目标父级可能已被换成链接（搬过去之后用户改过数据根结构），逐级检查
// 已存在的父目录，避免把正文写到数据根之外。与搬出时的检查不同，这里允许
// 父目录尚不存在（tasks/、file-history/ 等目录经常是空的或缺失）。
function assertNoSymlinkAncestors(root, target) {
  const relative = assertInside(root, target);
  let current = path.resolve(root);
  for (const part of relative.split(path.sep).slice(0, -1)) {
    current = path.join(current, part);
    let stat;
    try { stat = fs.lstatSync(current); }
    catch (error) { if (error && error.code === 'ENOENT') return; throw error; }
    if (stat.isSymbolicLink()) throw new Error('会话目录包含符号链接: ' + current);
    if (!stat.isDirectory()) throw new Error('会话目录包含非目录: ' + current);
  }
}

// 隔离区里保存的是「相对数据根的路径」。搬回前必须确认首层落在这些已知目录
// 下，否则一旦调用方传错层级（例如传了单会话目录而不是操作目录），相对路径就
// 会少一级，文件会被静默写到数据根的错误位置。
const DATA_ROOT_PREFIXES = new Set(['projects', 'workspace', 'tasks', 'file-history', 'artifact-index']);

function sessionRelatives(id) {
  return [
    path.join('workspace', 'sessions', id),
    path.join('tasks', id),
    path.join('file-history', id),
    path.join('artifact-index', id + '.json'),
  ];
}

/**
 * 把某个会话的消息文件搬进隔离区。
 *
 * dataRoot: WorkBuddy 数据根（PROFILE.dataRoot）
 * id: 会话 id
 * targetDir: quarantineSessionDir(...)
 *
 * 返回搬走的相对路径列表。任何一步失败都抛错，调用方必须按「未完成」处理。
 */
function quarantineSessionFiles(dataRoot, id, targetDir) {
  if (!isValidSessionId(id)) throw new Error('无效的会话 ID');
  let root;
  try {
    root = fs.realpathSync(dataRoot);
  } catch (error) {
    // 数据根不存在说明这个会话本来就没有消息文件，无需隔离。
    if (error && error.code === 'ENOENT') return [];
    throw error;
  }
  const destination = path.resolve(text(targetDir));
  if (!destination) throw new Error('缺少隔离区目录');
  fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
  const moved = [];
  const move = (target) => {
    let stat;
    try { stat = fs.lstatSync(target); }
    catch (error) { if (error && error.code === 'ENOENT') return false; throw error; }
    if (!assertNoSymlinkParents(root, target)) return false;
    const relative = assertInside(root, target);
    const dest = path.join(destination, relative);
    if (fs.existsSync(dest)) throw new Error('隔离区已存在同名条目: ' + relative);
    movePath(target, dest, stat);
    moved.push(relative);
    return true;
  };
  // projects/<项目>/<id>.jsonl 与 <id>/ 是消息正文核心。
  const projectsDir = path.join(root, 'projects');
  let entries = [];
  try { entries = fs.readdirSync(projectsDir, { withFileTypes: true }); }
  catch (error) { if (!error || error.code !== 'ENOENT') throw error; }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const projectDir = path.join(projectsDir, entry.name);
    move(path.join(projectDir, id + '.jsonl'));
    move(path.join(projectDir, id));
  }
  for (const relative of sessionRelatives(id)) move(path.join(root, relative));
  return moved;
}

function walkFiles(dir, onFile) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (error) { if (error && error.code === 'ENOENT') return; throw error; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, onFile);
    else onFile(full, entry);
  }
}

/**
 * 把隔离区里的文件搬回数据根。
 *
 * 标准布局是 `<operationDir>/<sessionId>/<相对数据根的路径>`，所以正常用法是传
 * 「操作目录」，函数逐会话搬回。为了不让调用方传错层级时静默写错位置，这里额外
 * 识别「单会话目录」形态（首层就是 projects/、tasks/ 等已知数据根目录），并拒绝
 * 任何首层不在已知目录下的条目。
 *
 * 目标已存在时跳过、不覆盖（数据库里保留的副本通常还在原位，覆盖会毁掉用户
 * 后来写的内容）。
 *
 * 返回 { restored, skipped, failed, errors }：
 *   restored — 成功搬回的文件数
 *   skipped  — 目标已存在而跳过的文件数
 *   failed   — 搬回出错的文件数
 */
function restoreQuarantinedFiles(operationDir, dataRoot) {
  const source = text(operationDir);
  const root = text(dataRoot);
  if (!source || !root) throw new Error('缺少隔离区恢复参数');
  const result = { restored: 0, skipped: 0, failed: 0, errors: [] };
  if (!fs.existsSync(source)) return result;
  fs.mkdirSync(root, { recursive: true });
  // 搬出时用的是 realpathSync(dataRoot)，搬回也要用真实路径，否则数据根是
  // junction 时拼出来的路径与搬走时的相对路径不是同一个根。
  let realRoot;
  try { realRoot = fs.realpathSync(root); } catch (_) { realRoot = path.resolve(root); }
  let entries = [];
  try { entries = fs.readdirSync(source, { withFileTypes: true }); } catch (_) { return result; }
  // 首层出现数据根已知目录 -> 传进来的是单个会话目录，直接按它算相对路径。
  const isSessionDir = entries.some((entry) => entry.isDirectory() && DATA_ROOT_PREFIXES.has(entry.name));
  const sessionDirs = isSessionDir
    ? [source]
    : entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(source, entry.name));
  for (const sessionDir of sessionDirs) {
    walkFiles(sessionDir, (file) => {
      const relative = path.relative(sessionDir, file);
      if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
        result.failed++;
        result.errors.push({ relative: String(relative), message: '隔离区条目越出会话目录' });
        return;
      }
      if (!DATA_ROOT_PREFIXES.has(relative.split(path.sep)[0])) {
        result.failed++;
        result.errors.push({
          relative: relative.split(path.sep).join('/'),
          message: '隔离区条目的首层不是已知数据根目录，已拒绝搬回',
        });
        return;
      }
      const target = path.join(realRoot, relative);
      try {
        assertNoSymlinkAncestors(realRoot, target);
        if (fs.existsSync(target)) { result.skipped++; return; }
        const stat = fs.lstatSync(file);
        movePath(file, target, stat);
        result.restored++;
      } catch (error) {
        result.failed++;
        result.errors.push({
          relative: relative.split(path.sep).join('/'),
          message: error && error.message ? error.message : String(error),
        });
      }
    });
  }
  return result;
}

module.exports = {
  QUARANTINE_DIR_NAME,
  quarantineRoot,
  quarantineSessionDir,
  quarantineSessionFiles,
  restoreQuarantinedFiles,
};
