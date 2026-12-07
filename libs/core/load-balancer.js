'use strict';

/** 健康实例（status 未标注视为健康） */
function healthyOf(instances) {
  return (instances || []).filter((i) => i.status == null || i.status === 'healthy');
}

/** 归一化后的槽位数（不展开 URL） */
function slotCounts(instances) {
  const weights = instances.map((i) => Math.max(1, Math.floor(i.weight || 100)));
  const divisor = weights.reduce((g, w) => gcd(g, w), weights[0]);
  return weights.map((w) => w / divisor);
}

function modulo(value, n) {
  if (!n) return 0;
  const v = value == null ? 0 : value;
  return ((v % n) + n) % n;
}

/** 最大公约数 */
function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

/**
 * 权重数组归一化：按最大公约数缩小槽位（100/50 → 2/1），避免权重过大撑爆数组。
 * @returns {{urls:string[], slots:number[]}} urls 展开后的 upstream 数组 + 每实例槽位数
 */
function weightedSlots(instances) {
  const slots = slotCounts(instances);
  const urls = instances.flatMap((i, idx) => Array(slots[idx]).fill(i.url));
  return { urls, slots };
}

/**
 * 生成 upstream 数组（设计稿第 9 节）：
 *  - round-robin：实例 url 直接组成数组（http-proxy 原生轮询）
 *  - weighted：按 weight 展开（归一化后）
 *  - 超 maxUpstreamSlots 拒绝（onOverflow='reject'），不静默抽样
 */
function buildUpstream(instances, algorithm, cfg = {}) {
  const maxSlots = cfg.maxUpstreamSlots ?? 1000;
  const onOverflow = cfg.onOverflow || 'reject';
  const healthy = healthyOf(instances);

  if (algorithm === 'weighted') {
    const { urls, slots } = weightedSlots(healthy);
    if (urls.length > maxSlots) {
      if (onOverflow === 'reject') {
        const err = new Error(`加权实例展开槽位 ${urls.length} 超过上限 ${maxSlots}`);
        err.code = 'UPSTREAM_OVERFLOW';
        err.slots = urls.length;
        throw err;
      }
      // 降级：退化为 round-robin（保留实例，不做静默抽样改变权重比）
      return healthy.map((i) => i.url);
    }
    return urls;
  }
  // 默认 round-robin
  return healthy.map((i) => i.url);
}

/**
 * 可插拔选择器接口（9.6）：select(instances, ctx) → instance
 * 默认实现 round-robin / weighted（本库只做选择逻辑，proxy 实际转发仍用数组由 http-proxy 轮询）。
 */
function createLoadBalancer(cfg = {}) {
  const selectors = new Map();
  selectors.set('round-robin', {
    select(instances, ctx) {
      const list = healthyOf(instances);
      if (!list.length) return null;
      const idx = modulo(ctx && ctx.roundRobinIndex, list.length);
      return list[idx];
    },
    upstream: (instances) => buildUpstream(instances, 'round-robin', cfg)
  });
  selectors.set('weighted', {
    // 热路径优化：只算归一化槽位，不展开 URL 数组（原实现每个请求都 flatMap 出最多
    // maxUpstreamSlots 个字符串，1000 实例时是纯浪费），按累计槽位直接定位实例。
    select(instances, ctx) {
      const list = healthyOf(instances);
      if (!list.length) return null;
      const slots = slotCounts(list);
      const total = slots.reduce((a, b) => a + b, 0);
      if (total > (cfg.maxUpstreamSlots ?? 1000)) {
        if ((cfg.onOverflow || 'reject') === 'reject') {
          const err = new Error(`加权实例展开槽位 ${total} 超过上限 ${cfg.maxUpstreamSlots ?? 1000}`);
          err.code = 'UPSTREAM_OVERFLOW';
          err.slots = total;
          throw err;
        }
        // 降级：退化为 round-robin（与 buildUpstream 的降级口径一致）
        return list[modulo(ctx && ctx.roundRobinIndex, list.length)];
      }
      let idx = modulo(ctx && ctx.roundRobinIndex, total);
      for (let i = 0; i < slots.length; i++) {
        if (idx < slots[i]) return list[i];
        idx -= slots[i];
      }
      return list[list.length - 1];
    },
    upstream: (instances) => buildUpstream(instances, 'weighted', cfg)
  });

  return {
    select(algorithm, instances, ctx) {
      const selector = selectors.get(algorithm) || selectors.get('round-robin');
      return selector.select(instances, ctx);
    },
    upstream(algorithm, instances) {
      return buildUpstream(instances, algorithm, cfg);
    },
    register(name, selector) {
      selectors.set(name, selector);
    },
    has(name) {
      return selectors.has(name);
    }
  };
}

module.exports = { buildUpstream, weightedSlots, gcd, createLoadBalancer };
