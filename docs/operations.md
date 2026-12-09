# 运维：数据持久化、容器内 Docker、重置与多运行时

## 数据持久化

compose 配置中设置了四项映射：

- 保留 agent 的 workspace 文件以及 multica 运行时设备信息：
  - 工作空间数据：`./data/multica_workspaces` → 容器 `/home/ubuntu/multica_workspaces`
  - 运行时认证信息：`./data/multica_daemon` → 容器 `/home/ubuntu/.multica`
- pixi 包缓存，避免长期使用时全部堆在容器可写层：
  - 缓存目录：`./data/pixi_cache` → 容器 `/home/ubuntu/.cache/pixi`（镜像内设置 `PIXI_CACHE_DIR`）
- opencode 认证文件，避免每次手动配置：
  - 认证信息：`~/.local/share/opencode/auth.json` → 容器内对应位置

## 容器内使用 Docker

compose 将宿主机 Docker socket（`/var/run/docker.sock`）挂载进运行时容器，并在镜像内预装 docker CLI（`docker.io`）与 `docker compose` 插件。

为了让容器内的 `ubuntu` 用户可以直接操作 docker：

- Dockerfile 中已把 `ubuntu` 用户加入镜像内的 `docker` 组。
- compose 通过 `group_add` 把宿主机 docker 组的 GID（`DOCKER_HOST_GID`，默认 `999`）注入容器进程，使容器内所有进程（包括 multica daemon 派生的 agent 进程）都能访问宿主机 docker socket。

首次配置时请确认 `.env` 中的 `DOCKER_HOST_GID` 与宿主机一致，在宿主机上执行以下命令获取真实值：

```bash
stat -c %g /var/run/docker.sock
```

配置正确后，容器内 agent 可直接执行 `docker run`、`docker build`、`docker compose up` 等命令创建和管理容器，无需 sudo。

> 注意：容器内创建的容器是宿主机上的同级容器，并非真正的嵌套运行时。如果宿主机没有 Docker 运行环境，需要先安装 Docker。

## 重置容器

遇到 agent 将容器内软件损坏，或发生意外情况需要重置容器的情况，保持配置不变，执行：

```bash
docker compose down -v && docker compose up -d
```

> 绑定挂载（`./data/*`）不随 `down -v` 删除，workspace、运行时认证与 pixi 缓存都会保留。

## 清理 pixi 缓存

pixi 的下载/包缓存已经挂载到宿主机，容器重建不会丢，也不会继续占用容器可写层。缓存只是加速下次安装，可以随时清空：

```bash
du -sh ./data/pixi_cache          # 查看当前占用
docker compose down               # 先停容器，避免和正在跑的 pixi 操作竞争
rm -rf ./data/pixi_cache/*        # 清空缓存内容（保留目录本身）
docker compose up -d
```

不要在容器运行中删除缓存文件；如果只是担心磁盘占用，定期执行上面的清理即可。目录本身不要删除，否则 Docker 重新创建绑定时可能归 root 所有。

## 同时多运行时

在不同目录克隆本项目，配置 `.env` 使用不同的 `CONTAINER_NAME`，然后进行首次配置启动，即可在单机上开启不同的运行时。
