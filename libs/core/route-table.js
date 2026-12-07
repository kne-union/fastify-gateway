'use strict';

const { normalizeRulePath, collapseSlashes, matchHeaders } = require('../utils/path');

/**
 * 内存路由表（4.2）：双缓冲原子替换，构建新表 → 一次性换引用，请求过程无脏读。
 * 匹配维度：path（最长前缀/精确）+ methods + hosts + headers。
 */
const META = Symbol('routeMeta');

function createRouteTable(onConflict) {
  let current = []; // 已排序的规则数组
  let lastConflictWarnAt = 0; // 冲突告警节流（P2-8）
  const CONFLICT_WARN_INTERVAL_MS = 60000;

  /** 优先级排序（4.2.1）：path 最长前缀 → 精确优先 → 有 hosts 优先 → methods 数量多者优先 → id 稳定 */
  function priorityCmp(a, b) {
    const pa = a[META] ? a[META].path : normalizeRulePath(a.path);
    const pb = b[META] ? b[META].path : normalizeRulePath(b.path);
    const exactA = !pa.endsWith('/*');
    const exactB = !pb.endsWith('/*');
    const lenA = exactA ? pa.length : pa.length - 2;
    const lenB = exactB ? pb.length : pb.length - 2;
    if (lenA !== lenB) return lenB - lenA; // 长的优先
    if (exactA !== exactB) return exactA ? -1 : 1; // 精确优先
    const hostsA = a.hosts && a.hosts.length ? 1 : 0;
    const hostsB = b.hosts && b.hosts.length ? 1 : 0;
    if (hostsA !== hostsB) return hostsB - hostsA;
    const methodsA = a.methods ? a.methods.length : 0;
    const methodsB = b.methods ? b.methods.length : 0;
    if (methodsA !== methodsB) return methodsB - methodsA;
    return String(a.id).localeCompare(String(b.id));
  }

  /** 双缓冲替换：rules 为 activePayload 数组；同时预计算匹配所需的归一化字段 */
  function replace(rules) {
    const next = (rules || [])
      .filter(r => r && r.path)
      .map(r => {
        const payload = r.activePayload || r.payload || r;
        return prepare({ ...payload, id: payload.id || r.id });
      })
      .sort(priorityCmp);
    current = next; // 原子替换（V8 单线程中引用赋值是原子的）
    return next.length;
  }

  /**
   * 预计算匹配字段：normalizeRulePath / 大写 methods / 小写 hosts 只在装载时做一次，
   * 避免每个请求、每条规则重复做字符串归一（1000 条规则时这是主要开销）。
   */
  function prepare(rule) {
    const p = normalizeRulePath(rule.path);
    const root = p === '/';
    const isPrefix = root || p.endsWith('/*');
    // 内部匹配元数据挂在 Symbol 上：不参与 JSON 序列化，也不会污染对外暴露的 rule 对象
    rule[META] = {
      path: p,
      root,
      isPrefix,
      prefix: root ? '/' : isPrefix ? p.slice(0, -2) : p,
      methods: rule.methods && rule.methods.length ? rule.methods.map(m => String(m).toUpperCase()) : null,
      // 与 Kong 的 hosts 语义对齐：Kong 用 `*.example.com`，本地匹配用 `.example.com`（后缀命中），
      // 装载时统一成后缀形式，否则带 `*.` 的规则在 proxy 入口永远不命中。
      hosts:
        rule.hosts && rule.hosts.length
          ? rule.hosts.map(h => {
              const s = String(h).toLowerCase();
              return s.startsWith('*.') ? s.slice(1) : s;
            })
          : null
    };
    return rule;
  }

  /** 归一化路径命中：返回余段（''=精确命中，其余为余段），null=不命中 */
  function matchPrepared(rule, reqPath) {
    const meta = rule[META];
    if (meta.root) return reqPath === '/' ? '' : reqPath.replace(/^\//, '');
    if (reqPath === meta.prefix) return '';
    if (meta.isPrefix && reqPath.startsWith(meta.prefix + '/')) {
      return reqPath.slice(meta.prefix.length + 1);
    }
    return null;
  }

  /**
   * 匹配请求：返回 { rule, upstreamPath } 或 null。
   * @param {string} method HTTP 方法
   * @param {string} path 已剥离 proxy.prefix 的请求 path
   * @param {string} host Host 头（去端口）
   * @param {object} headers 请求头
   */
  function match(method, path, host, headers) {
    const reqPath = collapseSlashes(path);
    const reqMethod = String(method).toUpperCase();
    const matched = [];
    for (const rule of current) {
      const rest = matchPrepared(rule, reqPath); // null=不命中；''=精确命中；其余为余段
      if (rest === null) continue;
      const meta = rule[META];
      if (meta.methods && !meta.methods.includes(reqMethod)) continue;
      if (meta.hosts && !hostHit(meta.hosts, host)) continue;
      if (!matchHeaders(rule.headers, headers)) continue;
      matched.push({ rule, rest });
    }
    if (!matched.length) return null;
    if (matched.length > 1 && onConflict) {
      // P2-8：同一冲突组合 1 分钟内只告警一次，避免热路径日志刷屏
      const now = Date.now();
      if (now - lastConflictWarnAt >= CONFLICT_WARN_INTERVAL_MS) {
        lastConflictWarnAt = now;
        onConflict(matched.map(m => m.rule.id));
      }
    }
    const first = matched[0];
    return {
      rule: first.rule,
      // stripPath=false 保留原始 path（与 Kong strip_path 语义一致，4.2.2）；
      // 否则直接用匹配阶段已算出的余段。
      upstreamPath: first.rule.stripPath === false ? reqPath : '/' + first.rest
    };
  }

  function size() {
    return current.length;
  }

  function all() {
    return current.slice();
  }

  return { replace, match, size, all, priorityCmp };
}

function hostHit(patterns, host) {
  const h = host || '';
  return patterns.some(p => (p.startsWith('.') ? h.endsWith(p) : h === p));
}

module.exports = { createRouteTable };
