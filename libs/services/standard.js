'use strict';

const omit = require('lodash/omit');

/**
 * 规范 Service 五件套（规范「Service 层设计 / Service 方法签名规范」）：
 * - 第一个参数始终为 authenticatePayload（含 tenantId），由 Controller 注入
 * - create / detail / save / remove / list
 * - save 用 lodash/omit 过滤 tenantId / createdAt / updatedAt 等不可修改字段
 * - detail 校验 tenantId 做租户隔离，save / remove 复用 detail 的鉴权逻辑
 * - list 用 filter / perPage / currentPage，返回 { pageData, totalCount }
 *
 * 与现有 REST 接口并存：现有方法完全不变，本模块提供符合规范的第二套契约。
 */
function createStandardServices({ routeService, instanceService }) {
  const routeRepo = routeService.repository;
  const instanceRepo = instanceService.repository;
  const IMMUTABLE = ['id', 'tenantId', 'createdAt', 'updatedAt'];

  const tenantOf = (auth) => (auth && auth.tenantId != null ? auth.tenantId : null);

  /**
   * 可见性判断：tenantId=null 的是全局配置（既有 REST 路由创建），对所有租户可见；
   * 带 tenantId 的租户数据仅本人可见。detail 与 list 共用本判断，避免同一条规则
   * 在详情里可读、在列表里却统计不到。
   */
  const visible = (row, tenantId) =>
    tenantId == null || row.tenantId == null || String(row.tenantId) === String(tenantId);

  /** 复用 detail 的鉴权：记录可见才允许操作 */
  function guarded(row, auth, label) {
    const tenantId = tenantOf(auth);
    if (!row || !visible(row, tenantId)) {
      const err = new Error(`${label}不存在`);
      err.statusCode = 404;
      throw err;
    }
    return row;
  }

  const route = {
    async create(auth, data) {
      const tenantId = tenantOf(auth);
      const payload = tenantId != null ? { ...data, tenantId } : data;
      const result = await routeService.save(payload);
      if (!result) return null;
      const row = await routeRepo.findById(result.id);
      return { ...result, tenantId: row ? row.tenantId : tenantId };
    },

    async detail(auth, { id }) {
      const row = guarded(await routeRepo.findById(id), auth, '规则');
      return routeRepo.present(row, true);
    },

    async save(auth, { id, ...data }) {
      guarded(await routeRepo.findById(id), auth, '规则');
      const result = await routeService.save(omit(data, IMMUTABLE), id);
      return result ? { ...result } : null;
    },

    async remove(auth, { id }) {
      guarded(await routeRepo.findById(id), auth, '规则');
      await routeService.remove(id);
      return {};
    },

    async list(auth, { filter = {}, perPage = 20, currentPage = 1 } = {}) {
      let rows = filter.includePending ? await routeRepo.findAllRules() : await routeRepo.findActive();
      const tenantId = tenantOf(auth);
      rows = rows.filter((r) => visible(r, tenantId));
      if (filter.serviceName) rows = rows.filter((r) => r.serviceName === filter.serviceName);
      const totalCount = rows.length;
      const pageData = rows
        .slice(perPage * (currentPage - 1), perPage * currentPage)
        .map((r) => routeRepo.present(r, !!filter.draft));
      return { pageData, totalCount };
    }
  };

  const instance = {
    async create(auth, data) {
      const tenantId = tenantOf(auth);
      const payload = tenantId != null ? { ...data, tenantId } : data;
      const result = await instanceService.register(payload);
      return result ? { ...result, tenantId } : null;
    },

    async detail(auth, { id }) {
      const row = guarded(await instanceRepo.findById(id), auth, '实例');
      return instanceService.present(row);
    },

    async save(auth, { id, ...data }) {
      guarded(await instanceRepo.findById(id), auth, '实例');
      const clean = omit(data, IMMUTABLE);
      if (clean.weight != null) await instanceService.changeWeight(id, clean.weight);
      return {};
    },

    async remove(auth, { id }) {
      guarded(await instanceRepo.findById(id), auth, '实例');
      await instanceService.unregister(id);
      return {};
    },

    async list(auth, { filter = {}, perPage = 20, currentPage = 1 } = {}) {
      let rows = await instanceRepo.findAll({ serviceName: filter.serviceName });
      const tenantId = tenantOf(auth);
      rows = rows.filter((r) => visible(r, tenantId));
      const totalCount = rows.length;
      const pageData = rows
        .slice(perPage * (currentPage - 1), perPage * currentPage)
        .map((r) => instanceService.present(r));
      return { pageData, totalCount };
    }
  };

  return { route, instance };
}

module.exports = { createStandardServices };
