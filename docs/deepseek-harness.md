# DeepSeek Harness（DSH）

组件版本清单见 [内置组件](builtin-components.md)。

容器预装 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) CLI 和 Multica 的 DSH runtime 桥接。启动时 `setup_dsh` 会配置好独立的 `multica` profile，并把 biomcp 注册成该 profile 的 stdio MCP server；multica daemon 发现 PATH 上的 `dsh` 后，注册一个 provider 为 `dsh` 的 runtime，之后即可在 Multica 里把 agent 切到它或直接派任务。

## 版本与来源

| 部分 | 版本/来源 | 说明 |
| --- | --- | --- |
| dsh CLI | `@deepseek-ai/dsh@0.2.2-rc.5`（npm，固定版本） | 镜像构建时 `npm -g` 安装，落在 `/usr/local/bin/dsh` |
| 桥接 | `@multica-ai/dsh-runtime@0.2.0-private.2` | 上游 `multica-ai/dsh-multica-runtime` 没有发布到 npm；从 fork `SilenWang/dsh-multica-runtime` 的 `5c2a880` 构建（含 DSH 0.2.2 `waitForTreeWork` 兼容修复，见 SIL-1042），构建产物同时留在 `/opt/dsh-bundles/` |
| multica | 0.13.0（固定版本） | 镜像固定为本次验证版本。0.11.1 二进制同样包含 `MULTICA_DSH_*`、`dshMulticaProfilePresent` 等 DSH 符号，不能据此断言旧版本不支持 dsh |

固定 multica 0.13.0 只是让镜像与本次验证的组合保持一致。当前 0.11.1 容器没有注册 dsh 的直接可验证原因是镜像里没有 dsh CLI（`command -v dsh` 无输出），而不是 daemon 版本。DSH 符号可在当前 0.11.1 容器里复现：

```bash
command -v dsh                                                       # 无输出：镜像未装 dsh
grep -a -o 'MULTICA_DSH_[A-Z_]*' "$(command -v multica)" | sort -u   # 含 PATH / MODEL / PLUGIN_PATH / PROFILE_BUNDLE / SESSION_ROOT
grep -a -c dshMulticaProfilePresent "$(command -v multica)"          # 1
```

## 模型

`multica` 是独立的 DSH profile，**不继承桌面版 profile 的配置**。容器启动时按 `$NEW_API_BASE_URL/v1/models` 动态生成 `~/.dsh/profiles/multica/cordis.patch.yml`（`llm-pi-ai` 的 `new-api` 路由），端点失败时回退 `deepseek-v4-flash` / `deepseek-v4.1-flash` / `qwen3.8-flash-next` / `kimi-k3`。`deepseek-v4.1-flash` 与 `kimi-k3` 显式声明 `input: [text, image]`（网关的 `/v1/models` 不带能力字段）。网关也不返回上下文长度，DSH 对未声明的模型按 1,000,000 兜底，所以真实窗口更小的模型要在 `dsh-models.mjs` 里显式写 `contextWindow`：`qwen4-35b-a3b` 为 `131072`（128K）；不写的话自动压缩不会按窗口触发，超过 128K 后请求会被网关以 `CONTEXT_WINDOW_EXCEEDED` 拒绝。DeepSeek 官方的模型由 base 自带的 `llm-deepseek` 路由提供，使用 `DEEPSEEK_TOKEN`。

