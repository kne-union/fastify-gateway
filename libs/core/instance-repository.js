'use strict';

const { Op, literal } = require('sequelize');
const { isUniqueError } = require('./route-repository');
const { Conflict } = require('../utils/errors');

/**
 * 服务实例 Repository —— 设计稿第 11.2 节。
 * 实例注册"本地优先、Kong 最终一致"：写库即 activeVersion>0 进入上游池；Kong 同步失败退避。
 */
function createInstanceRepository({ model, revisionModel, instanceId, onRevisionChanged }) {
  const M = model;
  const now = () => new Date();

  /** 生效视图：activeVersion>0 且未软删，可按 serviceName/status 过滤 */
  async function findActive({ serviceName, status } = {}) {
    const where = { activeVersion: { [Op.gt]: 0 } };
    if (serviceName) where.serviceName = serviceName;
    if (status) where.status = status;
    return M.findAll({ where });
  }

  /** 某服务健康实例（在池中且 healthy） */
  async function findHealthy(serviceName) {
    return findActive({ serviceName, status: 'healthy' });
  }

  /** 按 serviceName 找全部生效实例（同步到 Kong targets 用，含所有状态） */
  async function findActiveByService(serviceName) {
    return findActive({ serviceName });
  }

  async function findById(id) {
    return M.findByPk(id);
  }

  async function findByServiceUrl(serviceName, url) {
    return M.findOne({ where: { serviceName, url } });
  }

  /** 管理视图：按 serviceName 列全部未软删实例（含 pending/failed） */
  async function findAll({ serviceName } = {}) {
    const where = {};
    if (serviceName) where.serviceName = serviceName;
    return M.findAll({ where, order: [['createdAt', 'ASC']] });
  }

  /**
   * 注册/更新实例：写库 + 本地立即生效（activeVersion=1），标记 pending 待同步 Kong。
   * 重复注册（serviceName+url 已存在）→ 按字段差异更新 weight/healthPath/metadata。
   *
   * 健康状态归属（§决策22）：healthy/unhealthy 由健康探测统一裁决，注册不得覆盖。
   * - `unhealthy`：重复注册（心跳）不重置为 healthy，也不触发 Kong 同步，否则会绕过健康摘除
   *   把流量打回不健康实例；只有探测连续成功达阈值才由探测恢复。
   * - `draining`：仅由本实例注销流程设置，此时再次注册代表实例已重启上线，予以复活为 healthy。
   */
  async function register({ serviceName, url, weight = 100, healthPath = null, metadata = null, tenantId = null }) {
    let row = await findByServiceUrl(serviceName, url);
    if (row) {
      // 幂等（P1-10）：重复注册/心跳若无实质变化，不重置 pending、不触发 Kong 同步、不改健康状态。
      const nextHealthPath = healthPath || row.healthPath;
      const nextMetadata = metadata || row.metadata;
      const metaChanged = JSON.stringify(nextMetadata) !== JSON.stringify(row.metadata);
      // 正在注销（pendingAction=delete）或 draining 的记录再次注册 = 实例重启上线，需复活
      const reviving = row.pendingAction === 'delete' || row.status === 'draining';
      const substantive =
        row.weight !== weight ||
        row.healthPath !== nextHealthPath ||
        metaChanged ||
        row.activeVersion !== 1 ||
        reviving;
      if (!substantive) {
        return { row, created: false, unchanged: true };
      }
      // 健康状态由探测裁决：unhealthy 不在注册路径翻转为 healthy（除非该实例正在重启上线）
      const nextStatus = row.status === 'unhealthy' && !reviving ? 'unhealthy' : 'healthy';
      await row.update({
        weight,
        healthPath: nextHealthPath,
        metadata: nextMetadata,
        status: nextStatus,
        activeVersion: 1,
        pendingAction: 'create',
        syncStatus: 'pending',
        retryCount: 0,
        nextRetryAt: null,
        lastError: null
      });
      return { row, created: false, unchanged: false };
    }
    try {
      row = await M.create({
        serviceName,
        url,
        weight,
        healthPath,
        metadata,
        // 租户归属只在新建时写入（规范 Service 首参注入），重复注册不覆盖
        tenantId,
        status: 'healthy',
        activeVersion: 1,
        pendingAction: 'create',
        syncStatus: 'pending'
      });
      return { row, created: true };
    } catch (e) {
      if (isUniqueError(e)) throw new Conflict(`实例 ${serviceName}@${url} 已存在`);
      throw e;
    }
  }

  /**
   * 标记注销：pending(delete) → Kong 摘除成功后软删。
   * @param {object} [opts]
   * @param {boolean} [opts.allowPhysical=true] 无 Kong 时才允许"未下发即物理删除"，
   *   有 Kong 时即便本地仍是 pending(create) 也可能已部分写入 Kong，必须走 weight=0 摘除路径。
   */
  async function markUnregister(id, { allowPhysical = true } = {}) {
    const row = await M.findByPk(id);
    if (!row) return null;
    if (allowPhysical && row.syncStatus === 'pending' && row.pendingAction === 'create') {
      // 确认未注册到 Kong（无 Kong 部署），直接物理清理
      await row.destroy({ force: true });
      return { row, physical: true };
    }
    await row.update({
      pendingAction: 'delete',
      syncStatus: 'pending',
      retryCount: 0,
      nextRetryAt: null
    });
    return { row, physical: false };
  }

  /** 软删除（Kong 摘除成功后） */
  async function destroyAfterSync(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    await row.update({
      activeVersion: 0,
      pendingAction: null,
      syncStatus: 'synced',
      lockedBy: null,
      lockedAt: null
    });
    await row.destroy();
    return row;
  }

  /** 改权重：两入口重排（触发 desiredVersion 变化 + revision） */
  async function changeWeight(id, weight) {
    const row = await M.findByPk(id);
    if (!row) return null;
    await row.update({ weight, syncStatus: 'pending', pendingAction: 'update', retryCount: 0, nextRetryAt: null });
    return row;
  }

  /** 健康状态写入（由 leader 探测写）。仅状态真正变化时 bump revision 广播（P1-9）；
   *  同状态的探活只更新 lastCheckedAt，不广播，避免每轮每实例写放大。 */
  async function setHealth(id, status, checkedAt = now()) {
    const row = await M.findByPk(id);
    if (!row) return null;
    const changed = row.status !== status;
    if (!changed) {
      // 同状态：仅节流更新探活时间，不写 revision
      if (!row.lastCheckedAt || checkedAt - row.lastCheckedAt >= 1000) {
        await row.update({ lastCheckedAt: checkedAt });
      }
      return row;
    }
    await row.update({ status, lastCheckedAt: checkedAt });
    await bumpRevision('instance');
    return row;
  }

  /** draining：注销过渡态 */
  async function setDraining(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    await row.update({ status: 'draining' });
    return row;
  }

  /** CAS 抢占：条件整体下推到单条 UPDATE WHERE + version 递增，杜绝多副本双抢 */
  async function claim(id, syncTimeoutMs) {
    const cutoff = new Date(Date.now() - syncTimeoutMs);
    const [count] = await M.update(
      {
        syncStatus: 'syncing',
        lockedBy: instanceId,
        lockedAt: now(),
        version: literal('version + 1')
      },
      {
        where: {
          id,
          [Op.or]: [
            { syncStatus: 'pending', nextRetryAt: { [Op.or]: [null, { [Op.lte]: now() }] } },
            { syncStatus: 'syncing', lockedAt: { [Op.lt]: cutoff } }
          ]
        }
      }
    );
    return count > 0 ? M.findByPk(id) : null;
  }

  async function findSyncable(limit, syncTimeoutMs) {
    const cutoff = new Date(Date.now() - syncTimeoutMs);
    return M.findAll({
      where: {
        [Op.or]: [
          { syncStatus: 'pending', nextRetryAt: { [Op.or]: [null, { [Op.lte]: now() }] } },
          { syncStatus: 'syncing', lockedAt: { [Op.lt]: cutoff } }
        ]
      },
      order: [literal('next_retry_at IS NULL DESC, next_retry_at ASC')],
      limit
    });
  }

  async function commitSync(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    if (row.pendingAction === 'delete') {
      await destroyAfterSync(id);
    } else {
      await row.update({
        pendingAction: null,
        syncStatus: 'synced',
        retryCount: 0,
        lastError: null,
        nextRetryAt: null,
        lockedBy: null,
        lockedAt: null
      });
    }
    await bumpRevision('instance');
    return row;
  }

  async function markFailed(id, error, backoffMs, maxRetries) {
    const row = await M.findByPk(id);
    if (!row) return null;
    const retryCount = row.retryCount + 1;
    const failed = retryCount >= maxRetries;
    await row.update({
      retryCount,
      syncStatus: failed ? 'failed' : 'pending',
      lastError: String(error && error.message ? error.message : error),
      lockedBy: null,
      lockedAt: null,
      nextRetryAt: failed ? null : new Date(Date.now() + backoffMs)
    });
    return { row, failed };
  }

  async function retrySync(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    // 与规则侧一致：pendingAction 可能被 convergeToLocal 清空，补一个有效意图，
    // 否则 syncInstance 会落到"按 create 追加 target"分支，语义不明确。
    const pendingAction = row.pendingAction || (row.activeVersion > 0 ? 'update' : 'create');
    await row.update({
      pendingAction,
      retryCount: 0,
      syncStatus: 'pending',
      nextRetryAt: null,
      lastError: null,
      lockedBy: null,
      lockedAt: null
    });
    return row;
  }

  /**
   * 模式切换收敛（§8.7.2）：无 Kong 时把存量 pending/failed/超时 syncing 直接落定。
   * 删除意图必须真正摘除（activeVersion=0 + 软删），否则切换后实例会永久留在上游池。
   */
  async function convergeToLocal() {
    const rows = await M.findAll({
      where: { syncStatus: { [Op.in]: ['pending', 'failed', 'syncing'] } }
    });
    for (const row of rows) {
      if (row.pendingAction === 'delete') {
        await destroyAfterSync(row.id);
      } else {
        await row.update({
          pendingAction: null,
          syncStatus: 'synced',
          retryCount: 0,
          lastError: null,
          nextRetryAt: null,
          lockedBy: null,
          lockedAt: null
        });
      }
    }
    if (rows.length) await bumpRevision('instance');
    return rows.length;
  }

  async function syncStatusList() {
    return M.findAll({ where: { syncStatus: { [Op.ne]: 'synced' } }, order: [['updatedAt', 'ASC']] });
  }

  /**
   * 实例清理候选：serviceName 再无任何生效规则引用（11.2）。
   * @param {Set<string}> referencedServices 当前有生效规则的 serviceName 集合
   */
  async function findCleanupCandidates(referencedServices) {
    const all = await M.findAll();
    return all.filter((r) => !referencedServices.has(r.serviceName));
  }

  /** 递增 revision（无事务；行缺失时事务外补建，避免 PG 唯一冲突污染外层事务） */
  async function bumpRevision(key) {
    if (!revisionModel) return 0;
    let row = await revisionModel.findOne({ where: { revisionKey: key } });
    if (!row) {
      await ensureRevisionRow(key);
      row = await revisionModel.findOne({ where: { revisionKey: key } });
    }
    if (!row) return 0;
    await row.increment('revision');
    notifyRevision(key);
    return Number(row.revision) + 1; // BIGINT 在 PG 下为字符串，显式转数字
  }

  /** 幂等补建 revision 行（唯一冲突吞掉） */
  async function ensureRevisionRow(key) {
    try {
      await revisionModel.create({ revisionKey: key, revision: 1 });
      return 1;
    } catch (e) {
      if (!isUniqueError(e)) throw e;
      return 0;
    }
  }

  /** 宿主可注入推送通道替代轮询（设计稿 §8.9：接口不变） */
  function notifyRevision(key) {
    if (!onRevisionChanged) return;
    try {
      onRevisionChanged(key);
    } catch (e) {
      /* 宿主回调异常不阻断提交 */
    }
  }

  async function currentRevision(key) {
    if (!revisionModel) return 0;
    const row = await revisionModel.findOne({ where: { revisionKey: key } });
    // BIGINT 在 PG 下是字符串：转 Number 保证 `remote > local` 是数值比较而非字典序
    return row ? Number(row.revision) : 0;
  }

  return {
    model: M,
    findActive,
    findHealthy,
    findActiveByService,
    findAll,
    findById,
    findByServiceUrl,
    register,
    markUnregister,
    destroyAfterSync,
    changeWeight,
    setHealth,
    setDraining,
    claim,
    findSyncable,
    commitSync,
    markFailed,
    retrySync,
    convergeToLocal,
    syncStatusList,
    findCleanupCandidates,
    bumpRevision,
    ensureRevisionRow,
    currentRevision
  };
}

module.exports = { createInstanceRepository };
