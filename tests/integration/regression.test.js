'use strict';

/**
 * 回归测试：锁定第二轮评审发现的三个高危缺陷及连带中等缺陷的修复。
 * - 无 Kong 默认配置下运行期 CRUD 立即生效（决策 #18）
 * - 对账/导出携带确定性命名 id，不生成 fgw-undefined
 * - 精确 path 在 Kong 侧用正则锚定，双入口命中语义一致（§7.5）
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const http = require('node:http');
const { createTranslator } = require('../../libs/core/translator');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 自定义宿主：不强制 immediateOnChange:false，验证生产默认配置 */
async function buildLive(opts = {}) {
  const fastify = Fastify({ logger: false });
  await fastify.register(require('@kne/fastify-sequelize'), {
    db: { dialect: 'sqlite', storage: ':memory:', logging: false },
    modelsPath: './nonexistent', sqlPath: './nonexistent', syncOptions: { force: true }
  });
  await fastify.register(require('../../index.js'), {
    prefix: '/api/gateway',
    proxy: { enabled: false },
    kong: { adminUrl: null },
    sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'regression' },
    healthCheck: { intervalMs: 100000 },
    ...opts
  });
  await fastify.sequelize.sync({ force: true });
  await fastify.ready();
  return fastify;
}

test('无 Kong 默认配置：新建规则立即 commitActive 并带 id（决策 #18）', async () => {
  const app = await buildLive();
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'user', path: '/user', serviceName: 'user-api' }
    });
    await sleep(200);
    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/user' } });
    assert.equal(row.activeVersion, 1, '无 Kong 规则应立即生效');
    assert.equal(row.syncStatus, 'synced');
    assert.ok(row.activePayload.id, 'activePayload 必须携带系统 id');
  } finally {
    await app.close();
  }
});

test('无 Kong 默认配置：运行期更新/删除规则立即生效', async () => {
  const app = await buildLive();
  try {
    const created = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'old', path: '/u', serviceName: 'svc' }
    }).then((r) => r.json());
    const id = created.data.id;
    await sleep(200);

    await app.inject({
      method: 'POST', url: `/api/gateway/routes/${id}/save`,
      payload: { name: 'new', path: '/u', serviceName: 'svc' }
    });
    await sleep(200);
    const updated = await app.gateway.models.gatewayRoute.findByPk(id);
    assert.equal(updated.activePayload.name, 'new', '更新应立即生效');
    assert.equal(updated.syncStatus, 'synced');

    await app.inject({ method: 'DELETE', url: `/api/gateway/routes/${id}` });
    await sleep(200);
    assert.equal(await app.gateway.models.gatewayRoute.findByPk(id), null, '删除应软删落地');
  } finally {
    await app.close();
  }
});

test('无 Kong 默认配置：实例注册 syncStatus 收敛为 synced', async () => {
  const app = await buildLive();
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://1.1.1.1:80' }
    });
    await sleep(200);
    const inst = await app.gateway.models.gatewayService.findOne({ where: { serviceName: 'svc' } });
    assert.equal(inst.activeVersion, 1);
    assert.equal(inst.syncStatus, 'synced', '实例状态应收敛，不残留 pending');
  } finally {
    await app.close();
  }
});

