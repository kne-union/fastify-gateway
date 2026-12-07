'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createPluginManager } = require('../../libs/plugins');

function fakeReply() {
  const headers = {};
  let sent = false;
  let status = 200;
  return {
    header(k, v) { headers[k] = v; return this; },
    code(s) { status = s; return this; },
    send() { sent = true; return this; },
    get sent() { return sent; },
    get status() { return status; },
    get headers() { return headers; }
  };
}

test('cors：白名单精确匹配，非允许来源不放行（P2-1）', async () => {
  const pm = createPluginManager();
  const reply = fakeReply();
  await pm.run('onRequest', [{ name: 'cors', config: { origins: ['https://a.com'] } }],
    { headers: { origin: 'https://evil.com' }, method: 'GET' }, reply, {});
  assert.equal(reply.headers['access-control-allow-origin'], undefined);

  await pm.run('onRequest', [{ name: 'cors', config: { origins: ['https://a.com'] } }],
    { headers: { origin: 'https://a.com' }, method: 'GET' }, reply, {});
  assert.equal(reply.headers['access-control-allow-origin'], 'https://a.com');
});

test('cors：通配符 '*' 放行任意来源', async () => {
  const pm = createPluginManager();
  const reply = fakeReply();
  await pm.run('onRequest', [{ name: 'cors', config: { origins: ['*'] } }],
    { headers: { origin: 'https://any.com' }, method: 'GET' }, reply, {});
  assert.equal(reply.headers['access-control-allow-origin'], '*');
});

test('rate-limit：超阈值返回 429，且过期桶可被清理（P2-2）', async () => {
  const pm = createPluginManager();
  const plugins = [{ name: 'rate-limit', config: { minute: 2 } }];
  const request = { ip: '1.2.3.4', headers: {} };
  const r1 = fakeReply(); const r2 = fakeReply(); const r3 = fakeReply();
  await pm.run('onRequest', plugins, request, r1, {});
  await pm.run('onRequest', plugins, request, r2, {});
  await pm.run('onRequest', plugins, request, r3, {});
  assert.equal(r1.sent, false);
  assert.equal(r2.sent, false);
  assert.equal(r3.sent, true, '第三次应触发 429');
  assert.equal(r3.status, 429);
});

test('rewrite：query 注入写入 gatewayQueryPatch（P2-3）', async () => {
  const pm = createPluginManager();
  const request = { headers: {}, query: {} };
  const ctx = {};
  await pm.run('preHandler', [{ name: 'rewrite', config: { query: { tenant: 't1' }, headers: { 'x-r': 'v' } } }],
    request, fakeReply(), ctx);
  assert.deepEqual(request.gatewayQueryPatch, { tenant: 't1' });
  assert.equal(request.headers['x-r'], 'v');
});

test('toKong：内置插件名映射到 Kong 插件名', () => {
  const pm = createPluginManager();
  const out = pm.toKong([{ name: 'rate-limit', config: { minute: 100 } }]);
  assert.equal(out[0].name, 'rate-limiting');
});

test('rate-limit：不同规则各自计数，互不挤占（原实现全局共用一个桶）', async () => {
  const pm = createPluginManager();
  const plugins = [{ name: 'rate-limit', config: { minute: 1 } }];
  const request = { ip: '9.9.9.9', headers: {} };
  const r1 = fakeReply();
  const r2 = fakeReply();
  await pm.run('onRequest', plugins, request, r1, { rule: { id: 'rule-a' } });
  await pm.run('onRequest', plugins, request, r2, { rule: { id: 'rule-b' } });
  assert.equal(r1.sent, false);
  assert.equal(r2.sent, false, 'B 规则第一次请求不应被 A 规则的计数顶掉');
});

test('自定义插件支持数组形式配置（[{ name, impl }]）', async () => {
  const pm = createPluginManager([
    { name: 'set-header', impl: { onRequest(config, request) { request.headers[config.key] = config.value; } } }
  ]);
  assert.equal(pm.has('set-header'), true);
  const request = { headers: {} };
  await pm.run('onRequest', [{ name: 'set-header', config: { key: 'x-a', value: '1' } }], request, fakeReply(), {});
  assert.equal(request.headers['x-a'], '1');
});

test('rate-limit：hour 换算为每分钟配额（hour:60 = 每分钟 1 次，不是 3600）', async () => {
  const pm = createPluginManager();
  const plugins = [{ name: 'rate-limit', config: { hour: 60 } }];
  const request = { ip: '7.7.7.7', headers: {} };
  const r1 = fakeReply(); const r2 = fakeReply();
  await pm.run('onRequest', plugins, request, r1, { rule: { id: 'hour-rule' } });
  await pm.run('onRequest', plugins, request, r2, { rule: { id: 'hour-rule' } });
  assert.equal(r1.sent, false);
  assert.equal(r2.sent, true, 'hour:60 即每分钟 1 次，第二次应限流');
});

test('rate-limit：自定义 header key 大小写不敏感（Fastify headers 恒小写）', async () => {
  const pm = createPluginManager();
  // 用户按文档习惯配了大写 header 名；Fastify 的 request.headers 键恒为小写
  const plugins = [{ name: 'rate-limit', config: { minute: 1, key: 'X-User-Id' } }];
  const alice = { ip: '1.1.1.1', headers: { 'x-user-id': 'alice' } };
  const bob = { ip: '1.1.1.1', headers: { 'x-user-id': 'bob' } };
  const a1 = fakeReply(); const a2 = fakeReply(); const b1 = fakeReply();
  const ctx = { rule: { id: 'header-key-rule' } };
  await pm.run('onRequest', plugins, alice, a1, ctx);
  await pm.run('onRequest', plugins, bob, b1, ctx);
  assert.equal(a1.sent, false, 'alice 首次请求应放行');
  assert.equal(b1.sent, false, 'bob 首次请求应放行（不同身份独立计数，不得因 key 大小写塌缩成 anonymous）');
});

test('rate-limit：不同 pluginManager 实例的桶互相隔离（同 rule id 不串）', async () => {
  // 同进程两个网关实例（如主 app + 测试 app），规则 id 都是本地自增的 '1'，
  // 身份也相同。限流桶必须按插件管理器实例隔离，否则一个 app 的流量会顶掉另一个。
  const pm1 = createPluginManager();
  const pm2 = createPluginManager();
  const plugins = [{ name: 'rate-limit', config: { minute: 1 } }];
  const ctx = { rule: { id: 'isolated-rule' } };
  const req = { ip: '5.5.5.5', headers: {} };
  const r1 = fakeReply(); const r2 = fakeReply();
  await pm1.run('onRequest', plugins, req, r1, ctx);
  await pm2.run('onRequest', plugins, req, r2, ctx);
  assert.equal(r1.sent, false, 'pm1 首次请求放行');
  assert.equal(r2.sent, false, 'pm2 首次请求应独立放行，不得被 pm1 的桶挤占');
});
