/**
 * dsh-serial-monitor —— 串口核心（宿主半边，**不依赖 DSH API**，便于单测）。
 *
 * 设计口径：
 *   · 串口由**宿主进程**持有（不是浏览器 Web Serial）——每个物理口一个 hub、可多会话共享；这一会话的 AI 工具、
 *     右侧栏面板、刷新后的页面看到的是**同一个串口**；刷新页面不断线，面板关了串口也照旧开着。
 *   · 收到的数据进**环形缓冲**（默认 512 KB / 4000 块），面板按 seq 追平，AI 工具按自己的游标读新数据。
 *   · seq **单调递增、永不回绕**；「清空」只清缓冲，不重置 seq —— SSE 的 Last-Event-ID 才追得动。
 *   · 原生模块用 serialport（N-API 预编译，桌面版 Electron 直接可用，不需要编译工具链）。
 */
import { EventEmitter } from 'node:events'
import { StringDecoder } from 'node:string_decoder'
import { SerialPort } from 'serialport'

export const DEFAULT_BAUD = 115200
export const MAX_BUFFER_BYTES = 512 * 1024
export const MAX_CHUNKS = 4000
export const MAX_WAIT_MS = 15000

const DATA_BITS = new Set([5, 6, 7, 8])
const STOP_BITS = new Set([1, 1.5, 2])
const PARITIES = new Set(['none', 'even', 'odd', 'mark', 'space'])
const LINE_ENDINGS = new Set(['none', 'lf', 'crlf', 'cr', ''])

/** 十六进制输入 → Buffer。允许空格 / 逗号 / 0x 前缀。 */
export function parseHex(text) {
  const clean = String(text ?? '')
    .replace(/0x/gi, '')
    .replace(/[^0-9a-fA-F]/g, '')
  if (clean.length === 0) throw new Error('十六进制数据是空的')
  if (clean.length % 2 !== 0) throw new Error('十六进制数据必须是偶数个字符（例：48 65 6C 6C 6F）')
  return Buffer.from(clean, 'hex')
}

/** 行尾 → 实际追加的字节。 */
export function lineEndingBytes(value) {
  const key = value === undefined || value === null ? 'none' : String(value).toLowerCase()
  if (!LINE_ENDINGS.has(key)) throw new Error('lineEnding 只支持 none / lf / crlf / cr')
  if (key === 'lf') return Buffer.from('\n')
  if (key === 'crlf') return Buffer.from('\r\n')
  if (key === 'cr') return Buffer.from('\r')
  return Buffer.alloc(0)
}

/** 给人看的十六进制：`48 65 6C`。 */
export function prettyHex(hex, maxBytes = 256) {
  const clean = String(hex ?? '')
  const bytes = []
  for (let i = 0; i < clean.length && bytes.length < maxBytes; i += 2) bytes.push(clean.slice(i, i + 2))
  const suffix = clean.length > maxBytes * 2 ? ' …' : ''
  return bytes.join(' ').toUpperCase() + suffix
}

/** 字节数 → 人话（1.2 KB）。 */
export function humanBytes(n) {
  const value = Number(n) || 0
  if (value < 1024) return value + ' B'
  if (value < 1024 * 1024) return (value / 1024).toFixed(value < 10 * 1024 ? 1 : 0) + ' KB'
  return (value / 1024 / 1024).toFixed(1) + ' MB'
}

/** 把原生模块的报错翻译成能直接照做的中文。 */
export function explainPortError(path, error) {
  const raw = String((error && error.message) || error || '').trim()
  if (/access denied|permission denied|cannot open|busy|拒绝访问|占用/i.test(raw)) {
    return `打不开 ${path}：被别的程序占用了（Arduino 串口监视器 / 烧录工具 / 另一个串口助手），先关掉那个再试。原始错误：${raw}`
  }
  if (/file not found|no such file|cannot find|找不到/i.test(raw)) {
    return `打不开 ${path}：这个口不存在（USB 拔了？先调 serial_ports 看现在的口）。原始错误：${raw}`
  }
  return `打不开 ${path}：${raw}`
}

