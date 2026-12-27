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
// 上下文长度（SIL-1405）：`llm-pi-ai` 的模型条目支持 `contextWindow` / `maxTokens`，
// 路由支持 `defaultContextWindow` / `defaultMaxTokens`（见 DSH config-catalog 的
// PiAiModelProfile / PiAiProviderProfile）。不写这两个字段时，pi-ai 对「配置和目录都
// 没描述容量」的模型按 1,000,000 上下文 / 128,000 输出估算——对 new-api 这类网关
// 偏大，自动压缩迟迟不触发，最后以超上下文报错。所以容量要能显式配进清单：
//   1. `DSH_MODEL_CONTEXTS`（`model=contextWindow[:maxTokens]`）逐模型精确设置；
//   2. `DSH_DEFAULT_CONTEXT_WINDOW` / `DSH_DEFAULT_MAX_TOKENS` 设路由级兜底；
//   3. 顺带解析 `/v1/models` 条目里可能出现的容量字段（context_window /
//      max_output_tokens / max_model_len 等），网关哪天返回就能自动同步，显式配置仍优先。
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

export const DEFAULT_PROVIDER = 'new-api';
export const DEFAULT_DISPLAY_NAME = 'New-API';
export const DEFAULT_API_KEY_ENV = 'NEW_API_API_KEY';

/**
 * `/v1/models` 条目里可能带上下文/输出容量的字段名（按优先级）。
 * 当前 new-api 主干的 `/v1/models` 只回 id/object/created/owned_by，没有容量字段
 * （上游 issue #5847 仍未合入），所以这里只是「网关哪天返回就自动同步」的兼容：
 * context_window / max_output_tokens 是 new-api PR #6611 的字段名，其余兼容
 * vLLM（max_model_len）与 LiteLLM（max_input_tokens / max_output_tokens）。
 */
export const CONTEXT_WINDOW_FIELDS = [
  'context_window',
  'contextWindow',
  'context_length',
  'max_context_length',
  'max_input_tokens',
  'max_model_len',
];
export const MAX_TOKENS_FIELDS = ['max_output_tokens', 'maxTokens', 'max_completion_tokens'];

const TOKEN_COUNT_UNITS = { '': 1, k: 1e3, m: 1e6, b: 1e9 };

/** 把 `131072` / `128k` / `1.5M` 解析成正整数；非法或非正数返回 null。 */
export function parseTokenCount(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  const text = String(value ?? '').trim().replace(/_/g, '');
  const match = /^(\d+(?:\.\d+)?)([kmb])?$/i.exec(text);
  if (!match) {
    return null;
  }
  const scaled = Math.round(Number(match[1]) * TOKEN_COUNT_UNITS[(match[2] || '').toLowerCase()]);
  return Number.isFinite(scaled) && scaled > 0 ? scaled : null;
}

/**
 * 解析 `DSH_MODEL_CONTEXTS`：`model=contextWindow[:maxTokens]`，逗号分隔，支持
 * 128k / 1m 这类后缀。非法条目跳过并给出 warning，不让一个笔误毁掉整份清单。
 */
export function parseContextSpec(spec) {
  const byModel = {};
  const warnings = [];
  for (const raw of String(spec || '').split(',')) {
    const entry = raw.trim();
    if (!entry) {
      continue;
    }
    const eq = entry.indexOf('=');
    if (eq <= 0) {
      warnings.push(`忽略 DSH_MODEL_CONTEXTS 条目 ${JSON.stringify(entry)}：应为 model=contextWindow[:maxTokens]`);
      continue;
    }
    const id = entry.slice(0, eq).trim();
    const [contextRaw, maxRaw] = entry.slice(eq + 1).split(':');
    const contextWindow = parseTokenCount(contextRaw);
    if (!id || contextWindow === null) {
      warnings.push(
        `忽略 DSH_MODEL_CONTEXTS 条目 ${JSON.stringify(entry)}：上下文长度 ${JSON.stringify(contextRaw)} 不是正整数（可用 128k / 1m 后缀）`,
      );
      continue;
    }
    const capacity = { contextWindow };
    if (maxRaw !== undefined) {
      const maxTokens = parseTokenCount(maxRaw);
      if (maxTokens === null) {
        warnings.push(
          `忽略 DSH_MODEL_CONTEXTS 条目 ${JSON.stringify(entry)}：输出长度 ${JSON.stringify(maxRaw)} 不是正整数`,
        );
        continue;
      }
      capacity.maxTokens = maxTokens;
    }
    byModel[id] = capacity;
  }
  return { byModel, warnings };
}

