# Codeg — 自用 Linux Web 多智能体工作台定制版

> **说明**：本仓库是基于上游开源项目 [`spacering-net/codeg`](https://github.com/spacering-net/codeg)（Apache-2.0 协议）深度二次开发的**个人自用版本**。  
> 本定制版**仅面向 Linux (`arm64` / `x64`) 与模拟 Linux 环境（如 Android Termux + `proot-distro`、容器、无 `systemd` 环境）**，默认监听端口为 **`3088`**，移除了 Windows/macOS/移动端桌面打包等冗余内容。

[English Documentation →](./README.en.md)

---

## 核心定制特性

1. **三进程高可用架构（默认端口 `3088`）**
   - `codeg-gateway`（Go 边缘安全网关，`:3088`）：支持本机回环保护、局域网（LAN）按需开关、**Cloudflare 公网命名隧道（自有域名）与快速隧道**（一键下载 SHA-256 校验官方 `cloudflared` 组件，公网反代流量自动识别 `CF-Connecting-IP` 并强制走网关令牌与防爆破校验）、带过期时间与一键吊销的独立访问令牌（`?token=` 302 自动登录并立即清除地址栏敏感参数）、`HttpOnly` 会话 Cookie 与 WebSocket 零断开直通。
   - `codeg-server`（Rust 核心后端，`127.0.0.1:13088`）：原生对话/工作区/ACP 调度 + **内置 Rust 原生壁纸引擎**（多端 SQLite 状态自动同步）。
   - `codeg-plugins`（Node.js 微服务，`127.0.0.1:13089`）：支持 `0.2s` 零断连热重载（`codeg-web reload-plugins` 不中断主 WebSocket 会话），承载 CLI/ACP 后台下载中心、Cloudflare 隧道托管、多智能体群聊协作、套餐与额度增强探测。

2. **内置 Rust 原生壁纸引擎（零外部依赖 · 多端同步）**
   - 与「默认静态外观」在 **设置 → 偏好 → 外观 → 主题与壁纸** 中互斥切换，避免样式冲突（缩放、字体、聊天动画等归入独立「缩放、字体与聊天显示」页签）。
   - 纯 Rust 实现 `PKGM`/`PKGV`（`.mpkg` / `scene.pkg`）二进制索引解析 + **`TEXV0005`/`TEXB` 内嵌 MP4 视频与主图解包**、HTTP `206 Partial Content` 零拷贝流式视频播放、多文件 HTML 网页壁纸托管、流式分片上传、`ffprobe` 编码探测与 **≥4K 首次后台持久转码缓存（刷新浏览器绝不中断或重转，LRU 512MB）**。
   - 支持统一虚化（省 GPU）、统一色调雾罩、按区域透出壁纸开关、悬浮半透明卡片、亮度/饱和度/缩放/平移/镜像、预设保存、定时轮播、标签页隐藏自动暂停省电；并保留可选环境变量 `CODEG_WALLPAPER_PLUGIN_DIR` 挂载外部 WebGL 场景插件。

3. **扩展默认智能体预设 + 官方 CLI / ACP 后台一键安装中心**
   - 启动时自动补齐并内置默认预设：**CodeBuddy（国际版 + 国内版 CN）**、**Qoder（国际版 + 国内版 CN）**、**Muse Code（Linux `arm64`/`x64` 官方二进制 + SHA-256 校验）**，并涵盖 Codex CLI、Claude Code、OpenCode、Gemini CLI、Cursor CLI、DeepSeek Harness、ZCode、Trae CLI、Google Antigravity。
   - **设置 → 智能体 → 「CLI / ACP 一键安装」**：直接从官方源下载 CLI 并配置 ACP 适配器。下载任务在宿主独立后台进程组（`detached: true`）中运行，日志持久化落盘——**关闭弹窗、切换标签页或手机切后台均不会中断下载**，随时可回来查看实时日志或取消任务。

4. **多智能体群聊协同 & 账号/额度体验增强**
   - 支持基于现有工作区与会话创建多智能体协作群组，支持 `@指定智能体`、`@所有人` 与来源身份区分。
   - 自动检测本地 `gh` CLI GitHub 登录态；支持 Cursor Keyring / 套餐与模型权限探测、BigModel 按量 API 连通检测、CodeBuddy 国内外登录检测及自定义套餐标签。
   - Toast 倒计时进度条 + 悬停展开收纳、侧边栏平滑过渡动画、设置侧边栏状态记忆、统一语义色板。

---

## 运行环境要求

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| 操作系统 | Linux（Debian / Ubuntu / Arch / Termux `proot-distro` / Docker） | **不支持 Windows / macOS** |
| CPU 架构 | `aarch64` (`arm64`) 或 `x86_64` (`x64`) | 预编译包基于 glibc ≥ 2.35 |
| 基础工具 | `bash`, `curl`, `tar`, `sha256sum`, `python3`, `sqlite3` | 安装脚本与网关查询使用 |
| Node.js | **≥ 20**（推荐 Node 22 / 24） | 运行 `codeg-plugins` 与 npm 类智能体 CLI |
| `ffmpeg` | 可选（推荐安装） | 用于视频壁纸缩略图生成与 MKV/AVI/MOV 转码 |

---

## 快速安装（推荐，适用于人类与 AI Agent）

### 方式一：一键脚本安装（默认端口 `3088`）

```bash
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash
```

自定义端口、架构、数据目录或预装指定官方 CLI（非交互，完全适合自动化 Agent 执行）：

```bash
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash -s -- \
  --port 3088 \
  --arch auto \
  --data-dir "$HOME/.local/share/codeg" \
  --install-agents "codebuddy,codebuddy-cn,qoder,qoder-cn,muse"
```

> 若仓库当前处于 Private 状态，执行前导出 `export GH_TOKEN="<your-github-pat>"`（或确保本地 `gh auth status` 已登录）即可无缝下载。

### 方式二：Termux + `proot-distro` 模拟 Linux 环境（如 Debian 13 ARM64）

本版本原生适配无 `systemd` 的 `proot-distro` 环境（使用 `setsid` 守护与精确 PID 文件管理）：

```bash
# 1. 进入 proot Debian 环境
proot-distro login debian

# 2. 安装基础依赖（若尚未安装）
apt-get update && apt-get install -y curl tar ca-certificates python3 sqlite3 ffmpeg

# 3. 确认 Node.js >= 20 已在 PATH 中
node -v

# 4. 执行一键安装（默认 3088 端口，不占用 3080）
curl -fsSL https://raw.githubusercontent.com/XHR666/codeg/main/install.sh | bash -s -- --port 3088

# 5. 获取访问令牌并在安卓浏览器打开 http://127.0.0.1:3088
codeg-web token
```

### 方式三：手动下载 Release 压缩包离线安装

```bash
# 选择对应架构：arm64 或 x64
ARCH="arm64"
TAG="release-v0.60.1-linux.1"
REPO="XHR666/codeg"

curl -fLO "https://github.com/${REPO}/releases/download/${TAG}/codeg-linux-${ARCH}.tar.gz"
curl -fLO "https://github.com/${REPO}/releases/download/${TAG}/codeg-linux-${ARCH}.tar.gz.sha256"
sha256sum -c "codeg-linux-${ARCH}.tar.gz.sha256"

# 使用本地包安装
curl -fsSL "https://raw.githubusercontent.com/${REPO}/main/install.sh" -o install.sh
bash install.sh --local-bundle "./codeg-linux-${ARCH}.tar.gz" --port 3088
```

---

## 安装后使用全流程

### 1. 检查服务运行状态与获取访问令牌

```bash
codeg-web status
codeg-web token
```

打开浏览器访问 `http://127.0.0.1:3088`，在首次弹窗中粘贴上面输出的访问令牌即可进入工作台。

### 2. 配置智能体 CLI 与 ACP 适配器

1. 打开左上角/侧边栏 **设置 → 智能体**。
2. 点击顶部 **「CLI / ACP 一键安装」** 按钮：
   - 点击 **「补齐默认预设」** 确保 **CodeBuddy（国内外）**、**Qoder（国内外）**、**Muse Code** 全部注册就绪（服务启动时也会自动幂等补齐）。
   - 对任意未安装的智能体点击 **「一键安装」**（或分别点击「仅装 CLI」「配置 ACP」），任务将在宿主后台独立执行，可随时关闭弹窗或查看实时日志。
3. 安装完成后，按照对应智能体的登录方式完成登录（如 `codebuddy-cn`、`qodercn`、`codex login`、`gh auth login` 等）。

### 3. 开启局域网或 Cloudflare 公网安全访问（手机 / 平板）

1. 进入 **设置 → 远程访问**。
2. **局域网直连**：打开 **「对局域网开放」** 开关（`codeg-gateway` 自动无感重绑 `0.0.0.0:3088`）。
3. **Cloudflare 自有域名命名隧道（推荐外网访问）**：
   - 在下方 **「Cloudflare 公网隧道」** 卡片点击 **「一键下载官方组件 (SHA-256)」** 安装官方 `cloudflared`。
   - 在 Cloudflare 控制台创建隧道并将自有域名路由指向 `HTTP → 127.0.0.1:3088`，把公网域名和 Tunnel Token 填入面板点击 **「保存并连接」**（Token 仅以环境变量注入，永不出现在命令行或前端回显）。
4. 点击生成独立访问令牌（可设备注与有效期：1 小时 / 24 小时 / 7 天 / 30 天 / 永久），复制生成的局域网或公网 `https://<你的域名>/?token=...` 链接/扫码在手机浏览器打开：
   - 网关校验后自动下发 `HttpOnly`（HTTPS 下自动带 `Secure`）会话 Cookie 并 `302` 重定向至 `/`，彻底清除地址栏中的令牌，防止泄露。
   - 随时可单个吊销或一键吊销所有远端令牌并强制断开对应 WebSocket。

### 4. 配置动态壁纸与毛玻璃外观

1. 进入 **设置 → 偏好 → 外观**。
2. 在互斥开关中切换至 **「内置壁纸引擎（Rust 原生）」**。
3. 在「壁纸库」上传 `.mp4 / .webm / .mkv / .gif / .png / .jpg / .mpkg` 或添加服务器本地壁纸目录，即可实时生效并调节悬浮卡片与分区域毛玻璃。

---

## 日常运维命令参考

| 命令 | 作用 |
| --- | --- |
| `codeg-web start` | 启动全部 3 个进程（`codeg-server` + `codeg-plugins` + `codeg-gateway`） |
| `codeg-web stop` | 安全停止全部 3 个进程（基于 PID + `/proc` 校验，不误杀其他进程） |
| `codeg-web restart` | 重启全部服务 |
| `codeg-web reload-plugins` | **0.2s 零断连热重载 `codeg-plugins`**（不中断正在进行的对话 WebSocket） |
| `codeg-web reload-gateway` | 重载边缘安全网关 |
| `codeg-web status` | 查看 3 进程 PID、监听端口与内存占用（RSS） |
| `codeg-web token` | 查看当前 Web 主访问令牌 |
| `codeg-web logs` | 查看各服务最新日志 |
| `codeg-update-web <tag>` | 仅热更新静态 Web 前端资源（秒级完成，无需重启后端） |

### 环境变量配置文件（`~/.local/share/codeg/codeg-web.env`）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `CODEG_PORT` | `3088` | 网关对外端口 |
| `CODEG_HOST` | `127.0.0.1` | 初始绑定地址（开启局域网后由 `gateway-config.json` 接管） |
| `CODEG_INTERNAL_PORT` | `13088` | Rust `codeg-server` 内部回环端口 |
| `CODEG_PLUGINS_PORT` | `13089` | Node.js `codeg-plugins` 内部回环端口 |
| `CODEG_DATA_DIR` | `$HOME/.local/share/codeg` | SQLite 数据库、壁纸缓存、安装任务日志与网关配置目录 |
| `CODEG_WALLPAPER_DIR` | （空） | 可选：预设额外壁纸扫描目录（多目录用 `:` 分隔） |
| `CODEG_WALLPAPER_PLUGIN_DIR` | （空） | 可选：挂载兼容的外部 WebGL 场景壁纸插件目录 |

---

## 供 AI Agent 快速验证的检查清单

```bash
# 1. 验证三进程存活
codeg-web status

# 2. 验证边缘网关、插件微服务与核心 API 连通性
curl -fsS http://127.0.0.1:3088/sidecar/health
curl -fsS http://127.0.0.1:3088/api/gateway/status
curl -fsS http://127.0.0.1:3088/api/custom/installer/catalog | python3 -m json.tool | head -n 30

# 3. 触发一次幂等预设补齐（CodeBuddy CN / Qoder CN / Muse Code）
curl -fsS -X POST http://127.0.0.1:3088/api/custom/installer/seed-presets
```

---

## CI 构建说明（Linux `arm64` / `x64`）

- 推送 `release-v*` 标签或手动触发 `.github/workflows/build-linux-release.yml`（支持选择 `arm64` / `x64` / `both`）即可自动构建并发布完整包 `codeg-linux-<arch>.tar.gz` 与独立前端包 `codeg-web-static.tar.gz`。
- 构建流程已内置 `swatinem/rust-cache@v2`、`mold` 多线程链接器、`LTO=false / codegen-units=16 / strip=symbols` 及无 QEMU 原生交叉编译优化。
- 仅修改前端页面时，推送 `web-v*` 标签可触发 `.github/workflows/build-web-only.yml`（约 2 分钟出包）并通过 `codeg-update-web` 秒级部署。
- 上游同步请手动运行 `.github/workflows/sync-upstream.yml` 创建可审阅 PR，永不覆盖本地定制提交。

---

## 致谢与开源协议

- 本项目基于 [`spacering-net/codeg`](https://github.com/spacering-net/codeg) 二次开发，遵循原项目的 **Apache License 2.0** 开源协议，完整许可文本见 [`LICENSE`](./LICENSE)。
- 本仓库为个人自用定制版本，按“现状（AS IS）”提供，不提供商业 SLA 或 Windows/macOS 适配支持。
