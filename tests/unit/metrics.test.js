'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMetrics } = require('../../libs/core/metrics');

test('gaugeReset 清除指定名的全部 label 组合，不影响其他指标', () => {
  const m = createMetrics();
  m.gauge('gateway_instances', { service: 'a', status: 'healthy' }, 3);
  m.gauge('gateway_instances', { service: 'a', status: 'unhealthy' }, 1);
  m.gauge('gateway_other', { x: '1' }, 9);
  m.inc('gateway_sync_total', { result: 'success' });

  m.gaugeReset('gateway_instances');
  const snap = m.snapshot();
  assert.equal(Object.keys(snap.gauges).filter((k) => k.startsWith('gateway_instances')).length, 0);
  assert.equal(snap.gauges['gateway_other{x=1}'], 9, '其他 gauge 不受影响');
  assert.equal(snap.counters['gateway_sync_total{result=success}'], 1, 'counter 不受影响');
});

test('重算聚合：旧状态组合不残留', () => {
  const m = createMetrics();
  // 模拟 service a 曾有 healthy 实例
  m.gauge('gateway_instances', { service: 'a', status: 'healthy' }, 2);
  // 全部转 unhealthy 后重算
  m.gaugeReset('gateway_instances');
  m.gauge('gateway_instances', { service: 'a', status: 'unhealthy' }, 2);
  const g = m.snapshot().gauges;
  assert.equal(g['gateway_instances{service=a,status=healthy}'], undefined, '旧 healthy 组合应清除');
  assert.equal(g['gateway_instances{service=a,status=unhealthy}'], 2);
});
