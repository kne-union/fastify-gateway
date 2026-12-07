'use strict';

const { validateRouteDefinition, validateInstance, schemas } = require('../schema');
const { BadRequest, UnprocessableEntity } = require('../utils/errors');
const { createErrorHandler } = require('../utils/error-handler');

/**
 * 管理接口（第 15 节）：规则 CRUD / 服务注册 / 同步状态 / 对账。
 * 路径挂在 <prefix> 下。安全边界：本库不鉴权，宿主须加认证或限制内网（第 17 节）。
 */
module.exports = async function gatewayController(fastify, options) {
  const { name, prefix } = options;
  const ns = fastify[name];
  const { services } = ns;
  const config = ns.config || ns.options || {};
  const { route: routeService, instance: instanceService } = services;
  const getAuthenticate = options.getAuthenticate || ((type) => []);
  // 按功能分类：查看类 gateway，管理类 gateway:manage，同步类 gateway:sync
  const guard = (type) => ({ onRequest: getAuthenticate(type) });
  // prefix 由 Fastify register 的 { prefix } 自动加到本插件所有路由，这里写相对路径即可

  // P2-5：错误处理限定在本插件子作用域，不影响宿主全局 handler。
  // 与 standard controller 共用同一工厂，保证两套路由的错误响应格式一致。
  fastify.setErrorHandler(createErrorHandler(options));

  function ok(data, code = 200) {
    return { code, data };
  }

  // §8.3：async 立即 202；sync 等待首次下发结果，已生效返回 200，未生效/超时仍 202。
  const syncMode = config.kong && config.kong.syncMode;
  function writeCode(data) {
    if (syncMode !== 'sync' || !data) return 202;
    const settled = data.syncStatus === 'synced' &&
      data.activeVersion != null && data.desiredVersion != null &&
      data.activeVersion >= data.desiredVersion;
    return settled ? 200 : 202;
  }

  // P2-7：分页参数解析（limit/offset），默认不分页保持兼容
  function paginate(items, query) {
    if (!query || (query.limit == null && query.offset == null)) return items;
    const offset = Math.max(0, parseInt(query.offset, 10) || 0);
    const limit = query.limit != null ? Math.max(0, parseInt(query.limit, 10) || 0) : items.length;
    return items.slice(offset, offset + limit);
  }

  // ===== 服务注册接口 =====
  fastify.post('/instances', { ...guard('gateway:manage'), schema: schemas.registerInstance }, async (request, reply) => {
    const errs = validateInstance(request.body);
    if (errs.length) throw new BadRequest(errs.join('; '));
    const data = await instanceService.register(request.body);
    return reply.code(201).send(ok(data));
  });

  fastify.delete('/instances/:id', { ...guard('gateway:manage'), schema: schemas.unregisterInstance }, async (request, reply) => {
    const result = await instanceService.unregister(request.params.id);
    if (!result) return reply.code(404).send({ error: 'NotFound' });
    return reply.send(ok(result));
  });

  fastify.post('/instances/:id/weight', { ...guard('gateway:manage'), schema: schemas.changeWeight }, async (request, reply) => {
    const weight = request.body && request.body.weight;
    if (!Number.isInteger(weight) || weight < 1) throw new BadRequest('weight 必须是正整数');
    const data = await instanceService.changeWeight(request.params.id, weight);
    if (!data) return reply.code(404).send({ error: 'NotFound' });
    return reply.send(ok(data));
  });

  fastify.get('/instances', { ...guard('gateway'), schema: schemas.listInstances }, async (request, reply) => {
    const serviceName = request.query && request.query.serviceName;
    const data = await instanceService.list(serviceName);
    return reply.send(ok(paginate(data, request.query)));
  });

  // ===== 规则管理接口 =====
  // 规则体校验：path 子集非法 → 422，其余字段缺失/类型错 → 400
  function checkRouteBody(body) {
    const errs = validateRouteDefinition(body);
    if (!errs.length) return;
    const pathErr = errs.find((e) => e.startsWith('无效的 path'));
    if (pathErr) throw new UnprocessableEntity(pathErr);
    throw new BadRequest(errs.join('; '));
  }

  fastify.get('/routes', { ...guard('gateway'), schema: schemas.listRoutes }, async (request, reply) => {
    const draft = !!(request.query && request.query.draft);
    const includePending = !!(request.query && request.query.includePending);
    const data = await routeService.list({ draft, includePending });
    return reply.send(ok(paginate(data, request.query)));
  });

  fastify.get('/routes/:id', { ...guard('gateway'), schema: schemas.getRoute }, async (request, reply) => {
    const draft = !!(request.query && request.query.draft);
    const data = await routeService.get(request.params.id, { draft });
    if (!data) return reply.code(404).send({ error: 'NotFound' });
    return reply.send(ok(data));
  });

  fastify.post('/routes', { ...guard('gateway:manage'), schema: schemas.saveRoute }, async (request, reply) => {
    checkRouteBody(request.body);
    const data = await routeService.save(request.body);
    return reply.code(writeCode(data)).send(ok(data));
  });

  fastify.post('/routes/:id/save', { ...guard('gateway:manage'), schema: schemas.updateRoute }, async (request, reply) => {
    checkRouteBody(request.body);
    const data = await routeService.save(request.body, request.params.id);
    return reply.code(writeCode(data)).send(ok(data));
  });

  fastify.delete('/routes/:id', { ...guard('gateway:manage'), schema: schemas.removeRoute }, async (request, reply) => {
    const result = await routeService.remove(request.params.id);
    if (!result) return reply.code(404).send({ error: 'NotFound' });
    // 删除在 sync 模式下，若同步完成（或本就无待同步），返回 200；否则 202
    if (syncMode !== 'sync') return reply.code(202).send(ok(result));
    const row = await services.route.repository.findById(request.params.id);
    return reply.code(row ? 202 : 200).send(ok(result));
  });

  // ===== 同步状态接口 =====
  fastify.get('/sync-status', { ...guard('gateway'), schema: schemas.syncStatus }, async (request, reply) => {
    return reply.send(ok(await services.syncStatus()));
  });

  fastify.post('/sync-status/:id/retry', { ...guard('gateway:manage'), schema: schemas.retrySync }, async (request, reply) => {
    // 同一接口覆盖规则与实例：规则重试会立即触发一次收敛，实例重试回到待下发队列
    const data = await routeService.retrySync(request.params.id);
    if (data) return reply.send(ok(data));
    const inst = await services.instance.repository.retrySync(request.params.id);
    if (!inst) return reply.code(404).send({ error: 'NotFound' });
    return reply.send(ok(services.instance.present(inst)));
  });

  fastify.post('/sync-status/:id/abandon', { ...guard('gateway:manage'), schema: schemas.abandonSync }, async (request, reply) => {
    const mode = request.body && request.body.mode;
    if (!['keep', 'force-local'].includes(mode)) throw new BadRequest('mode 必须是 keep 或 force-local');
    const operator = (request.body && request.body.operator) || 'unknown';
    const reason = request.body && request.body.reason;
    const data = await routeService.abandon(request.params.id, mode, operator, reason);
    if (!data) return reply.code(404).send({ error: 'NotFound' });
    return reply.send(ok(data));
  });

  fastify.post('/sync', { ...guard('gateway:sync'), schema: schemas.sync }, async (request, reply) => {
    // 立即处理待同步队列；有 Kong 时后台触发一轮全量对账（限速，不阻塞响应；
    // 若已有对账在途则并入该轮，不会叠打 Kong Admin）
    await services.syncWorker.scanOnce();
    const reconcile = services.kongSync.enabled ? 'started' : 'skipped';
    if (services.kongSync.enabled) {
      setImmediate(() => { services.syncWorker.reconcileOnce(); });
    }
    return reply.send(ok({ triggered: true, reconcile }));
  });
};
