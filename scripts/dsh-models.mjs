#!/usr/bin/env node
// DSH（DeepSeek Harness）multica profile 的模型清单生成器（SIL-1047）
//
// DSH 的 `llm-pi-ai` 插件要求显式列出 OpenAI 兼容网关上的模型（不列 = 该路由没有
// 模型），而网关模型集会随时间变化（例如 qwen3.8-flash 已换成 qwen3.8-flash-next）。
// 这里在容器启动时从 `$NEW_API_BASE_URL/v1/models` 动态生成 profile 用户层
// `cordis.patch.yml`：
//   1. 显式 `DSH_MODELS`（逗号分隔）优先，可手工钉住；
//   2. 否则请求 `/v1/models`，取返回的 id 列表；
//   3. 端点失败/超时/返回空 → 回退内置默认列表。
//
// 输出：profile 的 cordis.patch.yml（stdout），日志走 stderr。
// `--default-out` 额外写出 Multica 侧的默认模型 id（`new-api/<第一个模型>`）。
// 退出码保持 0（发现失败不是致命错误，调用方用回退列表即可）。

import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';

/** 网关 /v1/models 不可用时的回退列表（与 README 的 New-API 可用模型一致）。 */
export const DEFAULT_MODELS = [
  'deepseek-v4-flash',
  'deepseek-v4.1-flash',
  'qwen3.8-flash-next',
  'kimi-k3',
];

/**
 * 声明支持图片输入的模型。new-api 的 /v1/models 不返回 modalities，不显式声明就会
 * 被判成纯文本（与 Codex models.json 保持一致）。
 */
export const VISION_MODELS = ['deepseek-v4.1-flash', 'kimi-k3'];

/**
 * 显式声明上下文窗口（tokens）。new-api 的 /v1/models 不返回上下文长度，
 * DSH 对未声明的模型按 1,000,000 兜底；真实窗口更小的模型（如 qwen4-35b-a3b
 * 只有 128K = 131072）不会按窗口触发自动压缩，请求超过 128K 后会被网关以
 * 400 CONTEXT_WINDOW_EXCEEDED 拒绝。
 */
export const MODEL_CONTEXT_WINDOWS = {
  'qwen4-35b-a3b': 131072,
};

/** 已知模型的上下文窗口；未声明的模型返回 undefined，交回 DSH 默认。 */
export function contextWindowFor(id) {
  return MODEL_CONTEXT_WINDOWS[id];
}

export const DEFAULT_PROVIDER = 'new-api';
export const DEFAULT_DISPLAY_NAME = 'New-API';
export const DEFAULT_API_KEY_ENV = 'NEW_API_API_KEY';

/** 从 /v1/models 的响应体里提取模型 id（兼容 {data:[…]} 与 [...]），去重保序。 */
export function parseModelIds(payload) {
  const list = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : [];
  const ids = [];
  const seen = new Set();
  for (const item of list) {
    const id = typeof item === 'string' ? item : item?.id;
    if (typeof id !== 'string') {
      continue;
    }
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    ids.push(trimmed);
  }
  return ids;
}

