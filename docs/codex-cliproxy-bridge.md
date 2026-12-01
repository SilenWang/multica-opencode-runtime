# CLIProxyAPI 桥接与 Codex 长会话稳定性

Codex 的基础接入配置见 [Agent 与 API 接入](agents-and-api.md#codex-cli)。

## Codex 长会话稳定性

移除 CLIProxyAPI 直连 New-API 后，长会话（尤其跨小时/跨天继续的 Codex 会话）会
偶发整轮失败，错误为：

```
input items may be messages, function calls, function call outputs and reasoning.
Item references need stored responses, which are not kept.
code: unsupported_input_item  (HTTP 400, url: $NEW_API_BASE_URL/v1/responses)
```

实测定位（SIL-1033）：

1. Codex 0.171 的 HTTP responses 请求**不发 `previous_response_id`**，每跳都回放
   全量历史（抓包：`store=false`、`previous_response_id` 缺失）。所以问题不是
   `previous_response_id` 复用，而是历史里的 **item 类型**。
2. `apply_patch` 在 `models.json` 里是 `"apply_patch_tool_type": "freeform"`，对应
   请求 tools 里的 `{"type":"custom","name":"apply_patch"}`；模型用它改文件后，
   历史中会出现 `custom_tool_call` / `custom_tool_call_output`。
3. New-API 的 responses 通道无状态（`store` 被改回 `false`，任何
   `previous_response_id` 都返回 `400 invalid response ID`），它把这两类 item 当成
   “item reference”，要求上游保存过对应 response。会话间隔过长、上游 channel
   切换或响应存储过期后无法解析，于是 400 `unsupported_input_item`；
   Codex 对该错误不降级重试（`will_retry=false`），任务直接失败。
4. 用失败会话 rollout 里的原始 `custom_tool_call` 回放可直接复现同样的 400；把同一
   item 改写成 `function_call` 后返回 200（item 级代理曾验证此路径，随本次回退删除）。
5. 同一错误也可能来自其它非白名单 item：Codex 的 `ResponseItem` 还包含
   `local_shell_call`、`compaction` / `context_compaction`（`remote_compaction_v2`
   压缩产物，只有加密内容，跨上游无法解密）、`web_search_call`、
   `image_generation_call`、`tool_search_*`、`additional_tools` 等。上游对这些
   未识别 item 统一回同一句 “Item references need stored responses”，所以不能只
   按错误文本区分来源（另一 vybio 工作区的报错即属此类）。
6. 对 `previous_response_id` / `item_reference` 的核查：Codex 0.171 的 HTTP 请求
   **两者都不发送**（抓包确认；源码里 `previous_response_id` 仅出现在 websocket
   分支，`item_reference` 不在 `ResponseItem` 枚举中）。但只要客户端/版本改成增量
   模式，这类引用就依赖服务端 stored response；New-API 侧 `store=false` 且
   `previous_response_id` 恒 400，因此代理必须能自行展开。

### 默认方案：CLIProxyAPI 桥接（本次恢复）

容器启动时 `setup_cliproxyapi` 在 `127.0.0.1:8317` 拉起 CLIProxyAPI，把 Codex 的
responses 请求翻译成 chat/completions 再转发上游：

- 协议层面就没有 `custom_tool_call` 这类 item，因此不会触发
  `unsupported_input_item`；网关侧的 `prune_objects` 匹配不到东西，可保留或清空。
- **模型映射不写死**：优先 `CLIPROXY_MODELS`；否则请求
  `$NEW_API_BASE_URL/v1/models` 动态生成；端点失败/空返回时回退内置默认
  （`scripts/cliproxy-models.mjs`，有单测，`pixi run test` 覆盖）。上游加/换模型只需**重启容器**，
  不用重建镜像。
- 上游优先级与直连一致：有 `NEW_API_TOKEN` 走 New-API，否则用 `DEEPSEEK_TOKEN`
  直连 DeepSeek 官方（桥接后 responses 也能用）。
- 注意：Codex 侧仍按 `~/.codex/models.json` 选择模型；动态发现只影响桥接的转发
  映射，新增模型要在 catalog 里补条目（上下文窗口/能力需人工确认）才能直接选用。

### 回滚

| 目标 | 做法 |
| --- | --- |
| 直连 + 网关 `prune_objects`（SIL-1033 中途方案） | `CLIPROXY_BRIDGE=off` 重启容器；网关参数覆盖保留 |
| 恢复桥接（默认） | 删除/置空 `CLIPROXY_BRIDGE`（默认 `auto`）并重启 |
| 完全无 400 且不跑桥接 | 直连 + 网关过滤（上一行）；该路径实测 400→200，但会丢 `apply_patch` 历史 |

### 变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `CLIPROXY_BRIDGE` | `auto` | `auto` 按上游决定 / `on` 强制 / `off` 禁用并直连（回滚） |
| `CLIPROXY_PORT` | `8317` | 桥接监听端口（仅 `127.0.0.1`） |
| `CLIPROXY_HOME` | `/home/ubuntu/.cli-proxy-api` | 配置、auth、日志、pid |
| `CLIPROXY_API_KEY` | 自动生成 | 桥接访问 key（持久化在 `$CLIPROXY_HOME/api_key`） |
| `CLIPROXY_MODELS` | 动态发现 / 内置默认 | `上游名:别名,...`；设置后不再自动发现 |

排查：

```bash
tail -f ~/.cli-proxy-api/logs/cliproxyapi.log   # 桥接自身
tail -f ~/.cli-proxy-api/logs/models.log        # 模型发现结果（discovered / fallback）
```

> 历史：`73d9f3b` 曾移除桥接改直连，之后出现 `unsupported_input_item`；按最终方向
> 本仓库恢复桥接，并回退了 item 级代理链（`27f8c2b` / `34e977d` / `de3102a`，A 组）。
> B 组（`gt`、`GH_TOKEN`、Reasonix/opencode 模型）与其它无关改动未处理。
> Codex CLI 在 Dockerfile 里仍未固定版本（构建时取 npm 最新），行为可能随版本变化。
