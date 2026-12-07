# Fastify 网关库设计方案

> 包名：`@kne/fastify-gateway`。一个 Fastify 插件式网关库，维护一份转发规则（唯一事实源），投影到两个并行访问入口：**有 Kong 时同步给 Kong** 由 Kong 转发，**同时在应用内用 `@fastify/http-proxy` 自行转发**。服务由应用启动时自注册；鉴权由 Kong 侧插件或宿主 Fastify 处理，本库不涉及。

## 目录

- [1. 场景示例](#1-场景示例本库要解决什么) · [2. 整体架构](#2-整体架构) · [3. 设计决策](#3-设计决策)
- [4. 两个访问入口](#4-两个访问入口详细设计)（4.1 Kong 入口 / 4.2 proxy 入口 / 4.3 两者关系）
- [5. 服务注册接口](#5-服务注册接口服务发现接口) · [6. 健康检查与摘除](#6-健康检查与摘除)
- [7. 转发规则设计](#7-转发规则设计对齐-kong-概念模型)（对齐 Kong：概念模型 / 字段 / 映射 / 匹配 / 翻译 / 同步）
- [8. 同步状态机](#8-同步状态机两阶段提交--快照生效--多副本抢占)（两阶段提交·快照生效·多副本抢占·退避·失败恢复·跨副本广播）
- [9. 负载均衡](#9-负载均衡设计) · [10. 插件系统](#10-插件系统两入口复用)
- [11. 数据模型](#11-数据模型) · [12. 团队规范对齐](#12-团队规范对齐依据-kne-prompts-fastify-libs) · [13. 目录结构](#13-目录结构按团队规范)
- [14. 配置项](#14-配置项插件注册) · [15. API Surface](#15-api-surface) · [16. 可观测性](#16-可观测性)
- [17. 安全边界](#17-安全边界红线) · [18. 测试策略](#18-测试策略) · [19. 分期实施](#19-分期实施)

## 1. 场景示例（本库要解决什么）

- **Kong 入口**：外部访问 `api.kong.example.com/xxx`（示例域名，Kong 侧监听），由 Kong 转发。配了 `kong.adminUrl` 才有此入口；本库把规则和实例同步到 Kong。
- **应用 proxy 入口**：外部访问 `应用域名 + proxy.prefix + 规则 path`，由本库 `@fastify/http-proxy` 转发。`proxy.prefix` 完全可配（示例 `/gw/api`，非写死）。
- **两个入口并行**：配了 Kong 时两者同时生效，按访问地址区分；没配 Kong 时只有 proxy 入口。规则不区分"走哪个入口"，而是统一投影到两个入口。

> 关键：不是"规则选一个数据面"，而是**一条规则同时投影到两个入口**。所有路径前缀（管理接口、proxy 入口、健康检查）都是配置项，相互独立。

## 2. 整体架构

```
       ┌────────────────────────────────────────────────────────┐
       │  数据库（唯一事实源）                                    │
       │  · gateway_route    规则 + 生效快照 + 同步队列字段        │
       │  · gateway_service  实例 + 健康状态 + 同步队列字段        │
       │  生效视图 = activeVersion > 0 且未软删（与同步进度解耦）   │
       └──────────────────┬─────────────────────────────────────┘
                          │ 读生效快照（activePayload）+ 健康实例
                          │ （启动时即可用，不依赖 Kong）
                          ▼
       ┌────────────────────────────────────────────────────────┐
       │  @kne/fastify-gateway（控制面）                          │
       │  · 规则管理接口 → 写 desiredState（两阶段①）              │
       │  · 服务注册接口 ← 应用启动时调用                          │
       │  · 健康探测 → 统一由本库探测（gateway_leader 租约选出的    │
       │     leader 独占；Kong 自带 healthchecks 关闭）             │
       │  · 同步 worker（多副本 CAS 抢占）→ 调 Kong → 提交/退避/失败│
       │  · 生效版本广播（gateway_revision 轮询，各副本重载路由表） │
       │  · 负载均衡策略 → targets / upstream 选择                 │
       └───────┬──────────────────────────┬─────────────────────┘
               │                          │
      [配了 kong.adminUrl]           [proxy.enabled，默认 true]
               │                          │
               ▼                          ▼
   ┌───────────────────────────┐  ┌──────────────────────────────┐
   │ Kong 入口（KongAdapter）   │  │ 应用 proxy 入口（LocalAdapter）│
   │ · 规则 → Service/Route     │  │ · 单一通配路由 + 内存路由表    │
   │ · 实例 → Upstream targets  │  │   最长前缀匹配，热改不重注册    │
   │ · 健康 → 只收本库下发的     │  │ · 健康 → 本库统一探测结果      │
   │   weight（hc 已关闭）      │  │   （leader 探测后写库）        │
   │ · 负载均衡 → algorithm     │  │ · 负载均衡 → upstream 数组      │
   └─────────────┬─────────────┘  └──────────────┬───────────────┘
                 ▼                               ▼
      Kong 域名（Kong 转发）            应用域名 + proxy.prefix（本库转发）

  注：认证由 Kong 侧配置 / 宿主 Fastify 中间件处理，不在本库
```

## 3. 设计决策

| # | 决策项 | 结论 |
|---|--------|------|
| 1 | 包名 | `@kne/fastify-gateway` |
| 2 | 核心职责 | 维护一份转发规则（唯一事实源），投影到两个并行访问入口 |
| 3 | Kong 入口 | 配了 `kong.adminUrl` 才有；外部访问 Kong 域名，规则+实例同步到 Kong |
| 4 | 应用 proxy 入口 | 前缀由 `proxy.prefix` 配置，不写死；本库 `@fastify/http-proxy` 转发，可开关 `proxy.enabled` |
| 5 | 服务来源 | 应用启动时调服务注册接口上报实例；不对接第三方注册中心 |
| 6 | Kong 注册时机 | 服务注册接口被调用时把实例注册到 Kong Upstream targets |
| 7 | Kong 摘除时机 | 健康判定失败时从 Kong 摘除，同时从本地 proxy 摘除 |
| 8 | 健康检查 | 统一由本库探应用的健康检查接口（团队应用规范每应用都有），路径可配默认 `/health`；**关闭 Kong 自带 healthchecks** |
| 9 | 配置存储 | 写数据库；连接由宿主注册 `@kne/fastify-sequelize` 传入，本库不自建 |
| 10 | 鉴权 | 由 Kong 侧插件 / 宿主 Fastify 中间件处理，本库不提供 |
| 11 | 转发规则模型 | 对齐 Kong 的 Service/Route/Upstream/Target/Plugin 概念 |
| 12 | 负载均衡 | 策略在规则里配置，翻译到 Kong `upstream.algorithm` / proxy `upstream` 数组；按 Kong 免费版能力支持 round-robin + weighted |
| 13 | Kong 版本 | 免费版（OSS）；不使用企业版专有的 least-connections / consistent-hashing |
| 14 | 来源判断 | 以本地库为准：库里有的规则/实例就是要管的，Kong 上其他配置一律不碰；归属靠确定性命名（Kong 实体名由本系统规则 id 派生），不用 tag |
| 15 | 变更同步协议 | 两阶段提交：变更先写 `desiredState` → 同步 Kong → 成功后提交为生效快照；失败指数退避重试，最终失败标记 `failed` |
| 16 | 删除同步 | 库内规则/实例删除 → 标记 `pending(delete)` → Kong 同步删除成功 → 本地软删除；失败按 15 重试/标记 |
| 17 | **生效与同步解耦** | 生效看 `activeVersion`/`activePayload`（已确认快照），同步看 `syncStatus`（进度）；两个正交维度分别建模，生效视图不过滤 `syncStatus` |
| 18 | **无 Kong 快速通道** | `kong.adminUrl == null` 时变更落库即提交为生效快照并置 `synced`，不发 Kong 调用；worker 照常启动但只做本地提交（兼作失败自愈），对账定时器不创建 |
| 19 | **多副本并发** | 同步任务用条件更新（CAS）抢占 + `lockedBy`/`lockedAt`；锁超 `syncTimeoutMs` 可被其他副本接管 |
| 20 | **Kong 多实体一致性** | 创建按 Upstream→Service→Route→Plugin，删除逆序；DELETE 404 视为成功；转 `failed` 时按确定性命名清理残留实体 |
| 21 | **健康探测单一主体** | 无论有无 Kong 都由本库探测；**关闭 Kong healthchecks.active/passive**，Kong 只接受本库下发的 target weight 做摘除/恢复，绝不双开 |
| 22 | **健康判定本地优先** | 探测结果写库后本地 proxy 立即按健康结果摘除/恢复，不等 Kong 确认；Kong 侧异步下发 weight，最终一致 |
| 23 | **proxy 路由实现** | 单一通配路由 `<proxy.prefix>/*` + 内存路由表最长前缀匹配，不动态增删 Fastify 路由 |
| 24 | **并发更新保护** | 规则/实例带 `version` 乐观锁，update 带 version 做 CAS，冲突返回 409 |
| 25 | **删除口径** | 统一 `paranoid: true` 软删除，Kong 删除成功后 `destroy()`，生效视图排除已软删 |
| 26 | **path 支持子集** | 仅支持精确匹配与前缀匹配（最长前缀优先），不支持正则与参数路由，保存时校验拒绝 |
| 27 | **Upstream 粒度** | 每条规则一个 Upstream（`fgw-<ruleId>`），不按 `serviceName` 共享，保证规则的 algorithm/healthCheck 互不干扰 |
| 28 | **proxy 匹配四维** | path + methods + hosts + headers 全部匹配才命中，与 Kong Route 判定维度一致；命中后按 `stripPath` 决定是否剥离规则 path |
| 29 | **path 唯一** | 库层 `unique (path) WHERE deleted_at IS NULL`；同 path 第二条规则保存时 409 |
| 30 | **生效快照跨副本传播** | `gateway_revision` 单调版本号 + 各副本 `reloadIntervalMs` 轮询，落后才重载生效视图 |
| 31 | **leader 竞争通用化** | 所有部署模式（有/无 Kong）探测权都用 `gateway_leader` 租约单点持有，只有 leader 探测并写 `status`，其余副本只读；租约抢占/续约/接管机制见 6.1.2 |
| 32 | **健康视图按实例单点** | 探的是实例（按 `serviceName`），不是每个 Upstream；一份 `status` 供所有引用该实例的规则共享，无"多 Upstream 判死判活打架"问题（Kong 已关闭探测） |
| 33 | **实例与规则解耦** | 删规则只删自身 Kong 实体，不删实例；仅当 `serviceName` 再无生效规则引用时才进入实例清理 |
| 34 | **同步弃权逃生** | `POST /sync-status/:id/abandon`（`keep` / `force-local`），解决 delete 永久 failed 无法收口 |

## 4. 两个访问入口详细设计

### 4.1 Kong 入口（有 `kong.adminUrl` 时）

外部访问 Kong 域名，由 Kong 转发。域名由 Kong 侧监听，本库不配置域名本身，只做控制面同步：

- **规则同步**：一条 `RouteDefinition` → 一个 Kong Service + 一个 Kong Route（paths / methods / strip_path）+ 一个 Kong Upstream + Plugin（见第 7 节映射）。
- **实例同步**：`serviceName` → 对应规则的 Kong Upstream，实例作为 targets（url + weight）。
- **来源判断**：以本地库为准——库里有的规则/实例就是要管的；Kong 上其他配置一律不碰。归属靠确定性命名：Kong 实体名由本系统规则 id 派生（`fgw-<ruleId>`），删除时按此已知名字精确操作，不读 Kong 全量配置、不用 tag（见 7.7）。
- **变更协议**：任何变更先写库内 `desiredState` → 同步 Kong → 成功后提交生效快照；失败指数退避重试，最终失败标记 `failed`（详见 7.8）。
- **启动行为（非阻塞）**：启动时从库内加载生效快照并注册 proxy 路由，**立即对外可用**；Kong 侧对账放后台队列执行，Kong 不可用不影响应用启动（proxy 入口本就不依赖 Kong）。
- **触发时机**：
  - 启动后后台对账：逐条只 GET 自己确定性命名的实体，不符则修正（8.5）。
  - 规则新增/变更/删除时：走 7.8 两阶段协议。
  - 服务注册接口被调用时：把新实例加入对应 Kong Upstream targets（第 5 节）。
  - 健康判定失败时：把实例从 Kong Upstream targets 摘除（第 6 节）。

### 4.2 应用 proxy 入口（`proxy.enabled` 时，默认开）

外部访问 `应用域名 + proxy.prefix + 规则 path`，由本库 `@fastify/http-proxy` 转发。前缀完全由配置决定。

**路由实现**：只注册**一条通配路由** `<proxy.prefix>/*`（外加一条 `<proxy.prefix>` 精确路由，避免不带尾斜杠的前缀本身 404），内部用内存路由表做匹配，不按规则逐条注册 Fastify 路由：

```
请求 POST /gw/api/user/123?x=1   （Host: app.example.com，Header: x-tenant: t1）
   │
   ├─ 1. 归一化 + 剥离 proxy.prefix → /user/123
   ├─ 2. 内存路由表匹配：path + methods + hosts + headers 四维全部命中才选该规则
   ├─ 3. 取该规则 activeVersion 生效快照 → 上游 serviceName 的健康实例
   ├─ 4. 按规则 stripPath 决定是否剥离规则 path（见下表）
   ├─ 5. 负载均衡选一个 target（第 9 节）
   └─ 6. http-proxy 转发，注入 request.gateway { rule, target, traceId }
```

这样做的原因：Fastify（find-my-way）**不支持运行期删除路由**，若按规则逐条注册，改 `path` 就必须重建整棵路由树。通配路由 + 内存表让 `path` 变更只需替换内存映射，天然支持热改。

**请求体透传（关键）**：通配路由注册在独立封装作用域内，并为 `application/json`、`text/plain`、`*` 注册**透传解析器**（`done(null, payload)`，payload 保持为流），再由 `@fastify/reply-from` 直接 pipe 到上游。否则 Fastify 默认 JSON 解析器会缓冲整个请求体（默认 1MB `bodyLimit`）并对 `multipart/form-data`、`application/octet-stream` 直接 415——网关就退化成只能转发小 JSON。`proxy.maxBodySize`（默认 10MB）仅按 `content-length` 做 best-effort 拒绝，chunked 请求由 server 层兜底。

**查询串透传（关键）**：转发 URL 的 query 必须用 `URLSearchParams.append()` 逐项累积，保留重复键（`?tag=a&tag=b` 两个都要带到上游）；用普通对象 `{...}` 聚合会互相覆盖只剩最后一个。rewrite 插件的 `queryPatch` 用 `set()` 覆盖同名键后再拼回。

> 实现细节：`@fastify/http-proxy@11` 的 upstream 仅接受单个 string，无法按请求动态选实例；因此按其底层 `@fastify/reply-from` 的 `reply.from(完整 URL)` 在 handler 内做调度（见 9.6 方案 B）。

#### 4.2.1 匹配维度（必须与 Kong Route 对齐）

proxy 侧匹配**四维**，任一维不命中即不选中该规则——与 Kong Route 的 `paths / methods / hosts / headers` 四维判定语义一致，否则同一请求可能 Kong 命中、proxy 不命中：

| 维度 | 规则字段 | 未配置时 | 命中判定 |
|------|----------|----------|----------|
| path | `path` | 必填 | 精确或前缀（见 7.5） |
| methods | `methods` | 不限制（所有方法） | 请求方法 ∈ 列表（大小写归一为大写） |
| hosts | `hosts` | 不限制 | 请求 `Host`（去端口）∈ 列表；泛域名两种写法等价（`.example.com` 与 Kong 风格的 `*.example.com` 都匹配 `a.example.com`，不匹配 `example.com` 本身），装载路由表时统一归一成前导 `.` |
| headers | `headers` | 不限制 | 规则内每个 header 键值都匹配（值为数组时任一命中即可，与 Kong 语义一致） |

多条规则同时命中时，按 **path 最长前缀 → 精确优先 → 有 hosts 优先于无 hosts → methods 数量多者优先** 排序取第一条（与 Kong Router 的优先级顺序一致）。若仍并列（配置错误），按 `id` 稳定排序并告警。

#### 4.2.2 prefix 与 path 的拼接归一（写死，不留实现空间）

| 配置 | 归一化处理 |
|------|-----------|
| `proxy.prefix` | 去尾部斜杠；必须以 `/` 开头；为空视为根 `/` |
| 规则 `path` | 必须有前导 `/`；去尾部斜杠（`/user/` → `/user`）；`/user/*` 保留 `/*` |
| 拼接入站地址 | `proxy.prefix + path 去掉 * 后的部分`，重复斜杠折叠为一个 |
| 入站剥离 | 先剥 `proxy.prefix`，剩余部分用于匹配；匹配成功后按 `stripPath` 决定转发给上游的路径 |

**stripPath 的 proxy 侧语义（与 Kong `strip_path` 一致）**：

| `stripPath` | 入站 `/gw/api/user/123`，规则 `path=/user` | 转发上游的 path |
|---|---|---|
| `true`（默认） | 命中 | `/123`（剥掉规则 path） |
| `false` | 命中 | `/user/123`（保留原样） |

> 这条是两入口一致性的关键：Kong `strip_path=true` 时上游收到 `/123`，proxy 侧必须做同样剥离，否则同一规则打到后端的路径不同。

#### 4.2.3 上游池与生效视图刷新

- `upstream` 填该 `serviceName` 的健康实例列表（`status = healthy` 且在生效视图内），按第 9 节策略排布。
- 实例注册/注销/健康状态变化时替换内存表与 upstream，无需重启。
- 路由表更新用双缓冲（构建新表 → 原子替换引用），避免请求过程中读到半成品。
- **跨副本刷新**：内存路由表只在本副本内存中，规则变更提交后其他副本必须能感知（见 8.9 生效版本广播）。

### 4.3 两个入口的关系

- **同源**：规则和实例都来自同一个数据库，两边看到的后端实例一致。
- **并行**：配了 Kong，两边同时生效——Kong 域名走 Kong，`应用域名 + proxy.prefix` 走 proxy，互不替代。
- **独立地址**：
  - Kong 入口地址 = Kong 侧域名 + 规则 `path`（Kong Route.paths）。
  - proxy 入口地址 = 应用域名 + `proxy.prefix` + 规则 `path`。
  - 一个规则 `path` 同时用于两处，但外层前缀各自独立配置。
- **一致生效**：两个入口都读同一份**生效快照**（`activePayload`），生效与否由 `activeVersion` 决定，与同步进度 `syncStatus` 无关（见 8.8）。因此规则在同步过程中不会"一个入口已切、另一个没切"。

## 5. 服务注册接口（服务发现接口）

应用启动时调用本库注册接口登记自己，不对接 Consul/Nacos/K8s 等第三方注册中心。

```
应用启动
   │
   ├─ POST <prefix>/instances { serviceName, url, weight, metadata? }
   │       │
   │       ├─ 1. 写 gateway_service 表（status=healthy）
   │       ├─ 2. 本地生效：立刻进入 proxy 上游池（本地优先，见 8.8）
   │       └─ 3. [有 kong.adminUrl] 异步加 Kong targets；失败退避重试 / failed
   │              [无 kong.adminUrl] 跳过，直接 synced
   │
   └─ 应用关闭（正常注销）→ DELETE <prefix>/instances/:id
           ├─ 本地立刻移出上游池
           └─ 异步摘除 Kong target；成功后软删除记录
```

- `serviceName` 是业务标识，与 `RouteDefinition.upstream.serviceName` 对应。
- 同一 `serviceName` 可能被多条规则引用（每条规则各有一个 Upstream），实例变更时需同步到**所有引用它的规则**对应的 upstream/targets。
- `metadata` 可携带 `healthPath` 等扩展信息（JSONB）。
- **健康状态归属**：`status` 的 `healthy/unhealthy` 由健康探测统一裁决，注册接口不改写。重复注册（心跳）仅按 `weight/healthPath/metadata` 的差异更新，**不会把 `unhealthy` 重置为 `healthy`**（否则会绕过摘除把流量重新打回坏实例）；`draining` 或注销未完成的记录（`pendingAction=delete`）再次注册，视为实例重启上线，予以复活为 `healthy`。
- **实例采用"本地优先、Kong 最终一致"**（与规则变更不同）：实例只是上游池成员，本地先进/先出不会造成入口语义分裂；Kong 侧未及时同步最多导致短暂少用（新实例）或多用（已摘除实例，且 Kong 自身健康探测会兜底判死）。规则变更则必须等 Kong 确认，否则 Kong 侧无此规则会直接 404。

## 6. 健康检查与摘除

应用规范规定每个应用都有健康检查接口，本库复用，不自造健康端点。**探测主体唯一且固定：由本库探测；Kong 自带 healthchecks 一律关闭。** 有无 Kong 只影响"摘除通知发给谁"，不影响"谁来探测"。

### 6.1 探测主体（统一由本库）

| 部署 | 探测主体 | 本库做什么 | Kong 侧 |
|------|----------|-----------|---------|
| **有 Kong** | 本库（leader 独占探测，见 6.1.2） | 定时请求实例健康检查接口 → 写 `status` → 按 `status` 下发对应 target 的 weight | `healthchecks.active/passive` 全关，只接受本库下发的 weight |
| **无 Kong** | 本库（leader 独占探测，见 6.1.2） | 同上，但无 Kong 下发步骤 | — |

要点：

- **关闭 Kong healthchecks 是硬约束**：创建/更新 Upstream 时**不下发 `healthchecks` 字段**——Kong 3.x 会填全 0 阈值（interval/successes/failures/timeouts 全为 0）即探测关闭态；**不能写 `active/passive = null`**（真实 Kong 3.9 会 400 `required field missing`，规则完全无法下发，已由真实 Kong E2E 验证）。对账用 `healthchecksOff()` 判定：任一触发阈值 > 0 或 SNI 被改即视为手工开启并纠正，否则 Kong 默认对象会被误判为漂移导致每轮重建 Upstream。
- 摘除/恢复在 Kong 侧统一收敛为 **target weight**：健康 = 原 weight，不健康 = 0（Kong target 只增不删，按最后一条生效，见 9.4）。
- 探测结果写库为实例 `status`，是**唯一健康事实源**；proxy 与 Kong 两个入口都读这份结果，语义一致，不存在"两个入口健康判定不同"。
- `healthPath`、阈值、间隔等配置是本库探测参数，不再翻译到 Kong healthchecks。

#### 6.1.1 探测粒度：按实例，不按 Upstream

探测对象是**实例**（按 `serviceName`），不是每个 Upstream。采用"每规则一个 Upstream"（9.5）后同一实例会被多规则引用，但本库只探测一次、得到一份 `status`，所有引用该实例的规则共享：

- 消除"Kong 每 Upstream 独立探测导致 A 规则判死、B 规则判活"的分歧——探测主体只有一个，判定只有一份。
- 摘除/恢复时，按 `serviceName` 反查所有引用它的规则，对每个规则对应的 Upstream / proxy 池统一生效，不会出现部分入口摘、部分入口留。
- 归并写入按实例一行 `status`，proxy 读库判断，不在请求路径上实时聚合。

> 相对旧方案"读 Kong 各 Upstream 健康状态再归并"：Kong 探测已关闭，不再读 `/upstreams/{name}/health`，也不再需要多 Upstream 归并口径。

#### 6.1.2 多实例 master（leader）竞争机制（所有部署模式通用）

本库嵌在业务应用里，多副本（多实例）部署时若每个副本各起一套探测循环，会出现：

- 同一实例被判死/判活的结果互相覆盖（`status` 是共享的库字段）→ 各副本上游池不一致、流量抖动；
- 探测流量 × 副本数；
- 若有 Kong，还会出现多副本同时向 Kong 下发相互矛盾的 weight（一个加回、一个摘除）。

因此**探测权（master/leader）必须全局唯一，且与是否配置 Kong 无关**：无论有无 Kong，都由 leader 独占探测与写 `status`，其余副本只读。`gateway_leader` 租约单点机制对所有部署模式一视同仁。

**租约表**：单行记录，`leader_key` 主键。

```sql
CREATE TABLE t_gateway_leader (
  leader_key CHAR(16)    NOT NULL,   -- 固定 'health-probe'
  owner      VARCHAR(64) NOT NULL,   -- 当前 leader 的 instanceId
  renewed_at TIMESTAMP   NOT NULL,   -- 最近一次续约时间
  PRIMARY KEY (leader_key)
);
```

**抢占与续约**：每次探测周期（`intervalMs`）开始时，所有副本争抢同一把锁，**单个原子 UPDATE 同时完成抢占与续约**：

```sql
-- 每 intervalMs 各副本执行；条件含"是我"或"租约已过期"
UPDATE t_gateway_leader
   SET owner = :instanceId, renewed_at = NOW()
 WHERE leader_key = 'health-probe'
   AND (owner = :instanceId OR renewed_at < NOW() - INTERVAL :leaseMs)
RETURNING owner;
-- 返回 owner == 自己：抢到/续租成功 → 本副本是 leader，执行探测并写 status、下发 Kong weight
-- 返回 0 行：未抢到 → 非 leader，本轮只读库中的 status，不探测、不写
```

| 环节 | 机制 |
|------|------|
| **抢占** | 多副本并发执行同一 UPDATE；DB 行锁保证只有一个成功（`owner` 被改成它的 `instanceId`），其余返回 0 行 |
| **续约** | leader 每轮探测前把 `renewed_at` 更新为 `NOW()`；只要它在 `leaseMs` 内持续续约，`owner = :instanceId` 条件恒成立，其他副本的抢占条件 `renewed_at < NOW() - leaseMs` 不成立，抢不到 |
| **探测权归属** | 仅抢到的 leader 执行健康请求、写 `status`、向 Kong 下发 weight；非 leader 副本完全跳过 |
| **崩溃接管** | leader 进程崩溃/被摘网后停止续约，`renewed_at` 停止前进；超过 `leaseMs` 后其抢占条件成立，其他副本下一次争抢即可接管，最迟一个租约周期内恢复探测，无探测真空 |
| **租约时长** | `leaseMs`（默认 `intervalMs × 3`，由 `healthCheck.leaderLeaseMs` 配）；太短易抖动换主，太长拉长故障接管窗口 |
| **单副本** | 首轮抢占即成功，自动成为 leader，代码无分叉 |
| **非 leader 行为** | 只读库中 `status`（由 `gateway_revision` 广播触发重载路由表），不探测、不写库、不下发 Kong |
| **与同步 worker 隔离** | 这是**健康探测 leader**，与第 8 节同步 worker 的 CAS 抢占（`lockedBy`/`lockedAt`）是两套独立租约：一个副本可以是同步 worker 但非健康 leader，反之亦然，互不阻塞 |

**防脑裂**：接管条件带 `renewed_at < NOW() - leaseMs`，旧 leader 若只是 GC 停顿而非真死，恢复后会发现 `owner` 已被他人抢占、续约条件不再满足，本轮起自动降级为非 leader，不会出现两个 leader 同时写。

> 若不想引入租约，可退一步：各副本独立探测但**只读不写**（判定仅影响本副本内存视图，`status` 由一个固定副本写）。这接受 N 份探测流量但消除写冲突与 Kong 下发冲突——二选一，默认 leader 租约方案。

> 部署一致性：Kong 侧 `healthchecks` 全关由本库保证。同步写 Upstream 时省略该字段（Kong 填全 0 默认关闭态），并在启动对账（8.5）中把"本系统命名的 Upstream 却开着 healthchecks"作为异常修正项——否则 Kong 仍会自己判死判活、覆盖本库下发的 weight，等于两套探测主体并存。注意 Kong 3.x 不接受 `active/passive=null`，判定关闭态要看触发阈值而非字段是否为 null。

### 6.2 摘除与恢复（本地优先，Kong 最终一致）

| 环节 | 行为 |
|------|------|
| 判定失败 | leader 连续失败达 `unhealthyThreshold` → 实例 `status = unhealthy` |
| 本地摘除 | leader 写库后，各副本按 `gateway_revision` 广播重载，**立即**从 proxy 上游池移除，不等 Kong（可用性优先，见 8.8） |
| Kong 摘除 | leader 异步追加 `weight=0` 到所有引用该实例的 upstream targets；失败走退避重试（8.x），Kong 最终一致 |
| 自动恢复 | 恢复健康 → `status = healthy` → 本地立即加回；leader 异步追加回原 weight |
| 被动熔断 | 可选，按响应状态码熔断（默认关闭） |

#### 6.2.1 优雅下线（`draining`）

`draining` 用于应用正常注销的过渡态，避免在途请求被硬切：

```
DELETE /instances/:id
   │
   ├─ 1. status = 'draining'（不再分配新请求，但在途请求继续）
   ├─ 2. 等待 drainTimeoutMs 或活跃请求归零
   ├─ 3. status = 'unhealthy' → 从本地上游池摘除 + Kong target weight=0
   └─ 4. 同步成功后软删除记录
```

- `drainTimeoutMs` 默认 10000；超时强制摘除（不再无限等）。
- proxy 侧维护每实例活跃请求计数（onRequest +1、onResponse/onError -1），用于判定归零。
- 有 Kong 时第 3 步的 Kong 摘除异步执行，不阻塞注销接口返回。
- **注销期间健康探测不得复活**：`status === 'draining'` 或 `pendingAction === 'delete'` 的实例，探测仍执行（防进程崩溃导致永久卡在过渡态），但成功不翻回 `healthy`——否则 worker 下发 `weight=0` 之前它又回到健康池。注销最终由 worker 软删记录，不存在永久滞留。
- **改权重同口径**：`POST /instances/:id/weight` 触发的 update 下发，权重同样按 `status` 裁决（不健康 → 0），与探测/注册/对账共用同一个 `targetWeight()`，避免改权重把已摘除实例按原权重加回。

> 健康判定不走两阶段提交的"等确认"语义：配置变更等 Kong 确认是为了两入口一致，健康摘除等确认则等于继续往死实例打流量。因此健康状态**本地立即生效、Kong 最终一致**。

## 7. 转发规则设计（对齐 Kong 概念模型）

### 7.1 Kong 的概念模型（对齐目标）

| Kong 实体 | 职责 | 本库对应 |
|-----------|------|----------|
| **Service** | 后端服务抽象（协议、超时、重试、host 指向 Upstream） | 规则 `RouteDefinition` 的 protocol/timeout/retries + `upstream.serviceName` |
| **Route** | 匹配规则（paths / methods / hosts / headers / strip_path） | 规则的 path / methods / hosts / headers / stripPath |
| **Upstream** | 负载均衡组（algorithm；healthchecks 本库强制关闭） | 规则 `upstream.algorithm`；探测由本库统一做（第 6 节） |
| **Target** | Upstream 下的后端实例（target=host:port、weight），只增不删 | `gateway_service` 里的实例 |
| **Plugin** | 挂在 Service/Route 上的插件（限流、cors、rewrite 等） | 规则 `plugins[]` |

一条规则投影为：`Service + Route + Upstream + Targets + Plugins`。

```
本库一条 RouteDefinition（name=user-api, path=/user, serviceName=user-api）
   ├─ Kong Upstream     name=fgw-<ruleId>, algorithm=round-robin, healthchecks=off（本库探测）
   ├─ Kong Targets      (来自 gateway_service): 10.0.1.5:3000 w=100, 10.0.1.6:3000 w=50
   ├─ Kong Service      name=fgw-<ruleId>, host → 同名 Upstream
   ├─ Kong Route        name=fgw-<ruleId>-route, paths=["/user"], methods, strip_path
   └─ Kong Plugins      rate-limiting / cors / ...（挂在 Service 或 Route 上）
```

### 7.2 本库 RouteDefinition（完整字段）

```javascript
/**
 * @typedef {Object} RouteDefinition
 * @property {string} id             规则 id（Kong 实体名 = namePrefix + id，确定性命名）
 * @property {string} name           规则名
 * @property {string} path           匹配路径（Kong Route.paths / proxy 内部路由表）
 * @property {string[]} [methods]     HTTP 方法（Kong Route.methods）
 * @property {string[]} [hosts]       host 匹配（Kong Route.hosts）
 * @property {Object} [headers]       header 匹配（Kong Route.headers）
 * @property {boolean} [stripPath=true] 是否剥离前缀（Kong Route.strip_path）
 * @property {number} [regexPriority=0] 仅透传给 Kong，本库 path 子集不含正则（7.5）
 * @property {string} [protocol='http'] 协议（Kong Service.protocol）
 * @property {Object} [timeout]       { connect, read, write } 毫秒（Kong Service.*_timeout）
 * @property {number} [retries=0]     重试次数（Kong Service.retries）
 * @property {UpstreamConfig} upstream 上游配置（必填）
 * @property {PluginConfig[]} [plugins] 插件列表
 * @property {HealthCheckConfig} [healthCheck] 规则级健康检查覆盖
 * @property {number} version         乐观锁版本号（内部字段，update 时校验）
 */
```

### 7.3 上游与附属类型

```javascript
/**
 * @typedef {Object} UpstreamConfig
 * @property {string} serviceName  服务名，从 gateway_service 解析实例
 *           // → Kong Upstream.name = <namePrefix><ruleId>（每规则一个 Upstream，见 9.5）
 * @property {'round-robin'|'weighted'} [algorithm='round-robin']
 *           // 对齐 Kong 免费版能力（仅 round-robin + target weight）
 * @property {HealthCheckConfig} [healthCheck] // 本库探测参数；不下发到 Kong（Kong hc 关闭）
 * @property {Array<{url:string,weight?:number}>} [fallbackTargets]
 *           // 无注册实例时的静态兜底（proxy 入口生效：findHealthy 为空时按配置权重加入本地上游池）
 */

/**
 * @typedef {Object} HealthCheckConfig —— 本库健康探测参数（不翻译到 Kong healthchecks）
 * @property {string}  [path='/health']     // 探测路径（可被实例 healthPath 覆盖）
 * @property {number}  [intervalMs=10000]   // 探测间隔
 * @property {number}  [healthyThreshold=2] // 判定健康的成功次数
 * @property {number}  [unhealthyThreshold=3] // 判定不健康的失败次数
 * @property {number}  [timeoutMs=3000]     // 单次探测超时
 * @property {boolean} [passive=false]      // 被动熔断（按响应状态），默认关闭
 * // 注：探测主体恒为本库；Kong Upstream.healthchecks.active/passive 由本库强制关闭
 */

/**
 * @typedef {Object} PluginConfig —— 对齐 Kong Plugin
 * @property {string} name      // 'rate-limiting' | 'cors' | 'rewrite' | 自定义
 * @property {boolean} [enabled=true]
 * @property {Object} config    // 插件配置，toKong() 时映射为 Kong plugin.config
 */
```

> least-connections / consistent-hashing 是 Kong 企业版特性，本方案不使用；如未来升级企业版，按 9.6 的 `LoadBalancer` 扩展点补入，无需改动规则模型。

### 7.4 字段映射表：本库 → Kong（翻译依据）

| 本库字段 | Kong 实体.字段 | 说明 |
|----------|----------------|------|
| `path` | Route.paths | 仅前缀/精确匹配子集（7.5） |
| `methods` | Route.methods | |
| `hosts` | Route.hosts | |
| `headers` | Route.headers | |
| `stripPath` | Route.strip_path | |
| `regexPriority` | Route.regex_priority | 透传；本库 path 子集不含正则时无实际作用 |
| `timeout.connect/read/write` | Service.connect_timeout / read_timeout / write_timeout | 毫秒 |
| `retries` | Service.retries | |
| `upstream.serviceName` | Upstream.name（`<namePrefix><ruleId>`）+ Service.host 指向它 | 每规则一个 Upstream |
| `upstream.algorithm` | Upstream.algorithm | round-robin / weighted，见第 9 节 |
| `upstream.healthCheck.*` | ——（不映射） | 本库探测参数；Kong healthchecks 强制关闭，Kong 只按本库下发的 target weight 路由（6.1） |
| `plugins[]` | Plugin（service/Route 级） | 通过 `toKong()` 翻译 |
| `gateway_service` 实例 | Target.target / Target.weight | 注册时 POST /upstreams/{name}/targets |

> Kong Route.paths 默认直接用规则 `path`，不在 Kong 侧额外加前缀；Kong 侧路径策略如需调整，改翻译层即可。

### 7.5 path 匹配语义（限定支持子集）

两个入口的匹配实现不同（Kong Router vs 本库内存表），为保证"同一规则同一命中结果"，**限定 path 子集**并在保存时校验：

| 支持 | 形式 | 两入口语义 | Kong 侧表达 |
|------|------|-----------|-------------|
| 精确匹配 | `/user` | 完全相等才命中 | 正则锚定 `~/^/user$`（`regex_priority>=1`），因 Kong `paths` 默认前缀匹配；Kong 3.x 要求正则以 `~/` 开头，旧写法 `~^/user$` 会被 400 拒绝 |
| 前缀匹配 | `/user/*` | 以 `/user/` 开头命中 | 去星号前缀 `/user` |
| 最长前缀优先 | — | 多条规则命中时取 path 最长者；等长取精确匹配 | 精确靠正则 + 提升 `regex_priority` 压过同前缀 |

> 注意：Kong 3.x 的 `Route.paths` 恒为前缀匹配。若把精确路径 `/user` 原样下发，Kong 会误命中 `/user/123`，与 proxy 侧路由表（精确=完全相等）分裂。因此翻译层对精确路径统一转成正则字面量 `~/^/<escaped>$`（Kong 3.x 以 `~/` 开头识别 PCRE 并锚定首尾；不能写成 `~^/...$`，会被 schema 拒绝），保证两入口命中结果一致。

| 不支持（保存时 422 拒绝） | 原因 |
|---|---|
| 正则 path（`~/user/\d+`） | Kong 支持但本库内存表不实现正则，会造成两入口命中不一致 |
| 参数路由（`/user/:id`） | Fastify 参数语义与 Kong 不同，且与"单一通配路由"实现冲突 |

校验在规则创建/更新时执行，返回明确错误信息，避免"存进去能跑但两入口行为不同"。

### 7.6 翻译示例

输入（本库规则 + 实例）：

```javascript
{
  id: 'rule-1024', name: 'user-api', protocol: 'http', path: '/user', methods: ['GET', 'POST'],
  stripPath: true, timeout: { connect: 5000, read: 30000 },
  upstream: { serviceName: 'user-api', algorithm: 'round-robin' },
  plugins: [{ name: 'rate-limiting', config: { minute: 100 } }]
}
// gateway_service: user-api → 10.0.1.5:3000(w=100), 10.0.1.6:3000(w=50)
```

输出（Kong Admin API 调用序列 = declarative config 等价形态）：

```yaml
# 实体名由本系统规则 id 确定性派生（fgw-<ruleId>），不用 tag 判断来源
# 删除时按此已知名字精确 DELETE，不扫描 Kong 全量配置
# 写入顺序：upstream → targets → service → route → plugins（8.5）
upstreams:
  - name: fgw-rule-1024
    algorithm: round-robin
    healthchecks:                 # 显式关闭：探测权归本库，避免两套主体打架
      active:   null
      passive:  null
targets:
  - upstream: fgw-rule-1024
    target: "10.0.1.5:3000"
    weight: 100
  - upstream: fgw-rule-1024
    target: "10.0.1.6:3000"
    weight: 50
services:
  - name: fgw-rule-1024
    protocol: http
    host: fgw-rule-1024          # 指向同名 upstream
    connect_timeout: 5000
    read_timeout: 30000
    retries: 0
routes:
  - name: fgw-rule-1024-route
    service: fgw-rule-1024
    paths: ["~/^/user$"]       # 精确路径正则锚定（Kong 3.x 要求 ~/ 前缀；规则 path=/user 为精确匹配）
    regex_priority: 1          # 压过同前缀的普通前缀规则
    methods: ["GET", "POST"]
    strip_path: true
plugins:
  - name: rate-limiting
    service: fgw-rule-1024
    config: { minute: 100 }
```

### 7.7 同步策略：以本地库为准，确定性命名

**核心原则：以本地库为唯一事实源，不用 tag 判断来源。**

- 库里有的规则/实例 = 本系统要管的；Kong 上其他配置一律不碰。
- 不做 Kong 全量 diff（那会读到别人的配置）。本库只对自己派生的实体做 PUT/PATCH/DELETE，操作目标是已知的确定性名字。
- 确定性命名：`Upstream/Service = <namePrefix><ruleId>`、`Route = <namePrefix><ruleId>-route`、Plugin 挂在其下。删除时直接用这些名字操作，不依赖扫描或 tag。

同步动作（有 Kong 时全部走 7.8 两阶段协议；无 Kong 时走快速通道直接提交）：

| 触发 | 阶段①写库 | 阶段②同步 Kong | 阶段③提交生效 |
|------|-----------|---------------|--------------|
| 规则新增 | 写规则 + `desiredState` + `pending(create)` | 按序 PUT Upstream→Targets→Service→Route→Plugin | 成功 → `activeVersion=desiredVersion`，开始生效 |
| 规则更新 | `desiredState`=新数据 + `pending(update)` | PATCH 受影响的实体 | 成功 → 提交新快照，切新值 |
| 规则删除 | `pending(delete)` | 逆序 DELETE Plugin→Route→Service→Upstream | 成功 → 软删除记录 |
| 实例注册 | 写实例 + `pending(create)` | 加入对应 upstream targets | 本地已生效；成功 → `synced` |
| 实例摘除 | `pending(delete)` | 从 targets 摘除（weight=0） | 本地已移除；成功 → 软删除记录 |

**无 Kong 快速通道**：`kong.adminUrl == null` 时，阶段①写库后**直接执行阶段③**（`activeVersion = desiredVersion`、`syncStatus = 'synced'`），不产生任何 Kong 调用。worker 仍会启动，但同一套队列只做本地提交（不发 Admin API），顺带为"变更触发失败（DB 抖动等）"提供自愈兜底；对账定时器在无 Kong 时不创建。这保证 proxy-only 部署下 CRUD 立即可用。

## 8. 同步状态机：两阶段提交 + 快照生效 + 多副本抢占

目标：本地库与 Kong 最终一致；同步失败不吞掉、不误删、可观测、可恢复；多副本下不重复同步。

### 8.1 两组字段：生效 vs 同步进度

**这是本设计的关键：把"是否在服役"和"同步到哪一步"拆成两个正交维度。**

> 命名约定：以下为**代码层（JS 对象 / Service 层）驼峰命名**；落库时由 Sequelize 映射为蛇形列（`activeVersion` → `active_version`），SQL 与表结构章节用蛇形。二者一一对应。

```javascript
// 生效维度（Kong 和 proxy 共同使用的已确认状态）
activeVersion: 0,        // 0 = 尚未生效（新建未确认 / 已删除）；>0 = 当前生效版本号
activePayload: { ... },  // 生效快照：当前 Kong 与 proxy 正在使用的完整数据

// 同步维度（变更同步到哪一步）
desiredVersion: 0,       // 期望版本号（每次变更 +1）
desiredState:  { ... },  // 期望数据快照（待同步内容）
pendingAction: 'create' | 'update' | 'delete' | null,
syncStatus: 'synced' | 'pending' | 'syncing' | 'failed' | 'abandoned',
retryCount: 0,
nextRetryAt: null,
lastError: null,

// 弃权审计（8.7.1）
abandonedBy: null,       // 执行 abandon 的操作者
abandonedAt: null,
abandonReason: null,

// 并发控制
lockedBy: null,          // 抢占到任务的副本标识
lockedAt: null,          // 抢占时间（判断锁超时）
version: 0,              // 乐观锁版本（update 冲突检测）
```

- **生效视图 = `deletedAt IS NULL AND activeVersion > 0`**，读 `activePayload`。**不过滤 `syncStatus`。**
- 规则/实例都采用这套模型（实例的 `activeVersion` 语义更轻：>0 即"在池中"，健康状态另用 `status` 字段）。

### 8.2 状态机

```
                 变更请求(create/update/delete)
                          │
                          ▼
   ┌──────────────────┐  写 desiredState/desiredVersion + pendingAction
   │  已生效(active)   │──────────────────────────────────┐
   │ activeVersion 不变│  （旧快照继续对外服务）            │
   └──────────────────┘                                  ▼
          ▲                                     ┌──────────────────┐
          │                                     │     pending      │
          │                                     │ (待同步, 可被抢占) │
          │                                     └────────┬─────────┘
          │                                              │ CAS 抢占成功
          │                                              ▼
          │                                     ┌──────────────────┐
          │                                     │     syncing      │
          │                                     │ (lockedBy 持有中)  │
          │                                     └──┬────────┬──────┘
          │                                        │        │
          │ 成功：提交快照                          │        │ 失败
          │ activeVersion=desiredVersion           │        │
          │ pendingAction=null, retry=0            │        ▼
          │                                        │  ┌────────────────┐
          └────────────────────────────────────────┘  │ retry < 上限    │
                                                       │ 算 nextRetryAt  │
                                                       │ → 回 pending    │
                                                       └────────┬───────┘
                                                                │ 达上限
                                                                ▼
                                                       ┌────────────────┐
                                                       │     failed     │
                                                       │ 停止自动重试     │
                                                       │ 清理残留(8.5)   │
                                                       │ 告警+可手动重试  │
                                                       └────────────────┘
```

### 8.3 两阶段流程（以规则更新为例）

1. **阶段① — 写库标记**
   - 校验 `version` 乐观锁（不一致返回 409）。
   - 写 `desiredState = 新数据`、`desiredVersion = activeVersion + 1`、`pendingAction = update`、`syncStatus = pending`。
   - **`activeVersion` / `activePayload` 完全不动** —— Kong 和 proxy 继续用旧快照，天然一致。
   - 接口按 `syncMode` 返回：`async` 立即返回 202；`sync` 等待**首次尝试**结果（最多 `syncWaitMs`），超时返回 202 + 当前状态（重试转后台）。
2. **阶段② — 同步 Kong**
   - worker CAS 抢占（8.6），置 `syncing` + `lockedBy/lockedAt`，调 Kong Admin API（顺序见 8.5）。
   - 成功 → 阶段③；失败 → 8.4 退避。
3. **阶段③ — 提交生效快照**
   - `activePayload = desiredState`、`activeVersion = desiredVersion`、`pendingAction = null`、`syncStatus = synced`、`retryCount = 0`、`lastError = null`，清 `lockedBy/lockedAt`。
   - 若是删除：Kong 删除成功后 `destroy()` 软删除（`activeVersion` 置 0 并落 `deletedAt`）。
   - proxy 侧用新 `activePayload` 原子替换内存路由表。

> 提交前先在库里落 `desiredState`：既保证变更意图不丢（进程重启可恢复），又避免同步期间生效快照被新请求覆盖导致状态错乱。

#### 8.3.1 变更叠加语义（同步未完成时又来新变更）

同步是异步的，一条记录在 `pending`/`syncing` 期间完全可能被再次修改或删除。必须定义叠加规则，否则会出现「去 PATCH 一个 Kong 里还不存在的实体 → 404 死循环」这类错。

| 当前状态 | 新变更 | 处理 |
|----------|--------|------|
| `activeVersion == 0`（create 未确认） | update | **保持 `pendingAction = create`**，只覆盖 `desiredState` / `desiredVersion`。执行时仍按"创建"全量 PUT，不会 PATCH 不存在的实体 |
| `activeVersion == 0` | delete | 直接**物理清理**：删本地记录（Kong 侧按名字清理残留，8.5），不进入同步队列 |
| `activeVersion > 0` | update | 覆盖 `desiredState`，`pendingAction = update`；若已在 `syncing`，等本次结束后重新入队（`desiredVersion` 已变，旧结果作废不提交） |
| `activeVersion > 0` | delete | `pendingAction = delete`；若在途 `update` 结束，因 `desiredVersion` 已变，不提交旧快照，转而执行删除 |
| 任意 | 相同 `desiredVersion` 重复提交 | 幂等：直接返回当前状态，不重复入队 |

关键约束：**提交生效快照前必须校验 `desiredVersion` 未变**——若 worker 处理期间又发生新变更，本次结果丢弃、按新 `desiredState` 重跑，保证最终生效的是最后一次意图。

#### 8.3.2 业务字段与生效快照的关系

规则表同时存业务字段（`path` 等，即"草稿"）与 `activePayload`（"生效快照"）。为避免"看到的不等于生效的"，统一口径：

- **所有查询接口（`GET /routes` 等）默认返回 `activePayload`**（生效值），并附带 `syncStatus` / `hasPendingChange`（`desiredVersion > activeVersion`）标识是否存在未生效变更。
- 业务字段仅作编辑草稿：`POST /routes/:id/save` 修改的是草稿 → 走两阶段 → 确认后才进入 `activePayload`。
- 需要看草稿时用 `?draft=true` 显式请求。
- 新建未确认（`activeVersion == 0`）的规则不出现在默认列表，只在 `?draft=true` 或 `sync-status` 中可见。

### 8.4 指数退避重试

- 失败后：`retryCount += 1`、`lastError = 错误信息`、清 `lockedBy/lockedAt`；若 `retryCount < maxRetries`，按 `backoff(retryCount)` 计算 `nextRetryAt`，状态回 `pending`。
- 退避公式（带抖动防惊群）：`delay = min(baseDelay * 2^(retryCount-1), maxDelayMs) × (1 ± jitterRatio)`。

| 参数 | 默认 | 说明 |
|------|------|------|
| `maxRetries` | 8 | 最大重试次数，超过转 `failed` |
| `baseDelayMs` | 1000 | 首次退避基数 |
| `maxDelayMs` | 60000 | 退避上限 |
| `jitterRatio` | 0.2 | 抖动比例 |

- 重试幂等：Kong 实体按确定性名字 PUT/PATCH/DELETE，重复执行结果一致；DELETE 404 视为成功。
- 达上限 → `syncStatus = failed`，停止自动重试，执行残留清理（8.5），触发 `onSyncFailed`。

### 8.5 Kong 多实体写入：顺序、补偿与清理

Kong Admin API **没有跨实体事务**。一条规则涉及 Upstream / Targets / Service / Route / Plugins 多次调用，必须定义顺序与失败处理。

**写入顺序（依赖方向）**：

| 方向 | 顺序 | 原因 |
|------|------|------|
| 创建 / 更新 | Upstream → Targets → Service → Route → Plugins | Service.host 指向 Upstream；Route 依赖 Service；Plugin 挂在 Service/Route 上 |
| 删除 | Plugins → Route → Service → Targets(weight=0) → Upstream | 逆序解除依赖，避免 Kong 拒绝删除被引用实体 |

**失败处理**：

- 中途失败（非最终失败）→ 走退避重试。因每步都是幂等 PUT，重试会补齐未完成的部分，不需要回滚。
- 最终 `failed` → **按确定性命名清理残留**：由 `ruleId` 推导出实体名集合（`fgw-<ruleId>`、`fgw-<ruleId>-route` 及其下 plugins），逆序逐个 GET/DELETE，404 一律忽略。因为名字是本系统派生的，清理安全、不会误伤他人配置。
- 删除成功（或 404）→ 本地软删除。

**启动对账（局部、按名字、限速）**：后台逐规则只 GET 自己派生的名字，与 `activePayload` 比对，不符则修正。不做 Kong 全量列举，不触碰库外配置。这既不违反"不碰他人配置"，又能在手工误改/漏同步时自愈。比对项包括：

| 实体 | 比对字段 | 处置 |
|------|----------|------|
| Upstream | 是否存在；`healthchecks` 触发阈值是否全 0（关闭态，Kong 3.x 不接受 null）；`algorithm` | `PUT` 整条重写（探测权归本库，6.1）；**上游被手工删除时按当前实例池重放 targets**，否则规则重建后没有任何后端 |
| Service | `host` 是否指向本规则 Upstream；`protocol` / `retries` | `PUT` 整条重写 |
| Route | `paths` / `methods` / `hosts` / `strip_path` / `regex_priority` | `PUT` 整条重写（决定双入口是否命中同一批请求） |
| Plugins | 成员集合（Kong 插件名） | 有增删时按 name 幂等增删；不逐字段比对 config（Kong 会回填默认值，逐字段比较必然误判） |

> 只校验"实体是否存在"不足以自愈：手工改过 path/methods 后，唯一现象是两入口命中分裂，而对账却认为一切正常。Kong 未返回的可选字段不参与比较，避免误判。

对账必须限速——一条规则要对 4 类实体各 GET 一次，1000 条规则就是 4000 次 Admin API 调用，直接打满会拖垮 Kong：

| 约束 | 默认 | 说明 |
|------|------|------|
| `reconcile.concurrency` | 4 | 同时在途的 Kong 请求上限（串行队列 + 信号量） |
| `reconcile.qps` | 20 | 全局 QPS 上限（令牌桶） |
| `reconcile.jitterMs` | 200 | 每个请求前随机抖动，避免多副本同时开跑惊群 |
| `reconcile.batchPauseMs` | 30000 | 每处理 100 条规则暂停，让位给正常业务同步 |

对账优先级低于业务变更同步：worker 有空闲才跑对账，同步队列有任务时先处理同步。

**并发不叠加**：同一副本内对账同一时刻只跑一轮。定时器、`POST <prefix>/sync`、宿主手动调用可能同时触发，后到者**复用（await）在途那一轮的 promise**，而不是立刻返回"已跳过"——否则调用方拿到的"完成"是假的，既无法判断修复是否落地，也会让多副本以外的重复触发叠打 Kong Admin。扫描队列同理（8.6 / 决策 #18）。

### 8.6 多副本任务抢占

本库嵌在业务应用里，生产必然多副本，每个副本都跑 worker。必须保证同一条记录同一时刻只被一个副本处理。

**抢占方式（二选一，默认 A）**：

```sql
-- A. 条件更新 CAS（跨库通用，推荐）
UPDATE t_gateway_route
   SET sync_status = 'syncing', locked_by = :instanceId, locked_at = now()
 WHERE id = :id
   AND sync_status = 'pending'
   AND (next_retry_at IS NULL OR next_retry_at <= now());
-- 影响行数 = 1 才算抢到，= 0 说明被别的副本抢先或还没到重试时间

-- B. PostgreSQL 行锁（批量取任务）
SELECT id FROM t_gateway_route
 WHERE sync_status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= now())
 ORDER BY next_retry_at NULLS FIRST
 LIMIT :n
 FOR UPDATE SKIP LOCKED;
```

规则：

- 只有 CAS 成功（或持有行锁）的副本才调 Kong，避免重复 PUT、状态互相覆盖、`retryCount` 乱涨。
- 锁超时接管：`syncStatus='syncing' AND lockedAt < now() - syncTimeoutMs` 视为锁过期，任何副本可用 CAS 重新抢占（复用 8.7 的卡死判定）。
- 单副本部署同样走这套逻辑，代码不分叉。
- 副本标识取 `hostname + pid` 或配置项 `instanceId`，写入 `lockedBy` 便于排查。

### 8.7 失败状态与恢复

| 场景 | 行为 |
|------|------|
| `failed` 记录 | 变更意图不丢（`desiredState` 保留）；生效快照保持上次成功状态；不自动删除、不静默吞掉 |
| 可观测 | `GET <prefix>/sync-status` 列出所有非 `synced` 记录（状态、操作、重试次数、错误、锁持有者） |
| 告警 | 转 `failed` 时调宿主注入的 `onSyncFailed(record, error)` |
| 手动重试 | `POST <prefix>/sync-status/:id/retry` 重置 `retryCount=0`、状态回 `pending`，重新入队；规则与实例共用该接口（先按规则 id 查，未命中再按实例 id） |
| 进程重启 | worker 启动扫描 `pending` / `failed` / 超时 `syncing` 重新调度；`desiredState` 保证意图不丢 |
| `syncing` 卡死 | 超 `syncTimeoutMs` 未结束，视为锁过期，按失败退避 |
| Kong 不可用 | 启动不阻塞（4.1）；在途变更留在 `pending` 退避，不影响 proxy 入口对外服务 |

#### 8.7.1 放弃同步（逃生通道）

`delete` 永久 `failed` 时，记录会一直"生效、一直重试、只能改库"。提供明确的人工逃生操作：

`POST <prefix>/sync-status/:id/abandon`

| 参数 | 行为 |
|------|------|
| `mode=keep` | 放弃同步意图：清 `desiredState` / `pendingAction` / `syncStatus=synced`，**保留当前生效快照继续转发**。用于"Kong 就是删不掉，先不删了" |
| `mode=force-local` | 强制按本地意图落地：直接 `activeVersion=0` + 软删（不再等 Kong），Kong 残留交由下一次对账/手工清理。用于"宁愿 Kong 留残留也要停这条规则" |

两种模式都写入审计字段（`abandoned_by` / `abandoned_at` / `abandon_reason`），并在 `sync-status` 中标记为 `abandoned`，避免被误认为正常 `synced`。

#### 8.7.2 部署模式切换后的存量记录处理

配置从「有 Kong」改成「无 Kong」（或反向）后，库里的存量 `pending` / `failed` 记录可能因 worker 不匹配而永久卡死。

启动时按当前模式做一次收敛：

| 切换方向 | 启动行为 |
|----------|----------|
| 有 Kong → 无 Kong | 规则与**实例**的存量 `pending` / `failed` / 超时 `syncing` 都**按快速通道直接提交**（`activeVersion=desiredVersion`、`synced`），清 `lastError`，记录一条 `mode-switch` 审计日志；实例若停在 `pendingAction=delete`，必须真正摘除（`activeVersion=0` + 软删），否则会永久留在上游池 |
| 无 Kong → 有 Kong | 存量记录已在 `synced`（快速通道产物），启动后由后台对账补推 Kong；不重新入队，避免大规模重试风暴 |
| 模式未变 | 按 8.7 正常恢复逻辑 |

> 快速通道只对"无 Kong"生效，且只在此刻清空历史同步状态，不丢业务数据；`desiredState` 保留在审计日志中可追溯。

### 8.8 生效口径（两入口一致的关键）

**生效 = `activeVersion > 0` 且未软删，读 `activePayload`。`syncStatus` 不参与生效判断。**

| 操作 | 未确认期间（pending / syncing / failed） | 确认后（提交快照） |
|------|------------------------------------------|-------------------|
| create | `activeVersion = 0` → 不在生效视图；proxy 不放行、Kong 未建 —— 一致 | `activeVersion = 1` → 生效 |
| update | `activeVersion` 不变、`activePayload` 仍是旧值 → proxy 转发旧目标、Kong 仍为旧配置 —— 一致 | `activeVersion = desiredVersion` → 切新值 |
| delete | `activeVersion` 不变、继续转发；Kong 实体仍在 —— 一致 | `activeVersion = 0` + 软删 → 停止转发 |

要点：

- **规则变更**：必须等 Kong 确认才提交快照。若不等，Kong 侧无此规则会 404，两入口立刻分裂。
- **健康状态**：反过来，本地立即生效（6.2）。健康摘除等确认 = 继续往死实例打流量，与目的相悖。这两类变更的语义差异是刻意的。
- `failed` 只表示"这次变更没生效"（新规则起不来 / 更新没应用 / 删除没删掉），不会造成两入口分裂。明确失败优于静默不一致；运维 `retry` 成功后即按上表切换。

### 8.9 生效快照的跨副本传播

内存路由表与上游池是**副本本地**的，而规则变更只提交到数据库。若不广播，只有处理该变更的副本会重建路由表，其余副本仍用启动时的旧表，直到重启——多副本下"改规则只对一个副本生效"。

采用**单调递增版本号 + 轻量轮询**（成本极低，不做全表扫、不做消息中间件）：

**`gateway_revision` 单行表**（每类实体一行）：

| 字段 | 说明 |
|------|------|
| `revision_key` | `route` / `instance`（主键） |
| `revision` | 单调递增整数，每次提交生效快照时 `+1` |
| `updated_at` | 最近变更时间 |

- 提交生效快照（8.3 阶段③）的事务里，同时 `UPDATE gateway_revision SET revision = revision + 1 WHERE revision_key = 'route'`（同事务保证原子）。
- 各副本每 `sync.reloadIntervalMs`（默认 3000）读一次这两个 `revision` 值（一条极轻的查询）。
- 提交变更的副本在收敛完成后**主动触发一次 `revision` 检查**，使**本副本**立即重建路由表（不等轮询）；其他副本仍靠自身轮询刷新，跨副本可见延迟 ≤ `reloadIntervalMs`。
- **仅当本地缓存的 revision 落后时**才重新加载该实体的生效视图（`WHERE active_version > 0 AND deleted_at IS NULL`）并重建路由表 / 上游池，双缓冲原子替换。
- 重建钩子（`onRoutesReloaded`/`onInstancesReloaded`）**成功后才推进本地 revision 游标**；钩子抛错时不推进，下一轮 poll 自动重试，避免一次瞬时异常导致该副本永久停留在旧快照。
- 首次启动时 `revision` 落后于本地 0，自然触发一次全量加载。

优点：变更到其他副本可见的延迟 ≤ `reloadIntervalMs`，无轮询全表开销；不引入 Redis/MQ 等外部依赖。若宿主已有 pub/sub，可注入 `onRevisionChanged` 回调把轮询替换为推送，接口不变。

> **推送时序硬约束**：`revision` 递增发生在 `commitActive` 的事务内，`onRevisionChanged` 必须挂在该事务的 `afterCommit` 钩子上，**不得在 commit 前触发**——否则订阅者读到的是未提交的旧 revision，会误判"无变更"跳过重建（PostgreSQL 下尤其明显），同时回滚时也不该推送。无事务的收敛路径（abandon / 模式切换）则在 `increment` 后立即推送。

> 该机制与 8.6 的任务抢占正交：8.6 管"谁来同步 Kong"，8.9 管"同步完成后所有副本怎么看到新快照"。

## 9. 负载均衡设计

同一份 `upstream.algorithm` 配置，两种入口各自翻译：Kong 侧映射到 `Upstream.algorithm` + Target.weight，proxy 侧映射到 upstream 数组。

### 9.1 支持的策略与两入口映射（Kong 免费版能力内）

| 策略 | 本库值 | Kong 侧（免费版） | 应用 proxy 侧 | 阶段 |
|------|--------|-------------------|---------------|------|
| 轮询 | `round-robin` | `Upstream.algorithm=round-robin` | upstream 数组，http-proxy 原生轮询 | P0 |
| 加权轮询 | `weighted` | `round-robin` + Target.weight（免费版支持） | 按 weight 展开 upstream 数组（重复项） | P0 |

不使用 least-connections / consistent-hashing：Kong 免费版不支持，配了在 Kong 侧无法生效，会导致"规则声明的策略"与"Kong 实际行为"不一致、两入口语义对不齐。扩展点见 9.6。

> 两入口的加权实现有细微差异：Kong 是平滑加权轮询（nginx 算法），proxy 侧是数组重复的朴素轮流。**长期比例一致，单次序列可能不同**。对无状态服务无影响；若业务依赖严格顺序，应改用 round-robin。

### 9.2 轮询与加权（P0）

Kong 侧：Upstream.algorithm 默认 round-robin；每个 Target 带 `weight`（默认 100），Kong 按权重比例分配。

proxy 侧：`@fastify/http-proxy` 的 `upstream` 支持数组并原生轮询：

```javascript
// round-robin：实例直接组成数组
upstream: instances.map(i => i.url)

// weighted：按 weight 展开（weight=100 与 50 → 2:1）
upstream: instances.flatMap(i => Array(i.weight).fill(i.url))
// 用最大公约数归一化：100/50 → [2,1]，避免权重数值过大直接撑爆数组
```

- **超上限处理**：归一化后总槽位仍超过 `maxUpstreamSlots`（默认 1000）时，**拒绝该规则配置并告警**，不做静默抽样——抽样会改变实际权重比，等于悄悄违反配置。
- 实例上下线 / 权重变更 → 重算数组 → 原子替换。
- 健康检查摘除的实例不进数组（第 6 节实例状态过滤）。

### 9.3 Target 权重更新（Kong 只增不删语义）

Kong 的 Target 是 append-only——同一 target 可有多条 weight 记录，最后一条生效。本库封装：

```
应用注册/改权重 (url=10.0.1.5:3000, weight=100)
   │
   ├─ 查 Kong 该 Upstream 下此 target 的历史记录
   ├─ 把旧的生效记录 weight 置 0（等效删除，Kong 不支持物理删 target）
   └─ 追加新记录 weight=100
健康检查失败摘除
   └─ 追加 weight=0 记录（等效摘除）；恢复时追加回原 weight
```

对外暴露"注册/改权重/摘除/恢复"的语义，内部处理追加细节，业务无感。Upstream 名由本系统确定性命名（`fgw-<ruleId>`），只操作本系统自己写入的 targets。

> **硬约束**：任何"全量计算 targets"的路径（规则新建/更新、启动对账、模式切换）都必须按实例 `status` 计算权重——仅 `healthy` 使用原 weight，`unhealthy` / `draining` 一律 0。否则一次规则更新或对账就会把已摘除的死实例按原权重加回 Kong，绕过本库健康判定。proxy 入口的热路径同理，只用 `findHealthy` 的结果。

### 9.4 负载均衡配置位置

策略配置在规则级（`upstream.algorithm`），权重来自实例级（`gateway_service.weight`，注册时上报）。两者独立：

- 改策略 → 改规则 → 触发 Kong Upstream.algorithm 更新 + proxy upstream 重排。
- 改权重 → 实例重注册 → 触发 Kong Target 追加 + proxy 数组重算。

### 9.5 Upstream 粒度（按规则建，不按服务名共享）

每条规则一个 Upstream（`fgw-<ruleId>`），即使多条规则引用同一 `serviceName` 也各建一个。代价是同一后端可能对应多个 Upstream，收益是：

- 每条规则的 `algorithm` / `healthCheck` 配置互不干扰（共享 Upstream 时无法为不同规则设不同健康阈值）。
- 实体名与规则 id 一对一，删除/清理可精确到规则，不会波及其他规则。
- 实例变更时按 `serviceName` 找出所有引用规则，逐个同步各自 Upstream 的 targets。

### 9.6 扩展点：LoadBalancer 可插拔选择器

负载均衡策略做成可插拔选择器（`LoadBalancer` 接口：`select(instances, ctx) → instance`），默认只注册 round-robin / weighted 两个实现。如需接入其他策略（如 Kong 企业版的 least-connections / consistent-hashing）：

1. 注册新的选择器实现（proxy 侧自定义上游选择，见下表）。
2. `UpstreamConfig.algorithm` 枚举放开对应值，Kong 翻译层补齐 `Upstream.algorithm` + `hash_on`。
3. 无需改动规则模型、注册链路、健康检查——扩展点隔离，现有功能不受影响。

proxy 侧自定义实现路径：

| 方案 | 做法 | 取舍 |
|------|------|------|
| A. 自定义上游选择（推荐） | http-proxy 的 `upstream` 改为按请求动态取值（函数），本库维护每实例活跃连接计数（onRequest +1、onResponse/onError -1）选最小；一致性哈希用 `hash_on` 对 ip/header/cookie 算哈希映射到实例环 | 灵活、与 Kong 语义对齐；需扩展 http-proxy 用法 |
| B. 前置独立调度 | `preHandler` 先选定 target 写 `request.gateway.target`，proxy handler 用该单地址转发 | 更可控；但要接管 http-proxy 的 target 选择，耦合略高 |

一致性哈希需处理实例上下线时哈希环重分布，尽量只影响相邻节点（虚拟节点方案）。

> **已知范围差异**：`fallbackTargets` 仅在 proxy 入口生效（`findHealthy` 为空时按配置权重加入本地上游池）。Kong 入口的上游 targets 全部来自已注册实例，不注入静态兜底——因为 Kong targets 是 append-only，静态兜底与动态实例注册并存时需要按"是否有健康实例"反复压制/恢复其权重，容易与探测下发的 weight 打架。需要兜底的部署请走 proxy 入口，或向对应 service 注册一个真实实例。

## 10. 插件系统（两入口复用）

内置插件：`rate-limit`、`cors`、`rewrite`、`header-inject`。同一份插件配置通过 `toKong()` 译为 Kong Plugin、通过 `toLocal()` 译为 Fastify hook，两入口复用。用户可 `registerPlugin(custom)` 扩展。

> `rate-limit` 的本地桶窗口固定 60s，因此 `limit` 一律换算成"每分钟配额"：`minute` 直接取、`second` ×60、`hour` ÷60（至少 1）。Kong 侧由 `rate-limiting` 插件按自身窗口处理，两者语义对齐。桶状态挂在**插件管理器实例级** `state` 上，按「插件实例 + 规则 id + 维度 + 身份」隔离：既避免多规则互相挤占，也保证同进程内多个网关实例的限流桶互不串扰。身份取自请求头配置 `key` 时，按 HTTP 大小写不敏感语义查询（Fastify `request.headers` 键恒小写，配置名统一转小写后再取），避免不同用户因 header 名大小写塌缩成同一个 `anonymous` 桶。

## 11. 数据模型

三张业务表（`gateway_route` / `gateway_service` / 辅助表），均带同步队列字段、乐观锁、软删除；字段类型以 PostgreSQL 为例。

> **表名映射**：下文表结构用逻辑名（如 `gateway_route`），实际物理表名 = 配置项 `dbTableNamePrefix`（默认 `t_`）+ 逻辑名，即 `t_gateway_route`。第 6、8 节的 SQL 示例按默认前缀写 `t_gateway_*`；若修改前缀，SQL 中的表名需同步替换。

### 11.1 gateway_route（转发规则）

| 字段 | 类型 | 可空 | 默认 | 说明 |
|------|------|------|------|------|
| `id` | uuid | 否 | gen | 主键；Kong 实体名由此派生 |
| `name` | varchar(128) | 否 | | 规则名 |
| `path` | varchar(255) | 否 | | 匹配路径（7.5 子集） |
| `methods` | jsonb | 是 | null | `["GET","POST"]` |
| `hosts` | jsonb | 是 | null | |
| `headers` | jsonb | 是 | null | |
| `strip_path` | boolean | 否 | true | |
| `regex_priority` | integer | 否 | 0 | 透传 Kong |
| `protocol` | varchar(16) | 否 | 'http' | |
| `timeout` | jsonb | 是 | null | `{connect,read,write}` |
| `retries` | integer | 否 | 0 | |
| `service_name` | varchar(128) | 否 | | 关联实例表 |
| `algorithm` | varchar(32) | 否 | 'round-robin' | |
| `health_check` | jsonb | 是 | null | 规则级覆盖 |
| `fallback_targets` | jsonb | 是 | null | |
| `plugins` | jsonb | 是 | null | 插件配置数组 |
| `active_version` | integer | 否 | 0 | **生效版本，0=未生效** |
| `active_payload` | jsonb | 是 | null | **生效快照（Kong+proxy 共用）** |
| `desired_version` | integer | 否 | 0 | 期望版本 |
| `desired_state` | jsonb | 是 | null | 期望快照 |
| `pending_action` | varchar(16) | 是 | null | create/update/delete |
| `sync_status` | varchar(16) | 否 | 'synced' | synced/pending/syncing/failed |
| `retry_count` | integer | 否 | 0 | |
| `next_retry_at` | timestamptz | 是 | null | |
| `last_error` | text | 是 | null | |
| `abandoned_by` | varchar(64) | 是 | null | 弃权操作者（8.7.1） |
| `abandoned_at` | timestamptz | 是 | null | 弃权时间 |
| `abandon_reason` | text | 是 | null | 弃权原因 |
| `locked_by` | varchar(64) | 是 | null | 抢占副本标识 |
| `locked_at` | timestamptz | 是 | null | 抢占时间 |
| `version` | integer | 否 | 0 | 乐观锁 |
| `deleted_at` | timestamptz | 是 | null | 软删除（paranoid） |
| `created_at` / `updated_at` | timestamptz | 否 | now | |

索引：

| 索引 | 用途 |
|------|------|
| `(sync_status, next_retry_at)` | worker 扫待同步任务 |
| `(sync_status, locked_at)` | 锁超时接管扫描 |
| `(service_name)` | 按服务名找引用规则（实例变更时批量同步） |
| `(path)` | 路由匹配与管理查询 |
| **`unique (path) WHERE deleted_at IS NULL`** | **同 path 只允许一条生效规则**（防止两入口命中不同规则） |
| `(deleted_at)`（部分索引 `WHERE deleted_at IS NULL`） | 生效视图读取 |

> **path 唯一性必须在库层强制**，不能只靠应用校验：同 path 两条规则时，Kong 侧按 `regex_priority`/创建顺序随机命中，proxy 侧最长前缀同长时也无定论，两入口必然不一致，且删掉其中一条后另一条行为突变。保存接口捕获唯一冲突返回 409（`conflict`，附冲突的规则 id）。

### 11.2 gateway_service（服务实例）

| 字段 | 类型 | 可空 | 默认 | 说明 |
|------|------|------|------|------|
| `id` | uuid | 否 | gen | 主键 |
| `service_name` | varchar(128) | 否 | | 与规则 `service_name` 对应 |
| `url` | varchar(255) | 否 | | `http://host:port` |
| `weight` | integer | 否 | 100 | 负载权重 |
| `status` | varchar(16) | 否 | 'healthy' | healthy/unhealthy/draining |
| `health_path` | varchar(128) | 是 | null | 覆盖默认 `/health` |
| `metadata` | jsonb | 是 | null | 扩展信息 |
| `active_version` | integer | 否 | 0 | >0 = 在上游池中 |
| `pending_action` | varchar(16) | 是 | null | |
| `sync_status` | varchar(16) | 否 | 'synced' | |
| `retry_count` | integer | 否 | 0 | |
| `next_retry_at` | timestamptz | 是 | null | |
| `last_error` | text | 是 | null | |
| `locked_by` | varchar(64) | 是 | null | |
| `locked_at` | timestamptz | 是 | null | |
| `last_checked_at` | timestamptz | 是 | null | 最近一次健康判定时间（无 Kong 模式） |
| `version` | integer | 否 | 0 | 乐观锁 |
| `deleted_at` | timestamptz | 是 | null | 软删除 |
| `created_at` / `updated_at` | timestamptz | 否 | now | |

索引：

| 索引 | 用途 |
|------|------|
| `(service_name, status)` | 取某服务健康实例 |
| `(sync_status, next_retry_at)` | worker 扫待同步 |
| `unique (service_name, url) WHERE deleted_at IS NULL` | 防重复注册 |
| `(deleted_at)`（部分索引） | 生效视图读取 |

**实例生命周期与规则解耦**（关键，避免误删上游）：

- 实例属于**服务**（`service_name`），不属于某条规则。删除一条规则**只删该规则自身的 Kong 实体**（Upstream/Service/Route/Plugin）与本地记录，**不删实例**。
- 只有当某 `service_name` **再无任何生效规则引用**（`active_version > 0 AND deleted_at IS NULL` 的规则里 `service_name` 不再出现）时，才进入实例清理候选。
- 实例清理是独立的后台任务（`instance-cleanup`），只做本地软删除；不随删规则同步执行，避免误伤"规则重建中"的场景。Kong 侧无需额外摘除动作——target 挂在**规则**的 upstream 下，规则删除时已随 upstream 一并移除；候选判定成立即意味着该 serviceName 已无任何引用它的 upstream。宽限期（`instanceCleanup.graceMs`，默认 60s）内若实例被重新注册或正在下发（`pendingAction=create` / `syncStatus=syncing`），重新计时而不是删除。

> `desired_state` 对实例是完整的目标行快照（url/weight/status），规则则是完整 `RouteDefinition` 快照；两者结构在服务层由 JSON Schema 校验（schema 目录）。

### 11.3 辅助表

**`gateway_revision`（单行，按实体类）—— 8.9 跨副本广播**

| 字段 | 类型 | 说明 |
|------|------|------|
| `revision_key` | varchar(32) PK | `route` / `instance` |
| `revision` | bigint | 单调递增，提交快照时 +1 |
| `updated_at` | timestamptz | 最近变更 |

**`gateway_leader`（单行，租约锁）—— 6.1.2 探测权 leader（所有部署模式通用）**

| 字段 | 类型 | 说明 |
|------|------|------|
| `leader_key` | char(16) PK | 固定 `health-probe` |
| `owner` | varchar(64) | 当前持有者（instanceId） |
| `renewed_at` | timestamptz | 最近续约时间（判租约过期、接管） |

> 两表都只有一到两行，读写成本可忽略，无需额外索引。

## 12. 团队规范对齐（依据 @kne/prompts-fastify-libs）

| 规范项 | 本库落地 |
|--------|----------|
| `fastify-plugin` 包装，声明 `name` / `dependencies` | 插件入口用 fp 包装并声明依赖 |
| `@kne/fastify-namespace` 组织模块 | `modules: [['controllers', 目录], ['services', 目录], ['models', addModels(...)]]` 目录自动加载 |
| 目录结构 `index.js + libs/{controllers,services,models,schema,utils}` | 采用该结构（第 13 节） |
| 配置默认值 + 可覆盖 + 扩展点注入，禁止硬编码依赖 | `Object.assign` 默认值 + `getRouteRepository` / `getInstanceRepository` / `onSyncFailed` 等回调注入 |
| 数据库连接由宿主注册 `@kne/fastify-sequelize`，插件用 `fastify.sequelize.addModels()`，不自建连接 | 按此方式加载模型 |
| 模型不显式定义 id/外键、camelCase 访问、JSONB 存扩展、软删除 `paranoid: true` | 表结构按第 11 节，扩展配置用 JSONB，删除统一软删（8.3） |
| 语义化错误 + 统一 `setErrorHandler` | 管理接口统一错误处理，含 path 子集校验 422、乐观锁 409 |
| `package.json` peerDependencies | fastify / fastify-plugin / @kne/fastify-namespace / @kne/fastify-sequelize |

网关属基础设施插件，不含业务资源 CRUD、不做 tenant 数据隔离；团队规范里的 Service 首参 tenantId、5 路径 CRUD、`getAuthenticate(type)` 等面向业务资源的约定不采用。

## 13. 目录结构（按团队规范）

```
fastify-gateway/
├── index.js                    # fp 包装的插件入口 + 默认 options + namespace 注册
├── libs/
│   ├── controllers/            # 管理接口：routes / instances / sync / sync-status
│   ├── services/
│   │   ├── route.js / instance.js
│   │   ├── health.js           # 健康探测与判定（本库统一探测，按实例，写 status）
│   │   ├── leader.js           # 探测权 leader 租约（抢占/续约/接管，所有部署模式通用，6.1.2）
│   │   ├── revision.js         # gateway_revision 提交与轮询（跨副本广播）
│   │   ├── kong-sync.js        # 实体写入顺序、补偿清理、限速局部对账
│   │   ├── instance-cleanup.js # 无规则引用的实例清理
│   │   └── sync-worker.js      # 队列扫描 + CAS 抢占 + 退避 + 锁超时接管
│   ├── models/                 # route / service model（含生效快照与同步字段）
│   ├── schema/                 # 管理接口 schema、desiredState 校验、path 子集校验
│   ├── adapters/
│   │   ├── base.js             # 入口适配器接口
│   │   ├── kong.js             # Kong 入口：实体翻译与写入
│   │   └── local.js            # proxy 入口：通配路由 + 内存路由表
│   ├── core/
│   │   ├── route-repository.js / instance-repository.js
│   │   ├── translator.js       # RouteDefinition → Kong 实体（第 7 节映射）
│   │   ├── route-table.js      # 内存路由表：最长前缀匹配 + 双缓冲替换
│   │   ├── load-balancer.js    # 策略 → upstream 数组 / 选择逻辑（第 9 节）
│   │   └── metrics.js          # 计数器/直方图
│   ├── plugins/                # 内置插件 rate-limit / cors / rewrite / header-inject
│   └── utils/
├── package.json                # peerDependencies 见第 12 节
├── README.md
└── tests/                      # 单元 + 集成 + 故障演练（第 18 节）
```

## 14. 配置项（插件注册）

所有入口前缀都是参数，不写死。下面示例值仅为举例，注册时按实际改写：

```javascript
await fastify.register(require('@kne/fastify-gateway'), {
  name: 'gateway',

  // 管理接口前缀（规则管理 / 服务注册 / 同步状态接口挂在其下）—— 示例值，可配
  prefix: '/api/gateway',

  // 应用 proxy 入口 —— 前缀完全可配，示例 /gw/api 非写死
  proxy: {
    enabled: true,
    prefix: '/gw/api',           // proxy 转发入口前缀，按实际配置
    changeOrigin: true,
    http2: false,
    maxBodySize: 10 * 1024 * 1024
  },

  // Kong 入口：配了 adminUrl 才启用；不配则只有应用 proxy 入口
  kong: {
    adminUrl: null,              // 例 'http://kong:8001'；null = 无 Kong 入口（走快速通道）
    token: { env: 'KONG_ADMIN_TOKEN' },  // 支持 {env} / () => string，避免明文进代码库与日志
    namePrefix: 'fgw-',          // 确定性命名前缀：Kong 实体名 = prefix + ruleId
    requestTimeoutMs: 5000,
    syncMode: 'async'            // 'async'(默认) | 'sync'(等首次尝试结果)
  },

  // 两阶段同步 + 指数退避（详见第 8 节）
  sync: {
    maxRetries: 8,               // 超过转 failed
    baseDelayMs: 1000,
    maxDelayMs: 60000,
    jitterRatio: 0.2,
    syncTimeoutMs: 30000,        // syncing 卡死/锁超时判定
    syncWaitMs: 5000,            // syncMode:'sync' 时等待首次结果的超时，超时返回 202
    workerIntervalMs: 1000,      // worker 扫描间隔
    reloadIntervalMs: 3000,      // 跨副本生效版本轮询间隔（8.9）
    instanceId: null,            // 副本标识，默认 hostname+pid
    onSyncFailed: (record, error) => {}   // 转 failed 时的告警回调(宿主注入)
  },

  // 启动对账限速（8.5）
  reconcile: {
    concurrency: 4,              // 同时在途 Kong 请求上限
    qps: 20,                     // 全局 QPS 上限
    jitterMs: 200,               // 每条规则抖动（对账循环内），防多副本惊群
    batchPauseMs: 30000          // 每 100 条规则暂停，让位业务同步
  },

  // 健康检查：探测主体恒为本库；Kong healthchecks 强制关闭，见 6.1
  healthCheck: {
    path: '/health',             // 默认路径，可被实例 healthPath / 规则 healthCheck.path 覆盖
    intervalMs: 10000,           // 探测周期，也是 leader 抢占/续约周期
    timeoutMs: 3000,
    concurrency: 4,              // 单轮并发探测数（串行时实例多会追不上探测周期）
    unhealthyThreshold: 3,
    healthyThreshold: 2,
    leaderLeaseMs: 30000,        // 探测权租约（默认 intervalMs*3，抢占/续约/接管见 6.1.2）
    drainTimeoutMs: 10000        // 优雅下线最长等待（6.2.1）
  },

  // 负载均衡全局默认（规则可覆盖，见 7.3）
  loadBalance: {
    defaultAlgorithm: 'round-robin',
    maxUpstreamSlots: 1000,      // weighted 展开上限，超过拒绝配置并告警
    onOverflow: 'reject'         // 不做静默抽样
  },

  dbTableNamePrefix: 't_',
  plugins: [],

  // 扩展点：均由宿主注入（返回自定义 Repository；不实现则用默认仓库）
  // 形如 (deps) => ({ ...deps, model }) => Repository（可返回 Promise）
  getRouteRepository: null,
  getInstanceRepository: null,
  onRouteMatched: (ctx) => {},
  onRevisionChanged: (key) => {}  // 可选：宿主有 pub/sub 时把 8.9 轮询换成推送
});
```

前缀类参数：`prefix`（管理接口/服务注册/同步状态接口）、`proxy.prefix`（proxy 转发入口）。Kong 域名不由本库配置（Kong 侧监听）。三者独立。

## 15. API Surface

**服务注册接口（应用启动时调用，路径 = `<prefix>/instances`）**
- `POST <prefix>/instances` —— 注册实例（本地立即入池；异步同步 Kong targets）
- `DELETE <prefix>/instances/:id` —— 注销实例（本地立即出池；异步摘除 Kong target）
- `POST <prefix>/instances/:id/weight` —— 改实例权重（触发两入口重排）
- `GET <prefix>/instances?serviceName=` —— 查询实例

**规则管理接口（路径挂在 `<prefix>` 下）**
- `GET /routes` —— 默认返回**生效值**（`activePayload`）+ `syncStatus` / `hasPendingChange`；`?draft=true` 返回编辑草稿（8.3.2）
- `POST /routes` / `POST /routes/:id/save` —— 新建/保存（走两阶段；update 需带 `version`，冲突 409；`path` 重复 409）
- `DELETE /routes/:id` —— 删除（走两阶段；只删规则自身，不动实例，11.2）
- `POST <prefix>/sync` —— 先排空待同步队列（立即下发），有 Kong 时再后台触发一轮全量对账（按确定性命名逐条修正，限速见 8.5；若已有对账在途则并入该轮）；返回 `{ triggered: true, reconcile: 'started' | 'skipped' }`，`started` 表示"已触发/已在跑"，不代表已跑完

**同步状态接口（路径挂在 `<prefix>` 下，见 8.7）**
- `GET <prefix>/sync-status` —— 列出所有非 `synced` 记录（状态/操作/重试次数/错误/锁持有者）
- `POST <prefix>/sync-status/:id/retry` —— 手动重试规则或实例（重置 retryCount，回 `pending`；规则会立即触发一次收敛）
- `POST <prefix>/sync-status/:id/abandon` —— 放弃同步意图（`mode=keep|force-local`，8.7.1）

**实例方法（fastify.gateway）**
- `fastify.gateway.sync()` —— 排空待同步队列；有 Kong 时后台触发全量对账
- `fastify.gateway.retrySync(id)` —— 手动重试某条失败记录
- `fastify.gateway.syncStatus()` —— 当前同步状态列表
- `fastify.gateway.export()` —— 导出 Kong declarative config（辅助）
- `fastify.gateway.routes` —— 当前生效规则（`activePayload` 只读缓存）
- `fastify.gateway.instances(serviceName)` —— 某服务当前健康实例列表
- `request.gateway` —— 请求级上下文（rule、target、traceId）

## 16. 可观测性

除状态查询接口外，暴露以下指标（`metrics.js`，宿主可挂到任意 exporter）：

| 指标 | 类型 | 说明 |
|------|------|------|
| `gateway_sync_total{action,result}` | counter | 同步次数，result=success/retry（最终失败另走 `onSyncFailed` 与日志） |
| `gateway_sync_duration_ms{action}` | histogram | 单次 Kong Admin 调用耗时（action=get/put/post/patch/delete） |
| `gateway_reconcile_total{result}` | counter | 对账轮次，result=ok/error |
| `gateway_kong_request_errors_total{status}` | counter | Kong 侧非 2xx 响应码分布 |
| `gateway_instances{service,status}` | gauge | 各服务实例健康分布（按 service+status 聚合计数；每次重载先 `gaugeReset` 清旧 label 组合，避免状态迁移后残留陈旧读数） |
| `gateway_proxy_requests_total{rule,status}` | counter | proxy 入口命中量与错误率 |
| `gateway_proxy_errors_total{status}` | counter | 转发层错误（502/504 等） |
| `gateway_upstream_overflow_total{rule}` | counter | 运行期加权槽位溢出的降级次数（保存期已拦，仅历史数据会命中） |

积压/待同步数量不做常驻 gauge——它随写操作变化，采集时直接查 `GET <prefix>/sync-status`（或 repository）即可，避免后台为指标额外扫表。宿主取数用 `fastify.gateway.metrics.snapshot()`，需要按采集窗口清零时用 `reset()`。

日志：每条同步记录带 `ruleId` / `action` / `retryCount` / `lockedBy`，失败打印 Kong 响应体摘要（脱敏 token）。

## 17. 安全边界（红线）

> **管理接口必须由宿主加认证或限制在内网。** `<prefix>` 下的规则 CRUD、`/sync`、`/sync-status/:id/retry` 能直接改写线上路由与流量走向；本库不提供鉴权，若该前缀暴露在公网，等于**开放匿名路由改写能力**，可被用于流量劫持。部署时必须满足以下之一：
>
> - 挂在已有 OIDC/网关认证之后（复用宿主 `getAuthenticate` 或统一认证中间件）；
> - 仅监听内网地址 / 由 Ingress 限制来源网段；
> - 与业务接口分离端口部署。

其他：Kong Admin token 通过 `{env}` 或函数注入，禁止写入代码库、配置文件和日志；`sync-status` 响应中不回显 token。

## 18. 测试策略

**单元测试**

- 路由翻译（7.4 映射表逐字段：path/methods/hosts/stripPath/timeout/retries → Kong 实体）；
- path 子集校验：正则/参数路由被 422 拒绝；
- **proxy 匹配四维**（4.2.1）：methods 不匹配不放行、hosts 泛域名、headers 全匹配；多规则命中时的优先级排序；
- **stripPath 两入口一致**（4.2.2）：`stripPath=true` 时上游收 `/123`、`false` 时收 `/user/123`；prefix/path 归一（重复斜杠、尾斜杠）；
- 负载均衡：round-robin 顺序、weighted 展开比例与公约数归一化、超 `maxUpstreamSlots` 拒绝、两入口比例一致；
- 内存路由表：最长前缀匹配、精确优先、双缓冲替换期间无脏读；
- target 权重更新（Kong 追加语义）、插件双实现、Repository 读写、注册/注销逻辑、不同 `proxy.prefix` 路由注册；
- 状态机纯逻辑：`activeVersion` 提交规则、退避序列计算（含抖动上下界）、锁超时判定；
- **变更叠加**（8.3.1）：`activeVersion==0` 时 update 保持 `pendingAction=create`；删未确认的 create 直接清理；同版本重复提交幂等；
- **健康阈值与按实例判定**（6.1.1）：连续失败达 `unhealthyThreshold` 才 unhealthy、连续成功达 `healthyThreshold` 才恢复；同一实例被多规则引用只探一次、共享一份 status；
- **Kong healthchecks 关闭**（6.1）：翻译 Upstream 时省略 `healthchecks` 字段（Kong 填全 0 默认关闭态，不能写 null）；对账用 `healthchecksOff()` 按触发阈值判定并纠正被误开的探测；
- **leader 租约纯逻辑**（6.1.2）：抢占条件（owner 是自己或租约过期）、续约、过期接管、旧 leader 降级防脑裂的状态判定。

**集成测试**

- proxy 入口：真实 Fastify + 上游 stub，验证 `<proxy.prefix> + path` 转发/改写/超时/实例上下线，统计各实例命中比例验证负载均衡；
- Kong 入口：mock Admin API 验证实体按 8.5 顺序下发完整正确；
- 双入口并存：配 Kong 时两入口同时可访问、实例状态一致；
- 确定性命名与来源隔离：Kong 实体名 = `fgw-<ruleId>`，删除按此精确 DELETE；Kong 上预置一条非本系统命名的同 path 配置，全量 `sync()` 与规则删除后该配置原样保留；本库不读取/不 diff Kong 全量配置；
- **无 Kong 快速通道**：`adminUrl=null` 下规则 CRUD 与实例注册**立即生效**（`activeVersion>0`、`synced`），worker 只做本地提交、无 Kong 调用；
- **乐观锁**：并发 update 同一条规则，后者带旧 version → 409，`desiredState` 不被覆盖；
- **path 唯一**：并发创建同 path 两条规则，一条成功一条 409（库层唯一约束生效）；
- **软删除**：删除成功后记录 `deletedAt` 非空且不在生效视图，审计可查；
- **跨副本刷新**（8.9）：副本 A 提交快照后 `gateway_revision` +1；副本 B 在 `reloadIntervalMs` 内重建路由表并命中新目标；
- **探测权 leader**（6.1.2）：启动 3 个副本模拟，仅 1 个获得探测权并写 `status`、下发 Kong weight，其余只读；leader 崩溃/停止续约后其他副本在一个租约周期内接管；旧 leader 恢复后自动降级，不出现双写；
- **Kong healthchecks 关闭**（6.1）：有 Kong 部署下，本库摘除实例后 Kong 侧不因自身探测把 weight 加回（验证 Kong hc 未参与判定）；
- **删规则不删实例**（11.2）：3 条规则共用 serviceName，删其中 1 条后实例仍在池中、其他两条正常转发；删完所有引用规则后实例进入清理候选并被摘除；
- **abandon 逃生**（8.7.1）：delete 永久 failed 后 `mode=keep` 保留转发、`mode=force-local` 本地停用；状态标记 `abandoned`；
- **模式切换收敛**（8.7.2）：有 Kong → 无 Kong 启动后存量 `pending`/`failed` 全部转 `synced`，无残留卡死。

**故障演练（关键）**

| 场景 | 预期 |
|------|------|
| Kong 部分成功（Upstream 成功、Route 失败） | 重试补齐；最终成功则一致，最终失败则按名字清理残留、不留幽灵实体 |
| Kong 全挂时应用启动 | 应用正常启动、proxy 入口可用；同步停在 `pending` 反复退避，恢复后自动补齐 |
| 多副本并发（模拟 3 个 worker） | 同一记录只被一个副本处理，`retryCount` 不重复增长，无重复 PUT |
| 副本在处理中崩溃 | 超过 `syncTimeoutMs` 后其他副本接管并完成 |
| path 热变更 | proxy 旧路径立即失效、新路径立即生效，无需重启、无 Fastify 路由冲突 |
| 健康判定抖动 | 只有本库 leader 探测、Kong hc 已关，摘除/恢复无"本地摘、Kong 加回"的来回抖 |
| 健康 leader 崩溃 | 租约过期后其他副本接管探测，最迟一个 `leaderLeaseMs` 内恢复，无探测真空、无双 leader 写 |
| 删除规则时 Kong 返回 404 | 视为成功，本地软删除，不进入重试 |
| Kong Admin 限流（429） | 对账与同步按退避+QPS 上限重试，不因对账压垮 Kong |

## 19. 分期实施

| 阶段 | 范围 | 产出 |
|------|------|------|
| P0 | 路由模型（第 7 节）+ 规则/实例表（第 11 节，含 path 唯一约束）+ Repository + 服务注册接口 + round-robin/weighted 负载均衡 + proxy 入口（通配路由 + **四维匹配 + stripPath + prefix 归一**）+ **无 Kong 快速通道** + 单测 | 可用 MVP（无 Kong 也能跑：注册 + `<proxy.prefix>` 转发 + 轮询/加权，两入口匹配语义已对齐） |
| P1 | 健康检查（**本库统一探测 + 关闭 Kong healthchecks + 按实例判定**）+ 实例摘除/恢复（本地优先 + **draining**）+ 两阶段状态机（第 8 节：快照生效、退避、CAS 抢占、锁接管、**变更叠加**、**abandon 逃生**、**模式切换收敛**）+ **生效版本跨副本广播（8.9）** + **探测权 leader 租约（抢占/续约/接管/防脑裂，6.1.2，所有部署模式通用）** + Kong 入口（顺序写入、失败补偿、**限速局部对账 + hc 关闭校验**）+ 同步状态接口 + **实例与规则解耦清理** | 双入口打通，同步可靠、可观测、多副本安全 |
| P2 | 插件系统 + path 热变更 + 乐观锁 + metrics + 故障演练用例 | 功能完整、可运维 |
| P3 | declarative config 导出 + 文档/示例 + 发 npm | 可交付 |
