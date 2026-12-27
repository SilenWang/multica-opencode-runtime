// 聚焦测试：scripts/dsh-models.mjs
// 运行：pixi run test（= node --test scripts/test-*.mjs）
//
// 覆盖 DSH multica profile 模型清单的三层来源：
//   1. DSH_MODELS 显式指定；
//   2. 从 New-API 网关 /v1/models 动态发现；
//   3. 端点失败/超时/空返回时回退内置默认列表。
// 另外校验生成的 cordis.patch.yml：路由名、baseURL、图片能力声明、上下文长度
// （contextWindow / maxTokens 与路由级 defaultContextWindow / defaultMaxTokens）与默认模型。

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  DEFAULT_MODELS,
  buildPatchYaml,
  defaultRouteModel,
  discoverModelIds,
  discoverModels,
  isVisionModel,
  mergeCapacities,
  normalizeBaseUrl,
  parseContextSpec,
  parseModelEntries,
  parseModelIds,
  parseTokenCount,
  resolveModelIds,
} from './dsh-models.mjs';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const cliPath = path.join(here, 'dsh-models.mjs');

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('parseModelIds 支持 {data:[...]} / 数组，去重并跳过空值', () => {
  assert.deepEqual(
    parseModelIds({ data: [{ id: 'b' }, { id: 'a' }, { id: 'a' }, { id: '' }, { nope: 1 }] }),
    ['b', 'a'],
  );
  assert.deepEqual(parseModelIds([{ id: 'x' }, 'y']), ['x', 'y']);
  assert.deepEqual(parseModelIds(null), []);
  assert.deepEqual(parseModelIds({ data: [] }), []);
});

test('normalizeBaseUrl 去掉尾部斜杠并补 /v1', () => {
  assert.equal(normalizeBaseUrl('http://gw:3000'), 'http://gw:3000/v1');
  assert.equal(normalizeBaseUrl('http://gw:3000/'), 'http://gw:3000/v1');
  assert.equal(normalizeBaseUrl('http://gw:3000/v1/'), 'http://gw:3000/v1');
  assert.equal(normalizeBaseUrl(''), '');
});

test('resolveModelIds 优先级：显式 > 发现 > 回退', () => {
  assert.deepEqual(resolveModelIds({ modelsSpec: 'm1,m2', discovered: ['x'], fallback: ['f'] }), {
    models: ['m1', 'm2'],
    source: 'explicit',
  });
  assert.deepEqual(resolveModelIds({ discovered: ['x', 'y'], fallback: ['f'] }), {
    models: ['x', 'y'],
    source: 'discovered',
  });
  assert.deepEqual(resolveModelIds({ discovered: [], fallback: ['f'] }), {
    models: ['f'],
    source: 'fallback',
  });
});

test('图片能力只声明给 new-api 的 vision 模型', () => {
  assert.equal(isVisionModel('deepseek-v4.1-flash'), true);
  assert.equal(isVisionModel('kimi-k3'), true);
  assert.equal(isVisionModel('deepseek-v4-flash'), false);
  assert.equal(isVisionModel('qwen3.8-flash-next'), false);
});

test('parseTokenCount 支持纯数字与 k/m 后缀，拒绝非正数', () => {
  assert.equal(parseTokenCount('128000'), 128000);
  assert.equal(parseTokenCount(' 128k '), 128000);
  assert.equal(parseTokenCount('128K'), 128000);
  assert.equal(parseTokenCount('1.5M'), 1500000);
  assert.equal(parseTokenCount('1m'), 1000000);
  assert.equal(parseTokenCount(32000), 32000);
  assert.equal(parseTokenCount('0'), null);
  assert.equal(parseTokenCount('-1k'), null);
  assert.equal(parseTokenCount('128kk'), null);
  assert.equal(parseTokenCount('k'), null);
  assert.equal(parseTokenCount(''), null);
  assert.equal(parseTokenCount(undefined), null);
});

