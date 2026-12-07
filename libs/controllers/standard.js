'use strict';

/**
 * 规范五段式管理路由（规范「Controller 层设计」）：
 * GET|POST /resource/list|detail|create|save|remove
 * - 读操作用 GET + query，写操作用 POST + body
 * - 所有 Service 调用首参注入 authenticatePayload（request.tenantUserInfo）
 * - onRequest 由 options.getAuthenticate(type) 按功能分类返回
 * - 路径用单数 resource 名，与现有复数 REST 接口并存、互不冲突
 */
const { schemas } = require('../schema/standard');
const { authenticatePayload } = require('../auth');
const { createErrorHandler } = require('../utils/error-handler');

module.exports = async function standardController(fastify, options) {
  const { name, getAuthenticate } = options;
  const ns = fastify[name];
  const standard = ns.services.standard;
  const guard = type => ({ onRequest: getAuthenticate(type) });

  // setErrorHandler 不跨 register 子作用域继承：这里与 gateway controller 各自注册，
  // 共用同一工厂以保证五段式路由与既有 REST 路由的错误响应格式一致，且不覆盖宿主 handler。
  fastify.setErrorHandler(createErrorHandler(options));

  /** 把 filter.xxx / filter[xxx] 形式的 query 归一化为 filter 对象，并做基础类型转换 */
  function normalizeQuery(query) {
    const out = { ...(query || {}) };
    const filter = { ...(out.filter || {}) };
    for (const key of Object.keys(out)) {
      const matched = /^filter(?:\.|\[)(.+?)\]?$/.exec(key);
      if (matched) {
        filter[matched[1]] = out[key];
        delete out[key];
      }
    }
    if (filter.draft !== undefined) filter.draft = filter.draft === true || filter.draft === 'true';
    if (filter.includePending !== undefined) filter.includePending = filter.includePending === true || filter.includePending === 'true';
    if (Object.keys(filter).length) out.filter = filter;
    if (out.perPage !== undefined) out.perPage = Number(out.perPage);
    if (out.currentPage !== undefined) out.currentPage = Number(out.currentPage);
    return out;
  }

  // ===== 规则：五段式 =====
  fastify.get(
    '/route/list',
    {
      ...guard('gateway'),
      schema: schemas.listRoutes
    },
    async request => standard.route.list(authenticatePayload(request), normalizeQuery(request.query))
  );

  fastify.get(
    '/route/detail',
    {
      ...guard('gateway'),
      schema: schemas.detailRoute
    },
    async request => standard.route.detail(authenticatePayload(request), request.query)
  );

  fastify.post(
    '/route/create',
    {
      ...guard('gateway:manage'),
      schema: schemas.createRoute
    },
    async request => standard.route.create(authenticatePayload(request), request.body)
  );

  fastify.post(
    '/route/save',
    {
      ...guard('gateway:manage'),
      schema: schemas.saveRoute
    },
    async request => {
      await standard.route.save(authenticatePayload(request), request.body);
      return {};
    }
  );

  fastify.post(
    '/route/remove',
    {
      ...guard('gateway:manage'),
      schema: schemas.removeRoute
    },
    async request => {
      await standard.route.remove(authenticatePayload(request), request.body);
      return {};
    }
  );

  // ===== 实例：五段式 =====
  fastify.get(
    '/instance/list',
    {
      ...guard('gateway'),
      schema: schemas.listInstances
    },
    async request => standard.instance.list(authenticatePayload(request), normalizeQuery(request.query))
  );

  fastify.get(
    '/instance/detail',
    {
      ...guard('gateway'),
      schema: schemas.detailInstance
    },
    async request => standard.instance.detail(authenticatePayload(request), request.query)
  );

  fastify.post(
    '/instance/create',
    {
      ...guard('gateway:manage'),
      schema: schemas.createInstance
    },
    async request => standard.instance.create(authenticatePayload(request), request.body)
  );

  fastify.post(
    '/instance/save',
    {
      ...guard('gateway:manage'),
      schema: schemas.saveInstance
    },
    async request => {
      await standard.instance.save(authenticatePayload(request), request.body);
      return {};
    }
  );

  fastify.post(
    '/instance/remove',
    {
      ...guard('gateway:manage'),
      schema: schemas.removeInstance
    },
    async request => {
      await standard.instance.remove(authenticatePayload(request), request.body);
      return {};
    }
  );
};
