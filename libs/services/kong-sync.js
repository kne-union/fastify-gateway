'use strict';

const { targetWeight, healthchecksOff } = require('../core/translator');

/**
 * Kong 同步适配器（第 8.5 节）：多实体写入顺序、失败补偿、限速局部对账。
 * 只操作本系统确定性命名的实体（fgw-<ruleId>），不碰 Kong 上其他配置。
 */
function createKongSync({ config, resolvedToken, translator, metrics, pluginManager }) {
  const adminUrl = config.kong.adminUrl;
  // 用解析后的 token（P1-4/P2-4）：resolveToken 支持函数/env，且不落到 config 被对外暴露。
  const token = resolvedToken != null ? resolvedToken : null;
  const requestTimeoutMs = config.kong.requestTimeoutMs;
  const reconcileCfg = config.reconcile;

  let rateLimiter = null;
  if (adminUrl) {
    rateLimiter = createRateLimiter(reconcileCfg.qps, reconcileCfg.concurrency);
  }

  /** Kong Admin API 请求（带 token、限速、超时、错误统计） */
  async function request(method, path, body) {
    if (!adminUrl) return null;
    if (rateLimiter) await rateLimiter.acquire();
    const url = `${String(adminUrl).replace(/\/+$/, '')}${path}`;
    const headers = {};
    // 有 body 才设 content-type（DELETE 无 body 时不设，避免部分服务端 400）
    if (body != null) headers['content-type'] = 'application/json';
    if (token) headers.authorization = `Bearer ${token}`;
    const started = Date.now();
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: body == null ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(requestTimeoutMs)
      });
      if (!res.ok) {
        if (metrics) metrics.inc('gateway_kong_request_errors_total', { status: String(res.status) });
        // DELETE 404 视为成功（8.5）
        if (method === 'DELETE' && res.status === 404) return { ok: true, notFound: true };
        const text = await res.text().catch(() => '');
        const err = new Error(`Kong ${method} ${path} 返回 ${res.status}: ${text.slice(0, 300)}`);
        err.status = res.status;
        err.body = text;
        throw err;
      }
      const text = await res.text();
      return { ok: true, data: text ? JSON.parse(text) : null };
    } finally {
      if (rateLimiter) rateLimiter.release();
      if (metrics) metrics.observe('gateway_sync_duration_ms', { action: method.toLowerCase() }, Date.now() - started);
    }
  }

  /** GET，404 返回 null（对账用；其他错误继续抛） */
  async function getOrNull(path) {
    try {
      const res = await request('GET', path);
      return res && res.data ? res.data : null;
    } catch (e) {
      if (e.status === 404) return null;
      throw e;
    }
  }

  /**
   * 列出 service 下已有插件，返回 name → { id, config } 映射。
   * Kong 3.x 对同一 service+name 重复 POST 会报 409；必须按名字查后 PATCH/DELETE。
   */
  async function listServicePlugins(service) {
    const res = await request('GET', `/services/${service}/plugins`);
    const rows = (res && res.data && Array.isArray(res.data.data)) ? res.data.data : [];
    const map = new Map();
    for (const p of rows) if (p && p.name) map.set(p.name, p);
    return map;
  }

  /** 创建/更新：Upstream → Targets → Service → Route → Plugins（8.5） */
  async function upsertRule(payload, instances) {
    const entities = translator.toKong(payload, instances);
    const { names } = entities;

    await request('PUT', `/upstreams/${names.upstream}`, entities.upstream);
    // Kong targets 只增不删：追加 weight（健康原值/不健康 0）
    for (const t of entities.targets) {
      await request('POST', `/upstreams/${names.upstream}/targets`, t);
    }
    await request('PUT', `/services/${names.service}`, entities.service);
    // 嵌套端点由 URL 确定归属，再带 service 引用会被 Kong 视为非法字段
    await request('PUT', `/services/${names.service}/routes/${names.route}`, withoutServiceRef(entities.route));

    // 插件按 name 去重（P1-6）：同一 service 下同名插件只存在一份
    const desired = desiredPluginsFor(payload, entities);
    const existing = await listServicePlugins(names.service);
    await syncPlugins(names.service, desired, existing);
    return entities;
  }

  /** 删除：Plugins → Route → Service → Upstream（8.5 逆序；targets 随 upstream 一并移除） */
  async function deleteRule(payload) {
    const order = translator.deleteOrder(payload);
    // 插件删除必须用 id：先列出该 service 下插件，按 Kong 名取出 id 再删（P1-5）
    const existing = await listServicePlugins(order.service);
    for (const pluginName of kongPluginNames(order.plugins)) {
      const found = existing.get(pluginName);
      if (found && found.id) {
        await request('DELETE', `/services/${order.service}/plugins/${found.id}`);
      }
    }
    await request('DELETE', `/routes/${order.route}`);
    await request('DELETE', `/services/${order.service}`);
    await request('DELETE', `/upstreams/${order.upstream}`);
    return order;
  }

  /** 实例注册：加入所有引用 serviceName 的规则 Upstream targets（权重按健康状态） */
  async function addInstance(serviceName, instance, ruleIds) {
    const target = translator.urlToTarget(instance.url);
    const weight = targetWeight(instance);
    for (const ruleId of ruleIds) {
      const names = translator.entityNames(ruleId);
      await request('POST', `/upstreams/${names.upstream}/targets`, { target, weight });
    }
  }

  /** 健康摘除/恢复：追加 weight=0 / 原 weight 到所有引用规则 */
  async function setInstanceWeight(serviceName, instance, weight, ruleIds) {
    const target = translator.urlToTarget(instance.url);
    for (const ruleId of ruleIds) {
      const names = translator.entityNames(ruleId);
      await request('POST', `/upstreams/${names.upstream}/targets`, { target, weight });
    }
  }

  /** 最终 failed 后的残留清理：按确定性命名逆序 GET/DELETE，404 忽略（8.5） */
  async function cleanupResidual(payload) {
    const order = translator.deleteOrder(payload);
    for (const path of [
      `/routes/${order.route}`,
      `/services/${order.service}`,
      `/upstreams/${order.upstream}`
    ]) {
      try {
        const res = await request('GET', path);
        if (res && res.ok) await request('DELETE', path);
      } catch (e) {
        if (e.status === 404) continue;
        throw e;
      }
    }
  }

  /**
   * 启动/全量对账（8.5）：逐规则只 GET 自己派生的名字，与 activePayload 比对，不符则修正。
   * 不仅校验"实体是否存在"，也校验关键字段是否被手工改过（path/methods/hosts/strip_path/
   * regex_priority、service host/protocol/retries、upstream algorithm/healthchecks），
   * 否则漏同步/误改只能靠删除重建才能自愈。
   * @param {Array} rules 生效规则行（含 activePayload，来自 repository.findActive）
   */
  async function reconcile(rules, instancesByService) {
    if (!adminUrl) return { checked: 0, fixed: 0 };
    let checked = 0;
    let fixed = 0;
    for (let i = 0; i < rules.length; i++) {
      if (i > 0 && i % 100 === 0 && reconcileCfg.batchPauseMs) {
        await sleep(reconcileCfg.batchPauseMs);
      }
      // 抖动按规则打散，防多副本同时开跑惊群（8.5）；不再给每条 Admin 请求加延迟
      if (reconcileCfg.jitterMs > 0) await sleep(Math.random() * reconcileCfg.jitterMs);

      const row = rules[i];
      if (!row || !row.activePayload) continue; // findActive 的行必然有 activePayload，此处只防脏数据
      const payload = { ...row.activePayload, id: row.id };
      const entities = translator.toKong(payload, instancesByService[payload.serviceName]);
      fixed += await reconcileRule(entities, desiredPluginsFor(payload, entities));
      checked++;
    }
    return { checked, fixed };
  }

  /** 单条规则对账：按 Upstream → Service → Route → Plugins 顺序比对并修正 */
  async function reconcileRule(entities, desiredPlugins) {
    const { names } = entities;
    let fixed = 0;

    // Upstream：存在性 + healthchecks 必须关闭 + algorithm
    const upstream = await getOrNull(`/upstreams/${names.upstream}`);
    if (!upstream) {
      await request('PUT', `/upstreams/${names.upstream}`, entities.upstream);
      // Upstream 被手工删除时 targets 一并消失，必须按当前实例池重放，否则规则没有任何后端
      for (const target of entities.targets) {
        await request('POST', `/upstreams/${names.upstream}/targets`, target);
      }
      fixed++;
    } else {
      // 探测权归本库：Kong 侧 healthchecks 有任一触发阈值 > 0 即视为被手工开启，需纠正。
      // Kong 3.x 不接受 active/passive=null，关闭态就是「全 0 阈值」，PUT 时省略该字段即可重置。
      const hcOpen = !healthchecksOff(upstream.healthchecks);
      const algoDrift = upstream.algorithm && upstream.algorithm !== entities.upstream.algorithm;
      if (hcOpen || algoDrift) {
        await request('PUT', `/upstreams/${names.upstream}`, entities.upstream);
        fixed++;
      }
    }

    // Service：host 必须指向本规则的 upstream，protocol/retries 与期望一致
    const service = await getOrNull(`/services/${names.service}`);
    if (!service) {
      await request('PUT', `/services/${names.service}`, entities.service);
      fixed++;
    } else if (serviceDrift(service, entities.service)) {
      await request('PUT', `/services/${names.service}`, entities.service);
      fixed++;
    }

    // Route：paths/methods/hosts/strip_path/regex_priority 任一漂移即重建
    const routePath = `/services/${names.service}/routes/${names.route}`;
    const route = await getOrNull(routePath);
    if (!route) {
      await request('PUT', routePath, withoutServiceRef(entities.route));
      fixed++;
    } else if (routeDrift(route, entities.route)) {
      await request('PUT', routePath, withoutServiceRef(entities.route));
      fixed++;
    }

    // Plugins：只比对"成员集合"（Kong 会回填默认配置，逐字段比对必然误判），
    // 成员有增删时按 name 幂等同步；配置漂移留给规则更新覆盖。
    const desired = desiredPlugins || entities.plugins;
    const existingPlugins = await listServicePlugins(names.service);
    const desiredNames = new Set(desired.filter((p) => p.enabled !== false).map((p) => p.name));
    const existingNames = new Set(existingPlugins.keys());
    const membershipDrift = desiredNames.size !== existingNames.size ||
      [...desiredNames].some((n) => !existingNames.has(n));
    if (membershipDrift) {
      await syncPlugins(names.service, desired, existingPlugins);
      fixed++;
    }

    return fixed;
  }

  /** 规则插件 → Kong 插件（name 映射 + enabled） */
  function desiredPluginsFor(payload, entities) {
    if (!pluginManager) return entities.plugins;
    return pluginManager.toKong((payload.plugins || []).map((p) => ({
      name: p.name, config: p.config, enabled: p.enabled
    })));
  }

  /**
   * 同步一个 service 下的插件集合：按 name 去重，enabled=false 删除，
   * 规则中已移除的插件同步删除（只动本 service 下、由本规则声明的插件）。
   */
  async function syncPlugins(serviceName, desired, existing) {
    const existingMap = existing || await listServicePlugins(serviceName);
    const desiredNames = new Set();
    for (const p of desired) {
      desiredNames.add(p.name);
      const found = existingMap.get(p.name);
      if (p.enabled === false) {
        if (found && found.id) await request('DELETE', `/services/${serviceName}/plugins/${found.id}`);
        continue;
      }
      if (found && found.id) {
        await request('PATCH', `/services/${serviceName}/plugins/${found.id}`, { config: p.config });
      } else {
        await request('POST', `/services/${serviceName}/plugins`, { name: p.name, config: p.config });
      }
    }
    for (const [name, row] of existingMap) {
      if (!desiredNames.has(name) && row.id) {
        await request('DELETE', `/services/${serviceName}/plugins/${row.id}`);
      }
    }
  }

  /** 规则里的插件名 → Kong 插件名（内置插件存在命名映射，如 rate-limit → rate-limiting） */
  function kongPluginNames(names) {
    if (!pluginManager) return names;
    return pluginManager.toKong(names.map((name) => ({ name }))).map((p) => p.name);
  }

  return { request, upsertRule, deleteRule, addInstance, setInstanceWeight, cleanupResidual, reconcile, enabled: !!adminUrl };
}

