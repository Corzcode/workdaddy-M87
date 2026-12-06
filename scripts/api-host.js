'use strict';

// 仅接受 loopback Host，防止 DNS rebinding 借浏览器直连本机 API；缺失 Host 视为本地调用放行。
function isAllowedApiHost(hostHeader) {
  const raw = String(hostHeader == null ? '' : hostHeader).trim();
  if (!raw) return true;
  if (raw === '::1') return true; // 少数客户端发送未加方括号的 IPv6 loopback
  let hostname;
  try { hostname = new URL('http://' + raw).hostname.toLowerCase(); }
  catch (_) { return false; }
  const bare = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
}

module.exports = { isAllowedApiHost };
