#!/bin/bash
# 遇到错误立即停止运行
set -e

# 0. 虚拟显示（方案 A：headed Chrome）
#
# 容器没有真实显示器，ego-browser 的 host 默认以 headed 模式启动 Chrome，需要
# DISPLAY。这里用 Xvfb 提供一个虚拟 X11 屏幕：headed Chrome 就是真实浏览器，
# UA / 渲染 / 语言环境都正常，不需要给上游 ego-lite-linux 打任何补丁。
# 外部已经提供可用显示时直接复用；启动失败只告警，可在 .env 设 EGO_HEADLESS=1
# 走无头降级（无头模式不需要 DISPLAY）。
setup_xvfb() {
    local display="${DISPLAY:-:99}"
    local num="${display#:}"
    num="${num%%.*}"

    if [ -n "${num}" ] && [ -S "/tmp/.X11-unix/X${num}" ]; then
        echo "X display ${display} 已存在，复用。"
        export DISPLAY="${display}"
        return 0
    fi

    if ! command -v Xvfb > /dev/null 2>&1; then
        echo "WARNING: Xvfb 未安装，Chrome 无法以 headed 模式启动；可设 EGO_HEADLESS=1 降级。"
        return 0
    fi

    echo "启动 Xvfb ${display} (${XVFB_SCREEN:-1920x1080x24})..."
    Xvfb "${display}" -screen 0 "${XVFB_SCREEN:-1920x1080x24}" -nolisten tcp > /tmp/xvfb.log 2>&1 &
    local pid=$!
    local i
    for i in $(seq 1 50); do
        if [ -S "/tmp/.X11-unix/X${num}" ]; then
            export DISPLAY="${display}"
            echo "Xvfb 已就绪：DISPLAY=${display} (pid ${pid}, log /tmp/xvfb.log)"
            return 0
        fi
        if ! kill -0 "${pid}" 2> /dev/null; then
            break
        fi
        sleep 0.1
    done

    echo "WARNING: Xvfb 启动失败（详见 /tmp/xvfb.log）；可设 EGO_HEADLESS=1 降级。" >&2
    return 0
}

# 1. 配置 Reasonix（DEEPSEEK_API_KEY + NEW_API_KEY 写入 ~/.reasonix/.env + config.toml）
setup_reasonix() {
    if [ -z "${DEEPSEEK_TOKEN:-}" ] && [ -z "${NEW_API_TOKEN:-}" ]; then
        echo "WARNING: Neither DEEPSEEK_TOKEN nor NEW_API_TOKEN set. Reasonix setup skipped."
        return
    fi

    echo "Configuring Reasonix (DeepSeek official + New-API)..."
    mkdir -p /home/ubuntu/.reasonix

    # 默认模型：有 NEW_API_TOKEN 时用 New-API 网关下的 deepseek，否则回退 DeepSeek
    # 官方。这样默认链路不依赖 DEEPSEEK_TOKEN 是否有效（它对官方直连是硬依赖）。
    local reasonix_default_model="${REASONIX_DEFAULT_MODEL:-}"
    if [ -z "${reasonix_default_model}" ]; then
        if [ -n "${NEW_API_TOKEN:-}" ]; then
            reasonix_default_model="newapi/deepseek-v4-flash"
        else
            reasonix_default_model="deepseek/deepseek-v4-flash"
        fi
    fi

    # 全局密钥文件 <Reasonix home>/.env，provider 通过 api_key_env 引用
    cat > /home/ubuntu/.reasonix/.env << REASONIX_ENV
DEEPSEEK_API_KEY=${DEEPSEEK_TOKEN}
NEW_API_KEY=${NEW_API_TOKEN}
REASONIX_ENV

    # 用户级 config.toml（~/.reasonix/config.toml），接入 DeepSeek 官方 + New-API
    cat > /home/ubuntu/.reasonix/config.toml << REASONIX_CONFIG
config_version = 1
default_model = "${reasonix_default_model}"
language = "zh"

# 不再覆盖 [sandbox]：容器已是隔离边界，容器内 reasonix 无需再套沙箱。reasonix
# 1.38.8 起权限 preset 接管 bash 沙箱，ACP 会话默认 workspace-write 且没有用户级
# 默认设置；由 /opt/reasonix-acp-full-access.mjs（daemon 经 MULTICA_REASONIX_PATH
# 选用）在会话建立时补发 tool_approval=danger-full-access，详见 Dockerfile。

[[providers]]
name        = "deepseek"
kind        = "openai"
base_url    = "https://api.deepseek.com"
models      = ["deepseek-v4-flash"]
default     = "deepseek-v4-flash"
api_key_env = "DEEPSEEK_API_KEY"

[[providers]]
name        = "newapi"
kind        = "openai"
base_url    = "${NEW_API_BASE_URL:-http://192.168.8.228:3000}/v1"
models      = ["deepseek-v4-flash", "deepseek-v4.1-flash", "qwen3.8-flash", "kimi-k3"]
api_key_env = "NEW_API_KEY"
# Reasonix 2.x 的 provider 级图片能力声明；旧版 reasonix 不认这个字段，
# 继续用下面的 model_overrides（两处都写，兼容两代）。
vision_models = ["deepseek-v4.1-flash", "kimi-k3"]

# 显式声明支持图片输入。new-api 的 /v1/models 不返回 input_modalities，
# Reasonix 只能把模型判为 unknown，图片会走 vision_model/OCR 兜底而不是原生
# 多模态；model_overrides 是 Reasonix 的 per-model 能力覆盖，优先级高于自动
# 探测与缓存（见 Reasonix docs/MODEL_CAPABILITIES.md）。
# 模型 ID 里含 "."，TOML 点号路径必须加引号，否则会被拆成 deepseek-v4 与 1-flash。
[providers.model_overrides."deepseek-v4.1-flash"]
vision = true

[providers.model_overrides."kimi-k3"]
vision = true
REASONIX_CONFIG

    chmod 600 /home/ubuntu/.reasonix/.env /home/ubuntu/.reasonix/config.toml 2>/dev/null || true
    echo "Reasonix integration ready (providers: deepseek + newapi, default_model: ${reasonix_default_model})."
}