test('parseContextSpec 解析 model=contextWindow[:maxTokens]，非法条目只跳过自己', () => {
  const { byModel, warnings } = parseContextSpec(
    ' deepseek-v4-flash=128k , kimi-k3=256000:32k,, broken, qwen3.8-flash-next=abc, kimi-k3-bad=64k:oops ',
  );
  assert.deepEqual(byModel, {
    'deepseek-v4-flash': { contextWindow: 128000 },
    'kimi-k3': { contextWindow: 256000, maxTokens: 32000 },
  });
  assert.equal(warnings.length, 3);
  assert.match(warnings[0], /broken/);
  assert.match(warnings[1], /qwen3\.8-flash-next/);
  assert.match(warnings[2], /kimi-k3-bad/);
  assert.deepEqual(parseContextSpec(''), { byModel: {}, warnings: [] });
  assert.deepEqual(parseContextSpec(undefined), { byModel: {}, warnings: [] });
});

test('parseModelEntries 读取网关返回的容量字段（context_window / max_output_tokens 等）', () => {
  const entries = parseModelEntries({
    data: [
      { id: 'a', context_window: 262144, max_output_tokens: 32768 },
      { id: 'b', context_length: '128k' },
      { id: 'c', max_model_len: 8192 },
      { id: 'd', contextWindow: 64000, maxTokens: 4096 },
      { id: 'e' },
      { id: 'e' },
      { id: 'f', context_window: 0 },
    ],
  });
  assert.deepEqual(entries, [
    { id: 'a', contextWindow: 262144, maxTokens: 32768 },
    { id: 'b', contextWindow: 128000 },
    { id: 'c', contextWindow: 8192 },
    { id: 'd', contextWindow: 64000, maxTokens: 4096 },
    { id: 'e' },
    { id: 'f' },
  ]);
  assert.deepEqual(parseModelIds({ data: entries }), ['a', 'b', 'c', 'd', 'e', 'f']);
});

test('mergeCapacities：显式配置 > 网关返回，清单外模型打 warning', () => {
  const { capacities, warnings } = mergeCapacities({
    models: ['a', 'b'],
    discovered: { a: { contextWindow: 64000, maxTokens: 4096 }, b: { contextWindow: 200000 } },
    configured: { a: { contextWindow: 128000 }, typo: { contextWindow: 1000 } },
  });
  assert.deepEqual(capacities, {
    a: { contextWindow: 128000, maxTokens: 4096 },
    b: { contextWindow: 200000 },
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /typo/);
  assert.deepEqual(mergeCapacities({ models: ['a'] }), { capacities: {}, warnings: [] });
});

test('buildPatchYaml 生成 llm-pi-ai 路由、图片声明与默认模型', () => {
  const yaml = buildPatchYaml({
    baseUrl: 'http://gw:3000',
    models: ['deepseek-v4-flash', 'deepseek-v4.1-flash', 'kimi-k3'],
  });
  assert.match(yaml, /^- id: llm-pi-ai$/m);
  assert.match(yaml, /^ {6}"new-api":$/m);
  assert.match(yaml, /displayName: "New-API"/);
  assert.match(yaml, /apiKeyEnv: "NEW_API_API_KEY"/);
  assert.match(yaml, /api: openai-completions/);
  assert.match(yaml, /baseURL: "http:\/\/gw:3000\/v1"/);
  assert.match(yaml, /thinkingFormat: deepseek/);
  assert.match(yaml, /- id: "deepseek-v4-flash"\n/);
  assert.match(yaml, /- id: "deepseek-v4.1-flash"\n {12}input: \[text, image\]/);
  assert.match(yaml, /- id: "kimi-k3"\n {12}input: \[text, image\]/);
  assert.equal(defaultRouteModel(['deepseek-v4-flash', 'kimi-k3']), 'new-api/deepseek-v4-flash');
});

test('buildPatchYaml 写入 contextWindow / maxTokens 与路由级默认值', () => {
  const yaml = buildPatchYaml({
    baseUrl: 'http://gw:3000/v1',
    models: ['deepseek-v4-flash', 'deepseek-v4.1-flash', 'kimi-k3'],
    contexts: {
      'deepseek-v4-flash': { contextWindow: 128000 },
      'kimi-k3': { contextWindow: 256000, maxTokens: 32000 },
    },
    defaultContextWindow: '96k',
    defaultMaxTokens: 32768,
  });
  // 路由级兜底在 compat 之前、models 之前
  assert.match(yaml, /baseURL: "http:\/\/gw:3000\/v1"\n {8}defaultContextWindow: 96000\n {8}defaultMaxTokens: 32768\n {8}compat:/);
  assert.match(yaml, /- id: "deepseek-v4-flash"\n {12}contextWindow: 128000\n/);
  assert.match(
    yaml,
    /- id: "kimi-k3"\n {12}contextWindow: 256000\n {12}maxTokens: 32000\n {12}input: \[text, image\]/,
  );
  // 没配容量的模型不写字段，交给 llm-pi-ai 的默认值
  assert.match(yaml, /- id: "deepseek-v4.1-flash"\n {12}input: \[text, image\]/);
  assert.doesNotMatch(yaml, /deepseek-v4\.1-flash"\n {12}contextWindow/);
});

test('buildPatchYaml 缺少 baseURL 或模型时抛错，容量非法也抛错', () => {
  assert.throws(() => buildPatchYaml({ baseUrl: '', models: ['a'] }), /baseUrl/);
  assert.throws(() => buildPatchYaml({ baseUrl: 'http://gw', models: [] }), /at least one model/);
  assert.throws(
    () => buildPatchYaml({ baseUrl: 'http://gw', models: ['a'], defaultContextWindow: 'abc' }),
    /defaultContextWindow/,
  );
  assert.throws(
    () => buildPatchYaml({ baseUrl: 'http://gw', models: ['a'], contexts: { a: { maxTokens: -1 } } }),
    /maxTokens/,
  );
});

test('discoverModels 同时返回 id 与网关给出的容量', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'alpha', context_window: 131072, max_output_tokens: 16384 },
            { id: 'beta' },
          ],
        }),
      );
    },
    async (base) => {
      assert.deepEqual(await discoverModels({ baseUrl: base }), {
        ids: ['alpha', 'beta'],
        capacities: { alpha: { contextWindow: 131072, maxTokens: 16384 } },
      });
      assert.deepEqual(await discoverModelIds({ baseUrl: base }), ['alpha', 'beta']);
    },
  );
  assert.deepEqual(await discoverModels({ baseUrl: '' }), { ids: [], capacities: {} });
});

