# Agent 与 API 接入

Codex 的协议桥接与长会话问题见 [CLIProxyAPI 桥接与 Codex 长会话稳定性](codex-cliproxy-bridge.md)。

## API 提供方

容器支持两个上游，可同时配置：

| 提供方 | 地址 | 凭证 |
| --- | --- | --- |
| DeepSeek 官方 | `https://api.deepseek.com` | `DEEPSEEK_TOKEN` |
| New-API 网关 | `NEW_API_BASE_URL`（默认 `http://192.168.8.228:3000`） | `NEW_API_TOKEN` |

Codex 固定走 **New-API**（直接使用其 `responses` 接口，容器内不再做协议转换）；未设置 `NEW_API_TOKEN` 时跳过 Codex 配置。opencode 两个都接入（默认走 New-API 网关）。

> 网关当前可用 `deepseek-v4-flash`、`deepseek-v4.1-flash` 与 `kimi-k3`（上游为
> `moonshotai/Kimi-K3`）；`kimi-k3` 的文本与图片输入都已实测可用。

## multica

`pixi global` 安装。容器启动时若设置了 `MULTICA_TOKEN`，自动执行：

```bash
multica config set server_url https://api.multica.ai
multica config set app_url https://multica.ai
multica login --token "$MULTICA_TOKEN"
multica daemon start
```

## opencode

启动时写入两份配置：

- `~/.local/share/opencode/auth.json`：写入所有已提供的 provider key（`deepseek`、`newapi`）。
- `~/.config/opencode/opencode.json`：注册自定义 provider `newapi`（`@ai-sdk/openai-compatible`，`baseURL = $NEW_API_BASE_URL/v1`），并设默认模型 `newapi/deepseek-v4-flash`（New-API 网关下的 deepseek）。该 provider 下注册了 `deepseek-v4-flash`、`deepseek-v4.1-flash` 与 `kimi-k3`；`deepseek-v4.1-flash` 用 `"modalities": { "input": ["text","image"] }` 显式声明图片输入能力（opencode 的图片能力只看 `modalities.input`，`attachment: true` 只会打开 `capabilities.attachment`，不会打开 `capabilities.input.image`，两者实测互不替代）。

默认模型 `newapi/deepseek-v4-flash` 走 New-API 网关；想切回 DeepSeek 官方时：

```bash
opencode --model deepseek/deepseek-v4-flash
opencode --model newapi/deepseek-v4.1-flash
opencode --model newapi/kimi-k3
```

或在交互会话里用 `/models` 切换。

## Codex CLI

启动时（`setup_codex_official`）生成：

- `~/.codex/config.toml`：

  ```toml
  model = "deepseek-v4-flash"
  model_provider = "newapi"
  preferred_auth_method = "apikey"
  forced_login_method = "api"
  model_reasoning_effort = "high"
  model_catalog_json = "~/.codex/models.json"
  web_search = "disabled"            # 网关只接受 function 工具
  [model_providers.newapi]
  base_url = "http://192.168.8.228:3000/v1"   # $NEW_API_BASE_URL 自动补 /v1
  wire_api = "responses"
  ```

- `~/.codex/models.json`：模型目录，含 `deepseek-v4-flash`、`deepseek-v4.1-flash` 与 `kimi-k3`（都带 `base_instructions`，兼容 Codex CLI >= 0.144.0）。三个模型都通过 `input_modalities = ["text", "image"]` 显式声明支持图片输入（`kimi-k3` 已实测能看图）。
- 项目 `/home/ubuntu` 默认标记为 `trust_level = "trusted"`。

用法：

```bash
codex                             # 在任意项目目录直接使用（默认 deepseek-v4-flash）
codex -m deepseek-v4.1-flash      # 换用网关上的 deepseek-v4.1-flash
codex -m kimi-k3                  # 换用 Kimi K3
codex -i screenshot.png           # deepseek 两个模型都声明了图片输入能力
```

Codex 默认经容器内的 **CLIProxyAPI 桥接**连接上游：

```
codex ──responses──> 127.0.0.1:8317 (CLIProxyAPI) ──chat/completions──> 上游
```

桥接把 responses 协议整体转成 chat/completions，天然不会出现 `custom_tool_call`
这类上游不认的 item；模型映射启动时从 `$NEW_API_BASE_URL/v1/models` 动态生成，
端点失败回退内置默认列表。桥接未启用/未就绪时自动回退直连上游。原因、开关与
回滚见 [Codex 长会话稳定性](codex-cliproxy-bridge.md#codex-长会话稳定性)。

Codex 只支持 `responses` 协议，所以未配置 `NEW_API_TOKEN` 时不会生成 Codex 配置；
DeepSeek 官方（只有 `chat/completions`）仍可供 opencode 使用。