/** /v1/models 响应体里的条目数组（兼容 {data:[…]} 与 [...]）。 */
function payloadList(payload) {
  return Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : [];
}

/** 按字段名优先级取第一个能解析成正整数的容量值。 */
function firstTokenCount(item, fields) {
  if (!item || typeof item !== 'object') {
    return undefined;
  }
  for (const field of fields) {
    const parsed = parseTokenCount(item[field]);
    if (parsed !== null) {
      return parsed;
    }
  }
  return undefined;
}

/**
 * 从 /v1/models 提取模型条目（id + 网关若返回的容量），去重保序。
 * 网关不返回容量时条目上就没有对应字段。
 */
export function parseModelEntries(payload) {
  const entries = [];
  const seen = new Set();
  for (const item of payloadList(payload)) {
    const id = typeof item === 'string' ? item : item?.id;
    if (typeof id !== 'string') {
      continue;
    }
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    const entry = { id: trimmed };
    const contextWindow = firstTokenCount(item, CONTEXT_WINDOW_FIELDS);
    const maxTokens = firstTokenCount(item, MAX_TOKENS_FIELDS);
    if (contextWindow) {
      entry.contextWindow = contextWindow;
    }
    if (maxTokens) {
      entry.maxTokens = maxTokens;
    }
    entries.push(entry);
  }
  return entries;
}

