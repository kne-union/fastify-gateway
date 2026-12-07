'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRateLimiter } = require('../../libs/services/kong-sync');

test('限速器：并发不被串行化（P0-3）', async () => {
  // qps=20（每 50ms 一令牌），初始 capacity=8。8 个并发 acquire 应在 <100ms 内全部放行，
  // 而非被旧实现的 nextSlot 串成 8×50ms=400ms。
  const limiter = createRateLimiter(20, 8);
  const t0 = Date.now();
  const arrivals = await Promise.all(
    Array.from({ length: 8 }, async () => {
      await limiter.acquire();
      const t = Date.now() - t0;
      limiter.release();
      return t;
    })
  );
  const maxArrival = Math.max(...arrivals);
  assert.ok(maxArrival < 150, `8 并发应在 burst 内放行，实际最慢 ${maxArrival}ms`);
});

test('限速器：并发数受信号量约束', async () => {
  const limiter = createRateLimiter(0, 2); // qps=0 → 不限速，仅并发约束
  let active = 0;
  let maxActive = 0;
  const task = async () => {
    await limiter.acquire();
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    active--;
    limiter.release();
  };
  await Promise.all(Array.from({ length: 6 }, task));
  assert.ok(maxActive <= 2, `并发不应超过 2，实际 ${maxActive}`);
});

test('限速器：qps 限制长期生效', async () => {
  const limiter = createRateLimiter(100, 100); // capacity=100
  // 先耗尽初始 100 个令牌
  for (let i = 0; i < 100; i++) { await limiter.acquire(); limiter.release(); }
  const t0 = Date.now();
  await limiter.acquire(); // 需等令牌补充（10ms）
  limiter.release();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 5, `耗尽后应等待令牌补充，实际 ${elapsed}ms`);
});
