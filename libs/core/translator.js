'use strict';

const { entityNames } = require('../utils/naming');
const { normalizeRulePath } = require('../utils/path');

/**
 * Kong 3.x Upstream 的 healthchecks 不接受 `active/passive = null`（会 400
 * "required field missing"）。Kong 表达「探测关闭」的方式是所有触发阈值都为 0
 * （interval / successes / failures / timeouts），这也是省略 healthchecks 时的默认值。
 * 因此下游保守地不下发该字段，由 Kong 填充全 0 关闭态；探测权仍归本库（6.1）。
 * 对账用本函数判定 Kong 侧探测是否被手工开启。
 */
function healthchecksOff(hc) {
  if (!hc) return true;
  for (const mode of ['active', 'passive']) {
    const m = hc[mode];
    if (!m) continue;
    if (m.type && m.type !== 'http') return false;
    if (m.https_sni) return false;
    for (const bucket of ['healthy', 'unhealthy']) {
      const b = m[bucket];
      if (!b) continue;
      for (const k of ['interval', 'successes', 'http_failures', 'tcp_failures', 'timeouts']) {
        if (Number(b[k]) > 0) return false;
      }
    }
  }
  return true;
}

/**
 * RouteDefinition → Kong 实体翻译（设计稿第 7 节）。
 * 关键：探测权归本库，Kong 自带 healthchecks 用「全 0 关闭态」（省略字段，6.1）。
 */