本次实测（默认路径，不设 `DSH_MODELS`，网关 `/v1/models` 返回 7 个）：`--list-models` 共 **9 个** —— 2 个 `deepseek-official/*` + 7 个 `new-api/*`（`deepseek-v4-flash`、`deepseek-v4.1-flash`、`inkling-2-mini`、`inkling-2-mini-sq-10`、`kimi-k3`、`qwen3.8-flash-next`、`qwen3.8-flash-next-iq2_xs`）。若用 `DSH_MODELS` 钉住上面回退的 4 个模型，则 `--list-models` 为 6 个（2 + 4）。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_MODELS` | 动态发现 | 逗号分隔；设置后不再请求 `/v1/models` |
| `DSH_DEFAULT_MODEL` | new-api 清单的第一个 | Multica runtime 的默认模型（路由限定 id，如 `new-api/kimi-k3`），写入 `MULTICA_DSH_MODEL` 交给 daemon |
| `DSH_PROFILE` | `multica` | DSH profile 名 |
| `DSH_HOME` | `/home/ubuntu/.dsh` | DSH home（profile、凭据、会话） |

## Multica 侧设置

- `~/.dsh/.env` 写入 `DEEPSEEK_API_KEY` / `NEW_API_API_KEY`（权限 600），走 DSH 自己的凭据链，不写进 `cordis.patch.yml`。
- 启动前自检 `dsh --profile multica --probe` 必须返回 `protocol_version: 1`；否则 daemon 会以 “DSH Multica runtime profile speaks another protocol” 跳过注册。
- profile 缺失时 entrypoint 会用 `/opt/dsh-bundles/*.tgz` 自动重装；仍失败则导出 `MULTICA_DSH_PROFILE_BUNDLE` 交给 daemon 自动安装。
- 会话由 daemon 通过 `dsh --profile multica --stdio` 的 JSONL 协议驱动，会话文件落在 `~/.multica/dsh-sessions`（随 `./data/multica_daemon` 持久化，容器重建不丢）。

启动成功后容器日志会出现 `DSH multica profile 就绪（默认模型: ...）`。验收命令：

```bash
dsh --version                            # 0.2.2-rc.5
dsh --profile multica --probe            # {"v":1,"type":"probe",...,"protocol_version":1}
dsh --profile multica --list-models      # 含 new-api/* 与 deepseek-official/*
multica daemon status --output json      # agents 里包含 dsh
multica runtime list --output json       # 出现 provider 为 dsh 的 runtime
```

## MCP（BioMCP）

镜像预装了 biomcp，但 DSH 的 `multica` profile 此前没有注册任何 MCP server：opencode 侧由 `scripts/opencode-mcp.mjs` 写 `~/.config/opencode/opencode.json`，Codex 侧由 `codex mcp add` 写 `~/.codex/config.toml`，DSH 侧没有对应逻辑，所以 dsh 会话里看不到 biomcp 工具。

现在 `setup_dsh` 在模型清单生成之后调用 `scripts/dsh-mcp.mjs`，把一条 `@deepseek-ai/dsh-mcp-client` 插件合并进 `~/.dsh/profiles/multica/cordis.patch.yml`：

```yaml
- insert:
    - id: mcp-biomcp
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: "biomcp"
        transport: stdio
        command: "/home/ubuntu/.local/bin/biomcp"
        args: [serve]
        env: {}
        cwd: "/home/ubuntu"
        failOnStartupError: false
```

要点：

- 脚本幂等，已有 `id: mcp-biomcp` 时不做改动；`dsh-models.mjs` 整份重写模型清单后会自动补回。
- `failOnStartupError: false`：biomcp 异常时只让 MCP 工具缺席，不把整个 DSH runtime 打成不可用。
- 工具名格式为 `mcp__biomcp__<tool>`（例如 `mcp__biomcp__get`、`mcp__biomcp__search`）。

验收（容器内）：

```bash
dsh --profile multica --dump-config | grep -A 11 mcp-biomcp   # 配置树里能看到 MCP 条目
dsh --profile multica --probe                                 # 仍返回 protocol_version: 1
```

实际调用可在 Multica 里把任务派给 dsh runtime，模型侧工具名为 `mcp__biomcp__<tool>`（如 `mcp__biomcp__get`、`mcp__biomcp__search`）。本次用 dsh 0.2.2-rc.5 + biomcp 0.8.25，在同样的 `cordis.patch.yml` 上以 headless profile 实测：模型成功调用 `mcp__biomcp__get`，返回 TP53（tumor protein p53，Entrez 7157）。

## 注意

- `@deepseek-ai/dsh@0.2.2-rc.5` 的 `engines` 声明 Node `>=24.9.0`，镜像里的 Node 是 22.23.2（Codex/ego-browser 都按 Node 22 验证）。该版本在 Node 22.23.2 下已实测能 boot profile、列模型并跑完整会话（SIL-1047）；升级 DSH 时要同步验证，必要时升级 Node。
- `~/.dsh` 不在 compose 挂载里：容器重建后 profile 与模型清单由镜像 + entrypoint 重新生成。想保留 profile 的手工改动，可自行挂载 `./data/dsh_home:/home/ubuntu/.dsh`（entrypoint 的 bundle 自愈逻辑会在挂载为空时重装）。
- 三者版本互相约束：桥接只支持 DSH `>=0.2.1-rc.2 <0.3.0`；升级 dsh CLI、桥接或 multica 任一版本都要重跑上面的验收命令。
