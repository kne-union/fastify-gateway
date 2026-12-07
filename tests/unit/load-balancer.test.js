'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildUpstream, weightedSlots, gcd, createLoadBalancer } = require('../../libs/core/load-balancer');

test('gcd 归一化：100/50 → 2:1', () => {
  assert.equal(gcd(100, 50), 50);
  const { slots } = weightedSlots([
    { url: 'http://a', weight: 100 },
    { url: 'http://b', weight: 50 }
  ]);
  assert.deepEqual(slots, [2, 1]);
});

test('weighted 展开：100/50 → [a,a,b]', () => {
  const urls = buildUpstream(
    [
      { url: 'http://a', weight: 100 },
      { url: 'http://b', weight: 50 }
    ],
    'weighted'
  );
  assert.deepEqual(urls, ['http://a', 'http://a', 'http://b']);
});

test('round-robin：实例直接组成数组，过滤非健康', () => {
  const urls = buildUpstream(
    [
      { url: 'http://a', status: 'healthy' },
      { url: 'http://b', status: 'unhealthy' },
      { url: 'http://c', status: 'healthy' }
    ],
    'round-robin'
  );
  assert.deepEqual(urls, ['http://a', 'http://c']);
});

test('超 maxUpstreamSlots 拒绝（onOverflow=reject）', () => {
  // 两实例权重 1000:1，gcd=1 → 展开 1001 槽位 > 100
  assert.throws(
    () => buildUpstream(
      [{ url: 'http://a', weight: 1000 }, { url: 'http://b', weight: 1 }],
      'weighted',
      { maxUpstreamSlots: 100 }
    ),
    (e) => e.code === 'UPSTREAM_OVERFLOW'
  );
});

test('select 按索引轮询', () => {
  const lb = createLoadBalancer();
  const instances = [
    { url: 'http://a', status: 'healthy' },
    { url: 'http://b', status: 'healthy' }
  ];
  assert.equal(lb.select('round-robin', instances, { roundRobinIndex: 0 }).url, 'http://a');
  assert.equal(lb.select('round-robin', instances, { roundRobinIndex: 1 }).url, 'http://b');
  assert.equal(lb.select('round-robin', instances, { roundRobinIndex: 2 }).url, 'http://a');
});

test('select 跳过不健康实例', () => {
  const lb = createLoadBalancer();
  const instances = [
    { url: 'http://a', status: 'unhealthy' },
    { url: 'http://b', status: 'healthy' }
  ];
  assert.equal(lb.select('round-robin', instances, { roundRobinIndex: 0 }).url, 'http://b');
});

test('weighted select：按归一化槽位分布，不展开数组', () => {
  const lb = createLoadBalancer();
  const instances = [
    { url: 'http://a', weight: 100, status: 'healthy' },
    { url: 'http://b', weight: 50, status: 'healthy' }
  ];
  const picked = [];
  for (let i = 0; i < 6; i++) picked.push(lb.select('weighted', instances, { roundRobinIndex: i }).url);
  assert.deepEqual(picked, ['http://a', 'http://a', 'http://b', 'http://a', 'http://a', 'http://b']);
});

test('weighted select：跳过不健康实例，权重按健康实例归一', () => {
  const lb = createLoadBalancer();
  const instances = [
    { url: 'http://a', weight: 100, status: 'unhealthy' },
    { url: 'http://b', weight: 100, status: 'healthy' }
  ];
  assert.equal(lb.select('weighted', instances, { roundRobinIndex: 0 }).url, 'http://b');
  assert.equal(lb.select('weighted', instances, { roundRobinIndex: 5 }).url, 'http://b');
});

test('weighted select：槽位溢出且 onOverflow=reject 时抛 UPSTREAM_OVERFLOW', () => {
  const lb = createLoadBalancer({ maxUpstreamSlots: 10 });
  assert.throws(
    () => lb.select('weighted', [
      { url: 'http://a', weight: 100 },
      { url: 'http://b', weight: 99 }
    ], { roundRobinIndex: 0 }),
    (e) => e.code === 'UPSTREAM_OVERFLOW'
  );
});