/** 解析逗号分隔的模型清单。 */
export function parseModelList(spec) {
  return String(spec || '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** 最终模型列表：显式 > 发现 > 回退。 */
export function resolveModelIds({ modelsSpec = '', discovered = [], fallback = DEFAULT_MODELS } = {}) {
  if (String(modelsSpec).trim()) {
    return { models: parseModelList(modelsSpec), source: 'explicit' };
  }
  if (Array.isArray(discovered) && discovered.length > 0) {
    return { models: discovered, source: 'discovered' };
  }
  return { models: fallback, source: 'fallback' };
}

/** 该模型是否声明图片输入。 */
export function isVisionModel(id) {
  return VISION_MODELS.includes(id);
}

/** 规范化网关地址：去掉尾部斜杠，并确保以 /v1 结尾。 */
export function normalizeBaseUrl(baseUrl) {
  const trimmed = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) {
    return '';
  }
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/** 生成 `llm-pi-ai` 的 profile 用户层（cordis.patch.yml）。 */
export function buildPatchYaml({
  baseUrl,
  models,
  provider = DEFAULT_PROVIDER,
  displayName = DEFAULT_DISPLAY_NAME,
  apiKeyEnv = DEFAULT_API_KEY_ENV,
}) {
  const normalized = normalizeBaseUrl(baseUrl);
  if (!normalized) {
    throw new Error('baseUrl is required');
  }
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error('at least one model is required');
  }

  const lines = [
    '# 由 dsh-models.mjs 在容器启动时生成（SIL-1047）：请勿手工编辑，重启容器会覆盖。',
    '# 想增删模型：在 .env 设置 DSH_MODELS="model-a,model-b"，或改网关后重启容器。',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${yamlString(provider)}:`,
    `        displayName: ${yamlString(displayName)}`,
    `        apiKeyEnv: ${yamlString(apiKeyEnv)}`,
    '        api: openai-completions',
    `        baseURL: ${yamlString(normalized)}`,
    '        compat:',
    '          thinkingFormat: deepseek',
    '        models:',
  ];

  for (const id of models) {
    lines.push(`          - id: ${yamlString(id)}`);
    const contextWindow = contextWindowFor(id);
    if (contextWindow !== undefined) {
      lines.push(`            contextWindow: ${contextWindow}`);
    }
    if (isVisionModel(id)) {
      lines.push('            input: [text, image]');
    }
  }

  return `${lines.join('\n')}\n`;
}

/** Multica 侧的默认模型 id 是路由限定形式（provider/model）。 */
export function defaultRouteModel(models, provider = DEFAULT_PROVIDER) {
  return `${provider}/${models[0]}`;
}

/** YAML 双引号标量：JSON 字符串在 YAML 里是合法转义形式。 */
function yamlString(value) {
  return JSON.stringify(String(value));
}

/**
 * 从上游 /v1/models 发现模型；任何失败（网络、超时、非 2xx、解析失败）返回 []。
 * 不抛异常：调用方据空数组回退默认列表。
 */
export async function discoverModelIds(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (!baseUrl) {
    return [];
  }
  const url = `${baseUrl}/models`;
  const timeoutMs = Number(options.timeoutMs || 5000);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const response = await fetchImpl(url, {
      headers: options.token ? { authorization: `Bearer ${options.token}` } : {},
      signal: controller?.signal,
    });
    if (!response.ok) {
      return [];
    }
    return parseModelIds(await response.json());
  } catch {
    return [];
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (!key.startsWith('--')) {
      continue;
    }
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : '';
    args[key.slice(2)] = value;
    if (value) {
      i += 1;
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = args['base-url'] || process.env.NEW_API_BASE_URL || '';
  const token = args.token || process.env.NEW_API_TOKEN || '';
  const fallback = parseModelList(args.fallback) || [];

  let discovered = [];
  if (!String(args.models || '').trim()) {
    discovered = await discoverModelIds({
      baseUrl,
      token,
      timeoutMs: args['timeout-ms'] || 5000,
    });
  }

  const { models, source } = resolveModelIds({
    modelsSpec: args.models || '',
    discovered,
    fallback: fallback.length > 0 ? fallback : DEFAULT_MODELS,
  });

  if (source === 'discovered') {
    console.error(`dsh-models: discovered ${models.length} model(s) from /v1/models`);
  } else if (source === 'fallback') {
    console.error(`dsh-models: /v1/models unavailable, using ${models.length} built-in default model(s)`);
  } else {
    console.error(`dsh-models: using ${models.length} explicit DSH_MODELS entr(ies)`);
  }

  const yaml = buildPatchYaml({
    baseUrl,
    models,
    provider: args.provider || DEFAULT_PROVIDER,
    displayName: args['display-name'] || DEFAULT_DISPLAY_NAME,
    apiKeyEnv: args['api-key-env'] || DEFAULT_API_KEY_ENV,
  });
  process.stdout.write(yaml);

  if (args['default-out']) {
    writeFileSync(args['default-out'], `${defaultRouteModel(models, args.provider || DEFAULT_PROVIDER)}\n`, 'utf8');
  }
}

const isMain = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
  } catch {
    return false;
  }
})();

if (isMain) {
  main().catch((error) => {
    console.error(`dsh-models: ${error?.message ?? error}`);
    process.exit(1);
  });
}
