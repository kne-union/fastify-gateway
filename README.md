# @kne/fastify-gateway

Fastify 网关插件：维护一份转发规则（唯一事实源），同时投影到两个并行访问入口——**有 Kong 时同步给 Kong**、**应用内用 `@fastify/reply-from` 自行转发**（`@fastify/http-proxy` 生态）。服务由应用启动时自注册；健康检查由本库统一探测；鉴权由宿主处理。

完整设计见同目录的 `fastify-gateway-design.md`（本库按设计稿全功能实现）。

## 安装

```bash
npm i @kne/fastify-gateway
```

宿主需先注册 `@kne/fastify-sequelize`（本库不自建数据库连接）。

## 快速开始

```js
const fastify = require('fastify')();

// 1. 宿主提供数据库连接
await fastify.register(require('@kne/fastify-sequelize'), {
  db: { dialect: 'postgres', host: '...', database: '...' }
});

// 2. 注册网关插件
await fastify.register(require('@kne/fastify-gateway'), {
  prefix: '/api/gateway',          // 管理接口前缀（可配）
  proxy: {
    enabled: true,
    prefix: '/gw/api'              // proxy 转发入口前缀（可配，非写死）
  },
  kong: {
    adminUrl: 'http://kong:8001',  // 配了才有 Kong 入口；不配走无 Kong 快速通道
    token: { env: 'KONG_ADMIN_TOKEN' },
    namePrefix: 'fgw-'
  }
});

await fastify.listen({ port: 3000 });
```

两个入口并行：外部访问 Kong 域名走 Kong；访问 `应用域名 + proxy.prefix + 规则 path` 走本库 proxy。配了 Kong 也不影响 proxy 入口；只配 proxy 时无需 Kong。

## 服务自注册

应用启动时上报实例：

```js
await fastify.inject({
  method: 'POST',
  url: '/api/gateway/instances',
  payload: { serviceName: 'user-api', url: 'http://10.0.1.5:3000', weight: 100 }
});
```

实例本地立即进入上游池；有 Kong 时异步加入 Upstream targets（失败退避重试）。

## 规则管理

```js
// 新建规则（两阶段提交：先 desiredState，同步 Kong 确认后提交 activePayload）
POST /api/gateway/routes
{
  "name": "user",
  "path": "/user",
  "serviceName": "user-api",
  "methods": ["GET"],
  "stripPath": true,
  "algorithm": "round-robin",
  "plugins": [{ "name": "rate-limit", "config": { "minute": 100 } }]
}

GET  /api/gateway/routes             // 默认返回生效值 activePayload
GET  /api/gateway/routes?draft=true  // 编辑草稿
DELETE /api/gateway/routes/:id       // 两阶段删除（只删规则自身，不动实例）
```

`path` 仅支持精确与前缀匹配（`/user`、`/user/*`），正则与参数路由保存时 422 拒绝；同 path 第二条规则 409。

## 同步状态与逃生

```js
GET  /api/gateway/sync-status                    // 非 synced 记录
POST /api/gateway/sync-status/:id/retry          // 手动重试
POST /api/gateway/sync-status/:id/abandon        // { mode: 'keep' | 'force-local' }
POST /api/gateway/sync                           // 排空待同步队列 + 后台触发全量对账（已在跑则并入该轮）
```

## 实例方法（fastify.gateway）

| 方法 | 说明 |
|------|------|
| `sync()` | 排空待同步队列（有 Kong 时后台触发全量对账，已在跑则并入该轮） |
| `retrySync(id)` | 手动重试某条失败记录 |
| `syncStatus()` | 同步状态列表 |
| `export()` | 导出 Kong declarative config |
| `instances(serviceName)` | 某服务健康实例列表 |
| `routes` | 当前生效规则 |
| `registerPlugin(name, impl)` | 扩展插件 |
| `metrics` | 指标对象（`snapshot()` 取数、`reset()` 清零） |

## 关键设计点

- **唯一事实源**：DB 中的 `activeVersion/activePayload` 是生效快照，两入口共用；`syncStatus` 只表示进度，不参与生效判断。
- **两阶段提交**：变更写 `desiredState` → 同步 Kong → 成功后提交 `activePayload`；失败指数退避，最终 `failed` 可手动重试/逃生。
- **健康检查**：本库统一探测（leader 租约单点），Kong healthchecks 强制关闭；摘除本地立即、Kong 最终一致（weight=0）。
- **多副本**：同步任务 CAS 抢占；`gateway_revision` 广播生效快照；探测权 leader 租约抢占/续约/接管。
- **负载均衡**：round-robin / weighted（Kong 免费版能力），weighted 按最大公约数归一化，超上限拒绝。
- **确定性命名**：Kong 实体名 `fgw-<ruleId>`，只管本系统规则，不碰 Kong 上其他配置。
- **安全边界**：管理接口默认不鉴权；宿主可通过 `getAuthenticate` 注入认证（见下）。

## 符合《Fastify 业务插件开发指南》的扩展能力

本库提供两套管理接口契约：**既有 REST 路由**（`/routes`、`/instances` 等）完全保持兼容；**新增规范五段式路由**（`/route/*`、`/instance/*`）按团队规范实现，二者并存。

### 认证与权限（getAuthenticate）

按功能分类返回认证中间件数组，宿主可完全覆盖：

```js
await fastify.register(require('@kne/fastify-gateway'), {
  getAuthenticate: (type) => {
    const { authenticate } = fastify.account;
    // type: gateway（查看）| gateway:manage（管理）| gateway:sync（同步）
    if (type === 'gateway:manage') return [authenticate.user, authenticate.admin];
    return [authenticate.user];
  }
});
```

未安装 `@kne/fastify-account` 时默认返回空数组，既有部署无需改动。认证中间件可为 `request.tenantUserInfo` 赋值，规范 Service 会首参注入它并据此做租户隔离。

### 规范五段式路由

```
GET  /api/gateway/route/list?filter.serviceName=svc&perPage=20&currentPage=1
GET  /api/gateway/route/detail?id=<id>
POST /api/gateway/route/create        { name, path, serviceName, ... }
POST /api/gateway/route/save          { id, name, ... }   // 返回 {}
POST /api/gateway/route/remove        { id }              // 返回 {}

GET  /api/gateway/instance/list|detail
POST /api/gateway/instance/create|save|remove
```

- 读用 GET + query，写用 POST + body；列表统一 `filter / perPage / currentPage`，返回 `{ pageData, totalCount }`
- 规则默认列生效快照；`filter.includePending=true` 纳入 pending / failed，`filter.draft=true` 取草稿视图
- Service 首参为 `authenticatePayload`（`request.tenantUserInfo`），`detail` 校验 `tenantId` 做数据隔离，`save` 用 `lodash/omit` 过滤不可修改字段
- 显式租户数据通过规范路由写入（模型有可选 `tenantId` 列）；既有 REST 路由创建的是全局配置，不带租户归属

### 错误响应分类

| 场景 | `error` | HTTP |
|------|---------|------|
| schema 校验失败 | `ValidationError` | 400 |
| 业务错误（4xx） | `BusinessError` | 400/404/409/422 |
| 唯一约束冲突 | `DuplicateError` | 409 |
| 其它 DB 错误 | `DatabaseError` | 500 |
| 未知错误 | `InternalError` | 500 |

响应同时保留 `name`（原始错误名）、`code`、`conflictId` 字段，兼容既有调用方。

## 测试

```bash
npm test              # 单元测试（纯逻辑）
npm run test:integration  # 集成测试（Fastify + sqlite + mock Kong + 真实 upstream）
npm run test:all      # 全部
```
