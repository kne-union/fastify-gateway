'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHost } = require('./helper');

test('draining：等待活跃请求归零后再摘除（P1-13）', async () => {
  const app = await buildHost({ healthCheck: { intervalMs: 100000, drainTimeoutMs: 3000 } });
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://10.0.0.1:3000' }
    });
    const row = await app.gateway.services.instance.repository.findByServiceUrl('svc', 'http://10.0.0.1:3000');
    const id = row.id;

    // 活跃请求计数器：先返回 1（仍有请求），50ms 后归零
    let active = 1;
    setTimeout(() => { active = 0; }, 50);

    const t0 = Date.now();
    await app.gateway.services.health.drain(id, () => active);
    const elapsed = Date.now() - t0;

    assert.ok(elapsed >= 40, `应等待活跃请求归零，实际 ${elapsed}ms`);
    const after = await app.gateway.services.instance.repository.findById(id);
    assert.equal(after.status, 'unhealthy', 'drain 完成后标记 unhealthy，findHealthy 查不到即出池');
    // activeVersion 在后续 unregister→destroyAfterSync 时才置 0（drain 只是前置过渡态）
  } finally {
    await app.close();
  }
});
