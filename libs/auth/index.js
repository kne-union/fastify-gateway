'use strict';

/**
 * 按功能分类的权限验证（规范「getAuthenticate」章节）。
 *
 * - type 采用 `模块:操作` 命名：`gateway`（查看）、`gateway:manage`（管理）、`gateway:sync`（同步）
 * - 默认实现从宿主 fastify.account.authenticate 取 user / admin：
 *   - `:manage` 结尾的分类需 admin（宿主提供时）
 *   - 其余分类只需 user
 * - 宿主未安装 @kne/fastify-account 时返回空数组，保持本库在无账号体系部署下可用（零回归）
 * - 宿主可通过 options.getAuthenticate 完全覆盖
 */
function createGetAuthenticate(fastify) {
  return function getAuthenticate(type) {
    const account = fastify.account;
    const authenticate = account && account.authenticate;
    if (!authenticate || typeof authenticate.user !== 'function') return [];
    if (/:manage$/.test(type) && typeof authenticate.admin === 'function') {
      return [authenticate.user, authenticate.admin];
    }
    return [authenticate.user];
  };
}

/** 从认证后的 request 中提取 tenantUserInfo，缺省构造一个空上下文（兼容无租户场景） */
function authenticatePayload(request) {
  if (request && request.tenantUserInfo) return request.tenantUserInfo;
  if (request && request.userInfo) return request.userInfo;
  return {};
}

module.exports = { createGetAuthenticate, authenticatePayload };
