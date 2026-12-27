// 聚焦测试：scripts/dsh-models.mjs
// 运行：pixi run test（= node --test scripts/test-*.mjs）
//
// 覆盖 DSH multica profile 模型清单的三层来源：
//   1. DSH_MODELS 显式指定；
//   2. 从 New-API 网关 /v1/models 动态发现；
//   3. 端点失败/超时/空返回时回退内置默认列表。
// 另外校验生成的 cordis.patch.yml：路由名、baseURL、图片能力声明与默认模型。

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
  MODEL_CONTEXT_WINDOWS,
  buildPatchYaml,
  contextWindowFor,
  defaultRouteModel,
  discoverModelIds,
  isVisionModel,
  normalizeBaseUrl,
  parseModelIds,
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

test('上下文窗口：qwen4-35b-a3b 显式声明 131072，其余模型交回 DSH 默认', () => {
  assert.equal(contextWindowFor('qwen4-35b-a3b'), 131072);
  assert.equal(MODEL_CONTEXT_WINDOWS['qwen4-35b-a3b'], 131072);
  assert.equal(contextWindowFor('deepseek-v4-flash'), undefined);
});

test('buildPatchYaml 生成 llm-pi-ai 路由、图片声明与默认模型', () => {
  const yaml = buildPatchYaml({
    baseUrl: 'http://gw:3000',
    models: ['deepseek-v4-flash', 'deepseek-v4.1-flash', 'kimi-k3', 'qwen4-35b-a3b'],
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
  assert.match(yaml, /- id: "qwen4-35b-a3b"\n {12}contextWindow: 131072/);
  assert.doesNotMatch(yaml, /- id: "deepseek-v4-flash"\n {12}contextWindow/);
  assert.equal(defaultRouteModel(['deepseek-v4-flash', 'kimi-k3']), 'new-api/deepseek-v4-flash');
});

test('buildPatchYaml 缺少 baseURL 或模型时抛错', () => {
  assert.throws(() => buildPatchYaml({ baseUrl: '', models: ['a'] }), /baseUrl/);
  assert.throws(() => buildPatchYaml({ baseUrl: 'http://gw', models: [] }), /at least one model/);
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