# 1.1 配置 DSH（DeepSeek Harness）
#
# Multica 的 daemon 只把 PATH 上能解析到的 agent CLI 注册成 runtime（SIL-1042 的结论；
# 桌面版就是因为 dsh 不在 PATH 而完全没被探测到）。镜像里已把 dsh 装到 /usr/local/bin，
# 这里再把 Multica 侧需要的东西准备好：
#   - `multica` profile 里的 @multica-ai/dsh-runtime 桥接（镜像构建时已装，丢了就自愈）；
#   - 网关凭据写入 ~/.dsh/.env（DSH 凭据查找链的一层，权限 600，不进配置文件）；
#   - `llm-pi-ai` 的 new-api 路由与模型清单，启动时从 /v1/models 动态生成；
#   - 默认模型通过 MULTICA_DSH_MODEL 交给 daemon（Multica 侧设置）。
#
# DSH 的 `multica` 是独立 profile，不继承桌面版的配置；模型必须显式列在 profile 的
# cordis.patch.yml 里，否则 Multica 里只能看到 DeepSeek 官方模型（SIL-1042 的第二个坑）。
setup_dsh() {
    local profile="${DSH_PROFILE:-multica}"
    local dsh_home="${DSH_HOME:-/home/ubuntu/.dsh}"
    local bundle_dir="/opt/dsh-bundles"
    local patch="$dsh_home/profiles/$profile/cordis.patch.yml"
    local default_model_file="$dsh_home/.default-model"

    if ! command -v dsh > /dev/null 2>&1; then
        echo "WARNING: dsh 未安装，跳过 DSH 配置。"
        return 0
    fi

    mkdir -p "$dsh_home"

    # 1) Multica runtime bundle：镜像里已装进 ~/.dsh/profiles/multica；如果 ~/.dsh 被
    #    挂载覆盖或清理，用随镜像打包的 tarball 重装。还失败就把 bundle 交给 daemon，
    #    让 Multica 自己安装（MULTICA_DSH_PROFILE_BUNDLE）。
    if [ ! -e "$dsh_home/profiles/$profile/node_modules/@multica-ai/dsh-runtime/package.json" ]; then
        local bundle
        bundle="$(ls -1 "$bundle_dir"/*.tgz 2> /dev/null | head -1)"
        if [ -n "$bundle" ]; then
            echo "DSH profile $profile 缺少 Multica runtime bundle，安装 $bundle ..."
            if ! dsh plugin --profile "$profile" add "$bundle" > /dev/null 2>&1; then
                echo "WARNING: DSH runtime bundle 安装失败；改由 daemon 自动安装。"
                export MULTICA_DSH_PROFILE_BUNDLE="$bundle"
                return 0
            fi
        else
            echo "WARNING: 未找到 DSH runtime bundle（$bundle_dir/*.tgz），跳过 DSH 配置。"
            return 0
        fi
    fi

    # 2) 凭据：DSH 的查找顺序是 ~/.dsh/.credentials.yaml > 启动环境 > 项目 .env >
    #    ~/.dsh/.env。用 home .env 而不是把 key 写进 cordis.patch.yml（配置会被日志/
    #    审计看到），也不依赖 daemon 进程 env（daemon 重启后仍可用）。
    if [ -n "${DEEPSEEK_TOKEN:-}" ] || [ -n "${NEW_API_TOKEN:-}" ]; then
        local old_umask
        old_umask="$(umask)"
        umask 077
        {
            if [ -n "${DEEPSEEK_TOKEN:-}" ]; then
                printf 'DEEPSEEK_API_KEY=%s\n' "$DEEPSEEK_TOKEN"
            fi
            if [ -n "${NEW_API_TOKEN:-}" ]; then
                printf 'NEW_API_API_KEY=%s\n' "$NEW_API_TOKEN"
            fi
            :
        } > "$dsh_home/.env"
        umask "$old_umask"
        chmod 600 "$dsh_home/.env" 2> /dev/null || true
    fi

    # 3) new-api 路由的模型清单。模型不写死：优先 DSH_MODELS，其次网关 /v1/models，
    #    端点不可用时回退脚本内置列表（与 README 的 New-API 模型一致）。
    if [ -n "${NEW_API_TOKEN:-}" ]; then
        local patch_tmp="$patch.tmp"
        local -a model_args=(
            --base-url "${NEW_API_BASE_URL:-http://192.168.8.228:3000}"
            --token "$NEW_API_TOKEN"
            --fallback "deepseek-v4-flash,deepseek-v4.1-flash,qwen3.8-flash-next,kimi-k3"
            --default-out "$default_model_file"
        )
        if [ -n "${DSH_MODELS:-}" ]; then
            model_args+=(--models "$DSH_MODELS")
        fi
        if node /dsh-models.mjs "${model_args[@]}" > "$patch_tmp"; then
            mv "$patch_tmp" "$patch"
            echo "DSH new-api 模型清单已写入 $patch。"
        else
            rm -f "$patch_tmp"
            echo "WARNING: 生成 DSH 模型清单失败，保留现有 $patch。"
        fi
    fi

    # 4) Multica 侧默认模型：DSH_MODEL 显式优先，否则用 new-api 清单里的第一个模型。
    #    daemon 读取 MULTICA_DSH_MODEL 作为该 runtime 的默认模型（路由限定 id）。
    if [ -n "${DSH_DEFAULT_MODEL:-}" ]; then
        export MULTICA_DSH_MODEL="$DSH_DEFAULT_MODEL"
    elif [ -r "$default_model_file" ]; then
        export MULTICA_DSH_MODEL="$(head -1 "$default_model_file")"
    fi

    # 5) 启动前自检：bundle 必须能加载并返回 protocol_version 1，否则 daemon 会跳过注册
    #    （"DSH Multica runtime profile speaks another protocol"）。
    if dsh --profile "$profile" --probe 2> /dev/null | grep -q '"protocol_version":1'; then
        echo "DSH multica profile 就绪（默认模型: ${MULTICA_DSH_MODEL:-DSH 内置默认}）。"
    else
        echo "WARNING: dsh --profile $profile --probe 未通过，Multica 可能不会注册 DSH runtime。"
        export MULTICA_DSH_PROFILE_BUNDLE="$(ls -1 "$bundle_dir"/*.tgz 2> /dev/null | head -1)"
    fi
}

