/**
 * Window Pin（置顶）— Host 半边
 *
 * 目标：给 DeepSeek Harness 桌面主窗口加一个「置顶」开关。
 * 桌面外壳用的是 Chromium Window Controls Overlay，最小化/最大化/关闭由系统绘制，
 * 插件无法新增第四个系统按钮，也无法通过 Electron API 操作窗口（Host 是独立子进程），
 * 因此这里直接调用 Win32：SetWindowPos(hwnd, HWND_TOPMOST / HWND_NOTOPMOST, …)。
 *
 * 依赖的 Harness 开放 API（全部经由 ctx.get 可选获取，缺失时降级而非崩溃）：
 *   1. connection.fetch.register —— 浏览器半边 → Host 的同源、已鉴权 JSON 通道（首选）
 *   2. webServer.register        —— 降级通道：精确路由 + 自行做回环/来源检查
 *   3. ctx.effect                —— 资源挂载与卸载
 *
 * koffi：桌面运行时带在 app.asar.unpacked/dsh/node_modules/koffi 下，按绝对路径加载；
 * 找不到时本插件标记为「不支持」，由界面提示，不影响扩展其它功能。
 */

import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const ROUTE_PATH = '/api/window-pin'
// 非 /api 前缀的兜底路由：connection.fetch 不可用时仍有一个已鉴权的同源入口。
const FALLBACK_ROUTE_PATH = '/window-pin-api'
const STATE_DIR_NAME = '.window-pin'
const STATE_FILE_NAME = 'state.json'

const GWL_EXSTYLE = -20
const WS_EX_TOPMOST = 0x0008

const SWP_NOSIZE = 0x0001
const SWP_NOMOVE = 0x0002
const SWP_NOACTIVATE = 0x0010
const HWND_TOPMOST = -1
const HWND_NOTOPMOST = -2

const DEFAULT_WINDOW_TITLE = /DeepSeek Harness/i
const ELECTRON_WINDOW_CLASS = 'Chrome_WidgetWin_1'

const REQUIRE = createRequire(import.meta.url)

function errorText(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function isLoopback(address) {
  if (typeof address !== 'string' || !address) return false
  const value = address.startsWith('::ffff:') ? address.slice(7) : address
  return value === '127.0.0.1' || value === '::1' || value.startsWith('127.')
}

/** 解析 koffi：桌面运行时里它是随包携带的（app.asar.unpacked），不是本插件的依赖。 */
function loadKoffi() {
  const candidates = []
  const add = (value) => {
    if (typeof value === 'string' && value && !candidates.includes(value)) candidates.push(value)
  }
  if (process.env.DSH_KOFFI_PATH) add(process.env.DSH_KOFFI_PATH)

  const suffix = join('app.asar.unpacked', 'dsh', 'node_modules', 'koffi', 'index.cjs')
  const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath : ''
  if (resourcesPath) add(join(resourcesPath, suffix))

  // Host 进程可能是 Electron 本体，也可能是 resources/runtime 下的独立 node；
  // 两种情况下从可执行文件所在目录逐级向上找 resources/app.asar.unpacked。
  if (typeof process.execPath === 'string' && process.execPath) {
    let dir = dirname(process.execPath)
    for (let depth = 0; depth < 5; depth += 1) {
      add(join(dir, 'resources', suffix))
      add(join(dir, suffix))
      const parent = dirname(dir)
      if (parent === dir) break
      dir = parent
    }
  }

  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return REQUIRE(candidate)
    } catch {
      // 换下一个候选
    }
  }
  try {
    return REQUIRE('koffi')
  } catch {
    return null
  }
}

function profileDirectory() {
  if (process.env.DSH_PROFILE_DIR) return process.env.DSH_PROFILE_DIR
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const profile = process.env.DSH_PROFILE || 'default'
  return join(home, 'profiles', profile)
}

