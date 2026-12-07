'use strict';

/**
 * 健康检查服务（第 6 节）：探测主体恒为本库，leader 独占探测，按实例判定，写 status。
 * 摘除/恢复：本地立即（写 status → revision 广播），Kong 异步下发 weight=0/原值（最终一致）。
 */
function createHealthService({ config, instanceRepository, routeRepository, leader, kongSync, logger }) {
  const hc = config.healthCheck;
  let timer = null;
  let inflight = null; // 一轮探测（P1-12：防重入；并发调用复用同一轮）
  // 每实例连续成功/失败计数（内存中，按实例 id）
  const counters = new Map();

  function counter(id) {
    if (!counters.has(id)) counters.set(id, { successes: 0, failures: 0 });
    return counters.get(id);
  }

  /** 探测单个实例的健康接口 */
  async function probe(instance) {
    const path = instance.healthPath || hc.path || '/health';
    const url = `${String(instance.url).replace(/\/+$/, '')}${path.startsWith('/') ? path : '/' + path}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(hc.timeoutMs) });
      // 必须消费/取消响应体：否则 undici 不会把连接还回连接池，长期探测会累积空闲连接直到耗尽
      if (res.body && typeof res.body.cancel === 'function') await res.body.cancel().catch(() => {});
      return res.ok;
    } catch (e) {
      return false;
    }
  }

  /**
   * 一轮探测：先抢 leader，只有 leader 探测并写 status。
   * 并发调用复用同一轮（原实现用布尔防重入，后到者拿到的是假"已完成"，
   * 测试/手动触发无法等待探测结果）。
   */
  function probeOnce() {
    if (inflight) return inflight;
    inflight = probeOnceInner().finally(() => { inflight = null; });
    return inflight;
  }

  async function probeOnceInner() {
    if (!leader) return;
    const isLeader = await leader.tryAcquire();
    if (!isLeader) return; // 非 leader 只读，不探测

    const instances = await instanceRepository.findActive();
    // 并发探测（默认 4）：串行时 100 个实例 × 3s 超时会远超探测间隔，导致永远追不上
    await mapLimit(instances, hc.concurrency || 4, (inst) => probeOne(inst));
    // 实例删除后回收计数，避免 Map 随实例 id 长期增长
    const alive = new Set(instances.map((i) => i.id));
    for (const id of counters.keys()) if (!alive.has(id)) counters.delete(id);
  }

  /** 探测单个实例并按阈值裁决状态 */
  async function probeOne(inst) {
    // 注销中（draining 或 pendingAction=delete）仍需探测：注销流程中断（进程崩溃）时
    // 状态会永久停在 draining/unhealthy，不探测就永远不会被摘除。但探测成功也绝不能
    // 把正在下线的实例复活成 healthy——否则 worker 下发 weight=0 之前它又回到健康池。
    // 注销完成后 worker 会物理软删该实例，因此这里"永不复活"不会造成永久不可用。
    const isDraining = inst.status === 'draining' || inst.pendingAction === 'delete';
    const ok = await probe(inst);
    const c = counter(inst.id);
    if (ok) {
      c.successes += 1;
      c.failures = 0;
    } else {
      c.failures += 1;
      c.successes = 0;
    }

    let nextStatus = null;
    if (!isDraining && inst.status !== 'healthy' && c.successes >= hc.healthyThreshold) {
      nextStatus = 'healthy';
    } else if (inst.status !== 'unhealthy' && c.failures >= hc.unhealthyThreshold) {
      nextStatus = 'unhealthy';
    }

    if (nextStatus) {
      c.successes = 0;
      c.failures = 0;
      await instanceRepository.setHealth(inst.id, nextStatus);
      // metrics 的 gateway_instances 由 revision 重载时按 service+status 计数，这里不重复写
      // Kong 侧异步下发 weight（最终一致）
      if (kongSync.enabled) {
        const rules = await routeRepository.findActiveByService(inst.serviceName);
        const ruleIds = rules.map((r) => r.id);
        const weight = nextStatus === 'healthy' ? (inst.weight || 100) : 0;
        try {
          await kongSync.setInstanceWeight(inst.serviceName, inst, weight, ruleIds);
        } catch (e) {
          logger && logger.warn && logger.warn(`Kong weight 下发失败 ${inst.id}`, e.message);
        }
      }
      logger && logger.info && logger.info(`实例 ${inst.serviceName}@${inst.url} 健康状态 → ${nextStatus}`);
    } else {
      await instanceRepository.setHealth(inst.id, inst.status); // 更新 lastCheckedAt
    }
  }

  /** draining：注销时先标记 draining，等待活跃请求归零，再 unhealthy 摘除 */
  async function drain(instanceId, activeCounter) {
    await instanceRepository.setDraining(instanceId);
    const deadline = Date.now() + hc.drainTimeoutMs;
    while (Date.now() < deadline) {
      if (!activeCounter || activeCounter(instanceId) === 0) break;
      await sleep(100);
    }
    await instanceRepository.setHealth(instanceId, 'unhealthy');
  }

  function start() {
    if (timer) return;
    timer = setInterval(() => probeOnce().catch((e) => logger && logger.error && logger.error('健康探测异常', e)), hc.intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
    if (leader) leader.release().catch(() => {});
  }

  return { probeOnce, probe, drain, start, stop, counters };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 限并发 map（探测/对账这类 IO 密集任务用） */
async function mapLimit(items, limit, fn) {
  const list = items || [];
  const size = Math.max(1, limit || 1);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(size, list.length) }, async () => {
    while (cursor < list.length) {
      const idx = cursor++;
      await fn(list[idx]);
    }
  });
  await Promise.all(workers);
}

module.exports = { createHealthService };
