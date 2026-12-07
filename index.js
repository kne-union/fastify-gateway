'use strict';

const fp = require('fastify-plugin');
const path = require('node:path');

// core
const { createRouteRepository } = require('./libs/core/route-repository');
const { createInstanceRepository } = require('./libs/core/instance-repository');
const { createTranslator } = require('./libs/core/translator');
const { createRouteTable } = require('./libs/core/route-table');
const { createLoadBalancer } = require('./libs/core/load-balancer');
const { createMetrics } = require('./libs/core/metrics');

// services
const { createLeaderService } = require('./libs/services/leader');
const { createRevisionService } = require('./libs/services/revision');
const { createKongSync } = require('./libs/services/kong-sync');
const { createSyncWorker } = require('./libs/services/sync-worker');
const { createHealthService } = require('./libs/services/health');
const { createRouteService } = require('./libs/services/route');
const { createInstanceService } = require('./libs/services/instance');
const { createInstanceCleanup } = require('./libs/services/instance-cleanup');
const { createStandardServices } = require('./libs/services/standard');
const { createGetAuthenticate } = require('./libs/auth');

// adapters & plugins
const KongAdapter = require('./libs/adapters/kong');
const LocalAdapter = require('./libs/adapters/local');
const { createPluginManager } = require('./libs/plugins');

// utils
const { defaultInstanceId, resolveToken, maskToken } = require('./libs/utils/backoff');
const { upstreamOverflow } = require('./libs/utils/errors');
const { groupByService } = require('./libs/utils/collections');

const DEFAULTS = {
  name: 'gateway',
  prefix: '/api/gateway',
  proxy: {
    enabled: true,
    prefix: '/gw/api',
    changeOrigin: true,
    http2: false,
    maxBodySize: 10 * 1024 * 1024
  },
  kong: {
    adminUrl: null,
    token: null,
    namePrefix: 'fgw-',
    requestTimeoutMs: 5000,
    syncMode: 'async'
  },
  sync: {
    maxRetries: 8,
    baseDelayMs: 1000,
    maxDelayMs: 60000,
    jitterRatio: 0.2,
    syncTimeoutMs: 30000,
    syncWaitMs: 5000,
    workerIntervalMs: 1000,
    reloadIntervalMs: 3000,
    immediateOnChange: true, // 变更写库后立即触发一次 worker 扫描（可关，退化为纯定时）
    instanceId: null,
    onSyncFailed: null
  },
  reconcile: {
    concurrency: 4,
    qps: 20,
    jitterMs: 200,
    batchPauseMs: 30000,
    intervalMs: 300000 // 对账独立低频定时（默认 5 分钟，与 worker 扫描解耦）
  },
  healthCheck: {
    path: '/health',
    intervalMs: 10000,
    timeoutMs: 3000,
    concurrency: 4,
    unhealthyThreshold: 3,
    healthyThreshold: 2,
    leaderLeaseMs: 30000,
    drainTimeoutMs: 10000
  },
  loadBalance: {
    defaultAlgorithm: 'round-robin',
    maxUpstreamSlots: 1000,
    onOverflow: 'reject'
  },
  instanceCleanup: {
    graceMs: 60000 // 实例无规则引用后的宽限期，防止规则建立前的竞态误删（P1-11）
  },
  dbTableNamePrefix: 't_',
  plugins: [],
  getRouteRepository: null,
  getInstanceRepository: null,
  onRouteMatched: null,
  // §8.9 可选扩展：宿主已有 pub/sub 时可注入 (key) => void 把 revision 轮询换成推送
  onRevisionChanged: null,
  // 规范扩展点：按功能分类返回认证中间件数组（宿主可覆盖）
  getAuthenticate: null
};

/**
 * @kne/fastify-gateway —— Fastify 网关插件（设计稿完整实现）。
 * 唯一事实源 DB → 同时投影到 Kong 入口与本地 http-proxy 入口。
 */
