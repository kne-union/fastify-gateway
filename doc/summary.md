### 项目概述

`@kne/fastify-gateway` 是一个 Fastify 网关插件。它把转发规则存成一份数据库记录，再把这份记录同时投影到两个访问入口：接入 Kong 时同步给 Kong，应用进程内则用 `@fastify/reply-from` 自行转发。两个入口并行工作，你在管理接口里改一条规则，两个入口会在各自节奏下收敛到同一份配置。

插件本身不建数据库连接、不做登录鉴权。数据库由宿主注册 `@kne/fastify-sequelize` 提供，鉴权由宿主通过 `getAuthenticate` 注入。你的应用只负责告诉它"有哪些后端实例"和"哪些路径转发给谁"。

### 主要特性

#### 双入口并行

配了 `kong.adminUrl` 就有 Kong 入口；不配就走纯本地转发。两者可以同时存在，外部流量走 Kong 域名，内部流量走应用域名加 `proxy.prefix`。Kong 不可达时只告警降级，本地转发入口照常可用。

#### 服务自注册

服务实例在应用启动时通过管理接口上报，插件立即把它放进本地上游池；有 Kong 时再异步加入 Upstream targets，失败按指数退避重试。实例无需在 Kong 里手工维护。

#### 健康检查与摘除

插件统一探测实例健康状态，多副本下由 leader 租约保证只有一个副本在探测。不健康的实例立即从本地池摘除（先等存量请求 draining），在 Kong 侧以 weight=0 最终一致摘除。Kong 自带的 healthchecks 被强制关闭，避免两套机制打架。

#### 两阶段提交

规则变更先写入 `desiredState`，同步到 Kong 并确认成功后才提交为 `activePayload`。`activeVersion/activePayload` 是唯一生效快照，`syncStatus` 只表示下发进度、不参与生效判断。同步失败的记录留在队列里退避重试，最终失败可手动重试或逃生。

#### 多副本协调

同步任务用 CAS 抢占，避免多个副本重复下发；规则变更通过 `gateway_revision` 表广播生效快照，其他副本轮询该表更新内存路由表。

#### 负载均衡

支持 round-robin 与 weighted。weighted 按最大公约数归一化，超上限拒绝。同一服务下无规则引用的实例经过宽限期后自动清理。

#### 可观测与扩展

`fastify.gateway.metrics.snapshot()` 取指标、`reset()` 清零。提供 `getRouteRepository` / `getInstanceRepository` / `onRouteMatched` / `onRevisionChanged` 等扩展点，以及 `registerPlugin(name, impl)` 扩展 Kong 插件转换逻辑。

#### 两套管理接口契约

既有 REST 路由（`/routes`、`/instances` 等）保持兼容；另有一套符合团队《Fastify 业务插件开发指南》的五段式路由（`/route/*`、`/instance/*`），支持 `filter / perPage / currentPage` 分页和租户隔离。两套并存，按喜好选用。

### 使用场景

#### 新项目只做进程内转发

不配 Kong，配 `proxy.prefix`。服务启动时上报实例，调用管理接口建规则，流量打到本地转发入口即可。这是最轻的接入方式，适合内网服务、灰度环境和本地开发。

#### 已有 Kong 网关

配 `kong.adminUrl` 和 token，让插件接管 Kong 上的路由、Upstream 和插件配置。Kong 实体名统一带 `fgw-` 前缀，只管本系统创建的规则，不碰 Kong 上其他手工配置。适合逐步把 Kong 配置迁到数据库管理的场景。

#### Kong 与本地双入口

两个都配。外部流量走 Kong 享受插件生态，内部服务间调用走本地转发少一跳网络。规则一处维护，两处收敛。

#### 多实例部署

多个应用副本连同一个数据库。同步任务和健康检查自动选主，规则变更通过 revision 表广播到其他副本，不需要额外协调服务。

#### 租户隔离的 SaaS 网关

用五段式路由写入带 `tenantId` 的规则，在 `getAuthenticate` 里给 `request.tenantUserInfo` 赋值。Service 首参注入该上下文，详情和列表按租户过滤；既有 REST 路由创建的规则仍是不带租户归属的全局配置，对所有租户可见。

### 接入步骤

#### 安装依赖

```bash
npm i @kne/fastify-gateway
```

宿主需安装并注册 `@kne/fastify-sequelize`，插件依赖它建表和读写数据库。Node.js 要求 18 以上。

#### 注册插件

```js
const fastify = require('fastify')();

await fastify.register(require('@kne/fastify-sequelize'), {
  db: { dialect: 'postgres', host: '127.0.0.1', database: 'gateway' }
});

await fastify.register(require('@kne/fastify-gateway'), {
  prefix: '/api/gateway',
  proxy: { enabled: true, prefix: '/gw/api' },
  kong: { adminUrl: 'http://kong:8001', token: { env: 'KONG_ADMIN_TOKEN' } }
});

await fastify.listen({ port: 3000 });
```

插件准备好后会自动建表、加载生效规则到内存、启动同步 worker 和健康检查。

#### 上报服务实例

```js
await fastify.inject({
  method: 'POST',
  url: '/api/gateway/instances',
  payload: { serviceName: 'user-api', url: 'http://10.0.1.5:3000', weight: 100 }
});
```

#### 建转发规则

```js
await fastify.inject({
  method: 'POST',
  url: '/api/gateway/routes',
  payload: {
    name: 'user',
    path: '/user',
    serviceName: 'user-api',
    methods: ['GET'],
    stripPath: true
  }
});
```

之后访问 `http://应用域名/gw/api/user` 就会转发到 `user-api` 的健康实例。

### 配置要点

所有配置都有默认值，按对象深合并。常用配置项：

- `prefix`：管理接口前缀，默认 `/api/gateway`
- `proxy.prefix`：本地转发入口前缀，默认 `/gw/api`
- `kong.adminUrl`：不配则不启用 Kong 入口
- `kong.syncMode`：`async`（默认，变更即返回 202）或 `sync`（等待下发结果）
- `healthCheck.intervalMs`：健康探测间隔，默认 10 秒
- `getAuthenticate`：按功能分类返回认证中间件，宿主覆盖

### 安全边界

管理接口默认不鉴权。生产环境务必通过 `getAuthenticate` 注入认证，或把管理接口限制在内网。未注册 `@kne/fastify-account` 时默认返回空数组，既有部署不会因此报错，但也意味着接口完全开放。
