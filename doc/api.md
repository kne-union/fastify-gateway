### 命令行接口

本项目是 Fastify 插件，不提供可执行命令。开发时用 npm scripts：

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `npm test` | 命令 | 测试结果 | 运行单元测试（纯逻辑） |
| `npm run test:integration` | 命令 | 测试结果 | 运行集成测试（Fastify + sqlite + mock Kong + 真实 upstream） |
| `npm run test:all` | 命令 | 测试结果 | 单元与集成测试一起跑 |
| `npm run test:e2e` | 命令 | 测试结果 | 真实 Kong 端到端测试 |
| `npm run lint` | 命令 | 检查结果 | 对入口和 libs 下所有 js 做语法检查 |

使用者通过 `fastify.register()` 调用插件，不通过命令行。

### 程序化 API

#### 注册插件

```js
await fastify.register(require('@kne/fastify-gateway'), options);
```

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `name` | string | `'gateway'` | 命名空间名，决定 `fastify[name]` 和模块挂载位置 |
| `prefix` | string | `'/api/gateway'` | 管理接口前缀 |
| `dbTableNamePrefix` | string | `'t_'` | 数据表名前缀 |
| `plugins` | Array | `[]` | 自定义 Kong 插件转换器列表 |
| `getAuthenticate` | (type) => Function[] | 见下文 | 按功能分类返回认证中间件数组 |
| `getRouteRepository` | Function | `null` | 覆盖规则仓储实现 |
| `getInstanceRepository` | Function | `null` | 覆盖实例仓储实现 |
| `onRouteMatched` | Function | `null` | 规则匹配成功时的回调 |
| `onRevisionChanged` | Function | `null` | revision 变更回调，可注入 pub/sub 替代轮询 |
| `proxy` | object | 见下表 | 本地转发入口配置 |
| `kong` | object | 见下表 | Kong 入口配置 |
| `sync` | object | 见下表 | 同步 worker 配置 |
| `reconcile` | object | 见下表 | 全量对账配置 |
| `healthCheck` | object | 见下表 | 健康检查配置 |
| `loadBalance` | object | 见下表 | 负载均衡配置 |
| `instanceCleanup` | object | 见下表 | 实例清理配置 |

#### proxy 配置

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `enabled` | boolean | `true` | 是否启用本地转发入口 |
| `prefix` | string | `'/gw/api'` | 本地转发入口前缀 |
| `changeOrigin` | boolean | `true` | 转发时是否改写 Host |
| `http2` | boolean | `false` | 是否用 HTTP/2 转发 |
| `maxBodySize` | number | `10485760` | 请求体大小上限，单位字节 |

#### kong 配置

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `adminUrl` | string | `null` | Kong Admin 地址；不配则不启用 Kong 入口 |
| `token` | string \| { env: string } | `null` | Admin API token，支持从环境变量读取；写入配置对象后会自动脱敏 |
| `namePrefix` | string | `'fgw-'` | Kong 实体名前缀 |
| `requestTimeoutMs` | number | `5000` | Admin API 请求超时 |
| `syncMode` | string | `'async'` | `async` 变更即返回；`sync` 等待首次下发结果 |

#### sync 配置

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `maxRetries` | number | `8` | 同步失败最大重试次数 |
| `baseDelayMs` | number | `1000` | 退避起始延迟 |
| `maxDelayMs` | number | `60000` | 退避上限 |
| `jitterRatio` | number | `0.2` | 退避抖动比例 |
| `syncTimeoutMs` | number | `30000` | sync 模式等待下发的超时 |
| `syncWaitMs` | number | `5000` | 单次下发等待间隔 |
| `workerIntervalMs` | number | `1000` | 同步 worker 扫描间隔 |
| `reloadIntervalMs` | number | `3000` | revision 轮询间隔 |
| `immediateOnChange` | boolean | `true` | 变更写库后立即触发一次扫描 |
| `instanceId` | string | 自动生成 | 本副本标识，用于 CAS 抢占 |
| `onSyncFailed` | Function | `null` | 同步失败回调 |

#### reconcile 配置

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `concurrency` | number | `4` | 对账并发度 |
| `qps` | number | `20` | 对账限速 |
| `jitterMs` | number | `200` | 请求间抖动 |
| `batchPauseMs` | number | `30000` | 批次间暂停 |
| `intervalMs` | number | `300000` | 全量对账间隔，默认 5 分钟 |

