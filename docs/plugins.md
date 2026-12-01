# 插件

Codex CLI 的基础配置见 [Agent 与 API 接入](agents-and-api.md#codex-cli)。

## ponytail（仅 Codex，默认关闭）

[ponytail](https://github.com/DietrichGebert/ponytail) 是一个“lazy senior dev”规则集（MIT）：写代码前逐级判断（YAGNI → 复用已有代码 → 标准库 → 平台原生能力 → 已装依赖 → 一行代码 → 最后才写最小实现）。

- 只给 **Codex** 安装，其他 agent（opencode / Reasonix 等）不安装、不启用，也不写全局规则文件。
- 安装方式：`setup_ponytail` 通过 `codex plugin marketplace add /opt/ponytail` + `codex plugin add ponytail@ponytail`（本地路径 marketplace，完全离线、版本固定）。
- **默认级别 `off`**：`~/.config/ponytail/config.json` 的 `defaultMode` 为 `off`，不注入任何规则。

在命令行临时开启（只影响本次会话）：

```bash
PONYTAIL_DEFAULT_MODE=full codex     # full 级别
PONYTAIL_DEFAULT_MODE=ultra codex    # 更激进
PONYTAIL_DEFAULT_MODE=lite codex     # 更宽松
codex                                # 默认：off
```

取值 `lite` / `full` / `ultra` / `off`。想改容器默认级别：改 `~/.config/ponytail/config.json` 的 `defaultMode`，或在 `.env` 里设 `PONYTAIL_DEFAULT_MODE=full`。

**hooks 信任**：Codex 默认要求交互式 `/hooks` 确认插件 hooks，容器里无法交互，因此 `setup_ponytail` 装好插件后会调用 `scripts/codex-trust-plugin-hooks.mjs`：查询本地 app-server 的 `hooks/list`，把每个 ponytail hook 的 `trusted_hash` 写入 `~/.codex/config.toml` 的 `[hooks.state."<key>"]`（等价于在 `/hooks` 里选 “Trust all and continue”）。因此 `PONYTAIL_DEFAULT_MODE=full codex` 可直接每轮自动注入规则。

> 该 hash 是 hook 定义的内容哈希（事件、matcher、命令模板、timeout、statusMessage 等），插件或 Codex 版本变化时会变。脚本每次启动现算现写，所以始终匹配；若该步骤失败（打印 WARNING），仍可手动 `/hooks`，或临时用 `codex --dangerously-bypass-hook-trust` 绕过。

会话内可用 ponytail 的 skills：`@ponytail`（ruleset）、`@ponytail-review`、`@ponytail-audit`、`@ponytail-debt`、`@ponytail-gain`、`@ponytail-help`。

> 想在项目内以“指令式”方式使用 ponytail（不装插件），把 `/opt/ponytail/AGENTS.md` 复制到项目根即可。Multica workspace 内由平台注入自己的 `AGENTS.md`，容器不会改动它。
