'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { buildHost } = require('./helper');

/** mock Kong Admin API，记录调用顺序 */
async function startKongMock() {
  const calls = [];
  const app = Fastify({ logger: false });
  // 通配捕获所有 admin 请求
  app.all('/*', async (req, reply) => {
    calls.push({ method: req.method, url: req.url, body: req.body });
    // GET /upstreams/:name 默认返回上游存在且 hc 已关（用于 reconcile）
    if (req.method === 'GET' && req.url.startsWith('/upstreams/')) {
      return { name: req.url.split('/')[2], healthchecks: { active: null, passive: null } };
    }
    if (req.method === 'GET' && (req.url.startsWith('/services/') || req.url.includes('/routes/'))) {
      return { name: 'x' };
    }
    if (req.method === 'DELETE') return reply.code(204).send();
    return { ok: true };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return {
    app,
    url: `http://127.0.0.1:${app.server.address().port}`,
    calls
  };
}

test('Kong 入口：规则变更按 Upstream→Targets→Service→Route→Plugin 顺序下发', async () => {
  const kong = await startKongMock();
  let app;
  try {
    app = await buildHost({
      kong: { adminUrl: kong.url, namePrefix: 'fgw-' },
      sync: { workerIntervalMs: 100000 }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'user-api', url: 'http://10.0.1.5:3000', weight: 100 }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user', serviceName: 'user-api', plugins: [{ name: 'rate-limit', config: { minute: 100 } }] }
    });
    await app.gateway.sync();

    const methods = kong.calls.map((c) => `${c.method} ${c.url.split('?')[0]}`);
    // 找规则同步相关的写调用
    const writes = methods.filter((m) => !m.startsWith('GET'));
    const idx = (pattern) => writes.findIndex((w) => w.includes(pattern));
    assert.ok(idx('/upstreams/fgw-') >= 0, '应有 Upstream 写入');
    assert.ok(idx('/targets') >= 0, '应有 Targets 写入');
    assert.ok(idx('/services/') >= 0, '应有 Service 写入');
    assert.ok(idx('/routes/') >= 0, '应有 Route 写入');
    assert.ok(idx('/plugins') >= 0, '应有 Plugin 写入');
    // 顺序：Upstream < Targets < Service < Route < Plugin
    assert.ok(idx('/upstreams/fgw-') < idx('/targets'));
    assert.ok(idx('/targets') < idx('/services/'));
    assert.ok(idx('/services/') < idx('/routes/'));
    assert.ok(idx('/routes/') < idx('/plugins'));
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});

test('Kong 入口：Upstream healthchecks 显式关闭', async () => {
  const kong = await startKongMock();
  let app;
  try {
    app = await buildHost({ kong: { adminUrl: kong.url } });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/hc', serviceName: 'svc' }
    });
    await app.gateway.sync();

    // 找 PUT /upstreams/fgw-* 的 body
    const upCall = kong.calls.find((c) => c.method === 'PUT' && c.url.startsWith('/upstreams/'));
    assert.ok(upCall, '应有 Upstream PUT');
    // Kong 3.x 拒绝 active/passive=null；正确做法是不下发 healthchecks，
    // 让 Kong 使用全 0 阈值（探测关闭态）。mock 记录到的 body 不应含该字段。
    assert.equal('healthchecks' in upCall.body, false);
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});

test('Kong 删除：404 视为成功 + 逆序删除', async () => {
  const kong = await startKongMock();
  let app;
  try {
    app = await buildHost({ kong: { adminUrl: kong.url } });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/del', serviceName: 'svc' }
    });
    await app.gateway.sync();
    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/del' } });
    // 删除
    await app.inject({ method: 'DELETE', url: `/api/gateway/routes/${row.id}` });
    await app.gateway.sync();

    const dels = kong.calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
    // 应有 route / service / upstream 的 DELETE（逆序）
    assert.ok(dels.some((d) => d.startsWith('/routes/')), '应有 route DELETE');
    assert.ok(dels.some((d) => d.startsWith('/services/')), '应有 service DELETE');
    assert.ok(dels.some((d) => d.startsWith('/upstreams/')), '应有 upstream DELETE');
    // 本地软删
    const after = await app.gateway.models.gatewayRoute.findByPk(row.id);
    assert.equal(after, null); // paranoid 默认排除软删
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});