const gatewayPlugin = fp(
  async function fastifyGateway(fastify, options) {
    // 1. 合并默认配置（深合并嵌套对象）
    const config = deepMerge(DEFAULTS, options || {});
    // 认证工厂：宿主没提供时用默认实现（未装 account 插件时返回空数组，不改变既有行为）
    config.getAuthenticate = config.getAuthenticate || createGetAuthenticate(fastify);
    config.sync.instanceId = config.sync.instanceId || defaultInstanceId();
    // P2-4：token 解析后只通过局部量传给 kongSync，不挂到 config（gatewayApi.config 会对外暴露）。
    // 同时把 config.kong.token 原地脱敏，防止任何读取 fastify.gateway.config 的代码拿到明文凭据。
    const resolvedKongToken = resolveToken(config.kong.token);
    if (config.kong.token != null) {
      config.kong.token = resolvedKongToken ? maskToken(resolvedKongToken) : null;
    }
    // 健康检查 leader 租约默认 intervalMs*3
    if (!options || !options.healthCheck || !options.healthCheck.leaderLeaseMs) {
      config.healthCheck.leaderLeaseMs = config.healthCheck.intervalMs * 3;
    }

    const logger = fastify.log;
    const metrics = createMetrics();

    // 2. 加载 Sequelize 模型（连接由宿主 @kne/fastify-sequelize 提供，本库不自建）
    if (!fastify.sequelize || !fastify.sequelize.addModels) {
      throw new Error('@kne/fastify-gateway 依赖宿主先注册 @kne/fastify-sequelize');
    }
    const models = await fastify.sequelize.addModels(path.resolve(__dirname, './libs/models'), {
      prefix: config.dbTableNamePrefix
    });

    // 3. 创建 Repository
    const revisionModel = models.gatewayRevision;
    const leaderModel = models.gatewayLeader;
    const repoDeps = {
      revisionModel,
      instanceId: config.sync.instanceId,
      onRevisionChanged: config.onRevisionChanged
    };
    // 扩展点（§14）：宿主可注入自定义 Repository（须实现同一套方法），否则用默认实现
    const routeRepository = (config.getRouteRepository && (await config.getRouteRepository({ ...repoDeps, model: models.gatewayRoute }))) || createRouteRepository({ ...repoDeps, model: models.gatewayRoute });
    const instanceRepository = (config.getInstanceRepository && (await config.getInstanceRepository({ ...repoDeps, model: models.gatewayService }))) || createInstanceRepository({ ...repoDeps, model: models.gatewayService });

    // 4. 核心组件
    const translator = createTranslator(config.kong.namePrefix);
    const routeTable = createRouteTable(ids => {
      logger && logger.warn && logger.warn(`多个规则同时命中路径，按 id 稳定排序: ${ids.join(',')}`);
    });
    const loadBalancer = createLoadBalancer(config.loadBalance);
    const pluginManager = createPluginManager(config.plugins || []);

    // 5. 服务
    const kongSync = createKongSync({ config, resolvedToken: resolvedKongToken, translator, metrics, pluginManager });
    const leader = createLeaderService({ model: leaderModel, options: config });
    // 统一写入 fastify.gateway.routes 缓存。gatewayApi 在 namespace 注册后指向同一个对象
    // （@kne/fastify-namespace 已装饰 fastify[config.name]），因此这里只有一个写入口，不存在引用分裂。
    let gatewayApi = null;
    const setRoutes = payloads => {
      if (gatewayApi) gatewayApi.routes = payloads;
    };
    const onChanged = async () => {
      // 变更写库后立即触发一次收敛扫描（决策 #18）：
      // - 有 Kong：scanOnce 下发 Kong → 提交快照
      // - 无 Kong：syncRule/syncInstance 内走快速通道直接 commitActive/commitSync（落库即提交，
      //   不发 Kong 调用）。原实现被 `kongSync.enabled` 门控，导致 proxy-only 部署下运行期
      //   CRUD 永远停在 pending，规则不生效。
      // immediateOnChange=false 时退化为纯后台定时扫描（测试/批量场景，靠手动 sync() 触发）。
      if (services.syncWorker && config.sync.immediateOnChange !== false) {
        setImmediate(() => {
          // 收敛完成后主动触发一次 revision 轮询，让本副本路由表立即刷新，
          // 而不是等一个 reloadIntervalMs（默认 3s）的轮询周期，满足"立即生效"。
          services.syncWorker
            .scanOnce()
            .then(() => services.revision.poll())
            .catch(e => logger && logger.warn && logger.warn('变更触发收敛失败，等待后台定时兜底', e));
        });
      }
    };
    // §9.2：weighted 规则保存期校验权重槽位是否溢出（实例注册后可动态变化，故在保存时按当前池校验）
    const validateWeight = async serviceName => {
      const instances = await instanceRepository.findActiveByService(serviceName);
      try {
        loadBalancer.upstream('weighted', instances);
      } catch (e) {
        if (e && e.code === 'UPSTREAM_OVERFLOW') {
          throw upstreamOverflow(e.slots, config.loadBalance.maxUpstreamSlots);
        }
        throw e;
      }
    };
    // syncMode='sync' 时由服务层主动同步等待首次下发结果（闭包延迟引用 syncWorker）
    const routeService = createRouteService({
      config,
      repository: routeRepository,
      onChanged,
      trySync: () => syncWorker.scanOnce(),
      validateWeight,
      // create 未确认就被删除时本地直接物理清理，Kong 侧可能已写入部分实体，按确定性命名补偿删除
      cleanupResidual: payload => kongSync.cleanupResidual(payload)
    });
    const instanceService = createInstanceService({
      repository: instanceRepository,
      onChanged,
      hasKong: () => kongSync.enabled,
      // P1-13：闭包延迟引用（healthService/localAdapter 在下方才创建）
      onBeforeUnregister: async instanceId => {
        if (healthService) {
          await healthService.drain(instanceId, iid => (localAdapter ? localAdapter.activeCount(iid) : 0));
        }
      }
    });
    const syncWorker = createSyncWorker({
      config,
      routeRepository,
      instanceRepository,
      kongSync,
      metrics,
      logger,
      onSyncFailed: config.sync.onSyncFailed
    });

    let localAdapter;
    const revisionService = createRevisionService({
      routeRepository,
      instanceRepository,
      options: config,
      onRoutesReloaded: async () => {
        const routes = await routeRepository.findActive();
        const payloads = routes.map(r => ({ ...r.activePayload, id: r.id }));
        if (localAdapter) await localAdapter.reload(payloads);
        // gatewayApi 与 fastify.gateway 是同一个对象，单点写入即可
        setRoutes(payloads);
      },
      onInstancesReloaded: async () => {
        // 实例池由请求时实时查库，无需额外缓存；这里只把"按 service+status 的实例数"写进 metrics
        // （原实现给每个实例都 gauge=1，聚合值恒为 1，读不出真实数量）
        const instances = await instanceRepository.findActive();
        const counts = new Map();
        for (const inst of instances) {
          const k = `${inst.serviceName}\u0000${inst.status}`;
          counts.set(k, (counts.get(k) || 0) + 1);
        }
        // 先清旧组合：某 service 的 healthy 实例全部转 unhealthy 后，若不清空，
        // 旧的 {service:X,status=healthy} 会残留成陈旧读数（聚合快照必须反映当前分布）。
        metrics.gaugeReset('gateway_instances');
        for (const [k, n] of counts) {
          const [service, status] = k.split('\u0000');
          metrics.gauge('gateway_instances', { service, status }, n);
        }
      }
    });

    const healthService = createHealthService({
      config,
      instanceRepository,
      routeRepository,
      leader,
      kongSync,
      logger
    });

    const instanceCleanup = createInstanceCleanup({
      config,
      instanceRepository,
      routeRepository,
      logger
    });

    const services = {
      route: routeService,
      instance: instanceService,
      revision: revisionService,
      kongSync,
      syncWorker,
      health: healthService,
      leader,
      instanceCleanup,
      pluginManager,
      // 规则 + 实例的同步状态聚合（管理接口与 fastify.gateway.syncStatus 共用一份实现）
      syncStatus: async () => {
        const routes = await routeService.syncStatus();
        const instances = await instanceRepository.syncStatusList();
        return { routes, instances: instances.map(i => instanceService.present(i)) };
      }
    };

    // 规范 Service 五件套：首参 authenticatePayload、租户隔离、omit 过滤、分页（与既有服务并存）
    services.standard = createStandardServices({ routeService, instanceService });

    // 6. Adapters
    const kongAdapter = new KongAdapter({ kongSync, translator });
    localAdapter = new LocalAdapter({
      fastify,
      config,
      routeTable,
      loadBalancer,
      instanceRepository,
      metrics,
      logger,
      onRouteMatched: config.onRouteMatched,
      pluginManager
    });
    const adapters = { kong: kongAdapter, local: localAdapter };

    // 7. namespace 注册（团队规范：controllers/services/models 目录自动加载）
    const nsModules = [
      ['options', config],
      ['models', models],
      ['services', services],
      ['adapters', adapters],
      ['authenticate', { gateway: config.getAuthenticate }],
      ['utils', { metrics, translator, routeTable, loadBalancer, pluginManager, backoff: require('./libs/utils/backoff') }]
    ];
    await fastify.register(require('@kne/fastify-namespace'), {
      name: config.name,
      modules: nsModules
    });

    // 7.5 注册本地 proxy 通配路由（必须在 ready 前注册，onReady 中不能再 register 插件）
    if (config.proxy.enabled) {
      await localAdapter.register();
    }

    // 8. 管理接口（错误处理在 controller 子作用域内设置，避免覆盖宿主的全局 handler）
    // 既有 REST 路由挂默认分类认证；宿主未装 account 时 getAuthenticate 返回空数组
    await fastify.register(require('./libs/controllers/gateway'), {
      name: config.name,
      prefix: config.prefix,
      logger,
      getAuthenticate: config.getAuthenticate
    });

    // 8.5 规范五段式路由（GET|POST /resource/list|detail|create|save|remove）
    await fastify.register(require('./libs/controllers/standard'), {
      name: config.name,
      prefix: config.prefix,
      getAuthenticate: config.getAuthenticate,
      logger
    });

    // 10. 实例方法（fastify.gateway）
    // namespace 已把 fastify[config.name] 装饰成一个占位对象，直接复用它可以避免
    // 再复制一份导致 routes 引用分裂（曾出现 fastify.gateway.routes 永不更新）。
    const namespaceRoot = fastify[config.name];
    gatewayApi = namespaceRoot && typeof namespaceRoot === 'object' ? namespaceRoot : {};
    Object.assign(gatewayApi, {
      config,
      services,
      adapters,
      models,
      // 按名称取，避免插入新 namespace 模块后索引偏移（曾因固定下标指向 authenticate）
      utils: nsModules.find(m => m[0] === 'utils')[1],
      routes: [],
      async sync() {
        // 先排空待同步队列；有 Kong 时再后台跑一轮全量对账（限速，不阻塞调用方）
        await syncWorker.scanOnce();
        if (!kongSync.enabled) return { synced: true, reconcile: 'skipped' };
        // reconcileOnce 并发时复用同一轮，因此这里不会叠打 Kong Admin
        setImmediate(() => {
          syncWorker.reconcileOnce();
        });
        return { synced: true, reconcile: 'started' };
      },
      async retrySync(id) {
        // 规则优先，其次实例：同一个 /sync-status/:id/retry 接口覆盖两类记录
        const row = await routeService.retrySync(id);
        if (row) return row;
        const inst = await instanceRepository.retrySync(id);
        return inst ? instanceService.present(inst) : null;
      },
      async syncStatus() {
        return services.syncStatus();
      },
      async export() {
        const routes = await routeRepository.findActive();
        const instances = await instanceRepository.findActive();
        return translator.toDeclarative(routes, groupByService(instances), pluginManager);
      },
      async instances(serviceName) {
        return instanceService.healthy(serviceName);
      },
      registerPlugin(name, impl) {
        pluginManager.registerPlugin(name, impl);
      }
    });
    // 允许宿主已有 fastify.gateway（非本命名空间）时共存
    if (!fastify.gateway) {
      fastify.decorate('gateway', gatewayApi);
    } else if (fastify.gateway !== gatewayApi) {
      Object.assign(fastify.gateway, gatewayApi);
      gatewayApi = fastify.gateway;
    }

    // 11. 启动流程（onReady）
    fastify.addHook('onReady', async () => {
      // 11.1 模式切换收敛：有 Kong→无 Kong 时把存量 pending/failed/syncing 直接提交。
      // 规则与实例都要收敛：实例若停在 pendingAction=delete 且 activeVersion 仍为 1，
      // 切换后 worker 不再调 Kong，会永久留在上游池里继续被转发。
      if (!kongSync.enabled) {
        await routeRepository.convergeToLocal();
        await instanceRepository.convergeToLocal();
      }

      // 11.1.5 预热 revision 行：避免首个提交在事务内做"插入失败再重查"（PG 事务会被 abort）
      await routeRepository.ensureRevisionRow('route');
      await instanceRepository.ensureRevisionRow('instance');

      // 11.2 加载生效快照到内存路由表
      const routes = await routeRepository.findActive();
      const payloads = routes.map(r => ({ ...r.activePayload, id: r.id }));
      setRoutes(payloads);
      routeTable.replace(payloads);

      // 11.3 proxy 通配路由已在注册阶段完成（此处不再 register）

      // 11.4 启动后台任务
      revisionService.start();
      healthService.start();
      if (kongSync.enabled) {
        // Kong 入口适配器：启动即做一次全量对账（§8.5），消除 reload 死代码。
        // 关键：Kong 刚启动时网络抖动/暂时不可达是常态，绝不能因一次对账失败而阻塞整个应用
        // 启动（proxy 入口本应独立可用）。因此对账失败只告警降级，由后台 5 分钟定时任务重试。
        // 对账吃的是"生效规则行"（带 activePayload），与 worker 的入参保持同一种形态。
        try {
          await kongAdapter.reload(routes, groupByService(await instanceRepository.findActive()));
        } catch (e) {
          logger && logger.warn && logger.warn(`[fastify-gateway] 启动全量对账失败（Kong 暂不可达），已降级，由后台对账重试：${e && e.message}`);
        }
      }
      // worker 始终启动：无 Kong 时 processQueue 只走本地提交（不发 Admin API），
      // 顺带充当"变更触发失败（DB 抖动等）"的自愈兜底；对账定时器在无 Kong 时直接跳过。
      syncWorker.start();
      instanceCleanup.start();

      logger && logger.info && logger.info(`[fastify-gateway] 就绪：Kong=${kongSync.enabled ? 'on' : 'off'} proxy=${config.proxy.enabled ? config.proxy.prefix : 'off'}`);
    });

    // 12. 关闭清理
    fastify.addHook('onClose', async () => {
      revisionService.stop();
      healthService.stop();
      syncWorker.stop();
      instanceCleanup.stop();
    });
  },
  {
    name: 'fastify-gateway',
    dependencies: ['fastify-sequelize']
  }
);

/** 深合并（默认值 + 用户覆盖） */
function deepMerge(base, override) {
  const out = Array.isArray(base) ? base.slice() : { ...base };
  for (const [k, v] of Object.entries(override || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

module.exports = gatewayPlugin;
module.exports.DEFAULTS = DEFAULTS;