/** 嵌套端点（/services/:s/routes/:r）已由 URL 确定归属，body 再带 service 会被 Kong 拒绝 */
function withoutServiceRef(route) {
  const { service, ...rest } = route;
  return rest;
}

/** Service 关键字段漂移判定（Kong 未返回的字段不参与比较，避免误判） */
function serviceDrift(actual, expected) {
  if (actual.host && expected.host && actual.host !== expected.host) return true;
  if (actual.protocol && expected.protocol && actual.protocol !== expected.protocol) return true;
  if (expected.retries != null && actual.retries != null && actual.retries !== expected.retries) return true;
  return false;
}

/** Route 关键字段漂移判定（决定双入口是否命中同一批请求） */
function routeDrift(actual, expected) {
  if (!sameList(actual.paths, expected.paths)) return true;
  if (!sameList(actual.methods, expected.methods)) return true;
  if (!sameList(actual.hosts, expected.hosts)) return true;
  if (typeof expected.strip_path === 'boolean' && actual.strip_path !== expected.strip_path) return true;
  if (expected.regex_priority != null && actual.regex_priority != null && actual.regex_priority !== expected.regex_priority) return true;
  return false;
}

/** 无序比较（null 与 [] 等价） */
function sameList(a, b) {
  const norm = (v) => (Array.isArray(v) ? v.map(String).sort() : []);
  const x = norm(a);
  const y = norm(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/**
 * 限速器：令牌桶（控制 QPS）+ 独立并发信号量（控制 in-flight）。
 * P0-3 修复：原 waitSlot 把每个请求强制按 intervalMs 串行放行，concurrency 完全失效。
 * 令牌桶按 qps 速率补充、允许 burst=concurrency；并发由信号量单独约束，二者解耦。
 */
function createRateLimiter(qps, concurrency) {
  const limit = Math.max(1, concurrency || 1);
  const ratePerMs = qps > 0 ? qps / 1000 : 0;
  const capacity = Math.max(limit, qps > 0 ? Math.ceil(qps) : limit);
  let tokens = capacity;
  let lastRefill = Date.now();
  let active = 0;
  const chain = []; // 并发信号量等待队列

  function refill() {
    const now = Date.now();
    const dt = now - lastRefill;
    if (dt > 0 && ratePerMs > 0) {
      tokens = Math.min(capacity, tokens + dt * ratePerMs);
      lastRefill = now;
    }
  }

  async function waitToken() {
    if (ratePerMs <= 0) return; // qps<=0 表示不限速，仅保留并发信号量约束
    for (;;) {
      refill();
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      const waitMs = ratePerMs > 0 ? Math.ceil((1 - tokens) / ratePerMs) : 50;
      await sleep(Math.max(1, Math.min(waitMs, 1000)));
    }
  }

  async function acquire() {
    // 1) 并发信号量：超出 concurrency 才排队，不串行化放行节奏
    if (active >= limit) {
      await new Promise((resolve) => chain.push(resolve));
    } else {
      active++;
    }
    // 2) 令牌桶：只约束 QPS， bursts 由 capacity 允许
    try {
      await waitToken();
    } catch (e) {
      release();
      throw e;
    }
  }

  function release() {
    active = Math.max(0, active - 1);
    const next = chain.shift();
    if (next) {
      active++; // 交接名额给被唤醒者
      next();
    }
  }

  return { acquire, release };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

module.exports = { createKongSync, createRateLimiter };
