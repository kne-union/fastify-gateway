'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHost } = require('./helper');

test('插件能注册到宿主并暴露 fastify.gateway', async () => {
  const app = await buildHost();
  try {
    assert.ok(app.gateway, 'fastify.gateway 应存在');
    assert.equal(typeof app.gateway.sync, 'function');
    assert.equal(typeof app.gateway.export, 'function');
    assert.ok(app.gateway.services.route);
    assert.ok(app.gateway.services.instance);
  } finally {
    await app.close();
  }
});

test('服务注册接口：POST /instances 本地立即生效', async () => {
  const app = await buildHost();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway/instances',
      payload: { serviceName: 'user-api', url: 'http://10.0.1.5:3000', weight: 100 }
    });
    assert.equal(res.statusCode, 201);
    const body = res.json();
    assert.equal(body.data.serviceName, 'user-api');
    assert.equal(body.data.status, 'healthy');
    assert.equal(body.data.activeVersion, 1);

    // 无 Kong 快速通道 → synced
    const list = await app.inject({ method: 'GET', url: '/api/gateway/instances?serviceName=user-api' });
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().data.length, 1);
  } finally {
    await app.close();
  }
});

test('规则接口：POST /routes 新建路径校验', async () => {
  const app = await buildHost();
  try {
    const bad = await app.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'bad', path: '/user/:id', serviceName: 'user-api' }
    });
    assert.equal(bad.statusCode, 422); // 参数路由被拒绝

    const ok = await app.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user', serviceName: 'user-api' }
    });
    assert.equal(ok.statusCode, 202);
    const body = ok.json();
    assert.equal(body.data.hasPendingChange, true); // 待生效
  } finally {
    await app.close();
  }
});

test('无 Kong 快速通道：worker 扫描后规则生效', async () => {
  const app = await buildHost();
  try {
    await app.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user', serviceName: 'user-api' }
    });
    const before = await app.inject({ method: 'GET', url: '/api/gateway/routes' });
    assert.equal(before.json().data.length, 0); // 未生效

    await app.gateway.sync(); // 手动触发 scanOnce

    const after = await app.inject({ method: 'GET', url: '/api/gateway/routes' });
    assert.equal(after.json().data.length, 1); // 生效
    assert.equal(after.json().data[0].payload.path, '/user');
  } finally {
    await app.close();
  }
});

test('path 唯一：同 path 第二条规则返回 409', async () => {
  const app = await buildHost();
  try {
    const p1 = await app.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'r1', path: '/dup', serviceName: 'a' }
    });
    assert.equal(p1.statusCode, 202);
    const p2 = await app.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'r2', path: '/dup', serviceName: 'b' }
    });
    assert.equal(p2.statusCode, 409);
  } finally {
    await app.close();
  }
});
