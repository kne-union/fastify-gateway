'use strict';

const BaseAdapter = require('./base');
const { normalizePrefix, collapseSlashes, hostWithoutPort } = require('../utils/path');

/**
 * 应用 proxy 入口适配器（4.2）：注册唯一一条通配路由 <proxy.prefix>/*，
 * 用内存路由表做四维匹配 + 负载均衡选实例，@fastify/http-proxy 的 reply.from 动态转发。
 *
 * 注：@fastify/http-proxy@11 的 upstream 仅接受单个 string（非数组），无法原生轮询；
 * 故采用设计稿 9.6「方案 B：前置独立调度」——用其底层 @fastify/reply-from
 * 在通配路由 handler 内按负载均衡动态选实例后 reply.from(完整 URL)。
 */
class LocalAdapter extends BaseAdapter {
  constructor({ fastify, config, routeTable, loadBalancer, instanceRepository, metrics, logger, onRouteMatched, pluginManager }) {
    super();
    this.fastify = fastify;
    this.config = config;
    this.routeTable = routeTable;
    this.loadBalancer = loadBalancer;
    this.instanceRepository = instanceRepository;
    this.metrics = metrics;
    this.logger = logger;
    this.onRouteMatched = onRouteMatched;
    this.pluginManager = pluginManager;
    this.enabled = config.proxy.enabled;
    this.prefix = normalizePrefix(config.proxy.prefix);
    this.rrIndex = 0;
    this.activeCounts = new Map(); // 每实例活跃请求数（draining 用）
  }

  /** 注册通配路由（幂等：重复 reload 不重复注册） */
  async register() {
    if (!this.enabled || this._registered) return;
    this._registered = true;
    const self = this;
    const proxyPrefix = this.prefix || '';
    const wildcardPath = `${proxyPrefix}/*`;
    this.wildcardPath = wildcardPath;

    // 独立封装作用域：content-type 解析器只影响 proxy 路由，不会污染宿主与管理接口。
    // 关键：必须注册"透传解析器"，让 body 保持为流。否则 Fastify 默认 JSON 解析器会
    // 缓冲整个请求体（默认 1MB 上限）并对 multipart/octet-stream 直接 415，
    // 网关就退化成只能转发小 JSON。
    await this.fastify.register(async function proxyScope(scope) {
      await scope.register(require('@fastify/reply-from'), {
        cacheURLs: 0,
        http2: self.config.proxy.http2 === true
      });
      const passThrough = (_req, payload, done) => done(null, payload);
      scope.addContentTypeParser('application/json', passThrough);
      scope.addContentTypeParser('text/plain', passThrough);
      scope.addContentTypeParser('*', passThrough);
      const handler = async (request, reply) => self.handle(request, reply);
      scope.all(wildcardPath, handler);
      // `<prefix>/*` 不匹配不带尾斜杠的 `<prefix>` 本身，单独补一条，避免 /gw/api 直接 404
      if (proxyPrefix) scope.all(proxyPrefix, handler);
    });
  }