/** Win32 顶层窗口枚举与置顶控制；构造失败即视为当前环境不支持。 */
class Win32Topmost {
  constructor(koffi) {
    this.koffi = koffi
    const user32 = koffi.load('user32.dll')
    this.EnumWindows = user32.func('bool EnumWindows(void* lpEnumFunc, intptr lParam)')
    this.GetWindowTextW = user32.func('int GetWindowTextW(void* hWnd, void* lpString, int nMaxCount)')
    this.GetClassNameW = user32.func('int GetClassNameW(void* hWnd, void* lpString, int nMaxCount)')
    this.IsWindowVisible = user32.func('bool IsWindowVisible(void* hWnd)')
    this.GetWindowThreadProcessId = user32.func('uint32 GetWindowThreadProcessId(void* hWnd, void* lpdwProcessId)')
    this.GetWindowLongPtrW = user32.func('int64 GetWindowLongPtrW(void* hWnd, int nIndex)')
    this.SetWindowPos = user32.func(
      'bool SetWindowPos(void* hWnd, intptr hWndInsertAfter, int x, int y, int cx, int cy, uint32 uFlags)',
    )
    this.GetLastError = null
    try {
      this.GetLastError = koffi.load('kernel32.dll').func('uint32 GetLastError()')
    } catch {
      this.GetLastError = null
    }
    this.windowProc = koffi.proto('bool __stdcall WNDENUMPROC(void* hwnd, intptr lParam)')
  }

  listWindows() {
    const windows = []
    const callback = this.koffi.register((hwnd) => {
      try {
        const titleBuffer = Buffer.alloc(512 * 2)
        const titleLength = this.GetWindowTextW(hwnd, titleBuffer, 512)
        const title = titleLength > 0 ? titleBuffer.toString('utf16le', 0, titleLength * 2) : ''
        const classBuffer = Buffer.alloc(256 * 2)
        const classLength = this.GetClassNameW(hwnd, classBuffer, 256)
        const className = classLength > 0 ? classBuffer.toString('utf16le', 0, classLength * 2) : ''
        const pidBuffer = Buffer.alloc(4)
        this.GetWindowThreadProcessId(hwnd, pidBuffer)
        windows.push({
          hwnd,
          title,
          className,
          pid: pidBuffer.readUInt32LE(0),
          visible: Boolean(this.IsWindowVisible(hwnd)),
        })
      } catch {
        // 单个窗口读取失败不影响枚举
      }
      return true
    }, this.koffi.pointer(this.windowProc))

    try {
      this.EnumWindows(callback, 0)
    } finally {
      try {
        this.koffi.unregister(callback)
      } catch {
        // 忽略
      }
    }
    return windows
  }

  /**
   * 找本 Harness 的主窗口：优先 Host 进程的父进程（Electron 主进程）+ Electron 窗口类，
   * 再退到标题里带 DeepSeek Harness 的可见窗口，避免误抓浏览器里的同一个前端。
   */
  findMainWindow() {
    const windows = this.listWindows()
    const parentPid = typeof process.ppid === 'number' ? process.ppid : 0
    const isElectronWindow = (w) => w.className === ELECTRON_WINDOW_CLASS
    const isOwn = (w) => parentPid > 0 && w.pid === parentPid

    return (
      windows.find((w) => isOwn(w) && isElectronWindow(w) && w.visible && w.title) ||
      windows.find((w) => isOwn(w) && isElectronWindow(w)) ||
      windows.find((w) => isElectronWindow(w) && w.visible && DEFAULT_WINDOW_TITLE.test(w.title)) ||
      windows.find((w) => w.visible && DEFAULT_WINDOW_TITLE.test(w.title)) ||
      null
    )
  }

  isTopmost(hwnd) {
    const style = Number(this.GetWindowLongPtrW(hwnd, GWL_EXSTYLE))
    return (style & WS_EX_TOPMOST) !== 0
  }

