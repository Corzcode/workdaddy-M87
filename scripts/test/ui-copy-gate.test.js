'use strict';

// 界面文案门禁回归：ui-design-router 的文案规则落到注入层。
// 铁律：界面上只有「是什么 / 值多少 / 下一步做什么」，不出现方括号、
// 星号、中文引号、解释性冒号与括号补充说明。改文案时不得把这些符号带回来。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

function loadI18n() {
  const start = injectSource.indexOf('var WBS_I18N_EN = {');
  const end = injectSource.indexOf('function wbsIsBuiltinAutomation(');
  assert.ok(start > 0 && end > start, '词典与翻译函数必须在同一段');
  const sandbox = { navigator: { language: 'en' }, RegExp, Math, String, Object, Array, console };
  vm.createContext(sandbox);
  vm.runInContext(injectSource.slice(start, end), sandbox);
  return sandbox;
}

const sandbox = loadI18n();
const en = (value) => sandbox.wbsTranslateString(value, 'en');

// 抽取词典里所有中文 key，逐条检查符号。只匹配行首的完整 '中文': '英文' 条目。
function chineseKeys() {
  const out = [];
  const entry = /^\s*(['"])(.*?)\1\s*:\s*(['"])(.*?)\3\s*,?\s*$/;
  for (const line of injectSource.split('\n')) {
    const m = entry.exec(line);
    if (!m || !/[\u4e00-\u9fff]/.test(m[2])) continue;
    out.push(m[2]);
  }
  return out;
}

test('i18n 中文 key 不含方括号、星号、中文引号与解释性冒号', () => {
  const keys = chineseKeys();
  assert.ok(keys.length > 200, '词典规模不能被误判为空');
  for (const key of keys) {
    assert.doesNotMatch(key, /[\[【〔［][^\]】〕］\n]{1,30}[\]】〕］]/, `方括号分类名不该出现在文案：${key}`);
    assert.doesNotMatch(key, /\*/, `星号不该出现在文案：${key}`);
    assert.doesNotMatch(key, /[“”‘’「」『』]/, `中文引号不该出现在文案：${key}`);
    assert.doesNotMatch(key, /(?<=[\u4e00-\u9fff])[：:](?=[\u4e00-\u9fff])/, `解释性冒号不该出现在文案：${key}`);
  }
});

test('i18n 中文 key 不含括号补充说明', () => {
  for (const key of chineseKeys()) {
    assert.doesNotMatch(key, /（[^）]{1,40}）/, `括号补充说明不该出现在文案：${key}`);
  }
});

test('危险操作与空态文案保留信息但去掉了装饰符号', () => {
  const cases = [
    ['还没有分组，先起个名字，再把工作目录勾进来。', '空态去掉解释性冒号'],
    ['部分账号查询失败；— 表示查询失败，暂无数据。', '图例去掉星号'],
    ['风险：命令执行不再受沙箱保护。', '风险前缀不应重新出现'],
  ];
  assert.ok(injectSource.includes(cases[0][0]), cases[0][1]);
  assert.ok(injectSource.includes(cases[1][0]), cases[1][1]);
  assert.ok(!injectSource.includes(cases[2][0]), cases[2][1]);
  assert.ok(!injectSource.includes('官方客户端的“删除”'), '删除说明去掉中文引号');
});

test('关于页描述精简为中英对照，不再堆砌营销说明', () => {
  const zh = '{brand} 本机回环 CDP 注入。多账号备份、会话同步、免打扰模式、主题外观，账号与配置留在本机。';
  assert.ok(injectSource.includes(zh), '关于页中文描述已精简');
  assert.doesNotMatch(en(zh), /[\u4e00-\u9fff]/, '关于页英文描述已就位');
  assert.ok(!injectSource.includes('让 AI 无人值守跑长任务'), '营销说明不该回退');
});

test('主题与壁纸提示文案不带中文引号', () => {
  assert.ok(injectSource.includes("themeText('已应用主题 {name}',"), '主题提示改为空格分隔');
  assert.doesNotMatch(en('已应用主题 {name}'), /[\u4e00-\u9fff“”‘’「」]/, '主题提示有干净英文译文');
  assert.ok(!injectSource.includes('已应用主题「{name}」'), '带「」的旧模板不该回退');
});

test('清理后的文案在英文界面有对应译文', () => {
  const cases = [
    '还没有分组，先起个名字，再把工作目录勾进来。',
    '拾取模式，移动鼠标高亮元素，点击选中，Esc 退出',
    '积分 无限',
    '更新完成 成功',
  ];
  for (const value of cases) {
    assert.doesNotMatch(en(value), /[\u4e00-\u9fff]/, `${value} 必须有英文译文`);
  }
});
