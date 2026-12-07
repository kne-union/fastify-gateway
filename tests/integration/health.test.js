'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { buildHost } = require('./helper');

/** 健康端点 stub：可切换 healthy/unhealthy */
async function startHealthStub() {
  const app = Fastify({ logger: false });
  let healthy = true;
  app.get('/health', async (req, reply) => {
    if (healthy) return { ok: true };
    return reply.code(500).send({ ok: false });
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    app,
    url: `http://127.0.0.1:${app.server.address().port}`,
    setHealthy: (v) => { healthy = v; }
  };
}

test('leader 租约：单副本自动成为 leader', async () => {
  const stub = await startHealthStub();
  let app;
  try {
    app = await buildHost({
      healthCheck: { intervalMs: 100000, leaderLeaseMs: 30000 }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: stub.url, healthPath: '/health' }
    });
    const acquired = await app.gateway.services.leader.tryAcquire();
    assert.equal(acquired, true);
    assert.equal(app.gateway.services.leader.amILeader(), true);
  } finally {
    if (app) await app.close();
    await stub.app.close();
  }
});

test('健康探测：连续失败达阈值 → status=unhealthy', async () => {
  const stub = await startHealthStub();
  let app;
  try {
    app = await buildHost({
      healthCheck: { intervalMs: 100000, unhealthyThreshold: 2, healthyThreshold: 2, timeoutMs: 1000 }
    });
    const reg = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: stub.url, healthPath: '/health' }
    });
    const id = reg.json().data.id;

    // 先确认健康
    stub.setHealthy(true);
    await app.gateway.services.health.probeOnce();
    assert.equal((await app.gateway.models.gatewayService.findByPk(id)).status, 'healthy');

    // 连续失败 2 次 → unhealthy
    stub.setHealthy(false);
    await app.gateway.services.health.probeOnce();
    await app.gateway.services.health.probeOnce();
    assert.equal((await app.gateway.models.gatewayService.findByPk(id)).status, 'unhealthy');
  } finally {
    if (app) await app.close();
    await stub.app.close();
  }
});

test('健康恢复：连续成功达阈值 → status=healthy', async () => {
  const stub = await startHealthStub();
  let app;
  try {
    app = await buildHost({
      healthCheck: { intervalMs: 100000, unhealthyThreshold: 1, healthyThreshold: 2, timeoutMs: 1000 }
    });
    const reg = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: stub.url, healthPath: '/health' }
    });
    const id = reg.json().data.id;
    stub.setHealthy(false);
    await app.gateway.services.health.probeOnce();
    assert.equal((await app.gateway.models.gatewayService.findByPk(id)).status, 'unhealthy');
    stub.setHealthy(true);
    await app.gateway.services.health.probeOnce();
    await app.gateway.services.health.probeOnce();
    assert.equal((await app.gateway.models.gatewayService.findByPk(id)).status, 'healthy');
  } finally {
    if (app) await app.close();
    await stub.app.close();
  }
});

test('注销中的实例（pendingAction=delete）不应被健康探测复活为 healthy', async () => {
  const stub = await startHealthStub();
  let app;
  try {
    app = await buildHost({
      healthCheck: { intervalMs: 100000, unhealthyThreshold: 1, healthyThreshold: 1, timeoutMs: 1000 }
    });
    const reg = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: stub.url, healthPath: '/health' }
    });
    const id = reg.json().data.id;

    // 模拟注销流程已把实例摘除：status=unhealthy + pendingAction=delete（等待 worker 下发 weight=0）
    const repo = app.gateway.services.instance.repository;
    await repo.setHealth(id, 'unhealthy');
    const row = await app.gateway.models.gatewayService.findByPk(id);
    await row.update({ pendingAction: 'delete', syncStatus: 'pending' });

    // 上游仍然健康（进程还在，只是正在下线）；探测不应把它复活
    stub.setHealthy(true);
    await app.gateway.services.health.probeOnce();
    const after = await app.gateway.models.gatewayService.findByPk(id);
    assert.notEqual(after.status, 'healthy', '注销中的实例即使探测成功也不得复活为 healthy');
  } finally {
    if (app) await app.close();
    await stub.app.close();
  }
});
