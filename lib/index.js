// dsh-lan-share — Host half.
//
// One shared agent, two devices: this plugin exposes the running Web GUI to the
// local network behind a PIN + share key, and lets this device act as a guest
// of another DSH by mirroring its GUI on a loopback port.
//
// Topology:
//   guest DSH  --(x-share-key)-->  host LAN server  --(owner cookie)-->  host web server
//   guest UI   <--(HTTP+WS)----   guest mirror     <--(HTTP+WS)-------   host LAN server
//
// The browser half (lib/client.js) only talks to this plugin's loopback control
// API under /lan-share/* on the same origin as the GUI.

import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import dgram from 'node:dgram'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { ScreenHub } from './screen.js'

const TAG = '[lan-share]'
const MAGIC = 'DSHLS1:'
const DISCOVERY_PORT = 42810
const LAN_PORT = 42801
const MIRROR_PORT = 42802
const MAX_BODY = 256 * 1024
const LOG_FILE = path.join(os.tmpdir(), 'dsh-lan-share.log')

const trace = (line) => {
  try {
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} ${line}\n`)
  } catch {}
}

export const name = 'dsh-lan-share'
export const inject = ['webServer', 'connection']

/** @param {import('@deepseek-ai/cordis').Context} ctx */
export function apply(ctx) {
  const origin = ctx.webServer.getOrigin()
  const originUrl = new URL(origin)
  const authority = originUrl.host
  const upstreamHost = originUrl.hostname.replace(/^\[|\]$/g, '')
  const upstreamPort = Number(originUrl.port || (originUrl.protocol === 'https:' ? 443 : 80))
  const upstreamScheme = originUrl.protocol === 'https:' ? 'https' : 'http'
  const upstreamRequest = upstreamScheme === 'https' ? https.request : http.request

  const deviceName = os.hostname() || 'DSH'
  const deviceId = randomBytes(8).toString('hex')

  const state = {
    sharing: false,
    pin: '',
    key: '',
    guest: null,
    connected: null,
    cookie: null,
    cookieInflight: null,
    attempts: new Map(),
    lastPeers: [],
    autoAccept: true,
  }

  let lanPort = LAN_PORT
  let mirrorPort = MIRROR_PORT
  const closers = []
  const screenHub = new ScreenHub({ log })

  // ---------------------------------------------------------------- utilities

  const json = (res, status, body) => {
    const data = Buffer.from(JSON.stringify(body))
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': data.length,
      'cache-control': 'no-store',
    })
    res.end(data)
  }

  const readBody = (req) =>
    new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      req.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_BODY) {
          reject(new Error('body-too-large'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (!chunks.length) return resolve({})
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(new Error('invalid-json'))
        }
      })
      req.on('error', reject)
    })

  const requestUpstream = (options) =>
    new Promise((resolve, reject) => {
      const req = upstreamRequest(
        {
          host: upstreamHost,
          port: upstreamPort,
          method: options.method,
          path: options.path,
          headers: options.headers,
        },
        (res) => resolve(res),
      )
      req.on('error', reject)
      req.setTimeout(120000, () => req.destroy(new Error('upstream-timeout')))
      req.end(options.body)
    })

  const requestJson = (url, method = 'GET', body) =>
    new Promise((resolve, reject) => {
      const target = new URL(url)
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      const req = http.request(
        {
          host: target.hostname,
          port: Number(target.port || 80),
          method,
          path: target.pathname + target.search,
          headers: payload
            ? { 'content-type': 'application/json', 'content-length': payload.length }
            : {},
        },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8')
            try {
              resolve({ status: res.statusCode, data: text ? JSON.parse(text) : {} })
            } catch {
              resolve({ status: res.statusCode, data: text })
            }
          })
        },
      )
      req.setTimeout(4000, () => req.destroy(new Error('timeout')))
      req.on('error', reject)
      req.end(payload)
    })

  const broadcastAddresses = () => {
    const out = ['255.255.255.255']
    for (const list of Object.values(os.networkInterfaces())) {
      for (const entry of list || []) {
        if (entry.family !== 'IPv4' || entry.internal || !entry.netmask) continue
        const ip = entry.address.split('.').map(Number)
        const mask = entry.netmask.split('.').map(Number)
        if (ip.length !== 4 || mask.length !== 4) continue
        const bcast = ip.map((octet, i) => (octet | (~mask[i] & 255)) & 255).join('.')
        if (!out.includes(bcast)) out.push(bcast)
      }
    }
    return out
  }

  // ------------------------------------------------------- owner cookie setup

  const upstreamHeaders = () => ({
    host: authority,
    origin: `${upstreamScheme}://${authority}`,
    'sec-fetch-site': 'same-origin',
    'user-agent': 'dsh-lan-share',
  })

  const mintCookie = async () => {
    const token = new URL(ctx.connection.authenticatedUrl(`${origin}/`)).searchParams.get('token')
    if (!token) throw new Error('no-launch-token')
    // Browser sessions use the version-1 index cookie (`GET /?token=`); the `/connect`
    // flow issues a version-2 API-operator cookie that index auth deliberately rejects.
    const attempts = [`/?token=${encodeURIComponent(token)}`]
    for (const path of attempts) {
      const res = await requestUpstream({ method: 'GET', path, headers: upstreamHeaders() })
      const setCookie = res.headers['set-cookie']
      res.resume()
      if (setCookie && setCookie.length) {
        return setCookie.map((line) => line.split(';')[0]).join('; ')
      }
      log(`token exchange at ${path} returned ${res.statusCode} without a cookie`)
    }
    throw new Error('owner-cookie-unavailable')
  }

  const ensureCookie = async (force = false) => {
    if (state.cookie && !force) return state.cookie
    if (!state.cookieInflight) {
      state.cookieInflight = mintCookie()
        .then((cookie) => {
          state.cookie = cookie
          return cookie
        })
        .finally(() => {
          state.cookieInflight = null
        })
    }
    return state.cookieInflight
  }

  const rewrittenHeaders = (headers, cookie, payload) => {
    const out = {}
    for (const [key, value] of Object.entries(headers || {})) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (['host', 'origin', 'cookie', 'connection', 'keep-alive', 'upgrade', 'x-share-key'].includes(lower)) continue
      out[lower] = value
    }
    out.host = authority
    out.origin = `${upstreamScheme}://${authority}`
    out['sec-fetch-site'] = 'same-origin'
    out.cookie = cookie
    if (payload !== undefined) {
      out['content-length'] = String(payload.length)
      delete out['transfer-encoding']
    }
    return out
  }

  const collectRequest = (req) =>
    new Promise((resolve, reject) => {
      const chunks = []
      req.on('data', (chunk) => chunks.push(chunk))
      req.on('end', () => resolve(Buffer.concat(chunks)))
      req.on('error', reject)
    })

  const cleanResponseHeaders = (headers) => {
    const out = {}
    for (const [key, value] of Object.entries(headers || {})) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'set-cookie'].includes(lower)) continue
      out[key] = value
    }
    return out
  }

  // ------------------------------------------------------------- proxy: HTTP

  const proxyHttp = async (req, res) => {
    try {
      const cookie = await ensureCookie()
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
      const payload = hasBody ? await collectRequest(req) : undefined
      const upstream = await requestUpstream({
        method: req.method,
        path: req.url,
        headers: rewrittenHeaders(req.headers, cookie, payload),
        body: payload,
      })
      if (upstream.statusCode === 401 || upstream.statusCode === 403) {
        // The cached cookie may have expired between requests: mint once and retry.
        upstream.resume()
        const fresh = await ensureCookie(true)
        const retried = await requestUpstream({
          method: req.method,
          path: req.url,
          headers: rewrittenHeaders(req.headers, fresh, payload),
          body: payload,
        })
        res.writeHead(retried.statusCode || 502, cleanResponseHeaders(retried.headers))
        retried.pipe(res)
        return
      }
      res.writeHead(upstream.statusCode || 502, cleanResponseHeaders(upstream.headers))
      upstream.pipe(res)
    } catch (error) {
      log('proxy failed:', error?.message || error)
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(`lan-share: upstream unavailable (${error?.message || error})`)
    }
  }

  // ---------------------------------------------------------- proxy: upgrades

  const rawUpgrade = (req, socket, head, host, port, cookie) => {
    log('LAN upgrade', req.url, '->', `${host}:${port}`)
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (const [key, value] of Object.entries(req.headers || {})) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (['host', 'origin', 'cookie', 'x-share-key', 'connection', 'upgrade'].includes(lower)) continue
      for (const item of Array.isArray(value) ? value : [value]) lines.push(`${key}: ${item}`)
    }
    lines.push(`Host: ${authority}`)
    lines.push(`Origin: ${upstreamScheme}://${authority}`)
    lines.push(`Connection: Upgrade`)
    lines.push(`Upgrade: ${req.headers.upgrade || 'websocket'}`)
    if (cookie) lines.push(`Cookie: ${cookie}`)

    const upstream = net.connect(port, host, () => {
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head && head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    let answered = false
    upstream.once('data', (chunk) => {
      answered = true
      log('upgrade upstream:', chunk.toString('latin1').split('\r\n')[0])
    })
    upstream.on('close', () => {
      if (!answered) log('upgrade upstream closed without response')
    })
    const destroy = () => {
      upstream.destroy()
      socket.destroy()
    }
    upstream.on('error', destroy)
    socket.on('error', destroy)
  }

  const proxyUpgradeToUpstream = async (req, socket, head) => {
    try {
      const cookie = await ensureCookie()
      rawUpgrade(req, socket, head, upstreamHost, upstreamPort, cookie)
    } catch (error) {
      log('upgrade failed:', error?.message || error)
      socket.destroy()
    }
  }

  // ---------------------------------------------------------------- pairing

  const pairingAllowed = (address) => {
    const record = state.attempts.get(address)
    if (!record) return true
    if (record.blockedUntil && record.blockedUntil > Date.now()) return false
    if (record.blockedUntil && record.blockedUntil <= Date.now()) state.attempts.delete(address)
    return true
  }

  const notePairFailure = (address) => {
    const record = state.attempts.get(address) || { count: 0, blockedUntil: 0 }
    record.count += 1
    if (record.count >= 5) record.blockedUntil = Date.now() + 60_000
    state.attempts.set(address, record)
  }

  const safeEqual = (a, b) => {
    const left = Buffer.from(String(a))
    const right = Buffer.from(String(b))
    return left.length === right.length && timingSafeEqual(left, right)
  }

  const setSharing = (enabled) => {
    state.sharing = Boolean(enabled)
    if (state.sharing) {
      state.pin = String(randomInt(0, 1_000_000)).padStart(6, '0')
      const saved = loadHost()
      state.key = typeof saved.key === 'string' && /^[0-9a-f]{32}$/.test(saved.key) ? saved.key : randomBytes(16).toString('hex')
      state.attempts.clear()
      saveHost()
      log('sharing enabled')
    } else {
      state.pin = ''
      state.key = ''
      state.guest = null
      screenHub.setControl(false)
      screenHub.dropAll()
      saveHost()
      log('sharing disabled')
    }
  }

  // --------------------------------------------------------------- LAN server

  const lanServer = http.createServer((req, res) => {
    const started = Date.now()
    res.on('finish', () => {
      log(`LAN ${req.method} ${req.url} -> ${res.statusCode} ${Date.now() - started}ms ${req.socket.remoteAddress}`)
    })
    const url = new URL(req.url || '/', 'http://lan-share.local')
    if (url.pathname === '/ls/info') {
      return json(res, 200, {
        app: 'dsh',
        protocol: 1,
        id: deviceId,
        name: deviceName,
        port: lanPort,
        sharing: state.sharing,
        autoAccept: state.autoAccept,
        screen: screenHub.status().supported,
      })
    }
    if (url.pathname === '/ls/pair' && req.method === 'POST') {
      if (!state.sharing) return json(res, 403, { ok: false, error: 'sharing-disabled' })
      const address = req.socket.remoteAddress || 'unknown'
      if (!pairingAllowed(address)) return json(res, 429, { ok: false, error: 'too-many-attempts' })
      readBody(req)
        .then((body) => {
          if (!state.autoAccept && (!state.pin || !safeEqual(String(body.pin || ''), state.pin))) {
            notePairFailure(address)
            log('pair rejected from', address)
            return json(res, 403, { ok: false, error: 'wrong-pin' })
          }
          state.guest = body.guest || null
          state.attempts.delete(address)
          log('paired with', state.guest?.name || address, 'from', address)
          return json(res, 200, { ok: true, key: state.key, name: deviceName, id: deviceId })
        })
        .catch((error) => json(res, 400, { ok: false, error: error.message }))
      return
    }
    if (url.pathname.startsWith('/ls/')) return json(res, 404, { error: 'not-found' })
    if (!state.sharing) return json(res, 503, { error: 'sharing-disabled' })
    if (!state.key || !safeEqual(String(req.headers['x-share-key'] || ''), state.key)) {
      return json(res, 403, { error: 'not-paired' })
    }
    void proxyHttp(req, res)
  })

  lanServer.on('upgrade', (req, socket, head) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://lan-share.local')
    } catch {
      return socket.destroy()
    }
    const presented = String(req.headers['x-share-key'] || url.searchParams.get('key') || '')
    if (!state.sharing) return socket.destroy()
    if (!state.key || !safeEqual(presented, state.key)) return socket.destroy()
    if (url.pathname === '/lan-share/screen') {
      log('screen upgrade from', req.socket.remoteAddress)
      return screenHub.attach(req, socket, head)
    }
    void proxyUpgradeToUpstream(req, socket, head)
  })

  // ------------------------------------------------------------ guest mirror

  const mirrorServer = http.createServer((req, res) => {
    const started = Date.now()
    res.on('finish', () => {
      log(`MIRROR ${req.method} ${req.url} -> ${res.statusCode} ${Date.now() - started}ms`)
    })
    if (!state.connected) {
      res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' })
      res.end('<h1>Нет подключения</h1><p>Сначала подключитесь к устройству в панели «Синхронизация».</p>')
      return
    }
    const peer = state.connected
    const headers = {}
    for (const [key, value] of Object.entries(req.headers || {})) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (['host', 'cookie', 'x-share-key'].includes(lower)) continue
      headers[lower] = value
    }
    headers.host = `${peer.host}:${peer.port}`
    headers['x-share-key'] = peer.key
    const upstream = http.request(
      { host: peer.host, port: peer.port, method: req.method, path: req.url, headers },
      (remote) => {
        res.writeHead(remote.statusCode || 502, cleanResponseHeaders(remote.headers))
        remote.pipe(res)
      },
    )
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('lan-share: peer unavailable')
    })
    req.pipe(upstream)
  })

  mirrorServer.on('upgrade', (req, socket, head) => {
    if (!state.connected) {
      log('MIRROR upgrade rejected: not connected')
      return socket.destroy()
    }
    const peer = state.connected
    log('MIRROR upgrade', req.url, '->', `${peer.host}:${peer.port}`)
    const lines = [`${req.method} ${req.url} HTTP/1.1`]
    for (const [key, value] of Object.entries(req.headers || {})) {
      if (value === undefined) continue
      const lower = key.toLowerCase()
      if (['host', 'cookie', 'x-share-key'].includes(lower)) continue
      for (const item of Array.isArray(value) ? value : [value]) lines.push(`${key}: ${item}`)
    }
    lines.push(`Host: ${peer.host}:${peer.port}`)
    lines.push(`x-share-key: ${peer.key}`)
    const upstream = net.connect(peer.port, peer.host, () => {
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`)
      if (head && head.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    const destroy = () => {
      upstream.destroy()
      socket.destroy()
    }
    upstream.on('error', destroy)
    socket.on('error', destroy)
  })

  // ------------------------------------------------------------- discovery

  const discover = (timeoutMs = 1200) =>
    new Promise((resolve) => {
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      const found = new Map()
      let done = false
      const finish = () => {
        if (done) return
        done = true
        try {
          socket.close()
        } catch {}
        resolve([...found.values()].filter((peer) => peer.id !== deviceId))
      }
      socket.on('message', (message, rinfo) => {
        try {
          const text = message.toString('utf8')
          if (!text.startsWith(MAGIC)) return
          const data = JSON.parse(text.slice(MAGIC.length))
          if (data.t !== 'iam' || !data.id) return
          found.set(data.id, {
            id: data.id,
            name: data.name || 'DSH',
            host: rinfo.address,
            port: Number(data.port) || LAN_PORT,
            sharing: Boolean(data.sharing),
          })
        } catch {}
      })
      socket.bind(0, '0.0.0.0', () => {
        try {
          socket.setBroadcast(true)
        } catch {}
        const packet = Buffer.from(MAGIC + JSON.stringify({ t: 'whoami', from: deviceId }))
        for (const target of broadcastAddresses()) {
          try {
            socket.send(packet, DISCOVERY_PORT, target)
          } catch {}
        }
        setTimeout(finish, timeoutMs)
      })
    })

  const discoveryResponder = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  discoveryResponder.on('message', (message, rinfo) => {
    try {
      const text = message.toString('utf8')
      if (!text.startsWith(MAGIC)) return
      const data = JSON.parse(text.slice(MAGIC.length))
      if (data.t !== 'whoami') return
      const reply = Buffer.from(
        MAGIC +
          JSON.stringify({
            t: 'iam',
            id: deviceId,
            name: deviceName,
            port: lanPort,
            sharing: state.sharing,
          }),
      )
      discoveryResponder.send(reply, rinfo.port, rinfo.address)
    } catch {}
  })

  // ------------------------------------------------------------ control API

  const CONFIG_FILE = path.join(os.homedir(), '.dsh', 'lan-share.json')
  const HOST_FILE = path.join(os.homedir(), '.dsh', 'lan-share-host.json')

  const loadHost = () => {
    try {
      if (!fs.existsSync(HOST_FILE)) return {}
      const raw = fs.readFileSync(HOST_FILE, 'utf8').replace(/^﻿/, '')
      const data = JSON.parse(raw)
      return data && typeof data === 'object' ? data : {}
    } catch {
      return {}
    }
  }

  const saveHost = () => {
    try {
      fs.mkdirSync(path.dirname(HOST_FILE), { recursive: true })
      fs.writeFileSync(HOST_FILE, JSON.stringify({ key: state.key, autoAccept: state.autoAccept, sharing: state.sharing }))
    } catch (error) {
      log('host settings save failed:', error?.message || error)
    }
  }

  const savePairing = () => {
    try {
      if (!state.connected) return
      fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true })
      const { host, port, key, name } = state.connected
      fs.writeFileSync(CONFIG_FILE, JSON.stringify({ host, port, key, name }))
    } catch (error) {
      log('pairing save failed:', error?.message || error)
    }
  }

  const clearPairing = () => {
    try {
      if (fs.existsSync(CONFIG_FILE)) fs.unlinkSync(CONFIG_FILE)
    } catch {}
  }

  const loadPairing = () => {
    try {
      if (!fs.existsSync(CONFIG_FILE)) return null
      const raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '')
      const data = JSON.parse(raw)
      if (!data || !data.host || !data.port || !data.key) return null
      return data
    } catch {
      return null
    }
  }

  const probePeer = (peer) =>
    new Promise((resolve) => {
      const req = http.get(
        {
          host: peer.host,
          port: peer.port,
          path: '/ls/info',
          headers: { 'x-share-key': peer.key },
          timeout: 4000,
        },
        (res) => {
          let body = ''
          res.setEncoding('utf8')
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => {
            if (res.statusCode !== 200) return resolve(false)
            try {
              resolve(JSON.parse(body).sharing === true)
            } catch {
              resolve(false)
            }
          })
        },
      )
      req.on('timeout', () => {
        req.destroy()
        resolve(false)
      })
      req.on('error', () => resolve(false))
    })

  const statusPayload = () => ({
    device: { id: deviceId, name: deviceName },
    sharing: state.sharing,
    pin: state.pin,
    autoAccept: state.autoAccept,
    connected: state.connected
      ? {
          name: state.connected.name,
          host: state.connected.host,
          port: state.connected.port,
          key: state.connected.key,
          screen: state.connected.screenSupported === true,
        }
      : null,
    mirror: `http://127.0.0.1:${mirrorPort}/`,
    screen: screenHub.status(),
    peers: state.lastPeers,
  })

  const control = async (req, res) => {
    const url = new URL(req.url || '/', 'http://lan-share.local')
    const path = url.pathname.replace(/^\/lan-share\/?/, '')
    try {
      if (path === '' && req.method === 'GET') return json(res, 200, statusPayload())
      if (path === 'status' && req.method === 'GET') return json(res, 200, statusPayload())
      if (path === 'share' && req.method === 'POST') {
        const body = await readBody(req)
        if (typeof body.autoAccept === 'boolean') {
          state.autoAccept = body.autoAccept
          saveHost()
        }
        if (typeof body.enabled === 'boolean') setSharing(body.enabled)
        return json(res, 200, statusPayload())
      }
      if (path === 'discover' && req.method === 'POST') {
        state.lastPeers = await discover()
        return json(res, 200, { peers: state.lastPeers })
      }
      if (path === 'screen' && req.method === 'POST') {
        const body = await readBody(req)
        if (typeof body.control === 'boolean') screenHub.setControl(body.control)
        return json(res, 200, { screen: screenHub.status() })
      }
      if (path === 'pair' && req.method === 'POST') {
        const body = await readBody(req)
        const host = String(body.host || '').trim()
        const port = Number(body.port) || LAN_PORT
        const pin = String(body.pin || '').trim()
        if (!host || !pin) return json(res, 400, { error: 'host-and-pin-required' })
        const info = await requestJson(`http://${host}:${port}/ls/info`)
        log('pair info', `${host}:${port}`, info.status, info.data?.name || info.data?.error || '')
        if (info.status !== 200) return json(res, 502, { error: 'device-unreachable' })
        const paired = await requestJson(`http://${host}:${port}/ls/pair`, 'POST', {
          pin,
          guest: { id: deviceId, name: deviceName },
        })
        log('pair result', `${host}:${port}`, paired.status, paired.data?.error || 'ok')
        if (paired.status !== 200 || !paired.data?.ok) {
          return json(res, 403, { error: paired.data?.error || 'pair-failed' })
        }
        state.connected = {
          host,
          port,
          key: paired.data.key,
          name: paired.data.name || info.data?.name || host,
          screenSupported: info.data?.screen === true,
        }
        log('connected to', state.connected.name, `${host}:${port}`)
        savePairing()
        return json(res, 200, statusPayload())
      }
      if (path === 'disconnect' && req.method === 'POST') {
        log('disconnected from', state.connected?.name || 'peer')
        state.connected = null
        clearPairing()
        return json(res, 200, statusPayload())
      }
      return json(res, 404, { error: 'not-found' })
    } catch (error) {
      return json(res, 500, { error: String(error?.message || error) })
    }
  }

  // ------------------------------------------------------------------ start

  const start = () => {
    const close = (server) =>
      new Promise((resolve) => {
        try {
          server.close(() => resolve())
        } catch {
          resolve()
        }
      })

    const listen = (server, port, host) =>
      new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.removeListener('error', reject)
          resolve(server.address().port)
        })
      })

    const run = async () => {
      try {
        lanPort = await listen(lanServer, LAN_PORT, '0.0.0.0')
        log(`LAN listener on 0.0.0.0:${lanPort}`)
      } catch (error) {
        log('LAN listener unavailable:', error?.message || error)
      }
      try {
        mirrorPort = await listen(mirrorServer, MIRROR_PORT, '127.0.0.1')
        log(`mirror listener on 127.0.0.1:${mirrorPort}`)
      } catch (error) {
        try {
          mirrorPort = await listen(mirrorServer, 0, '127.0.0.1')
          log(`mirror listener on 127.0.0.1:${mirrorPort}`)
        } catch (inner) {
          log('mirror listener unavailable:', inner?.message || inner)
        }
      }
      try {
        await new Promise((resolve, reject) => {
          discoveryResponder.once('error', reject)
          discoveryResponder.bind(DISCOVERY_PORT, '0.0.0.0', () => {
            discoveryResponder.removeListener('error', reject)
            try {
              discoveryResponder.setBroadcast(true)
            } catch {}
            resolve()
          })
        })
        log(`discovery responder on udp:${DISCOVERY_PORT}`)
      } catch (error) {
        log('discovery responder unavailable:', error?.message || error)
      }
      const hostSettings = loadHost()
    state.autoAccept = hostSettings.autoAccept !== false
    if (hostSettings.sharing === true) setSharing(true)

    const saved = loadPairing()
      if (saved) {
        state.connected = saved
        const reachable = await probePeer(saved)
        if (reachable) {
          log('restored pairing with', saved.name || saved.host, `${saved.host}:${saved.port}`)
        } else {
          log('saved pairing unreachable:', `${saved.host}:${saved.port}`)
          state.connected = null
        }
      }
    }

    const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: '/lan-share', handler: control })

    void run().catch((error) => log('start failed:', error?.message || error))

    return async () => {
      try {
        screenHub.dispose()
      } catch {}
      try {
        disposeRoute()
      } catch {}
      try {
        discoveryResponder.close()
      } catch {}
      await Promise.all([close(lanServer), close(mirrorServer)])
    }
  }

  ctx.effect(() => {
    const dispose = start()
    return () => {
      void dispose()
    }
  }, 'lan-share: listeners')
}

function log(...args) {
  console.log(TAG, ...args)
  trace(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '))
}
