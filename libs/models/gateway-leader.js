'use strict';

/** gateway_leader（6.1.2 探测权租约）—— 单行，leader_key 主键 */
module.exports = ({ DataTypes }) => ({
  name: 'gatewayLeader',
  model: {
    // 注：addModels 强制注入 id 主键，故 leaderKey 用唯一索引（按 key 定位，语义等价）
    leaderKey: { type: DataTypes.CHAR(16), allowNull: false, unique: true },
    owner: { type: DataTypes.STRING(64), allowNull: true },
    renewedAt: { type: DataTypes.DATE, allowNull: true }
  },
  options: {
    tableName: 'gateway_leader',
    underscored: true,
    timestamps: false,
    paranoid: false
  }
});