setup_reasonix
setup_dsh

# 3. 写入 opencode auth.json（所有可用的 provider key）
echo "写入 opencode auth.json"
mkdir -p /home/ubuntu/.local/share/opencode
AUTH_JSON="{"
FIRST=true
if [ -n "$DEEPSEEK_TOKEN" ]; then
    if [ "$FIRST" = true ]; then FIRST=false; else AUTH_JSON+=", "; fi
    AUTH_JSON+="\"deepseek\": {\"type\": \"api\", \"key\": \"${DEEPSEEK_TOKEN}\"}"
fi
if [ -n "$NEW_API_TOKEN" ]; then
    if [ "$FIRST" = true ]; then FIRST=false; else AUTH_JSON+=", "; fi
    AUTH_JSON+="\"newapi\": {\"type\": \"api\", \"key\": \"${NEW_API_TOKEN}\"}"
fi
AUTH_JSON+="}"
echo "$AUTH_JSON" > /home/ubuntu/.local/share/opencode/auth.json

echo "写入 opencode.json (newapi 自定义 provider)"
if [ -n "$NEW_API_TOKEN" ]; then
    mkdir -p /home/ubuntu/.config/opencode
    cat > /home/ubuntu/.config/opencode/opencode.json <<OPENCODE_JSON
{
  "\$schema": "https://opencode.ai/config.json",
  "model": "newapi/deepseek-v4-flash",
  "provider": {
    "newapi": {
      "npm": "@ai-sdk/openai-compatible",
      "name": "New-API",
      "options": {
        "baseURL": "${NEW_API_BASE_URL:-http://192.168.8.228:3000}/v1",
        "apiKey": "${NEW_API_TOKEN}"
      },
      "models": {
        "deepseek-v4-flash": {
          "name": "DeepSeek V4 Flash (New-API)"
        },
        "deepseek-v4.1-flash": {
          "name": "DeepSeek V4.1 Flash (New-API)",
          "modalities": {
            "input": ["text", "image"],
            "output": ["text"]
          }
        },
        "kimi-k3": {
          "name": "Kimi K3 (New-API)",
          "modalities": {
            "input": ["text", "image"],
            "output": ["text"]
          }
        }
      }
    }
  }
}
OPENCODE_JSON
fi

