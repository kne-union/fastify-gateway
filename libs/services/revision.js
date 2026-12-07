'use strict';

/**
 * 生效快照跨副本广播（8.9）：单调递增 revision + 轻量轮询。
 * 仅当本地缓存的 revision 落后时才触发重建（route-table / upstream 池），双缓冲原子替换。
 */
function createRevisionService({ routeRepository, instanceRepository, options, onRoutesReloaded, onInstancesReloaded }) {
  const intervalMs = options.sync.reloadIntervalMs;
  const local = { route: -1, instance: -1 };
  let timer = null;
  let inflight = null;
  let pending = false;

  /**
   * 轮询 + 重建。合并并发调用（onChanged 快速通道会主动触发 poll，与定时轮询可能重叠），
   * 保证不会并发重建路由表；若轮询期间又有新触发，则在结束后补跑一轮。
   */
  async function poll() {
    if (inflight) {
      pending = true;
      return inflight;
    }
    inflight = (async () => {
      try {
        do {
          pending = false;
          await check('route', routeRepository, onRoutesReloaded);
          await check('instance', instanceRepository, onInstancesReloaded);
        } while (pending);
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  }

  async function check(key, repo, hook) {
    if (!repo) return;
    const remote = await repo.currentRevision(key);
    // 库被重置/重建（revision 回退）→ 强制重新加载，不要等到下一轮
    if (remote < local[key]) local[key] = -1;
    if (remote <= local[key]) return;
    // 关键：hook 成功后才推进 local。
    // 原实现先推进 local 再 await hook，一旦 hook 抛错（DB 抖动/重建异常），
    // local 已被推高，下一轮 poll 认为已最新，该副本将永久停留在旧路由表。
    if (hook) await hook(remote);
    local[key] = remote;
  }

  function start() {
    if (timer) return;
    poll().catch(() => {}); // 启动立即加载一次
    timer = setInterval(() => poll().catch(() => {}), intervalMs);
    if (timer.unref) timer.unref();
  }

  function stop() {
    if (timer) clearInterval(timer);
    timer = null;
  }

  return { start, stop, poll, local };
}

module.exports = { createRevisionService };
