# PROVENANCE · 渲染器组件与插件的隔离边界声明

> 本文件随内置渲染器目录（`renderer/**`）一起分发。它说明渲染器与宿主插件
> （`dsh-mpkg-wallpaper`）统一采用 **MIT** 许可后的架构与安全隔离边界事实。
> 本文是工程与合规声明，不是法律意见。

## 1. 许可说明

| 目录 | 许可 | 说明 |
|---|---|---|
| `lib/**`（插件本体） | **MIT**（全文见根目录 `LICENSE`） | 插件源码、host 路由、设置面板 |
| `renderer/**`（本目录，代码） | **MIT**（全文见本目录 `LICENSE` 及根目录 `LICENSE`） | 浏览器端 Wallpaper Engine 场景渲染器（上游 `wallpaper-engine-web-loader`） |
| `renderer/assets/fonts/**`（随附字体） | **独立素材许可**（见 `renderer/THIRD-PARTY.md` §4） | `OFL-1.1 AND CC-BY-4.0 AND CC0-1.0 AND LicenseRef-BVFonts-Freeware-2006`，排除在代码 MIT 外 |

渲染器自身的第三方组件台账见本目录 `THIRD-PARTY.md`（MIT / ISC / OFL-1.1 / Apache-2.0 / CC-BY-4.0 / CC0-1.0 等）。

## 2. 集成方式：沙箱 iframe + postMessage（安全隔离边界）

- 插件 host 侧把本目录作为**只读静态资源**托管在同源路径 `/webloader/**` 下
  （只做静态分发：GET/HEAD + 扩展名白名单 + 路径穿越防护，不含上游 `server/**` 业务端点）。
- 渲染器页运行在插件的**沙箱 iframe** 里（`sandbox` 属性，默认 strict 档无 `allow-same-origin`），
  与插件页之间只通过 **`postMessage` 消息 op** 通信（`mpw-user-props` / `mpw-props-*` / `mpw-layers-*` / `mpw-ui-set` 等）。
- 场景包字节由插件经 `/raw` 路由以 URL 形式交给渲染器（首帧必需参数走 URL；运行期能力走 postMessage）。

## 3. 模块边界

- 插件 `lib/**` 不通过模块级 `import` / `require` 加载 `renderer/**` 源码，客户端单文件 bundle 保持独立；
- 渲染器内的 Now Playing 与插件内的 `lib/now-playing.js` 同源于 Bencho "Now playing"（MIT），各自独立维护；
- 保持沙箱隔离以限制不可信第三方壁纸 SceneScript 的访问面。

## 4. 再分发提示

本包整体代码采用 **MIT** 许可分发，再分发时请保留根目录 `LICENSE`、`THIRD-PARTY.md`、`renderer/LICENSE`、`renderer/THIRD-PARTY.md` 及 `renderer/assets/fonts/licenses/**` 中的第三方版权与素材许可声明。