# 4. CLIProxyAPI 桥接：Codex 的 responses → 上游 chat/completions 协议转换
#
# Codex 只支持 responses 协议；上游（new-api 或 DeepSeek 官方）的实际 responses
# 支持并不一致。桥接把 responses 请求翻译成 chat/completions 再转发，天然不会出现
# `custom_tool_call` 之类上游不认的 item（SIL-1033 的 unsupported_input_item 就属于
# 这类协议差异）。容器内曾于 73d9f3b 移除桥接、改直连；现按最终方向恢复。
#
# 模型映射不写死：启动时优先 `CLIPROXY_MODELS`，否则请求
# `$BRIDGE_BASE_URL/v1/models` 动态生成；端点失败/空返回时回退内置默认列表
# （scripts/cliproxy-models.mjs）。因此上游加/换模型只需重启容器，不用重建镜像。
#
# 开关 CLIPROXY_BRIDGE：
#   auto（默认）—— 上游为 newapi 时始终启用（其 responses 流式支持不完整）；
#                   其它上游探测 POST /v1/responses，明确不支持时才启用，
#                   探测不明（401/403/5xx/网络不通）保持既有直连行为
#   on  —— 无条件启用
#   off —— 禁用，保持直连（回滚到“直连 + 网关侧 prune_objects”方案）
CODEX_BRIDGE_URL=""
setup_cliproxyapi() {
    CLIPROXY_BRIDGE="${CLIPROXY_BRIDGE:-auto}"
    CLIPROXY_PORT="${CLIPROXY_PORT:-8317}"
    CLIPROXY_HOME="${CLIPROXY_HOME:-/home/ubuntu/.cli-proxy-api}"
    local cliproxy_bin="${CLIPROXY_BIN:-cliproxyapi}"
    local models_script="${CLIPROXY_MODELS_SCRIPT:-/cliproxy-models.mjs}"
    CODEX_BRIDGE_URL=""

    # Codex 的直连上游，与下面 setup_codex_official 的优先级保持一致
    if [ -n "${NEW_API_TOKEN:-}" ]; then
        BRIDGE_UPSTREAM="newapi"
        BRIDGE_BASE_URL="${NEW_API_BASE_URL:-http://192.168.8.228:3000}"
        BRIDGE_TOKEN="${NEW_API_TOKEN}"
    else
        BRIDGE_UPSTREAM="deepseek"
        BRIDGE_BASE_URL="https://api.deepseek.com"
        BRIDGE_TOKEN="${DEEPSEEK_TOKEN:-}"
    fi
    BRIDGE_MODELS_DEFAULT="deepseek-v4-flash,deepseek-v4.1-flash,qwen3.8-flash,kimi-k3"
    if [ "${BRIDGE_UPSTREAM}" = "deepseek" ]; then
        BRIDGE_MODELS_DEFAULT="deepseek-v4-flash"
    fi

    if [ "${CLIPROXY_BRIDGE}" = "off" ]; then
        echo "CLIProxyAPI bridge disabled (CLIPROXY_BRIDGE=off); Codex connects to ${BRIDGE_UPSTREAM} directly."
        return
    fi
    if [ -z "${BRIDGE_TOKEN}" ]; then
        echo "CLIProxyAPI bridge skipped: no token for upstream ${BRIDGE_UPSTREAM}."
        return
    fi
    if ! command -v "${cliproxy_bin}" > /dev/null 2>&1; then
        echo "WARNING: ${cliproxy_bin} not installed; Codex will connect to ${BRIDGE_UPSTREAM} directly."
        return
    fi

    if [ "${CLIPROXY_BRIDGE}" = "on" ]; then
        echo "CLIProxyAPI bridge forced on (CLIPROXY_BRIDGE=on) for upstream ${BRIDGE_UPSTREAM}."
    elif [ "${BRIDGE_UPSTREAM}" = "newapi" ]; then
        echo "Upstream newapi uses CLIProxyAPI bridge (its responses streaming is incomplete)."
    else
        # 其它上游（如 DeepSeek 官方）只在明确不支持 responses 时桥接，
        # 结论不明（401/403/5xx/网络不通）时保持既有直连行为。
        local probe_base="${BRIDGE_BASE_URL%/}"
        case "${probe_base}" in
            */v1) : ;;
            *) probe_base="${probe_base}/v1" ;;
        esac
        local probe_code
        probe_code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 \
            -X POST "${probe_base}/responses" \
            -H "Authorization: Bearer ${BRIDGE_TOKEN}" \
            -H 'content-type: application/json' \
            -d "{\"model\":\"$(printf '%s' "${BRIDGE_MODELS_DEFAULT}" | cut -d, -f1)\",\"input\":\"ping\",\"stream\":false}" \
            2>/dev/null) || true
        # 连不上时 curl 自身输出 000
        probe_code="${probe_code:-000}"
        case "${probe_code}" in
            404|405|501|400)
                echo "Upstream ${BRIDGE_UPSTREAM} does not serve /v1/responses (HTTP ${probe_code}); enabling CLIProxyAPI bridge." ;;
            *)
                echo "CLIProxyAPI bridge skipped: /v1/responses probe inconclusive (HTTP ${probe_code})."
                return ;;
        esac
    fi

    mkdir -p "${CLIPROXY_HOME}/auth" "${CLIPROXY_HOME}/logs"

    # 桥接自身的访问 key：外部给定优先，否则复用/生成一个（只监听 127.0.0.1）
    if [ -z "${CLIPROXY_API_KEY:-}" ]; then
        if [ -s "${CLIPROXY_HOME}/api_key" ]; then
            CLIPROXY_API_KEY=$(cat "${CLIPROXY_HOME}/api_key")
        else
            CLIPROXY_API_KEY="sk-$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
        fi
        printf '%s' "${CLIPROXY_API_KEY}" > "${CLIPROXY_HOME}/api_key"
    fi

    # 模型映射：CLIPROXY_MODELS 显式指定 > /v1/models 动态发现 > 内置默认。
    # 发现逻辑放在 scripts/cliproxy-models.mjs（可单测）；这里还保留 shell 兜底，
    # 即使 node/脚本缺失也能生成可用的默认映射。
    local models_yaml=""
    if command -v node > /dev/null 2>&1 && [ -f "${models_script}" ]; then
        models_yaml=$(node "${models_script}" \
            --upstream "${BRIDGE_UPSTREAM}" \
            --base-url "${BRIDGE_BASE_URL}" \
            --token "${BRIDGE_TOKEN}" \
            --fallback "${BRIDGE_MODELS_DEFAULT}" \
            --models "${CLIPROXY_MODELS:-}" 2>> "${CLIPROXY_HOME}/logs/models.log") || models_yaml=""
    fi
    if [ -z "${models_yaml}" ]; then
        echo "WARNING: CLIProxyAPI model discovery unavailable; falling back to ${BRIDGE_MODELS_DEFAULT}."
        local entry
        for entry in $(printf '%s' "${CLIPROXY_MODELS:-${BRIDGE_MODELS_DEFAULT}}" | tr ',' ' '); do
            local m_name="${entry%%:*}" m_alias="${entry##*:}"
            models_yaml="${models_yaml}      - name: \"${m_name}\"
        alias: \"${m_alias}\"
