'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  INCOMPLETE_PROCESS_ENUMERATION_MESSAGE,
  assertProcessEnumerationComplete,
  createProcessEnumeration,
  describeProcessEnumerationState,
  enumerationProcessList,
  filterProcessEnumeration,
  filterProcessList,
  parseCimProcessResult,
  parseCimProcessResultDetailed,
  processEnumerationFromList,
} = require('../windows-process-boundary.js');

function validRow(overrides = {}) {
  return {
    ProcessId: 1234,
    ParentProcessId: 1,
    Name: 'WorkBuddy.exe',
    ExecutablePath: 'C:\\Apps\\WorkBuddy\\WorkBuddy.exe',
    CommandLine: '"C:\\Apps\\WorkBuddy\\WorkBuddy.exe" --remote-debugging-port=9222',
    ArgumentsSource: 'CommandLineToArgvW',
    Arguments: ['C:\\Apps\\WorkBuddy\\WorkBuddy.exe', '--remote-debugging-port=9222'],
    Owner: 'DOMAIN\\user',
    OwnerIsCurrent: true,
    ...overrides,
  };
}

const STRICT_OPTIONS = {
  requireCommandLine: true,
  requireCurrentOwner: true,
  requireNativeArguments: true,
};

test('CIM 记录缺少命令行时标记枚举不完整，且不会被当成无进程', () => {
  const result = {
    status: 0,
    stdout: JSON.stringify([
      validRow({ ProcessId: 4321, CommandLine: '' }),
      validRow(),
    ]),
  };
  const enumeration = parseCimProcessResultDetailed(result, STRICT_OPTIONS);
  assert.equal(enumeration.complete, false);
  assert.equal(enumeration.skipped, 1);
  assert.equal(enumeration.processes.length, 1);
  assert.equal(enumeration.errors.length, 1);
  assert.equal(enumeration.errors[0].code, 'unreadable-process');
  assert.equal(enumeration.errors[0].pid, 4321);

  // 旧数组接口必须失败关闭，不能把“有一个进程读不出来”当成“没有进程”。
  assert.throws(() => parseCimProcessResult(result, STRICT_OPTIONS), (error) => {
    assert.equal(error.code, 'INCOMPLETE_PROCESS_ENUMERATION');
    assert.match(error.message, /无法确认客户端进程状态/);
    return true;
  });

  const onlyMalformed = parseCimProcessResultDetailed({
    status: 0,
    stdout: JSON.stringify([validRow({ ProcessId: 4321, CommandLine: '' })]),
  }, STRICT_OPTIONS);
  assert.equal(onlyMalformed.complete, false);
  assert.equal(onlyMalformed.processes.length, 0);
  assert.equal(onlyMalformed.skipped, 1);
  assert.throws(() => parseCimProcessResult({
    status: 0,
    stdout: JSON.stringify([validRow({ ProcessId: 4321, CommandLine: '' })]),
  }, STRICT_OPTIONS));
});

test('PowerShell 查询整体失败时返回 complete=false 而不是空列表', () => {
  const spawnError = parseCimProcessResultDetailed({ error: new Error('spawn ENOENT') }, STRICT_OPTIONS);
  assert.equal(spawnError.complete, false);
  assert.equal(spawnError.processes.length, 0);
  assert.equal(spawnError.errors[0].code, 'query-failed');

  const exitError = parseCimProcessResultDetailed({ status: 1, stderr: 'Access denied' }, STRICT_OPTIONS);
  assert.equal(exitError.complete, false);
  assert.equal(exitError.errors[0].code, 'query-failed');

  const invalidJson = parseCimProcessResultDetailed({ status: 0, stdout: '{not json' }, STRICT_OPTIONS);
  assert.equal(invalidJson.complete, false);
  assert.equal(invalidJson.errors[0].code, 'invalid-json');
});

test('PowerShell 错误标记行计入 skipped 并保持不完整', () => {
  const enumeration = parseCimProcessResultDetailed({
    status: 0,
    stdout: JSON.stringify([{
      WorkDaddyProcessError: {
        Code: 'unreadable-process',
        Message: '无法读取进程所有者',
        ProcessId: 88,
        Name: 'WorkBuddy.exe',
      },
    }]),
  }, STRICT_OPTIONS);
  assert.equal(enumeration.complete, false);
  assert.equal(enumeration.skipped, 1);
  assert.equal(enumeration.processes.length, 0);
  assert.equal(enumeration.errors[0].pid, 88);
  assert.equal(enumeration.errors[0].name, 'WorkBuddy.exe');
});

