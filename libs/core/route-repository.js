'use strict';

const { Op, literal } = require('sequelize');
const { versionConflict, pathConflict } = require('../utils/errors');
const { normalizeRulePath } = require('../utils/path');

/**
 * 转发规则 Repository。所有写操作走 Sequelize，兼容 PostgreSQL（生产）与 sqlite（测试）。
 * 关键语义（设计稿第 8 节）：
 *  - 生效视图 = deletedAt IS NULL AND activeVersion > 0，不过滤 syncStatus
 *  - 变更写 desiredState/desiredVersion，不动 activeVersion（两阶段提交阶段①）
 *  - 提交快照时校验 desiredVersion 未变（8.3.1），同事务递增 revision（8.9）
 */
function createRouteRepository({ model, revisionModel, instanceId, onRevisionChanged }) {
  const M = model;
  const now = () => new Date();

  /** 生效视图：activeVersion > 0（paranoid 自动排除软删） */
  async function findActive() {
    return M.findAll({ where: { activeVersion: { [Op.gt]: 0 } }, raw: false });
  }

  /** 按 serviceName 找生效规则（实例变更时批量同步） */
  async function findActiveByService(serviceName) {
    return M.findAll({ where: { serviceName, activeVersion: { [Op.gt]: 0 } } });
  }

  /** 全部未软删规则（含 pending/failed，管理视图用；paranoid 自动排除软删） */
  async function findAllRules() {
    return M.findAll({ order: [['createdAt', 'ASC']] });
  }

  async function findById(id) {
    return M.findByPk(id);
  }

  /**
   * 纯业务定义（RouteDefinition）——与 create/update 的入参结构一致。
   * 供 draft 视图与删除叠加共用，避免把展示字段（syncStatus/version 等）写进 desiredState。
   */
  function definitionOf(row) {
    if (!row) return null;
    return { id: row.id, ...normalizeDefinition(row) };
  }

  /** 默认返回生效值（activePayload），draft=true 返回草稿业务字段 */
  function present(row, draft = false) {
    if (!row) return null;
    const base = {
      id: row.id,
      name: row.name,
      syncStatus: row.syncStatus,
      pendingAction: row.pendingAction,
      activeVersion: row.activeVersion,
      desiredVersion: row.desiredVersion,
      hasPendingChange: row.desiredVersion > row.activeVersion,
      version: row.version,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt
    };
    if (draft) {
      // 草稿视图：列上保存的是"最新意图"（可能尚未生效）
      return { ...base, ...definitionOf(row) };
    }
    // 生效视图：名称等摘要字段也必须来自生效快照，避免"名字是新的、payload 是旧的"这种混合态
    return { ...base, name: (row.activePayload && row.activePayload.name) || row.name, payload: row.activePayload };
  }

  /**
   * 阶段①：新建或保存规则 → 写 desiredState + pending，不动 activeVersion。
   * @param {object} data RouteDefinition（含 version）
   * @param {string|null} id 已有规则 id（新建为 null）
   */
  async function saveDesired(data, id = null) {
    let row;
    if (id) {
      row = await M.findByPk(id);
      if (!row) return null;
      if (data.version != null && data.version !== row.version) {
        throw versionConflict(id, data.version, row.version);
      }
      // 变更叠加（8.3.1）：activeVersion==0 时 update 仍保持 create
      const pendingAction = row.activeVersion === 0 ? 'create' : 'update';
      const expectedVersion = data.version != null ? data.version : row.version;
      const nextDesiredVersion = row.desiredVersion + 1;
      const patch = { ...buildDesiredPatch(data, nextDesiredVersion, pendingAction), version: expectedVersion + 1 };
      // 真正的乐观锁：版本条件放进 UPDATE WHERE（CAS），而不是只读时比较。
      // 否则 read→update 之间被别的写改掉会静默覆盖（lost update）。
      try {
        const [count] = await M.update(patch, { where: { id, version: expectedVersion } });
        if (!count) {
          const fresh = await M.findByPk(id);
          if (!fresh) return null;
          throw versionConflict(id, expectedVersion, fresh.version);
        }
      } catch (e) {
        if (isUniqueError(e)) {
          const conflict = await M.findOne({ where: { path: patch.path, id: { [Op.ne]: id } } });
          throw pathConflict(patch.path, conflict ? conflict.id : 'unknown');
        }
        throw e;
      }
      return M.findByPk(id);
    }
    // 新建
    const patch = buildDesiredPatch(data, 1, 'create');
    // 租户归属只在新建时写入列（规范 Service 首参注入），更新时不可修改（omit 过滤）
    if (data.tenantId != null) patch.tenantId = data.tenantId;
    try {
      row = await M.create(patch);
    } catch (e) {
      if (isUniqueError(e)) throw pathConflict(data.path, 'unknown');
      throw e;
    }
    return row;
  }

  function buildDesiredPatch(data, desiredVersion, pendingAction) {
    const def = normalizeDefinition(data);
    return {
      ...def,
      desiredVersion,
      // desiredState 与列保持同构（含默认值），提交快照时可直接作为 activePayload
      desiredState: { ...def },
      pendingAction,
      syncStatus: 'pending',
      retryCount: 0,
      nextRetryAt: null,
      lastError: null
    };
  }

  /** 入参归一化：补齐列默认值，保证 desiredState / activePayload 形状稳定 */
  function normalizeDefinition(data) {
    return {
      name: data.name,
      // 统一归一化（去尾斜杠/折叠重复斜杠）：否则 '/user/' 与 '/user' 会被当成两条规则，
      // 且 Kong 精确正则与 proxy 的归一化匹配语义分裂。
      path: normalizeRulePath(data.path),
      methods: data.methods || null,
      hosts: data.hosts || null,
      headers: data.headers || null,
      stripPath: data.stripPath !== false,
      regexPriority: data.regexPriority || 0,
      protocol: data.protocol || 'http',
      timeout: data.timeout || null,
      retries: data.retries || 0,
      serviceName: data.serviceName,
      algorithm: data.algorithm || 'round-robin',
      healthCheck: data.healthCheck || null,
      fallbackTargets: data.fallbackTargets || null,
      plugins: data.plugins || null
    };
  }

  /** 标记删除（两阶段）：activeVersion>0 走 delete 同步，==0 直接物理清理 */
  async function markDelete(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    if (row.activeVersion === 0) {
      // create 未确认 → 直接清理（Kong 残留由 8.5 按名字清理）
      await row.destroy({ force: true });
      return { row, physical: true };
    }
    await row.update({
      version: literal('version + 1'),
      pendingAction: 'delete',
      desiredVersion: row.desiredVersion + 1,
      // 与 create/update 的 desiredState 保持同构（纯 RouteDefinition，含 id/plugins），
      // 不用 present(row,true)——那会混入 syncStatus/version 等展示字段，脆弱且误导。
      desiredState: definitionOf(row),
      syncStatus: 'pending',
      retryCount: 0,
      nextRetryAt: null
    });
    return { row, physical: false };
  }

  /**
   * CAS 抢占（8.6）：pending → syncing + lockedBy/lockedAt。
   * 关键：把「可抢占条件」整体放进单条 UPDATE 的 WHERE，并同时递增 version。
   * 两个副本并发 UPDATE 时，DB 行锁保证只有一个 count>0（真正 CAS），杜绝双抢。
   * 锁超时接管：syncing 且 lockedAt 超时也可抢占。
   */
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

  /** worker 扫描待同步任务（pending 到点 + 超时 syncing） */
  async function findSyncable(limit, syncTimeoutMs) {
    const cutoff = new Date(Date.now() - syncTimeoutMs);
    return M.findAll({
      where: {
        [Op.or]: [
          { syncStatus: 'pending', nextRetryAt: { [Op.or]: [null, { [Op.lte]: now() }] } },
          { syncStatus: 'syncing', lockedAt: { [Op.lt]: cutoff } }
        ]
      },
      order: [
        // PG 的 ASC 默认 NULLS LAST（SQLite 相反），显式把"新入队（next_retry_at 为空）"
        // 排到最前，避免积压时新任务被到期重试任务饿死（§8.6 ORDER BY ... NULLS FIRST）
        literal('next_retry_at IS NULL DESC, next_retry_at ASC')
      ],
      limit
    });
  }

  /** 阶段③：提交生效快照，校验 desiredVersion 未变（8.3.1），同事务递增 revision（8.9） */
  async function commitActive(id, expectedDesiredVersion, { transaction } = {}) {
    const tx = transaction || (M.sequelize.transaction ? await M.sequelize.transaction() : null);
    try {
      const row = await M.findByPk(id, { transaction: tx });
      if (!row) {
        if (tx && !transaction) await tx.rollback();
        return { stale: true, row: null };
      }
      if (row.desiredVersion !== expectedDesiredVersion) {
        // 变更叠加：本次下发结果作废。立即回 pending 并释放锁，让下一轮按最新
        // desiredState 重发；否则记录会卡在 syncing 直到锁超时（默认 30s）。
        await row.update({ syncStatus: 'pending', lockedBy: null, lockedAt: null }, { transaction: tx });
        if (tx && !transaction) await tx.commit();
        return { stale: true, row };
      }
      const isDelete = row.pendingAction === 'delete';
      const patch = {
        version: literal('version + 1'),
        activeVersion: isDelete ? 0 : row.desiredVersion,
        // 生效快照必须带系统 id：Kong 实体名 fgw-<ruleId> 由此派生。
        // 对账/导出/reload 都读 activePayload，缺 id 会生成 fgw-undefined 幽灵实体。
        activePayload: isDelete ? null : { ...(row.desiredState || {}), id: row.id },
        pendingAction: null,
        syncStatus: 'synced',
        retryCount: 0,
        lastError: null,
        nextRetryAt: null,
        lockedBy: null,
        lockedAt: null
      };
      await row.update(patch, { transaction: tx });
      if (isDelete) await row.destroy({ transaction: tx });
      await bumpRevision('route', tx);
      if (tx && !transaction) await tx.commit();
      return { stale: false, row };
    } catch (e) {
      if (tx && !transaction) await tx.rollback();
      throw e;
    }
  }

  /** 同步失败：退避或转 failed */
  async function markFailed(id, error, backoffMs, maxRetries) {
    const row = await M.findByPk(id);
    if (!row) return null;
    const retryCount = row.retryCount + 1;
    if (retryCount >= maxRetries) {
      await row.update({
        retryCount,
        syncStatus: 'failed',
        lastError: String(error && error.message ? error.message : error),
        lockedBy: null,
        lockedAt: null,
        nextRetryAt: null
      });
      return { row, failed: true };
    }
    await row.update({
      retryCount,
      syncStatus: 'pending',
      lastError: String(error && error.message ? error.message : error),
      lockedBy: null,
      lockedAt: null,
      nextRetryAt: new Date(Date.now() + backoffMs)
    });
    return { row, failed: false };
  }

  /** abandon 逃生（8.7.1） */
  async function abandon(id, mode, operator, reason) {
    const row = await M.findByPk(id);
    if (!row) return null;
    const audit = { abandonedBy: operator, abandonedAt: now(), abandonReason: reason || null };
    if (mode === 'keep') {
      // 放弃同步意图，保留生效快照
      await row.update({
        ...audit,
        desiredState: null,
        desiredVersion: row.activeVersion,
        pendingAction: null,
        syncStatus: 'abandoned',
        lastError: null,
        lockedBy: null,
        lockedAt: null
      });
    } else if (mode === 'force-local') {
      // 强制按本地意图落地：activeVersion=0 + 软删
      await row.update({
        ...audit,
        activeVersion: 0,
        activePayload: null,
        pendingAction: null,
        syncStatus: 'abandoned',
        lockedBy: null,
        lockedAt: null
      });
      await row.destroy();
      await bumpRevision('route');
    } else {
      throw new Error(`未知的 abandon mode: ${mode}`);
    }
    return row;
  }

  /** 手动重试：重置 retryCount，回 pending */
  async function retrySync(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    // pendingAction 可能被模式切换收敛（convergeToLocal）清空为 null，此时 syncRule 的
    // `if (!action) return` 会跳过下发，导致重试后卡在 syncing。补一个有效 action 兜底：
    // 有生效快照视为 update，否则视为 create（两者都走 upsertRule，语义一致）。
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

  /** 无待办任务时释放锁（防御历史脏数据：停在 pending/syncing 但 pendingAction 为空） */
  async function markSynced(id) {
    const row = await M.findByPk(id);
    if (!row) return null;
    await row.update({ syncStatus: 'synced', pendingAction: null, lockedBy: null, lockedAt: null });
    return row;
  }

  /** 模式切换收敛（8.7.2）：无 Kong 时把存量 pending/failed 直接提交 */
  async function convergeToLocal() {
    const rows = await M.findAll({
      where: { syncStatus: { [Op.in]: ['pending', 'failed', 'syncing'] } }
    });
    for (const row of rows) {
      const isDelete = row.pendingAction === 'delete';
      await row.update({
        activeVersion: isDelete ? 0 : row.desiredVersion,
        activePayload: isDelete ? null : { ...(row.desiredState || {}), id: row.id },
        pendingAction: null,
        syncStatus: 'synced',
        retryCount: 0,
        lastError: null,
        lockedBy: null,
        lockedAt: null
      });
      if (isDelete) await row.destroy();
    }
    if (rows.length) await bumpRevision('route');
    return rows.length;
  }

  async function syncStatusList() {
    return M.findAll({
      where: { syncStatus: { [Op.ne]: 'synced' } },
      order: [['updatedAt', 'ASC']]
    });
  }

  /**
   * 递增 revision（同事务）。
   * 关键：首建不能放在调用方事务里「插入失败再重查」——PostgreSQL 事务内唯一冲突会让
   * 整个事务进入 aborted 状态，后续查询全部报错。因此行缺失时先**在事务外**补建，
   * 再回到（仍存活的）事务里做 increment。
   */
  async function bumpRevision(key, transaction) {
    if (!revisionModel) return 0;
    let row = await revisionModel.findOne({ where: { revisionKey: key }, transaction });
    if (!row) {
      await ensureRevisionRow(key);
      row = await revisionModel.findOne({ where: { revisionKey: key }, transaction });
    }
    if (!row) return 0;
    await row.increment('revision', { transaction });
    // 推送必须等事务真正 commit 之后：commitActive 是在事务内递增 revision 的，
    // 若在 commit 前通知订阅者，对方读到的是旧 revision（PostgreSQL 下尤其明显），
    // 会误判"无变更"而跳过重建。afterCommit 同时保证回滚时不推送。
    if (transaction && typeof transaction.afterCommit === 'function') {
      transaction.afterCommit(() => notifyRevision(key));
    } else {
      notifyRevision(key);
    }
    // BIGINT 在 PostgreSQL 下会被驱动返回字符串，必须显式转数字，否则
    // `'10' > '9'` 这类比较会按字典序出错（跨副本 revision 判定失效）
    return Number(row.revision) + 1;
  }

  /** 幂等补建 revision 行（事务外调用，唯一冲突吞掉即可） */
  async function ensureRevisionRow(key) {
    try {
      await revisionModel.create({ revisionKey: key, revision: 1 });
      return 1;
    } catch (e) {
      if (!isUniqueError(e)) throw e;
      return 0;
    }
  }

  /** 宿主可注入推送通道替代轮询（设计稿 §8.9：接口不变），失败不影响主流程 */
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
    findActiveByService,
    findAllRules,
    findById,
    present,
    saveDesired,
    markDelete,
    claim,
    findSyncable,
    commitActive,
    markFailed,
    abandon,
    retrySync,
    markSynced,
    convergeToLocal,
    syncStatusList,
    bumpRevision,
    ensureRevisionRow,
    currentRevision
  };
}

/** 唯一约束冲突判定（跨 dialect） */
function isUniqueError(e) {
  if (!e) return false;
  if (e.name === 'SequelizeUniqueConstraintError') return true;
  if (e.code === '23505') return true; // postgres unique_violation
  return false;
}

module.exports = { createRouteRepository, isUniqueError };
