'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHost } = require('./helper');

test('CAS 抢占：两个副本并发 claim 只有一个成功（P0-1）', async () => {
  const app = await buildHost({});
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/race', serviceName: 's' }
    });
    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/race' } });
    const repo = app.gateway.services.route.repository;

    const [a, b] = await Promise.all([
      repo.claim(row.id, 30000),
      repo.claim(row.id, 30000)
    ]);
    const winners = [a, b].filter(Boolean).length;
    assert.equal(winners, 1, `并发 claim 应只有一个成功，实际 ${winners}`);
  } finally {
    await app.close();
  }
});

test('重复注册幂等：无变化的心跳不重置 pending（P1-10）', async () => {
  const app = await buildHost({ kong: { adminUrl: 'http://127.0.0.1:1' } });
  try {
    const payload = { serviceName: 'svc', url: 'http://10.0.0.1:3000', weight: 100 };
    await app.inject({ method: 'POST', url: '/api/gateway/instances', payload });
    const repo = app.gateway.services.instance.repository;
    const row = await repo.findByServiceUrl('svc', 'http://10.0.0.1:3000');
    // 先同步到 synced
    await repo.commitSync(row.id);
    const before = await repo.findById(row.id);
    assert.equal(before.syncStatus, 'synced');

    // 重复注册（无变化）
    const res = await app.inject({ method: 'POST', url: '/api/gateway/instances', payload });
    assert.equal(res.statusCode, 201);
    const after = await repo.findById(row.id);
    assert.equal(after.syncStatus, 'synced', '无变化心跳不应重置为 pending');
  } finally {
    await app.close();
  }
});
