'use strict';

/**
 * OpenAPI 文档完整性测试（《单元测试编写指南》4.8 / 《Fastify 业务插件开发指南》4.4）：
 * 遍历所有管理路由，保证有 tags、summary、response[200].description，
 * 且 body / query / params 的每个属性（含嵌套对象）都有 description。
 * 新增或删除路由时，路由总数断言会提醒同步更新文档。
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');

async function buildApp(extra = {}) {
  const app = Fastify({ logger: false });
  const routes = [];
  // 必须在注册插件前挂 onRoute 收集路由
  app.addHook('onRoute', (route) => {
    if (route.method !== 'HEAD') routes.push(route); // 过滤 Fastify 为 GET 自动生成的 HEAD
  });
  await app.register(require('@kne/fastify-sequelize'), {
    db: { dialect: 'sqlite', storage: ':memory:', logging: false },
    modelsPath: './nonexistent',
    sqlPath: './nonexistent',
    syncOptions: { force: true }
  });
  await app.register(require('../../index.js'), {
    prefix: '/api/gateway',
    proxy: { enabled: false },
    kong: { adminUrl: null },
    sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'test-instance', immediateOnChange: false },
    healthCheck: { intervalMs: 100000 },
    ...extra
  });
  await app.sequelize.sync({ force: true });
  await app.ready();
  return { app, routes };
}

function collectMissing(routes) {
  const missing = [];
  const checkProps = (where, schema) => {
    if (!schema) return;
    [].concat(schema.oneOf || [], schema.anyOf || [], schema).forEach((item) => {
      if (!item || typeof item !== 'object') return;
      Object.entries(item.properties || {}).forEach(([key, prop]) => {
        if (!prop.description) missing.push(`${where}.${key}`);
        if (prop.type === 'object') checkProps(`${where}.${key}`, prop);
      });
    });
  };
  routes.forEach((route) => {
    const { schema = {} } = route;
    const name = `${route.method} ${route.url}`;
    if (!(schema.tags && schema.tags.length)) missing.push(`${name} tags`);
    if (!schema.summary) missing.push(`${name} summary`);
    if (!(schema.response && schema.response[200] && schema.response[200].description)) missing.push(`${name} response`);
    checkProps(`${name} body`, schema.body);
    checkProps(`${name} query`, schema.querystring || schema.query);
    checkProps(`${name} params`, schema.params);
  });
  return missing;
}

test('所有路由都有 tags、summary，参数都有用途说明，并声明 200 响应', async () => {
  const { app, routes } = await buildApp();
  try {
    const missing = collectMissing(routes);
    assert.equal(routes.length, 23, '管理路由总数应为 23（13 既有 REST + 10 规范五段式），新增或删除路由时需同步本断言');
    assert.deepEqual(missing, [], `以下文档要素缺失:\n${missing.join('\n')}`);
  } finally {
    await app.close();
  }
});
