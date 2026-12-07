'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createTranslator } = require('../../libs/core/translator');

const t = createTranslator('fgw-');

const payload = {
  id: 'rule-1024',
  name: 'user-api',
  path: '/user',
  methods: ['GET'],
  stripPath: true,
  protocol: 'http',
  timeout: { connect: 5000, read: 3000, write: 3000 },
  retries: 2,
  serviceName: 'user-api',
  algorithm: 'weighted',
  plugins: [{ name: 'rate-limit', config: { minute: 100 } }]
};

test('toKong 确定性命名 fgw-<ruleId>', () => {
  const e = t.toKong(payload, []);
  assert.equal(e.upstream.name, 'fgw-rule-1024');
  assert.equal(e.service.name, 'fgw-rule-1024');
  assert.equal(e.route.name, 'fgw-rule-1024-route');
  assert.equal(e.service.host, 'fgw-rule-1024');
});

test('toKong 关闭 Kong healthchecks：省略字段走 Kong 全 0 默认关闭态（6.1）', () => {
  const e = t.toKong(payload, []);
  // Kong 3.x 不接受 active/passive=null（400 required field missing）；
  // 省略 healthchecks 让 Kong 填全 0 阈值 = 探测关闭，符合真实 schema。
  assert.equal('healthchecks' in e.upstream, false);
  const { healthchecksOff } = require('../../libs/core/translator');
  assert.equal(healthchecksOff(null), true);
  assert.equal(healthchecksOff({ active: { healthy: { interval: 0 }, type: 'http' }, passive: { healthy: {} } }), true);
  assert.equal(healthchecksOff({ active: { type: 'https', https_sni: 'evil.com' } }), false, '被手工改成 https 探测应判为开启');
  assert.equal(healthchecksOff({ active: { healthy: { interval: 5 } } }), false, '间隔 > 0 应判为开启');
});

test('toKong weighted → Kong round-robin + weight（免费版能力）', () => {
  const e = t.toKong(payload, [
    { url: 'http://10.0.1.5:3000', weight: 100 },
    { url: 'http://10.0.1.6:3000', weight: 50 }
  ]);
  assert.equal(e.upstream.algorithm, 'round-robin');
  assert.deepEqual(e.targets, [
    { target: '10.0.1.5:3000', weight: 100 },
    { target: '10.0.1.6:3000', weight: 50 }
  ]);
});

test('toKong stripPath / methods / timeout 映射', () => {
  const e = t.toKong(payload, []);
  assert.equal(e.route.strip_path, true);
  assert.deepEqual(e.route.methods, ['GET']);
  assert.equal(e.service.connect_timeout, 5000);
  assert.equal(e.service.retries, 2);
});

test('deleteOrder 产出待删实体名（plugins/route/service/upstream）', () => {
  const o = t.deleteOrder(payload);
  assert.deepEqual(o, {
    plugins: ['rate-limit'],
    route: 'fgw-rule-1024-route',
    service: 'fgw-rule-1024',
    upstream: 'fgw-rule-1024'
  });
});

test('urlToTarget 去协议与尾斜杠', () => {
  assert.equal(t.urlToTarget('http://10.0.1.5:3000/'), '10.0.1.5:3000');
  assert.equal(t.urlToTarget('https://a.example.com'), 'a.example.com');
});

test('toKong 归一化 methods 大写与 headers 数组值（Kong schema 要求）', () => {
  const e = t.toKong({
    id: 'r1', path: '/a', serviceName: 'svc',
    methods: ['get', 'Post'], headers: { 'x-tenant': 't1', 'x-multi': ['a', 'b'] }
  }, []);
  assert.deepEqual(e.route.methods, ['GET', 'POST']);
  assert.deepEqual(e.route.headers, { 'x-tenant': ['t1'], 'x-multi': ['a', 'b'] });
});

test('toDeclarative 传入 pluginManager 时导出 Kong 插件名（rate-limit → rate-limiting）', () => {
  const { createPluginManager } = require('../../libs/plugins');
  const pm = createPluginManager();
  const d = t.toDeclarative(
    [{ id: 'r1', activePayload: { id: 'r1', name: 'a', path: '/a', serviceName: 'svc', plugins: [{ name: 'rate-limit', config: { minute: 10 } }] } }],
    { svc: [{ url: 'http://1.1.1.1:80', weight: 100 }] },
    pm
  );
  assert.equal(d.plugins.length, 1);
  assert.equal(d.plugins[0].name, 'rate-limiting');
  assert.equal(d.plugins[0].service, 'fgw-r1');
});

test('toKongPath 归一化尾斜杠：/user/ 与 /user 语义一致', () => {
  // Kong 3.x 正则路径必须以 ~/ 开头（旧 ~^/x$ 会被 400 拒绝）
  assert.equal(t.toKongPath('/user/'), '~/^/user$');
  assert.equal(t.toKongPath('/user//'), '~/^/user$');
});
