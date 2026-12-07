'use strict';

/**
 * 真实 Kong 端到端测试（不是 mock）。
 * 前置：启动真实 Kong 3.x + PostgreSQL（两种方式见 tests/e2e/README.md）
 * 运行：npm run test:e2e
 *
 * 目的：验证 mock 无法覆盖的真实 Kong Admin API 行为与双入口一致性：
 *  - 实体命名/字段是否被 Kong schema 接受（healthchecks 关闭态、精确路径正则等）
 *  - Kong 数据面实际转发路径/Host/stripPath 是否与 proxy 入口一致
 *  - 对账能否修正真实 Kong 侧字段漂移
 *  - 删除规则后 Kong 侧实体是否真正清理
 */
const assert = require('node:assert/strict');
const { test, before } = require('node:test');
const Fastify = require('fastify');
const { buildHost } = require('../integration/helper');

const ADMIN = 'http://127.0.0.1:8001';
const PROXY = 'http://127.0.0.1:8000';
let seq = 0;
const prefix = () => `fgw-e2e-${Date.now().toString(36)}-${++seq}-`;

async function admin(method, path, body) {
  const res = await fetch(`${ADMIN}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}

// Kong worker 的 balancer 缓存经事件通道异步更新，本地单 worker 实测约 3~4s
// 才能认出新 upstream（db_update_frequency=1 + target 事件处理延迟），故给足超时。
async function waitFor(fn, timeoutMs = 30000) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { last = e; }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`waitFor 超时：${last && last.message}`);
}

before(async () => {
  const res = await fetch(`${ADMIN}/status`).catch(() => null);
  assert.ok(
    res && res.ok,
    '真实 Kong Admin API 未就绪：请先启动 Kong（见 tests/e2e/README）'
  );
  // 清掉本测试前缀的历史遗留：残留的旧 route（尤其 regex_priority>=1 的精确规则）
  // 会抢占新规则的数据面流量，造成 "name resolution failed"——mock 测试看不到这类跨轮污染。
  // 只删本前缀，不碰 Kong 上其他业务实体。
  await cleanup('fgw-e2e-');
});

async function startUpstream() {
  const app = Fastify({ logger: false });
  app.all('/*', async (req) => ({
    url: req.raw.url,
    method: req.method,
    host: req.headers.host
  }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${app.server.address().port}` };
}

async function cleanup(p) {
  // Kong 3.x 删除 service 不会级联删除 route（route 是独立实体），
  // 必须先显式删 routes，否则残留的 regex_priority>=1 精确规则会抢占后续测试的数据面流量。
  for (const kind of ['routes', 'services', 'upstreams']) {
    const list = await admin('GET', `/${kind}`);
    for (const e of list.body && list.body.data ? list.body.data : []) {
      if (p != null && !(e.name && e.name.startsWith(p))) continue;
      await admin('DELETE', `/${kind}/${e.name}`);
    }
  }
  // Kong worker 的 balancer/DNS 缓存经事件通道异步失效，删除后短暂等待，
  // 避免上一轮的旧 target 串到下一轮测试的数据面断言。
  await new Promise((r) => setTimeout(r, 2500));
}

