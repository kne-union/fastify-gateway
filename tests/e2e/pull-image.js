'use strict';

/**
 * 当 Docker 守护进程无法直连外网（TLS 被 zeroproxy 拦截）时，
 * 走 Shell 侧网络直接调用 Docker Registry HTTP API 下载镜像，
 * 组装成 `docker load` 可识别的 tar。
 *
 * 用法：
 *   NODE_EXTRA_CA_CERTS=/etc/zeroproxy-tls/ca-bundle.pem \
 *     node tests/e2e/pull-image.js postgres:16-alpine /tmp/postgres.tar
 *   docker load -i /tmp/postgres.tar
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const image = process.argv[2];
const output = process.argv[3];
if (!image || !output) {
  console.error('用法: node pull-image.js <image:tag> <output.tar>');
  process.exit(2);
}
const colon = image.lastIndexOf(':');
const rawRepo = colon > 0 ? image.slice(0, colon) : image;
const tag = colon > 0 ? image.slice(colon + 1) : 'latest';
const repo = rawRepo.includes('/') ? rawRepo : `library/${rawRepo}`;

const ACCEPT_MANIFEST = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json'
].join(', ');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** zeroproxy 偶发 502/超时：统一重试（指数退避，最多 8 次） */
async function fetchRetry(url, options, label) {
  let last;
  for (let i = 0; i < 8; i++) {
    if (i > 0) await sleep(Math.min(500 * 2 ** i, 8000));
    try {
      const res = await fetch(url, options);
      if (res.ok) return res;
      last = new Error(`${label}: HTTP ${res.status}`);
    } catch (e) {
      last = e;
    }
    console.error(`  ${label} 第 ${i + 1} 次失败：${last.message}，重试...`);
  }
  throw last;
}

async function getToken() {
  const url = `https://auth.docker.io/token?service=registry.docker.io&scope=repository:${repo}:pull`;
  const res = await fetchRetry(url, undefined, '获取 token');
  const json = await res.json();
  return json.token;
}

async function registryGet(object, token, accept = ACCEPT_MANIFEST) {
  const url = `https://registry-1.docker.io/v2/${repo}/${object}`;
  return fetchRetry(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: accept }
  }, object);
}

async function main() {
  const token = await getToken();
  let manifest = await (await registryGet(`manifests/${tag}`, token)).json();

  // 多架构 index → 选 linux/amd64
  if (manifest.manifests) {
    const target = manifest.manifests.find(
      (m) => m.platform && m.platform.os === 'linux' && m.platform.architecture === 'amd64'
    );
    if (!target) throw new Error(`${image}: 无 linux/amd64 manifest`);
    manifest = await (await registryGet(`manifests/${target.digest}`, token)).json();
  }
  if (!manifest.config || !manifest.layers) {
    throw new Error(`${image}: 无法识别的 manifest 结构`);
  }

  const work = fs.mkdtempSync('/tmp/fgw-img-');
  const configBuf = Buffer.from(
    await (await registryGet(`blobs/${manifest.config.digest}`, token, '*/*')).arrayBuffer()
  );
  fs.writeFileSync(path.join(work, 'config.json'), configBuf);

  const layers = [];
  for (let i = 0; i < manifest.layers.length; i++) {
    const layer = manifest.layers[i];
    const gz = Buffer.from(
      await (await registryGet(`blobs/${layer.digest}`, token, '*/*')).arrayBuffer()
    );
    let raw;
    try { raw = zlib.gunzipSync(gz); } catch { raw = gz; }
    const dir = String(i);
    fs.mkdirSync(path.join(work, dir), { recursive: true });
    fs.writeFileSync(path.join(work, dir, 'layer.tar'), raw);
    layers.push(`${dir}/layer.tar`);
    console.log(`  层 ${i + 1}/${manifest.layers.length}: ${(raw.length / 1048576).toFixed(1)} MB`);
  }

  fs.writeFileSync(
    path.join(work, 'manifest.json'),
    JSON.stringify([{ Config: 'config.json', RepoTags: [image], Layers: layers }])
  );
  execFileSync('tar', ['-cf', output, '-C', work, '.'], { stdio: 'inherit' });
  console.log(`已写出 ${output} (${(fs.statSync(output).size / 1048576).toFixed(1)} MB)`);
}

main().catch((e) => {
  console.error('失败:', e.message);
  process.exit(1);
});