async function startKongMock() {
  const calls = [];
  const app = Fastify({ logger: false });
  app.all('/*', async (req, reply) => {
    calls.push({ method: req.method, url: req.url });
    if (req.method === 'GET' && req.url.includes('/plugins')) return { data: [] };
    if (req.method === 'GET') return reply.code(404).send({ message: 'not found' });
    return { ok: true };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${app.server.address().port}`, calls };
}

test('对账与导出携带确定性 id，不生成 fgw-undefined', async () => {
  const kong = await startKongMock();
  let app;
  try {
    app = await buildLive({
      kong: { adminUrl: kong.url },
      sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'recon', immediateOnChange: false }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/r', serviceName: 'svc' }
    });
    await app.gateway.sync();
    const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/r' } });
    assert.ok(row.activePayload.id, '生效快照必须带 id');

    // sync() 会在后台触发一轮对账；先 await 掉在途轮次，再清空调用记录，
    // 保证下面断言的一定是"我们主动发起的那一轮"（reconcileOnce 并发时复用同一轮）。
    await app.gateway.services.syncWorker.reconcileOnce();
    kong.calls.length = 0;
    await app.gateway.services.syncWorker.reconcileOnce();
    const undef = kong.calls.filter((c) => c.url.includes('undefined'));
    assert.equal(undef.length, 0, '对账不得生成 fgw-undefined 幽灵实体');
    const expectedName = `fgw-${row.id}`;
    assert.ok(kong.calls.some((c) => c.url.includes(expectedName)), '对账应使用确定性命名');

    const exported = JSON.stringify(await app.gateway.export());
    assert.ok(!exported.includes('undefined'), '导出不得含 undefined');
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});

test('并发对账复用同一轮（不返回假的 skipped，也不重复打 Kong Admin）', async () => {
  const kong = await startKongMock();
  let app;
  try {
    app = await buildLive({
      kong: { adminUrl: kong.url },
      sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'recon2', immediateOnChange: false }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/c', serviceName: 'svc' }
    });
    await app.gateway.sync();
    const worker = app.gateway.services.syncWorker;
    await worker.reconcileOnce(); // 排掉 sync() 后台那一轮

    kong.calls.length = 0;
    const [a, b] = await Promise.all([worker.reconcileOnce(), worker.reconcileOnce()]);
    assert.equal(a, b, '并发调用应共享同一轮结果（而非第二个立刻返回 skipped）');
    assert.equal(a.skipped, undefined, '并发调用不得返回 skipped 假完成');
    const oneRound = kong.calls.length;
    assert.ok(oneRound > 0, '对账应实际访问 Kong Admin');

    kong.calls.length = 0;
    await worker.reconcileOnce();
    assert.equal(kong.calls.length, oneRound, '新一轮对账的 Admin 调用数应一致，未叠打');
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});

test('精确 path 在 Kong 侧正则锚定，前缀 path 保持前缀（§7.5 双入口一致）', () => {
  const t = createTranslator('fgw-');
  assert.equal(t.toKongPath('/user'), '~/^/user$', '精确路径正则锚定（Kong 3.x ~/ 前缀），避免误命中 /user/123');
  assert.equal(t.toKongPath('/user/*'), '/user', '前缀路径去星号');
  assert.equal(t.toKongPath('/'), '/', '根路径恒前缀');
  const exact = t.toKong({ id: 'x', path: '/user', serviceName: 's' }, []);
  assert.equal(exact.route.regex_priority, 1, '精确路径 regex_priority 至少为 1');
  const prefix = t.toKong({ id: 'y', path: '/user/*', serviceName: 's' }, []);
  assert.equal(prefix.route.regex_priority, 0, '前缀路径保持默认优先级');
});

test('syncMode=sync：写接口等待首次下发，已生效返回 200', async () => {
  const app = await buildLive({ kong: { adminUrl: null, syncMode: 'sync' } });
  try {
    const res = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 's', path: '/s', serviceName: 'svc' }
    });
    assert.equal(res.statusCode, 200, 'sync 模式生效后应返回 200');
  } finally {
    await app.close();
  }
});

// ===== 第三轮评审发现的缺陷回归 =====

test('Kong 不可达时应用仍能启动，启动对账失败降级为告警', async () => {
  // 指向几乎肯定不可达的端口，并预置一条生效规则让启动对账有对象
  const app = Fastify({ logger: false });
  await app.register(require('@kne/fastify-sequelize'), {
    db: { dialect: 'sqlite', storage: ':memory:', logging: false },
    modelsPath: './nonexistent', sqlPath: './nonexistent', syncOptions: { force: true }
  });
  await app.register(require('../../index.js'), {
    prefix: '/api/gateway', proxy: { enabled: false },
    kong: { adminUrl: 'http://127.0.0.1:9' },
    sync: { workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'down', immediateOnChange: false },
    healthCheck: { intervalMs: 100000 }
  });
  await app.sequelize.sync({ force: true });
  await app.gateway.models.gatewayRoute.create({
    id: 'pre', name: 'pre', path: '/pre', serviceName: 'svc',
    activeVersion: 1, activePayload: { id: 'pre', name: 'pre', path: '/pre', serviceName: 'svc' },
    syncStatus: 'synced', pendingAction: null, desiredVersion: 1
  });
  try {
    await app.ready(); // 不应抛错
    assert.ok(app.gateway, 'Kong 不可达不应阻塞应用启动');
  } finally {
    await app.close();
  }
});

test('导出多条带实例规则不崩溃，每条 upstream 各有独立 targets', () => {
  const t = createTranslator('fgw-');
  const instancesByService = { svc: [{ url: 'http://1.1.1.1:80', weight: 100 }] };
  const rules = [
    { id: 'r1', activePayload: { id: 'r1', name: 'a', path: '/a', serviceName: 'svc' } },
    { id: 'r2', activePayload: { id: 'r2', name: 'b', path: '/b', serviceName: 'svc' } }
  ];
  const d = t.toDeclarative(rules, instancesByService);
  assert.equal(d.upstreams.length, 2);
  assert.equal(d.upstreams[0].targets.length, 1, '第一条 upstream 有自己的 targets');
  assert.equal(d.upstreams[1].targets.length, 1, '第二条 upstream 有自己的 targets');
});

test('无 Kong 下手动 retry 立即收敛（不永久停在 pending）', async () => {
  const app = await buildLive();
  try {
    await app.gateway.models.gatewayRoute.create({
      id: 'fr', name: 'f', path: '/f', serviceName: 'svc',
      activeVersion: 0, desiredVersion: 1,
      desiredState: { name: 'f', path: '/f', serviceName: 'svc' },
      syncStatus: 'failed', pendingAction: 'create', retryCount: 8
    });
    const res = await app.inject({ method: 'POST', url: '/api/gateway/sync-status/fr/retry' });
    assert.equal(res.statusCode, 200);
    await sleep(250);
    const after = await app.gateway.models.gatewayRoute.findByPk('fr');
    assert.equal(after.syncStatus, 'synced', 'retry 后应立即收敛为 synced');
    assert.equal(after.activeVersion, 1, 'retry 后规则应立即生效');
  } finally {
    await app.close();
  }
});

test('retry 时 pendingAction 为空也能收敛（convergeToLocal 后的 failed 规则）', async () => {
  const app = await buildLive();
  try {
    await app.gateway.models.gatewayRoute.create({
      id: 'fr2', name: 'f2', path: '/f2', serviceName: 'svc',
      activeVersion: 0, desiredVersion: 1,
      desiredState: { name: 'f2', path: '/f2', serviceName: 'svc' },
      syncStatus: 'failed', pendingAction: null, retryCount: 8
    });
    await app.inject({ method: 'POST', url: '/api/gateway/sync-status/fr2/retry' });
    await sleep(250);
    const after = await app.gateway.models.gatewayRoute.findByPk('fr2');
    assert.equal(after.syncStatus, 'synced', 'pendingAction=null 的 failed 规则 retry 后也应收敛');
    assert.equal(after.activeVersion, 1);
  } finally {
    await app.close();
  }
});

test('对外 config 中的 kong.token 已脱敏，不暴露明文', async () => {
  const app = await buildLive({ kong: { adminUrl: null, token: 'my-secret-token-12345' } });
  try {
    const exposed = app.gateway.config.kong.token;
    assert.notEqual(exposed, 'my-secret-token-12345', '对外 config 不得含明文 token');
    assert.ok(!String(exposed || '').includes('secret-token'), '脱敏后不应残留明文片段');
  } finally {
    await app.close();
  }
});

// ===== 第四轮评审发现的缺陷回归 =====

test('scanOnce 防重入改为 coalescing：并发触发补跑而非丢弃', async () => {
  const { createSyncWorker } = require('../../libs/services/sync-worker');
  let findCount = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const routeRepo = {
    findSyncable: async () => {
      findCount++;
      if (findCount === 1) await gate; // 让第一轮卡住，制造 running 窗口
      return [];
    },
    claim: async () => null
  };
  const instanceRepo = { findSyncable: async () => [], claim: async () => null };
  const worker = createSyncWorker({
    config: { sync: { syncTimeoutMs: 30000, maxRetries: 8, baseDelayMs: 1, maxDelayMs: 10, jitterRatio: 0 }, reconcile: {} },
    routeRepository: routeRepo,
    instanceRepository: instanceRepo,
    kongSync: { enabled: false },
    metrics: null,
    logger: null
  });
  const p1 = worker.scanOnce();
  await sleep(20);
  const p2 = worker.scanOnce(); // running 时应置 pendingRescan 并立即返回
  release();
  await Promise.all([p1, p2]);
  assert.ok(findCount >= 2, '并发触发的第二次扫描必须补跑，不能被静默丢弃');
});

test('实例注册与规则创建并发时不丢失同步（原稳定失败场景）', async () => {
  for (let i = 0; i < 3; i++) {
    const app = await buildLive();
    try {
      await app.inject({
        method: 'POST', url: '/api/gateway/instances',
        payload: { serviceName: 'svc', url: 'http://1.1.1.1:80' }
      });
      const inst = await app.gateway.models.gatewayService.findOne({ where: { serviceName: 'svc' } });
      await inst.update({ status: 'healthy' });
      await app.inject({
        method: 'POST', url: '/api/gateway/routes',
        payload: { name: 'r', path: '/r', serviceName: 'svc' }
      });
      await sleep(200);
      const row = await app.gateway.models.gatewayRoute.findOne({ where: { path: '/r' } });
      assert.equal(row.syncStatus, 'synced', `第 ${i + 1} 轮：并发注册后规则应生效`);
      assert.equal(row.activeVersion, 1);
    } finally {
      await app.close();
    }
  }
});

test('fastify.gateway.routes 缓存随变更同步更新（修复引用分裂）', async () => {
  const app = await buildLive(); // reloadIntervalMs=100000，排除轮询兜底
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/user/*', serviceName: 'svc' }
    });
    await sleep(200);
    assert.equal(app.gateway.routes.length, 1, '公开缓存应反映生效规则，不能恒为空');
    assert.equal(app.gateway.routes[0].path, '/user/*');
    assert.equal(app.gateway.utils.routeTable.size(), 1, '内存路由表应立即刷新，不等轮询');
  } finally {
    await app.close();
  }
});

test('无 Kong proxy 入口在变更后立即命中（不等 reloadIntervalMs）', async () => {
  const upstream = http.createServer((req, res) => res.end(`UP:${req.url}`));
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const port = upstream.address().port;
  const app = await buildLive({ proxy: { enabled: true, prefix: '/gw/api' } });
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: `http://127.0.0.1:${port}` }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/user/*', serviceName: 'svc' }
    });
    await sleep(200);
    const res = await app.inject({ method: 'GET', url: '/gw/api/user/42' });
    assert.equal(res.statusCode, 200, 'proxy 应在变更后立即命中，不依赖轮询');
    assert.match(res.body, /UP:\/42/);
  } finally {
    await app.close();
    upstream.close();
  }
});