test('规则下发：Kong 实体字段正确 + 双入口命中一致 + 精确路径正则', async () => {
  const p = prefix();
  const upstream = await startUpstream();
  let app;
  try {
    app = await buildHost({
      kong: { adminUrl: ADMIN, namePrefix: p },
      proxy: { enabled: true, prefix: '/gw/api' }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: upstream.url, weight: 100 }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user/*', serviceName: 'svc', stripPath: true }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'ping', path: '/ping', serviceName: 'svc', stripPath: false }
    });
    await app.gateway.sync();
    // helper 关闭了即时重载：手动 poll 刷新内存路由表，供 proxy 入口命中
    await app.gateway.services.revision.poll();

    const rows = await app.gateway.models.gatewayRoute.findAll();
    const prefixRule = rows.find((r) => r.path === '/user/*');
    const exactRule = rows.find((r) => r.path === '/ping');
    assert.ok(prefixRule && exactRule, '两条规则都应落库');
    const upName = `${p}${prefixRule.id}`;
    // Kong route 名 = upstream 名 + "-route"（§entityNames）
    const rtName = `${upName}-route`;
    const exactRtName = `${p}${exactRule.id}-route`;

    const up = await waitFor(async () => {
      const r = await admin('GET', `/upstreams/${upName}`);
      return r.status === 200 ? r : null;
    });
    const { healthchecksOff } = require('../../libs/core/translator');
    assert.equal(healthchecksOff(up.body.healthchecks), true, 'Kong 侧 healthchecks 必须处于关闭态（全 0 阈值，探测权归本库）');

    const svc = await admin('GET', `/services/${upName}`);
    assert.equal(svc.status, 200, `service 不存在: ${JSON.stringify(svc.body)}`);
    assert.equal(svc.body.host, upName, 'service.host 必须指向 upstream');

    const rt = await admin('GET', `/services/${upName}/routes/${rtName}`);
    assert.equal(rt.status, 200, `route 不存在: ${JSON.stringify(rt.body)}`);
    const exactService = `${p}${exactRule.id}`;
    const exactRt = await admin('GET', `/services/${exactService}/routes/${exactRtName}`);
    assert.equal(exactRt.status, 200, `精确规则 route 不存在: ${JSON.stringify(exactRt.body)}`);
    assert.ok(
      exactRt.body.paths.some((x) => x.includes('~/^/ping$')),
      `精确路径必须转成 Kong 正则字面量，实际: ${JSON.stringify(exactRt.body.paths)}`
    );

    const targets = await admin('GET', `/upstreams/${upName}/targets`);
    assert.ok(targets.body.data.some((t) => t.weight === 100), '健康实例 target weight 必须为 100');

    // 数据面：Kong proxy 与网关 proxy 命中同一上游、得到同样余段
    await waitFor(async () => {
      const r = await fetch(`${PROXY}/user/42`, { headers: { host: 'e2e.local' } });
      return r.status === 200 ? r : null;
    });
    const viaKong = await fetch(`${PROXY}/user/42`, { headers: { host: 'e2e.local' } });
    const kongBody = await viaKong.json();
    const viaGateway = await app.inject({ method: 'GET', url: '/gw/api/user/42' });
    assert.equal(viaGateway.statusCode, 200, viaGateway.body);
    assert.equal(kongBody.url, viaGateway.json().url, '两入口转发的 upstreamPath 必须一致');

    // 精确路径不吞子路径：Kong 侧应 404，proxy 侧同样不命中
    const kongDeep = await fetch(`${PROXY}/ping/deep`, { headers: { host: 'e2e.local' } });
    assert.equal(kongDeep.status, 404, 'Kong 精确规则不得命中子路径');
    const gwDeep = await app.inject({ method: 'GET', url: '/gw/api/ping/deep' });
    assert.notEqual(gwDeep.statusCode, 200, 'proxy 精确规则不得命中子路径');
  } finally {
    if (app) await app.close();
    await upstream.app.close();
    await cleanup(p);
  }
});

test('真实 Kong：不健康实例 target weight=0，且改权重不会复活', async () => {
  const p = prefix();
  const u1 = await startUpstream();
  const u2 = await startUpstream();
  let app;
  try {
    app = await buildHost({ kong: { adminUrl: ADMIN, namePrefix: p } });
    const r1 = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: u1.url, weight: 100 }
    });
    const r2 = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: u2.url, weight: 100 }
    });
    const id2 = r2.json().data.id;
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/svc/*', serviceName: 'svc' }
    });
    // 置 u2 不健康，随后下发
    const repo = app.gateway.services.instance.repository;
    await repo.setHealth(id2, 'unhealthy');
    await app.gateway.sync();

    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/svc/*' } });
    const upName = `${p}${row.id}`;
    const targetOf = async (url) => {
      const list = await admin('GET', `/upstreams/${upName}/targets`);
      return (list.body.data || []).find((t) => url.endsWith(t.target));
    };
    let t2 = await waitFor(async () => {
      const t = await targetOf(u2.url);
      return t && t.weight === 0 ? t : null;
    });
    assert.equal(t2.weight, 0, '不健康实例必须 weight=0');

    // 改权重（update 分支）：不得绕过健康裁决
    await app.gateway.services.instance.changeWeight(id2, 200);
    await app.gateway.sync();
    t2 = await targetOf(u2.url);
    assert.equal(t2.weight, 0, `改权重后不健康实例仍须 weight=0，实际 ${t2.weight}`);
    const t1 = await targetOf(u1.url);
    assert.equal(t1.weight, 100, '健康实例权重不受影响');
  } finally {
    if (app) await app.close();
    await u1.app.close();
    await u2.app.close();
    await cleanup(p);
  }
});

test('真实 Kong：对账修正手工漂移（route paths / service host）', async () => {
  const p = prefix();
  const upstream = await startUpstream();
  let app;
  try {
    app = await buildHost({ kong: { adminUrl: ADMIN, namePrefix: p } });
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: upstream.url, weight: 100 }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/r/*', serviceName: 'svc', stripPath: true }
    });
    await app.gateway.sync();
    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/r/*' } });
    const name = `${p}${row.id}`;
    const routePath = `/services/${name}/routes/${name}-route`;

    // 手工漂移：改 route paths、service host
    await admin('PATCH', routePath, { paths: ['/hijacked'] });
    await admin('PATCH', `/services/${name}`, { host: 'evil.example.com' });
    const drifted = await admin('GET', routePath);
    assert.ok(drifted.body.paths.includes('/hijacked'), '漂移已生效');

    // 反复触发对账直到 route 与 service 两处漂移都被修正（sync() 后台可能也有一轮在途；
    // 必须同时确认两个字段，否则 route 先修好就返回时 service 的 PUT 可能还在进行中）
    await waitFor(async () => {
      await app.gateway.services.syncWorker.reconcileOnce();
      const r = await admin('GET', routePath);
      const s = await admin('GET', `/services/${name}`);
      return r.body.paths.includes('/r') && s.body.host === name ? true : null;
    });
    const fixed = await admin('GET', routePath);
    assert.ok(fixed.body.paths.includes('/r'), `对账应恢复 path，实际: ${JSON.stringify(fixed.body.paths)}`);
    const svc = await admin('GET', `/services/${name}`);
    assert.equal(svc.body.host, name, `对账应恢复 service.host，实际: ${svc.body.host}`);
  } finally {
    if (app) await app.close();
    await upstream.app.close();
    await cleanup(p);
  }
});

test('真实 Kong：删除规则后 Kong 侧实体被清理', async () => {
  const p = prefix();
  const upstream = await startUpstream();
  let app;
  try {
    app = await buildHost({ kong: { adminUrl: ADMIN, namePrefix: p } });
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: upstream.url, weight: 100 }
    });
    const created = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/gone/*', serviceName: 'svc' }
    });
    const id = created.json().data.id;
    await app.gateway.sync();
    const name = `${p}${id}`;
    assert.equal((await admin('GET', `/services/${name}`)).status, 200);

    await app.inject({ method: 'DELETE', url: `/api/gateway/routes/${id}` });
    await app.gateway.sync();
    await waitFor(async () => (await admin('GET', `/services/${name}`)).status === 404 ? true : null);
    assert.equal((await admin('GET', `/services/${name}`)).status, 404, 'service 应被删除');
    assert.equal((await admin('GET', `/upstreams/${name}`)).status, 404, 'upstream 应被删除');
  } finally {
    if (app) await app.close();
    await upstream.app.close();
    await cleanup(p);
  }
});
