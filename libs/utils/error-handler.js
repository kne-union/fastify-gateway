'use strict';

/**
 * 统一错误响应处理器工厂（《Fastify 业务插件开发指南》「错误处理」）。
 *
 * 每个 controller 子作用域各自调用本工厂注册 setErrorHandler：
 * - 保证既有 REST 路由与规范五段式路由返回同一分类格式
 * - 不覆盖宿主的全局 handler（setErrorHandler 的作用域仅限注册它的子作用域）
 *
 * 分类顺序：validation → 唯一约束 → 其它 Sequelize → 业务(4xx) → 未知(500)。
 * 返回的 name / code / conflictId / details 为既有字段，保留避免调用方解析失败。
 */
function createErrorHandler({ logger } = {}) {
  return async function errorHandler(error, request, reply) {
    const status = error.statusCode || error.status || 500;
    if (status >= 500 && logger && logger.error) logger.error(error);

    let category;
    if (error.validation) category = 'ValidationError';
    else if (error.name === 'SequelizeUniqueConstraintError') category = 'DuplicateError';
    else if (error.name && error.name.startsWith('Sequelize')) category = 'DatabaseError';
    else if (status >= 400 && status < 500) category = 'BusinessError';
    else category = 'InternalError';

    return reply.code(status).send({
      error: category,
      name: error.name || 'Error',
      message: error.message,
      code: error.code,
      conflictId: error.conflictId,
      details: error.validation
    });
  };
}

module.exports = { createErrorHandler };
