'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createRouteTable } = require('../../libs/core/route-table');

test('最长前缀优先', () => {
  const rt = createRouteTable();
  rt.replace([
    { id: '1', path: '/user/*', serviceName: 'a' },
    { id: '2', path: '/user/admin/*', serviceName: 'b' }
  ]);
  const m = rt.match('GET', '/user/admin/list', '', {});
  assert.equal(m.rule.id, '2');
});

test('精确优先于前缀', () => {
  const rt = createRouteTable();
  rt.replace([
    { id: '1', path: '/user/*', serviceName: 'a' },
    { id: '2', path: '/user', serviceName: 'b' }
  ]);
  const m = rt.match('GET', '/user', '', {});
  assert.equal(m.rule.id, '2');
});

test('四维匹配：methods 不匹配不放行', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/user', methods: ['GET'], serviceName: 'a' }]);
  assert.equal(rt.match('POST', '/user', '', {}), null);
  assert.equal(rt.match('GET', '/user', '', {}).rule.id, '1');
});

test('四维匹配：hosts 与 headers', () => {
  const rt = createRouteTable();
  rt.replace([
    { id: '1', path: '/user', hosts: ['.example.com'], headers: { 'x-tenant': 't1' }, serviceName: 'a' }
  ]);
  assert.equal(rt.match('GET', '/user', 'a.example.com', { 'x-tenant': 't1' }).rule.id, '1');
  assert.equal(rt.match('GET', '/user', 'a.other.com', { 'x-tenant': 't1' }), null);
  assert.equal(rt.match('GET', '/user', 'a.example.com', { 'x-tenant': 't2' }), null);
});

test('stripPath 由规则决定', () => {
  const rt = createRouteTable();
  rt.replace([
    { id: '1', path: '/user/*', stripPath: true, serviceName: 'a' },
    { id: '2', path: '/api/*', stripPath: false, serviceName: 'b' }
  ]);
  assert.equal(rt.match('GET', '/user/123', '', {}).upstreamPath, '/123');
  assert.equal(rt.match('GET', '/api/123', '', {}).upstreamPath, '/api/123');
});

test('双缓冲替换：size 立即更新', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/a', serviceName: 'a' }]);
  assert.equal(rt.size(), 1);
  rt.replace([{ id: '2', path: '/b', serviceName: 'b' }, { id: '3', path: '/c', serviceName: 'c' }]);
  assert.equal(rt.size(), 2);
  assert.equal(rt.match('GET', '/a', '', {}), null);
});

test('精确规则不吞子路径（与 Kong `~/^/x$` 语义一致）', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/user', serviceName: 'a' }]);
  assert.equal(rt.match('GET', '/user', '', {}).upstreamPath, '/');
  assert.equal(rt.match('GET', '/user/123', '', {}), null);
});

test('根路径规则恒为前缀，且余段带前导斜杠', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/', serviceName: 'a' }]);
  assert.equal(rt.match('GET', '/', '', {}).upstreamPath, '/');
  assert.equal(rt.match('GET', '/any/deep', '', {}).upstreamPath, '/any/deep');
});

test('Kong 风格通配 host（*.example.com）在 proxy 侧同样命中', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/u', hosts: ['*.Example.com'], serviceName: 'a' }]);
  assert.equal(rt.match('GET', '/u', 'a.example.com', {}).rule.id, '1');
  assert.equal(rt.match('GET', '/u', 'example.com', {}), null);
});

test('methods 大小写归一（小写规则 + 小写请求都能命中）', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/u', methods: ['get'], serviceName: 'a' }]);
  assert.equal(rt.match('get', '/u', '', {}).rule.id, '1');
  assert.equal(rt.match('GET', '/u', '', {}).rule.id, '1');
  assert.equal(rt.match('POST', '/u', '', {}), null);
});

test('重复斜杠归一后命中', () => {
  const rt = createRouteTable();
  rt.replace([{ id: '1', path: '/user/*', serviceName: 'a' }]);
  assert.equal(rt.match('GET', '//user//1', '', {}).upstreamPath, '/1');
});