"
        done
    fi
    local model_count
    model_count=$(printf '%s' "${models_yaml}" | grep -c 'name:' || true)

    cat > "${CLIPROXY_HOME}/config.yaml" << CLIPROXY_CONFIG
# 由 entrypoint.sh 生成，请勿手工编辑（容器重启即覆盖）
host: "127.0.0.1"
port: ${CLIPROXY_PORT}
remote-management:
  allow-remote: false
  secret-key: ""
  disable-control-panel: true
auth-dir: "${CLIPROXY_HOME}/auth"
api-keys:
  - "${CLIPROXY_API_KEY}"
debug: false
logging-to-file: true
logs-max-total-size-mb: 20
usage-statistics-enabled: false
request-retry: 2
max-retry-interval: 10
# 单凭据桥接必须关闭凭据冷却：桥接只有一条上游凭据（下面 api-key-entries 唯一），
# 上游任意一次瞬时失败（5xx/超时/断流）都会让 CLIProxyAPI 把这条唯一凭据置入
# 冷却（默认 60s，401/403 为 30m，404 为 12h），冷却期内所有请求直接返回
# 503 auth_unavailable: no auth available —— 没有第二条凭据可切换，冷却只把
# 上游抖动放大成整段黑屏，表现为"用一段时间就 503"。关闭后真实上游错误直接
# 透传，交由 Codex / request-retry 重试。
disable-cooling: true
openai-compatibility:
  - name: "${BRIDGE_UPSTREAM}"
    disabled: false
    base-url: "${BRIDGE_BASE_URL%/}/v1"
    api-key-entries:
      - api-key: "${BRIDGE_TOKEN}"
    models:
