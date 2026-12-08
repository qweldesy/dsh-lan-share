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

    const TOP_INSET = (() => {
      try {
        return /Mac/i.test(String(navigator.platform || navigator.userAgent)) ? 96 : 0
      } catch {
        return 0
      }
    })()

    const COLORS = {
      bg: 'rgba(24, 24, 28, 0.97)',
      border: 'rgba(255, 255, 255, 0.12)',
      text: '#f2f2f4',
      muted: 'rgba(255, 255, 255, 0.55)',
      accent: '#6c8cff',
      danger: '#ff7b72',
      ok: '#4ec9a8',
    }

    // State lives on `window`, not in the module scope: a plugin reload can
    // leave an older instance mounted next to the new one, and both have to
    // read and write the same object or the visible one stops reacting.
    const STATE_KEY = '__dshLanShareState'
    const STATE_EVENT = 'dsh-lan-share:state'

    const store = {
      state: {
        status: null,
        peers: [],
        busy: '',
        error: '',
        panelOpen: false,
        overlayOpen: false,
        overlayTab: 'chat',
        screenProfile: (() => {
          try {
            return window.localStorage.getItem('dsh-lan-share:screen') || '1080'
          } catch {
            return '720'
          }
        })(),
        screenFps: (() => {
          try {
            return Number(window.localStorage.getItem('dsh-lan-share:fps')) || 30
          } catch {
            return 60
          }
        })(),
        selected: null,
        pin: '',
        tabClicks: 0,
      },
    }

    function shared() {
      if (!window[STATE_KEY]) window[STATE_KEY] = store.state
      return window[STATE_KEY]
    }

    function publish(next) {
      window[STATE_KEY] = next
      try {
        window.dispatchEvent(new CustomEvent(STATE_EVENT))
      } catch {}
    }

    function subscribe(listener) {
      const handler = () => listener()
      window.addEventListener(STATE_EVENT, handler)
      return () => window.removeEventListener(STATE_EVENT, handler)
    }

    function snapshot() {
      return shared()
    }

    function set(patch) {
      publish({ ...shared(), ...patch })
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
      const autoAccept = !status || status.autoAccept !== false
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
          if (shared().panelOpen) void refresh()
        }, 1500)
        return () => clearInterval(timer)
      }, [])

      // Auto-connect: a guest device keeps looking for a sharing host and pairs
      // without a PIN, so opening the laptop is enough.
      React.useEffect(() => {
        let stopped = false
        let timer = null
        let misses = 0
        const tick = async () => {
          if (stopped) return
          try {
            const current = await api('status')
            set({ status: current })
            if (!current.connected && !current.sharing) {
              const found = await api('discover', {})
              const peer = (found.peers || []).find((item) => item.sharing && item.autoAccept !== false)
              if (peer) {
                const next = await api('pair', { host: peer.host, port: peer.port, pin: '' })
                set({ status: next, error: '', selected: null })
                misses = 0
              } else {
                misses += 1
              }
            } else {
              misses = 0
            }
          } catch {
            misses += 1
          }
          timer = setTimeout(tick, misses < 3 ? 4000 : 15000)
        }
        timer = setTimeout(tick, 1500)
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
        }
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
      const autoAccept = !status || status.autoAccept !== false
      const connected = (status && status.connected) || null
      const pin = (status && status.pin) || ''
      const screenControl = Boolean(status && status.screen && status.screen.control)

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

      const toggleAutoAccept = async () => {
        set({ busy: 'auto', error: '' })
        try {
          set({ status: await api('share', { autoAccept: !autoAccept }) })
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
        if (!state.pin.trim() && peer && peer.autoAccept === false) {
          set({ error: 'Это устройство требует PIN.' })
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

      const toggleScreenControl = async () => {
        const current = Boolean(state.status && state.status.screen && state.status.screen.control)
        set({ busy: 'screen', error: '' })
        try {
          const result = await api('screen', { control: !current })
          set({ status: { ...state.status, screen: result.screen } })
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
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 8, marginTop: 9, flexWrap: 'wrap' } },
            h(
              Button,
              { disabled: state.busy === 'auto', onClick: () => void toggleAutoAccept() },
              autoAccept ? 'Без PIN: вкл' : 'Без PIN: выкл',
            ),
            h(
              'span',
              { style: { color: COLORS.muted, fontSize: 11 } },
              autoAccept ? 'подключение без кода, любой в этой сети' : 'гостю нужен PIN',
            ),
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
          sharing
            ? h(
                'div',
                {
                  style: {
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    marginTop: 9,
                    paddingTop: 9,
                    borderTop: `1px solid ${COLORS.border}`,
                  },
                },
                h(
                  'div',
                  { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                  h('span', { style: { fontSize: 12 } }, 'Управление экраном'),
                  h(
                    'span',
                    { style: { fontSize: 11, color: COLORS.muted } },
                    screenControl ? 'гость может двигать мышь и печатать' : 'гость видит экран, но не управляет',
                  ),
                ),
                h(
                  Button,
                  {
                    kind: screenControl ? 'danger' : undefined,
                    disabled: state.busy === 'screen',
                    onClick: toggleScreenControl,
                  },
                  screenControl ? 'Запретить' : 'Разрешить',
                ),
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
                  h(Button, { kind: 'primary', onClick: () => set({ overlayOpen: true, overlayTab: 'chat', panelOpen: false }) }, 'Открыть чат'),
                  h(Button, { onClick: () => set({ overlayOpen: true, overlayTab: 'screen', panelOpen: false }) }, 'Экран'),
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
    // Screen sharing (host streams the Windows desktop, guest controls it)
    // -------------------------------------------------------------------------

    const VK = {
      Enter: 13,
      Backspace: 8,
      Tab: 9,
      Escape: 27,
      Delete: 46,
      Home: 36,
      End: 35,
      PageUp: 33,
      PageDown: 34,
      ArrowLeft: 37,
      ArrowUp: 38,
      ArrowRight: 39,
      ArrowDown: 40,
      Shift: 16,
      Control: 17,
      Alt: 18,
      Meta: 91,
      ' ': 32,
      '-': 189,
      '=': 187,
      ',': 188,
      '.': 190,
      '/': 191,
      ';': 186,
      "'": 222,
      '[': 219,
      ']': 221,
      '\\': 220,
      '`': 192,
    }

    function virtualKey(event) {
      if (VK[event.key] !== undefined) return VK[event.key]
      if (/^F([1-9]|1[0-2])$/.test(event.key)) return 111 + Number(event.key.slice(1))
      if (event.key.length === 1) {
        const code = event.key.toUpperCase().charCodeAt(0)
        if (code >= 65 && code <= 90) return code
        if (code >= 48 && code <= 57) return code
      }
      return 0
    }

    const SCREEN_PROFILES = [
      { id: '1080', label: '1080p', w: 1920, q: 62, fps: 10 },
      { id: '720', label: '720p', w: 1280, q: 60, fps: 12 },
      { id: '540', label: '540p', w: 960, q: 55, fps: 15 },
      { id: '480', label: '480p', w: 854, q: 50, fps: 15 },
    ]

    function screenProfile(id) {
      return SCREEN_PROFILES.find((item) => item.id === id) || SCREEN_PROFILES[0]
    }

    function ScreenView({ status }) {
      const state = useStore()
      const profile = screenProfile(state.screenProfile)
      const canvasRef = React.useRef(null)
      const socketRef = React.useRef(null)
      const framesRef = React.useRef(0)
      const [view, setView] = React.useState({ text: 'соединение…', control: false, size: '', fps: 0 })
      const patch = (update) => setView((current) => ({ ...current, ...update }))
      const fps = Number(state.screenFps) || 30
const focusRef = React.useRef(null)

      const drawParts = (parts, width, height) => {
        return Promise.all(parts.map((part) => createImageBitmap(new Blob([part.data], { type: 'image/jpeg' }))))
          .then((bitmaps) => {
            const canvas = canvasRef.current
            if (!canvas) {
              bitmaps.forEach((bitmap) => bitmap.close())
              return
            }
            const targetWidth = width || (bitmaps[0] ? bitmaps[0].width : 0)
            const targetHeight = height || (bitmaps[0] ? bitmaps[0].height : 0)
            if (targetWidth && targetHeight && (canvas.width !== targetWidth || canvas.height !== targetHeight)) {
              canvas.width = targetWidth
              canvas.height = targetHeight
              patch({ size: `${targetWidth}×${targetHeight}` })
            }
            const context = canvas.getContext('2d')
            bitmaps.forEach((bitmap, index) => {
              context.drawImage(bitmap, 0, parts[index].y)
              bitmap.close()
            })
            framesRef.current += 1
          })
          .catch(() => {})
      }

      // Decoding is slower than the network on a big picture, so keep at most
      // one pending frame: a stale frame is dropped instead of piling up and
      // freezing the UI.
      const queueRef = React.useRef({ busy: false, next: null })
      const pump = () => {
        const queue = queueRef.current
        const job = queue.next
        if (!job) {
          queue.busy = false
          return
        }
        queue.next = null
        drawParts(job.parts, job.width, job.height).then(pump)
      }
      const enqueue = (parts, width, height) => {
        const queue = queueRef.current
        if (queue.busy) {
          queue.next = { parts, width, height }
          return
        }
        queue.busy = true
        drawParts(parts, width, height).then(pump)
      }

      const connected = status && status.connected
      const url =
        connected && connected.key
          ? `ws://${connected.host}:${connected.port}/lan-share/screen?key=${encodeURIComponent(connected.key)}`
          : ''

      const send = (payload) => {
        const socket = socketRef.current
        if (socket && socket.readyState === 1) {
          try {
            socket.send(JSON.stringify(payload))
          } catch {}
        }
      }

      React.useEffect(() => {
        if (!url) return undefined
        let disposed = false
        let retry = null

        const connect = () => {
          if (disposed) return
          patch({ text: 'соединение…' })
          const socket = new WebSocket(url)
          socket.binaryType = 'arraybuffer'
          socketRef.current = socket
          socket.onopen = () => {
            patch({ text: 'онлайн' })
            try {
              socket.send(JSON.stringify({ t: 'q', w: profile.w, q: profile.q, fps }))
            } catch {}
          }
          socket.onclose = () => {
            if (socketRef.current === socket) socketRef.current = null
            if (disposed) return
            patch({ text: 'нет связи, переподключаюсь…' })
            retry = setTimeout(connect, 2000)
          }
          socket.onerror = () => {}
          socket.onmessage = (event) => {
            if (typeof event.data === 'string') {
              let message
              try {
                message = JSON.parse(event.data)
              } catch {
                return
              }
              if (message.t === 'hello') patch({ control: Boolean(message.control) })
              else if (message.t === 'control') patch({ control: Boolean(message.enabled) })
              else if (message.t === 'error') patch({ text: 'ошибка: ' + message.message })
              return
            }
            const buffer = event.data
            const bytes = new Uint8Array(buffer)
            if (bytes.length < 10 || bytes[0] !== 0x4c || bytes[1] !== 0x53 || bytes[2] !== 0x46 || bytes[3] !== 0x32) {
              enqueue([{ y: 0, data: bytes, width: 0, height: 0 }], 0, 0)
              return
            }
            const frameView = new DataView(buffer)
            const frameWidth = frameView.getUint16(4, true)
            const frameHeight = frameView.getUint16(6, true)
            const count = frameView.getUint8(8)
            let offset = 9
            const parts = []
            for (let index = 0; index < count; index += 1) {
              const y = frameView.getUint16(offset, true)
              const laneHeight = frameView.getUint16(offset + 2, true)
              const length = frameView.getUint32(offset + 4, true)
              parts.push({ y, data: buffer.slice(offset + 8, offset + 8 + length), width: frameWidth, height: laneHeight })
              offset += 8 + length
            }
            enqueue(parts, frameWidth, frameHeight)
          }
        }

        connect()

        const meter = setInterval(() => {
          patch({ fps: framesRef.current })
          framesRef.current = 0
        }, 1000)

        return () => {
          disposed = true
          clearInterval(meter)
          if (retry) clearTimeout(retry)
          const socket = socketRef.current
          socketRef.current = null
          try {
            if (socket) socket.close()
          } catch {}
        }
      }, [url])

      React.useEffect(() => {
        const canvas = canvasRef.current
        if (!canvas) return undefined
        const onWheel = (event) => {
          event.preventDefault()
          if (!view.control) return
          send({ t: 'w', d: event.deltaY > 0 ? -120 : 120 })
        }
        canvas.addEventListener('wheel', onWheel, { passive: false })
        return () => canvas.removeEventListener('wheel', onWheel)
      }, [view.control])

      React.useEffect(() => {
        send({ t: 'q', w: profile.w, q: profile.q, fps })
      }, [profile.id, fps])

      React.useEffect(() => {
        if (view.control && focusRef.current) focusRef.current.focus()
      }, [view.control])

      const point = (event) => {
        const canvas = canvasRef.current
        if (!canvas) return { x: 0, y: 0 }
        const rect = canvas.getBoundingClientRect()
        const bitmapWidth = canvas.width || 1
        const bitmapHeight = canvas.height || 1
        // object-fit: contain letterboxes the picture inside the element, so
        // the real content box is smaller than the element box. Use it, or the
        // pointer lands tens of pixels away from the cursor in the stream.
        const scale = Math.min(rect.width / bitmapWidth, rect.height / bitmapHeight)
        const contentWidth = bitmapWidth * scale
        const contentHeight = bitmapHeight * scale
        const left = rect.left + (rect.width - contentWidth) / 2
        const top = rect.top + (rect.height - contentHeight) / 2
        const x = Math.round(((event.clientX - left) / Math.max(1, contentWidth)) * 65535)
        const y = Math.round(((event.clientY - top) / Math.max(1, contentHeight)) * 65535)
        return { x: Math.max(0, Math.min(65535, x)), y: Math.max(0, Math.min(65535, y)) }
      }

      const lastMoveRef = React.useRef(0)
      const move = (event) => {
        if (!view.control) return
        const now = Date.now()
        if (now - lastMoveRef.current < 12) return
        lastMoveRef.current = now
        const { x, y } = point(event)
        send({ t: 'm', x, y })
      }

      const button = (event, down) => {
        event.preventDefault()
        if (!view.control) return
        const index = event.button === 2 ? 1 : event.button === 1 ? 2 : 0
        const { x, y } = point(event)
        send({ t: 'm', x, y })
        send({ t: 'b', b: index, d: down })
      }

      const keyDown = (event) => {
        if (!view.control) return
        event.preventDefault()
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
          send({ t: 't', text: event.key })
          return
        }
        const vk = virtualKey(event)
        if (vk) send({ t: 'k', vk, d: true })
      }

      const keyUp = (event) => {
        if (!view.control) return
        event.preventDefault()
        if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) return
        const vk = virtualKey(event)
        if (vk) send({ t: 'k', vk, d: false })
      }

      if (!connected) {
        return h(
          'div',
          { style: { flex: 1, display: 'grid', placeItems: 'center', color: COLORS.muted, fontSize: 13 } },
          'Сначала подключитесь к другому устройству.',
        )
      }

      return h(
        'div',
        { style: { flex: 1, display: 'flex', flexDirection: 'column', minHeight: 0, background: '#000' } },
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              padding: '4px 10px',
              fontSize: 11,
              color: COLORS.muted,
              borderBottom: `1px solid ${COLORS.border}`,
              flex: 'none',
            },
          },
          h(Dot, { color: view.control ? COLORS.ok : '#e0b341' }),
          h('span', null, view.text),
          view.size ? h('span', null, `· ${view.size}`) : null,
          h('span', null, `· ${view.fps} кадр/с`),
          h(
            'select',
            {
              value: profile.id,
              onChange: (event) => {
                const next = event.target.value
                set({ screenProfile: next })
                try {
                  window.localStorage.setItem('dsh-lan-share:screen', next)
                } catch {}
              },
              style: {
                background: 'rgba(255,255,255,0.06)',
                color: COLORS.text,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 4,
                fontSize: 11,
                padding: '1px 4px',
                font: 'inherit',
              },
            },
            ...SCREEN_PROFILES.map((item) => h('option', { key: item.id, value: item.id }, item.label)),
          ),
          h(
            'select',
            {
              value: String(fps),
              onChange: (event) => {
                const next = Number(event.target.value) || 60
                set({ screenFps: next })
                try {
                  window.localStorage.setItem('dsh-lan-share:fps', String(next))
                } catch {}
              },
              style: {
                background: 'rgba(255,255,255,0.06)',
                color: COLORS.text,
                border: `1px solid ${COLORS.border}`,
                borderRadius: 4,
                fontSize: 11,
                padding: '1px 4px',
                font: 'inherit',
              },
            },
            ...[30, 60].map((value) => h('option', { key: value, value: String(value) }, `${value} fps`)),
          ),
          view.control
            ? h('span', { style: { marginLeft: 'auto', color: COLORS.ok } }, 'управление включено')
            : h(Button, { onClick: () => send({ t: 'control', on: true }) }, 'Взять управление'),
        ),
        h(
          'div',
          {
            ref: focusRef,
            tabIndex: 0,
            onKeyDown: keyDown,
            onKeyUp: keyUp,
            onMouseDown: () => { if (focusRef.current) focusRef.current.focus() },
            style: { flex: 1, minHeight: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', outline: 'none' },
          },
          h('canvas', {
            ref: canvasRef,
            onMouseMove: move,
            onMouseDown: (event) => { if (focusRef.current) focusRef.current.focus(); button(event, true) },
            onMouseUp: (event) => button(event, false),
            onContextMenu: (event) => event.preventDefault(),
            style: {
              maxWidth: '100%',
              maxHeight: '100%',
              width: '100%',
              height: '100%',
              objectFit: 'contain',
              cursor: view.control ? 'default' : 'not-allowed',
              display: 'block',
            },
          }),
        ),
      )
    }

    // -------------------------------------------------------------------------
    // Full-screen guest view
    // -------------------------------------------------------------------------

    class ScreenBoundary extends React.Component {
      constructor(props) {
        super(props)
        this.state = { error: '' }
      }

      static getDerivedStateFromError(error) {
        return { error: String((error && error.message) || error) }
      }

      render() {
        if (this.state.error) {
          return h(
            'div',
            { style: { flex: 1, display: 'grid', placeItems: 'center', color: COLORS.danger, fontSize: 13, padding: 20 } },
            'Экран не запустился: ' + this.state.error,
          )
        }
        return this.props.children
      }
    }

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
      const screenAvailable = !(status && status.connected) || status.connected.screen !== false
      const tab = state.overlayTab === 'screen' && screenAvailable ? 'screen' : 'chat'

      const tabButton = (id, label) =>
        h(
          'button',
          {
            key: id,
            type: 'button',
            onClick: (event) => {
              if (event) event.stopPropagation()
              set({ overlayTab: id, tabClicks: (shared().tabClicks || 0) + 1 })
            },
            style: {
              padding: '4px 12px',
              borderRadius: 6,
              border: `1px solid ${tab === id ? COLORS.border : 'transparent'}`,
              background: tab === id ? 'rgba(255,255,255,0.10)' : 'transparent',
              color: tab === id ? COLORS.text : COLORS.muted,
              fontSize: 12,
              cursor: 'pointer',
              font: 'inherit',
              flex: 'none',
              pointerEvents: 'auto',
            },
          },
          label,
        )

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            paddingTop: TOP_INSET,
            boxSizing: 'border-box',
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
              position: 'relative',
              zIndex: 2,
              pointerEvents: 'auto',
            },
          },
          h(
            'div',
            { style: { display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 } },
            h(Dot, { color: COLORS.ok }),
            h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, name),
          ),
          h(
            'div',
            { style: { display: 'flex', gap: 6, flex: 'none' } },
            tab === 'chat'
              ? h(
                  Button,
                  {
                    onClick: () => {
                      try {
                        window.open(src, 'dsh-lan-share-window', 'popup=yes,width=1280,height=900')
                      } catch {}
                    },
                  },
                  'В окно',
                )
              : null,
            h(Button, { onClick: () => set({ overlayOpen: false }) }, 'Выйти'),
          ),
        ),
        h(
          'div',
          { style: { flex: 1, minHeight: 0, position: 'relative', overflow: 'hidden' } },
          tab === 'screen'
            ? h('div', { style: { position: 'absolute', inset: 0, display: 'flex', flexDirection: 'column' } }, h(ScreenBoundary, null, h(ScreenView, { status })))
            : h('iframe', {
                src,
                title: `DSH ${name}`,
                allow: 'clipboard-read; clipboard-write; microphone; camera',
                onLoad: () => setFrameReady(true),
                style: {
                  position: 'absolute',
                  inset: 0,
                  width: '100%',
                  height: '100%',
                  border: 'none',
                  background: '#111',
                },
              }),
        ),
        h(
          'div',
          {
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              padding: '6px 10px',
              background: '#101013',
              borderTop: `1px solid ${COLORS.border}`,
              flex: 'none',
              position: 'relative',
              zIndex: 3,
              pointerEvents: 'auto',
            },
          },
          tabButton('chat', 'Чат'),
          screenAvailable ? tabButton('screen', 'Экран') : null,
          h('span', { style: { color: COLORS.muted, fontSize: 11 } }, tab === 'chat' ? (frameReady ? 'загружено' : 'загрузка…') : ''),
          h('span', { style: { marginLeft: 'auto', color: COLORS.muted, fontSize: 11 } }, 'клик ' + (state.tabClicks || 0)),
          tab === 'chat'
            ? h(
                Button,
                {
                  onClick: () => {
                    try {
                      window.open(src, 'dsh-lan-share-window', 'popup=yes,width=1280,height=900')
                    } catch {}
                  },
                },
                'В окно',
              )
            : null,
          h(Button, { onClick: () => set({ overlayOpen: false }) }, 'Выйти'),
        ),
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
