'use strict';

// 「进行中」双位置同源开关、消息卡默认只显示本轮、悬浮层不顶布局、滚动不插节点的回归测试。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..', '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8')
  .replace(/^\uFEFF/, '')
  .replace(/\r\n/g, '\n');

const injectSource = read('scripts/inject.js');
const daddyUiCss = read('scripts/daddy-ui.css');

test('消息完成后立即刷新当前账号积分与限流徽标', () => {
  assert.match(injectSource, /if \(controllerCompleted\) \{\n          \/\/ 本轮消耗已结算[\s\S]{0,220}dispatchEvent\(new Event\('workdaddy:accounts-updated'\)\)/,
    '消息完成必须唤醒账号面板，不能等重新打开');
  assert.match(injectSource, /function refreshCurrentAccountCredits\(\)[\s\S]{0,1200}api\('\/api\/credits',/,
    '账号面板必须补一次官方积分查询，不能只读旧缓存');
  assert.match(injectSource, /function refreshCurrentAccountCredits\(\)[\s\S]{0,2200}updateCreditSummaryFromAccounts\(\)[\s\S]{0,120}syncSmartRotationSuppression\(\)/,
    '刷新单账号积分后必须同步顶部汇总与轮换判断');
  assert.match(injectSource, /updateCheckinCells\(data\.accounts \|\| \[\]\);\n          return refreshCurrentAccountCredits\(\);/,
    '账号更新事件先刷新限流徽标，再刷新当前账号积分');
});

test('进行中只落在机器人那一整块上，小窗里不再重复一条提示', () => {
  assert.doesNotMatch(injectSource, /wbs-session-usage-live-line/,
    '小窗里那条「进行中 12s」已去掉：图标 + 呼吸环 + 计时已经把状态说清楚了');
  assert.doesNotMatch(injectSource, /USAGE_LIVE_ENABLED_KEY|setUsageLiveEnabled/,
    '提示条去了，它自己的开关也一并去掉，不留一个没有载体的开关');
  assert.match(injectSource, /function usageLiveHidden\(live\) \{\n      return !live;/,
    '显隐只看有没有进行中的回合');
  // 图标右侧的秒表已去掉：本轮耗时在小窗里本来就有一份读数，工具条上再挂一遍
  // 既重复，又让这块每秒变宽、工具条跟着抖。
  assert.doesNotMatch(injectSource, /conversationUsage\.liveTimer/,
    '计时节点的引用一并删除，不再在重绘时找它');
  assert.doesNotMatch(daddyUiCss, /wbs-usage-launcher-timer/,
    '计时块的两条样式也删掉，不留一段没有载体的 CSS');
  // 唯一还提到计时块的地方是这条清理语句：新脚本不再创建它，
  // 但旧版本注入过的节点会一直挂在图标右侧，必须顺手摘掉。
  assert.match(injectSource, /document\.querySelectorAll\('\.wbs-usage-launcher-timer'\)/,
    '旧脚本注入过的计时节点仍要清掉');
  assert.doesNotMatch(injectSource, /unit\.appendChild\(timer\)/,
    '不再把计时块挂回容器');
  assert.match(injectSource, /ensureUsageLauncherLiveState\(\);/,
    '工具条重建后呼吸环会被重新挂回机器人图标');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.wbs-usage-unit \{[\s\S]{0,200}display: inline-flex/,
    '图标外面是一层 inline-flex 容器，呼吸环绕的就是这一整块');
  assert.match(injectSource, /launcher\.innerHTML = USAGE_ROBOT_SVG;/, '图标本体不再挂环，环属于整体容器');
  assert.match(injectSource, /var ring = el\('i', 'wbs-usage-unit-ring'\)/, '呼吸环挂在容器上，环绕的是图标+计时这一整块');
  assert.match(daddyUiCss, /\.wbs-usage-unit\.is-live \.wbs-usage-unit-ring\s*\{[\s\S]{0,140}wbs-usage-launcher-orbit/,
    '进行中时整个容器外圈起呼吸环');
  assert.match(daddyUiCss, /@keyframes wbs-usage-launcher-orbit\s*\{\s*from\s*\{\s*--wbs-usage-ring-angle:\s*0deg/,
    '环绕环只插值渐变角度：旋转圆角矩形元素会让四个角扫到矩形外面，环看起来歪着');
  assert.match(daddyUiCss, /@property --wbs-usage-ring-angle\s*\{[\s\S]{0,120}syntax:\s*'<angle>'/,
    '渐变角度用 @property 注册成可插值的 <angle>');
  assert.doesNotMatch(daddyUiCss, /@keyframes wbs-usage-launcher-orbit\s*\{\s*to\s*\{\s*transform:\s*rotate/,
    '不再整体 rotate 元素，避免环与容器对不齐');
  assert.doesNotMatch(daddyUiCss, /html \.wbs-usage-unit\.is-live \.wbs-usage-launcher \{[\s\S]{0,120}width: 22px;/,
    '进行中不再把图标收窄到 22px：那是给计时块腾位置的旧几何');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.is-live \{[\s\S]{0,200}padding: 0;[\s\S]{0,200}border-radius: 9px;[\s\S]{0,260}var\(--wbs-usage-accent/,
    '进行中时整块是一枚主题色圆角矩形，且不带给文字留的内边距');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.is-live \.wbs-usage-launcher \{[\s\S]{0,120}margin: 0;/,
    '图标按钮仍维持 30px 见方，开关生成时工具条不抽动');
  assert.doesNotMatch(injectSource, /wbs-usage-launcher-dot/,
    '图标角落的小圆点已并入呼吸环，不再叠第三种活动指示');
  assert.doesNotMatch(injectSource, /data-usage-live-dismiss|wbs-session-usage-live-close|wbs-usage-live-badge-close/,
    '不再用 ✕ 关闭，也不再有单独的提示条可关');
  assert.match(injectSource, /unit\.classList\.toggle\('is-live', !hidden\)/,
    '进行中的状态由整块容器承接');
  assert.doesNotMatch(injectSource, /usageLiveCompactLabel/,
    '「2:05」这种角标格式化也一起删除，不留死代码');
});

test('消息卡默认只显示本轮，会话指标与模型表只在展开层里', () => {
  const card = injectSource.slice(
    injectSource.indexOf('function buildUsageMessageCard('),
    injectSource.indexOf('function usageMessageCardStructure('),
  );
  assert.match(card, /card\.appendChild\(usageMessageStatLine\(turn, metrics, last, 'turn'\)\);/,
    '默认布局只有本轮四项');
  assert.match(card, /var pop = el\('div', 'wbs-message-usage-pop'\);[\s\S]{0,1600}card\.appendChild\(pop\);/,
    '会话指标与模型表放展开层');
  assert.doesNotMatch(card, /card\.appendChild\(session\);/, '会话区不再直接进卡片流');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-pop\s*\{[\s\S]{0,200}position:\s*absolute;/,
    '展开层脱离文档流，出现/消失不改变卡片高度');
  assert.match(daddyUiCss, /\.wbs-message-usage:hover \.wbs-message-usage-pop,[\s\S]{0,160}opacity:\s*1;/,
    '悬浮（含键盘 focus）才显形');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-pop\s*\{[\s\S]{0,900}pointer-events:\s*none;/,
    '只读浮层不吃鼠标，不会互相抢悬浮');
  assert.match(daddyUiCss, /\.wbs-message-usage\.wbs-message-usage\s*\{[\s\S]{0,120}position:\s*relative;/,
    '卡片本身提供定位上下文');
});

test('会话一开就出卡：流式轮次有指标、标题叫本轮指标、会话指标可展开', () => {
  // 流式中的这一轮不在 records 里（半截用量不能累计），要单列一份给卡片用。
  assert.match(injectSource, /var liveTurn = null;[\s\S]{0,900}liveTurn = \{[\s\S]{0,600}streaming: true/,
    '流式中单独造一份 liveTurn，不进 records');
  assert.match(injectSource, /liveTurn: liveTurn,/, 'liveTurn 随状态一起返回');
  assert.match(injectSource, /var liveTurn = state\.liveTurn \|\| null;/, '流式轮次直接进卡片同步');
  assert.match(injectSource, /liveTurn\.lastAssistantId \? byId\[liveTurn\.lastAssistantId\] : null/,
    '流式消息有 id 时按 id 对齐，没有 id 时按位置对齐，所以回答一开始就有卡片');
  // 进行中直接看消息本身：不必等上一拍先把 live 识别出来，流式刚开始的那一秒就进签名。
  assert.match(injectSource, /var liveActive = !!\(conversationUsage\.state && conversationUsage\.state\.live\) \|\|[\s\S]{0,160}lastRole === 'user'[\s\S]{0,160}lastRole === 'assistant' && last\.complete !== true/,
    '末条是用户消息或回答还没终态时都算进行中');
  assert.match(injectSource, /var liveTick = liveActive[\s\S]{0,120}Math\.floor\(Date\.now\(\) \/ 1000\)/,
    '流式期间把「第几秒」打进签名，耗时与速度每秒都真的在涨');
  // 小窗的「本轮」四块瓦片与消息卡同源：有进行中的轮次时就读它，不再停在上一条回答。
  assert.match(injectSource, /function latestUsageTurn\(state\) \{\s*if \(state && state\.liveTurn\) return state\.liveTurn;/,
    '小窗「本轮」瓦片读进行中的轮次');
  assert.match(injectSource, /if \(speed === null && last && metrics && !turn\.streaming\) speed = metrics\.lastTps;/,
    '流式开头还没算出速度时留空，不借上一条回答的读数');
  const speed = injectSource.slice(injectSource.indexOf('function usageTurnSpeedValue('),
    injectSource.indexOf('function latestUsageTurn('));
  assert.match(speed, /turn\.streaming \? Date\.now\(\) : 0/, '流式速度用「现在」当终点，不返回空');
  const duration = injectSource.slice(injectSource.indexOf('function usageMessageDuration('),
    injectSource.indexOf('function usageMessageStat('));
  assert.match(duration, /turn\.streaming \? Date\.now\(\) : 0/, '流式耗时是已经跑了多久');
  assert.match(injectSource, /'本轮指标'/, '标题是「本轮指标」');
  assert.match(injectSource, /'会话指标'/, '总计区标题是「会话指标」');
  // 会话指标不再只能靠悬浮：给一枚常驻展开键，点一下留在卡片上。
  assert.match(injectSource, /function buildUsageMessageMore\(\)[\s\S]{0,520}aria-expanded', 'false'\)/,
    '卡片右上角有会话指标展开键');
  assert.match(injectSource, /card\.classList\.toggle\('is-open', open\);/, '点一下在展开与收起之间切换');
  assert.match(daddyUiCss, /\.wbs-message-usage\.is-open \.wbs-message-usage-pop\s*\{[\s\S]{0,120}opacity:\s*1;/,
    '展开状态常显，不再依赖指针悬停');
  assert.match(daddyUiCss, /\.wbs-message-usage\.is-streaming \.wbs-message-usage-dot\s*\{[\s\S]{0,120}animation:/,
    '生成中小圆点呼吸，说明数字仍在变');
});

test('消息卡与「会话指标」的积分跟宿主实时值同步', () => {
  // 宿主在生成过程中就写 usage.credit（客户端自己也是这么实时走的），
  // 我们的累计口径不能等这一轮结束才动，否则「会话指标」永远落后客户端一截。
  const live = injectSource.slice(injectSource.indexOf("var liveRecorded = byRequest[keyFor(liveMessage, lastAssistantIndex)]"),
    injectSource.indexOf("if (live && !live.startedAt)"));
  assert.match(live, /finite\(liveUsage\.credit\)/, '实时积分直接读宿主的 usage.credit');
  assert.match(live, /addToTotal: !liveRecorded/,
    '这一轮还没进 records 才加到会话累计上');
  assert.match(injectSource, /credit: live\.credit,\s*\n\s*creditKnown: live\.creditKnown === true,/,
    '本轮积分也走实时值，不再固定显示「—」');
  assert.match(injectSource, /function usageLiveCredit\(state\) \{[\s\S]{0,320}live\.addToTotal === false[\s\S]{0,120}return 0;/,
    '已经记过终态的请求不能再加一次实时值');
  assert.match(injectSource, /cumulativeCredit: state \? usageNumber\(state\.credit\) \+ usageLiveCredit\(state\) : 0/,
    '会话累计积分要含进行中那一轮');
  assert.match(injectSource, /cumulativeTokens: state \? usageNumber\(state\.tokens\) \+ usageLiveTokens\(state\) : 0/,
    '会话总 Token 也要含进行中那一轮，不能等这一轮结束才更新');
  assert.match(injectSource, /cumulativeDurationMs: state \? usageNumber\(state\.durationMs\) \+ usageLiveDurationMs\(state\) : 0/,
    '会话总耗时要含进行中那一轮已跑的时间');
  assert.match(injectSource, /if \(live && live\.addToTotal && live\.modelId\) \{[\s\S]{0,900}liveModel\.credit \+= live\.credit;/,
    '模型明细也要带上实时值，展开后各行加起来才对得上会话那一行');
  assert.match(injectSource, /if \(liveSession\) \{[\s\S]{0,240}liveModel\.tokens \+= liveSession\.tokens;/,
    '模型行的 Token 与缓存同样跟着实时值走');
});

test('小窗标题栏只留标题与操作，不再摆装饰', () => {
  const head = injectSource.slice(injectSource.indexOf("var detailTitleRow = el('div', 'wbs-session-usage-detail-title-row');"),
    injectSource.indexOf('popover.appendChild(detailTitleRow);'));
  assert.doesNotMatch(head, /wbs-session-usage-grip/, '左边的圆点矩阵已去掉');
  assert.doesNotMatch(head, /wbs-session-usage-theme-name/, '标题后面那枚空主题名胶囊已去掉');
  assert.match(head, /var detailTitle = el\('div', 'wbs-session-usage-detail-title', 'daddy小窗'\);/, '标题只留文字');
  assert.doesNotMatch(injectSource, /'\.wbs-session-usage-grip\{/, '圆点矩阵的样式一起删掉');
  assert.doesNotMatch(injectSource, /'\.wbs-session-usage-theme-name\{/, '空胶囊的样式一起删掉');
  assert.match(injectSource, /var dock = usageDockRect\(width\) \|\| usageCornerRect\(width\);/, '默认先停靠会话列右侧，避开正文');
  assert.match(injectSource, /box\.left = 12;/, '两侧都没空间时才退回视口最左边');
  assert.ok(injectSource.indexOf("var USAGE_POP_POS_KEY = 'wbs-usage-pop-pos-v3'") > 0, '落点记忆升到 v3（像素 + 视口尺寸）');
  assert.match(injectSource, /localStorage\.getItem\(USAGE_POP_POS_LEGACY_KEY\)/, 'v2 只作兼容读取来源');
});

test('每秒刷新只改文本，不换节点，也不在滚动中插卡', () => {
  const sync = injectSource.slice(
    injectSource.indexOf('function syncMessageUsageCards('),
    injectSource.indexOf('// 单条滑条骨架'),
  );
  assert.match(sync, /if \(!card \|\| card\.getAttribute\('data-wbs-card-sig'\) !== structure\)[\s\S]{0,620}\} else \{[\s\S]{0,200}patchUsageMessageCard\(card, turn, state, metrics, last\);/,
    '结构不变时原地改文本');
  assert.match(sync, /if \(Date\.now\(\) < usageScrollBusyUntil\) \{[\s\S]{0,120}scheduleUsageCardSync\(\);/,
    '滚动期间不插入卡片，停稳后再补');
  assert.match(injectSource, /listen\(document, 'scroll', function \(event\) \{[\s\S]{0,420}usageScrollBusyUntil = Date\.now\(\) \+ 220;/,
    '滚动监听只做标记，不在滚动回调里跑渲染');
  assert.match(injectSource, /function patchUsageMessageCard\(card, turn, state, metrics, last\)/,
    '数值更新走补丁函数');
  assert.match(injectSource, /function usageMessageSetText\(node, value\)[\s\S]{0,180}if \(node\.textContent !== next\) node\.textContent = next;/,
    '文本没变就不写 DOM');
});

test('模型表列宽固定且数字右对齐，表头与数据行严格对齐', () => {
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-row\s*\{[\s\S]{0,400}grid-template-columns:\s*18px minmax\(0, 1fr\) 50px 64px 54px;/,
    '固定五列（图标 / 名称 / 倍率 / Token / 积分），避免每行各算各的');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-row\s*\{[\s\S]{0,400}padding:\s*5px 10px 6px;/,
    '行内上下留白，两行文字不再贴在分隔线上');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-meta\s*\{[\s\S]{0,120}grid-column:\s*2 \/ -1;/,
    '夜间折扣角标与倒计时单独一行，横跨名称到积分列');
  assert.match(injectSource, /var meta = el\('div', 'wbs-message-usage-model-meta'\);[\s\S]{0,400}row\.appendChild\(meta\);/,
    '角标与倒计时一起落在 model-meta 里，不再挤进名字格子');
  assert.doesNotMatch(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-row\s*\{[\s\S]{0,200}minmax\(48px, auto\)/,
    '旧的 auto 列会造成行间错位');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-num\s*\{[\s\S]{0,160}text-align:\s*right;[\s\S]{0,120}tabular-nums/,
    '数字列右对齐并使用等宽数字');
  // 名字必须完整显示：省略号会把 DeepSeek-V4.1-Flash-1017 截成「DeepSeek-…」。
  assert.doesNotMatch(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-name\s*\{[\s\S]{0,240}text-overflow:\s*ellipsis/,
    '模型名不再省略');
  assert.match(daddyUiCss, /\.wbs-message-usage \.wbs-message-usage-model-title\s*\{[\s\S]{0,200}overflow-wrap:\s*break-word/,
    '超长模型名只在词边界折行，认得出来是哪个模型，也不会被拆成几个字母段');
  assert.match(injectSource, /\['倍率', 'Token', '积分'\]\.forEach\(function \(label\) \{\n?\s*head\.appendChild\(el\('span', 'wbs-message-usage-model-cell wbs-message-usage-model-num', label\)\);/,
    '表头数字列与数据列共用同一套对齐类，且不再有「次数」列');
  assert.doesNotMatch(injectSource, /'次数'/, '次数只用于排序，不再进表');
});

test('小窗中间不再有黑色调宽块，设置抓手也不再压住内容', () => {
  assert.match(injectSource, /\.wbs-session-usage-resize::after\{[^']*opacity:0;transition:opacity \.15s ease\}/,
    '调宽手柄平时完全隐形');
  assert.match(injectSource, /\.wbs-session-usage-resize:hover::after\{opacity:\.8\}/,
    '只有指针贴到左边缘才亮起细线');
  assert.match(injectSource, /\.wbs-usage-module-grip\{display:none;position:absolute;left:0;top:50%;transform:translateY\(-50%\)/,
    '抓手落在左侧预留槽并纵向居中');
  assert.match(injectSource, /\.is-configuring \[data-usage-module\]\{position:relative;padding-left:18px;/,
    '模块统一让出 18px 抓手槽，标题不再被盖住');
  assert.doesNotMatch(injectSource, /\.is-configuring \.wbs-session-usage-hero,\.is-configuring \.wbs-session-usage-model/,
    '旧的 24px 内缩补丁已删除');
});

test('整块「图标 + 时间」都能点击，再点固定，固定后再点关闭', () => {
  // 交互从 22px 的小按钮移到整体容器：点时间等于点图标。
  assert.match(injectSource, /function bindUsageUnitInteractions\(unit\)/, '整体容器有自己的交互绑定');
  assert.match(injectSource, /listen\(unit, 'click', function \(event\) \{/, '点击落在整块上');
  assert.match(injectSource, /if \(!conversationUsage\.popover \|\| conversationUsage\.popover\.hidden\) \{\s*setUsageDetailOpen\(true\);/,
    '第一次点击展开');
  assert.match(injectSource, /if \(!conversationUsage\.pinned\) \{\s*pinUsageDetail\(\);/,
    '第二次点击固定');
  assert.match(injectSource, /bindUsageUnitInteractions\(unit\);\s*unit\.setAttribute\('aria-expanded'/,
    '每次重建容器都会补回交互与展开状态');
  assert.match(injectSource, /unit\.setAttribute\('role', 'button'\)/, '容器对读屏也是一个按钮');
  assert.doesNotMatch(injectSource, /listen\(launcher, 'click', function \(event\) \{/, '不再只给小按钮绑点击');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.wbs-usage-unit \{[\s\S]{0,400}cursor: pointer/,
    '容器显示可点光标，时间块不再像纯文字');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.wbs-usage-unit:focus-visible/, '键盘焦点环画在整块上');
});

test('消息卡整块只跟「会话指标」一个开关走，三块不再各自可关', () => {
  assert.doesNotMatch(injectSource, /CARD_MODULE_KEYS|cardModuleEnabled/,
    '本轮/会话/模型三块不再各有开关：拆开会出现「本轮关了、会话还能开」这种自相矛盾的组合');
  assert.match(injectSource, /if \(last\) head\.appendChild\(buildUsageMessageMore\(\)\);/,
    '最后一轮带展开键');
  assert.match(injectSource, /card\.appendChild\(usageMessageStatLine\(turn, metrics, last, 'turn'\)\);/,
    '本轮指标无条件渲染（整卡由会话指标开关控制）');
  assert.match(injectSource, /var models = usageMessageModels\(state\);\n        if \(models\.length\) session\.appendChild\(usageMessageModelTable\(models\)\);/,
    '模型列表随会话指标一起出现');
  assert.match(injectSource, /function setMessageUsageEnabled\(enabled\)[\s\S]{0,180}if \(!messageUsageEnabled\) removeUsageMessageCards\(\)/,
    '关掉会话指标时整张卡撤掉，不留只有标题的空壳');
});

test('本会话没有消息 id 时也能挂上指标卡', () => {
  const sync = injectSource.slice(
    injectSource.indexOf('function syncMessageUsageCards('),
    injectSource.indexOf('// 单条滑条骨架'),
  );
  assert.match(sync, /if \(!agents\.length\) \{\s*agents = Array\.prototype\.slice\.call\(document\.querySelectorAll\('\.cr-agent,\.cb-assistant-message'\)\);\s*\}/,
    '没有 data-message-id 时退回全部回答节点');
  assert.match(sync, /if \(!assignments\.length && turns\.length && agents\.length\) \{[\s\S]{0,320}agents\[agents\.length - 1 - pi\],\s*turn: turns\[turns\.length - 1 - pi\]/,
    '一条 id 都对不上时按「最新对最新」配对');
  assert.match(sync, /var freeAgents = agents\.filter\(function \(node\) \{ return assignedAgents\.indexOf\(node\) < 0; \}\);/,
    '流式轮次优先占用还没被占的回答节点');
  assert.match(sync, /liveAgent = freeAgents\.length \? freeAgents\[freeAgents\.length - 1\] : \(agents\.length \? agents\[agents\.length - 1\] : null\);/,
    '没有空闲节点时落到最后一条回答，本会话不会一张卡都没有');
  assert.match(sync, /assignments = assignments\.filter\(function \(entry\) \{ return entry\.agent !== liveAgent; \}\);/,
    '同一节点只留一张卡，不会出现两张都带会话指标');
  assert.match(injectSource, /card\.setAttribute\('data-wbs-message-usage', turn\.lastAssistantId \|\| '__live__'\);/,
    '没有 id 的流式卡用稳定标记');
  assert.match(injectSource, /var liveTurnIndex = live\.phase === 'streaming' && lastAssistantIndex >= 0/,
    '等待回答的间隙也出卡（数字从 0 开始走）');
});

test('固定的样式画在「图标 + 计时」整块上，不是只框住机器人', () => {
  // 钉住态以前挂在 22px 的图标按钮上：钉住 + 生成中时机器人被单独框住、
  // 时间留在框外，读起来像「图标被选中」而不是「这一整块已固定」。
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.is-pinned \{[\s\S]{0,200}border-radius: 9px;[\s\S]{0,240}var\(--wbs-usage-accent/,
    '钉住的底与描边画在整块容器上，和进行中同一套几何');
  assert.doesNotMatch(daddyUiCss, /html \.wbs-usage-launcher\.wbs-usage-launcher\.is-pinned \{[\s\S]{0,200}background: color-mix/,
    '图标按钮自己不再画一层底，否则整块里又套一个方块');
  assert.match(daddyUiCss, /html \.wbs-usage-unit\.is-pinned \.wbs-usage-launcher,[\s\S]{0,320}background: transparent/,
    '整块已有底色时，内部图标按钮透明');
  assert.doesNotMatch(daddyUiCss, /html \.wbs-usage-unit\.is-live \.wbs-usage-launcher:hover[\s\S]{0,120}background: color-mix/,
    '进行中悬浮只让整块变实，不在图标上多出一块');
  assert.doesNotMatch(injectSource, /\.wbs-usage-launcher\.is-pinned\{color:/,
    'inject.js 里那条写死颜色的图标级钉住规则已删除');
  assert.match(injectSource, /conversationUsage\.launcherUnit\.classList\.toggle\('is-pinned', !!conversationUsage\.pinned\);/,
    '重绘时整块容器也要跟着切钉住态');
});