${models_yaml}
CLIPROXY_CONFIG
    chmod 600 "${CLIPROXY_HOME}/config.yaml" "${CLIPROXY_HOME}/api_key" 2>/dev/null || true

    # 容器重启时清掉可能残留的旧实例
    if [ -f "${CLIPROXY_HOME}/cliproxyapi.pid" ]; then
        kill "$(cat "${CLIPROXY_HOME}/cliproxyapi.pid")" 2>/dev/null || true
        sleep 1
    fi

    echo "Starting CLIProxyAPI on 127.0.0.1:${CLIPROXY_PORT} (upstream: ${BRIDGE_UPSTREAM}, models: ${model_count})..."
    nohup "${cliproxy_bin}" --config "${CLIPROXY_HOME}/config.yaml" \
        >> "${CLIPROXY_HOME}/logs/cliproxyapi.log" 2>&1 &
    echo $! > "${CLIPROXY_HOME}/cliproxyapi.pid"

    # 健康检查：/v1/models 能列出桥接模型才算真正起来
    local ready=false
    local _
    for _ in $(seq 1 30); do
        if curl -s --max-time 5 "http://127.0.0.1:${CLIPROXY_PORT}/v1/models" \
                -H "Authorization: Bearer ${CLIPROXY_API_KEY}" 2>/dev/null \
                | grep -q '"id"'; then
            ready=true
            break
        fi
        sleep 1
    done
    if [ "${ready}" != "true" ]; then
        echo "WARNING: CLIProxyAPI did not become ready in 30s; see ${CLIPROXY_HOME}/logs/cliproxyapi.log. Codex falls back to direct ${BRIDGE_UPSTREAM}."
        CODEX_BRIDGE_URL=""
        return
    fi
    CODEX_BRIDGE_URL="http://127.0.0.1:${CLIPROXY_PORT}/v1"
    echo "CLIProxyAPI bridge ready (pid $(cat "${CLIPROXY_HOME}/cliproxyapi.pid"), models: $(printf '%s' "${models_yaml}" | grep -o 'name: \"[^\"]*' | sed 's/name: \"//' | tr '\n' ',' | sed 's/,$//'))."
}

setup_cliproxyapi

# 5. 配置 Codex：桥接就绪时走 CLIProxyAPI，否则直连上游
#
# Codex CLI 只支持 responses 协议。桥接就绪时 base_url 指向
# 127.0.0.1:${CLIPROXY_PORT}（responses → chat/completions，由 CLIProxyAPI 转换），
# token 用桥接自身的 key；桥接未启用/未就绪时保持直连上游（New-API 优先，
# 无 NEW_API_TOKEN 时回退 DeepSeek 官方）。
setup_codex_official() {
    if [ -z "${DEEPSEEK_TOKEN:-}" ] && [ -z "${NEW_API_TOKEN:-}" ]; then
        echo "WARNING: Neither DEEPSEEK_TOKEN nor NEW_API_TOKEN set. Codex setup skipped."
        return
    fi

    echo "Configuring Codex..."
    mkdir -p /home/ubuntu/.codex

    # Write models.json — exact catalog from the official DeepSeek setup script
    # (includes base_instructions, required by Codex CLI >= 0.144.0)
    cp /codex-models.json /home/ubuntu/.codex/models.json

    # 上游名字与直连地址沿用既有优先级（New-API 优先，否则 DeepSeek 官方）
    local codex_provider codex_direct_url codex_direct_token
    if [ -n "${NEW_API_TOKEN:-}" ]; then
        codex_provider="newapi"
        codex_direct_url="${NEW_API_BASE_URL:-http://192.168.8.228:3000}"
        codex_direct_token="${NEW_API_TOKEN}"
    else
        codex_provider="deepseek"
        codex_direct_url="https://api.deepseek.com/"
        codex_direct_token="${DEEPSEEK_TOKEN}"
    fi

    # 桥接就绪时改走 CLIProxyAPI（responses -> chat/completions 转换），否则直连
    local codex_url="${codex_direct_url}" codex_token="${codex_direct_token}"
    if [ -n "${CODEX_BRIDGE_URL:-}" ]; then
        codex_url="${CODEX_BRIDGE_URL}"
        codex_token="${CLIPROXY_API_KEY}"
    fi

    cat > /home/ubuntu/.codex/config.toml << CODEX_CONFIG_TOML
model = "deepseek-v4-flash"
model_provider = "${codex_provider}"
preferred_auth_method = "apikey"
forced_login_method = "api"
model_reasoning_effort = "high"
model_catalog_json = "~/.codex/models.json"
# 因网关只接受 function 工具，需关闭 Codex 默认开启的 web_search
web_search = "disabled"

[model_providers.${codex_provider}]
name = "${codex_provider}"
base_url = "${codex_url}"
wire_api = "responses"
experimental_bearer_token = "${codex_token}"
CODEX_CONFIG_TOML

    if [ -n "${CODEX_BRIDGE_URL:-}" ]; then
        echo "Codex ready via CLIProxyAPI bridge (model: deepseek-v4-flash, ${codex_provider} -> ${codex_url}, wire_api: responses)."
    else
        echo "Codex ready with direct ${codex_provider} integration (model: deepseek-v4-flash, direct: ${codex_url}, wire_api: responses)."
    fi

    chmod 600 /home/ubuntu/.codex/config.toml 2>/dev/null || true
}
setup_codex_official

