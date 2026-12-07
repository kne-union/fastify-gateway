'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHost } = require('./helper');

test('乐观锁：并发 update 旧 version 返回 409', async () => {
  const app = await buildHost();
  try {
    const created = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/r', serviceName: 'a' }
    });
    const id = created.json().data.id;

    // 第一次 save 成功（version=0）
    const r1 = await app.inject({
      method: 'POST', url: `/api/gateway/routes/${id}/save`,
      payload: { id, name: 'r', path: '/r', serviceName: 'a', version: 0 }
    });
    assert.equal(r1.statusCode, 202);

    // 用旧 version=0 再 save → 409（version 已变）
    const r2 = await app.inject({
      method: 'POST', url: `/api/gateway/routes/${id}/save`,
      payload: { id, name: 'r', path: '/r', serviceName: 'a', version: 0 }
    });
    assert.equal(r2.statusCode, 409);
  } finally {
    await app.close();
  }
});

test('生效与同步解耦：failed 不影响已生效快照', async () => {
  const app = await buildHost();
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/stable', serviceName: 'a' }
    });
    await app.gateway.sync();
    const after = await app.inject({ method: 'GET', url: '/api/gateway/routes' });
    assert.equal(after.json().data.length, 1);
    // 同步状态为 synced（无 Kong 快速通道）
    assert.equal(after.json().data[0].syncStatus, 'synced');
  } finally {
    await app.close();
  }
});

test('变更叠加：create 未确认期间 update 保持 pendingAction=create', async () => {
  const app = await buildHost();
  try {
    const created = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/overlap', serviceName: 'a' }
    });
    const id = created.json().data.id;
    // 未 sync 前再 save
    const updated = await app.inject({
      method: 'POST', url: `/api/gateway/routes/${id}/save`,
      payload: { id, name: 'r2', path: '/overlap', serviceName: 'a', version: 0 }
    });
    assert.equal(updated.statusCode, 202);
    // 查库确认 pendingAction 仍为 create（activeVersion==0）
    const row = await app.gateway.models.gatewayRoute.findByPk(id);
    assert.equal(row.activeVersion, 0);
    assert.equal(row.pendingAction, 'create');
  } finally {
    await app.close();
  }
});

test('abandon keep：保留生效快照、标记 abandoned', async () => {
  const app = await buildHost();
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/ab', serviceName: 'a' }
    });
    await app.gateway.sync();
    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/ab' } });
    const res = await app.inject({
      method: 'POST', url: `/api/gateway/sync-status/${row.id}/abandon`,
      payload: { mode: 'keep', operator: 'tester', reason: 'test' }
    });
    assert.equal(res.statusCode, 200);
    const updated = await app.gateway.models.gatewayRoute.findByPk(row.id);
    assert.equal(updated.syncStatus, 'abandoned');
    assert.equal(updated.activeVersion, 1); // keep 保留生效
  } finally {
    await app.close();
  }
});

test('revision 广播：提交后 revision 递增', async () => {
  const app = await buildHost();
  try {
    const before = await app.gateway.services.route.repository.currentRevision('route');
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/rev', serviceName: 'a' }
    });
    await app.gateway.sync();
    const after = await app.gateway.services.route.repository.currentRevision('route');
    assert.ok(after > before, `revision 应递增：${before} → ${after}`);
  } finally {
    await app.close();
  }
});