/** 从 /v1/models 的响应体里提取模型 id（兼容 {data:[…]} 与 [...]），去重保序。 */
export function parseModelIds(payload) {
  return parseModelEntries(payload).map((entry) => entry.id);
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

/**
 * 最终每个模型的容量：显式配置（DSH_MODEL_CONTEXTS）> 网关 /v1/models 返回。
 * 两处都没有的模型不写字段，交给 llm-pi-ai 的路由默认值 / 内置默认值。
 * 配置里写了不在最终清单的模型时给出 warning（多半是笔误）。
 */
export function mergeCapacities({ models = [], discovered = {}, configured = {} } = {}) {
  const capacities = {};
  for (const id of models) {
    const fromGateway = discovered?.[id] || {};
    const fromConfig = configured?.[id] || {};
    const capacity = {};
    if (fromGateway.contextWindow) {
      capacity.contextWindow = fromGateway.contextWindow;
    }
    if (fromGateway.maxTokens) {
      capacity.maxTokens = fromGateway.maxTokens;
    }
    if (fromConfig.contextWindow) {
      capacity.contextWindow = fromConfig.contextWindow;
    }
    if (fromConfig.maxTokens) {
      capacity.maxTokens = fromConfig.maxTokens;
    }
    if (capacity.contextWindow || capacity.maxTokens) {
      capacities[id] = capacity;
    }
  }
  const warnings = [];
  for (const id of Object.keys(configured || {})) {
    if (!models.includes(id)) {
      warnings.push(`DSH_MODEL_CONTEXTS 里的 ${id} 不在模型清单中，已忽略`);
    }
  }
  return { capacities, warnings };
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
  contexts = {},
  defaultContextWindow,
  defaultMaxTokens,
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
  const routeContext = normalizeTokenLimit('defaultContextWindow', defaultContextWindow);
  const routeMaxTokens = normalizeTokenLimit('defaultMaxTokens', defaultMaxTokens);

  const lines = [
    '# 由 dsh-models.mjs 在容器启动时生成（SIL-1047）：请勿手工编辑，重启容器会覆盖。',
    '# 想增删模型：在 .env 设置 DSH_MODELS="model-a,model-b"，或改网关后重启容器。',
    '# 上下文长度：DSH_MODEL_CONTEXTS="model-a=128k,model-b=256k:32k"，或路由兜底',
    '# DSH_DEFAULT_CONTEXT_WINDOW / DSH_DEFAULT_MAX_TOKENS；都不设则沿用 llm-pi-ai 默认（1M / 128k）。',
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    `      ${yamlString(provider)}:`,
    `        displayName: ${yamlString(displayName)}`,
    `        apiKeyEnv: ${yamlString(apiKeyEnv)}`,
    '        api: openai-completions',
    `        baseURL: ${yamlString(normalized)}`,
  ];
  if (routeContext !== undefined) {
    lines.push(`        defaultContextWindow: ${routeContext}`);
  }
  if (routeMaxTokens !== undefined) {
    lines.push(`        defaultMaxTokens: ${routeMaxTokens}`);
  }
  lines.push('        compat:', '          thinkingFormat: deepseek', '        models:');

  for (const id of models) {
    lines.push(`          - id: ${yamlString(id)}`);
    const capacity = contexts?.[id] || {};
    const contextWindow = normalizeTokenLimit(`contexts[${id}].contextWindow`, capacity.contextWindow);
    const maxTokens = normalizeTokenLimit(`contexts[${id}].maxTokens`, capacity.maxTokens);
    if (contextWindow !== undefined) {
      lines.push(`            contextWindow: ${contextWindow}`);
    }
    if (maxTokens !== undefined) {
      lines.push(`            maxTokens: ${maxTokens}`);
    }
    if (isVisionModel(id)) {
      lines.push('            input: [text, image]');
    }
  }

  return `${lines.join('\n')}\n`;
}

/** 把可选的容量参数规范化成正整数；未设置返回 undefined，非法抛错。 */
function normalizeTokenLimit(name, value) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const parsed = parseTokenCount(value);
  if (parsed === null) {
    throw new Error(`${name} must be a positive integer, got ${JSON.stringify(value)}`);
  }
  return parsed;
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
 * 从上游 /v1/models 发现模型及其容量（网关返回才带上）。
 * 任何失败（网络、超时、非 2xx、解析失败）返回空结果，不抛异常。
 */
export async function discoverModels(options = {}) {
  const payload = await fetchModelsPayload(options);
  const entries = payload === null ? [] : parseModelEntries(payload);
  const capacities = {};
  for (const entry of entries) {
    if (entry.contextWindow || entry.maxTokens) {
      capacities[entry.id] = {};
      if (entry.contextWindow) {
        capacities[entry.id].contextWindow = entry.contextWindow;
      }
      if (entry.maxTokens) {
        capacities[entry.id].maxTokens = entry.maxTokens;
      }
    }
  }
  return { ids: entries.map((entry) => entry.id), capacities };
}

/** 只取 id 的兼容包装。 */
export async function discoverModelIds(options = {}) {
  return (await discoverModels(options)).ids;
}

/** 请求 /v1/models 并解析 JSON；不可用时返回 null。 */
async function fetchModelsPayload(options = {}) {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  if (!baseUrl) {
    return null;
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
      return null;
    }
    return await response.json();
  } catch {
    return null;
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

/** 命令行参数优先，其次是同名环境变量；都没有时返回空串。 */
function optValue(args, flag, envName) {
  const fromArgs = args[flag];
  if (typeof fromArgs === 'string' && fromArgs.trim()) {
    return fromArgs.trim();
  }
  return String(process.env[envName] || '').trim();
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = args['base-url'] || process.env.NEW_API_BASE_URL || '';
  const token = args.token || process.env.NEW_API_TOKEN || '';
  const fallback = parseModelList(args.fallback) || [];

  let discovered = [];
  let discoveredCapacities = {};
  if (!String(args.models || '').trim()) {
    const found = await discoverModels({
      baseUrl,
      token,
      timeoutMs: args['timeout-ms'] || 5000,
    });
    discovered = found.ids;
    discoveredCapacities = found.capacities;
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

  // 上下文长度：显式 DSH_MODEL_CONTEXTS > 网关返回的容量字段 > 不写（llm-pi-ai 默认）。
  const contextSpec = optValue(args, 'model-contexts', 'DSH_MODEL_CONTEXTS');
  const { byModel, warnings: specWarnings } = parseContextSpec(contextSpec);
  for (const warning of specWarnings) {
    console.error(`dsh-models: ${warning}`);
  }
  const { capacities, warnings: mergeWarnings } = mergeCapacities({
    models,
    discovered: source === 'discovered' ? discoveredCapacities : {},
    configured: byModel,
  });
  for (const warning of mergeWarnings) {
    console.error(`dsh-models: ${warning}`);
  }
  const sized = Object.keys(capacities).length;
  if (sized > 0) {
    console.error(`dsh-models: ${sized} model(s) carry an explicit contextWindow/maxTokens`);
  } else {
    console.error(
      'dsh-models: no contextWindow configured; llm-pi-ai falls back to defaultContextWindow 1,000,000 — set DSH_MODEL_CONTEXTS or DSH_DEFAULT_CONTEXT_WINDOW if the gateway is smaller',
    );
  }

  const yaml = buildPatchYaml({
    baseUrl,
    models,
    contexts: capacities,
    defaultContextWindow: optValue(args, 'default-context-window', 'DSH_DEFAULT_CONTEXT_WINDOW'),
    defaultMaxTokens: optValue(args, 'default-max-tokens', 'DSH_DEFAULT_MAX_TOKENS'),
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