  setTopmost(hwnd, topmost) {
    let ok = false
    try {
      ok = this.SetWindowPos(
        hwnd,
        topmost ? HWND_TOPMOST : HWND_NOTOPMOST,
        0,
        0,
        0,
        0,
        SWP_NOSIZE | SWP_NOMOVE | SWP_NOACTIVATE,
      )
    } catch (error) {
      return { ok: false, errorCode: -1, message: errorText(error) }
    }
    if (!ok) {
      let errorCode = 0
      try {
        if (this.GetLastError) errorCode = Number(this.GetLastError())
      } catch {
        errorCode = 0
      }
      return { ok: false, errorCode }
    }
    return { ok: true, topmost: this.isTopmost(hwnd) }
  }
}

class WindowPin {
  constructor(ctx) {
    this.ctx = ctx
    this.connection = ctx.get('connection')
    this.webServer = ctx.get('webServer')
    this.win32 = undefined
    this.win32Failure = null
    this.timers = new Set()
    this.disposed = false
  }

  mount() {
    this.disposed = false
    const disposers = []
    let primaryTransport = false

    const attach = (connection) => {
      if (this.disposed || !connection?.fetch?.register) return
      try {
        disposers.push(
          connection.fetch.register({
            path: ROUTE_PATH,
            methods: ['GET', 'POST'],
            requestBody: 'buffered',
            fetch: (request) => this.handleFetch(request),
          }),
        )
        primaryTransport = true
      } catch (error) {
        this.warn(`connection.fetch 通道注册失败：${errorText(error)}`)
      }
    }

    if (this.connection?.fetch?.register) {
      attach(this.connection)
    } else if (typeof this.ctx.inject === 'function') {
      try {
        disposers.push(
          this.ctx.inject(['connection'], (injected) => {
            attach(injected?.connection || this.ctx.get('connection'))
          }),
        )
      } catch (error) {
        this.warn(`等待 connection 服务失败：${errorText(error)}`)
      }
    }

    if (!primaryTransport && this.webServer?.register) {
      try {
        disposers.push(
          this.webServer.register({
            kind: 'exact',
            path: FALLBACK_ROUTE_PATH,
            handler: (req, res) => this.handleNodeRequest(req, res),
          }),
        )
      } catch (error) {
        this.warn(`webServer 兜底通道注册失败：${errorText(error)}`)
      }
    }

    this.restorePinnedState()

    return () => {
      this.disposed = true
      for (const timer of this.timers) clearTimeout(timer)
      this.timers.clear()
      for (const dispose of disposers.reverse()) {
        try {
          dispose?.()
        } catch {
          // 忽略卸载错误
        }
      }
    }
  }

  warn(message) {
    try {
      this.ctx.logger?.warn?.(`[window-pin] ${message}`)
    } catch {
      // 记录日志失败不影响主流程
    }
  }

  win32Provider() {
    if (this.win32 !== undefined) return this.win32
    try {
      const koffi = loadKoffi()
      if (!koffi) throw new Error('koffi 未找到（仅桌面版可用）')
      this.win32 = new Win32Topmost(koffi)
    } catch (error) {
      this.win32 = null
      this.win32Failure = errorText(error)
    }
    return this.win32
  }

  statePath() {
    return join(profileDirectory(), STATE_DIR_NAME, STATE_FILE_NAME)
  }

  readState() {
    try {
      const raw = readFileSync(this.statePath(), 'utf8')
      const parsed = JSON.parse(raw)
      return { pinned: Boolean(parsed?.pinned) }
    } catch {
      return { pinned: false }
    }
  }