test('revision hook 失败后不推进 local，下次 poll 重试成功', async () => {
  const { createRevisionService } = require('../../libs/services/revision');
  const remote = 5;
  const repo = { currentRevision: async () => remote };
  let hookCalls = 0;
  let shouldFail = true;
  const svc = createRevisionService({
    routeRepository: repo,
    instanceRepository: null,
    options: { sync: { reloadIntervalMs: 50 } },
    onRoutesReloaded: async () => {
      hookCalls++;
      if (shouldFail) throw new Error('临时故障');
    },
    onInstancesReloaded: async () => {}
  });
  await assert.rejects(() => svc.poll(), /临时故障/);
  assert.equal(svc.local.route, -1, 'hook 失败时不得推进 local');
  shouldFail = false;
  await svc.poll();
  assert.equal(hookCalls, 2, 'hook 恢复后必须重试');
  assert.equal(svc.local.route, remote, '重试成功后 local 推进到 remote');
});

test('重复注册不覆盖健康探测判定：unhealthy 不被心跳重置，draining 会复活', async () => {
  const app = await buildLive();
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://1.1.1.1:80' }
    });
    const inst = await app.gateway.models.gatewayService.findOne({ where: { serviceName: 'svc' } });
    await inst.update({ status: 'unhealthy' }); // 探测判定不健康
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://1.1.1.1:80', weight: 100 }
    });
    let row = await app.gateway.models.gatewayService.findByPk(inst.id);
    assert.equal(row.status, 'unhealthy', '心跳重复注册不得把 unhealthy 重置为 healthy');

    await row.update({ status: 'draining' }); // 注销中，随后实例重启上线
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://1.1.1.1:80', weight: 100 }
    });
    row = await app.gateway.models.gatewayService.findByPk(inst.id);
    assert.equal(row.status, 'healthy', 'draining 实例重新注册应复活');

    // 注销未完成（Kong 不可达导致 pendingAction=delete 残留）后实例重启
    await row.update({ status: 'unhealthy', pendingAction: 'delete', activeVersion: 0 });
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://1.1.1.1:80', weight: 100 }
    });
    row = await app.gateway.models.gatewayService.findByPk(inst.id);
    assert.equal(row.status, 'healthy', '注销未完成的实例重启后应复活');
    assert.equal(row.activeVersion, 1);
  } finally {
    await app.close();
  }
});

