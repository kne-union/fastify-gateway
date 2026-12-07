'use strict';

/**
 * 实例服务层：注册/注销/改权重编排，本地优先 + Kong 最终一致。
 */
function createInstanceService({ repository, onChanged, onBeforeUnregister, hasKong }) {
  async function register(data) {
    if (!data || !data.serviceName || !data.url) {
      const err = new Error('serviceName 与 url 必填');
      err.statusCode = 400;
      throw err;
    }
    // weight 允许缺省（默认 100）；显式 null 会被 DB 拒绝，这里统一归一
    const result = await repository.register({ ...data, weight: data.weight == null ? 100 : data.weight });
    if (onChanged) await onChanged('instance');
    return present(result.row);
  }

  async function unregister(id) {
    // P1-13：注销前先 draining —— 等已有请求处理完再摘除（优雅下线）
    if (onBeforeUnregister) {
      try {
        await onBeforeUnregister(id);
      } catch (e) {
        /* draining 不阻断注销 */
      }
    }
    // 有 Kong 时不允许"未下发即物理删除"：本地 pending 不代表 Kong 侧没有残留 target
    const allowPhysical = !(hasKong && hasKong());
    const result = await repository.markUnregister(id, { allowPhysical });
    if (!result) return null;
    if (onChanged) await onChanged('instance');
    return { id, physical: result.physical };
  }

  async function changeWeight(id, weight) {
    const row = await repository.changeWeight(id, weight);
    if (onChanged) await onChanged('instance');
    return row ? present(row) : null;
  }

  async function list(serviceName) {
    const rows = await repository.findAll({ serviceName });
    return rows.map(present);
  }

  async function healthy(serviceName) {
    const rows = await repository.findHealthy(serviceName);
    return rows.map(present);
  }

  function present(row) {
    if (!row) return null;
    return {
      id: row.id,
      serviceName: row.serviceName,
      url: row.url,
      weight: row.weight,
      status: row.status,
      healthPath: row.healthPath,
      metadata: row.metadata,
      activeVersion: row.activeVersion,
      pendingAction: row.pendingAction,
      syncStatus: row.syncStatus,
      lastCheckedAt: row.lastCheckedAt,
      version: row.version
    };
  }

  return { repository, register, unregister, changeWeight, list, healthy, present };
}

module.exports = { createInstanceService };