# 8. 配置 ponytail（lazy senior dev 规则集），仅 Codex 使用，默认不开启
# 依赖 /opt/ponytail（Dockerfile 中按固定 tag 克隆）。只给 Codex 装插件，不写
# 任何全局规则文件；默认级别 off，需要时由用户通过命令行开启（见 README）。
# 需在 codex config.toml 写入之后执行，避免被覆盖。任何失败仅告警，下次启动重试。
setup_ponytail() {
    local ponytail_dir="/opt/ponytail"
    if [ ! -d "${ponytail_dir}" ]; then
        echo "WARNING: ${ponytail_dir} not found. ponytail setup skipped."
        return
    fi

    # 默认级别 off：插件装好但不激活。只在文件缺失时写入，保留用户改动。
    # 不设全局 PONYTAIL_DEFAULT_MODE，让命令行前缀（PONYTAIL_DEFAULT_MODE=full
    # codex）和会话内 `/ponytail <level>` 都能正常覆盖。
    mkdir -p /home/ubuntu/.config/ponytail
    if [ ! -f /home/ubuntu/.config/ponytail/config.json ]; then
        printf '{\n  "defaultMode": "off"\n}\n' \
            > /home/ubuntu/.config/ponytail/config.json
    fi

    # 仅 Codex：本地路径 marketplace（指向镜像内固定 tag 的 checkout，离线、版本确定）。
    # 装好后默认 off；开启方式见 README（PONYTAIL_DEFAULT_MODE=full codex）。
    if command -v codex >/dev/null 2>&1; then
        # codex 要求 CODEX_HOME 已存在；无 token 时 setup_codex_official 会提前返回
        mkdir -p /home/ubuntu/.codex
        if codex plugin marketplace add "${ponytail_dir}" >/dev/null 2>&1 \
            && codex plugin add ponytail@ponytail >/dev/null 2>&1; then
            echo "Codex: ponytail plugin installed (default: off)."
            # 非交互式信任插件的 lifecycle hooks：Codex 默认要求交互式 `/hooks`
            # 确认，容器里做不到。改为查询本地 app-server 的 `hooks/list`，把每个
            # hook 的 trusted_hash 写进 config.toml 的 [hooks.state]，等价于在
            # `/hooks` 里选 "Trust all and continue"。失败仅告警，用户仍可手动确认。
            if ! node /codex-trust-plugin-hooks.mjs "ponytail@" "/home/ubuntu"; then
                echo "WARNING: non-interactive ponytail hook trust failed; run /hooks in codex once if needed."
            fi
        else
            echo "WARNING: Codex ponytail plugin install failed; retry on next start."
        fi
    else
        echo "WARNING: codex not found; ponytail plugin not installed."
    fi
}

setup_ponytail

# 9. BioMCP：把镜像里预装的 biomcp 注册成三个 agent 共用的 stdio MCP server
#
# biomcp 由 Dockerfile 用官方 install.sh 装到 ~/.local/bin（已在 PATH），
# 这里只做"注册"，不复制二进制；注册信息写进各 CLI 自己的全局配置，所以
# reasonix / codex / opencode 谁被 Multica 选中都能用。
#
# 必须放在 setup_reasonix / setup_codex_official 之后：那两个函数会整份重写
# config.toml，先注册会被覆盖。失败只告警，不影响容器启动。
setup_biomcp_mcp() {
    if ! command -v biomcp >/dev/null 2>&1; then
        echo "WARNING: biomcp not found (pixi global install failed?); MCP registration skipped."
        return 0
    fi

    # Codex：写入 ~/.codex/config.toml 的 [mcp_servers.biomcp]
    if command -v codex >/dev/null 2>&1; then
        mkdir -p /home/ubuntu/.codex
        # 先删后建：容器重启时覆盖旧条目，避免同名残留导致 add 失败
        codex mcp remove biomcp >/dev/null 2>&1 || true
        if codex mcp add biomcp -- biomcp serve >/dev/null 2>&1; then
            echo "Codex: biomcp MCP registered (stdio: biomcp serve)."
        else
            echo "WARNING: Codex biomcp MCP registration failed."
        fi
    fi

    # Reasonix：写入 ~/.reasonix/config.toml（全局层）
    if command -v reasonix >/dev/null 2>&1; then
        mkdir -p /home/ubuntu/.reasonix
        reasonix mcp remove biomcp >/dev/null 2>&1 || true
        if reasonix mcp add biomcp -- biomcp serve >/dev/null 2>&1; then
            echo "Reasonix: biomcp MCP registered (stdio: biomcp serve)."
        else
            echo "WARNING: Reasonix biomcp MCP registration failed."
        fi
    fi

    # opencode：读-改-写 ~/.config/opencode/opencode.json 的 mcp 段（保留 provider）
    if node /opencode-mcp.mjs >/dev/null 2>&1; then
        echo "opencode: biomcp MCP registered (stdio: biomcp serve)."
    else
        echo "WARNING: opencode biomcp MCP registration failed."
    fi
}

