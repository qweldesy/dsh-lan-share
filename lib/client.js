window.__ModuleLoader__.load({
  id: `dsh-lan-share`,
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const h = React.createElement

    // The guest shows the host's UI in an iframe; that inner copy must not
    // register a second sync button/overlay on top of the host's own one.
    const EMBEDDED = (() => {
      try {
        return window.self !== window.top
      } catch {
        return true
      }
    })()

    const NAME = 'dsh-lan-share'

    const COLORS = {
      bg: 'rgba(24, 24, 28, 0.97)',
      border: 'rgba(255, 255, 255, 0.12)',
      text: '#f2f2f4',
      muted: 'rgba(255, 255, 255, 0.55)',
      accent: '#6c8cff',
      danger: '#ff7b72',
      ok: '#4ec9a8',
    }

    const store = {
      state: {
        status: null,
        peers: [],
        busy: '',
        error: '',
        panelOpen: false,
        overlayOpen: false,
        selected: null,
        pin: '',
      },
    }

    const listeners = new Set()

    function set(patch) {
      store.state = { ...store.state, ...patch }
      for (const listener of listeners) listener()
    }

    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }

    function snapshot() {
      return store.state
    }

    async function api(path, body) {
      const response = await fetch(`/lan-share/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        credentials: 'same-origin',
      })
      const text = await response.text()
      let data = {}
      try {
        data = text ? JSON.parse(text) : {}
      } catch {
        data = { error: text }
      }
      if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`)
      return data
    }

    const ERROR_TEXT = {
      'wrong-pin': 'Неверный PIN.',
      'sharing-disabled': 'На этом устройстве не включён общий доступ.',
      'too-many-attempts': 'Слишком много попыток. Подождите минуту.',
      'device-unreachable': 'Устройство не отвечает.',
      'host-and-pin-required': 'Нужны адрес и PIN.',
      'pair-failed': 'Не удалось подключиться.',
    }

    function errorText(error) {
      const message = String((error && error.message) || error)
      return ERROR_TEXT[message] || message
    }

    async function refresh() {
      try {
        const status = await api('status')
        set({ status })
      } catch (error) {
        set({ error: errorText(error) })
      }
    }

    // -------------------------------------------------------------------------
    // Small presentational pieces
    // -------------------------------------------------------------------------

    function useStore() {
      return React.useSyncExternalStore(subscribe, snapshot, snapshot)
    }

    function Dot({ color }) {
      return h('span', {
        style: {
          display: 'inline-block',
          width: 7,
          height: 7,
          borderRadius: 999,
          background: color,
          marginRight: 6,
          verticalAlign: 'middle',
          flex: 'none',
        },
      })
    }

    function Button({ children, onClick, disabled, kind, title }) {
      const primary = kind === 'primary'
      const danger = kind === 'danger'
      return h(
        'button',
        {
          type: 'button',
          title,
          disabled,
          onClick,
          style: {
            appearance: 'none',
            border: `1px solid ${primary || danger ? 'transparent' : COLORS.border}`,
            background: primary ? COLORS.accent : danger ? 'rgba(255,123,114,0.14)' : 'rgba(255,255,255,0.06)',
            color: danger ? COLORS.danger : primary ? '#fff' : COLORS.text,
            borderRadius: 8,
            padding: '6px 11px',
            fontSize: 12.5,
            lineHeight: '18px',
            cursor: disabled ? 'default' : 'pointer',
            opacity: disabled ? 0.5 : 1,
            fontWeight: primary ? 600 : 500,
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
          },
        },
        children,
      )
    }

    function Field(props) {
      return h('input', {
        ...props,
        style: {
          background: 'rgba(0,0,0,0.35)',
          border: `1px solid ${COLORS.border}`,
          color: COLORS.text,
          borderRadius: 8,
          padding: '6px 9px',
          fontSize: 13,
          fontFamily: 'inherit',
          width: '100%',
          boxSizing: 'border-box',
          outline: 'none',
          ...(props.style || {}),
        },
      })
    }

    function Section({ title, children, action }) {
      return h(
        'div',
        { style: { padding: '11px 13px', borderTop: `1px solid ${COLORS.border}` } },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              marginBottom: 9,
            },
          },
          h(
            'div',
            {
              style: {
                fontSize: 10.5,
                fontWeight: 650,
                letterSpacing: '0.06em',
                textTransform: 'uppercase',
                color: COLORS.muted,
              },
            },
            title,
          ),
          action || null,
        ),
        children,
      )
    }

    // -------------------------------------------------------------------------
    // Header action
    // -------------------------------------------------------------------------

    function HeaderAction() {
      const state = useStore()
      const status = state.status
      const connected = (status && status.connected) || null
      const sharing = Boolean(status && status.sharing)
      const active = Boolean(connected || sharing)
      return h(
        'button',
        {
          type: 'button',
          title: 'Синхронизация с другим устройством',
          onClick: () => {
            set({ panelOpen: !state.panelOpen, error: '' })
            if (!state.panelOpen) void refresh()
          },
          style: {
            appearance: 'none',
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
            height: 28,
            padding: '0 10px',
            margin: '0 2px',
            border: `1px solid ${active ? 'rgba(108,140,255,0.5)' : COLORS.border}`,
            background: active ? 'rgba(108,140,255,0.16)' : 'transparent',
            color: active ? '#cfd9ff' : COLORS.muted,
            borderRadius: 999,
            fontSize: 12,
            cursor: 'pointer',
            fontFamily: 'inherit',
            whiteSpace: 'nowrap',
          },
        },
        h('span', {
          style: {
            width: 6,
            height: 6,
            borderRadius: 999,
            background: connected ? COLORS.ok : sharing ? COLORS.accent : 'rgba(255,255,255,0.3)',
            flex: 'none',
          },
        }),
        'Синхронизация',
      )
    }

    // -------------------------------------------------------------------------
    // Panel
    // -------------------------------------------------------------------------

    function Panel() {
      const state = useStore()
      const status = state.status
      const [copied, setCopied] = React.useState(false)
      const [manualOpen, setManualOpen] = React.useState(false)
      const [manualAddress, setManualAddress] = React.useState('')

      React.useEffect(() => {
        void refresh()
        const timer = setInterval(() => {
          if (store.state.panelOpen) void refresh()
        }, 1500)
        return () => clearInterval(timer)
      }, [])

      React.useEffect(() => {
        if (!state.panelOpen) return undefined
        const onKey = (event) => {
          if (event.key === 'Escape') set({ panelOpen: false })
        }
        window.addEventListener('keydown', onKey)
        return () => window.removeEventListener('keydown', onKey)
      }, [state.panelOpen])

      const sharing = Boolean(status && status.sharing)
      const connected = (status && status.connected) || null
      const pin = (status && status.pin) || ''

      const copyPin = async () => {
        try {
          await navigator.clipboard.writeText(pin)
          setCopied(true)
          setTimeout(() => setCopied(false), 1200)
        } catch {
          setCopied(false)
        }
      }

      const toggleShare = async () => {
        set({ busy: 'share', error: '' })
        try {
          set({ status: await api('share', { enabled: !sharing }) })
        } catch (error) {
          set({ error: errorText(error) })
        } finally {
          set({ busy: '' })
        }
      }

      const discover = async () => {
        set({ busy: 'discover', error: '', peers: [] })
        try {
          const result = await api('discover', {})
          set({ peers: result.peers || [] })
          if (!(result.peers || []).length) {
            set({
              error: 'Устройства не найдены. Включите общий доступ на другом устройстве и проверьте, что оба в одной сети.',
            })
          }
        } catch (error) {
          set({ error: errorText(error) })
        } finally {
          set({ busy: '' })
        }
      }

      const connect = async (peer) => {
        if (!state.pin.trim()) {
          set({ error: 'Введите PIN с другого устройства.' })
          return
        }
        set({ busy: 'connect', error: '' })
        try {
          const next = await api('pair', { host: peer.host, port: peer.port, pin: state.pin.trim() })
          set({ status: next, overlayOpen: true, selected: null, pin: '', panelOpen: false })
        } catch (error) {
          set({ error: errorText(error) })
        } finally {
          set({ busy: '' })
        }
      }

      const connectAddress = async () => {
        const raw = manualAddress.trim()
        if (!raw) {
          set({ error: 'Введите адрес другого устройства.' })
          return
        }
        if (!state.pin.trim()) {
          set({ error: 'Введите PIN с другого устройства.' })
          return
        }
        const cut = raw.lastIndexOf(':')
        const host = cut > 0 && !raw.includes('::') ? raw.slice(0, cut) : raw
        const port = cut > 0 && !raw.includes('::') ? Number(raw.slice(cut + 1)) || 42801 : 42801
        set({ busy: 'connect', error: '' })
        try {
          const next = await api('pair', { host, port, pin: state.pin.trim() })
          set({ status: next, overlayOpen: true, selected: null, pin: '', panelOpen: false })
        } catch (error) {
          set({ error: errorText(error) })
        } finally {
          set({ busy: '' })
        }
      }

      const disconnect = async () => {
        set({ busy: 'disconnect', error: '' })
        try {
          const next = await api('disconnect', {})
          set({ status: next, overlayOpen: false })
        } catch (error) {
          set({ error: errorText(error) })
        } finally {
          set({ busy: '' })
        }
      }

      if (!state.panelOpen) return null

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            top: 54,
            right: 14,
            width: 372,
            maxHeight: 'calc(100vh - 76px)',
            overflowY: 'auto',
            background: COLORS.bg,
            border: `1px solid ${COLORS.border}`,
            borderRadius: 14,
            boxShadow: '0 18px 60px rgba(0,0,0,0.55)',
            color: COLORS.text,
            fontSize: 13,
            zIndex: 100010,
            backdropFilter: 'blur(12px)',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '11px 13px',
            },
          },
          h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
            h('div', { style: { fontSize: 14, fontWeight: 650 } }, 'Синхронизация'),
            h(
              'div',
              { style: { fontSize: 11, color: COLORS.muted, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
              (status && status.device && status.device.name) || 'это устройство',
            ),
          ),
          h(Button, { onClick: () => set({ panelOpen: false }), title: 'Закрыть' }, '✕'),
        ),

        state.error
          ? h(
              'div',
              {
                style: {
                  margin: '0 13px 10px',
                  padding: '8px 10px',
                  borderRadius: 8,
                  background: 'rgba(255,123,114,0.12)',
                  color: COLORS.danger,
                  fontSize: 12,
                  lineHeight: '17px',
                },
              },
              state.error,
            )
          : null,

        h(
          Section,
          {
            title: 'Это устройство',
            action: h(
              Button,
              {
                kind: sharing ? undefined : 'primary',
                disabled: state.busy === 'share',
                onClick: toggleShare,
              },
              sharing ? 'Остановить' : 'Поделиться',
            ),
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, marginBottom: sharing ? 9 : 0 } },
            h(Dot, { color: sharing ? COLORS.ok : 'rgba(255,255,255,0.3)' }),
            h('span', { style: { color: COLORS.muted, fontSize: 12 } }, sharing ? 'Доступ открыт в локальной сети' : 'Доступ закрыт'),
          ),
          sharing
            ? h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: 8 } },
                h(
                  'div',
                  {
                    style: {
                      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                      fontSize: 21,
                      letterSpacing: '0.18em',
                      fontWeight: 600,
                      color: '#fff',
                      background: 'rgba(0,0,0,0.4)',
                      border: `1px solid ${COLORS.border}`,
                      borderRadius: 8,
                      padding: '6px 11px',
                    },
                  },
                  pin || '••••••',
                ),
                h(Button, { onClick: copyPin }, copied ? 'Скопирован' : 'Копировать'),
              )
            : null,
        ),

        connected
          ? h(
              Section,
              { title: 'Подключено' },
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 } },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                  h(
                    'div',
                    { style: { display: 'flex', alignItems: 'center' } },
                    h(Dot, { color: COLORS.ok }),
                    h(
                      'span',
                      { style: { fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                      connected.name,
                    ),
                  ),
                  h('div', { style: { fontSize: 11, color: COLORS.muted } }, `${connected.host}:${connected.port}`),
                ),
                h(
                  'div',
                  { style: { display: 'flex', gap: 6, flex: 'none' } },
                  h(Button, { kind: 'primary', onClick: () => set({ overlayOpen: true, panelOpen: false }) }, 'Открыть чат'),
                  h(Button, { kind: 'danger', disabled: state.busy === 'disconnect', onClick: disconnect }, 'Отключить'),
                ),
              ),
            )
          : h(
              Section,
              {
                title: 'Подключиться к другому DSH',
                action: h(
                  Button,
                  { disabled: state.busy === 'discover', onClick: discover },
                  state.busy === 'discover' ? 'Ищу…' : 'Найти устройства',
                ),
              },
              !state.peers.length
                ? h(
                    'div',
                    { style: { color: COLORS.muted, fontSize: 12, lineHeight: '18px' } },
                    'Включите общий доступ на другом устройстве и нажмите «Найти устройства». Оба устройства должны быть в одной локальной сети.',
                  )
                : h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    ...state.peers.map((peer) =>
                      h(
                        'div',
                        {
                          key: peer.id,
                          style: {
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            padding: '7px 9px',
                            borderRadius: 8,
                            background:
                              state.selected && state.selected.id === peer.id
                                ? 'rgba(108,140,255,0.14)'
                                : 'rgba(255,255,255,0.04)',
                            border: `1px solid ${state.selected && state.selected.id === peer.id ? 'rgba(108,140,255,0.5)' : 'transparent'}`,
                            cursor: 'pointer',
                          },
                          onClick: () => set({ selected: peer, pin: '', error: '' }),
                        },
                        h(
                          'div',
                          { style: { display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 } },
                          h(
                            'div',
                            { style: { fontWeight: 550, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' } },
                            peer.name,
                          ),
                          h(
                            'div',
                            { style: { fontSize: 11, color: COLORS.muted } },
                            `${peer.host} · ${peer.sharing ? 'готов принимать' : 'доступ закрыт'}`,
                          ),
                        ),
                        h(Dot, { color: peer.sharing ? COLORS.ok : 'rgba(255,255,255,0.3)' }),
                      ),
                    ),
                    state.selected
                      ? h(
                          'div',
                          { style: { display: 'flex', gap: 6, marginTop: 2 } },
                          h(Field, {
                            autoFocus: true,
                            placeholder: 'PIN с другого устройства',
                            maxLength: 6,
                            inputMode: 'numeric',
                            value: state.pin,
                            onChange: (event) =>
                              set({ pin: event.target.value.replace(/[^0-9]/g, '').slice(0, 6) }),
                            onKeyDown: (event) => {
                              if (event.key === 'Enter') void connect(state.selected)
                            },
                          }),
                          h(
                            Button,
                            { kind: 'primary', disabled: state.busy === 'connect', onClick: () => void connect(state.selected) },
                            state.busy === 'connect' ? '…' : 'Подключить',
                          ),
                        )
                      : null,
                  ),
            ),

        !connected
          ? h(
              Section,
              {
                title: 'Вручную',
                action: h(
                  Button,
                  { onClick: () => setManualOpen(!manualOpen) },
                  manualOpen ? 'Скрыть' : 'По адресу',
                ),
              },
              manualOpen
                ? h(
                    'div',
                    { style: { display: 'flex', flexDirection: 'column', gap: 6 } },
                    h(Field, {
                      placeholder: '192.168.0.42:42801',
                      value: manualAddress,
                      onChange: (event) => setManualAddress(event.target.value),
                      onKeyDown: (event) => {
                        if (event.key === 'Enter') void connectAddress()
                      },
                    }),
                    h(
                      'div',
                      { style: { display: 'flex', gap: 6 } },
                      h(Field, {
                        placeholder: 'PIN',
                        maxLength: 6,
                        inputMode: 'numeric',
                        value: state.pin,
                        onChange: (event) =>
                          set({ pin: event.target.value.replace(/[^0-9]/g, '').slice(0, 6) }),
                        onKeyDown: (event) => {
                          if (event.key === 'Enter') void connectAddress()
                        },
                      }),
                      h(
                        Button,
                        { kind: 'primary', disabled: state.busy === 'connect', onClick: () => void connectAddress() },
                        state.busy === 'connect' ? '…' : 'Подключить',
                      ),
                    ),
                  )
                : h(
                    'div',
                    { style: { color: COLORS.muted, fontSize: 12, lineHeight: '18px' } },
                    'Если устройства не находят друг друга, введите IP и порт вручную (порт 42801).',
                  ),
            )
          : null,

        h(
          'div',
          {
            style: {
              padding: '9px 13px',
              borderTop: `1px solid ${COLORS.border}`,
              fontSize: 11,
              color: COLORS.muted,
              lineHeight: '16px',
            },
          },
          'Сообщения с обоих устройств попадают в одну сессию на принимающем устройстве. Трафик идёт по локальной сети — желательно доверенный Wi-Fi.',
        ),
      )
    }

    // -------------------------------------------------------------------------
    // Full-screen guest view
    // -------------------------------------------------------------------------

    function Overlay() {
      const state = useStore()
      const status = state.status
      const src = (status && status.mirror) || 'http://127.0.0.1:42802/'
      const [frameReady, setFrameReady] = React.useState(false)
      React.useEffect(() => {
        setFrameReady(false)
      }, [src])
      if (!state.overlayOpen) return null
      const name = (status && status.connected && status.connected.name) || 'удалённое устройство'
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 2147483000,
            display: 'flex',
            flexDirection: 'column',
            background: '#111',
            pointerEvents: 'auto',
          },
        },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              padding: '5px 10px',
              background: '#16161a',
              borderBottom: `1px solid ${COLORS.border}`,
              color: COLORS.text,
              fontSize: 12,
              flex: 'none',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
            h(Dot, { color: COLORS.ok }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
            h('span', { style: { color: COLORS.muted } }, '— общий чат'),
            h('span', { style: { color: COLORS.muted } }, frameReady ? '· загружено' : '· загрузка…'),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flex: 'none' } },
            h(
              Button,
              {
                onClick: () => {
                  try {
                    window.open(src, 'dsh-lan-share-window', 'popup=yes,width=1280,height=900')
                  } catch {}
                },
              },
              'В окно',
            ),
            h(Button, { onClick: () => set({ overlayOpen: false }) }, 'Выйти из чата'),
          ),
        ),
        h('iframe', {
          src,
          title: `DSH ${name}`,
          allow: 'clipboard-read; clipboard-write; microphone; camera',
          onLoad: () => setFrameReady(true),
          style: {
            flex: 1,
            width: '100%',
            height: '100%',
            border: 'none',
            background: '#111',
            pointerEvents: 'auto',
          },
        }),
      )
    }

    function SharedLayer() {
      return h(React.Fragment, null, h(Panel), h(Overlay))
    }

    function apply(ctx) {
      if (EMBEDDED) return
      ctx.slots.inject('conversation.session.header.actions', () =>
        ctx.slots.register(
          {
            name: 'conversation.session.header.actions',
            id: 'lan-share',
            order: 50,
            label: 'Синхронизация',
          },
          HeaderAction,
        ),
      )
      ctx.slots.inject('shell.overlay', () =>
        ctx.slots.register(
          {
            name: 'shell.overlay',
            id: 'lan-share-layer',
            order: 100,
            label: 'LAN share',
          },
          SharedLayer,
        ),
      )
      void refresh()
    }

    exports.apply = apply
    exports.inject = ['slots']
    return module.exports
  },
})