test('只有明确确认进程不存在时才返回完整空结果', () => {
  const empty = parseCimProcessResultDetailed({ status: 0, stdout: '' }, STRICT_OPTIONS);
  assert.deepEqual(empty.processes, []);
  assert.equal(empty.complete, true);

  const transient = parseCimProcessResultDetailed({
    status: 1,
    stderr: 'Get-CimInstance : ObjectNotFound (0x80041002)',
  }, { ...STRICT_OPTIONS, allowTransientNotFound: true });
  assert.deepEqual(transient.processes, []);
  assert.equal(transient.complete, true);
  assert.deepEqual(transient.errors, []);

  const complete = parseCimProcessResultDetailed({
    status: 0,
    stdout: JSON.stringify([validRow()]),
  }, STRICT_OPTIONS);
  assert.equal(complete.complete, true);
  assert.equal(complete.processes.length, 1);
  const legacyList = parseCimProcessResult({
    status: 0,
    stdout: JSON.stringify([validRow()]),
  }, STRICT_OPTIONS);
  assert.equal(processEnumerationFromList(legacyList).complete, true);
});

test('过滤 prewarm/CodeBuddy 时保留 complete/skipped/errors', () => {
  const prewarm = validRow({ ProcessId: 100, CommandLine: '"C:\\Apps\\WorkBuddy\\WorkBuddy.exe" --prewarm' });
  const main = validRow({ ProcessId: 200 });
  const enumeration = createProcessEnumeration({
    processes: [prewarm, main],
    skipped: 1,
    errors: [{ code: 'unreadable-process', message: '无法读取命令行', pid: 300 }],
    complete: false,
  });

  const filtered = filterProcessEnumeration(enumeration, (process) => !/--prewarm/.test(process.CommandLine));
  assert.equal(filtered.complete, false);
  assert.equal(filtered.skipped, 1);
  assert.equal(filtered.errors.length, 1);
  assert.equal(filtered.processes.length, 1);
  assert.equal(filtered.processes[0].ProcessId, 200);

  // 二次 filter() 会丢元信息；列表辅助函数必须保留它。
  const legacyList = enumerationProcessList(enumeration);
  const filteredList = filterProcessList(legacyList, (process) => !/--prewarm/.test(process.CommandLine));
  const filteredMetadata = processEnumerationFromList(filteredList);
  assert.equal(filteredMetadata.complete, false);
  assert.equal(filteredMetadata.skipped, 1);
  assert.equal(filteredMetadata.errors.length, 1);
  assert.equal(filteredList.length, 1);
});

test('破坏性辅助函数拒绝不完整枚举', () => {
  const incomplete = createProcessEnumeration({
    processes: [validRow()],
    skipped: 1,
    errors: [{ code: 'unreadable-process', message: '无法读取进程所有者' }],
    complete: false,
  });
  assert.throws(() => assertProcessEnumerationComplete(incomplete), (error) => {
    assert.equal(error.code, 'INCOMPLETE_PROCESS_ENUMERATION');
    assert.match(error.message, new RegExp(INCOMPLETE_PROCESS_ENUMERATION_MESSAGE));
    assert.equal(error.enumeration.complete, false);
    return true;
  });

  const complete = createProcessEnumeration({ processes: [validRow()], skipped: 0, errors: [], complete: true });
  assert.doesNotThrow(() => assertProcessEnumerationComplete(complete));
});

test('只读诊断把不完整枚举报告为 unknown 而不是未运行', () => {
  const unknown = createProcessEnumeration({
    processes: [],
    skipped: 1,
    errors: [{ code: 'unreadable-process', message: '无法读取进程路径' }],
    complete: false,
  });
  assert.equal(describeProcessEnumerationState(unknown), 'unknown');

  const notRunning = createProcessEnumeration({ processes: [], skipped: 0, errors: [], complete: true });
  assert.equal(describeProcessEnumerationState(notRunning), 'not-running');

  const running = createProcessEnumeration({ processes: [validRow()], skipped: 0, errors: [], complete: true });
  assert.equal(describeProcessEnumerationState(running), 'running');
});
