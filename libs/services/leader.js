'use strict';

const { Op } = require('sequelize');
const { defaultInstanceId } = require('../utils/backoff');

/**
 * 探测权 leader 租约（6.1.2，所有部署模式通用）。
 * 抢占与续约合一：UPDATE ... WHERE owner=自己 OR renewed_at<now-lease，RETURNING。
 * Sequelize 无 RETURNING 抽象，用 update 影响行数 + 再查 owner 判定。
 */
function createLeaderService({ model, options }) {
  const M = model;
  // 与 Repository 使用同一个副本标识（config.sync.instanceId）。原实现读 options.instanceId
  // 恒为 undefined，导致 leader 表里的 owner 与 lockedBy 是两套 id，排障时无法对应。
  const instanceId = (options.sync && options.sync.instanceId) || options.instanceId || defaultInstanceId();
  const leaseMs = options.healthCheck.leaderLeaseMs;
  const KEY = 'health-probe';
  let isLeader = false;

  async function ensureRow() {
    const found = await M.findOne({ where: { leaderKey: KEY } });
    if (!found) {
      try {
        await M.create({ leaderKey: KEY, owner: null, renewedAt: null });
      } catch (e) {
        // 并发创建冲突，忽略后重查
      }
    }
  }

  /**
   * 每轮探测前调用：尝试抢占/续约。
   * @returns {boolean} true=本副本是 leader，可探测并写 status
   */
  async function tryAcquire() {
    if (!M) return true; // 无模型（测试/降级）时默认有探测权
    await ensureRow();
    const cutoff = new Date(Date.now() - leaseMs);
    // 条件：owner 是自己 OR 租约过期（owner 为空也算过期）
    const [count] = await M.update(
      { owner: instanceId, renewedAt: new Date() },
      {
        where: {
          leaderKey: KEY,
          [Op.or]: [
            { owner: instanceId },
            { renewedAt: { [Op.or]: [null, { [Op.lt]: cutoff }] } }
          ]
        }
      }
    );
    isLeader = count > 0;
    // count=0 说明租约被其他副本持有且未过期（owner 不是自己），本副本只读不写
    return isLeader;
  }

  function amILeader() {
    return isLeader;
  }

  async function release() {
    if (!M) return;
    await M.update({ owner: null, renewedAt: null }, { where: { leaderKey: KEY, owner: instanceId } });
    isLeader = false;
  }

  return { tryAcquire, amILeader, release, instanceId };
}

module.exports = { createLeaderService };
