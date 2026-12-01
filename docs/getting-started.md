# 构建、启动与首次配置

预装组件清单见 [内置组件](builtin-components.md)。

## 构建与启动

```bash
docker-compose build
docker-compose up -d
```

## 首次配置

按 `.env.example` 填写 `.env`。关键变量：

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `MULTICA_TOKEN` | 是 | 在 Multica 工作区的 `API TOKEN` 中生成。容器启动后自动登录（server 固定为 `https://api.multica.ai`）并启动 daemon |
| `CONTAINER_NAME` | 是 | 运行时容器名 |
| `DEEPSEEK_TOKEN` | 二选一 | DeepSeek 官方 API key |
| `NEW_API_TOKEN` | 二选一 | New-API 网关 key（优先使用） |
| `NEW_API_BASE_URL` | 否 | New-API 地址，默认 `http://192.168.8.228:3000` |
| `DOCKER_HOST_GID` | 否 | 宿主机 docker 组 GID，默认 `999`（见 [容器内使用 Docker](operations.md#容器内使用-docker)） |

- multica 使用 token 登录：`MULTICA_TOKEN` 与运行时编码绑定，手动生成并保存有助于恢复运行时容器。
- GitHub 未登录不会影响容器启动：容器会正常保持运行。进入容器后执行 `BROWSER=false gh auth login` 完成认证（或在 `.env` 里设置 `GH_TOKEN` / `GITHUB_TOKEN`，启动时自动登录）。认证后权限与 GitHub 网页端一致，无需额外配置私有仓库/组织权限。
  - 推荐用 **PAT**（`GH_TOKEN`，classic scopes：`repo, read:org, gist, workflow`）。容器启动时会把它写进 `~/.config/gh/hosts.yml` 并执行 `gh auth setup-git`，因为只放在 env 里不够：
    - Codex 的每任务 `codex-home/config.toml` 带一段 multica-managed `[shell_environment_policy]`，其 `include_only` 白名单不含 `GH_TOKEN`/`GITHUB_TOKEN`，Codex 的 shell 里 `gh` 会完全没凭据（报 `To get started with GitHub CLI`）；
    - `git` 不读 `GH_TOKEN`，没有 credential helper 时 `git push` 报 `could not read Username for github.com`。
    - `hosts.yml` 是文件，不受 agent shell 的 env 白名单影响，`gh` 和 `git`（经 helper）都能用。
  - 为什么要带 `BROWSER=false`：镜像里预装了 headed Chrome + Xvfb，`gh` 检测到浏览器可打开时会尝试自己拉起浏览器，设备验证码看不到（日志里也刷不出来）。关掉浏览器后 `gh` 会把 one-time code 直接打印在终端里，按提示粘贴到 `https://github.com/login/device` 即可。
- Gitea 同理：`gt` 已预装（`gt --version`），但没有任何站点凭证。进入容器后执行 `gt auth login --host https://your.gitea.example --token <token>`（凭证写入 `~/.config/gt/config.yaml`）即可使用 `gt repo list`、`gt issue list`、`gt pr create` 等命令。

## 仓库脚本测试（pixi）

本仓库的脚本测试统一通过 pixi 执行：

```bash
pixi run test
```

`pixi.toml` 中的 `test` task 定义为 `node --test scripts/test-*.mjs`。镜像内部的运行时依赖仍由 `Dockerfile` 管理，不在 `pixi.toml` 中声明；容器内的 `codex`、`reasonix`、`dsh`、`multica` 等命令是镜像预装的 CLI，直接运行即可。