test('leader 与 Repository 使用同一个副本标识（sync.instanceId）', async () => {
  const app = await buildLive();
  try {
    assert.equal(app.gateway.services.leader.instanceId, 'regression',
      'leader owner 必须与 lockedBy 使用同一 instanceId，否则排障无法对应');
  } finally {
    await app.close();
  }
});

test('无 Kong 模式切换收敛：实例 pending 落定、delete 意图真正摘除', async () => {
  const app = await buildLive();
  try {
    const M = app.gateway.models.gatewayService;
    await M.create({
      id: 'i1', serviceName: 'svc', url: 'http://1.1.1.1:80',
      status: 'healthy', activeVersion: 1, pendingAction: 'create', syncStatus: 'pending'
    });
    await M.create({
      id: 'i2', serviceName: 'svc', url: 'http://1.1.1.1:81',
      status: 'healthy', activeVersion: 1, pendingAction: 'delete', syncStatus: 'pending'
    });
    const n = await app.gateway.services.instance.repository.convergeToLocal();
    assert.equal(n, 2);
    const i1 = await M.findByPk('i1');
    assert.equal(i1.syncStatus, 'synced');
    assert.equal(i1.pendingAction, null);
    const i2 = await M.findByPk('i2');
    assert.equal(i2, null, 'delete 意图必须真正摘除，不能只把状态改成 synced');
    const active = await app.gateway.services.instance.repository.findActive();
    assert.deepEqual(active.map((i) => i.id), ['i1'], '被删除实例不得继续留在上游池');
  } finally {
    await app.close();
  }
});