test('discoverModelIds：成功取 id，非 2xx / 网络错误 / 非 JSON 均返回空', async () => {
  await withServer(
    (req, res) => {
      assert.equal(req.url, '/v1/models');
      assert.equal(req.headers.authorization, 'Bearer tok');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta' }] }));
    },
    async (base) => {
      assert.deepEqual(await discoverModelIds({ baseUrl: base, token: 'tok' }), ['alpha', 'beta']);
    },
  );

  await withServer(
    (_req, res) => {
      res.writeHead(500).end('boom');
    },
    async (base) => {
      assert.deepEqual(await discoverModelIds({ baseUrl: base, token: 'tok' }), []);
    },
  );

  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('not json');
    },
    async (base) => {
      assert.deepEqual(await discoverModelIds({ baseUrl: base }), []);
    },
  );

  assert.deepEqual(await discoverModelIds({ baseUrl: 'http://127.0.0.1:9', timeoutMs: 300 }), []);
  assert.deepEqual(await discoverModelIds({ baseUrl: '' }), []);
});

test('CLI：/v1/models 可用时动态生成 patch 与默认模型文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-models-'));
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'zeta' }, { id: 'eta' }] }));
    },
    async (base) => {
      const defaultOut = path.join(dir, 'default-model');
      const { stdout } = await execFileAsync(
        process.execPath,
        [
          cliPath,
          '--base-url',
          base,
          '--token',
          'tok',
          '--fallback',
          'fallback-model',
          '--default-out',
          defaultOut,
        ],
        { timeout: 20_000 },
      );
      assert.match(stdout, /- id: "zeta"/);
      assert.match(stdout, /- id: "eta"/);
      assert.doesNotMatch(stdout, /fallback-model/);
      assert.equal(fs.readFileSync(defaultOut, 'utf8'), 'new-api/zeta\n');
    },
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

test('CLI：端点失败时回退内置默认列表', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, '--base-url', 'http://127.0.0.1:9', '--token', 'tok', '--fallback', 'a,b'],
    { timeout: 20_000 },
  );
  assert.match(stdout, /- id: "a"/);
  assert.match(stdout, /- id: "b"/);
  assert.ok(DEFAULT_MODELS.includes('deepseek-v4-flash'));
});

