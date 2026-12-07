'use strict';

// 智能轮换候选计算：纯函数，不依赖浏览器或 daemon 内部状态，便于 node:test。
const DEFAULT_THRESHOLD = 100;

function finiteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

// 与 daemon 的时间戳归一化保持一致：秒/毫秒/可解析字符串 → 毫秒；无效返回 null。
function normalizeTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(number) && number > 0) {
    return Math.round(number < 1e10 ? number * 1000 : number);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function nearestCreditExpiry(segments) {
  let nearest = null;
  for (const segment of (Array.isArray(segments) ? segments : [])) {
    if (!segment || typeof segment !== 'object') continue;
    if (finiteNumber(segment.remaining) === null || finiteNumber(segment.remaining) <= 0) continue;
    const expiresAt = normalizeTimestamp(segment.expiresAt);
    if (expiresAt === null) continue;
    if (nearest === null || expiresAt < nearest) nearest = expiresAt;
  }
  return nearest;
}

function isIdentityExpired(account, now) {
  const tokenExpiresAt = normalizeTimestamp(account.tokenExpiresAt);
  if (tokenExpiresAt !== null && tokenExpiresAt <= now) return true;
  if (account.creditExpired === true || account.expired === true) return true;
  return false;
}

function isUnlimited(account) {
  return account.creditUnlimited === true;
}

function isEligible(account, currentUid, options) {
  if (!account || !String(account.uid || '')) return false;
  if (String(account.uid) === currentUid) return false;
  if (account.authValid === false) return false;
  if (isIdentityExpired(account, options.now)) return false;
  const unlimited = isUnlimited(account);
  const credits = finiteNumber(account.credits);
  if (!unlimited && credits === null) return false;
  return unlimited || credits > options.threshold;
}

function rankAccount(account, now) {
  const unlimited = isUnlimited(account);
  const credits = finiteNumber(account.credits);
  return {
    unlimited,
    // 无限额度账号优先于任何有限积分账号。
    creditRank: unlimited ? Number.POSITIVE_INFINITY : credits,
    expiresAt: nearestCreditExpiry(account.creditSegments || account.segments),
    uid: String(account.uid || ''),
    now,
  };
}

// 排序规则：无限额度优先 → 积分降序 → 最近积分到期时间升序（无到期时间排最后）→ uid 稳定升序。
function compareAccounts(a, b, now = Date.now()) {
  const left = rankAccount(a || {}, now);
  const right = rankAccount(b || {}, now);
  if (left.unlimited !== right.unlimited) return left.unlimited ? -1 : 1;
  if (left.creditRank !== right.creditRank) return right.creditRank - left.creditRank;
  const leftExpiry = left.expiresAt === null ? Number.POSITIVE_INFINITY : left.expiresAt;
  const rightExpiry = right.expiresAt === null ? Number.POSITIVE_INFINITY : right.expiresAt;
  if (leftExpiry !== rightExpiry) return leftExpiry - rightExpiry;
  if (left.uid === right.uid) return 0;
  return left.uid < right.uid ? -1 : 1;
}

function selectRotationCandidate(accounts, currentUid, options) {
  const opts = options && typeof options === 'object' ? options : {};
  const now = normalizeTimestamp(opts.now) === null ? Date.now() : normalizeTimestamp(opts.now);
  const threshold = finiteNumber(opts.threshold);
  const settings = { now, threshold: threshold === null ? DEFAULT_THRESHOLD : threshold };
  const list = Array.isArray(accounts) ? accounts : [];
  const current = String(currentUid || '');
  if (!list.length) return { candidate: null, reason: 'no-accounts' };
  const eligible = list.filter((account) => isEligible(account, current, settings));
  if (!eligible.length) return { candidate: null, reason: 'no-eligible-account' };
  const best = eligible.slice().sort((a, b) => compareAccounts(a, b, now))[0];
  return {
    candidate: {
      uid: String(best.uid || ''),
      nickname: String(best.nickname || ''),
      credits: finiteNumber(best.credits),
      unlimited: isUnlimited(best),
      expiresAt: nearestCreditExpiry(best.creditSegments || best.segments),
    },
    reason: 'selected',
  };
}

module.exports = {
  DEFAULT_THRESHOLD,
  selectRotationCandidate,
  compareAccounts,
};
