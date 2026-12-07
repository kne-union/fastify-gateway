# 真实 Kong 端到端测试

`tests/integration/*` 用 mock Kong（本地 HTTP stub）验证下发逻辑；本目录用**真实 Kong 3.x + PostgreSQL** 跑端到端，覆盖 mock 无法发现的 schema 兼容性与数据面行为。

## 前置条件

- Kong Gateway OSS 3.x（实测 **3.9.5**）
- PostgreSQL 13+（实测 16）
- Kong Admin API `http://127.0.0.1:8001`、数据面 `http://127.0.0.1:8000`

> 测试假定连接的是**专用 Kong 实例**（会用 `fgw-e2e-` 前缀清理遗留实体，不碰其他业务实体）。

## 启动 Kong（二选一）

### 方式 A：Docker Compose（网络正常时）

```bash
docker compose -f tests/e2e/docker-compose.yml up -d
# 该 compose 会自动跑 kong migrations bootstrap
```

### 方式 B：本机 apt 安装 + Docker PostgreSQL（本环境实测）

沙箱环境的 Docker 守护进程无法直连 Docker Hub（TLS 被代理拦截），改用 apt 安装 Kong 本体、Docker 只跑 PostgreSQL：

```bash
# 1. PostgreSQL（已有 postgres:16-alpine 镜像即可）
docker run -d --name fgw-e2e-postgres \
  -e POSTGRES_USER=kong -e POSTGRES_PASSWORD=kong -e POSTGRES_DB=kong \
  -p 5432:5432 postgres:16-alpine

# 2. Kong apt 源（Noble 24.04）
curl -1sLf 'https://packages.konghq.com/public/gateway-39/gpg.key' \
  | gpg --dearmor | sudo tee /usr/share/keyrings/kong-gateway-39-archive-keyring.gpg > /dev/null
curl -1sLf 'https://packages.konghq.com/public/gateway-39/config.deb.txt?distro=ubuntu&codename=noble&component=gateway' \
  | sudo tee /etc/apt/sources.list.d/kong-gateway-39.list
# 注意：源里的组件名需为 main（config.deb.txt 默认给的 gateway 是无效组件）
sudo sed -i 's/ noble gateway/ noble main/' /etc/apt/sources.list.d/kong-gateway-39.list
sudo apt-get update && sudo apt-get install -y kong=3.9.5

# 3. 配置 + 迁移 + 启动
cat > /etc/kong/kong.conf <<'EOF'
database = postgres
pg_host = 127.0.0.1
pg_port = 5432
pg_user = kong
pg_password = kong
pg_database = kong
proxy_listen = 0.0.0.0:8000
admin_listen = 0.0.0.0:8001
nginx_worker_processes = 1
db_update_frequency = 1
prefix = /tmp/kong-prefix
EOF
kong migrations bootstrap -c /etc/kong/kong.conf
kong start -c /etc/kong/kong.conf
curl http://127.0.0.1:8001/status   # 应返回 JSON
```

## 运行

```bash
npm run test:e2e
# 或单独跑一个场景
node --test --test-name-pattern='对账' tests/e2e/real-kong.test.js
```

## 覆盖的场景

| 用例 | 验证点 |
|------|--------|
| 规则下发 + 双入口命中 | Kong upstream/service/route/target 字段正确；精确路径正则锚定；Kong proxy 与网关 proxy 转发余段一致 |
| 健康摘除 | 不健康实例 target weight=0；改权重不会把死实例按非零权重加回 |
| 对账漂移修正 | 手工改 route paths / service host 后，对账能纠正 |
| 删除清理 | 删规则后 Kong 侧 service/upstream 真正消失 |

## 真实 Kong 验证发现（mock 测不出）

1. **`healthchecks.active/passive = null` 被 Kong 3.x 拒绝**（400 `required field missing`）。
   正确做法：PUT upstream 时**省略 healthchecks**，Kong 填全 0 阈值即探测关闭态；对账用 `healthchecksOff()` 按触发阈值判定，而非按字段是否为 null。
2. **精确路径正则必须以 `~/` 开头**：旧写法 `~^/user$` 被 Kong 3.9 拒绝（`should start with: / or ~/`）。改为 `~/^/user$`（`~` 标识正则 + `/` 是 Kong 要求前缀 + `^/user$` 锚定 PCRE）。
3. **残留 route 会造成跨轮污染**：`regex_priority>=1` 的旧精确规则会抢占新规则流量，表现为 `name resolution failed`。测试每轮按前缀清理；真实运维删规则必须确保 Kong 侧实体同步清理。
4. **Kong worker 缓存传播有延迟**（`db_update_frequency=1` 时实测约 3~4s）：配置刚下发就断言数据面会假阴性，测试用 `waitFor` 轮询而非固定 sleep。