  writeState(pinned) {
    try {
      const target = this.statePath()
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, `${JSON.stringify({ pinned: Boolean(pinned), updatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8')
    } catch (error) {
      this.warn(`保存置顶状态失败：${errorText(error)}`)
    }
  }

  snapshot() {
    const provider = this.win32Provider()
    if (!provider) {
      return { ok: true, supported: false, pinned: false, reason: this.win32Failure || 'win32-unavailable' }
    }
    const window = provider.findMainWindow()
    if (!window) {
      return { ok: true, supported: true, pinned: false, reason: 'window-not-found' }
    }
    return { ok: true, supported: true, pinned: provider.isTopmost(window.hwnd), title: window.title }
  }

  apply(desired, options = {}) {
    const provider = this.win32Provider()
    if (!provider) {
      return { ok: false, supported: false, pinned: false, reason: this.win32Failure || 'win32-unavailable' }
    }
    const window = provider.findMainWindow()
    if (!window) {
      return { ok: false, supported: true, pinned: false, reason: 'window-not-found' }
    }
    const result = provider.setTopmost(window.hwnd, desired)
    if (!result.ok) {
      return {
        ok: false,
        supported: true,
        pinned: provider.isTopmost(window.hwnd),
        reason: `win32-error-${result.errorCode}`,
      }
    }
    if (options.persist !== false) this.writeState(result.topmost)
    return { ok: true, supported: true, pinned: result.topmost }
  }

  /** 启动时恢复上次的置顶状态；窗口可能还没建好，所以带有限次重试。 */
  restorePinnedState() {
    const state = this.readState()
    if (!state.pinned) return
    let attempts = 0
    const attempt = () => {
      if (this.disposed) return
      const result = this.apply(true, { persist: false })
      if (result.ok) return
      attempts += 1
      if (attempts >= 40) return
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        attempt()
      }, 400)
      if (typeof timer.unref === 'function') timer.unref()
      this.timers.add(timer)
    }
    const first = setTimeout(() => {
      this.timers.delete(first)
      attempt()
    }, 900)
    if (typeof first.unref === 'function') first.unref()
    this.timers.add(first)
  }

  async handleFetch(request) {
    try {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return jsonResponse({ ok: false, error: { code: 'method-not-allowed', message: '仅支持 GET/POST' } }, 405)
      }
      if (request.method === 'GET') return jsonResponse(this.snapshot())

      let body = {}
      try {
        const text = await request.text()
        body = text ? JSON.parse(text) : {}
      } catch {
        return jsonResponse({ ok: false, error: { code: 'bad-json', message: '请求体不是合法 JSON' } }, 400)
      }
      return jsonResponse(this.handleAction(body))
    } catch (error) {
      return jsonResponse({ ok: false, supported: true, pinned: false, error: { code: 'internal', message: errorText(error) } }, 500)
    }
  }

  async handleNodeRequest(req, res) {
    // webServer 兜底通道不经过 Connection 的浏览器鉴权，只接受本机回环请求。
    if (!isLoopback(req.socket?.remoteAddress)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('forbidden')
      return
    }
    if (this.connection?.requestRejection) {
      const rejection = this.connection.requestRejection({ headers: req.headers })
      if (rejection) {
        res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
        res.end('forbidden')
        return
      }
    }
    try {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(this.snapshot()))
        return
      }
      if (req.method !== 'POST') {
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: { code: 'method-not-allowed', message: '仅支持 GET/POST' } }))
        return
      }
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 64 * 1024) throw new Error('请求体过大')
        chunks.push(chunk)
      }
      const text = Buffer.concat(chunks).toString('utf8')
      let body = {}
      try {
        body = text ? JSON.parse(text) : {}
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: { code: 'bad-json', message: '请求体不是合法 JSON' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(this.handleAction(body)))
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify({ ok: false, error: { code: 'internal', message: errorText(error) } }))
    }
  }

  handleAction(body) {
    const action = typeof body?.action === 'string' ? body.action : 'toggle'
    if (action === 'set') {
      if (typeof body.pinned !== 'boolean') {
        return { ok: false, supported: true, pinned: this.snapshot().pinned, error: { code: 'bad-request', message: '缺少 pinned' } }
      }
      return this.apply(body.pinned)
    }
    if (action === 'toggle') {
      const current = this.snapshot()
      if (!current.supported) return { ...current, ok: false }
      return this.apply(!current.pinned)
    }
    return { ok: false, supported: true, pinned: this.snapshot().pinned, error: { code: 'bad-action', message: `未知动作：${action}` } }
  }
}

export function apply(ctx) {
  const plugin = new WindowPin(ctx)
  ctx.effect(() => plugin.mount(), 'window-pin: 置顶按钮与 Win32 通道')
}
