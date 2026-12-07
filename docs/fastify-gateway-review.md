# 《Fastify 网关库设计方案》评审报告

> 审阅对象：`fastify-gateway-design.md`（654 行，15 章）
> 结论：**骨架正确、方向可用，但有 5 个阻断级缺陷必须先修**，否则实现阶段会出「网关不可用 / 两入口分裂 / 幽灵配置 / 多副本抢任务」这类线上事故。

---

## 总体评价

方案把「一份规则事实源 → 双入口投影 → 两阶段同步」这条主线立住了，对齐 Kong 概念模型、免费版负载均衡收敛、团队 fastify 插件规范也都做到位。问题不在大方向，而在**几个关键维度的建模不严谨**：

- 状态模型把"是否生效"和"同步到哪一步"混成一个字段，实现时必踩坑；
- 忽略了"无 Kong"和"多副本"两个最常见的运行态；
- Kong 侧多实体写入没有一致性兜底；
- 健康检查存在双份探测冲突。

下面按 P0（阻断）/ P1（重要）/ P2（优化）分级。

---

## P0 阻断级（必须先修，否则实现即出错）

### P0-1 状态模型自相矛盾：`syncStatus` 一个字段扛了两个正交职责

**位置**：第 20、104 行「仅 `syncStatus=synced` 的进入生效视图」 ↔ 第 313、415、419 行「pending 时生效字段保持旧值继续转发」。

**问题**：这二者不能同时成立。
- 若"生效视图 = 过滤 `syncStatus==='synced'`"，则一条规则进入 `pending(update)` 后**不再是 synced** → 立刻从生效视图消失 → proxy 停止转发，而 Kong 侧仍是旧配置还在转发 → **两入口直接分裂**。
- 但 7.7.6 又写"pending 时生效字段是旧值、继续转发"。同一份文档两套逻辑。

**根因**：「这条规则当前是否在服役」和「它的变更同步到了哪一步」是两个正交维度，被压进了一个 `syncStatus`。实现者按哪个理解都会出 bug。

**建议**：拆成两组字段，显式版本化。
- 生效维度：`activeVersion`（int）或 `activePayload`（当前 Kong+proxy 正在用的那份快照），另加 `isActive`。
- 同步维度：`syncStatus` / `pendingAction` / `desiredVersion` / `desiredState` / `retryCount` …
- 变更流程改为：写 `desiredVersion = activeVersion + 1` 的 `desiredState` → 同步成功 → `activeVersion = desiredVersion`。
- 生效视图按 `activeVersion` 取快照，**与 `syncStatus` 完全解耦**：update/delete 期间 `activeVersion` 不动，天然"旧值继续生效"；create 期间无 activeVersion，天然不生效。
- 至少也要把第 20、104 行的"仅 synced 进入生效视图"改成"按生效字段/activeVersion 进入生效视图"，消除矛盾。

---

### P0-2 无 Kong 时两阶段未短路，proxy-only 部署会被卡死

**位置**：7.6 同步动作表、第 5 节注册流程、7.7 全流程。

**问题**：所有变更都写死"pending → 同步 Kong → synced"。但**没配 `kong.adminUrl` 时根本没有 Kong 可同步**。照此实现，proxy-only 部署下：注册实例、建规则永远停在 `pending` → 永不进入生效视图 → **网关完全不可用**。而"无 Kong 也能跑"恰恰是本方案的立身场景（P0 目标）。

**建议**：同步链路短路。
- `kong.adminUrl == null`：变更落库**直接置 `synced`/active**，不发任何 Kong 调用，worker 空转（或根本不启动）。
- 在 7.6、7.7.3 显式加「无 Kong 快速通道」分支，并在 P0 测试用例里覆盖"无 Kong 下 CRUD 立即生效"。

---

### P0-3 多副本部署：sync-worker 无并发控制，会抢任务/重复同步

**位置**：7.7 全文、第 11 节目录；全文无一处提多实例。

**问题**：本库是嵌在业务应用里的 fastify 插件，生产必然多副本。每个副本都起 sync-worker 扫 `pending` → **多个 worker 抢同一条记录**：重复 PUT Kong、状态互相覆盖、retryCount 乱涨、甚至 A 副本删了 B 副本正在同步的实体。这是最容易被忽略、上线才炸的问题。