test('无 Kong 时实例清理任务照常运行（无规则引用的实例在宽限期后软删）', async () => {
  const app = await buildLive({ instanceCleanup: { graceMs: 0 } });
  try {
    await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'orphan', url: 'http://1.1.1.1:80' }
    });
    await sleep(200); // 等注册触发的本地同步落定（真实场景至少间隔 15s，不会撞上 pendingAction=create）
    const cleanup = app.gateway.services.instanceCleanup;
    await cleanup.cleanupOnce(); // 第一轮登记 firstSeen
    await cleanup.cleanupOnce(); // 宽限期 0，第二轮清理
    const row = await app.gateway.models.gatewayService.findOne({ where: { serviceName: 'orphan' } });
    assert.equal(row, null, '无 Kong 部署也必须有实例清理，否则孤儿实例永久堆积');
  } finally {
    await app.close();
  }
});

test('sync-status retry 支持实例 id', async () => {
  const app = await buildLive();
  try {
    await app.gateway.models.gatewayService.create({
      id: 'inst-retry', serviceName: 'svc', url: 'http://1.1.1.1:80',
      status: 'healthy', activeVersion: 1, pendingAction: 'create',
      syncStatus: 'failed', retryCount: 8
    });
    const res = await app.inject({ method: 'POST', url: '/api/gateway/sync-status/inst-retry/retry' });
    assert.equal(res.statusCode, 200, res.body);
    const row = await app.gateway.models.gatewayService.findByPk('inst-retry');
    assert.equal(row.retryCount, 0);
    assert.equal(row.syncStatus, 'pending');
  } finally {
    await app.close();
  }
});

