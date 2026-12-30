# dsh-window-pin

给 DeepSeek Harness 桌面窗口的标题栏加一个「置顶」开关：按钮排在系统的最小化 / 最大化 / 关闭左侧，
点一下窗口就一直停在其它窗口（比如全屏的 Unity）之上，再点一下取消；置顶状态会记住，下次启动自动恢复。

![置顶按钮（蓝色为已置顶，位于最小化按钮左侧）](docs/screenshot.png)

## 功能

- 在标题栏系统按钮左侧显示图钉按钮：置顶时蓝色高亮，未置顶时为线框图标。
- 点一下置顶 / 取消置顶；鼠标悬停有高亮反馈。
- 置顶状态保存在当前 profile 的 `.window-pin/state.json`，DSH 下次启动时自动恢复。
- 只作用于 DSH 主窗口，不干扰其它窗口；不需要 Electron API，也不用修改 DSH 安装目录。

## 兼容性

- 仅支持 **Windows 桌面版** DeepSeek Harness（通过 Win32 `user32.dll` 置顶窗口，浏览器里的 Web GUI 不会显示按钮）。
- 已在 DeepSeek Harness **0.4.0-rc.2**（Windows 桌面版）上验证：客户端按钮正常渲染在标题栏，Host 侧 `connection.fetch` 路由与 `koffi` 均可加载。
- `package.json` 的 `engines.dsh` 声明为 `^0.4.0-rc.2`（接受 0.4.0-rc.2 及之后的 0.4.x，不接受 0.5.0 及以上；低于 0.4.0-rc.2 的版本会被 DSH 判为不兼容）。
- 不依赖额外的 Node 模块或联网安装：`koffi` 直接使用 DSH 桌面版自带的 `resources/app.asar.unpacked/dsh/node_modules/koffi`。

## 安装

### 方式一：下载 Release 压缩包（推荐）

1. 打开本仓库的 **Releases** 页面，下载最新的 `dsh-window-pin-<版本>.zip`。
2. 把压缩包里的 `dsh-window-pin` 文件夹整个解压到一个**长期保留**的位置，例如
   `C:\Users\<你的用户名>\Documents\DSH-Plugins\dsh-window-pin`
   （不要放在临时目录或下载缓存目录：DSH 以本地链接方式引用这个文件夹，删掉它插件就没了）。
3. 打开 DeepSeek Harness 桌面版，进入 **插件**（Plugins）页面，点击右上角 **+ 添加插件**，选择本地目录，
   选中解压出来的 `dsh-window-pin` 文件夹（里面应能看到 `package.json`、`index.js`、`client.js`）。
4. 安装完成后，在插件列表确认「窗口置顶」状态为 **运行中**；如果提示需要，重启一次 DeepSeek Harness。
5. 窗口右上角、最小化按钮 `—` 左侧会出现图钉按钮，点击即可切换置顶状态。

### 方式二：克隆仓库后安装

```powershell
git clone https://github.com/LX164674689/dsh-window-pin.git
```

然后在 DeepSeek Harness 的 **插件 → + 添加插件 → 选择本地目录** 中选中克隆下来的 `dsh-window-pin` 文件夹。
同样请把仓库放在长期保留的位置，不要删除。

如果安装时提示版本不兼容，说明当前 DSH 不在 `^0.4.0-rc.2` 范围内：先升级 DSH 到 0.4.x 再安装，
或修改 `package.json` 里的 `engines.dsh`（不要使用旧版 `peerDependencies` 绕过检查）。

## 为什么不是「第四个系统按钮」

桌面外壳用的是 Chromium 的 Window Controls Overlay（`titleBarOverlay`），最小化 / 最大化 / 关闭
由系统直接绘制，插件无法往里塞真正的系统按钮，也拿不到 Electron 的 `BrowserWindow`（Host 是独立子进程）。
所以这里的做法是：

- **界面**：在 `shell.overlay` 插槽里渲染一个 46×40 的按钮，用 `env(titlebar-area-width)` 量出系统按钮区宽度，
  固定贴在它左侧；`-webkit-app-region: no-drag` 保证可点，其余样式跟着标题栏走（悬停高亮、置顶时填充+蓝色底）。
- **动作**：按钮 → 同源 `fetch('/api/window-pin')` → Host → Win32 `SetWindowPos(hwnd, HWND_TOPMOST / HWND_NOTOPMOST, …)`。

## 组成

| 文件 | 作用 |
| --- | --- |
| `index.js` | Host 半边：注册 `/api/window-pin`（首选 `connection.fetch`，兜底 `webServer` 精确路由），用 koffi 调 user32 |
| `client.js` | 浏览器半边：`shell.overlay` 里的按钮，量标题栏、发请求、显示状态 |
| `cordis.patch.yml` | 把插件插进 profile 的 bundle 列表 |
| `locale/{zh,en}.json` | 插件市场里的名称与说明 |
| `docs/screenshot.png` | 标题栏按钮示意图 |

## 状态与限制

- 置顶状态存在 `<Host 的 profile 目录>/.window-pin/state.json`，Host 启动时按它恢复；窗口还没建好时有重试。
- 只作用于桌面主窗口；浏览器的 Web GUI（没有 `data-windows-titlebar`）不会显示这个按钮。
- 独占全屏（Exclusive Fullscreen）的游戏仍可能盖住置顶窗口，无边框全屏 / 最大化窗口下正常。
- 若运行时缺少 `koffi`（非桌面版），按钮不显示，接口返回 `supported: false`。

## 临时调试接口

`GET /api/window-pin` 看当前状态，`POST /api/window-pin` + `{"action":"toggle"}` 或 `{"action":"set","pinned":true}` 切换。

## 许可证

[MIT](LICENSE)
