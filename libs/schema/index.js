'use strict';

const { validatePath } = require('../utils/path');

/** 规则 desiredState 校验（服务层 JSON Schema 校验的轻量实现） */
function validateRouteDefinition(data) {
  const errors = [];
  if (!data || typeof data !== 'object') return ['请求体必须是对象'];
  if (!data.name || typeof data.name !== 'string') errors.push('name 必填且为字符串');
  if (data.path == null) {
    errors.push('path 必填');
  } else {
    try {
      validatePath(data.path);
    } catch (e) {
      errors.push(e.message);
    }
  }
  if (!data.serviceName || typeof data.serviceName !== 'string') errors.push('serviceName 必填');
  if (data.methods && !Array.isArray(data.methods)) errors.push('methods 必须是数组');
  if (data.hosts && !Array.isArray(data.hosts)) errors.push('hosts 必须是数组');
  if (data.headers && (typeof data.headers !== 'object' || Array.isArray(data.headers))) errors.push('headers 必须是对象');
  if (data.plugins && !Array.isArray(data.plugins)) {
    errors.push('plugins 必须是数组');
  } else if (data.plugins) {
    for (const p of data.plugins) {
      if (!p || typeof p.name !== 'string' || !p.name) {
        errors.push('plugins 每项必须有 name');
        break;
      }
    }
  }
  if (data.fallbackTargets && !Array.isArray(data.fallbackTargets)) {
    errors.push('fallbackTargets 必须是数组');
  } else if (data.fallbackTargets) {
    for (const t of data.fallbackTargets) {
      const url = typeof t === 'string' ? t : t && t.url;
      if (!url || !/^https?:\/\//.test(url)) {
        errors.push('fallbackTargets 每项必须是 http(s) URL 或 { url }');
        break;
      }
    }
  }
  if (data.algorithm && !['round-robin', 'weighted'].includes(data.algorithm)) {
    errors.push('algorithm 仅支持 round-robin / weighted');
  }
  return errors;
}