function normalizeOpenOptions(input = {}) {
  const path = String(input.path || '').trim()
  if (!path) throw new Error('没给串口路径（例：COM10 / /dev/ttyUSB0）。先调 serial_ports 看有哪些口。')
  const baudRate = Number(input.baudRate ?? DEFAULT_BAUD)
  if (!Number.isFinite(baudRate) || baudRate <= 0) throw new Error('baudRate 必须是正数')
  const dataBits = Number(input.dataBits ?? 8)
  if (!DATA_BITS.has(dataBits)) throw new Error('dataBits 只支持 5 / 6 / 7 / 8')
  const stopBits = Number(input.stopBits ?? 1)
  if (!STOP_BITS.has(stopBits)) throw new Error('stopBits 只支持 1 / 1.5 / 2')
  const parity = String(input.parity ?? 'none').toLowerCase()
  if (!PARITIES.has(parity)) throw new Error('parity 只支持 none / even / odd / mark / space')
  return { path, baudRate, dataBits, stopBits, parity, rtscts: Boolean(input.rtscts) }
}

/**
 * 一个串口会话：打开 / 关闭 / 收 / 发 / 读新数据 / 清空。
 *
 * 事件：
 *   · `data`   (chunk) —— 每收到一块 RX 或发出一块 TX
 *   · `status` (status)—— 连接状态变化（打开 / 关闭 / 出错）
 *   · `reset`  ()      —— 缓冲被清空（面板据此清屏）
 */
export class SerialHub extends EventEmitter {
  constructor(options = {}) {
    super()
    this.SerialPortImpl = options.SerialPortImpl || SerialPort
    this.maxBytes = Number(options.maxBytes || MAX_BUFFER_BYTES)
    this.maxChunks = Number(options.maxChunks || MAX_CHUNKS)
    this.port = null
    this.info = null
    this.decoder = null
    this.openedAt = 0
    this.seq = 0
    this.chunks = []
    this.bytes = 0
    this.rxBytes = 0
    this.txBytes = 0
    this.lastError = ''
    this.lastPath = ''
    this.disposed = false
  }

  async listPorts() {
    const ports = await this.SerialPortImpl.list()
    return (ports || [])
      .map((entry) => ({
        path: String(entry.path || ''),
        friendlyName: String(entry.friendlyName || ''),
        manufacturer: String(entry.manufacturer || ''),
        serialNumber: String(entry.serialNumber || ''),
        vendorId: String(entry.vendorId || ''),
        productId: String(entry.productId || ''),
        pnpId: String(entry.pnpId || ''),
        isUsb: /^usb/i.test(String(entry.pnpId || '')) || Boolean(entry.vendorId)
      }))
      .filter((entry) => entry.path)
      .sort((a, b) => {
        if (a.isUsb !== b.isUsb) return a.isUsb ? -1 : 1
        return a.path.localeCompare(b.path, 'en', { numeric: true })
      })
  }

  isOpen() {
    return Boolean(this.port && this.port.isOpen)
  }

  status() {
    const info = this.info
    return {
      connected: this.isOpen(),
      path: info ? info.path : '',
      lastPath: this.lastPath,
      baudRate: info ? info.baudRate : 0,
      dataBits: info ? info.dataBits : 8,
      stopBits: info ? info.stopBits : 1,
      parity: info ? info.parity : 'none',
      rtscts: info ? Boolean(info.rtscts) : false,
      openedBy: info ? info.source || '' : '',
      openedAt: this.openedAt,
      seq: this.seq,
      oldestSeq: this.chunks.length ? this.chunks[0].seq : this.seq + 1,
      bufferedChunks: this.chunks.length,
      bufferBytes: this.bytes,
      rxBytes: this.rxBytes,
      txBytes: this.txBytes,
      error: this.lastError
    }
  }

