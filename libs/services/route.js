'use strict';

const { validatePath } = require('../utils/path');

/**
 * 规则服务层：校验 + 两阶段提交编排。
 * 暴露 repository 供扩展点注入（getRouteRepository）。
 */
function createRouteService({ config, repository, onChanged, trySync, validateWeight, cleanupResidual }) {
  // syncMode='sync'：写库后主动同步等待首次下发结果（最多 syncWaitMs）；
  // 超时则转后台重试，controller 依据最新行状态决定 200/202。
  const syncMode = config.kong && config.kong.syncMode;
  const syncWaitMs = (config.sync && config.sync.syncWaitMs) || 5000;

  async function settle() {
    if (syncMode !== 'sync' || !trySync) return;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, syncWaitMs);
      if (timer.unref) timer.unref();
    });
    try {
      // 等待首次下发尝试完成（scanOnce 只做一次尝试，失败即退避转后台）
      await Promise.race([trySync(), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }
  /**
   * 规则列表。draft=true 返回草稿字段；includePending=true 时纳入 pending/failed
   * （P1-15：管理界面必须能看到待生效/同步失败的新建规则）。默认仍只列生效规则，
   * 保持既有调用方行为不变。
   */
  async function list({ draft = false, includePending = false } = {}) {
    const rows = includePending ? await repository.findAllRules() : await repository.findActive();
    return rows.map((r) => repository.present(r, draft));
  }

  async function get(id, { draft = false } = {}) {
    const row = await repository.findById(id);
    return repository.present(row, draft);
  }

  /** 新建/保存：校验 path 子集 → 校验加权槽位 → 写 desiredState → 返回状态 */
  async function save(data, id = null) {
    if (data.path != null) validatePath(data.path);
    // §9.2：weighted 规则在保存期拒绝权重溢出，不等到请求热路径（后者已做降级兜底）
    if (validateWeight && data.algorithm === 'weighted') {
      await validateWeight(data.serviceName);
    }
    const row = await repository.saveDesired(data, id);
    if (!row) return null;
    if (onChanged) await onChanged('route');
    await settle();
    // 重新读取（settle 可能已提交快照），controller 据此决定 200/202
    const fresh = await repository.findById(row.id);
    return repository.present(fresh || row, true);
  }

  async function remove(id) {
    const result = await repository.markDelete(id);
    if (!result) return null;
    if (result.physical) {
      // 未生效（activeVersion=0）即被删除：Kong 侧可能已写入部分实体（下发中途失败），
      // 按确定性命名补偿清理，避免留下孤儿实体。
      if (cleanupResidual) {
        try {
          await cleanupResidual(result.row);
        } catch (e) {
          /* 补偿失败不影响本地删除，下一次对账不覆盖孤儿，运维可手工清理 */
        }
      }
      return { id, physical: true };
    }
    if (onChanged) await onChanged('route');
    await settle();
    return { id, physical: false };
  }

  async function abandon(id, mode, operator, reason) {
    const row = await repository.abandon(id, mode, operator, reason);
    if (onChanged) await onChanged('route');
    return row ? repository.present(row, true) : null;
  }

  async function retrySync(id) {
    const row = await repository.retrySync(id);
    if (!row) return null;
    // 手动重试后立即收敛：直接同步执行一次 scanOnce（单一路径），
    // 不经过 onChanged 的 setImmediate，避免与之竞态。
    if (trySync) await trySync();
    const fresh = await repository.findById(id);
    return fresh ? repository.present(fresh, true) : repository.present(row, true);
  }

  async function syncStatus() {
    const rows = await repository.syncStatusList();
    return rows.map((r) => repository.present(r, true));
  }

  return { repository, list, get, save, remove, abandon, retrySync, syncStatus };
}

module.exports = { createRouteService };