**建议**：任务抢占 + 行锁。
- 取任务用 `UPDATE ... SET syncStatus='syncing', lockedBy=:instanceId, lockedAt=now() WHERE id=:id AND syncStatus='pending'`（条件更新 CAS，抢到才处理）；或 PG 的 `SELECT ... FOR UPDATE SKIP LOCKED`。
- 加 `lockedBy` / `lockedAt` 字段；`syncing` 超 `syncTimeoutMs` 视为锁过期可被其他副本接管（正好复用现有的卡死判定）。
- 新增一节「多实例与任务抢占」。

---

### P0-4 Kong 侧多实体写入无补偿，最终 failed 会留"幽灵配置"

**位置**：7.5/7.6，一条规则 = Upstream + Service + Route + Targets + Plugins，多次 HTTP 调用。

**问题**：Kong Admin API 没有跨实体事务。create 时若 Upstream/Service 成功、Route 失败：重试靠幂等 PUT 能补（OK）；但若**最终 `failed`**，Kong 上残留 Upstream+Service+部分 Plugin —— 而方案规定"以本地库为准、Kong 上库外配置一律不碰"，这些残留**永远不会被清理**，成为幽灵。同时删除也没有依赖顺序定义（Route 依赖 Service，Service.host 依赖 Upstream）。

**建议**：
- 明确**创建顺序** Upstream → Service → Route → Plugins；**删除逆序** Plugins → Route → Service → Upstream；DELETE 收到 404 一律视为成功。
- 转 `failed`（或删除成功）时，对该 `ruleId` 的**确定性命名集合**做一次清理：按 `fgw-<ruleId>` 推导出所有实体名逐个 GET/DELETE，404 忽略。因为名字是本系统派生的，清理安全、不误伤他人。
- 这可升级为"按确定性名字的局部对账"：只 GET 自己规则派生的名字、不符则修，不违反"不碰库外配置"原则。

---

### P0-5 健康检查双份探测：本地与 Kong 各摘各的，会互相打架

**位置**：第 6 节（本库探 `/health` 驱动摘除）+ 7.1、7.5（Kong Upstream 也配了 `healthchecks.active http_path=/health`）。

**问题**：同一实例被探两次、两套阈值/间隔。本地判死摘 target（weight=0），Kong 自己也判死摘 target，时序错开时**互相打架**（本地摘了 Kong 又加回），还翻倍探测流量。

**建议**：明确单一探测主体，按部署模式二选一：
- **有 Kong（推荐）**：健康判定交给 Kong Upstream healthchecks（免费版原生支持），本库不主动探测，只注册 target、订阅/查询 Kong 的健康状态来驱动本地 proxy。
- **无 Kong（必须）**：本库自探测，proxy 侧直接摘。
- 有 Kong 时若坚持本库探测，就必须把 Kong 侧 healthchecks 关掉（active/passive 全关），只接受本库下发的 weight —— 不能两边都开。

---

## P1 重要（影响正确性/稳定性，建议一期就定）

### P1-1 健康摘除的失败语义应与配置变更相反
7.7.6 规定"未确认变更保持旧值"——对**配置变更**合理（宁可不一致也别乱切）。但**健康摘除**若"保持旧值"= 继续把流量打到已判死的实例，与摘除目的完全相悖。
**建议**：健康状态**本地优先、Kong 最终一致**——本地 proxy 立即摘（不等 Kong 同步），Kong 侧异步同步；恢复同理。本地健康视图不需要 Kong 背书。

### P1-2 Kong 不可用时的启动行为必须非阻塞
第 82 行"启动时全量下发"。若 Kong 挂，下发失败不能让插件注册抛错、拖垮应用启动。**建议**：下发转后台队列，失败进重试，应用照常启动（proxy 入口本就不依赖 Kong）。

### P1-3 规则 path 变更时旧路由注销（实现难点）
update 改 `path`：Kong 侧 Route.paths 改了没问题；但 proxy 侧旧 `<prefix><oldPath>` 的 Fastify 路由要注销、新的要注册，而 Fastify(find-my-way) 运行期删路由不直接支持。
**建议**：proxy 入口改用**单一通配路由** `<proxy.prefix>/*` + 内存路由表匹配，避免动态增删 Fastify 路由；路由表变更只换内存映射，天然支持热改 path。

### P1-4 并发更新同一规则会丢失更新
两个请求同时 update 同一规则，`desiredState` 后写覆盖先写，前者静默丢失。
**建议**：加 `version` 乐观锁，update 带 version 做 CAS，冲突返回 409。

### P1-5 软删除与团队规范冲突
第 10 节说 model 用 `paranoid: true`（软删），7.6 删除流程说"物理删除规则"，矛盾。
**建议**：Kong 同步删成功后本地 `destroy()`（软删），保留审计；生效视图排除已软删记录。统一口径。

