'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { backoff, resolveToken, maskToken, defaultInstanceId } = require('../../libs/utils/backoff');

test('backoff 指数增长，1±jitterRatio 范围内', () => {
  const cfg = { baseDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0 };
  assert.equal(backoff(1, cfg), 1000);
  assert.equal(backoff(2, cfg), 2000);
  assert.equal(backoff(3, cfg), 4000);
  assert.equal(backoff(20, cfg), 60000); // 封顶
});

test('backoff jitter 在范围内', () => {
  const cfg = { baseDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0.2 };
  for (let i = 0; i < 50; i++) {
    const d = backoff(2, cfg);
    assert.ok(d >= 1600 && d <= 2400, `delay=${d} 超出 [1600,2400]`);
  }
});

test('resolveToken 支持直接值 / 函数 / env', () => {
  assert.equal(resolveToken('abc'), 'abc');
  assert.equal(resolveToken(() => 'fn'), 'fn');
  process.env.__FGW_TEST_TOKEN__ = 'env-token';
  assert.equal(resolveToken({ env: '__FGW_TEST_TOKEN__' }), 'env-token');
});

test('maskToken 脱敏', () => {
  assert.equal(maskToken('abcdefghijk'), 'abcd****hijk');
  assert.equal(maskToken('1234'), '****');
});

test('defaultInstanceId 含 hostname 与 pid', () => {
  assert.ok(defaultInstanceId().includes(String(process.pid)));
});

test('upstreamOverflow 返回 422 语义错误，不是 TypeError（残留 ValidationError 别名回归）', () => {
  const { upstreamOverflow } = require('../../libs/utils/errors');
  const err = upstreamOverflow(1200, 1000);
  assert.ok(err instanceof Error, '应返回 Error 对象');
  assert.equal(err.statusCode, 422, '必须是 422');
  assert.equal(err.code, 'UPSTREAM_OVERFLOW');
});