  async open(input = {}) {
    const options = normalizeOpenOptions(input)
    if (this.isOpen()) {
      const current = this.info
      const same =
        current &&
        current.path === options.path &&
        current.baudRate === options.baudRate &&
        current.dataBits === options.dataBits &&
        current.stopBits === options.stopBits &&
        current.parity === options.parity &&
        Boolean(current.rtscts) === options.rtscts
      if (same) return this.status()
      await this.close()
    }
    const sp = new this.SerialPortImpl({
      path: options.path,
      baudRate: options.baudRate,
      autoOpen: false,
      dataBits: options.dataBits,
      stopBits: options.stopBits,
      parity: options.parity,
      rtscts: options.rtscts
    })
    this.port = sp
    this.decoder = new StringDecoder('utf8')
    sp.on('data', (buffer) => this.#onData(buffer))
    sp.on('error', (error) => {
      if (this.port !== sp) return
      this.lastError = String((error && error.message) || error || '串口错误')
      this.emit('status', this.status())
    })
    sp.on('close', () => {
      if (this.port !== sp) return
      this.port = null
      this.info = null
      this.decoder = null
      this.openedAt = 0
      this.emit('status', this.status())
    })
    try {
      await new Promise((resolve, reject) => {
        sp.open((error) => (error ? reject(error) : resolve()))
      })
    } catch (error) {
      this.port = null
      this.decoder = null
      this.info = null
      this.openedAt = 0
      this.lastError = String((error && error.message) || error || '')
      throw new Error(explainPortError(options.path, error))
    }
    this.info = { ...options, source: input.source === 'ai' ? 'ai' : 'user' }
    this.lastPath = options.path
    this.openedAt = Date.now()
    this.lastError = ''
    this.emit('status', this.status())
    return this.status()
  }

  async close() {
    const sp = this.port
    this.port = null
    this.info = null
    this.openedAt = 0
    if (!sp) {
      this.emit('status', this.status())
      return this.status()
    }
    try {
      if (sp.isOpen) {
        await new Promise((resolve) => sp.close(() => resolve()))
      } else if (typeof sp.destroy === 'function') {
        sp.destroy()
      }
    } catch (error) {
      this.lastError = String((error && error.message) || error || '关闭串口失败')
    }
    this.emit('status', this.status())
    return this.status()
  }

  /**
   * 发一块数据。`source` 只影响面板上的标记（user / ai）。
   * @returns {Promise<{bytes:number, hex:string}>}
   */
  async write(input = {}) {
    const sp = this.port
    if (!sp || !sp.isOpen) throw new Error('串口还没打开 —— 先调 serial_open（或用面板上的「连接」）。')
    const encoding = String(input.encoding || 'text').toLowerCase()
    if (encoding !== 'text' && encoding !== 'hex') throw new Error('encoding 只支持 text / hex')
    const raw = encoding === 'hex' ? parseHex(input.data) : Buffer.from(String(input.data ?? ''), 'utf8')
    const suffix = lineEndingBytes(input.lineEnding)
    const buffer = suffix.length ? Buffer.concat([raw, suffix]) : raw
    if (buffer.length === 0) throw new Error('要发送的数据是空的')
    await new Promise((resolve, reject) => {
      sp.write(buffer, (error) => {
        if (error) return reject(new Error('写入串口失败：' + String(error.message || error)))
        sp.drain((drainError) => (drainError ? reject(new Error('等待串口发送失败：' + String(drainError.message || drainError))) : resolve()))
      })
    })
    this.txBytes += buffer.length
    this.#push({
      dir: 'tx',
      text: encoding === 'hex' ? '' : String(input.data ?? ''),
      hex: buffer.toString('hex'),
      size: buffer.length,
      source: String(input.source || 'user')
    })
    return { bytes: buffer.length, hex: buffer.toString('hex') }
  }

  /**
   * 从 `cursor`（含）往后取块。`dir` 过滤方向，默认只回 RX。
   */
  readFrom(cursor, options = {}) {
    const from = Math.max(1, Math.floor(Number(cursor) || 1))
    const dir = options.dir === undefined ? 'rx' : options.dir
    const oldestSeq = this.chunks.length ? this.chunks[0].seq : this.seq + 1
    const chunks = this.chunks.filter((chunk) => chunk.seq >= from && (dir === null || chunk.dir === dir))
    return {
      chunks,
      nextCursor: chunks.length ? chunks[chunks.length - 1].seq + 1 : from,
      missed: from < oldestSeq,
      oldestSeq,
      latestSeq: this.seq
    }
  }

  /**
   * 等新数据：先看手里有没有，没有就等到 `waitMs` 或 `until` 命中。
   * `until` 是**子串**匹配（不是正则）；`dir` 默认 rx。
   */
  waitForData(options = {}) {
    const cursor = Math.max(1, Math.floor(Number(options.cursor) || 1))
    const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number(options.waitMs) || 0))
    const until = options.until ? String(options.until) : ''
    const dir = options.dir === undefined ? 'rx' : options.dir
    const matches = (list) => {
      if (until) return list.some((chunk) => chunk.dir === 'rx' && chunk.text.includes(until))
      return list.length > 0
    }
    const snapshot = this.readFrom(cursor, { dir })
    if (matches(snapshot.chunks) || snapshot.missed || waitMs === 0) return Promise.resolve(snapshot)
    return new Promise((resolve) => {
      const list = snapshot.chunks.slice()
      let finished = false
      const finish = () => {
        if (finished) return
        finished = true
        clearTimeout(timer)
        this.off('data', onData)
        this.off('reset', finish)
        this.off('status', onStatus)
        const merged = this.readFrom(cursor, { dir })
        resolve({ ...merged, chunks: dedupeChunks([...list, ...merged.chunks]) })
      }
      const onData = (chunk) => {
        if (chunk.seq < cursor || (dir !== null && chunk.dir !== dir)) return
        list.push(chunk)
        if (matches(list)) finish()
      }
      const onStatus = (status) => {
        if (!status || !status.connected) finish()
      }
      const timer = setTimeout(finish, waitMs)
      this.on('data', onData)
      this.on('reset', finish)
      this.on('status', onStatus)
    })
  }

  clear() {
    this.chunks = []
    this.bytes = 0
    this.rxBytes = 0
    this.txBytes = 0
    this.lastError = ''
    this.emit('reset')
    this.emit('status', this.status())
    return this.status()
  }

  async dispose() {
    this.disposed = true
    try {
      await this.close()
    } catch {
      /* 卸载时关不掉也就算了 */
    }
    this.removeAllListeners()
  }

  #onData(buffer) {
    if (!buffer || buffer.length === 0 || this.disposed) return
    this.rxBytes += buffer.length
    let text = ''
    try {
      text = this.decoder ? this.decoder.write(buffer) : buffer.toString('utf8')
    } catch {
      text = buffer.toString('utf8')
    }
    this.#push({ dir: 'rx', text, hex: buffer.toString('hex'), size: buffer.length, source: 'device' })
  }

  #push(partial) {
    const chunk = {
      seq: ++this.seq,
      at: Date.now(),
      dir: partial.dir,
      text: partial.text || '',
      hex: partial.hex || '',
      size: partial.size || 0,
      source: partial.source || 'device'
    }
    this.chunks.push(chunk)
    this.bytes += chunk.size
    while ((this.chunks.length > this.maxChunks || this.bytes > this.maxBytes) && this.chunks.length > 1) {
      const dropped = this.chunks.shift()
      this.bytes -= dropped.size
    }
    this.emit('data', chunk)
  }
}