### P1-6 表结构/索引整体缺失
全文没有 `gateway_route` / `gateway_service` 的建表字段清单（类型、可空、默认、索引），只有 7.7.1 的同步字段说明。落地时字段口径（尤其 `desiredState` JSON 结构、`activeVersion`、`lockedBy`）必然发散。
**建议**：补一节「数据模型」，至少给出关键索引：`(syncStatus, nextRetryAt)`（worker 扫描）、`(serviceName, status)`（实例查询）、`(path)`（路由匹配）。

---

## P2 优化（体验/性能/可维护性）

| # | 问题 | 建议 |
|---|------|------|
| P2-1 | **两入口路径匹配语义不完全一致**：Kong 前缀匹配+`~`正则+regex_priority+最长优先；proxy 侧 find-my-way 静态优先/参数路由。重叠 path 命中优先级不同 | 限定支持的 path 子集（仅前缀+精确，不支持正则参数），或规定路径不重叠；映射表注明"正则 path 仅 Kong 支持" |
| P2-2 | **weighted 语义差异 + 抽样漂移**：Kong 是平滑加权轮询，proxy 侧"数组重复"是朴素轮流；超 `maxUpstreamSlots` 时"按比例抽样"会改变权重比 | 超上限改为"告警 + 拒绝配置"而非静默抽样；文档注明两入口加权抖动模式略有差异 |
| P2-3 | **可观测性只有接口，缺指标** | 补 metrics：同步成功/失败计数、重试分布、pending 积压、Kong 调用延迟、failed 数 |
| P2-4 | **管理接口安全**：`<prefix>` 下规则 CRUD/sync-status/retry 能直接改线上路由，鉴权外置 | 文档红色加粗提醒：宿主**必须**给管理接口加认证或内网隔离，否则等于公网开放路由改写（安全红线） |
| P2-5 | **`syncMode:'sync'` 等待边界未定义**：是等首次尝试还是等全部重试？可能挂分钟级 | 明确 sync 只等首次尝试结果，后续重试转后台 |
| P2-6 | **Kong token 明文配置** | 支持从 env/secret 读取，避免进代码库与日志 |
| P2-7 | **`plugin` 与 `upstream` 的层级**：一条规则一个 Upstream，多规则若共用同一 `serviceName` 会生成多个同名 Upstream（`fgw-<ruleId>` 已规避，但 serviceName 相同却 ruleId 不同 → 同一后端建多个 Upstream） | 明确 Upstream 按 ruleId 还是按 serviceName 建；若按 serviceName 复用可减少 Kong 实体数 |
| P2-8 | **故障演练缺失** | 测试补：Kong 部分成功回滚、多副本并发抢占、Kong 宕机时启动、path 热变更、无 Kong 快速通道 |

---

## 修改清单（按章节，便于对照改）

| 优先级 | 章节 | 要改什么 |
|--------|------|----------|
| P0-1 | 第 2/4.3/7.6/7.7.6 | 拆 active 与 syncStatus；修"仅 synced 生效"的矛盾表述，改为按 activeVersion |
| P0-2 | 7.6 / 7.7.3 / 第 5 节 | 加"无 Kong 直接 synced"快速通道 |
| P0-3 | 新增小节 + 7.7 + 11 节目录 | 任务抢占（CAS/行锁）+ lockedBy/lockedAt + 锁超时接管 |
| P0-4 | 7.5 / 7.6 / 7.7.5 | 创建/删除依赖顺序 + failed 时按确定性名清理幽灵 |
| P0-5 | 第 6 节 / 7.1 / 7.5 | 单一探测主体，按有无 Kong 分工，不能双开 |
| P1-1 | 7.7.6 | 健康摘除改为本地优先 |
| P1-2 | 第 82 行 | 启动下发非阻塞 |
| P1-3 | 4.2 | proxy 改通配路由 + 内存路由表 |
| P1-4 | 7.7 / 7.2 | 加 version 乐观锁 |
| P1-5 | 7.6 / 第 10 节 | 软删除口径统一 |
| P1-6 | 新增「数据模型」节 | 建表字段 + 索引清单 |
| P2 | 7.4 / 8.2 / 12 / 13 / 14 | 路径子集、加权上限策略、安全提醒、sync 边界、metrics、故障用例 |

---

## 一句话结论

主线不用推翻，**P0-1（状态模型）和 P0-2（无 Kong 短路）是拦路虎**，这两个不解决，代码写出来就是错的；P0-3/4/5 决定上线是否稳。建议先修 P0 五项再进入 P0 编码。
