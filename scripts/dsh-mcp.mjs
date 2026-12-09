#!/usr/bin/env node
// 把 biomcp 注册成 DSH profile 的 stdio MCP server（SIL-1181）
//
// 为什么单独一个脚本：DSH 的 MCP server 不是 CLI 子命令，而是 profile 用户层
// `cordis.patch.yml` 里的一行 `@deepseek-ai/dsh-mcp-client` 插件。`setup_dsh` 生成
// 模型清单时会整份重写这个文件（dsh-models.mjs），而 MCP 注册与 NEW_API_TOKEN 无关，
// 所以模型写完后单独用一个读-改-写脚本把 MCP 条目合并进去，避免两者互相覆盖。
//
// 行为：
//   - 文件不存在 / 只有注释 / 内容为 `[]` → 写入 MCP 条目；
//   - 已有 `id: mcp-biomcp` → 保持不变（容器重启幂等）；
//   - 已有其它 patch 条目 → 在末尾追加，不碰原有内容。
//
// 用法：dsh-mcp.mjs [patch路径] [--command <biomcp路径>] [--cwd <工作目录>] [--check]
//   node /dsh-mcp.mjs                       # $DSH_HOME/profiles/$DSH_PROFILE/cordis.patch.yml
//   node /dsh-mcp.mjs --check               # 只检查是否已注册（已注册退出 0，否则 1）
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SERVER_NAME = "biomcp";
export const ENTRY_ID = "mcp-biomcp";

/** 生成一条 `@deepseek-ai/dsh-mcp-client` 的 insert patch 条目。 */
export function buildMcpPatch({
  command = path.join(os.homedir(), ".local", "bin", "biomcp"),
  cwd = os.homedir(),
  serverName = SERVER_NAME,
} = {}) {
  return [
    "- insert:",
    `    - id: ${ENTRY_ID}`,
    "      name: '@deepseek-ai/dsh-mcp-client'",
    "      config:",
    `        serverName: ${yamlString(serverName)}`,
    "        transport: stdio",
    `        command: ${yamlString(command)}`,
    "        args: [serve]",
    "        env: {}",
    `        cwd: ${yamlString(cwd)}`,
    // biomcp 起不来时只让 MCP 工具缺席，不要把整个 DSH runtime 打成不可用。
    "        failOnStartupError: false",
    "",
  ].join("\n");
}

/** patch 文本里是否已经注册过 biomcp。 */
export function hasMcpEntry(text) {
  return /^\s*-\s*id:\s*["']?mcp-biomcp["']?\s*$/m.test(String(text || ""));
}

/**
 * 把 MCP 条目合并进 patch 文本。
 * `[]` 是 dsh 生成的空用户层，必须删掉这一行再追加 block 序列，否则 YAML 非法。
 */
export function mergeMcpPatch(text, block = buildMcpPatch()) {
  const source = String(text ?? "");
  if (hasMcpEntry(source)) {
    return { text: source, changed: false };
  }

  const kept = source
    .split(/\r?\n/)
    .filter((line) => !/^\s*\[\s*\]\s*$/.test(line))
    .join("\n")
    .replace(/\s+$/, "");

  const merged = kept ? `${kept}\n${block}` : block;
  return { text: merged.endsWith("\n") ? merged : `${merged}\n`, changed: true };
}

/** 读-改-写 patch 文件；返回是否真的写入了。 */
export function registerMcp({
  patchPath,
  command,
  cwd,
  serverName = SERVER_NAME,
  log = () => {},
} = {}) {
  const target = patchPath || defaultPatchPath();
  const block = buildMcpPatch({ command, cwd, serverName });
  let current = "";
  try {
    current = fs.readFileSync(target, "utf8");
  } catch (err) {
    if (err.code !== "ENOENT") {
      throw err;
    }
  }

  const { text, changed } = mergeMcpPatch(current, block);
  if (!changed) {
    log(`dsh-mcp: ${serverName} already registered in ${target}`);
    return { patchPath: target, changed: false };
  }

  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, target);
  log(`dsh-mcp: ${serverName} registered in ${target}`);
  return { patchPath: target, changed: true };
}

/** 默认 patch 路径与 dsh 的 profile 目录一致。 */
export function defaultPatchPath(env = process.env) {
  const home = env.DSH_HOME || path.join(os.homedir(), ".dsh");
  const profile = env.DSH_PROFILE || "multica";
  return path.join(home, "profiles", profile, "cordis.patch.yml");
}

/** YAML 双引号标量：JSON 字符串在 YAML 里是合法转义形式，路径含空格/引号也安全。 */
function yamlString(value) {
  return JSON.stringify(String(value));
}

function parseArgs(argv) {
  const args = { patchPath: "", command: "", cwd: "", check: false };
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i];
    if (key === "--check") {
      args.check = true;
    } else if (key === "--command") {
      args.command = argv[i + 1] || "";
      i += 1;
    } else if (key === "--cwd") {
      args.cwd = argv[i + 1] || "";
      i += 1;
    } else if (!key.startsWith("--") && !args.patchPath) {
      args.patchPath = key;
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const patchPath = args.patchPath || defaultPatchPath();
  if (args.check) {
    let text = "";
    try {
      text = fs.readFileSync(patchPath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") {
        throw err;
      }
    }
    if (hasMcpEntry(text)) {
      process.stdout.write(`dsh-mcp: ${SERVER_NAME} registered in ${patchPath}\n`);
      return 0;
    }
    process.stdout.write(`dsh-mcp: ${SERVER_NAME} missing from ${patchPath}\n`);
    return 1;
  }

  registerMcp({
    patchPath,
    command: args.command || undefined,
    cwd: args.cwd || undefined,
    log: (message) => console.error(message),
  });
  return 0;
}

const isMain = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
  } catch {
    return false;
  }
})();

if (isMain) {
  try {
    process.exitCode = main();
  } catch (error) {
    console.error(`dsh-mcp: ${error?.message ?? error}`);
    process.exitCode = 1;
  }
}