function dedupeChunks(chunks) {
  const seen = new Set()
  const out = []
  for (const chunk of chunks) {
    if (seen.has(chunk.seq)) continue
    seen.add(chunk.seq)
    out.push(chunk)
  }
  return out.sort((a, b) => a.seq - b.seq)
}

/** 把块拼成给人/AI 看的一段文本（默认带时间）。 */
export function renderChunks(chunks, options = {}) {
  const format = String(options.format || 'text').toLowerCase()
  const withTime = options.withTime !== false
  const lines = []
  for (const chunk of chunks) {
    let body = ''
    if (format === 'hex') body = prettyHex(chunk.hex)
    else if (format === 'both') {
      const text = chunk.text
      const hex = prettyHex(chunk.hex)
      body = text ? text + (hex ? '\n  hex: ' + hex : '') : hex
    } else {
      body = chunk.text
    }
    if (!body && chunk.size > 0) body = prettyHex(chunk.hex)
    if (!body) continue
    const stamp = withTime ? '[' + formatClock(chunk.at) + '] ' : ''
    lines.push(stamp + body)
  }
  return lines.join('\n')
}

/** HH:MM:SS.mmm（本地时间）。 */
export function formatClock(at) {
  const date = new Date(Number(at) || Date.now())
  const pad = (value, width = 2) => String(value).padStart(width, '0')
  return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) + '.' + pad(date.getMilliseconds(), 3)
}