#### healthCheck 配置

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `path` | string | `'/health'` | 健康探测路径 |
| `intervalMs` | number | `10000` | 探测间隔 |
| `timeoutMs` | number | `3000` | 单次探测超时 |
| `concurrency` | number | `4` | 探测并发度 |
| `unhealthyThreshold` | number | `3` | 连续失败几次判为不健康 |
| `healthyThreshold` | number | `2` | 连续成功几次判为健康 |
| `leaderLeaseMs` | number | `30000` | 探测权租约时长 |
| `drainTimeoutMs` | number | `10000` | 摘除前等待存量请求的时长 |

#### loadBalance 与 instanceCleanup 配置

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `loadBalance.defaultAlgorithm` | string | `'round-robin'` | 新规则缺省负载均衡算法 |
| `loadBalance.maxUpstreamSlots` | number | `1000` | 单服务最大上游槽位数 |
| `loadBalance.onOverflow` | string | `'reject'` | 超限策略，当前仅支持 reject |
| `instanceCleanup.graceMs` | number | `60000` | 实例无引用后的清理宽限期 |

#### 实例方法（fastify.gateway）

注册后通过 `fastify.gateway` 访问（若 `name` 改过则用 `fastify[name]`）：

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `config` | object | 合并后的配置 | 对外只读，token 已脱敏 |
| `routes` | Array | 当前生效规则 | 内存路由表快照 |
| `services` | object | 内部服务集合 | 含 route / instance / syncWorker 等 |
| `models` | object | 数据模型集合 | Sequelize 模型 |
| `adapters` | object | 适配器集合 | 含 kong / local |
| `utils` | object | 工具集合 | 含 metrics / translator / routeTable 等 |
| `sync()` | async () => object | `{ synced, reconcile }` | 排空待同步队列，有 Kong 时后台触发全量对账 |
| `retrySync(id)` | async (id) => object\|null | 规则或实例记录 | 手动重试某条失败记录，规则优先 |
| `syncStatus()` | async () => object | `{ routes, instances }` | 同步状态列表 |
| `export()` | async () => object | Kong declarative config | 导出当前生效配置的 Kong 声明式结构 |
| `instances(serviceName)` | async (name) => Array | 健康实例列表 | 查询某服务的健康实例 |
| `registerPlugin(name, impl)` | (name, impl) => void | 无 | 注册自定义 Kong 插件转换器 |
| `metrics.snapshot()` | () => object | 指标快照 | 取监控指标 |
| `metrics.reset()` | () => void | 无 | 清零指标 |

#### 认证注入（getAuthenticate）

```js
getAuthenticate: (type) => {
  const { authenticate } = fastify.account;
  if (type === 'gateway:manage') return [authenticate.user, authenticate.admin];
  return [authenticate.user];
}
```

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `type` | string | — | `gateway` 查看、`gateway:manage` 管理、`gateway:sync` 同步 |
| 返回值 | Function[] | `[]` | onRequest 中间件数组；未装 account 插件时默认为空数组 |

认证中间件可给 `request.tenantUserInfo` 赋值，规范五段式 Service 会把它作为首参 `authenticatePayload` 注入并据此做租户隔离。

### HTTP 接口

#### 既有 REST 路由（默认前缀 `/api/gateway`）

