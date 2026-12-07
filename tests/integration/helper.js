'use strict';

const Fastify = require('fastify');

/**
 * 测试宿主：注册 @kne/fastify-sequelize（sqlite 内存库）+ 本插件。
 * @param {object} gatewayOptions 插件选项
 */
async function buildHost(gatewayOptions = {}) {
  const fastify = Fastify({ logger: false });

  await fastify.register(require('@kne/fastify-sequelize'), {
    db: {
      dialect: 'sqlite',
      storage: ':memory:',
      logging: false
    },
    modelsPath: './nonexistent',
    sqlPath: './nonexistent',
    syncOptions: { force: true }
  });

  await fastify.register(require('../../index.js'), {
    prefix: '/api/gateway',
    proxy: { enabled: false }, // 集成测试默认关 proxy，避免占位 upstream 干扰
    kong: { adminUrl: null },
    sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'test-instance', immediateOnChange: false },
    healthCheck: { intervalMs: 100000 },
    ...gatewayOptions,
    // 测试确定性：无论 gatewayOptions 传什么，统一关闭即时扫描，靠手动 sync() 触发
    sync: { ...(gatewayOptions.sync || {}), immediateOnChange: false, workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'test-instance' }
  });

  // 本插件注册时已完成 addModels，此处立即 sync 建表（测试用，生产由宿主管理迁移）
  // 必须在 ready() 之前，因为 gateway 的 onReady 会查表
  await fastify.sequelize.sync({ force: true });

  await fastify.ready();
  return fastify;
}

module.exports = { buildHost };
