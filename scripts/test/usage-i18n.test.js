'use strict';

// 英文界面覆盖：daddy 小窗、消息卡、模型下拉、主题样式面板都挂在侧边面板之外。
// 这里锁三件事：
//   1. 这些 UI 的文案在词典里有英文（含折扣这种「中文模板 + 变量」的整句）；
//   2. 占位内容里的时长片段（1 时 15 分 / 不到 1 分钟）也换成英文单位；
//   3. i18n 扫描范围与观察器覆盖这些节点，而不是只扫 .wbs-root。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const root = path.join(__dirname, '..', '..');
const injectSource = fs.readFileSync(path.join(root, 'scripts/inject.js'), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');
const daddyUiCss = fs.readFileSync(path.join(root, 'scripts/daddy-ui.css'), 'utf8')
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
const i18n = loadI18n();
const en = (value) => i18n.wbsTranslateString(value, 'en');

test('小窗 / 消息卡 / 下拉 / 主题面板的核心文案都有英文', () => {
  const cases = [
    ['daddy小窗', 'Daddy window'],
    ['钉住小窗', 'Pin window'],
    ['上下文窗口', 'Context window'],
    ['对话消息', 'Messages'],
    ['倍率', 'Rate'],
    ['夜间折扣', 'Off-peak'],
    ['免费', 'Free'],
    ['本轮指标', 'This turn'],
    ['会话指标', 'Session metrics'],
    ['模型选择', 'Model picker'],
    ['显示内容', 'Visible modules'],
    ['全部隐藏', 'All hidden'],
    ['翡翠绿', 'Emerald'],
    ['极致', 'Extreme'],
  ];
  for (const [zh, expected] of cases) {
    assert.equal(en(zh), expected, `${zh} 必须有英文文案`);
  }
  // 英文界面里不能残留「倍率」「夜间折扣」这类词。
  assert.doesNotMatch(en('夜间折扣'), /[\u4e00-\u9fff]/, '折扣角标不能留中文');
});

test('模板占位整句翻译：已用 / 折扣倒计时 / 隐藏提示', () => {
  assert.equal(en('已用 215.4K / 300.0K'), 'Used 215.4K / 300.0K', '分母跟着数字一起翻');
  assert.equal(en('已用 215.4K'), 'Used 215.4K');
  assert.equal(en('已按 50% 计价，还有 1 小时 51 分 结束'), 'Billed at 50% · ends in 1 hr 51 min');
  assert.equal(en('预计 2 小时 8 分后进入 50% 折扣'), '50% off in about 2 hr 8 min');
  assert.equal(en('预计 不到 1 分钟后进入折扣时段'), 'Off-peak starts in about under 1 min');
  assert.equal(en('原价 ×0.11，折扣期按 ×0.06 计价'), 'Base ×0.11; billed at ×0.06 now');
  assert.equal(en('点击隐藏：上下文占用'), 'Hide: Context usage');
});

test('占位里的时长片段换成英文单位，不出现「1 hour51 min」', () => {
  assert.equal(en('1 时 15 分'), '1 hr 15 min', '卡片耗时是「时/分」拼出来的');
  assert.equal(en('6 分 39 秒'), '6 min 39 s');
  assert.equal(en('1 小时 51 分'), '1 hr 51 min');
  const translated = en('还有 1 小时 51 分 结束');
  assert.doesNotMatch(translated, /[小时分]/, '时长不能留中文单位');
  assert.doesNotMatch(translated, /hour\d/, '数字与单位之间不能粘连');
});

test('i18n 扫描覆盖面板之外的注入层根节点，并观察整个 body', () => {
  const scope = injectSource.slice(
    injectSource.indexOf('var WBS_I18N_SCOPE = ['),
    injectSource.indexOf("].join(',');", injectSource.indexOf('var WBS_I18N_SCOPE = [')));
  for (const selector of ['.wbs-root', '#wbs-session-usage-popover', '.wbs-session-usage-popover',
    '.wbs-message-usage', '.wbs-usage-model-menu', '.wbs-usage-slider-config']) {
    assert.ok(scope.includes(selector), `扫描范围必须包含 ${selector}`);
  }
  assert.match(injectSource, /var nodes = document\.querySelectorAll\(WBS_I18N_SCOPE\);/,
    '切语言时对所有注入层根节点跑一遍翻译');
  assert.match(injectSource, /i18nObserver\.observe\(document\.body, \{ subtree: true, childList: true, characterData: true/,
    '小窗/卡片是后挂到 body 的，观察器必须看整个 body');
  assert.match(injectSource, /if \(!host\.closest\(WBS_I18N_SCOPE\)\) continue;/,
    '宿主自己的 DOM 不能进翻译范围');
  assert.match(injectSource, /node\.matches\(WBS_I18N_SCOPE\) \|\| node\.querySelector\(WBS_I18N_SCOPE\)/,
    '整块新挂上来的小窗/卡片要按 addedNodes 认领');
  assert.match(injectSource, /'aria-valuetext'/, '滑条的 aria-valuetext 也要翻译');
});

test('倒计时文案以字面量开头，翻译器才找得到 key', () => {
  assert.match(injectSource, /note = '预计 ' \+ usageCountdownText/,
    '以 {time} 开头的模板永远匹配不到，必须先写「预计」');
  assert.doesNotMatch(injectSource, /note = usageCountdownText\(discount\.until - Date\.now\(\)\) \+ '后进入'/,
    '旧的「时间开头」写法已移除');
});

test('英文图例允许折行，240px 小窗里不出现「Connectors an…」', () => {
  assert.match(daddyUiCss, /html\[data-wbs-language="en"\] \.wbs-session-usage-popover \.wbs-session-usage-legend-label\s*\{[\s\S]{0,120}white-space:\s*normal/,
    '英文分类名长，单行省略会截成半句');
});