  /** 请求热路径：四维匹配 → 选实例 → 动态转发 */
  async handle(request, reply) {
    // best-effort 体积保护（chunked 请求无法用 content-length 判断，交由 server 层限制）
    const maxBody = this.config.proxy.maxBodySize;
    if (maxBody && Number(request.headers['content-length'] || 0) > maxBody) {
      return reply.code(413).send({ error: 'PayloadTooLarge', message: `请求体超过 ${maxBody} 字节` });
    }
    let rawPath = request.url.split('?')[0];
    // 剥离 proxy.prefix
    let path = rawPath;
    if (this.prefix && path.startsWith(this.prefix + '/')) {
      path = path.slice(this.prefix.length);
    } else if (this.prefix && path === this.prefix) {
      path = '/';
    }
    path = collapseSlashes(path || '/');

    const host = hostWithoutPort(request.headers.host);
    const matched = this.routeTable.match(request.method, path, host, request.headers);
    if (!matched) {
      return reply.code(404).send({ error: 'NoRoute', message: '网关无匹配规则' });
    }
    const rule = matched.rule;

    // 内置插件（第 10 节）：onRequest 阶段（限流/cors/header-inject）
    const pluginState = { rule, path };
    if (this.pluginManager && rule.plugins && rule.plugins.length) {
      const terminated = await this.pluginManager.run('onRequest', rule.plugins, request, reply, pluginState);
      if (terminated) return reply; // 插件已终止响应（如 429）
      await this.pluginManager.run('preHandler', rule.plugins, request, reply, pluginState);
    }

    // 取该 rule 的 serviceName 健康实例
    const serviceName = rule.serviceName;
    let instances = await this.instanceRepository.findHealthy(serviceName);
    if (!instances.length && rule.fallbackTargets && rule.fallbackTargets.length) {
      // P1-14：健康实例空时启用兜底目标（视为健康、权重取配置值）
      instances = rule.fallbackTargets
        .map((t, i) => ({
          id: `fallback-${i}`,
          url: typeof t === 'string' ? t : t.url,
          weight: (typeof t === 'string' ? 100 : t.weight) || 100,
          status: 'healthy'
        }))
        .filter(t => t.url);
    }
    if (!instances.length) {
      return reply.code(503).send({ error: 'NoUpstream', message: `服务 ${serviceName} 无健康实例` });
    }

    // 负载均衡选一个实例（round-robin 索引）
    const algorithm = rule.algorithm || 'round-robin';
    let target;
    try {
      target = this.loadBalancer.select(algorithm, instances, { roundRobinIndex: this.rrIndex++ }) || instances[0];
    } catch (e) {
      // UPSTREAM_OVERFLOW（权重槽位溢出）应在保存期被拒绝；若运行期仍出现
      // （如历史数据），热路径以可用性优先：降级为普通 round-robin 并告警，不抛 500。
      if (e && e.code === 'UPSTREAM_OVERFLOW') {
        if (this.logger && this.logger.warn) this.logger.warn({ ruleId: rule.id }, '加权槽位溢出，降级为 round-robin');
        if (this.metrics) this.metrics.inc('gateway_upstream_overflow_total', { rule: rule.id });
        target = instances[this.rrIndex++ % instances.length] || instances[0];
      } else {
        throw e;
      }
    }
    const targetUrl = String(target.url).replace(/\/+$/, '');

    // stripPath 已由 route-table 统一计算（与 Kong strip_path 语义对齐），此处直接用
    let upstreamPath = matched.upstreamPath;
    // P2-3：rewrite 插件的 uri 覆写
    if (pluginState.rewriteUri) upstreamPath = pluginState.rewriteUri;
    // 查询串：原始 query + rewrite 插件注入的 queryPatch（后者覆盖前者）。
    // 必须用 URLSearchParams.append 保留重复键（?tag=a&tag=b），普通对象会互相覆盖而丢参数。
    const query = new URLSearchParams();
    const qIdx = request.url.indexOf('?');
    if (qIdx >= 0) {
      for (const [k, v] of new URLSearchParams(request.url.slice(qIdx + 1))) query.append(k, v);
    }
    if (request.gatewayQueryPatch) {
      for (const [k, v] of Object.entries(request.gatewayQueryPatch)) query.set(k, v);
    }
    const queryStr = query.toString();
    const destUrl = `${targetUrl}${upstreamPath && upstreamPath !== '/' ? upstreamPath : ''}${queryStr ? '?' + queryStr : ''}`;

    // 请求级上下文
    request.gateway = {
      rule: { id: rule.id, name: rule.name, path: rule.path },
      target: targetUrl,
      traceId: request.id || generateTraceId()
    };
    if (this.onRouteMatched) {
      try {
        await this.onRouteMatched(request.gateway);
      } catch (e) {
        /* 回调不阻断转发 */
      }
    }

    // 活跃请求计数（draining 用）：finish 与 close 都要归还，否则客户端中断会让计数永久泄漏，
    // 注销时 drain 只能干等到超时。
    this.activeCounts.set(target.id, (this.activeCounts.get(target.id) || 0) + 1);
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      const left = (this.activeCounts.get(target.id) || 1) - 1;
      // 归零即删除，避免实例下线后 Map 随 id 无限增长
      if (left > 0) this.activeCounts.set(target.id, left);
      else this.activeCounts.delete(target.id);
    };
    reply.raw.on('finish', releaseSlot);
    reply.raw.on('close', releaseSlot);

    if (this.metrics) {
      this.metrics.inc('gateway_proxy_requests_total', { rule: rule.id, status: 'matched' });
    }
    if (this.logger && this.logger.debug) {
      this.logger.debug({ ruleId: rule.id, target: targetUrl, upstreamPath }, 'gateway proxy');
    }
    // P1-14：把规则的 timeout / retries 传给 reply-from（per-request opts）
    const fromOpts = {};
    if (rule.timeout) {
      // reply-from 的 timeout 是单值（ms）：优先取读超时，其次写/连接超时
      const t = typeof rule.timeout === 'number' ? rule.timeout : rule.timeout.read || rule.timeout.write || rule.timeout.connect;
      if (t > 0) fromOpts.timeout = t;
    }
    if (rule.retries > 0) fromOpts.retriesCount = rule.retries;
    // 上游不可达/超时必须映射为 502/504，而不是 Fastify 默认的 500。
    // reply.from 只认 per-request 的 opts.onError（插件级同名选项不会生效）。
    fromOpts.onError = (r, { error } = {}) => this.handleProxyError(r, error);
    // changeOrigin=false 时保留客户端原始 Host（默认由 undici 按目标地址重写）
    if (this.config.proxy.changeOrigin === false) {
      fromOpts.rewriteRequestHeaders = (req, headers) => ({ ...headers, host: req.headers.host });
    }
    return reply.from(destUrl, fromOpts);
  }

  /**
   * 转发层错误响应：reply-from@11 把连接错误包装成 InternalServerError(500)，
   * 真实原因在 error.cause.code；超时映射 504，其余上游连接/协议错误统一 502。
   */
  handleProxyError(reply, error) {
    const err = error || {};
    const code = String((err.cause && err.cause.code) || err.code || '');
    const timedOut = /TIMEOUT/i.test(code) || /Timeout/i.test(err.name || '');
    const status = timedOut ? 504 : err.statusCode >= 400 && err.statusCode < 500 ? err.statusCode : 502;
    if (this.metrics) this.metrics.inc('gateway_proxy_errors_total', { status: String(status) });
    // 响应头已发出时不能再 send，直接断开连接让客户端感知失败
    if (reply.sent || reply.raw.headersSent) {
      reply.raw.destroy();
      return;
    }
    reply.code(status).send({ error: timedOut ? 'GatewayTimeout' : 'BadGateway', message: err.message });
  }

  activeCount(instanceId) {
    return this.activeCounts.get(instanceId) || 0;
  }

  async reload(routes, instancesByService) {
    this.routeTable.replace(routes || []);
  }

  describe() {
    return { type: 'local', enabled: this.enabled, prefix: this.prefix };
  }
}

function generateTraceId() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

module.exports = LocalAdapter;
