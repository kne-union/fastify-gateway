'use strict';

/**
 * 《Fastify 业务插件开发指南》规范能力集成测试：
 * - 五段式路由 / filter-perPage-currentPage 分页 / authenticatePayload 租户隔离
 * - getAuthenticate 按功能分类认证注入
 * - 错误响应分类
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildHost } = require('./helper');

/** 宿主覆盖 getAuthenticate：既验证注入机制，又给 request 挂 tenantUserInfo */
const tenantAuth = () => [async (request) => {
  request.tenantUserInfo = { tenantId: request.headers['x-tenant'] || 'default' };
}];

test('规范五段式：CRUD / 分页 / filter / 租户隔离', async () => {
  const app = await buildHost({ getAuthenticate: tenantAuth });
  try {
    const call = (method, url, payload, tenant = 't1') =>
      app.inject({ method, url, payload, headers: { 'x-tenant': tenant } });

    const c1 = await call('POST', '/api/gateway/route/create', { name: 'a', path: '/a', serviceName: 'svc' });
    assert.equal(c1.statusCode, 200, c1.body);
    const id1 = c1.json().id;
    const c2 = await call('POST', '/api/gateway/route/create', { name: 'b', path: '/b', serviceName: 'svc' });
    const id2 = c2.json().id;
    assert.ok((await call('POST', '/api/gateway/route/create',
      { name: 'c', path: '/c', serviceName: 'svc' }, 't2')).json().id);

    // 默认列表只看生效规则；includePending=true 才能看到刚创建的 pending 规则（与既有 REST 语义一致）
    const list = await call('GET', '/api/gateway/route/list?filter.includePending=true&perPage=1&currentPage=2');
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().totalCount, 2, 't1 只看到自己的 2 条');
    assert.equal(list.json().pageData.length, 1, '第二页 1 条');
    assert.equal((await call('GET', '/api/gateway/route/list?filter.includePending=true', null, 't2')).json().totalCount, 1);
    assert.equal((await call('GET', '/api/gateway/route/list?filter.includePending=true&filter.serviceName=other')).json().totalCount, 0);

    assert.equal((await call('GET', `/api/gateway/route/detail?id=${id1}`)).json().name, 'a');
    assert.equal((await call('GET', `/api/gateway/route/detail?id=${id1}`, null, 't2')).statusCode, 404, '跨租户详情被拒');

    // save：id 与字段同级，Service 内 omit 过滤不可修改字段
    const saved = await call('POST', '/api/gateway/route/save', { id: id1, name: 'a-new', tenantId: 'hacked', path: '/a' });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json(), {}, 'save 返回空对象');
    assert.equal((await call('GET', `/api/gateway/route/detail?id=${id1}`)).json().name, 'a-new');
    assert.equal((await call('GET', `/api/gateway/route/detail?id=${id2}`)).json().name, 'b', '其它规则未被误改');

    assert.deepEqual((await call('POST', '/api/gateway/route/remove', { id: id1 })).json(), {});
    assert.equal((await call('GET', `/api/gateway/route/detail?id=${id1}`)).statusCode, 404);

    // 实例五段式
    const ic = await call('POST', '/api/gateway/instance/create', { serviceName: 'svc', url: 'http://127.0.0.1:9999' });
    assert.equal(ic.statusCode, 200, ic.body);
    const iid = ic.json().id;
    assert.equal((await call('GET', '/api/gateway/instance/list')).json().totalCount, 1);
    assert.equal((await call('POST', '/api/gateway/instance/save', { id: iid, weight: 50 })).statusCode, 200);
    assert.equal((await call('GET', `/api/gateway/instance/detail?id=${iid}`)).json().weight, 50);
  } finally {
    await app.close();
  }
});

test('错误响应按 validation / 业务 / DB 分类', async () => {
  const app = await buildHost();
  try {
    const res = await app.inject({
      method: 'POST',
      url: '/api/gateway/routes',
      payload: { name: 'x' } // 缺 path / serviceName → AJV validation
    });
    assert.equal(res.statusCode, 400);
    assert.equal(res.json().error, 'ValidationError', JSON.stringify(res.json()));
    assert.ok(res.json().name, '保留原始错误名兼容既有调用方');
  } finally {
    await app.close();
  }
});

test('五段式路由与既有 REST 路由共用同一套错误响应格式', async () => {
  const app = await buildHost();
  try {
    // setErrorHandler 不跨 register 子作用域继承：两个 controller 必须各自注册同一工厂
    const legacy = await app.inject({ method: 'POST', url: '/api/gateway/routes', payload: { name: 'x' } });
    const standard = await app.inject({ method: 'POST', url: '/api/gateway/route/create', payload: { name: 'x' } });
    assert.equal(legacy.statusCode, 400);
    assert.equal(standard.statusCode, 400, standard.body);
    assert.equal(standard.json().error, 'ValidationError', standard.body);
    assert.deepEqual(standard.json(), legacy.json(), '校验错误两套路由响应一致');

    const missing = await app.inject({ method: 'GET', url: '/api/gateway/route/detail?id=nope' });
    assert.equal(missing.statusCode, 404, missing.body);
    assert.equal(missing.json().error, 'BusinessError', missing.body);
    assert.ok(missing.json().name && missing.json().message, '保留原始错误名与消息');
  } finally {
    await app.close();
  }
});

test('全局规则（tenantId=null）在 detail 与 list 中可见性一致', async () => {
  const app = await buildHost({ getAuthenticate: tenantAuth });
  try {
    const call = (method, url, payload, tenant = 't1') =>
      app.inject({ method, url, payload, headers: { 'x-tenant': tenant } });

    // 既有 REST 创建的全局规则（tenantId=null）+ 规范路由创建的租户规则
    const global = await call('POST', '/api/gateway/routes',
      { name: 'global', path: '/global', serviceName: 'svc' });
    assert.ok([200, 202].includes(global.statusCode), global.body);
    const globalId = global.json().data.id;
    assert.equal((await call('POST', '/api/gateway/route/create',
      { name: 'mine', path: '/mine', serviceName: 'svc' })).statusCode, 200);

    const list = await call('GET', '/api/gateway/route/list?filter.includePending=true');
    assert.equal(list.statusCode, 200, list.body);
    assert.equal(list.json().totalCount, 2, 't1 看到全局规则 + 自己的规则');
    assert.ok(list.json().pageData.some((r) => String(r.id) === String(globalId)), '列表含全局规则');

    const detail = await call('GET', `/api/gateway/route/detail?id=${globalId}`);
    assert.equal(detail.statusCode, 200, detail.body, '详情同样可读');
    assert.equal(detail.json().name, 'global');

    const other = await call('GET', '/api/gateway/route/list?filter.includePending=true', null, 't2');
    assert.equal(other.json().totalCount, 1, 't2 只见全局规则，不见 t1 的租户规则');
    assert.equal((await call('GET', `/api/gateway/route/detail?id=${globalId}`, null, 't2')).statusCode, 200);
  } finally {
    await app.close();
  }
});
