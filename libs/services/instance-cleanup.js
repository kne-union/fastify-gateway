'use strict';

/**
 * 实例清理（11.2）：仅当 serviceName 再无生效规则引用时软删实例。
 * 候选前提就是"无规则引用"，而 Kong target 挂在规则 upstream 下（规则删除即随之消失），
 * 故无需再摘 target；独立后台任务，不随删规则同步执行（避免误伤"规则重建中"）。
 */
function createInstanceCleanup({ config, instanceRepository, routeRepository, logger }) {
  let timer = null;
  // 宽限期（P1-11）：实例注册后若规则尚未建立，不能立刻被判为"无引用"而误删。
  // 用 ?? 而非 ||：graceMs=0（测试/立即清理）是合法配置，不能被默认值覆盖。
  const graceMs = config.instanceCleanup?.graceMs ?? 60000;
  const firstSeen = new Map(); // instanceId -> 首次发现无引用的时间

  async function cleanupOnce() {
    const activeRoutes = await routeRepository.findActive();
    const referenced = new Set(activeRoutes.map((r) => r.serviceName));
    const candidates = await instanceRepository.findCleanupCandidates(referenced);
    const now = Date.now();
    const candidateIds = new Set();
    let cleaned = 0;
    for (const inst of candidates) {
      candidateIds.add(inst.id);
      // 必须先熬过宽限期；期间规则一旦建立，条目会自动从 candidates 消失
      if (!firstSeen.has(inst.id)) {
        firstSeen.set(inst.id, now);
        continue;
      }
      if (now - firstSeen.get(inst.id) < graceMs) continue;

      // 竞态守卫：候选快照之后实例可能刚被重新注册（pendingAction=create）或正在下发，
      // 此时重新计时，避免删掉刚上线的实例；下一轮再判定。
      const fresh = await instanceRepository.findById(inst.id);
      if (!fresh) {
        firstSeen.delete(inst.id);
        continue;
      }
      if (fresh.pendingAction === 'create' || fresh.syncStatus === 'syncing') {
        firstSeen.set(inst.id, now);
        continue;
      }

      // 候选的判定前提是"该 serviceName 已无任何生效规则"，Kong 侧的 target 都挂在
      // 规则的 upstream 下（规则已删除即随之消失），因此这里只需本地软删，不必再摘 target。
      await instanceRepository.destroyAfterSync(inst.id);
      firstSeen.delete(inst.id);
      cleaned++;
      logger && logger.info && logger.info(`实例已清理 ${inst.serviceName}@${inst.url}`);
    }
    // 清理已重新被引用或已消失的候选记录
    for (const id of firstSeen.keys()) if (!candidateIds.has(id)) firstSeen.delete(id);
    // 广播一次，让各副本刷新实例指标（实例池本身按请求实时查库，不依赖缓存）
    if (cleaned > 0) await instanceRepository.bumpRevision('instance');
    return cleaned;
  }

  function start() {
    if (timer) return;
    const intervalMs = config.sync.reloadIntervalMs * 5;
    timer = setInterval(() => cleanupOnce().catch((e) => logger && logger.error && logger.error('实例清理异常', e)), intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { cleanupOnce, start, stop };
}

module.exports = { createInstanceCleanup };
