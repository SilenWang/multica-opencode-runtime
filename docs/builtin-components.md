# 内置组件

基础镜像为 `ghcr.io/prefix-dev/pixi:0.76.1-noble-cuda-13.0.0`（Ubuntu Noble + CUDA 13.0.0），已预装 pixi。容器内软件如下（`Dockerfile` 未固定版本的会在构建时取最新，括号内为当前镜像的实测版本）

「安装方式」列描述的是镜像构建过程，用户无需在容器内手动执行。

| 组件 | 版本 | 安装方式 | 说明 |
| --- | --- | --- | --- |
| pixi | 0.76.1 | 基础镜像 | 包/环境管理器；multica、opencode 通过 `pixi global` 安装 |
| Node.js | v22.23.2 | 官方 tarball 解压到 `/usr/local` | 供 npm 全局工具、ponytail 的 hooks 使用 |
| npm | 10.9.8 | 随 Node | registry 设为 `registry.npmmirror.com`，`@tencent-ai` 走腾讯镜像，`@openai` 走官方 registry（平台二进制是 optional dependency，镜像源同步滞后时会被静默跳过，见 SIL-1066） |
| pnpm | 12.4.1 | `npm -g` | |
| multica | 0.13.0 | `pixi global`（channel `https://prefix.dev/sylens`，固定版本） | Runtime 本体：自动登录并启动 daemon；固定为本次验证版本（0.11.1 二进制同样含 `MULTICA_DSH_*` 等 DSH 符号） |
| opencode | 1.18.30 | `pixi global`（同上 channel） | |
| Codex CLI | 0.154.0 | `npm -g @openai/codex` | |
| CLIProxyAPI | 7.2.146 | GitHub Release 固定版本 + SHA256 校验 → `/usr/local/bin/cliproxyapi` | Codex responses → chat/completions 协议桥接 |
| Reasonix | 最新 | `npm -g reasonix` | 容器内 bash 沙箱依赖 `bubblewrap`（见 [Reasonix](agents-and-api.md#reasonix) 章节） |
| DSH (DeepSeek Harness) | 0.2.2-rc.5 | `npm -g @deepseek-ai/dsh`（固定版本） | dsh CLI；daemon 把它注册成 provider 为 `dsh` 的 runtime（见 [DSH](deepseek-harness.md#deepseek-harnessdsh) 章节） |
| Multica DSH runtime | 0.2.0-private.2 | 从 fork 提交构建 → `~/.dsh/profiles/multica` | @multica-ai/dsh-runtime JSONL 桥接（含 DSH 0.2.2 兼容修复，SIL-1042） |
| gt (Gitea CLI) | 2.0.0 | dl.gitea.com 固定版本 + SHA256 校验，装到 `/usr/local/bin/gt` | Gitea 官方新一代命令行工具（取代 tea）；未预置登录，用 `gt auth login` 认证 |
| ponytail | v4.9.0 | `git clone --depth 1 --branch v4.9.0` → `/opt/ponytail` | 仅 Codex 的插件，默认关闭 |
| gh (GitHub CLI) | 2.45.0 | `apt` | 容器启动时检测登录（未登录不阻塞，可手动认证） |
| docker CLI | 29.1.3 | `apt docker.io` | 配合挂载的宿主机 docker socket |
| docker compose | 2.40.3 | `apt docker-compose-v2` | |
| Google Chrome | 最新 stable | `apt google-chrome-stable` | 无头浏览器二进制 |
| ego-browser | v0.2.0（ego-lite-linux，未打补丁） | `install-linux.sh` 构建后装到 `~/.local/bin` | agent 驱动浏览器的 CLI + host daemon（见 [浏览器](browser.md#浏览器ego-browser)） |
| curl / git / sudo / xz-utils | - | `apt` | |
| fontconfig / fonts-noto-cjk / fonts-noto-color-emoji | - | `apt` | CJK 字体与彩色 emoji（`fontconfig` 提供 `fc-cache`/`fc-list`/`fc-match`），另附 `scripts/fonts-noto-cjk-zh.conf` 补 `lang=zh` 映射；缺失时浏览器截图里的中文会渲染成方块 |

其它环境特性：

- 支持 GPU（NVIDIA GPU + DRI 设备）。
- `ubuntu` 用户拥有免密 sudo，且已加入镜像内的 `docker` 组。
- 容器内可直接调用宿主机 Docker（见 [容器内使用 Docker](operations.md#容器内使用-docker)）。
