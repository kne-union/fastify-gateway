'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const Fastify = require('fastify');
const { buildHost } = require('./helper');

async function startKongRecorder(calls) {
  const app = Fastify({ logger: false });
  app.all('/*', async (req, reply) => {
    calls.push({ auth: req.headers.authorization });
    if (req.method === 'GET') return { data: [] };
    if (req.method === 'DELETE') return reply.code(204).send();
    return { ok: true };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `http://127.0.0.1:${app.server.address().port}` };
}

test('Kong token：函数型 token 被正确解析为 Bearer 值（P1-4）', async () => {
  const calls = [];
  const kong = await startKongRecorder(calls);
  let app;
  try {
    app = await buildHost({
      kong: { adminUrl: kong.url, token: () => 'SECRET-FROM-FN' }
    });
    await app.inject({
      method: 'POST', url: '/api/gateway/routes',
      payload: { name: 'r', path: '/t', serviceName: 's' }
    });
    await app.gateway.sync();
    const withAuth = calls.filter((c) => c.auth);
    assert.ok(withAuth.length > 0, '应有带 Authorization 的请求');
    for (const c of withAuth) {
      assert.equal(c.auth, 'Bearer SECRET-FROM-FN');
    }
  } finally {
    if (app) await app.close();
    await kong.app.close();
  }
});

test('Kong token：不出现在对外暴露的 config 中（P2-4）', async () => {
  const app = await buildHost({ kong: { adminUrl: 'http://127.0.0.1:1', token: 'RAW-SECRET' } });
  try {
    assert.equal(app.gateway.config.kong.resolvedToken, undefined);
    // 原始 token 由宿主自己传入，config 中保留是必然；关键是解析后的不落 config
  } finally {
    await app.close();
  }
});