test('Kong targets 权重跟随健康状态：unhealthy/draining 下发 weight=0', () => {
  const t = createTranslator('fgw-');
  const e = t.toKong(
    { id: 'r1', name: 'r1', path: '/a', serviceName: 'svc', algorithm: 'round-robin' },
    [
      { url: 'http://1.1.1.1:80', weight: 100, status: 'healthy' },
      { url: 'http://1.1.1.2:80', weight: 70, status: 'unhealthy' },
      { url: 'http://1.1.1.3:80', weight: 50, status: 'draining' }
    ]
  );
  assert.deepEqual(e.targets, [
    { target: '1.1.1.1:80', weight: 100 },
    { target: '1.1.1.2:80', weight: 0 },
    { target: '1.1.1.3:80', weight: 0 }
  ]);
});

test('未配置 timeout 时不下发 null 超时字段（避免 Kong 判类型错误）', () => {
  const t = createTranslator('fgw-');
  const e = t.toKong({ id: 'r1', path: '/a', serviceName: 'svc' }, []);
  assert.equal('connect_timeout' in e.service, false);
  assert.equal('read_timeout' in e.service, false);
  assert.equal('write_timeout' in e.service, false);
});

test('Kong 对账发现配置漂移时修正（不只检查存在性）', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url === '/upstreams/fgw-r1') {
        return res.end(JSON.stringify({ algorithm: 'least-connections', healthchecks: { active: { healthy: {} }, passive: null } }));
      }
      if (req.method === 'GET' && req.url === '/services/fgw-r1') {
        return res.end(JSON.stringify({ host: 'wrong-host', protocol: 'http', retries: 0 }));
      }
      if (req.method === 'GET' && req.url === '/services/fgw-r1/routes/fgw-r1-route') {
        return res.end(JSON.stringify({ paths: ['/b'], methods: ['POST'], strip_path: false }));
      }
      if (req.method === 'GET' && req.url.includes('/plugins')) {
        return res.end(JSON.stringify({ data: [] }));
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { createKongSync } = require('../../libs/services/kong-sync');
  const t = createTranslator('fgw-');
  const sync = createKongSync({
    config: {
      kong: { adminUrl: `http://127.0.0.1:${server.address().port}`, namePrefix: 'fgw-', requestTimeoutMs: 2000 },
      reconcile: { qps: 100, concurrency: 4, jitterMs: 0, batchPauseMs: 0 }
    },
    resolvedToken: null,
    translator: t,
    metrics: null,
    pluginManager: null
  });
  try {
    const res = await sync.reconcile([{
      id: 'r1',
      activePayload: { id: 'r1', name: 'r1', path: '/a', methods: ['GET'], serviceName: 'svc', stripPath: true, algorithm: 'round-robin' }
    }], { svc: [{ url: 'http://1.1.1.1:80', weight: 100, status: 'healthy' }] });
    assert.equal(res.fixed, 3, 'upstream/service/route 三处漂移都应修正');
    const puts = calls.filter((c) => c.method === 'PUT').map((c) => c.url);
    assert.ok(puts.includes('/upstreams/fgw-r1'));
    assert.ok(puts.includes('/services/fgw-r1'));
    assert.ok(puts.includes('/services/fgw-r1/routes/fgw-r1-route'));
    const routePut = calls.find((c) => c.method === 'PUT' && c.url.includes('/routes/'));
    assert.equal('service' in routePut.body, false, '嵌套端点不能再带 service 引用');
  } finally {
    server.close();
  }
});

test('Upstream 被手工删除后对账重建并重放 targets（否则规则没有后端）', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, body: body ? JSON.parse(body) : null });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url.includes('/plugins')) {
        return res.end(JSON.stringify({ data: [] }));
      }
      if (req.method === 'GET') {
        res.statusCode = 404;
        return res.end(JSON.stringify({ message: 'not found' }));
      }
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { createKongSync } = require('../../libs/services/kong-sync');
  const sync = createKongSync({
    config: {
      kong: { adminUrl: `http://127.0.0.1:${server.address().port}`, namePrefix: 'fgw-', requestTimeoutMs: 2000 },
      reconcile: { qps: 100, concurrency: 4, jitterMs: 0, batchPauseMs: 0 }
    },
    resolvedToken: null,
    translator: createTranslator('fgw-'),
    metrics: null,
    pluginManager: null
  });
  try {
    await sync.reconcile([{
      id: 'r2',
      activePayload: { id: 'r2', name: 'r2', path: '/a', serviceName: 'svc', algorithm: 'round-robin' }
    }], { svc: [{ url: 'http://1.1.1.1:80', weight: 100, status: 'healthy' }] });

    const targetPosts = calls.filter((c) => c.method === 'POST' && c.url === '/upstreams/fgw-r2/targets');
    assert.equal(targetPosts.length, 1, '重建 Upstream 后必须重放 targets');
    assert.deepEqual(targetPosts[0].body, { target: '1.1.1.1:80', weight: 100 });
  } finally {
    server.close();
  }
});