setup_biomcp_mcp

# 1.5 虚拟显示：headed Chrome 需要 DISPLAY（失败不影响容器启动，可降级为无头）
setup_xvfb

# 2. Multica 登录
echo "准备设置Multica"
if [ -n "$MULTICA_TOKEN" ]; then
    echo "检测到 MULTICA_TOKEN 自动登录 mulitca 并启动"
    multica config set server_url https://api.multica.ai
    multica config set app_url https://multica.ai
    multica login --token ${MULTICA_TOKEN}
    multica daemon start
fi


# 5. Github 登录（放最后，避免阻塞前面的自动化配置）
#
# 关键：GitHub 未登录时绝不能中断 entrypoint。旧实现直接执行
# `echo ... | gh auth login -w`（设备码 web 登录）：容器无人值守时它会一直阻塞
# 等待用户在浏览器完成授权，超时后返回非零，配合文件顶部的 `set -e` 直接让
# entrypoint 退出、`exec "$@"` 永不执行，容器随之关闭。
# 现在只在已登录或提供了 token 时自动认证；否则仅打印提示并继续，容器保持运行，
# 用户可随时进入容器执行 `BROWSER=false gh auth login` 完成登录。
#
# 为什么带 BROWSER=false：镜像里装了 headed Chrome + Xvfb，gh 检测到浏览器后会走
# 自动打开浏览器的分支，设备验证码刷不出来或一闪而过，日志里看不到。关掉浏览器
# 打开后 gh 会老老实实把 one-time code 打印在终端/日志里，用户自己粘贴到网页即可。
setup_github() {
    if ! command -v gh > /dev/null 2>&1; then
        echo "WARNING: gh not installed; GitHub setup skipped."
        return 0
    fi

    # 必须提供 token 时"每次启动都落地到 hosts.yml"，不能因为 env 里能用就跳过：
    #
    # 1) gh 只在"进程 env 里确实带着 GH_TOKEN"时才用它。Multica 为 Codex 生成的
    #    每任务 codex-home/config.toml 会写一段 multica-managed
    #    [shell_environment_policy]，include_only 是一份固定白名单，里面没有
    #    GH_TOKEN / GITHUB_TOKEN。于是 Codex 的 shell 里 gh 完全看不到凭据，报
    #    "To get started with GitHub CLI, please run: gh auth login"。
    #    hosts.yml 是文件，不受 env 白名单过滤影响，任何 agent 都能读到。
    # 2) git 不读 GH_TOKEN，只认 credential helper。以前跳过 gh auth login 时
    #    从没执行过 gh auth setup-git，~/.gitconfig 里没有 helper，也没有
    #    hosts.yml，`git push` 直接报 "could not read Username for github.com"，
    #    agent 无法推分支/建 PR（Codex、Reasonix、opencode 都一样）。
    #
    # 所以：只要给了 token，就无条件写入 hosts.yml 并配置 git credential helper；
    # 没给 token 且已登录（例如容器内手动 gh auth login 后重启）才跳过。
    local gh_token="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
    if [ -n "${gh_token}" ]; then
        mkdir -p /home/ubuntu/.config/gh
        # gh 在 GH_TOKEN 存在时拒绝把 token 写进 hosts.yml（会打印
        # "The value of the GH_TOKEN environment variable is being used for
        # authentication"），因此子进程里先清掉再登录。
        if printf '%s\n' "${gh_token}" | env -u GH_TOKEN -u GITHUB_TOKEN \
                gh auth login --hostname github.com --with-token > /dev/null 2>&1; then
            chmod 600 /home/ubuntu/.config/gh/hosts.yml 2> /dev/null || true
            # 让 git 通过 `gh auth git-credential` 取 hosts.yml 里的 token
            gh auth setup-git > /dev/null 2>&1 || true
            echo "GitHub CLI 已通过 GH_TOKEN/GITHUB_TOKEN 登录（已写入 hosts.yml 并配置 git credential helper）。"
        else
            echo "WARNING: GitHub token 登录失败；容器继续运行，可稍后手动执行 'BROWSER=false gh auth login'。"
        fi
        return 0
    fi

    if gh auth status --hostname github.com > /dev/null 2>&1; then
        echo "GitHub CLI 已登录，跳过。"
        # 兜底：历史上手动登录过但没有 git helper 的容器，重启时补一次
        gh auth setup-git > /dev/null 2>&1 || true
        return 0
    fi

    echo "GitHub CLI 未登录。容器保持运行；进入容器后执行 'BROWSER=false gh auth login'，按提示把设备验证码粘贴到网页完成认证。"
    return 0
}

echo "准备设置 Github"
setup_github

# 继续运行
exec "$@"
