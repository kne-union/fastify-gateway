'use strict';

/**
 * 第三轮评审回归：
 * - changeWeight 不得把不健康实例以非零权重重新加回 Kong（健康探测不会再纠正）
 * - onRevisionChanged 推送必须在事务提交后触发，否则订阅者读到旧快照
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { buildHost } = require('./helper');

/** Kong mock：记录所有请求（含 body），GET 一律 404（让对账走 PUT 重建） */
async function startKongMock() {
  const calls = [];
  const app = Fastify({ logger: false });
  app.all('/*', async (req, reply) => {
    calls.push({ method: req.method, url: req.url, body: req.body });
    if (req.method === 'GET' && req.url.includes('/plugins')) return { data: [] };
    if (req.method === 'GET') return reply.code(404).send({ message: 'not found' });
    if (req.method === 'DELETE') return reply.code(204).send();
    return { ok: true };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${app.server.address().port}`, calls };
}

async function buildLive(opts = {}) {
  const fastify = Fastify({ logger: false });
  await fastify.register(require('@kne/fastify-sequelize'), {
    db: { dialect: 'sqlite', storage: ':memory:', logging: false },
    modelsPath: './nonexistent', sqlPath: './nonexistent', syncOptions: { force: true }
  });
  await fastify.register(require('../../index.js'), {
    prefix: '/api/gateway',
    proxy: { enabled: false },
    kong: { adminUrl: null },
    sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'review3' },
    healthCheck: { intervalMs: 100000 },
    ...opts
  });
  await fastify.sequelize.sync({ force: true });
  await fastify.ready();
  return fastify;
}

test('changeWeight 不得把不健康实例以非零权重重新加回 Kong', async () => {
  const kong = await startKongMock();
  let app;
  try {
    app = await buildLive({ kong: { adminUrl: kong.url } });
    // 注册实例 + 建规则
    const reg = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://10.0.0.1:80', weight: 100 }
    });
    const instId = reg.json().data.id;
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/r', serviceName: 'svc' }
    });
    await app.gateway.sync();

    // 置为不健康（模拟健康探测摘除后的状态）
    await app.gateway.services.instance.repository.setHealth(instId, 'unhealthy');

    // 管理员改权重：action=update
    kong.calls.length = 0;
    const res = await app.inject({
      method: 'POST', url: `/api/gateway/instances/${instId}/weight`,
      payload: { weight: 200 }
    });
    assert.equal(res.statusCode, 200);
    await app.gateway.sync();

    const targetWrites = kong.calls.filter((c) => c.method === 'POST' && c.url.includes('/targets'));
    assert.ok(targetWrites.length > 0, '应下发 target');
    const last = targetWrites[targetWrites.length - 1];
    assert.equal(last.body.weight, 0, '不健康实例改权重后 Kong target 必须仍为 weight=0，否则死实例被重新加回');
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});

test('onRevisionChanged 事务内推送走 afterCommit：提交才推、回滚不推', async () => {
  // 用 mock model + 真事务回调语义，验证 bumpRevision 把推送挂到 afterCommit 而非立即执行
  const { createRouteRepository } = require('../../libs/core/route-repository');
  let pushed = 0;
  let afterCommitCb = null;
  const revisionRow = {
    revision: 5,
    async increment() { this.revision += 1; }
  };
  const revisionModel = {
    async findOne() { return revisionRow; },
    async create() { return revisionRow; }
  };
  const routeModel = {
    sequelize: {
      async transaction() { return { afterCommit(cb) { afterCommitCb = cb; } }; }
    }
  };
  const repo = createRouteRepository({
    model: routeModel, revisionModel, instanceId: 'u',
    onRevisionChanged: () => { pushed++; }
  });

  const fakeTx = { afterCommit(cb) { afterCommitCb = cb; } };
  await repo.bumpRevision('route', fakeTx);
  assert.equal(pushed, 0, '事务内 increment 后不得立即推送');
  assert.equal(typeof afterCommitCb, 'function', '应注册 afterCommit 回调');
  afterCommitCb();
  assert.equal(pushed, 1, '事务提交后才推送');
});
