'use strict';

const createError = require('http-errors');

/**
 * 语义化错误集合（团队规范：用语义化错误 + 统一 setErrorHandler）。
 * 管理接口抛这些错误，由 index.js 的 errorHandler 统一转成响应。
 */
const errors = {
  BadRequest: createError.BadRequest,
  UnprocessableEntity: createError.UnprocessableEntity, // 422：path 子集校验
  Conflict: createError.Conflict // 409 乐观锁 / path 唯一
};

/** path 子集校验失败（正则/参数路由）→ 422 */
function invalidPath(path, reason) {
  return new errors.UnprocessableEntity(`无效的 path "${path}"：${reason}；本库仅支持精确匹配与前缀匹配`);
}

/** 乐观锁冲突 → 409 */
function versionConflict(id, expected, actual) {
  const err = new errors.Conflict(`记录 ${id} 版本冲突：期望 ${expected}，实际 ${actual}`);
  err.code = 'VERSION_CONFLICT';
  return err;
}

/** path 唯一冲突 → 409，附冲突规则 id */
function pathConflict(path, conflictId) {
  const err = new errors.Conflict(`path "${path}" 已被规则 ${conflictId} 占用`);
  err.code = 'PATH_CONFLICT';
  err.conflictId = conflictId;
  return err;
}

/** 加权槽位溢出（§9.2：保存期拒绝）→ 422 */
function upstreamOverflow(count, max) {
  const err = new errors.UnprocessableEntity(`加权实例展开槽位 ${count} 超过上限 ${max}，请调整权重`);
  err.code = 'UPSTREAM_OVERFLOW';
  return err;
}

module.exports = { ...errors, invalidPath, versionConflict, pathConflict, upstreamOverflow };
