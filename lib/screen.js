// dsh-lan-share — screen streaming hub (host side).
//
// Compiles and runs a tiny C# helper (lib/screen-agent.cs) that captures the
// Windows desktop as JPEG frames and injects mouse/keyboard input. Guests
// connect over a WebSocket served by the LAN listener:
//
//   ws://<host>:42801/lan-share/screen?key=<share-key>
//
// Frames host -> guest: binary JPEG.
// Guest -> host messages: JSON
//   { t: 'm', x, y }             move (0..65535 of the virtual desktop)
//   { t: 'b', b: 0|1|2, d: bool } button down/up
//   { t: 'w', d: delta }          wheel
//   { t: 'k', vk, d: bool }       key down/up
//   { t: 't', text }              typed text
//   { t: 'q', w, q, fps }         capture profile

import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SOURCE = path.join(HERE, 'screen-agent.cs')
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

const WS_OPEN = 1

function acceptKey(key) {
  return createHash('sha1')
    .update(key + GUID)
    .digest('base64')
}

function encodeFrame(opcode, payload) {
  const length = payload.length
  let header
  if (length < 126) {
    header = Buffer.alloc(2)
    header[1] = length
  } else if (length < 65536) {
    header = Buffer.alloc(4)
    header[1] = 126
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  header[0] = 0x80 | opcode
  return Buffer.concat([header, payload])
}

function closeFrame(code) {
  const payload = Buffer.alloc(2)
  payload.writeUInt16BE(code, 0)
  return encodeFrame(0x8, payload)
}

function textFrame(text) {
  return encodeFrame(0x1, Buffer.from(text, 'utf8'))
}

/** Parse complete frames out of a buffer; returns [frames, rest]. */
function parseFrames(buffer) {
  const frames = []
  let offset = 0
  while (buffer.length - offset >= 2) {
    const first = buffer[offset]
    const second = buffer[offset + 1]
    const opcode = first & 0x0f
    const masked = (second & 0x80) !== 0
    let length = second & 0x7f
    let cursor = offset + 2
    if (length === 126) {
      if (buffer.length - cursor < 2) break
      length = buffer.readUInt16BE(cursor)
      cursor += 2
    } else if (length === 127) {
      if (buffer.length - cursor < 8) break
      length = Number(buffer.readBigUInt64BE(cursor))
      cursor += 8
    }
    const maskOffset = cursor
    if (masked) cursor += 4
    if (buffer.length - cursor < length) break
    let payload = buffer.subarray(cursor, cursor + length)
    if (masked) {
      const mask = buffer.subarray(maskOffset, maskOffset + 4)
      const copy = Buffer.allocUnsafe(length)
      for (let index = 0; index < length; index += 1) {
        copy[index] = payload[index] ^ mask[index % 4]
      }
      payload = copy
    } else {
      payload = Buffer.from(payload)
    }
    frames.push({ opcode, payload })
    offset = cursor + length
  }
  return [frames, buffer.subarray(offset)]
}

function findCsc() {
  const candidates = [
    'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
    'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe',
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

function compiledPath() {
  const source = fs.readFileSync(SOURCE)
  const hash = createHash('sha1').update(source).digest('hex').slice(0, 12)
  return path.join(os.tmpdir(), `dsh-lan-share-screen-${hash}.exe`)
}

export class ScreenHub {
  constructor({ log }) {
    this.log = log
    this.viewers = new Set()
    this.control = false
    this.profile = { w: 1280, q: 60, fps: 10 }
    this.helper = null
    this.helperReady = null
    this.helperRestartAt = 0
    this.disposed = false
    this.supported = process.platform === 'win32'
  }

  status() {
    return {
      supported: this.supported,
      ready: Boolean(this.helper),
      viewers: this.viewers.size,
      control: this.control,
    }
  }

  setControl(enabled) {
    this.control = Boolean(enabled)
    this.log(`screen control ${this.control ? 'enabled' : 'disabled'}`)
    for (const viewer of this.viewers) {
      this.sendJson(viewer, { t: 'control', enabled: this.control })
    }
  }

  /** Handle an HTTP upgrade request for /lan-share/screen. */
  attach(req, socket, head) {
    if (!this.supported) {
      socket.write('HTTP/1.1 501 Not Implemented\r\ncontent-length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    const key = req.headers['sec-websocket-key']
    if (!key) {
      socket.write('HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${acceptKey(key)}`,
        '',
        '',
      ].join('\r\n'),
    )
    socket.setNoDelay(true)
    const viewer = { socket, alive: true, readyState: WS_OPEN, buffer: Buffer.alloc(0), skipped: 0 }
    this.viewers.add(viewer)
    this.log(`screen viewer attached (${this.viewers.size})`)

    const drop = () => {
      if (!viewer.alive) return
      viewer.alive = false
      this.viewers.delete(viewer)
      this.log(`screen viewer left (${this.viewers.size})`)
      if (this.viewers.size === 0) this.stopCapture()
    }

    socket.on('close', drop)
    socket.on('error', drop)
    socket.on('data', (chunk) => {
      viewer.buffer = Buffer.concat([viewer.buffer, chunk])
      const [frames, rest] = parseFrames(viewer.buffer)
      viewer.buffer = rest
      for (const frame of frames) {
        if (frame.opcode === 0x8) {
          try {
            socket.write(closeFrame(1000))
          } catch {}
          socket.end()
          drop()
          return
        }
        if (frame.opcode === 0x9) {
          try {
            socket.write(encodeFrame(0xa, frame.payload))
          } catch {}
          continue
        }
        if (frame.opcode === 0x1 || frame.opcode === 0x2) {
          this.handleMessage(frame.payload.toString('utf8'))
        }
      }
    })
    if (head && head.length) socket.emit('data', head)

    this.sendJson(viewer, { t: 'hello', control: this.control, profile: this.profile })
    this.startCapture()
  }

  sendJson(viewer, payload) {
    if (!viewer.alive) return
    try {
      viewer.socket.write(textFrame(JSON.stringify(payload)))
    } catch (error) {
      this.log('screen send failed:', error?.message || error)
    }
  }

  broadcastFrame(frame) {
    for (const viewer of this.viewers) {
      if (!viewer.alive) continue
      try {
        if (viewer.socket.writableLength > 4 * 1024 * 1024) {
          viewer.skipped += 1
          continue
        }
        viewer.socket.write(encodeFrame(0x2, frame))
      } catch (error) {
        this.log('screen frame failed:', error?.message || error)
      }
    }
  }

  handleMessage(text) {
    let message
    try {
      message = JSON.parse(text)
    } catch {
      return
    }
    const helper = this.helper
    if (!helper || !helper.stdin.writable) return

    const send = (line) => {
      try {
        helper.stdin.write(line + '\n')
      } catch {}
    }

    if (message.t === 'q') {
      const width = Math.max(480, Math.min(1920, Number(message.w) || this.profile.w))
      const quality = Math.max(30, Math.min(90, Number(message.q) || this.profile.q))
      const fps = Math.max(2, Math.min(60, Number(message.fps) || this.profile.fps))
      this.profile = { w: width, q: quality, fps }
      send(`size ${width} ${quality} ${fps}`)
      for (const viewer of this.viewers) this.sendJson(viewer, { t: 'profile', profile: this.profile })
      return
    }

    if (message.t === 'control') {
      this.setControl(Boolean(message.on))
      return
    }

    if (!this.control) return

    switch (message.t) {
      case 'm': {
        const x = Math.max(0, Math.min(65535, Math.round(Number(message.x) || 0)))
        const y = Math.max(0, Math.min(65535, Math.round(Number(message.y) || 0)))
        send(`move ${x} ${y}`)
        break
      }
      case 'b': {
        const button = [0, 1, 2].includes(message.b) ? message.b : 0
        send(`${message.d ? 'down' : 'up'} ${button}`)
        break
      }
      case 'w': {
        const delta = Math.max(-1200, Math.min(1200, Math.round(Number(message.d) || 0)))
        send(`wheel ${delta}`)
        break
      }
      case 'k': {
        const vk = Math.max(0, Math.min(255, Math.round(Number(message.vk) || 0)))
        send(`key ${vk} ${message.d ? 1 : 0}`)
        break
      }
      case 't': {
        const text = String(message.text || '').slice(0, 400)
        if (!text) break
        send(`text ${Buffer.from(text, 'utf8').toString('base64')}`)
        break
      }
      default:
        break
    }
  }

  ensureHelper() {
    if (this.helper) return Promise.resolve(this.helper)
    if (this.helperReady) return this.helperReady

    this.helperReady = new Promise((resolve, reject) => {
      try {
        const target = compiledPath()
        if (!fs.existsSync(target)) {
          const csc = findCsc()
          if (!csc) throw new Error('csc.exe not found (need .NET Framework 4.x)')
          const result = spawnSync(csc, ['/nologo', '/target:exe', `/out:${target}`, '/r:System.Drawing.dll', '/optimize+', '/codepage:65001', SOURCE], {
            encoding: 'utf8',
            windowsHide: true,
          })
          if (result.status !== 0) {
            throw new Error(`csc failed: ${(result.stdout || '') + (result.stderr || '')}`)
          }
          this.log('screen helper compiled:', target)
        }

        const helper = spawn(target, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
        helper.stderr.on('data', (chunk) => this.log('screen helper:', chunk.toString().trim()))
        helper.on('exit', (code) => {
          this.log('screen helper exited', code)
          this.helper = null
          this.helperReady = null
          this.helperRestartAt = 0
        })
        helper.stdout.on('data', (chunk) => this.onCaptureData(chunk))
        helper.stdin.write(`size ${this.profile.w} ${this.profile.q} ${this.profile.fps}\n`)
        this.helper = helper
        resolve(helper)
      } catch (error) {
        this.helperReady = null
        this.log('screen helper failed:', error?.message || error)
        reject(error)
      }
    })

    return this.helperReady
  }

  onCaptureData(chunk) {
    this.frameBuffer = Buffer.concat([this.frameBuffer || Buffer.alloc(0), chunk])
    for (;;) {
      const buffer = this.frameBuffer
      if (buffer.length < 4) return
      const magic = buffer.subarray(0, 4).toString('latin1')
      if (magic === 'LSF2') {
        if (buffer.length < 9) return
        const strips = buffer[8]
        let offset = 9
        let complete = true
        for (let index = 0; index < strips; index += 1) {
          if (buffer.length < offset + 8) {
            complete = false
            break
          }
          const length = buffer.readUInt32LE(offset + 4)
          if (length > 8 * 1024 * 1024) {
            this.frameBuffer = Buffer.alloc(0)
            return
          }
          if (buffer.length < offset + 8 + length) {
            complete = false
            break
          }
          offset += 8 + length
        }
        if (!complete) return
        const frame = buffer.subarray(0, offset)
        this.frameBuffer = buffer.subarray(offset)
        this.broadcastFrame(frame)
        continue
      }
      const length = buffer.readUInt32LE(0)
      if (length <= 0 || length > 8 * 1024 * 1024) {
        this.frameBuffer = Buffer.alloc(0)
        return
      }
      if (buffer.length < 4 + length) return
      const frame = buffer.subarray(4, 4 + length)
      this.frameBuffer = buffer.subarray(4 + length)
      this.broadcastFrame(frame)
    }
  }

  startCapture() {
    if (this.disposed || this.helper || this.viewers.size === 0) return
    if (Date.now() < this.helperRestartAt) return
    this.ensureHelper().catch((error) => {
      this.helperRestartAt = Date.now() + 15000
      for (const viewer of this.viewers) {
        this.sendJson(viewer, { t: 'error', message: String(error?.message || error) })
      }
    })
  }

  stopCapture() {
    const helper = this.helper
    this.helper = null
    this.helperReady = null
    this.frameBuffer = Buffer.alloc(0)
    if (helper) {
      try {
        helper.stdin.write('quit\n')
        helper.stdin.end()
      } catch {}
      setTimeout(() => {
        try {
          helper.kill()
        } catch {}
      }, 500)
      this.log('screen capture stopped')
    }
  }

  dropAll() {
    for (const viewer of this.viewers) {
      viewer.alive = false
      try {
        viewer.socket.write(closeFrame(1000))
        viewer.socket.end()
      } catch {}
    }
    this.viewers.clear()
    this.stopCapture()
  }

  dispose() {
    this.disposed = true
    this.dropAll()
  }
}
