'use strict';

/** JSON 列类型：PostgreSQL 用 JSONB，其他 dialect（sqlite 测试）退化为 JSON */
function jsonType(DataTypes, sequelize) {
  const dialect = sequelize && sequelize.getDialect ? sequelize.getDialect() : 'postgres';
  return dialect === 'postgres' ? DataTypes.JSONB : DataTypes.JSON;
}

/**
 * gateway_route（转发规则）—— 设计稿第 11.1 节。
 * 生效字段（activeVersion/activePayload）与同步字段（desiredState/syncStatus...）正交建模。
 */
module.exports = ({ DataTypes, sequelize }) => {
  const JSON = jsonType(DataTypes, sequelize);
  return {
    name: 'gatewayRoute',
    model: {
      // 可选租户归属：规范 Service 五件套按 authenticatePayload.tenantId 做数据隔离；
      // 不传时保持 null，既有全局网关配置行为完全不变
      tenantId: { type: DataTypes.STRING(64), allowNull: true },
      name: { type: DataTypes.STRING(128), allowNull: false },
      path: { type: DataTypes.STRING(255), allowNull: false },
      methods: { type: JSON, allowNull: true },
      hosts: { type: JSON, allowNull: true },
      headers: { type: JSON, allowNull: true },
      stripPath: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
      regexPriority: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      protocol: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'http' },
      timeout: { type: JSON, allowNull: true },
      retries: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      serviceName: { type: DataTypes.STRING(128), allowNull: false },
      algorithm: { type: DataTypes.STRING(32), allowNull: false, defaultValue: 'round-robin' },
      healthCheck: { type: JSON, allowNull: true },
      fallbackTargets: { type: JSON, allowNull: true },
      plugins: { type: JSON, allowNull: true },

      // 生效维度
      activeVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      activePayload: { type: JSON, allowNull: true },

      // 同步维度
      desiredVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      desiredState: { type: JSON, allowNull: true },
      pendingAction: { type: DataTypes.STRING(16), allowNull: true },
      syncStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'synced' },
      retryCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      nextRetryAt: { type: DataTypes.DATE, allowNull: true },
      lastError: { type: DataTypes.TEXT, allowNull: true },

      // 弃权审计
      abandonedBy: { type: DataTypes.STRING(64), allowNull: true },
      abandonedAt: { type: DataTypes.DATE, allowNull: true },
      abandonReason: { type: DataTypes.TEXT, allowNull: true },

      // 并发控制
      lockedBy: { type: DataTypes.STRING(64), allowNull: true },
      lockedAt: { type: DataTypes.DATE, allowNull: true },
      version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 }
    },
    options: {
      tableName: 'gateway_route',
      paranoid: true,
      underscored: true,
      indexes: [
        { fields: ['sync_status', 'next_retry_at'] },
        { fields: ['sync_status', 'locked_at'] },
        { fields: ['service_name'] },
        { fields: ['path'] },
        {
          name: 'uq_gateway_route_path_active',
          fields: ['path'],
          unique: true,
          where: { deleted_at: null }
        }
      ]
    }
  };
};
