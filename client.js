/**
 * Client half of dsh-wiremagic.
 *
 * Registers:
 *  - a sidebar icon in `sidebar.panellist` with id `wiremagic`;
 *  - the main page in `main` with the same key, so clicking the icon opens it.
 *
 * The page polls the Host plugin's same-origin custom routes
 * (`/wiremagic-bridge/status`, `/preview.png`, `/action`) to show the Agent
 * Bridge connection, the active WireMagic project, and a live canvas PNG.
 *
 * Loaded as a lazy factory by the Harness client module loader.
 */
window.__ModuleLoader__.load({
  id: 'dsh-wiremagic',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const NS = 'wiremagic'
    const PANEL_ID = 'wiremagic'
    const BASE = '/wiremagic-bridge'
    const ACTION_HEADER = 'x-wiremagic-action'
    const POLL_MS = 4000

    const zh = {
      panel: 'WireMagic',
      title: 'WireMagic 画布',
      subtitle: '通过 Agent Bridge 直接操作本机 WireMagic 桌面应用',
      status: '连接状态',
      connected: '已连接',
      disconnected: '未连接',
      connecting: '连接中…',
      openApp: '打开 WireMagic',
      connect: '自动连接',
      connectClipboard: '从剪贴板连接',
      reconnect: '重新连接',
      refresh: '刷新',
      bridge: 'Bridge',
      tokenSource: 'Token 来源',
      tools: '可用工具',
      server: '服务端',
      project: '当前项目',
      projectUntitled: '未命名项目',
      unsaved: '尚未保存',
      dirty: '有未保存修改',
      clean: '已保存',
      pages: '页面',
      controls: '控件',
      activePage: '当前页',
      preview: '画布预览',
      previewEmpty: '暂无预览：请确认 WireMagic 中已打开一个项目窗口。',
      previewFailed: '预览加载失败，点刷新重试。',
      setupTitle: '连接 WireMagic Agent Bridge',
      setupSteps: [
        '打开 WireMagic 桌面应用（1.0.5 或更新版本）。',
        '进入 设置 → Agent Bridge，开启服务并选择「允许编辑」。',
        '点「复制配置」，回到这里点「从剪贴板连接」。'
      ],
      errorTitle: '连接提示',
      tipsTitle: '在对话中这样使用',
      tips: [
        '画一张用户登录流程图，包含开始、输入校验、失败提示和成功页。',
        '画一个订单系统架构图：客户端、API 服务、数据库、缓存、消息队列。',
        '把当前 WireMagic 画布导出来并检查布局。'
      ],
      nativeOn: '原生连线可用',
      nativeOnMcp: '原生连线可用（MCP）',
      nativeOff: '原生连线不可用（将使用标注箭头）',
      live: '实时更新',
      footerInjected: 'DSH 集成已注入',
      footerFallback: '未收到 index 注入（回退读取）',
      actionOk: '操作完成',
      actionError: '操作失败',
      loading: '正在读取状态…',
      statusError: '无法读取 Host 状态'
    }
    const en = {
      panel: 'WireMagic',
      title: 'WireMagic Canvas',
      subtitle: 'Operate the running WireMagic desktop app through its Agent Bridge',
      status: 'Connection',
      connected: 'Connected',
      disconnected: 'Disconnected',
      connecting: 'Connecting…',
      openApp: 'Open WireMagic',
      connect: 'Auto connect',
      connectClipboard: 'Connect from clipboard',
      reconnect: 'Reconnect',
      refresh: 'Refresh',
      bridge: 'Bridge',
      tokenSource: 'Token source',
      tools: 'Tools',
      server: 'Server',
      project: 'Project',
      projectUntitled: 'Untitled project',
      unsaved: 'Not saved yet',
      dirty: 'Unsaved changes',
      clean: 'Saved',
      pages: 'Pages',
      controls: 'Controls',
      activePage: 'Active page',
      preview: 'Canvas preview',
      previewEmpty: 'No preview yet: make sure a project window is open in WireMagic.',
      previewFailed: 'Preview failed to load. Click refresh to retry.',
      setupTitle: 'Connect the WireMagic Agent Bridge',
      setupSteps: [
        'Open the WireMagic desktop app (1.0.5 or newer).',
        'Go to Settings → Agent Bridge, enable it and choose "Allow editing".',
        'Click "Copy config", then click "Connect from clipboard" here.'
      ],
      errorTitle: 'Connection note',
      tipsTitle: 'Try this in chat',
      tips: [
        'Draw a user login flow with start, validation, failure and success states.',
        'Draw an order-system architecture: client, API service, database, cache, queue.',
        'Export the current WireMagic canvas and check its layout.'
      ],
      nativeOn: 'Native connections available',
      nativeOnMcp: 'Native connections available (MCP)',
      nativeOff: 'Native connections unavailable (annotation arrows will be used)',
      live: 'Live updates',
      footerInjected: 'DSH integration injected',
      footerFallback: 'Index injection missing (fallback mode)',
      actionOk: 'Action completed',
      actionError: 'Action failed',
      loading: 'Reading status…',
      statusError: 'Cannot read Host status'
    }

    const TAG_ID = 'dsh-wiremagic/Panel.css'
    const css = `
.WmPage{box-sizing:border-box;height:100%;min-height:0;overflow:auto;display:flex;flex-direction:column;align-items:center;gap:18px;padding:0 clamp(20px,3vw,44px) 40px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);font-family:var(--dsw-font-family,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif);font-size:14px;line-height:22px}
.WmPage>*{width:100%;max-width:1040px}
.WmHead{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:16px;padding-top:26px}
.WmHeadMain{display:flex;align-items:center;gap:12px;min-width:0}
.WmLogo{flex:none;width:32px;height:32px;border-radius:9px;background:linear-gradient(135deg,#4338ca,#0e7490);display:flex;align-items:center;justify-content:center;color:#fff}
.WmTitle{margin:0;font-size:20px;font-weight:500;line-height:28px}
.WmSubtitle{margin:2px 0 0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.WmActions{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.WmButton{height:32px;padding:0 12px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2,rgba(128,128,128,.28));background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;cursor:pointer;white-space:nowrap}
.WmButton:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,.08))}
.WmButton:disabled{opacity:.5;cursor:default}
.WmButton:focus-visible{outline:2px solid var(--dsw-alias-brand-primary,#4338ca);outline-offset:1px}
.WmPrimary{border-color:transparent;background:var(--dsw-alias-brand-primary,#4338ca);color:#fff}
.WmPrimary:hover:not(:disabled){background:var(--dsw-alias-brand-primary,#4338ca);opacity:.9}
.WmCard{border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));border-radius:12px;background:var(--dsw-alias-bg-layer-1);padding:16px;display:flex;flex-direction:column;gap:10px;box-sizing:border-box}
.WmCardHead{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.WmCardTitle{margin:0;font-size:14px;font-weight:500;line-height:22px}
.WmBadge{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.WmDot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-state-idle-primary,#9ca3af)}
.WmDotOn{background:var(--dsw-alias-state-success-primary,#16a34a)}
.WmDotBusy{background:var(--dsw-alias-state-warn-primary,#d97706)}
.WmDotErr{background:var(--dsw-alias-state-error-primary,#dc2626)}
.WmGrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.WmField{display:flex;flex-direction:column;gap:2px;min-width:0}
.WmLabel{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.WmValue{color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;overflow-wrap:anywhere}
.WmMono{font-family:var(--ds-font-family-code,"SF Mono",Menlo,monospace);font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary);overflow-wrap:anywhere}
.WmNote{display:flex;gap:8px;align-items:flex-start;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;margin:0}
.WmSteps{margin:0;padding-left:20px;display:flex;flex-direction:column;gap:4px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.WmPreview{display:block;width:100%;height:auto;border-radius:8px;border:.5px solid var(--dsw-alias-border-l1,rgba(128,128,128,.22));background:var(--dsw-alias-bg-layer-2,rgba(0,0,0,.02))}
.WmPreviewBox{display:flex;align-items:center;justify-content:center;min-height:220px;border:.5px dashed var(--dsw-alias-border-l2,rgba(128,128,128,.28));border-radius:8px;color:var(--dsw-alias-label-secondary);font-size:13px;text-align:center;padding:16px;box-sizing:border-box}
.WmTips{display:flex;flex-direction:column;gap:6px;margin:0;padding-left:20px;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}
.WmFooter{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;opacity:.85}
.WmRow{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
`
    if (
      typeof document !== 'undefined' &&
      document.querySelector('style[data-plugin-css=' + JSON.stringify(TAG_ID) + ']') === null
    ) {
      const tag = document.createElement('style')
      tag.dataset.plugin = 'dsh-wiremagic'
      tag.dataset.pluginCss = TAG_ID
      tag.textContent = css
      document.head.appendChild(tag)
    }

    /** Read the browser bootstrap injected by the Host through webserver/index-inject. */
    function readBoot() {
      const boot = typeof window !== 'undefined' ? window.__DSH_WIREMAGIC_BOOT__ : undefined
      const base = boot && typeof boot.base === 'string' ? boot.base : BASE
      const origin = boot && typeof boot.origin === 'string' ? boot.origin : ''
      return {
        base,
        origin,
        apiBase: origin === '' ? base : origin + base,
        injected: Boolean(boot && typeof boot.base === 'string')
      }
    }

    /** Sidebar icon: a small flow diagram that inherits the host row color. */
    function WireMagicPanelIcon({ size = 16 }) {
      return h(
        'svg',
        {
          viewBox: '0 0 24 24',
          width: size,
          height: size,
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.6,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
          style: { display: 'block' }
        },
        h('rect', { x: 3.5, y: 3.5, width: 7, height: 5, rx: 1.4 }),
        h('rect', { x: 13.5, y: 3.5, width: 7, height: 5, rx: 1.4 }),
        h('rect', { x: 8.5, y: 15.5, width: 7, height: 5, rx: 1.4 }),
        h('path', { d: 'M7 8.5v3.1a1.4 1.4 0 0 0 1.4 1.4h7.2a1.4 1.4 0 0 0 1.4-1.4V8.5' }),
        h('path', { d: 'M12 13v2.5' })
      )
    }

    /** Status dot class for one connection phase. */
    function dotClass(status) {
      if (status.connected) return 'WmDot WmDotOn'
      if (status.phase === 'connecting') return 'WmDot WmDotBusy'
      if (status.error) return 'WmDot WmDotErr'
      return 'WmDot'
    }

    /** Compact connection label. */
    function statusLabel(t, status) {
      if (status.connected) return t('connected')
      if (status.phase === 'connecting') return t('connecting')
      return t('disconnected')
    }

    /** Main WireMagic page. */
    function WireMagicPage(props) {
      const fallbackT = (key) => zh[key] ?? en[key] ?? key
      const t = typeof props.t === 'function' ? props.t : fallbackT
      const boot = React.useMemo(readBoot, [])
      const [status, setStatus] = React.useState({ kind: 'loading' })
      const [previewNonce, setPreviewNonce] = React.useState(0)
      const [previewFailed, setPreviewFailed] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(null)
      const alive = React.useRef(true)
      const lastPreviewAt = React.useRef(null)

      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
        }
      }, [])

      const loadStatus = React.useCallback(
        async (refresh = false) => {
          try {
            const suffix = refresh ? '?refresh=1' : ''
            const response = await fetch(boot.apiBase + '/status' + suffix, {
              headers: { accept: 'application/json' },
              cache: 'no-store'
            })
            if (!response.ok) throw new Error('HTTP ' + response.status)
            const json = await response.json()
            if (!alive.current) return
            setStatus({ kind: 'ready', json })
            const next = json && json.status ? json.status : null
            if (next && next.previewAt !== lastPreviewAt.current) {
              lastPreviewAt.current = next.previewAt
              setPreviewNonce((value) => value + 1)
            }
          } catch (error) {
            if (alive.current) setStatus({ kind: 'error', error: String(error) })
          }
        },
        [boot.apiBase]
      )

      React.useEffect(() => {
        loadStatus(true)
        const timer = window.setInterval(() => loadStatus(false), POLL_MS)
        return () => window.clearInterval(timer)
      }, [loadStatus])

      React.useEffect(() => {
        fetch(boot.apiBase + '/mounted', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          keepalive: true
        }).catch(() => {})
      }, [boot.apiBase])

      const runAction = React.useCallback(
        async (action) => {
          setBusy(action)
          setNotice(null)
          try {
            const response = await fetch(boot.apiBase + '/action', {
              method: 'POST',
              headers: { 'content-type': 'application/json', [ACTION_HEADER]: '1' },
              body: JSON.stringify({ action })
            })
            const json = await response.json().catch(() => ({}))
            if (!response.ok) throw new Error(json.error || 'HTTP ' + response.status)
            if (json && json.status) setStatus({ kind: 'ready', json })
            setPreviewFailed(false)
            setPreviewNonce((value) => value + 1)
            setNotice({ ok: true, text: t('actionOk') })
            window.setTimeout(() => loadStatus(true), 600)
          } catch (error) {
            if (alive.current) setNotice({ ok: false, text: t('actionError') + ': ' + String(error) })
          } finally {
            if (alive.current) setBusy(null)
          }
        },
        [boot.apiBase, loadStatus, t]
      )

      const data = status.kind === 'ready' ? status.json : null
      const st = data && data.status ? data.status : null
      const connected = Boolean(st && st.connected)
      const project = st && st.project ? st.project : null
      const error = st && st.error ? st.error : null
      const canConnect = busy === null
      const previewUrl = boot.apiBase + '/preview.png?t=' + previewNonce

      return h(
        'div',
        { className: 'WmPage', 'data-wiremagic-page': true },
        h(
          'header',
          { className: 'WmHead' },
          h(
            'div',
            { className: 'WmHeadMain' },
            h('div', { className: 'WmLogo', 'aria-hidden': true }, h(WireMagicPanelIcon, { size: 20 })),
            h(
              'div',
              null,
              h('h1', { className: 'WmTitle' }, t('title')),
              h('p', { className: 'WmSubtitle' }, t('subtitle'))
            )
          ),
          h(
            'div',
            { className: 'WmActions' },
            h(
              'span',
              { className: 'WmBadge' },
              h('span', { className: dotClass(st || {}) }),
              h('span', null, st ? statusLabel(t, st) : t('loading'))
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'WmButton',
                disabled: busy !== null,
                onClick: () => runAction('open-app')
              },
              t('openApp')
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'WmButton',
                disabled: busy !== null,
                onClick: () => runAction('refresh')
              },
              t('refresh')
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'WmButton WmPrimary',
                disabled: !canConnect,
                onClick: () => runAction(connected ? 'refresh' : 'connect')
              },
              connected ? t('reconnect') : t('connect')
            )
          )
        ),

        status.kind === 'loading' &&
          h('section', { className: 'WmCard' }, h('p', { className: 'WmNote' }, t('loading'))),
        status.kind === 'error' &&
          h(
            'section',
            { className: 'WmCard' },
            h('h2', { className: 'WmCardTitle' }, t('statusError')),
            h('p', { className: 'WmMono' }, String(status.error))
          ),

        st !== null &&
          h(
            'section',
            { className: 'WmCard' },
            h(
              'div',
              { className: 'WmCardHead' },
              h('h2', { className: 'WmCardTitle' }, t('status')),
              h(
                'span',
                { className: 'WmBadge' },
                h(
                  'span',
                  {
                    className:
                      'WmDot ' +
                      (st.nativeConnectionPatching || st.nativeConnectionTools
                        ? 'WmDotOn'
                        : 'WmDotBusy')
                  }
                ),
                h(
                  'span',
                  null,
                  st.nativeConnectionTools
                    ? t('nativeOnMcp')
                    : st.nativeConnectionPatching
                      ? t('nativeOn')
                      : t('nativeOff')
                )
              )
            ),
            h(
              'div',
              { className: 'WmGrid' },
              h(
                'div',
                { className: 'WmField' },
                h('span', { className: 'WmLabel' }, t('bridge')),
                h('span', { className: 'WmValue' }, st.bridgeUrl || '—')
              ),
              h(
                'div',
                { className: 'WmField' },
                h('span', { className: 'WmLabel' }, t('tokenSource')),
                h('span', { className: 'WmValue' }, st.tokenSource || '—')
              ),
              h(
                'div',
                { className: 'WmField' },
                h('span', { className: 'WmLabel' }, t('server')),
                h(
                  'span',
                  { className: 'WmValue' },
                  st.server ? (st.server.name || 'WireMagic') + ' · ' + (st.server.version || '?') : '—'
                )
              ),
              h(
                'div',
                { className: 'WmField' },
                h('span', { className: 'WmLabel' }, t('tools')),
                h('span', { className: 'WmValue' }, String(st.toolCount ?? 0))
              )
            ),
            project !== null &&
              h(
                'div',
                null,
                h(
                  'div',
                  { className: 'WmGrid' },
                  h(
                    'div',
                    { className: 'WmField' },
                    h('span', { className: 'WmLabel' }, t('project')),
                    h('span', { className: 'WmValue' }, project.name || t('projectUntitled'))
                  ),
                  h(
                    'div',
                    { className: 'WmField' },
                    h('span', { className: 'WmLabel' }, t('activePage')),
                    h(
                      'span',
                      { className: 'WmValue' },
                      (project.activePageName || '—') +
                        ' · ' +
                        String(project.pageCount ?? 0) +
                        ' ' +
                        t('pages')
                    )
                  ),
                  h(
                    'div',
                    { className: 'WmField' },
                    h('span', { className: 'WmLabel' }, t('controls')),
                    h('span', { className: 'WmValue' }, String(project.controlCount ?? 0))
                  ),
                  h(
                    'div',
                    { className: 'WmField' },
                    h('span', { className: 'WmLabel' }, t('status')),
                    h('span', { className: 'WmValue' }, project.dirty ? t('dirty') : t('clean'))
                  )
                ),
                h(
                  'p',
                  { className: 'WmMono', style: { margin: 0 } },
                  project.filePath || t('unsaved')
                )
              ),
            error !== null &&
              h(
                'div',
                null,
                h('p', { className: 'WmNote' }, h('strong', null, error.message)),
                Array.isArray(error.steps) && error.steps.length > 0
                  ? h(
                      'ol',
                      { className: 'WmSteps' },
                      error.steps.map((step, index) => h('li', { key: 'step-' + index }, step))
                    )
                  : null
              ),
            !connected &&
              h(
                'div',
                null,
                h('h3', { className: 'WmCardTitle', style: { margin: '4px 0 0' } }, t('setupTitle')),
                h(
                  'ol',
                  { className: 'WmSteps' },
                  t('setupSteps').map((step, index) => h('li', { key: 'setup-' + index }, step))
                ),
                h(
                  'div',
                  { className: 'WmRow' },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'WmButton WmPrimary',
                      disabled: busy !== null,
                      onClick: () => runAction('connect')
                    },
                    t('connect')
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'WmButton',
                      disabled: busy !== null,
                      onClick: () => runAction('connect-clipboard')
                    },
                    t('connectClipboard')
                  ),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'WmButton',
                      disabled: busy !== null,
                      onClick: () => runAction('open-app')
                    },
                    t('openApp')
                  )
                )
              ),
            notice !== null &&
              h(
                'p',
                { className: 'WmNote' },
                h('span', { className: 'WmDot ' + (notice.ok ? 'WmDotOn' : 'WmDotErr') }),
                h('span', null, notice.text)
              )
          ),

        h(
          'section',
          { className: 'WmCard' },
          h(
            'div',
            { className: 'WmCardHead' },
            h('h2', { className: 'WmCardTitle' }, t('preview')),
            h(
              'button',
              {
                type: 'button',
                className: 'WmButton',
                disabled: busy !== null,
                onClick: () => {
                  setPreviewFailed(false)
                  setPreviewNonce((value) => value + 1)
                  loadStatus(true)
                }
              },
              t('refresh')
            )
          ),
          connected && !previewFailed
            ? h('img', {
                className: 'WmPreview',
                alt: t('preview'),
                src: previewUrl,
                onError: () => setPreviewFailed(true)
              })
            : h(
                'div',
                { className: 'WmPreviewBox' },
                h('span', null, previewFailed ? t('previewFailed') : t('previewEmpty'))
              )
        ),

        h(
          'section',
          { className: 'WmCard' },
          h('h2', { className: 'WmCardTitle' }, t('tipsTitle')),
          h(
            'ul',
            { className: 'WmTips' },
            t('tips').map((tip, index) => h('li', { key: 'tip-' + index }, tip))
          )
        ),

        h(
          'footer',
          { className: 'WmFooter' },
          h('span', null, boot.injected ? t('footerInjected') : t('footerFallback')),
          h(
            'span',
            null,
            st && st.panel
              ? 'panel: ' +
                  (st.panel.activated ? 'activated' : 'pending') +
                  ' · mounted ' +
                  String(st.panel.mounted ?? 0)
              : ''
          )
        )
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'wiremagic: dictionaries')
        const t = ctx.locale.bind(NS)
        const live = { icon: false, page: false }

        ctx.slots.inject('sidebar.panellist', () => {
          const dispose = ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: PANEL_ID,
              order: 30,
              label: () => t('panel'),
              locale: NS
            },
            WireMagicPanelIcon
          )
          live.icon = true
          return dispose
        })

        ctx.slots.inject('main', () => {
          const dispose = ctx.slots.register(
            {
              name: 'main',
              key: PANEL_ID,
              locale: NS
            },
            WireMagicPage
          )
          live.page = true
          return dispose
        })

        // Diagnostic activation report; the Host exposes it in /status so the
        // plugin can be verified without browser control.
        ctx.effect(() => {
          const timer = window.setTimeout(() => {
            fetch((readBoot().apiBase || BASE) + '/activated', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...live, boot: readBoot().injected, page: true }),
              keepalive: true
            }).catch(() => {})
          }, 600)
          return () => window.clearTimeout(timer)
        }, 'wiremagic: activation report')
      }
    }
  }
})