test('未生效规则被删除时按确定性命名补偿清理 Kong 残留', async () => {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url.startsWith('/upstreams/')) {
        return res.end(JSON.stringify({ name: 'x', healthchecks: { active: null, passive: null } }));
      }
      if (req.method === 'GET') return res.end(JSON.stringify({ name: 'x' }));
      res.end(JSON.stringify({ ok: true }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const app = await buildLive({
    kong: { adminUrl: `http://127.0.0.1:${server.address().port}`, namePrefix: 'fgw-' }
  });
  try {
    await app.gateway.models.gatewayRoute.create({
      id: 'draft1', name: 'd', path: '/draft', serviceName: 'svc',
      activeVersion: 0, desiredVersion: 1, pendingAction: 'create', syncStatus: 'failed'
    });
    const res = await app.inject({ method: 'DELETE', url: '/api/gateway/routes/draft1' });
    assert.equal(res.statusCode, 202);
    const deletes = calls.filter((c) => c.method === 'DELETE').map((c) => c.url);
    assert.ok(deletes.includes('/routes/fgw-draft1-route'), '应补偿删除 Route');
    assert.ok(deletes.includes('/services/fgw-draft1'), '应补偿删除 Service');
    assert.ok(deletes.includes('/upstreams/fgw-draft1'), '应补偿删除 Upstream');
  } finally {
    await app.close();
    server.close();
  }
});

test('规则 path 保存时归一化：/ts/ 与 /ts 等价（避免双入口语义分裂）', async () => {
  const app = await buildLive();
  try {
    const res = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'ts', path: '/ts/', serviceName: 'svc' }
    });
    assert.equal(res.statusCode, 202);
    const draft = await app.inject({ method: 'GET', url: `/api/gateway/routes/${res.json().data.id}?draft=1` });
    assert.equal(draft.json().data.path, '/ts', '应存归一化后的 path');
    // 再建 /ts 应命中唯一约束（视为同一 path）
    const dup = await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'ts2', path: '/ts', serviceName: 'svc' }
    });
    assert.equal(dup.statusCode, 409);
  } finally {
    await app.close();
  }
});

test('有 Kong 时未下发实例注销不物理删除（避免 Kong target 残留）', async () => {
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url.includes('/plugins')) return res.end('{"data":[]}');
      if (req.method === 'GET') return res.end('{"name":"x"}');
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const app = await buildLive({
    kong: { adminUrl: `http://127.0.0.1:${server.address().port}` },
    sync: { immediateOnChange: false, workerIntervalMs: 100000, reloadIntervalMs: 100000, instanceId: 'regression' }
  });
  try {
    const res = await app.inject({
      method: 'POST', url: '/api/gateway/instances',
      payload: { serviceName: 'svc', url: 'http://10.0.0.9:8080' }
    });
    assert.equal(res.statusCode, 201);
    const id = res.json().data.id;
    const del = await app.inject({ method: 'DELETE', url: `/api/gateway/instances/${id}` });
    assert.equal(del.statusCode, 200);
    const row = await app.gateway.models.gatewayService.findByPk(id);
    assert.ok(row, '有 Kong 时必须保留记录走 weight=0 摘除，而不是直接物理删除');
    assert.equal(row.pendingAction, 'delete');
  } finally {
    await app.close();
    server.close();
  }
});

test('扩展点生效：宿主可注入自定义 RouteRepository', async () => {
  const { createRouteRepository } = require('../../libs/core/route-repository');
  let called = 0;
  const app = await buildLive({
    getRouteRepository: async (deps) => {
      called++;
      return createRouteRepository({ ...deps, model: deps.model });
    }
  });
  try {
    assert.equal(called, 1, '注入的工厂应被调用一次');
    assert.equal(typeof app.gateway.services.route.repository.saveDesired, 'function');
  } finally {
    await app.close();
  }
});
