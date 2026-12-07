'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  validatePath,
  normalizeRulePath,
  hostWithoutPort,
  matchHeaders
} = require('../../libs/utils/path');

test('validatePath 接受精确与前缀', () => {
  assert.equal(validatePath('/user'), true);
  assert.equal(validatePath('/user/*'), true);
  assert.equal(validatePath('/'), true);
});

test('validatePath 拒绝正则与参数路由', () => {
  assert.throws(() => validatePath('/user/:id'));
  assert.throws(() => validatePath('/user/\\d+'));
  assert.throws(() => validatePath('/user/(a|b)'));
  assert.throws(() => validatePath('user'));
});

test('normalizeRulePath 去尾斜杠、折叠重复', () => {
  assert.equal(normalizeRulePath('/user/'), '/user');
  assert.equal(normalizeRulePath('/a//b'), '/a/b');
  assert.equal(normalizeRulePath('/user/*'), '/user/*');
});

test('hostWithoutPort 去端口', () => {
  assert.equal(hostWithoutPort('a.example.com:8080'), 'a.example.com');
  assert.equal(hostWithoutPort('A.Example.com'), 'a.example.com');
});

test('matchHeaders 全匹配 + 数组任一', () => {
  assert.equal(matchHeaders({ 'x-tenant': 't1' }, { 'x-tenant': 't1' }), true);
  assert.equal(matchHeaders({ 'x-tenant': ['t1', 't2'] }, { 'x-tenant': 't2' }), true);
  assert.equal(matchHeaders({ 'x-tenant': 't1' }, { 'x-tenant': 't3' }), false);
});
