# Agent 与 API 接入

Codex 的协议桥接与长会话问题见 [CLIProxyAPI 桥接与 Codex 长会话稳定性](codex-cliproxy-bridge.md)。

## API 提供方

容器支持两个上游，可同时配置：

| 提供方 | 地址 | 凭证 |
| --- | --- | --- |
| DeepSeek 官方 | `https://api.deepseek.com` | `DEEPSEEK_TOKEN` |
| New-API 网关 | `NEW_API_BASE_URL`（默认 `http://192.168.8.228:3000`） | `NEW_API_TOKEN` |

Codex 固定走 **New-API**（直接使用其 `responses` 接口，容器内不再做协议转换）；未设置 `NEW_API_TOKEN` 时跳过 Codex 配置。Reasonix 两个都接入，opencode 默认用 DeepSeek 官方、同时也可选 New-API。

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
DeepSeek 官方（只有 `chat/completions`）仍可供 Reasonix / opencode 使用。

## Reasonix

启动时（`setup_reasonix`）写入：

- `~/.reasonix/.env`：`DEEPSEEK_API_KEY`、`NEW_API_KEY`。
- `~/.reasonix/config.toml`：

  ```toml
  default_model = "newapi/deepseek-v4-flash"
  language = "zh"

  [[providers]]                # deepseek 官方
  name = "deepseek"
  base_url = "https://api.deepseek.com"
  models = ["deepseek-v4-flash"]

  [[providers]]                # newapi 网关
  name = "newapi"
  base_url = "$NEW_API_BASE_URL/v1"
  models = ["deepseek-v4-flash", "deepseek-v4.1-flash", "qwen3.8-flash", "kimi-k3"]

  # 显式声明图片输入能力（new-api 的 /v1/models 不带 input_modalities，
  # 不声明就只会被判为 unknown，图片会走 vision_model/OCR 兜底）
  [providers.model_overrides."deepseek-v4.1-flash"]
  vision = true
  ```

用法：

```bash
reasonix                                   # 交互会话
reasonix run "帮我改个 bug"                # 无界面执行
reasonix run --model newapi "..."          # 切到 New-API
reasonix run --model newapi/deepseek-v4.1-flash "..."   # 指定新模型
reasonix run --model newapi/kimi-k3 "..."                # 指定 Kimi K3
reasonix run --model deepseek "..."        # 切到 DeepSeek 官方
```

> `model_overrides` 是 Reasonix 的 per-model 能力覆盖，优先级高于它的自动探测
> （精选预设 / 本地目录 / 在线缓存）。模型 ID 里带 `.`，TOML 点号路径必须写成
> `[providers.model_overrides."deepseek-v4.1-flash"]`，不加引号会被拆成
> `deepseek-v4` 与 `1-flash` 两层。新版 reasonix 2.x 也认 provider 级的
> `vision_models` 字段，模板里两处都写，兼容新旧版本。详见 Reasonix 的
> `docs/MODEL_CAPABILITIES.md`。

可选：`REASONIX_DEFAULT_MODEL` 覆盖默认模型（有 `NEW_API_TOKEN` 时默认 `newapi/deepseek-v4-flash`，否则回退 `deepseek/deepseek-v4-flash`）。

> **bash 沙箱（已启用）**：Reasonix **1.38.8 起权限 preset（read-only / workspace-write）
> 接管 bash 沙箱**，ACP 新会话的 preset 是 `workspace-write`，reasonix 会用
> **bubblewrap** 把每条 bash 关进沙箱；`[sandbox] bash = "off"` 在该版本起不再生效
> （`[desktop] default_tool_approval_mode` / `[bot] tool_approval_mode` 也不作用于 ACP，
> 实测无效）。若容器里 bwrap 起不来，preset 会 **fail closed**，任何 bash 调用都拿不到
> shell。
>
> 因此本容器把沙箱真正跑起来：
> - `Dockerfile` 安装 `bubblewrap`；
> - `docker-compose.yml` 放开 `security_opt: [seccomp=unconfined, apparmor=unconfined]`
>   并 `cap_add: [SYS_ADMIN]` —— Docker 默认 seccomp 拦 `unshare`/`clone(CLONE_NEW*)`、
>   默认 AppArmor 拦 `mount`，缺这三项 bwrap 会报 `Creating new namespace failed` /
>   `Failed to make / slave`。
>
> 这样 reasonix 跟随最新版本，同时保留自身的 bash 沙箱（容器边界 + bwrap 双层）。
> 注意这三项放宽了容器的 seccomp/AppArmor 并多给了 `SYS_ADMIN`；若不需要沙箱，可去掉
> 它们并改用其它方式（如把会话切到 Full access）。
> 若只想快速恢复而暂不改 compose，也可降级到 `reasonix@1.38.7` 并设
> `[sandbox] bash = "off"`（该版本仍认这个设置）。