/** 实例注册校验 */
function validateInstance(data) {
  const errors = [];
  if (!data || typeof data !== 'object') return ['请求体必须是对象'];
  if (!data.serviceName) errors.push('serviceName 必填');
  if (!data.url) errors.push('url 必填');
  if (data.url && !/^https?:\/\//.test(data.url)) errors.push('url 必须以 http:// 或 https:// 开头');
  if (data.weight != null && (!Number.isInteger(data.weight) || data.weight < 1)) errors.push('weight 必须是正整数');
  if (data.healthPath && !String(data.healthPath).startsWith('/')) errors.push('healthPath 必须以 / 开头');
  return errors;
}

const { str, num, bool, any, obj, arr, success, empty } = require('./response');

// ===== OpenAPI 通用描述结构（字段类型宽松、nullable，仅用于文档，不改变序列化输出） =====

// 统一响应包装：全部管理接口返回 { code, data }
const dataOf = (description, properties) => obj('业务数据', properties || undefined);
// wrapped 返回单个状态码 schema（不含 200 键），供 response: { 200: wrapped(...) } 组合
const wrapped = (description, dataSchema) =>
  Object.assign(
    {},
    obj('统一响应', {
      code: num('业务状态码，固定为 200'),
      data: dataSchema || { description: '业务数据' }
    }),
    { description }
  );

// 同步状态字段（规则与实例共用）
const syncFields = {
  id: any('记录 ID'),
  syncStatus: str('同步状态：pending 待下发 / syncing 下发中 / synced 已生效 / failed 失败'),
  pendingAction: str('待执行动作：create / update / delete，无待办时为 null'),
  activeVersion: num('已生效版本号'),
  desiredVersion: num('期望版本号'),
  hasPendingChange: bool('是否有未生效的变更（desiredVersion > activeVersion）'),
  version: num('乐观锁版本号'),
  createdAt: any('创建时间'),
  updatedAt: any('更新时间')
};

// 实例对象（services/instance.js present 的返回结构）
const instance = obj('服务实例', {
  id: any('实例 ID'),
  serviceName: str('所属服务名'),
  url: str('实例访问地址，http(s) 开头'),
  weight: num('负载均衡权重，正整数，缺省 100'),
  status: str('健康状态：healthy / unhealthy'),
  healthPath: str('健康检查路径，以 / 开头'),
  metadata: any('实例扩展元数据（JSON）'),
  activeVersion: num('已生效版本号'),
  pendingAction: str('待执行动作，无待办时为 null'),
  syncStatus: str('同步状态'),
  lastCheckedAt: any('最近一次健康检查时间'),
  version: num('乐观锁版本号')
});

// 规则对象（route-repository.js present 的返回结构）
const route = obj(
  '转发规则',
  Object.assign({}, syncFields, {
    name: str('规则名称；默认视图取生效快照值，draft 视图取草稿值'),
    payload: any('生效的业务定义（RouteDefinition）：path / serviceName / methods / hosts / plugins 等'),
    path: str('转发路径，仅支持精确与前缀（/user、/user/*）'),
    serviceName: str('目标服务名'),
    methods: arr('匹配的 HTTP 方法', { type: 'string' }),
    hosts: arr('匹配的 Host 列表', { type: 'string' }),
    headers: any('匹配的请求头条件（JSON）'),
    stripPath: bool('转发时是否剥离匹配前缀'),
    regexPriority: num('正则优先级'),
    protocol: str('协议：http / https'),
    timeout: any('超时配置（JSON）'),
    retries: num('重试次数'),
    algorithm: str('负载均衡算法：round-robin / weighted'),
    healthCheck: any('规则级健康检查配置（JSON）'),
    fallbackTargets: arr('降级目标列表', any('降级目标地址或 { url }')),
    plugins: arr(
      'Kong 插件配置列表',
      obj('插件配置', {
        name: str('插件名称'),
        config: any('插件配置（JSON）')
      })
    )
  })
);

const idParams = {
  type: 'object',
  required: ['id'],
  properties: { id: { type: 'string', description: '记录 ID' } }
};

// ===== Fastify JSON Schema（管理接口） =====

// 规则请求体：保留原校验约束（required / enum / minimum / items），仅补 description
const routeBody = {
  type: 'object',
  required: ['name', 'path', 'serviceName'],
  properties: {
    name: { type: 'string', description: '规则名称，必填' },
    path: { type: 'string', description: '转发路径，必填；仅支持精确与前缀（/user、/user/*），正则与参数路由被拒绝（422）' },
    serviceName: { type: 'string', description: '目标服务名，必填，须与实例注册的 serviceName 对应' },
    methods: { type: 'array', description: '匹配的 HTTP 方法列表，缺省不过滤', items: { type: 'string', description: 'HTTP 方法，如 GET / POST' } },
    hosts: { type: 'array', description: '匹配的 Host 列表，缺省不过滤', items: { type: 'string', description: '域名，如 example.com' } },
    headers: { type: 'object', description: '匹配的请求头条件（JSON 对象）' },
    stripPath: { type: 'boolean', description: '转发时是否剥离匹配前缀' },
    regexPriority: { type: 'integer', description: '正则优先级' },
    protocol: { type: 'string', description: '协议', enum: ['http', 'https'] },
    timeout: { type: 'object', description: '转发超时配置（JSON 对象）' },
    retries: { type: 'integer', description: '转发重试次数', minimum: 0 },
    algorithm: { type: 'string', description: '负载均衡算法', enum: ['round-robin', 'weighted'] },
    healthCheck: { type: 'object', description: '规则级健康检查配置（JSON 对象）' },
    fallbackTargets: { type: 'array', description: '降级目标列表，每项为 http(s) URL 或 { url }' },
    plugins: {
      type: 'array',
      description: 'Kong 插件配置列表，每项须含 name',
      items: { type: 'object', description: '插件配置', properties: { name: { type: 'string', description: '插件名称' }, config: { type: 'object', description: '插件配置（JSON 对象）' } } }
    },
    version: { type: 'integer', description: '乐观锁版本号；修改已有规则时传入，版本不匹配返回 409' }
  }
};

// 实例请求体
const instanceBody = {
  type: 'object',
  required: ['serviceName', 'url'],
  properties: {
    serviceName: { type: 'string', description: '所属服务名，必填' },
    url: { type: 'string', description: '实例访问地址，必填，须以 http:// 或 https:// 开头' },
    weight: { type: 'integer', description: '负载均衡权重，正整数，缺省 100', minimum: 1 },
    healthPath: { type: 'string', description: '健康检查路径，须以 / 开头' },
    metadata: { type: 'object', description: '实例扩展元数据（JSON 对象）' }
  }
};

// 请求 schema（body / query / params）拆出，供各路由组合，避免重复
const routeBodySchema = { body: routeBody };
const instanceBodySchema = { body: instanceBody };

// 各路由完整 schema：tags 按「网关-模块」细分（4.1），含 summary/description/response
const schemas = {
  // ---- 服务注册 ----
  registerInstance: {
    tags: ['网关-实例'],
    summary: '注册服务实例',
    description: '上报一个服务实例并立即加入本地上游池；有 Kong 时异步加入 Upstream targets（失败退避重试）。',
    ...instanceBodySchema,
    response: {
      200: wrapped('实例注册成功，返回实例详情'),
      201: wrapped('实例注册成功（HTTP 201），返回实例详情'),
      400: { description: '参数校验失败' }
    }
  },
  unregisterInstance: {
    tags: ['网关-实例'],
    summary: '注销服务实例',
    description: '先等待存量请求处理完成（draining）再摘除实例。有 Kong 时标为待删除并最终一致摘除，无 Kong 时立即物理删除。',
    params: idParams,
    response: {
      200: wrapped('注销成功，返回 { id, physical }，physical 表示是否物理删除'),
      404: { description: '实例不存在' }
    }
  },
  changeWeight: {
    tags: ['网关-实例'],
    summary: '修改实例权重',
    description: '修改实例负载均衡权重，本地立即生效，有 Kong 时最终一致同步。',
    params: idParams,
    body: {
      type: 'object',
      properties: { weight: { description: '新权重，正整数' } }
    },
    response: {
      200: wrapped('修改成功，返回实例详情'),
      400: { description: 'weight 不是正整数' },
      404: { description: '实例不存在' }
    }
  },
  listInstances: {
    tags: ['网关-实例'],
    summary: '实例列表',
    description: '查询实例列表，可按服务名过滤；传 limit / offset 时分页，否则返回全部。',
    query: {
      type: 'object',
      properties: {
        serviceName: { description: '按服务名过滤，不传则返回全部实例' },
        limit: { description: '返回条数上限，不传则不分页' },
        offset: { description: '起始偏移量，不传则不分页' }
      }
    },
    response: { 200: wrapped('实例数组', arr('实例列表', instance)) }
  },

  // ---- 规则管理 ----
  listRoutes: {
    tags: ['网关-规则'],
    summary: '规则列表',
    description: '默认只返回生效规则；draft=true 返回草稿视图，includePending=true 纳入待生效 / 同步失败规则。',
    query: {
      type: 'object',
      properties: {
        draft: { description: '为 true 时返回最新草稿意图而非生效快照' },
        includePending: { description: '为 true 时纳入 pending / failed 规则' },
        limit: { description: '返回条数上限，不传则不分页' },
        offset: { description: '起始偏移量，不传则不分页' }
      }
    },
    response: { 200: wrapped('规则数组', arr('规则列表', route)) }
  },
  getRoute: {
    tags: ['网关-规则'],
    summary: '规则详情',
    description: '按 ID 查询单条规则，默认返回生效快照，draft=true 返回草稿视图。',
    params: idParams,
    query: {
      type: 'object',
      properties: { draft: { description: '为 true 时返回最新草稿意图而非生效快照' } }
    },
    response: {
      200: wrapped('规则详情'),
      404: { description: '规则不存在' }
    }
  },
  saveRoute: {
    tags: ['网关-规则'],
    summary: '新建规则',
    description: '两阶段提交：先写 desiredState，同步 Kong 确认后提交 activePayload。异步模式返回 202；sync 模式下已生效返回 200、未生效仍 202。path 非法返回 422，同 path 重复返回 409。',
    ...routeBodySchema,
    response: {
      200: wrapped('规则已生效，返回规则详情（sync 模式）'),
      202: wrapped('规则已受理但未生效，返回规则详情'),
      400: { description: '参数校验失败' },
      409: { description: 'path 已被占用或版本冲突' },
      422: { description: 'path 子集非法（正则 / 参数路由）' }
    }
  },
  updateRoute: {
    tags: ['网关-规则'],
    summary: '修改规则',
    description: '按 ID 修改规则，走与新建相同的两阶段提交；可传 version 做乐观锁，版本不匹配返回 409。',
    params: idParams,
    ...routeBodySchema,
    response: {
      200: wrapped('规则已生效，返回规则详情（sync 模式）'),
      202: wrapped('规则已受理但未生效，返回规则详情'),
      400: { description: '参数校验失败' },
      404: { description: '规则不存在' },
      409: { description: 'path 冲突或版本不匹配' },
      422: { description: 'path 子集非法' }
    }
  },
  removeRoute: {
    tags: ['网关-规则'],
    summary: '删除规则',
    description: '两阶段删除，只删规则自身不动实例。未生效规则物理删除并补偿清理 Kong 残留实体；已生效规则标为待删除并最终一致摘除。',
    params: idParams,
    response: {
      200: wrapped('删除完成（sync 模式且已同步）'),
      202: wrapped('删除已受理，返回 { id, physical }'),
      404: { description: '规则不存在' }
    }
  },

  // ---- 同步状态 ----
  syncStatus: {
    tags: ['网关-同步'],
    summary: '同步状态列表',
    description: '查询规则与实例的非 synced 记录，用于管理界面展示待下发 / 同步失败项。',
    response: {
      200: wrapped(
        '同步状态',
        obj('同步状态分组', {
          routes: arr('规则同步状态列表', route),
          instances: arr('实例同步状态列表', instance)
        })
      )
    }
  },
  retrySync: {
    tags: ['网关-同步'],
    summary: '重试同步',
    description: '手动重试某条同步失败的记录，同 ID 先按规则重试、未命中再按实例重试。规则重试会立即触发一轮收敛。',
    params: idParams,
    response: {
      200: wrapped('重试已受理，返回规则或实例详情'),
      404: { description: '规则与实例均未找到该 ID' }
    }
  },
  abandonSync: {
    tags: ['网关-同步'],
    summary: '放弃同步失败',
    description: '对同步失败的规则做逃生处理：keep 保留失败现场等待后续重试，force-local 强制以本地状态为生效快照。',
    params: idParams,
    body: {
      type: 'object',
      properties: {
        mode: { description: '逃生模式：keep 保留失败现场 / force-local 强制以本地为准' },
        operator: { description: '操作人标识，缺省 unknown' },
        reason: { description: '放弃原因说明' }
      }
    },
    response: {
      200: wrapped('放弃成功，返回规则详情'),
      400: { description: 'mode 不是 keep 或 force-local' },
      404: { description: '规则不存在' }
    }
  },
  sync: {
    tags: ['网关-同步'],
    summary: '触发同步',
    description: '立即排空待同步队列；有 Kong 时后台触发一轮全量对账（限速、不阻塞响应，已在途则并入该轮）。',
    response: {
      200: wrapped(
        '同步已触发',
        obj('触发结果', {
          triggered: bool('是否已触发'),
          reconcile: str('对账状态：started 已启动 / skipped 无 Kong 跳过')
        })
      )
    }
  }
};

module.exports = {
  validateRouteDefinition,
  validateInstance,
  routeSchema: routeBodySchema,
  instanceSchema: instanceBodySchema,
  schemas,
  // 供规范五段式路由复用实体描述结构
  entities: { route, instance }
};
