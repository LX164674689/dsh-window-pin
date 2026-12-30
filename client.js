/**
 * Window Pin（置顶）— 浏览器半边
 *
 * 在 shell.overlay（横跨整个窗口的浮层）里渲染一个按钮，把它钉在系统窗口控制按钮
 * （最小化 / 最大化 / 关闭）左侧，外观与行为尽量贴近原生标题栏按钮。
 *
 * 与 Host 的通信走同源 HTTP：desktop 外壳会把 dsh-app://app 下未知路径转发给
 * Host 的 HTTP 服务并带上鉴权 Cookie，因此这里 fetch('/api/window-pin') 即可。
 */
window.__ModuleLoader__.load({
  id: 'dsh-window-pin',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const ROUTES = ['/api/window-pin', '/window-pin-api']
    let resolvedEndpoint = null

    const PIN_PATH =
      'M14 4v5c0 1.12.37 2.16 1 3H9c.65-.86 1-1.9 1-3V4h4m3-2H7c-.55 0-1 .45-1 1s.45 1 1 1h1v5c0 1.66-1.34 3-3 3v2h5.97v7l1 1 1-1v-7H19v-2c-1.66 0-3-1.34-3-3V4h1c.55 0 1-.45 1-1s-.45-1-1-1z'

    const zh = {
      pin: '置顶窗口',
      unpin: '取消置顶',
      unsupported: '当前环境不支持窗口置顶',
      windowNotFound: '暂时没找到窗口，稍后再试',
    }
    const en = {
      pin: 'Always on top',
      unpin: 'Stop keeping on top',
      unsupported: 'Always-on-top is not available here',
      windowNotFound: 'Window not found, try again shortly',
    }

    const CSS = [
      '.dshwp-btn{position:fixed;top:0;right:var(--dshwp-right,140px);height:var(--dshwp-height,40px);width:46px;',
      'display:none;align-items:center;justify-content:center;padding:0;margin:0;border:0;background:transparent;',
      'color:inherit;font:inherit;line-height:0;cursor:default;pointer-events:auto;z-index:2147483000;',
      '-webkit-app-region:no-drag;-webkit-user-select:none;user-select:none;',
      'transition:background-color .12s ease,color .12s ease}',
      'html[data-windows-titlebar] .dshwp-btn{display:flex}',
      'html[data-windows-titlebar][data-fullscreen] .dshwp-btn{display:none}',
      '.dshwp-btn:hover{background:color-mix(in srgb,currentColor 16%,transparent)}',
      '.dshwp-btn:active{background:color-mix(in srgb,currentColor 26%,transparent)}',
      '.dshwp-btn:focus-visible{outline:1px solid color-mix(in srgb,currentColor 55%,transparent);outline-offset:-2px}',
      '.dshwp-btn[aria-pressed="true"]{color:#6fb2ff;background:color-mix(in srgb,#4d94ff 18%,transparent)}',
      '.dshwp-btn[aria-pressed="true"]:hover{background:color-mix(in srgb,#4d94ff 30%,transparent)}',
      '.dshwp-btn[data-busy="true"]{opacity:.55}',
      '.dshwp-btn svg{width:16px;height:16px;display:block}',
    ].join('')

    /** 量出系统窗口控制按钮占据的宽度，以及标题栏高度（env() 不支持时退回 Windows 默认值）。 */
    function measureChrome() {
      const probe = document.createElement('div')
      probe.style.cssText =
        'position:fixed;left:0;top:0;width:env(titlebar-area-width,0px);height:env(titlebar-area-height,0px);' +
        'visibility:hidden;pointer-events:none;opacity:0'
      document.body.appendChild(probe)
      let rect = null
      try {
        rect = probe.getBoundingClientRect()
      } finally {
        probe.remove()
      }
      const controlsWidth =
        rect && rect.width > 0 ? Math.max(0, window.innerWidth - rect.width) : 138
      const height = rect && rect.height > 0 ? rect.height : 40
      return { right: Math.max(0, Math.round(controlsWidth)), height: Math.round(height) }
    }

    async function callApi(method, body) {
      const candidates = resolvedEndpoint ? [resolvedEndpoint] : ROUTES.slice()
      let lastError = null
      for (let index = 0; index < candidates.length; index += 1) {
        const endpoint = candidates[index]
        const init = { method, headers: {} }
        if (body !== undefined) {
          init.headers['content-type'] = 'application/json'
          init.body = JSON.stringify(body)
        }
        try {
          const response = await fetch(endpoint, init)
          if (response.status === 404 && index < candidates.length - 1) {
            lastError = new Error(`404 ${endpoint}`)
            continue
          }
          if (!response.ok && response.status >= 500) {
            lastError = new Error(`${response.status} ${endpoint}`)
            continue
          }
          resolvedEndpoint = endpoint
          const data = await response.json()
          return data
        } catch (error) {
          lastError = error
        }
      }
      throw lastError || new Error('window-pin: request failed')
    }

    function PinButton(props) {
      const t = props.t
      const [pinned, setPinned] = React.useState(false)
      const [supported, setSupported] = React.useState(true)
      const [reason, setReason] = React.useState('')
      const [busy, setBusy] = React.useState(false)
      const [chrome, setChrome] = React.useState(() => {
        try {
          return measureChrome()
        } catch (error) {
          return { right: 138, height: 40 }
        }
      })

      React.useEffect(() => {
        let alive = true
        const update = () => {
          if (!alive) return
          try {
            setChrome(measureChrome())
          } catch (error) {
            // 量取失败时保持上一次结果
          }
        }
        update()
        const settle = window.setTimeout(update, 80)
        window.addEventListener('resize', update)
        callApi('GET')
          .then((data) => {
            if (!alive || !data) return
            setSupported(data.supported !== false)
            setPinned(Boolean(data.pinned))
            setReason(typeof data.reason === 'string' ? data.reason : '')
          })
          .catch(() => {})
        return () => {
          alive = false
          window.clearTimeout(settle)
          window.removeEventListener('resize', update)
        }
      }, [])

      const toggle = React.useCallback(async () => {
        if (busy) return
        setBusy(true)
        try {
          const data = await callApi('POST', { action: 'toggle' })
          if (data) {
            if (typeof data.supported === 'boolean') setSupported(data.supported)
            if (typeof data.pinned === 'boolean') setPinned(data.pinned)
            setReason(typeof data.reason === 'string' ? data.reason : '')
          }
        } catch (error) {
          // 保持原状态，等待下一次点击重试
        } finally {
          setBusy(false)
        }
      }, [busy])

      if (!supported) return null

      const label = pinned ? t('unpin') : reason === 'window-not-found' ? t('windowNotFound') : t('pin')

      return h(
        React.Fragment,
        null,
        h('style', { key: 'style' }, CSS),
        h(
          'button',
          {
            key: 'button',
            type: 'button',
            className: 'dshwp-btn',
            title: label,
            'aria-label': label,
            'aria-pressed': pinned ? 'true' : 'false',
            'data-busy': busy ? 'true' : 'false',
            'data-testid': 'window-pin-button',
            style: {
              '--dshwp-right': `${chrome.right}px`,
              '--dshwp-height': `${chrome.height}px`,
            },
            onClick: toggle,
            onMouseDown: (event) => event.preventDefault(),
          },
          h(
            'svg',
            { viewBox: '0 0 24 24', 'aria-hidden': 'true', focusable: 'false' },
            h('path', {
              d: PIN_PATH,
              fill: pinned ? 'currentColor' : 'none',
              stroke: 'currentColor',
              strokeWidth: pinned ? 0 : 1.6,
              strokeLinejoin: 'round',
            }),
          ),
        ),
      )
    }

    function apply(ctx) {
      const t = ctx.locale.bind('windowPin')
      ctx.effect(() => ctx.locale.register('windowPin', 'zh', zh), 'window-pin: zh 文案')
      ctx.effect(() => ctx.locale.register('windowPin', 'en', en), 'window-pin: en 文案')
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          { name: 'shell.overlay', id: 'window-pin', order: 120 },
          () => h(PinButton, { t }),
        ),
      )
    }

    return { inject: ['slots', 'locale'], apply }
  },
})
