# multica-opencode-runtime

一个开箱即用的 Multica Runtime 容器：预装 [multica](https://multica.ai/docs)、[opencode](https://opencode.ai)、Codex CLI、DeepSeek Harness（DSH）等 agent，并内置 New-API / DeepSeek 的接入。构建后填入 `.env` 即可启动一个可用的运行时容器。

## 预装内容

基础镜像为 `ghcr.io/prefix-dev/pixi:0.76.1-noble-cuda-13.0.0`（Ubuntu Noble + CUDA 13.0.0）。完整版本/安装方式表格见 [内置组件](docs/builtin-components.md)。

- **基础环境**：pixi 0.76.1、Node.js v22.23.2、npm 10.9.8、pnpm 12.4.1
- **Multica Runtime**：multica 0.13.0、Multica DSH runtime 0.2.0-private.2
- **Agent CLI**：opencode 1.18.30、Codex CLI 0.154.0、DeepSeek Harness（dsh）0.2.2-rc.5
- **协议桥接**：CLIProxyAPI 7.2.146（Codex responses → chat/completions）
- **开发工具**：gh 2.45.0、gt 2.0.0、docker CLI 29.1.3、docker compose 2.40.3、curl / git / sudo / xz-utils
- **浏览器与显示**：Google Chrome（最新 stable）、ego-browser v0.2.0、Xvfb
- **字体与本地化**：fontconfig、fonts-noto-cjk、fonts-noto-color-emoji（CJK 与彩色 emoji）
- **Codex 插件**：ponytail v4.9.0（默认关闭）

其它特性：支持 NVIDIA GPU 与 DRI 设备；`ubuntu` 用户免密 sudo 并可直接操作宿主机 Docker。

## 文档

- [构建、启动与首次配置](docs/getting-started.md) — docker compose 构建启动、`.env` 变量、GitHub/Gitea 认证、仓库脚本测试
- [内置组件](docs/builtin-components.md) — 完整组件版本/安装方式表格与环境特性
- [Agent 与 API 接入](docs/agents-and-api.md) — API 提供方、multica / opencode / Codex CLI 配置与用法
- [CLIProxyAPI 桥接与 Codex 长会话稳定性](docs/codex-cliproxy-bridge.md) — 桥接原理、回滚、变量与排查
- [DeepSeek Harness（DSH）](docs/deepseek-harness.md) — dsh CLI、Multica DSH runtime、模型与验收
- [插件](docs/plugins.md) — ponytail 规则集与 hooks 信任
- [浏览器（ego-browser）](docs/browser.md) — headed Chrome + Xvfb 共享浏览器
- [运维](docs/operations.md) — 数据持久化、pixi 缓存清理、容器内 Docker、重置容器、同时多运行时

## 致谢

本项目早期把 [Reasonix](https://github.com/esengine/DeepSeek-Reasonix) 作为运行时 agent 之一，其 ACP 接入、多 provider 配置与沙箱实践为容器的多 agent 集成提供了重要参考。Reasonix 已不再更新，因此现在从镜像中移除；感谢其作者与社区的工作。