所有响应统一包成 `{ code, data }`（错误除外）。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/instances` | 注册实例，返回 201 |
| GET | `/instances` | 实例列表，支持 serviceName / limit / offset |
| DELETE | `/instances/:id` | 注销实例 |
| POST | `/instances/:id/weight` | 修改权重，body 为 `{ weight }` |
| GET | `/routes` | 规则列表，支持 draft / includePending / limit / offset |
| GET | `/routes/:id` | 规则详情，支持 draft |
| POST | `/routes` | 新建规则 |
| POST | `/routes/:id/save` | 修改规则 |
| DELETE | `/routes/:id` | 删除规则 |
| GET | `/sync-status` | 同步状态列表 |
| POST | `/sync-status/:id/retry` | 重试同步失败记录 |
| POST | `/sync-status/:id/abandon` | 逃生，body 为 `{ mode, operator, reason }` |
| POST | `/sync` | 排空待同步队列并触发全量对账 |

#### 规则字段（POST /routes 与 /routes/:id/save）

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `name` | string | 必填 | 规则名称 |
| `path` | string | 必填 | 转发路径，仅支持精确与前缀（`/user`、`/user/*`），正则与参数路由返回 422 |
| `serviceName` | string | 必填 | 目标服务名，须与实例注册的 serviceName 对应 |
| `methods` | string[] | 不过滤 | 匹配的 HTTP 方法 |
| `hosts` | string[] | 不过滤 | 匹配的 Host |
| `headers` | object | 无 | 匹配的请求头条件 |
| `stripPath` | boolean | `true` | 转发时是否剥离匹配前缀 |
| `regexPriority` | integer | `0` | 正则优先级 |
| `protocol` | string | `http` | 协议，http 或 https |
| `timeout` | object | 无 | 转发超时配置 |
| `retries` | integer | `0` | 转发重试次数 |
| `algorithm` | string | `round-robin` | 负载均衡算法 |
| `healthCheck` | object | 无 | 规则级健康检查配置 |
| `fallbackTargets` | array | 无 | 降级目标列表 |
| `plugins` | object[] | 无 | Kong 插件配置，每项须含 name |
| `version` | integer | — | 乐观锁版本号，不匹配返回 409 |

#### 实例字段（POST /instances）

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `serviceName` | string | 必填 | 所属服务名 |
| `url` | string | 必填 | 实例地址，须以 http:// 或 https:// 开头 |
| `weight` | integer | `100` | 负载均衡权重，正整数 |
| `healthPath` | string | 无 | 健康检查路径 |
| `metadata` | object | 无 | 扩展元数据 |

#### 规范五段式路由

读用 GET + query，写用 POST + body。列表统一 `filter / perPage / currentPage`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/route/list` | 规则列表，返回 `{ pageData, totalCount }` |
| GET | `/route/detail` | 规则详情，query 传 id |
| POST | `/route/create` | 创建规则，返回记录 |
| POST | `/route/save` | 修改规则，body 含 id，返回 `{}` |
| POST | `/route/remove` | 删除规则，body 含 id，返回 `{}` |
| GET | `/instance/list` | 实例列表，返回 `{ pageData, totalCount }` |
| GET | `/instance/detail` | 实例详情，query 传 id |
| POST | `/instance/create` | 注册实例，返回记录 |
| POST | `/instance/save` | 修改实例，返回 `{}` |
| POST | `/instance/remove` | 注销实例，返回 `{}` |

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `filter` | object | `{}` | 筛选条件，支持 serviceName、draft、includePending 等；query 里写 `filter.xxx` 会自动归一化 |
| `perPage` | number | `20` | 每页条数 |
| `currentPage` | number | `1` | 页码，从 1 开始 |
| `id` | string | 详情/修改/删除必填 | 记录 ID |

### 输出结构说明

#### 成功响应

既有 REST 路由返回 `{ code, data }`，`code` 为业务状态码（正常 200）：

```json
{ "code": 200, "data": { "id": "123", "name": "user" } }
```

规范五段式路由不套 `code`，直接返回数据：

| 操作 | 返回结构 | 说明 |
|---|---|---|
| `list` | `{ pageData, totalCount }` | 分页列表 |
| `detail` / `create` | 记录对象 | 单条数据 |
| `save` / `remove` | `{}` | 空对象 |

#### 错误响应

所有错误统一走分类处理，字段如下：

```json
{
  "error": "ValidationError",
  "name": "Error",
  "message": "body must have required property 'path'",
  "code": "FST_ERR_VALIDATION",
  "conflictId": null,
  "details": []
}
```

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| `error` | string | — | 错误分类：ValidationError / BusinessError / DuplicateError / DatabaseError / InternalError |
| `name` | string | `'Error'` | 原始错误名，兼容既有调用方 |
| `message` | string | — | 错误描述 |
| `code` | string | 可空 | 错误码，如 FST_ERR_VALIDATION |
| `conflictId` | string | 可空 | 冲突记录 ID |
| `details` | array | 可空 | AJV 校验详情 |

| 分类 | HTTP 状态 | 触发场景 |
|---|---|---|
| ValidationError | 400 | schema 校验失败 |
| BusinessError | 400 / 404 / 409 / 422 | 参数非法、记录不存在、路径非法、版本冲突 |
| DuplicateError | 409 | 唯一约束冲突 |
| DatabaseError | 500 | 其它数据库错误 |
| InternalError | 500 | 未知错误 |

#### 状态码约定

| 属性名 | 类型/参数 | 默认值/返回值 | 说明 |
|---|---|---|---|
| 200 | HTTP 状态 | 成功 | 读操作成功；sync 模式下写操作已生效 |
| 201 | HTTP 状态 | 成功 | REST 注册实例成功 |
| 202 | HTTP 状态 | 已接受 | async 模式写操作已入队，尚未生效 |
| 400 | HTTP 状态 | 客户端错误 | 参数校验失败 |
| 404 | HTTP 状态 | 客户端错误 | 记录不存在 |
| 409 | HTTP 状态 | 客户端错误 | 路径重复或版本冲突 |
| 422 | HTTP 状态 | 客户端错误 | path 格式非法 |
| 500 | HTTP 状态 | 服务端错误 | 数据库或未知错误 |
