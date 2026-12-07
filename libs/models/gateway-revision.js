'use strict';

/** gateway_revision（8.9 跨副本广播）—— 每类实体一行，单调递增版本号 */
module.exports = ({ DataTypes }) => ({
  name: 'gatewayRevision',
  model: {
    // 注：addModels 强制注入 id 主键，故 revisionKey 用唯一索引而非主键（按 key 定位，语义等价）
    revisionKey: { type: DataTypes.STRING(32), allowNull: false, unique: true },
    revision: { type: DataTypes.BIGINT, allowNull: false, defaultValue: 0 }
  },
  options: {
    tableName: 'gateway_revision',
    underscored: true,
    timestamps: true,
    paranoid: false
  }
});
