# 浏览器（ego-browser）

组件版本清单见 [内置组件](builtin-components.md)。

容器内预装 [ego-browser](https://github.com/iagogfe/ego-lite-linux)（社区 Linux host + Google Chrome），agent 可以直接驱动一个共享浏览器：

```bash
ego-browser nodejs <<'EOF'
const task = await taskSpaces.useOrCreate('打开示例页')
await browser.openOrReuseTab('https://example.com', { wait: true, timeout: 20000 })
console.log(await page.title())
```

浏览器以 **headed 模式**运行：entrypoint 在容器启动时拉起一个 Xvfb 虚拟显示（`DISPLAY=:99`，屏幕
`1920x1080x24`），ego-linux-host 按默认的 headed 路径启动 Chrome。这样 Chrome 就是真实浏览器——
UA 不含 `HeadlessChrome`、语言/渲染/扩展环境都是真的，闲鱼这类按 UA 做风控的站点会返回正常首页，
而不是“非法访问 / 请使用正常浏览器访问”。上游 ego-lite-linux 按 tag 原样构建，**没有为浏览器身份
打任何补丁**。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DISPLAY` | `:99` | Xvfb 显示号；entrypoint 发现该显示已存在时直接复用 |
| `XVFB_SCREEN` | `1920x1080x24` | Xvfb 屏幕尺寸与色深 |
| `LANG` / `LANGUAGE` | `zh_CN.UTF-8` / `zh_CN:zh` | Chrome 界面语言 → `navigator.language(s)` |
| `TZ` | `Asia/Shanghai` | 容器时区，避免 UA / 语言 / 时区互相矛盾 |
| `EGO_HEADLESS` | 未设置（headed） | 设为 `1` 走无头降级：不依赖 Xvfb，但 UA 会带 `HeadlessChrome` |

Xvfb 启动失败只告警，容器照常运行；此时可以设 `EGO_HEADLESS=1` 降级，或自行提供可用的 `DISPLAY`。
headed Chrome 需要更大的 `/dev/shm`，compose 里已设置 `shm_size`。日志在容器内 `/tmp/xvfb.log`。

这层设置只让浏览器以真实浏览器身份工作，用于合法浏览与取数，不用于绕过登录、验证码或访问控制；
遇到验证码按 ego-browser 规范走 `taskSpaces.handOff` 交给用户。
