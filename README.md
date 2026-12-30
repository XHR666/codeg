# Codeg — 自用 Linux Web 多智能体工作台定制版

> **说明**：本仓库是基于上游开源项目 [`spacering-net/codeg`](https://github.com/spacering-net/codeg)（Apache-2.0 协议）深度二次开发的**公开自用版本**。  
> 本定制版**仅面向 Linux (`arm64` / `x64`) 与模拟 Linux 环境（如 Termux + `proot-distro`、容器、无 `systemd` 环境）**，默认监听端口为 **`3088`**，提供双架构（`arm64` + `x64`）预编译包，并移除了 Windows/macOS 桌面打包等冗余内容。

[English Documentation →](./README.en.md) · [Third-Party Notices →](./THIRD-PARTY.md)

---

## 核心定制特性

1. **三进程高可用架构与抗量子远程安全（默认端口 `3088`）**
   - `codeg-gateway`（Go 1.24 边缘安全网关，`:3088`）：
     - **Cloudflare / 反代严格 fail-closed**：经 `CF-Connecting-IP` / `CF-Ray` / `X-Forwarded-For` / `X-Real-IP` 进入且未授权的所有请求（含首页、静态资源、API、登录接口与无效 `?token=`）统一返回**极简纯文本 `403`**（无 HTML 表单、无品牌标识、无静态资源暴露），附加全套安全头（`X-Robots-Tag`、`HSTS`、`X-Frame-Options: DENY`、`nosniff`）。
     - **抗量子混合加密（TLS 1.3 · `ML-KEM-768 + X25519`）**：支持在面板一键开启独立局域网 **PQ-HTTPS 加密端口**（默认 `:3443`，可由 `CODEG_TLS_PORT` / `CODEG_TLS_CERT` / `CODEG_TLS_KEY` 自定义），同时保持 `:3088` 本机回环与 Cloudflare 隧道兼容不断连；内置 WebSocket `Origin` 同源防劫持校验（CSWSH 防护）。
     - **Cloudflare 官方组件托管**：一键下载 SHA-256 校验的官方 **`cloudflared v2026.12.2`**（支持 TLS 1.3 `X25519MLKEM768` 密钥交换 + `ML-DSA-44` 抗量子证书认证），Token 仅通过 `TUNNEL_TOKEN` 环境变量注入，不落入 argv 也不回传浏览器。
     - 支持带过期时间、防爆破限流、302 自动清除地址栏 `?token=` 的 `HttpOnly` 会话 Cookie，以及单条/全部吊销即时踢断 WebSocket；管理员敏感接口（`/api/gateway/*`、`/api/custom/cloudflare/*`、`/api/custom/installer/*`、`/api/custom/storage/*`）仅限本机回环或主令牌访问。
   - `codeg-server`（Rust 核心后端，`127.0.0.1:13088`）：原生对话/工作区/ACP 调度 + **模块化 Rust 原生壁纸引擎**（保存/清除壁纸通过 WebSocket `wallpaper://settings-updated` 毫秒级同步至多端）。
   - `codeg-plugins`（Node.js 微服务，`127.0.0.1:13089`）：支持 `0.2s` 零断连热重载（`codeg-web reload-plugins` 不中断主 WebSocket 会话），承载内置 MIT WebGL 场景渲染器静态托管、CLI/ACP 后台下载中心、Cloudflare 隧道、多智能体群聊协作、OpenCode 认证源探测、本机月度 Token 统计与存储瘦身。

2. **内置 Rust 原生壁纸引擎 + 内置 MIT WebGL Scene 场景渲染器（开箱即用 · WS 即时同步）**
   - 与「默认静态外观」在 **设置 → 偏好 → 外观 → 主题与壁纸** 中互斥切换。
   - 纯 Rust 实现 `PKGM`/`PKGV`（`.mpkg` / `scene.pkg`）解析 + `TEXV0005`/`TEXB` 内嵌视频与主图解包、HTTP `206` 零拷贝流式播放、多文件 HTML 网页壁纸托管、`ffprobe` 兼容探测与 **≥4K 首次后台持久转码缓存（刷新不重转，支持按条目定向清理）**。
   - **内置 MIT WebGL 场景渲染器**（`sidecar/wallpaper-renderer/`，只读挂载于 `/webloader/**` + 沙箱 `iframe` 渲染，详见 [`THIRD-PARTY.md`](./THIRD-PARTY.md)）：无需宿主机外挂插件，直接渲染动态 `scene.pkg` / `.mpkg` 场景壁纸。
   - 多端切换或清除壁纸通过 WebSocket 实时广播即时同步。

3. **扩展默认智能体预设 + 官方 CLI / ACP 后台一键安装 + 认证/隔离增强**
   - 启动自动补齐默认预设：**CodeBuddy（国际版 `codebuddy-global` + 国内版 `codebuddy-cn` 双隔离封装）**、**Qoder（国际版 + 国内版 CN）**、**Muse Code（官方二进制 + SHA-256 校验）**，覆盖全部 20 个内置智能体与 3 个自定义预设。
   - **OpenCode 模型认证守卫**：自动探测本机已认证的 OpenCode 供应商（不暴露邮箱/密钥），在模型选择器中标记并可一键隐藏未认证供应商模型。
   - **额度与本机用量增强**：Cursor 套餐与可用模型过滤、BigModel 按量 API 连通检测、CodeBuddy 国内外状态检测，并叠加基于本机 SQLite 的**当月本地 Token 统计**。

4. **多智能体群聊协同 & Gemini 网页端合规协作**
   - 群聊支持 **SSE 实时流式推送**、工具调用实时状态条、**单成员一键停止**，以及 **「并发回复 / 顺序接力（Sequential Relay）」** 两种协作模式；支持选择既有会话导入上下文，遵循“先拉人、再确认注入协作提示词”。
   - 内置合规的 **Gemini 网页端协作弹窗**（默认优先 Neon，零反代/零抓取 Cookie）：支持打包提示词跳转网页端，以及一键将网页端回复带来源标记直接回填至当前对话输入框。

5. **面向无 `systemd` / Termux `proot-distro` 的运维能力**
   - `codeg-web watchdog`：基于 PID 文件的轻量守护进程（15s 巡检，异常退出自动拉起），并自动轮转 >5 MiB 日志、清理 7 天前旧日志。
   - **设置 → 系统 → 本机存储占用与安全瘦身**：可视化查看 `acp-binaries`、壁纸缓存、日志与数据库大小，按需一键清理未使用的 ACP 二进制或缓存。

---

## 运行环境要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| 操作系统 | Linux（Debian / Ubuntu / Arch / Termux `proot-distro` / Docker） | **不支持 Windows / macOS** |
| CPU 架构 | `aarch64` (`arm64`) 或 `x86_64` (`x64`) | 提供原生 `arm64` 与 `x64` 双架构预编译包 |
| 基础工具 | `bash`, `curl`, `tar`, `sha256sum`, `python3`, `sqlite3` | 安装脚本、网关与本地统计使用 |
| Node.js | **≥ 20**（推荐 Node 22 / 24） | 运行 `codeg-plugins` 与 npm 类智能体 CLI |
| `ffmpeg` | 可选（推荐安装） | 用于视频壁纸缩略图生成与 4K/非兼容编码转码 |

---

## 快速安装（推荐，适用于人类与 AI Agent）

### 方式一：一键脚本安装（默认端口 `3088`，自动识别 `arm64` / `x64`）

```bash
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash
```

自定义端口、架构、数据目录或预装指定官方 CLI（非交互）：

```bash
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash -s -- \
  --port 3088 \
  --arch auto \
  --data-dir "$HOME/.local/share/codeg" \
  --install-agents "codebuddy,codebuddy-cn,qoder,qoder-cn,muse"
```

### 方式二：Termux + `proot-distro` 模拟 Linux 环境（如 Debian 13 ARM64）

```bash
# 1. 进入 proot Debian 环境
proot-distro login debian

# 2. 安装基础依赖（若尚未安装）
apt-get update && apt-get install -y curl tar ca-certificates python3 sqlite3 ffmpeg

# 3. 确认 Node.js >= 20 已在 PATH 中
node -v

# 4. 执行一键安装（默认 3088 端口）
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash -s -- --port 3088

# 5. 可选：启动轻量进程守护（崩溃自动拉起 + 自动日志轮转）
codeg-web watchdog

# 6. 获取访问令牌并在浏览器打开 http://127.0.0.1:3088
codeg-web token
```

### 方式三：手动下载指定 Release 压缩包离线安装

```bash
# 选择对应架构：arm64 或 x64
ARCH="arm64"
REPO="XHR666/codeg"
TAG="$(curl -fsSL "https://api.github.com/repos/${REPO}/releases/latest" | python3 -c 'import json,sys; print(json.load(sys.stdin)["tag_name"])')"

curl -fLO "https://github.com/${REPO}/releases/download/${TAG}/codeg-linux-${ARCH}.tar.gz"
curl -fLO "https://github.com/${REPO}/releases/download/${TAG}/codeg-linux-${ARCH}.tar.gz.sha256"
sha256sum -c "codeg-linux-${ARCH}.tar.gz.sha256"

curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/install.sh" -o install.sh
bash install.sh --local-bundle "./codeg-linux-${ARCH}.tar.gz" --port 3088
```

---

## 日常运维命令参考

| 命令 | 作用 |
| --- | --- |
| `codeg-web start` | 启动全部 3 个进程（`codeg-server` + `codeg-plugins` + `codeg-gateway`） |
| `codeg-web stop` | 安全停止守护与全部 3 个进程（基于 PID + `/proc` 校验） |
| `codeg-web restart` | 重启全部服务 |
| `codeg-web watchdog` | 启动 15s 轻量守护进程（崩溃自愈 + 每小时日志轮转与 7 天旧日志清理） |
| `codeg-web watchdog-stop` | 停止守护进程（不停止主服务） |
| `codeg-web rotate-logs` | 立即执行一次日志轮转与旧日志清理 |
| `codeg-web reload-plugins` | **0.2s 零断连热重载 `codeg-plugins`**（不中断正在进行的对话 WebSocket） |
| `codeg-web reload-gateway` | 重载边缘安全网关 |
| `codeg-web status` | 查看 3 进程与守护进程状态、PID 及 RSS 内存 |
| `codeg-web token` | 查看当前 Web 主访问令牌 |
| `codeg-web logs [N]` | 查看各服务最新日志（自动脱敏令牌） |
| `codeg-update-web <tag>` | 仅热更新静态 Web 前端资源（秒级完成，无需重启后端） |

### 环境变量配置文件（`~/.local/share/codeg/codeg-web.env`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEG_PORT` | `3088` | 网关对外 HTTP 端口 |
| `CODEG_HOST` | `127.0.0.1` | 初始绑定地址（开启局域网后由 `gateway-config.json` 接管） |
| `CODEG_TLS_PORT` | `3443` | 局域网独立 PQ-HTTPS 加密端口（可在设置面板一键开关） |
| `CODEG_ENABLE_TLS` | （空） | 设为 `1` 时将主端口直接切换为强制 PQ-TLS 1.3 HTTPS |
| `CODEG_TLS_CERT` / `CODEG_TLS_KEY` | （空） | 可选：自定义 PEM 证书与私钥路径（留空则自动生成 ECDSA P-256 自签证书） |
| `CODEG_INTERNAL_PORT` | `13088` | Rust `codeg-server` 内部回环端口 |
| `CODEG_PLUGINS_PORT` | `13089` | Node.js `codeg-plugins` 内部回环端口 |
| `CODEG_DATA_DIR` | `$HOME/.local/share/codeg` | SQLite 数据库、壁纸缓存、安装任务日志与网关配置目录 |
| `CODEG_WALLPAPER_DIR` | （空） | 可选：预设额外壁纸扫描目录（多目录用 `:` 分隔） |
| `CODEG_WALLPAPER_PLUGIN_DIR` | （空） | 可选：挂载兼容的外部壁纸插件目录（默认已内置 MIT WebGL 渲染器） |

---

## 供 AI Agent 快速验证的检查清单

```bash
# 1. 验证三进程存活
codeg-web status

# 2. 验证边缘网关（PQ-TLS 配置、fail-closed）、插件微服务（内置渲染器）与安装目录
curl -fsS http://127.0.0.1:3088/sidecar/health
curl -fsS http://127.0.0.1:3088/api/gateway/status
curl -fsS http://127.0.0.1:3088/api/custom/storage/summary

# 3. 验证 Cloudflare 反代未授权极简 403 fail-closed
curl -sS -i -H "CF-Connecting-IP: 203.0.113.42" -H "X-Forwarded-Proto: https" http://127.0.0.1:3088/
```

---

## CI 构建与上游同步说明（Linux `arm64` / `x64`）

- 推送 `release-v*` 标签或手动触发 `.github/workflows/build-linux-release.yml`（默认 `both`）会先执行 Go 网关 + Sidecar 单测门禁，再分别在**原生 `ubuntu-24.04-arm`（`arm64`）**与 **`ubuntu-22.04`（`x64`）** 上结合 `mold` 链接器与 `rust-cache` 并行编译发布双架构完整包与静态前端包。
- 仅修改前端页面时，推送 `web-v*` 标签可触发 `.github/workflows/build-web-only.yml`（约 2 分钟出包）并通过 `codeg-update-web` 秒级部署。
- 上游同步请手动运行 `.github/workflows/sync-upstream.yml`（默认仅生成只读差异与冲突清单，不自动写分支、不发送定时失败邮件）。

---

## 致谢与开源协议

- 本项目基于 [`spacering-net/codeg`](https://github.com/spacering-net/codeg) 二次开发，主代码遵循 **Apache License 2.0**（见 [`LICENSE`](./LICENSE)）。
- 内置 WebGL 场景渲染器（`sidecar/wallpaper-renderer/`）采用 **MIT 协议**，完整第三方组件及随附字体素材许可声明见 [`THIRD-PARTY.md`](./THIRD-PARTY.md)。
- 本仓库按“现状（AS IS）”提供，不提供商业 SLA 或 Windows/macOS 适配支持。
