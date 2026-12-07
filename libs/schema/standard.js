'use strict';

/**
 * 规范五段式路由的 OpenAPI schema（《Fastify 业务插件开发指南》4.x）。
 * tags 按「网关管理后台-模块」细分；列表用 filter / perPage / currentPage。
 */
const { str, num, any, obj, arr, success, empty } = require('./response');
const { entities } = require('./index');
const { route: routeShape, instance: instanceShape } = entities;

const pageData = (description, items) => ({
  type: 'object',
  nullable: true,
  additionalProperties: true,
  description,
  properties: {
    pageData: { type: 'array', nullable: true, description: '当前页数据', items },
    totalCount: num('符合条件的总数')
  }
});

const idBody = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', description: '记录 ID' } }
};

const listQuery = extra => ({
  type: 'object',
  properties: Object.assign(
    {
      filter: {
        type: 'object',
        description: '筛选条件对象',
        properties: {}
      },
      perPage: { type: 'number', description: '每页条数，默认 20' },
      currentPage: { type: 'number', description: '页码，从 1 开始' }
    },
    extra || {}
  )
});

const schemas = {
  listRoutes: {
    tags: ['网关管理后台-规则'],
    summary: '规则列表（规范五段式）',
    description: '按 filter / perPage / currentPage 分页查询规则，返回 { pageData, totalCount }。',
    query: listQuery({
      filter: {
        type: 'object',
        description: '筛选条件',
        properties: {
          serviceName: { type: 'string', description: '按目标服务名过滤' },
          draft: { type: 'boolean', description: '为 true 时返回草稿视图' },
          includePending: { type: 'boolean', description: '为 true 时纳入待生效 / 同步失败规则' }
        }
      }
    }),
    response: success('规则分页列表', pageData('规则分页结果', routeShape))
  },
  detailRoute: {
    tags: ['网关管理后台-规则'],
    summary: '规则详情（规范五段式）',
    description: '按 ID 查询规则详情，首参注入 authenticatePayload 并校验 tenantId。',
    query: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: '规则 ID' } }
    },
    response: success('规则详情', routeShape)
  },
  createRoute: {
    tags: ['网关管理后台-规则'],
    summary: '创建规则（规范五段式）',
    description: '创建转发规则，首参注入 authenticatePayload 自动注入 tenantId。',
    body: {
      type: 'object',
      required: ['name', 'path', 'serviceName'],
      properties: {
        name: { type: 'string', description: '规则名称' },
        path: { type: 'string', description: '转发路径' },
        serviceName: { type: 'string', description: '目标服务名' },
        methods: { type: 'array', description: '匹配的 HTTP 方法', items: { type: 'string', description: 'HTTP 方法' } },
        hosts: { type: 'array', description: '匹配的 Host', items: { type: 'string', description: '域名' } },
        headers: { type: 'object', description: '请求头匹配条件' },
        stripPath: { type: 'boolean', description: '是否剥离匹配前缀' },
        regexPriority: { type: 'integer', description: '正则优先级' },
        protocol: { type: 'string', description: '协议' },
        timeout: { type: 'object', description: '超时配置' },
        retries: { type: 'integer', description: '重试次数' },
        algorithm: { type: 'string', description: '负载均衡算法' },
        healthCheck: { type: 'object', description: '规则级健康检查配置' },
        fallbackTargets: { type: 'array', description: '降级目标列表' },
        plugins: { type: 'array', description: '插件配置列表' }
      }
    },
    response: success('创建成功，返回规则', routeShape)
  },
  saveRoute: {
    tags: ['网关管理后台-规则'],
    summary: '修改规则（规范五段式）',
    description: '按 ID 修改规则，body 中 id 与其他字段同级，Service 内用 omit 过滤不可修改字段。',
    body: {
      type: 'object',
      required: ['id'],
      properties: Object.assign(
        { id: { type: 'string', description: '规则 ID' } },
        {
          name: { type: 'string', description: '规则名称' },
          path: { type: 'string', description: '转发路径' },
          serviceName: { type: 'string', description: '目标服务名' },
          methods: { type: 'array', description: '匹配的 HTTP 方法', items: { type: 'string', description: 'HTTP 方法' } },
          hosts: { type: 'array', description: '匹配的 Host', items: { type: 'string', description: '域名' } },
          headers: { type: 'object', description: '请求头匹配条件' },
          stripPath: { type: 'boolean', description: '是否剥离匹配前缀' },
          regexPriority: { type: 'integer', description: '正则优先级' },
          protocol: { type: 'string', description: '协议' },
          timeout: { type: 'object', description: '超时配置' },
          retries: { type: 'integer', description: '重试次数' },
          algorithm: { type: 'string', description: '负载均衡算法' },
          healthCheck: { type: 'object', description: '规则级健康检查配置' },
          fallbackTargets: { type: 'array', description: '降级目标列表' },
          plugins: { type: 'array', description: '插件配置列表' }
        }
      )
    },
    response: empty('修改成功，返回空对象')
  },
  removeRoute: {
    tags: ['网关管理后台-规则'],
    summary: '删除规则（规范五段式）',
    description: '按 ID 删除规则，复用 detail 校验 tenantId。',
    body: idBody,
    response: empty('删除成功，返回空对象')
  },

  listInstances: {
    tags: ['网关管理后台-实例'],
    summary: '实例列表（规范五段式）',
    description: '按 filter / perPage / currentPage 分页查询服务实例，返回 { pageData, totalCount }。',
    query: listQuery({
      filter: {
        type: 'object',
        description: '筛选条件',
        properties: { serviceName: { type: 'string', description: '按服务名过滤' } }
      }
    }),
    response: success('实例分页列表', pageData('实例分页结果', instanceShape))
  },
  detailInstance: {
    tags: ['网关管理后台-实例'],
    summary: '实例详情（规范五段式）',
    description: '按 ID 查询实例详情，首参注入 authenticatePayload 并校验 tenantId。',
    query: {
      type: 'object',
      required: ['id'],
      properties: { id: { type: 'string', description: '实例 ID' } }
    },
    response: success('实例详情', instanceShape)
  },
  createInstance: {
    tags: ['网关管理后台-实例'],
    summary: '注册实例（规范五段式）',
    description: '注册服务实例，首参注入 authenticatePayload 自动注入 tenantId。',
    body: {
      type: 'object',
      required: ['serviceName', 'url'],
      properties: {
        serviceName: { type: 'string', description: '所属服务名' },
        url: { type: 'string', description: '实例访问地址' },
        weight: { type: 'integer', description: '负载均衡权重' },
        healthPath: { type: 'string', description: '健康检查路径' },
        metadata: { type: 'object', description: '实例元数据' }
      }
    },
    response: success('注册成功，返回实例', instanceShape)
  },
  saveInstance: {
    tags: ['网关管理后台-实例'],
    summary: '修改实例（规范五段式）',
    description: '按 ID 修改实例权重，body 中 id 与其他字段同级。',
    body: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: '实例 ID' },
        weight: { type: 'integer', description: '新权重' }
      }
    },
    response: empty('修改成功，返回空对象')
  },
  removeInstance: {
    tags: ['网关管理后台-实例'],
    summary: '注销实例（规范五段式）',
    description: '按 ID 注销实例，复用 detail 校验 tenantId。',
    body: idBody,
    response: empty('注销成功，返回空对象')
  }
};

module.exports = { schemas };
