'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { buildHost } = require('./helper');

/** 启动一个上游 stub 服务 */
async function startUpstream() {
  const app = Fastify({ logger: false });
  app.get('/*', async (request) => ({
    ok: true,
    url: request.url,
    host: request.headers.host,
    method: request.method
  }));
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  return { app, url: `http://127.0.0.1:${addr.port}` };
}

test('proxy 入口：通配路由 + 内存路由表转发到健康实例', async () => {
  const upstream = await startUpstream();
  let gateway;
  try {
    gateway = await buildHost({
      proxy: { enabled: true, prefix: '/gw/api' },
      prefix: '/api/gateway'
    });

    // 注册实例 + 规则（无 Kong 快速通道）
    await gateway.inject({
      method: 'POST',
      url: '/api/gateway/instances',
      payload: { serviceName: 'user-api', url: upstream.url, weight: 100 }
    });
    await gateway.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user/*', serviceName: 'user-api', stripPath: true }
    });
    await gateway.gateway.sync(); // 提交生效
    // revision 轮询触发本地路由表重载
    await gateway.gateway.services.revision.poll();

    // 走 proxy 入口
    const res = await gateway.inject({
      method: 'GET',
      url: '/gw/api/user/123?x=1',
      headers: { host: 'app.example.com' }
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.url, '/123?x=1'); // stripPath=true 剥掉 /user
  } finally {
    if (gateway) await gateway.close();
    await upstream.app.close();
  }
});

test('proxy 入口：stripPath=false 保留原路径', async () => {
  const upstream = await startUpstream();
  let gateway;
  try {
    gateway = await buildHost({
      proxy: { enabled: true, prefix: '/gw/api' }
    });
    await gateway.inject({
      method: 'POST',
      url: '/api/gateway/instances',
      payload: { serviceName: 'keep-api', url: upstream.url }
    });
    await gateway.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'keep', path: '/api/*', serviceName: 'keep-api', stripPath: false }
    });
    await gateway.gateway.sync();
    await gateway.gateway.services.revision.poll();

    const res = await gateway.inject({
      method: 'GET',
      url: '/gw/api/api/123'
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().url, '/api/123');
  } finally {
    if (gateway) await gateway.close();
    await upstream.app.close();
  }
});

test('proxy 入口：透传任意 Content-Type 与大请求体（不缓冲、不 415）', async () => {
  const http = require('node:http');
  const upstream = http.createServer((req, res) => {
    let len = 0;
    req.on('data', (c) => { len += c.length; });
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ct: req.headers['content-type'], len }));
    });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const gateway = await buildHost({ proxy: { enabled: true, prefix: '/gw/api' } });
  try {
    await gateway.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'bin-api', url: `http://127.0.0.1:${upstream.address().port}` }
    });
    await gateway.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'bin', path: '/upload/*', serviceName: 'bin-api' }
    });
    await gateway.gateway.sync();
    await gateway.gateway.services.revision.poll();

    const big = Buffer.alloc(2 * 1024 * 1024, 0x61); // 2MB，超过 Fastify 默认 1MB bodyLimit
    const res = await gateway.inject({
      method: 'POST',
      url: '/gw/api/upload/x',
      headers: { 'content-type': 'application/octet-stream' },
      payload: big
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    assert.equal(body.ct, 'application/octet-stream', '非 JSON 类型不应被 415 拒绝');
    assert.equal(body.len, big.length, '大请求体应完整透传（流式），不能因默认 bodyLimit 被截断');
  } finally {
    await gateway.close();
    upstream.close();
  }
});

test('proxy 入口：上游不可达返回 502（不是 500）', async () => {
  const gateway = await buildHost({ proxy: { enabled: true, prefix: '/gw/api' } });
  try {
    await gateway.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'dead-api', url: 'http://127.0.0.1:1' }
    });
    await gateway.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'dead', path: '/dead/*', serviceName: 'dead-api' }
    });
    await gateway.gateway.sync();
    await gateway.gateway.services.revision.poll();
    const res = await gateway.inject({ method: 'GET', url: '/gw/api/dead/x' });
    assert.equal(res.statusCode, 502, res.body);
    assert.equal(res.json().error, 'BadGateway');
  } finally {
    await gateway.close();
  }
});

test('proxy 入口：不带尾斜杠的 prefix 本身也能命中（/gw/api → /）', async () => {
  const upstream = await startUpstream();
  const gateway = await buildHost({ proxy: { enabled: true, prefix: '/gw/api' } });
  try {
    await gateway.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'root-api', url: upstream.url }
    });
    await gateway.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'root', path: '/', serviceName: 'root-api' }
    });
    await gateway.gateway.sync();
    await gateway.gateway.services.revision.poll();
    const res = await gateway.inject({ method: 'GET', url: '/gw/api' });
    assert.equal(res.statusCode, 200, res.body);
    assert.equal(res.json().url, '/');
  } finally {
    await gateway.close();
    await upstream.app.close();
  }
});

test('proxy 入口：重复 query 参数原样透传（不被对象覆盖）', async () => {
  const upstream = await startUpstream();
  let gateway;
  try {
    gateway = await buildHost({
      proxy: { enabled: true, prefix: '/gw/api' },
      prefix: '/api/gateway'
    });
    await gateway.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'user-api', url: upstream.url, weight: 100 }
    });
    await gateway.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user/*', serviceName: 'user-api', stripPath: true }
    });
    await gateway.gateway.sync();
    await gateway.gateway.services.revision.poll();

    const res = await gateway.inject({
      method: 'GET',
      url: '/gw/api/user/123?tag=a&tag=b&x=1',
      headers: { host: 'app.example.com' }
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json();
    // 重复 key 必须都保留；URLSearchParams 重编码后顺序稳定
    assert.ok(body.url.includes('tag=a') && body.url.includes('tag=b'), `重复参数丢失: ${body.url}`);
  } finally {
    if (gateway) await gateway.close();
    await upstream.app.close();
  }
});
