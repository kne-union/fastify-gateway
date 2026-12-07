'use strict';

/**
 * 指数退避（8.4）：delay = min(baseDelay * 2^(retryCount-1), maxDelayMs) × (1 ± jitterRatio)
 * @param {number} retryCount 第几次重试（从 1 开始）
 * @param {{baseDelayMs:number,maxDelayMs:number,jitterRatio:number}} cfg
 * @returns {number} 延迟毫秒（非负整数）
 */
function backoff(retryCount, cfg = {}) {
  const base = cfg.baseDelayMs ?? 1000;
  const max = cfg.maxDelayMs ?? 60000;
  const jitterRatio = cfg.jitterRatio ?? 0.2;
  const exp = Math.min(base * Math.pow(2, Math.max(0, retryCount - 1)), max);
  const jitter = 1 + (Math.random() * 2 - 1) * jitterRatio; // 1 ± jitterRatio
  return Math.max(0, Math.round(exp * jitter));
}

/** 从 {env} 或 () => string 解析 token（避免明文进代码库与日志） */
function resolveToken(token) {
  if (token == null) return null;
  if (typeof token === 'function') return token();
  if (typeof token === 'object' && token.env) return process.env[token.env] || null;
  return String(token);
}

/** 默认副本标识：hostname + pid */
function defaultInstanceId() {
  const os = require('node:os');
  return `${os.hostname()}-${process.pid}`;
}

/** 脱敏：只保留 token 前后各 4 位 */
function maskToken(value) {
  if (!value) return '';
  const s = String(value);
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

module.exports = { backoff, resolveToken, defaultInstanceId, maskToken };
