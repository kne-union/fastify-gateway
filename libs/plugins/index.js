'use strict';

/**
 * 内置插件系统（第 10 节）：同一份插件配置通过 toKong() 译成 Kong Plugin，
 * 通过 hooks（Fastify hooks）在 proxy 入口生效。registerPlugin(custom) 扩展。
 */

const builtin = {
  // 限流：桶状态按「插件管理器实例 + 规则 id + 维度 + 身份」隔离。
  // 原实现把 buckets / lastSweep 关在模块级 IIFE 里，所有 createPluginManager() 实例共享，
  // 同进程两个网关（主 app + 测试 app）若规则 id 相同会互相挤占；且管理器本就为每个实例
  // 准备了 state 却没用上。改为从实例级 state 读写桶，隔离与生命周期都归管理器管。
  'rate-limit': (() => {
    const WINDOW_MS = 60 * 1000;
    return {
      toKong(config) {
        return {
          name: 'rate-limiting',
          config: {
            minute: config.minute,
            second: config.second,
            hour: config.hour,
            policy: 'local'
          }
        };
      },
      async onRequest(config, request, reply, state, ctx) {
        const key = config.key || 'ip';
        // HTTP header 名大小写不敏感，Fastify 的 request.headers 键恒为小写。
        // 配置里写 'X-User-Id' 时直接 request.headers[key] 读到 undefined，所有用户塌缩成
        // 同一个 anonymous 桶互相挤占。统一小写化查询，与 Kong rate-limiting 语义对齐。
        const identity = key === 'ip' ? request.ip : (request.headers[String(key).toLowerCase()] || 'anonymous');
        const ruleKey = (ctx && ctx.rule && ctx.rule.id) || '-';
        const now = Date.now();
        // 状态挂在实例级 state（Map）上：每个 pluginManager 独立，既解决跨实例串扰，
        // 也让桶随管理器生命周期回收。原模块级闭包 + __lastSweep 残留一并去掉。
        if (!state.has('rateLimit.buckets')) state.set('rateLimit.buckets', new Map());
        if (!state.has('rateLimit.lastSweep')) state.set('rateLimit.lastSweep', 0);
        const buckets = state.get('rateLimit.buckets');
        let lastSweep = state.get('rateLimit.lastSweep');
        // 定期清理过期桶，避免 Map 随唯一 IP 无限增长
        if (now - lastSweep > WINDOW_MS) {
          for (const [k, v] of buckets) {
            if (now - v.start > WINDOW_MS) buckets.delete(k);
          }
          state.set('rateLimit.lastSweep', now);
        }
        const bucketKey = `${ruleKey}:${key}:${identity}`;
        const bucket = buckets.get(bucketKey) || { start: now, count: 0 };
        if (now - bucket.start > WINDOW_MS) {
          bucket.start = now;
          bucket.count = 0;
        }
        bucket.count += 1;
        buckets.set(bucketKey, bucket);
        // 桶窗口固定 60s，limit 必须是"每分钟配额"：minute 直接用，second×60，hour÷60。
        // 原实现 hour*60 把每小时次数放大 3600 倍（hour:60 本应每分钟 1 次却成 3600）。
        const limit = config.minute != null ? config.minute
          : (config.hour != null ? Math.max(1, config.hour / 60)
            : (config.second != null ? config.second * 60 : 60));
        if (bucket.count > limit) {
          return reply.code(429).send({ error: 'RateLimitExceeded' });
        }
      }
    };
  })(),

  cors: {
    toKong(config) {
      return {
        name: 'cors',
        config: {
          origins: config.origins || ['*'],
          methods: config.methods || ['GET', 'POST'],
          headers: config.headers || [],
          credentials: !!config.credentials
        }
      };
    },
    async onRequest(config, request, reply) {
      const origin = request.headers.origin;
      const allowed = config.origins || ['*'];
      // P2-1 修复：原 `(config.origins||['*']).includes('*' || origin)` 中 `'*'||origin` 恒为 '*'，
      // 只要配置了 '*' 就放过所有域名，且具体域名白名单永远不生效。
      const permit = allowed.includes('*') || (origin && allowed.includes(origin));
      if (origin && permit) {
        reply.header('access-control-allow-origin', allowed.includes('*') && !config.credentials ? '*' : origin);
        if (config.credentials) reply.header('access-control-allow-credentials', 'true');
      }
      if (request.method === 'OPTIONS') {
        reply.header('access-control-allow-methods', (config.methods || ['GET', 'POST']).join(','));
        reply.header('access-control-allow-headers', (config.headers || []).join(','));
        return reply.code(204).send();
      }
    }
  },

  rewrite: {
    toKong(config) {
      return { name: 'request-transformer', config: { replace: { uri: config.uri, methods: config.methods } } };
    },
    async preHandler(config, request, reply, state, ctx) {
      if (config.headers) {
        for (const [k, v] of Object.entries(config.headers)) request.headers[k] = v;
      }
      if (config.query) {
        // P2-3 修复：Fastify 的 request.query 是只读 getter，直接写无效。
        // 存到自定义字段，由 local adapter 构造 destUrl 时合并进查询串。
        request.gatewayQueryPatch = { ...(request.gatewayQueryPatch || {}), ...config.query };
      }
      if (config.uri && ctx) {
        ctx.rewriteUri = config.uri;
      }
    }
  },

  'header-inject': {
    toKong(config) {
      return { name: 'request-transformer', config: { add: { headers: Object.entries(config.headers || {}).map(([k, v]) => `${k}:${v}`) } } };
    },
    async onRequest(config, request, reply) {
      for (const [k, v] of Object.entries(config.headers || {})) {
        request.headers[k.toLowerCase()] = v;
      }
    }
  }
};

/**
 * 创建插件管理器：把规则 plugins[] 在 proxy 入口执行、并译成 Kong Plugin。
 * @param {object|Array} custom 自定义插件：`{ name: impl }` 映射，或 `[{ name, impl }]` 数组
 *   （配置项 DEFAULTS.plugins 是数组，不能直接对象展开——会被当成下标键污染 registry）
 */
function createPluginManager(custom = {}) {
  const registry = { ...builtin };
  if (Array.isArray(custom)) {
    for (const p of custom) {
      if (p && p.name && p.impl) registry[p.name] = p.impl;
    }
  } else {
    Object.assign(registry, custom);
  }
  const state = new Map();

  function toKong(plugins = []) {
    return plugins.map((p) => {
      const impl = registry[p.name];
      if (!impl) return { name: p.name, config: p.config || {} };
      const k = impl.toKong(p.config || {});
      return { ...k, enabled: p.enabled !== false };
    });
  }

  /** 在 proxy 请求的指定阶段执行本地插件 */
  async function run(hookName, plugins, request, reply, ctx) {
    for (const p of plugins || []) {
      if (p.enabled === false) continue;
      const impl = registry[p.name];
      if (!impl || !impl[hookName]) continue;
      const result = await impl[hookName](p.config || {}, request, reply, state, ctx);
      if (reply.sent) return true; // 插件已终止响应（如 429）
    }
    return false;
  }

  function registerPlugin(name, impl) {
    registry[name] = impl;
  }

  function has(name) {
    return !!registry[name];
  }

  return { toKong, run, registerPlugin, has, registry, state };
}

module.exports = { createPluginManager };
