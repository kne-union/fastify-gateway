'use strict';

const { backoff } = require('../utils/backoff');
const { groupByService } = require('../utils/collections');
const { targetWeight } = require('../core/translator');

/**
 * 同步 worker（第 8 节）：扫描 pending/超时 syncing → CAS 抢占 → 调 Kong → 提交快照/退避/failed。
 * 无 Kong 时同一套队列只做本地提交（不发 Admin API），因此 worker 照常启动，
 * 兼作"变更触发失败（DB 抖动等）"的自愈兜底；对账定时器仅在启用 Kong 时创建。
 */
function createSyncWorker({ config, routeRepository, instanceRepository, kongSync, metrics, logger, onSyncFailed }) {
  const syncCfg = config.sync;
  const reconcileCfg = config.reconcile || {};
  let timer = null;
  let reconcileTimer = null;
  let inflight = null; // 当前扫描轮次（coalescing 用）
  let pendingRescan = false;
  let reconcileInflight = null; // 当前对账轮次（coalescing 用）

  /**
   * 扫描一轮待同步队列。
   * 关键：running 时不能直接 return 丢弃（决策 #18 立即生效）——原实现若一轮扫描未结束，
   * 之后触发的变更（如应用启动"注册实例 + 建规则"并发）会被静默吞掉；有 Kong 时靠 1s 定时兜底，
   * 无 Kong（proxy-only）时只靠变更触发，被丢弃的变更将永久停在 pending。
   * 改为 coalescing：running 时置 pendingRescan 并返回在途 promise，本轮结束后补跑一轮。
   * 返回在途 promise 让调用方（onChanged → revision.poll）能等到真正收敛完成，而不是提前刷新路由表。
   */
  function scanOnce() {
    if (inflight) {
      pendingRescan = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        do {
          pendingRescan = false;
          await processQueue(routeRepository, 'route', syncRule);
          await processQueue(instanceRepository, 'instance', syncInstance);
        } while (pendingRescan);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  /**
   * 对账：独立低频定时任务（P0-2）。
   * 不再挂在 scanOnce 尾部——原实现每次 worker 扫描（默认 1s）都触发全量对账，
   * 1000 条规则的一轮对账需数分钟，会永远追不上且饿死业务同步、打满 Kong Admin。
   * 并发调用复用同一轮（返回在途 promise）：原实现在 reconciling 时直接返回 {skipped:true}，
   * 调用方（POST /sync、定时器、测试）拿到的是假"已完成"，既无法判断修复是否落地，也无法串行化。
   */
  function reconcileOnce() {
    if (!kongSync.enabled) return Promise.resolve({ checked: 0, fixed: 0, skipped: true });
    if (reconcileInflight) return reconcileInflight;
    reconcileInflight = runReconcile().finally(() => {
      reconcileInflight = null;
    });
    return reconcileInflight;
  }

  async function runReconcile() {
    try {
      const rules = await routeRepository.findActive();
      const instances = await instanceRepository.findActive();
      const result = await kongSync.reconcile(rules, groupByService(instances));
      if (metrics) metrics.inc('gateway_reconcile_total', { result: 'ok' });
      return result;
    } catch (e) {
      if (metrics) metrics.inc('gateway_reconcile_total', { result: 'error' });
      logger && logger.warn && logger.warn('对账失败', e);
      return { checked: 0, fixed: 0, error: e.message };
    }
  }

  async function processQueue(repo, kind, handler) {
    const rows = await repo.findSyncable(50, syncCfg.syncTimeoutMs);
    for (const row of rows) {
      const claimed = await repo.claim(row.id, syncCfg.syncTimeoutMs);
      if (!claimed) continue; // 被其他副本抢走
      try {
        await handler(claimed);
        if (metrics) metrics.inc('gateway_sync_total', { action: claimed.pendingAction || 'sync', result: 'success' });
      } catch (e) {
        if (metrics) metrics.inc('gateway_sync_total', { action: claimed.pendingAction || 'sync', result: 'retry' });
        const delay = backoff(claimed.retryCount + 1, syncCfg);
        const result = await repo.markFailed(claimed.id, e, delay, syncCfg.maxRetries);
        if (result && result.failed) {
          // 最终失败：清理残留 + 告警
          try {
            // 残留清理按确定性命名删除，必须带系统 id，否则 deleteOrder 派生出 fgw-undefined。
            if (kind === 'route' && claimed.desiredState) {
              await kongSync.cleanupResidual({ ...claimed.desiredState, id: claimed.id });
            }
          } catch (cleanErr) {
            logger && logger.warn && logger.warn('残留清理失败', cleanErr);
          }
          if (onSyncFailed) {
            try {
              await onSyncFailed(claimed, e);
            } catch (_) {
              /* 宿主回调不阻断 */
            }
          }
          logger && logger.error && logger.error(`同步最终失败 ${kind}:${claimed.id}`, e.message);
        }
      }
    }
  }

  /** 同步一条规则 */
  async function syncRule(row) {
    const action = row.pendingAction;
    const payload = row.desiredState;
    if (!action) {
      // 防御历史脏数据：有未提交的 desiredState 就补提交，否则直接释放锁，避免卡在 syncing 30s
      if (payload && row.desiredVersion > row.activeVersion) {
        await routeRepository.commitActive(row.id, row.desiredVersion);
      } else {
        await routeRepository.markSynced(row.id);
      }
      return;
    }
    if (!payload && !row.activePayload) {
      // 脏数据（desiredState 被清空但 pendingAction 还在）：明确失败，避免用 {id} 生成幽灵实体
      throw new Error(`规则 ${row.id} 缺少 desiredState / activePayload，无法下发`);
    }
    if (kongSync.enabled) {
      // desiredState 存的是请求体，不含 id；Kong 实体名由 ruleId 派生，此处注入
      const fullPayload = { ...(payload || row.activePayload), id: row.id };
      if (action === 'delete') {
        await kongSync.deleteRule(fullPayload);
      } else {
        const instances = await instanceRepository.findActiveByService(fullPayload.serviceName);
        await kongSync.upsertRule(fullPayload, instances);
      }
    }
    // 无 Kong：快速通道，直接提交
    await routeRepository.commitActive(row.id, row.desiredVersion);
  }

  /** 同步一条实例 */
  async function syncInstance(row) {
    const action = row.pendingAction;
    if (kongSync.enabled) {
      const rules = await routeRepository.findActiveByService(row.serviceName);
      const ruleIds = rules.map(r => r.id);
      if (action === 'delete') {
        await kongSync.setInstanceWeight(row.serviceName, row, 0, ruleIds);
      } else if (action === 'update') {
        // 权重裁决必须和健康探测/addInstance 同口径：不健康实例改成非零权重
        // 会把已摘除的死实例重新加回 Kong，且探测因状态未变不会再下发 0 纠正。
        await kongSync.setInstanceWeight(row.serviceName, row, targetWeight(row), ruleIds);
      } else {
        await kongSync.addInstance(row.serviceName, row, ruleIds);
      }
    }
    await instanceRepository.commitSync(row.id);
  }

  function start() {
    if (!timer) {
      timer = setInterval(() => scanOnce().catch(e => logger && logger.error && logger.error('worker 扫描异常', e)), syncCfg.workerIntervalMs);
      if (timer.unref) timer.unref();
    }
    // 对账独立定时器：仅在启用 Kong 时创建，默认 5 分钟一轮，远大于业务同步间隔
    if (kongSync.enabled && !reconcileTimer) {
      const intervalMs = reconcileCfg.intervalMs || 300000;
      reconcileTimer = setInterval(() => reconcileOnce().catch(e => logger && logger.error && logger.error('对账定时异常', e)), intervalMs);
      if (reconcileTimer.unref) reconcileTimer.unref();
    }
  }

  function stop() {
    if (timer) clearInterval(timer);
    if (reconcileTimer) clearInterval(reconcileTimer);
    timer = null;
    reconcileTimer = null;
  }

  return { scanOnce, reconcileOnce, start, stop, syncRule, syncInstance };
}

module.exports = { createSyncWorker };
