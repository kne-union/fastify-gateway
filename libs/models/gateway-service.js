'use strict';

/** JSON 列类型：PostgreSQL 用 JSONB，其他 dialect（sqlite 测试）退化为 JSON */
function jsonType(DataTypes, sequelize) {
  const dialect = sequelize && sequelize.getDialect ? sequelize.getDialect() : 'postgres';
  return dialect === 'postgres' ? DataTypes.JSONB : DataTypes.JSON;
}

/**
 * gateway_service（服务实例）—— 设计稿第 11.2 节。
 * 实例属于 serviceName，不属于某条规则；健康检查写 status。
 */
module.exports = ({ DataTypes, sequelize }) => {
  const JSON = jsonType(DataTypes, sequelize);
  return {
    name: 'gatewayService',
    model: {
      // 可选租户归属：规范 Service 五件套按 authenticatePayload.tenantId 做数据隔离
      tenantId: { type: DataTypes.STRING(64), allowNull: true },
      serviceName: { type: DataTypes.STRING(128), allowNull: false },
      url: { type: DataTypes.STRING(255), allowNull: false },
      weight: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 100 },
      status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'healthy' },
      healthPath: { type: DataTypes.STRING(128), allowNull: true },
      metadata: { type: JSON, allowNull: true },

      activeVersion: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      pendingAction: { type: DataTypes.STRING(16), allowNull: true },
      syncStatus: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'synced' },
      retryCount: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 },
      nextRetryAt: { type: DataTypes.DATE, allowNull: true },
      lastError: { type: DataTypes.TEXT, allowNull: true },
      lockedBy: { type: DataTypes.STRING(64), allowNull: true },
      lockedAt: { type: DataTypes.DATE, allowNull: true },
      lastCheckedAt: { type: DataTypes.DATE, allowNull: true },
      version: { type: DataTypes.INTEGER, allowNull: false, defaultValue: 0 }
    },
    options: {
      tableName: 'gateway_service',
      paranoid: true,
      underscored: true,
      indexes: [
        { fields: ['service_name', 'status'] },
        { fields: ['sync_status', 'next_retry_at'] },
        {
          name: 'uq_gateway_service_name_url',
          fields: ['service_name', 'url'],
          unique: true,
          where: { deleted_at: null }
        }
      ]
    }
  };
};