function createTranslator(namePrefix) {
  /** 规则 activePayload → Kong 实体集合（用于全量 PUT） */
  function toKong(payload, instances) {
    const def = normalize(payload);
    const names = entityNames(namePrefix, def.id);
    // 目标权重必须跟随健康状态：不健康/下线中的实例下发 weight=0，
    // 否则 reload/对账会用原权重把它们重新加回 Kong 上游，绕过本库的健康摘除。
    const targets = (instances || []).map((i) => ({
      target: urlToTarget(i.url),
      weight: targetWeight(i)
    }));

    // 免费版 Kong 只支持 round-robin；加权由 target weight 表达
    const algorithm = !def.algorithm || def.algorithm === 'weighted' ? 'round-robin' : def.algorithm;
    const service = {
      name: names.service,
      protocol: def.protocol || 'http',
      host: names.upstream,
      retries: def.retries || 0
    };
    // 显式 null 的超时字段可能被 Kong 判为类型错误，未配置就不下发
    if (def.timeout) {
      if (def.timeout.connect != null) service.connect_timeout = def.timeout.connect;
      if (def.timeout.read != null) service.read_timeout = def.timeout.read;
      if (def.timeout.write != null) service.write_timeout = def.timeout.write;
    }

    return {
      upstream: {
        name: names.upstream,
        algorithm
        // 探测权归本库：不下发 healthchecks，让 Kong 使用全 0 阈值（探测关闭态）。
        // 不能写 active/passive=null：Kong 3.x 会 400（required field missing）。
      },
      targets,
      service,
      route: {
        name: names.route,
        // Kong 3.x：路径引用用 service name，不再塞入伪 id（P2 修正）
        service: { name: names.service },
        // Kong 3.x paths 恒为前缀匹配：精确路径必须转成正则锚定 `~/^/x$`（~/ 前缀）才能与
        // proxy 侧路由表的「精确=完全相等」语义一致（§7.5 双入口命中对齐）。
        // 前缀 `/x/*` 去星号成 `/x`（Kong 前缀匹配 /x 及 /x/...），与 proxy 一致。
        paths: [toKongPath(def.path)],
        // Kong 要求 methods 为大写枚举；headers 的值必须是数组（本库规则允许写字符串）
        methods: def.methods && def.methods.length ? def.methods.map((m) => String(m).toUpperCase()) : null,
        hosts: def.hosts || null,
        headers: toKongHeaders(def.headers),
        strip_path: def.stripPath !== false,
        // 精确路径靠正则表达，需显式提升优先级以压过同前缀的其他规则（精确优先）
        regex_priority: regexPriority(def.path, def.regexPriority)
      },
      plugins: (def.plugins || []).map((p) => ({
        name: p.name,
        config: p.config || {},
        enabled: p.enabled !== false
      })),
      names
    };
  }

  /**
   * 导出 Kong declarative config（第 15 节 fastify.gateway.export() 辅助）。
   * 与 toKong 同构，仅打包成 YAML/JSON 友好的形状。
   * @param {object} [pluginManager] 传入时把规则插件名映射成 Kong 插件名（如 rate-limit → rate-limiting）
   */
  function toDeclarative(rules, instancesByService, pluginManager) {
    const services = [];
    const routes = [];
    const upstreams = [];
    const plugins = [];
    for (const rule of rules) {
      // 双保险：即便历史快照 activePayload 缺 id，导出也用行 id 兜底（避免 fgw-undefined）
      const payload = { ...(rule.activePayload || rule), id: rule.id || (rule.activePayload && rule.activePayload.id) };
      const entities = toKong(payload, instancesByService[payload.serviceName]);
      // 每条规则的 upstream 独立挂载自己的 targets：原实现用 upstreams.find(u => u.targets)
      // 判断是否初始化，只要任意一条规则已有 targets，后续规则的 upstream.targets 就保持
      // undefined，push 时抛 TypeError（多规则导出必崩）。这里直接逐条赋值即可。
      entities.upstream.targets = (entities.targets || []).slice();
      upstreams.push(entities.upstream);
      services.push(entities.service);
      routes.push(entities.route);
      const rulePlugins = pluginManager
        ? pluginManager.toKong((payload.plugins || []).map((p) => ({ name: p.name, config: p.config, enabled: p.enabled })))
        : entities.plugins;
      for (const p of rulePlugins) {
        plugins.push({ ...p, service: entities.service.name });
      }
    }
    return {
      _format_version: '3.0',
      services,
      routes,
      upstreams,
      plugins
    };
  }

  /** 删除顺序（8.5）：Plugins → Route → Service → Upstream（targets 随 upstream 一并移除） */
  function deleteOrder(payload) {
    const def = normalize(payload);
    const names = entityNames(namePrefix, def.id);
    return {
      plugins: (def.plugins || []).map((p) => p.name),
      route: names.route,
      service: names.service,
      upstream: names.upstream
    };
  }

  function normalize(payload) {
    const def = payload && payload.payload ? payload.payload : payload;
    return def || {};
  }

  function urlToTarget(url) {
    if (!url) return url;
    // http://10.0.1.5:3000 → 10.0.1.5:3000
    return String(url).replace(/^[a-z]+:\/\//i, '').replace(/\/+$/, '');
  }

  /**
   * 规则 path → Kong 3.x Route.paths。
   * Kong 的 paths 默认是前缀匹配：为避免精确规则 `/user` 误命中 `/user/123`（与 proxy 侧
   * 路由表「精确=完全相等」分裂），精确路径改为正则字面量。Kong 3.x 要求正则以 `~/` 开头
   * （旧写法 `~^/user$` 会被 400 拒绝："should start with / or ~/"），因此写成 `~/^/user$`：
   * `~` 标识正则、`/` 是 Kong 要求的前缀、其后 `^/user$` 为锚定的 PCRE，精确语义不变。
   * 前缀 `/user/*` 去星号为 `/user`，Kong 前缀匹配 `/user` 及 `/user/...`，与 proxy 一致。
   * 根 `/` 保持 `/`（两侧均为恒前缀）。
   */
  function toKongPath(p) {
    // 防御历史/外部写入的未归一化 path（尾斜杠、重复斜杠），保证与 proxy 匹配语义一致
    const s = normalizeRulePath(p);
    if (s === '/') return '/';
    if (s.endsWith('/*')) return s.slice(0, -2) || '/';
    // 精确路径：Kong 3.x 正则必须以 ~/ 开头，后接锚定首尾的 PCRE（转义兜底）
    return `~/^${escapeRegExp(s)}$`;
  }

  /** 精确路径用正则表达，regex_priority 至少为 1 以压过同前缀的普通前缀规则；前缀路径透传用户值 */
  function regexPriority(p, explicit) {
    const base = explicit || 0;
    const s = String(p || '/');
    const isExact = s !== '/' && !s.endsWith('/*');
    return isExact ? Math.max(base, 1) : base;
  }

  function escapeRegExp(s) {
    return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  return { toKong, toDeclarative, deleteOrder, urlToTarget, toKongPath, entityNames: (id) => entityNames(namePrefix, id) };
}

/** target 权重：仅 healthy（或未标注状态）使用原权重，其余（unhealthy/draining）一律 0 */
function targetWeight(instance) {
  const healthy = instance.status == null || instance.status === 'healthy';
  return healthy ? (instance.weight || 100) : 0;
}

/** Kong route.headers 的值必须是数组：规则允许 `{ 'x-tenant': 't1' }` 简写 */
function toKongHeaders(headers) {
  if (!headers || typeof headers !== 'object') return null;
  const out = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = Array.isArray(value) ? value.map(String) : [String(value)];
  }
  return out;
}

module.exports = { createTranslator, targetWeight, healthchecksOff };