test('CLI：DSH_MODELS 显式指定时不访问端点', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, '--models', 'deepseek-v4-flash,kimi-k3', '--base-url', 'http://127.0.0.1:9', '--fallback', 'a'],
    { timeout: 20_000 },
  );
  assert.match(stdout, /- id: "deepseek-v4-flash"/);
  assert.match(stdout, /- id: "kimi-k3"/);
  assert.doesNotMatch(stdout, /- id: "a"/);
});

test('CLI：--model-contexts 与路由级默认值写进清单，清单外模型只告警', async () => {
  const { stdout, stderr } = await execFileAsync(
    process.execPath,
    [
      cliPath,
      '--models',
      'deepseek-v4-flash,kimi-k3',
      '--base-url',
      'http://127.0.0.1:9',
      '--model-contexts',
      'deepseek-v4-flash=128k,kimi-k3=256k:32k,unknown-model=1m',
      '--default-context-window',
      '96k',
      '--default-max-tokens',
      '32768',
    ],
    { timeout: 20_000 },
  );
  assert.match(stdout, /defaultContextWindow: 96000/);
  assert.match(stdout, /defaultMaxTokens: 32768/);
  assert.match(stdout, /- id: "deepseek-v4-flash"\n {12}contextWindow: 128000/);
  assert.match(stdout, /- id: "kimi-k3"\n {12}contextWindow: 256000\n {12}maxTokens: 32000\n/);
  assert.match(stderr, /unknown-model/);
});

test('CLI：环境变量 DSH_MODEL_CONTEXTS / DSH_DEFAULT_CONTEXT_WINDOW 同样生效', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [cliPath, '--models', 'deepseek-v4-flash', '--base-url', 'http://127.0.0.1:9'],
    {
      timeout: 20_000,
      env: {
        ...process.env,
        DSH_MODEL_CONTEXTS: 'deepseek-v4-flash=64k',
        DSH_DEFAULT_CONTEXT_WINDOW: '96k',
        DSH_DEFAULT_MAX_TOKENS: '16k',
      },
    },
  );
  assert.match(stdout, /defaultContextWindow: 96000/);
  assert.match(stdout, /defaultMaxTokens: 16000/);
  assert.match(stdout, /- id: "deepseek-v4-flash"\n {12}contextWindow: 64000/);
});

test('CLI：网关 /v1/models 带容量时自动同步进清单，显式配置仍优先', async () => {
  await withServer(
    (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'alpha', context_window: 131072, max_output_tokens: 16384 },
            { id: 'beta', context_window: 262144 },
          ],
        }),
      );
    },
    async (base) => {
      const discoveredRun = await execFileAsync(process.execPath, [cliPath, '--base-url', base, '--token', 'tok'], {
        timeout: 20_000,
      });
      assert.match(discoveredRun.stdout, /- id: "alpha"\n {12}contextWindow: 131072\n {12}maxTokens: 16384/);
      assert.match(discoveredRun.stdout, /- id: "beta"\n {12}contextWindow: 262144/);

      const overridden = await execFileAsync(
        process.execPath,
        [cliPath, '--base-url', base, '--token', 'tok', '--model-contexts', 'alpha=200k:8k'],
        { timeout: 20_000 },
      );
      assert.match(overridden.stdout, /- id: "alpha"\n {12}contextWindow: 200000\n {12}maxTokens: 8000/);
    },
  );
});

test('entrypoint 把上下文长度变量传给 dsh-models.mjs（静态断言）', () => {
  const repoRoot = path.join(here, '..');
  const entrypoint = fs.readFileSync(path.join(repoRoot, 'scripts', 'entrypoint.sh'), 'utf8');
  assert.match(entrypoint, /--model-contexts "\$DSH_MODEL_CONTEXTS"/);
  assert.match(entrypoint, /--default-context-window "\$DSH_DEFAULT_CONTEXT_WINDOW"/);
  assert.match(entrypoint, /--default-max-tokens "\$DSH_DEFAULT_MAX_TOKENS"/);

  const envExample = fs.readFileSync(path.join(repoRoot, '.env.example'), 'utf8');
  for (const name of ['DSH_MODEL_CONTEXTS', 'DSH_DEFAULT_CONTEXT_WINDOW', 'DSH_DEFAULT_MAX_TOKENS']) {
    assert.match(envExample, new RegExp(`# ${name}=`));
  }

  const dockerfile = fs.readFileSync(path.join(repoRoot, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY scripts\/dsh-models\.mjs \/dsh-models\.mjs/);
});
