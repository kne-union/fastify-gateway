'use strict';

const { invalidPath } = require('./errors');

/**
 * path 子集校验（7.5）：仅支持精确匹配与前缀匹配，拒绝正则与参数路由。
 * 允许：`/user`、`/user/*`、`/`；拒绝：含 `:param`、`*`（非结尾）、`?`、`+`、`(`、`)`、`[`、`]`、`{`、`}`、`.` 后跟正则等。
 * @throws 校验失败抛 422
 */
function validatePath(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    throw invalidPath(path, '必须以 / 开头');
  }
  if (path.includes('?') || path.includes('#')) {
    throw invalidPath(path, '不能包含查询串或片段');
  }
  // 参数路由 :id / * 通配只能出现在结尾 /*
  if (/:[A-Za-z_]/.test(path)) throw invalidPath(path, '不支持参数路由');
  const starCount = (path.match(/\*/g) || []).length;
  if (starCount > 1) throw invalidPath(path, '最多一个通配符');
  if (starCount === 1 && !path.endsWith('/*')) {
    throw invalidPath(path, '通配符只能出现在结尾且形如 /*');
  }
  // 正则元字符
  if (/[(){}[\]^+]/.test(path)) throw invalidPath(path, '不支持正则语法');
  if (/\.\*/.test(path)) throw invalidPath(path, '不支持正则通配');
  return true;
}

/** 归一化规则 path：去尾部斜杠（/* 保留），确保前导 / */
function normalizeRulePath(path) {
  let p = String(path || '/');
  if (!p.startsWith('/')) p = '/' + p;
  if (p === '/') return '/';
  if (p.endsWith('/*')) return p.replace(/\/{2,}/g, '/');
  p = p.replace(/\/+$/, '');
  return p.replace(/\/{2,}/g, '/');
}

/** 归一化 proxy.prefix：必须以 / 开头，去尾部斜杠，空视为根 */
function normalizePrefix(prefix) {
  if (!prefix) return '';
  let p = String(prefix);
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/{2,}/g, '/');
  return p.replace(/\/+$/, '');
}

/** 折叠重复斜杠 */
function collapseSlashes(path) {
  return String(path || '/').replace(/\/{2,}/g, '/');
}

/** 去端口的 host（兼容 IPv6 字面量 `[::1]:3000`） */
function hostWithoutPort(hostHeader) {
  if (!hostHeader) return '';
  const h = String(hostHeader).trim().toLowerCase();
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end > 0 ? h.slice(1, end) : h;
  }
  return h.split(':')[0];
}

/** headers 匹配：规则内每个 header 键值都匹配；值为数组时任一命中 */
function matchHeaders(ruleHeaders, requestHeaders) {
  if (!ruleHeaders) return true;
  const req = requestHeaders || {};
  for (const [key, expected] of Object.entries(ruleHeaders)) {
    const actual = req[key.toLowerCase()];
    if (actual == null) return false;
    const values = Array.isArray(expected) ? expected : [expected];
    const actualValues = Array.isArray(actual) ? actual : [actual];
    if (!values.some((v) => actualValues.some((a) => String(a).toLowerCase() === String(v).toLowerCase()))) {
      return false;
    }
  }
  return true;
}

module.exports = {
  validatePath,
  normalizeRulePath,
  normalizePrefix,
  collapseSlashes,
  hostWithoutPort,
  matchHeaders
};
