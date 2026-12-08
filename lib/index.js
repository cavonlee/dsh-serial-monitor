/**
 * dsh-serial-monitor —— 宿主半边：右侧栏串口工具 + 给 AI 用的串口工具 + 随插件注册的技能。
 *
 * 对外四件事：
 *   1. 面板用的 HTTP 路由（前缀 /dsh-serial-monitor，GET 只读、POST 要 `x-dsh-serial: 1`）；
 *      `GET /events` 是 SSE 实时流，`GET /pending?since=` 是给 SSE 不通时的轮询兜底。
 *   2. 8 个 AI 工具（serial_ports / open / close / status / send / read / clear / panel）——
 *      AI 和人在**同一会话的串口**上收发：AI 发的会在面板里标成 AI，人发的 AI 也读得到。
 *   3. 随插件注册 **`serial` 技能**（`ctx.skills.register`，正文在 `skill/serial.md`）——
 *      什么时候该开串口、怎么发、怎么等回包、口被占用 / 波特率 / ESP32 复位这些坑。
 *   4. 串口由宿主进程持有：刷新页面不断线、面板关掉串口仍开着、AI 随时能读写。
 *
 * ⛔ 可复用铁律：代码里没有本机绝对路径，所有参数（串口 / 波特率 / 行尾）都由调用方给，
 *    默认值只有通用值（115200 8N1）。
 */
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { SerialHub, DEFAULT_BAUD, MAX_WAIT_MS, humanBytes, renderChunks } from './serial-core.js'

const PREFIX = '/dsh-serial-monitor'
const PLUGIN = 'dsh-serial-monitor'
const VERSION = '0.8.0'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const MAX_TOOL_TEXT = 12000

/** 插件目录（技能正文 `skill/` 与 `resourceBase` 的基准，跟着插件走，不写本机绝对路径）。 */
const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = resolve(HERE, '..')
const SKILL_DIR = resolve(PLUGIN_DIR, 'skill')

/**
 * 随插件注册的技能。⛔ 技能名只收小写 kebab-case ASCII；`source` 必须自己给
 * （不传的话目录里看得见、模型一加载就报 `source must be a string`）。
 */
const SKILL_DEFS = [
  {
    name: 'serial',
    file: 'serial.md',
    description:
      '串口工具 · 列口 / 打开 / 发送 / 读取 / 等回包 / 关闭 —— 用 serial_* 工具操作宿主串口；AI 与人在右侧栏「串口」面板看同一条收发。含波特率、行尾、二进制、口被占用、ESP32 复位等坑。',
    whenToUse:
      '用户提到串口 / COM 口 / /dev/ttyUSB / UART / 串口监视器 / 看设备日志 / 给板子发命令 / 烧录后看输出，或要用 serial_* 工具时。'
  }
]

export const inject = ['webServer', 'tools', 'skills']

function log(message) {
  try {
    console.log('[dsh-serial-monitor] ' + message)
  } catch {
    /* 没 console 就算了 */
  }
}

/**
 * 端口注册表规则：一个物理口只开一个 SerialHub，多个会话可以**共享**它；
 * 每个会话记自己当前挂在哪个口（sessionPort）。最后一个会话断开时才真正关口。
 */

/**
 * AI **显式请求**打开右侧栏「串口」面板。
 * 只带「发起请求的会话」；前端只在当前屏幕会话 == 这个会话时才开，别的会话不抢。
 * 60s 内有效，前端打开后 POST /panel-ack 清掉。
 */
let panelRequest = null
let panelRequestSeq = 0
const PANEL_REQUEST_TTL_MS = 60_000

function currentPanelRequest() {
  if (panelRequest && Date.now() - panelRequest.at > PANEL_REQUEST_TTL_MS) panelRequest = null
  return panelRequest
}

function agentKey(exec) {
  const id = exec && exec.agent && exec.agent.id
  return id ? String(id) : 'global'
}

export function apply(ctx, options = {}) {
  const createHub = typeof options.createHub === 'function' ? options.createHub : () => new SerialHub()
  /** path -> { hub, sessions:Set<sessionId>, path }；一个物理口一个 hub，多会话共享。 */
  const ports = new Map()
  /** sessionId -> path（这个会话当前挂在哪个口）。 */
  const sessionPort = new Map()
  const cursors = new Map()
  const idleHub = createHub()

  const sessionKey = (sessionId) => String(sessionId || 'global')

  function activeEntry(sessionId) {
    const path = sessionPort.get(sessionKey(sessionId))
    return path ? ports.get(path) : null
  }

  function hubForSession(sessionId) {
    return activeEntry(sessionId)?.hub || idleHub
  }

  function cursorFor(exec, hub) {
    const key = agentKey(exec)
    if (!cursors.has(key)) cursors.set(key, hub.seq + 1)
    return cursors.get(key)
  }

  function setCursor(exec, value) {
    cursors.set(agentKey(exec), value)
  }

  function setCursorForSession(sessionId, value) {
    cursors.set(sessionKey(sessionId), value)
  }

  function paramsMatch(status, optionsForOpen) {
    if (!status || !status.connected) return false
    const num = (value, fallback) => {
      const n = Number(value === undefined || value === null || value === '' ? fallback : value)
      return Number.isFinite(n) ? n : fallback
    }
    return (
      String(status.path) === String(optionsForOpen.path || '') &&
      Number(status.baudRate) === num(optionsForOpen.baudRate, 115200) &&
      Number(status.dataBits) === num(optionsForOpen.dataBits, 8) &&
      Number(status.stopBits) === num(optionsForOpen.stopBits, 1) &&
      String(status.parity || 'none') === String(optionsForOpen.parity || 'none') &&
      Boolean(status.rtscts) === Boolean(optionsForOpen.rtscts)
    )
  }

  async function detachSession(sessionId) {
    const key = sessionKey(sessionId)
    const path = sessionPort.get(key)
    if (!path) return { detached: false, closed: false, remaining: 0, path: '' }
    sessionPort.delete(key)
    cursors.delete(key)
    const entry = ports.get(path)
    if (!entry) return { detached: false, closed: false, remaining: 0, path }
    entry.sessions.delete(key)
    if (entry.sessions.size > 0) {
      return { detached: true, closed: false, remaining: entry.sessions.size, path }
    }
    ports.delete(path)
    try {
      await entry.hub.close()
    } catch {
      /* 已经关了 */
    }
    try {
      await entry.hub.dispose()
    } catch {
      /* 忽略 */
    }
    return { detached: true, closed: true, remaining: 0, path }
  }

  async function openForSession(sessionId, rawOptions) {
    const key = sessionKey(sessionId)
    const optionsForOpen = { ...(rawOptions || {}) }
    const path = String(optionsForOpen.path || '').trim()
    if (!path) throw new Error('缺少串口路径（path）')
    const source = optionsForOpen.source === 'user' ? 'user' : 'ai'
    const currentPath = sessionPort.get(key)
    if (currentPath && currentPath !== path) await detachSession(key)

    let entry = ports.get(path)
    if (entry && entry.hub.isOpen()) {
      const status = entry.hub.status()
      const sameParams = paramsMatch(status, optionsForOpen)
      if (entry.sessions.has(key)) {
        if (!sameParams && entry.sessions.size === 1) {
          const reopened = await entry.hub.open({ ...optionsForOpen, path, source })
          cursors.set(key, entry.hub.seq + 1)
          return { status: reopened, alreadyOpen: true, shared: false, sharedWith: 1, path, paramsApplied: true }
        }
        return {
          status,
          alreadyOpen: true,
          shared: entry.sessions.size > 1,
          sharedWith: entry.sessions.size,
          path,
          paramsApplied: sameParams
        }
      }
      /* 另一个会话已经开着：不管它请求的参数，直接挂上去用现有连接，并告诉调用方。 */
      entry.sessions.add(key)
      sessionPort.set(key, path)
      if (!cursors.has(key)) cursors.set(key, entry.hub.seq + 1)
      return {
        status,
        alreadyOpen: true,
        shared: entry.sessions.size > 1,
        sharedWith: entry.sessions.size,
        path,
        paramsApplied: sameParams
      }
    }

    let hub = entry?.hub
    if (!hub) {
      hub = createHub()
      entry = { hub, sessions: new Set(), path }
      ports.set(path, entry)
    } else {
      /* 口断过（USB 掉了 / 出错）：清掉旧会话映射，重新打开 */
      for (const other of entry.sessions) {
        if (other !== key) {
          sessionPort.delete(other)
          cursors.delete(other)
        }
      }
      entry.sessions.clear()
    }
    const status = await hub.open({ ...optionsForOpen, path, source })
    entry.sessions.add(key)
    sessionPort.set(key, path)
    cursors.set(key, hub.seq + 1)
    return { status, alreadyOpen: false, shared: false, sharedWith: 1, path, paramsApplied: true }
  }

  async function closeForSession(sessionId) {
    const result = await detachSession(sessionId)
    return { ...result, status: idleHub.status() }
  }

  function statusForSession(sessionId) {
    const entry = activeEntry(sessionId)
    return {
      status: entry ? entry.hub.status() : idleHub.status(),
      shared: entry ? entry.sessions.size > 1 : false,
      sharedWith: entry ? entry.sessions.size : 0,
      path: entry ? entry.path : ''
    }
  }

  /* ── 小工具：HTTP ─────────────────────────────────────────────────────────── */

  const sendJson = (res, status, value) => {
    const body = Buffer.from(JSON.stringify(value))
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'no-store'
    })
    res.end(body)
  }

  const readBody = async (req) => {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      total += chunk.length
      if (total > MAX_BODY_BYTES) throw new Error('请求体太大')
      chunks.push(chunk)
    }
    if (!chunks.length) return {}
    const text = Buffer.concat(chunks).toString('utf8')
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('请求体不是合法 JSON')
    }
  }

  const requirePost = (req) => {
    if (req.headers['x-dsh-serial'] !== '1') {
      const error = new Error('缺少 x-dsh-serial: 1 请求头（写操作只接受本插件面板的请求）')
      error.statusCode = 403
      throw error
    }
  }

  const parseBaud = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_BAUD
  }

  /* ── SSE：面板的实时流 ────────────────────────────────────────────────────── */

  const openEventStream = (req, res, hub) => {
    const url = new URL(req.url || '/', 'http://local')
    const lastId = Number(req.headers['last-event-id'] || url.searchParams.get('since') || 0) || 0
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    })
    if (res.socket && typeof res.socket.setNoDelay === 'function') res.socket.setNoDelay(true)
    let closed = false
    const write = (frame) => {
      if (closed) return
      try {
        res.write(frame)
      } catch {
        closed = true
      }
    }
    const send = (event, data, id) => {
      let frame = ''
      if (id !== undefined) frame += 'id: ' + id + '\n'
      frame += 'event: ' + event + '\n'
      frame += 'data: ' + JSON.stringify(data) + '\n\n'
      write(frame)
    }
    const snapshot = hub.readFrom(lastId + 1, { dir: null })
    send('status', hub.status())
    for (const chunk of snapshot.chunks) send('data', chunk, chunk.seq)
    if (snapshot.missed) send('gap', { oldestSeq: snapshot.oldestSeq, latestSeq: snapshot.latestSeq })

    const onData = (chunk) => send('data', chunk, chunk.seq)
    const onStatus = (status) => send('status', status)
    const onReset = () => send('reset', hub.status())
    hub.on('data', onData)
    hub.on('status', onStatus)
    hub.on('reset', onReset)
    const heartbeat = setInterval(() => write(': ping\n\n'), 15000)
    const cleanup = () => {
      if (closed) return
      closed = true
      clearInterval(heartbeat)
      hub.off('data', onData)
      hub.off('status', onStatus)
      hub.off('reset', onReset)
      try {
        res.end()
      } catch {
        /* 已经断了 */
      }
    }
    req.on('close', cleanup)
    res.on('close', cleanup)
    res.on('error', cleanup)
  }

  /* ── 路由（前缀 /dsh-serial-monitor） ──────────────────────────────────────────── */

  ctx.effect(
    () =>
      ctx.webServer.register({
        kind: 'prefix',
        path: PREFIX,
        async handler(req, res) {
          const url = new URL(req.url || '/', 'http://local')
          const pathname = url.pathname
          const sessionId = url.searchParams.get('session') || ''
          const hub = hubForSession(sessionId)
          try {
            if (req.method === 'POST') {
              requirePost(req)
              if (pathname === PREFIX + '/open') {
                const body = await readBody(req)
                const result = await openForSession(sessionId, { ...(body || {}), source: 'user' })
                return sendJson(res, 200, { ok: true, ...result })
              }
              if (pathname === PREFIX + '/close') {
                const result = await closeForSession(sessionId)
                return sendJson(res, 200, { ok: true, ...result })
              }
              if (pathname === PREFIX + '/write') {
                const body = await readBody(req)
                const result = await hub.write({
                  data: body.data,
                  encoding: body.encoding,
                  lineEnding: body.lineEnding,
                  source: body.source === 'ai' ? 'ai' : 'user'
                })
                return sendJson(res, 200, { ok: true, ...result, status: hub.status() })
              }
              if (pathname === PREFIX + '/clear') {
                const status = hub.clear()
                setCursorForSession(sessionId, hub.seq + 1)
                return sendJson(res, 200, { ok: true, status })
              }
              if (pathname === PREFIX + '/panel-ack') {
                const body = await readBody(req)
                if (panelRequest && panelRequest.id === String(body.id || '')) panelRequest = null
                return sendJson(res, 200, { ok: true })
              }
              return sendJson(res, 404, { ok: false, error: '未知的接口' })
            }
            if (pathname === PREFIX || pathname === PREFIX + '/') {
              return sendJson(res, 200, {
                ok: true,
                plugin: PLUGIN,
                version: VERSION,
                ...statusForSession(sessionId),
                panel: currentPanelRequest(),
                routes: ['/status', '/ports', '/events', '/pending', '/log', '/open', '/close', '/write', '/clear', '/panel', '/panel-ack']
              })
            }
            if (pathname === PREFIX + '/panel') return sendJson(res, 200, { ok: true, panel: currentPanelRequest() })
            if (pathname === PREFIX + '/status')
              return sendJson(res, 200, { ok: true, ...statusForSession(sessionId), panel: currentPanelRequest() })
            if (pathname === PREFIX + '/ports') {
              const ports = await hub.listPorts()
              return sendJson(res, 200, { ok: true, ports })
            }
            if (pathname === PREFIX + '/pending') {
              const since = Number(url.searchParams.get('since') || 0) || 0
              const limit = Math.max(1, Math.min(2000, Number(url.searchParams.get('limit') || 500) || 500))
              const snapshot = hub.readFrom(since + 1, { dir: null })
              const chunks = snapshot.chunks.slice(-limit)
              return sendJson(res, 200, {
                ok: true,
                status: hub.status(),
                chunks,
                nextCursor: chunks.length ? chunks[chunks.length - 1].seq + 1 : since + 1,
                missed: snapshot.missed || snapshot.chunks.length > chunks.length,
                oldestSeq: snapshot.oldestSeq,
                latestSeq: snapshot.latestSeq
              })
            }
            if (pathname === PREFIX + '/log') {
              const since = Number(url.searchParams.get('since') || 0) || 0
              const format = url.searchParams.get('format') || 'text'
              const snapshot = hub.readFrom(since + 1, { dir: null })
              return sendJson(res, 200, {
                ok: true,
                text: renderChunks(snapshot.chunks, { format }),
                nextCursor: snapshot.nextCursor,
                missed: snapshot.missed
              })
            }
            if (pathname === PREFIX + '/events') return openEventStream(req, res, hub)
            return sendJson(res, 404, { ok: false, error: '未知的接口' })
          } catch (error) {
            const statusCode = Number(error && error.statusCode) || 400
            if (res.headersSent) {
              try {
                res.end()
              } catch {
                /* 已经断了 */
              }
              return
            }
            sendJson(res, statusCode, { ok: false, error: String((error && error.message) || error) })
          }
        }
      }),
    PLUGIN + ': routes'
  )

  ctx.effect(
    () => () => {
      for (const entry of ports.values()) void entry.hub.dispose()
      ports.clear()
      sessionPort.clear()
      cursors.clear()
      void idleHub.dispose()
    },
    PLUGIN + ': dispose ports'
  )

  /* ── AI 工具 ──────────────────────────────────────────────────────────────── */

  const register = (definition, label) => ctx.effect(() => ctx.tools.register(definition), PLUGIN + ': tool ' + label)

  const statusLine = (status) => {
    if (!status.connected) {
      return status.lastPath
        ? `串口未连接（上次是 ${status.lastPath}）。用 serial_open 重新打开。`
        : '串口未连接。先调 serial_ports 看有哪些口，再调 serial_open。'
    }
    const parity = String(status.parity || 'none').toUpperCase().charAt(0)
    return `串口 ${status.path} @ ${status.baudRate} ${status.dataBits}${parity}${status.stopBits}（已连接）`
  }

  const bufferLine = (status) =>
    `本次共收 ${humanBytes(status.rxBytes)}、发 ${humanBytes(status.txBytes)}；缓冲 ${status.bufferedChunks} 块 / ${humanBytes(status.bufferBytes)}。`

  const clip = (text) => {
    const value = String(text ?? '')
    if (value.length <= MAX_TOOL_TEXT) return value
    return value.slice(0, MAX_TOOL_TEXT) + `\n…（只显示前 ${MAX_TOOL_TEXT} 字，后面的用 serial_read 分段读）`
  }

  register(
    {
      name: 'serial_ports',
      description:
        '列出本机串口（COM 口 / /dev/ttyUSB*）：路径、名称、厂商、VID/PID、序列号。USB 串口排在前面。打开串口前先调它。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: textOutput(),
      execute: async (_args, exec) => {
        const hub = hubForSession(agentKey(exec))
        const ports = await hub.listPorts()
        if (!ports.length) return '没有发现串口设备。检查 USB 线是否插好、驱动是否装好（设备管理器里有没有 COM 口）。'
        const lines = ports.map((port) => {
          const bits = [port.path]
          if (port.friendlyName) bits.push(port.friendlyName)
          if (port.manufacturer) bits.push(port.manufacturer)
          if (port.vendorId || port.productId) bits.push('VID ' + (port.vendorId || '?') + ' PID ' + (port.productId || '?'))
          if (port.serialNumber) bits.push('SN ' + port.serialNumber)
          return bits.join('  ·  ')
        })
        const usb = ports.filter((port) => port.isUsb).length
        return `发现 ${ports.length} 个串口（USB ${usb} 个）：\n` + lines.join('\n')
      }
    },
    'ports'
  )

  register(
    {
      name: 'serial_open',
      description:
        '打开当前会话要用的串口（默认 115200 8N1）。这个口已经被另一个会话打开时，**不管参数直接挂上去共享**，使用现有连接并提示已开启；要改参数得让所有会话先断开。换了口会先处理旧连接再打开。',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '串口路径，例：COM10 或 /dev/ttyUSB0' },
          baudRate: { type: 'number', description: '波特率，默认 115200' },
          dataBits: { type: 'number', description: '数据位 5/6/7/8，默认 8' },
          stopBits: { type: 'number', description: '停止位 1/1.5/2，默认 1' },
          parity: { type: 'string', description: '校验 none/even/odd/mark/space，默认 none' },
          rtscts: { type: 'boolean', description: '硬件流控，默认 false' }
        },
        required: ['path'],
        additionalProperties: false
      },
      output: textOutput(),
      execute: async (args, exec) => {
        const result = await openForSession(agentKey(exec), { ...(args || {}), source: 'ai' })
        const status = result.status
        const head = result.shared
          ? `这个口已经开着（另一个会话：${status.path} @ ${status.baudRate}），已直接连过去共享。`
          : result.alreadyOpen
            ? '这个口已经开着，直接复用。'
            : statusLine(status)
        const paramNote =
          result.alreadyOpen && result.paramsApplied === false
            ? `\n注意：这个口已经用 ${status.baudRate} 打开，你给的参数没有改；要改参数得让所有会话先断开。`
            : ''
        // 连接成功就顺手在发起会话打开面板的收发页：用户不用再点一下
        if (status && status.connected) {
          const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : ''
          panelRequest = { id: 'p' + ++panelRequestSeq, at: Date.now(), sessionId, view: 'log' }
        }
        return `${head}${paramNote}\n${bufferLine(status)}\n已经可以用 serial_send 发命令、serial_read 读日志。面板已经切到收发页。`
      }
    },
    'open'
  )

  register(
    {
      name: 'serial_close',
      description:
        '从当前会话断开这个串口；如果还有别的会话在用，口保持打开，最后一个断开才真正关闭。断开后这一会话的 AI 和面板都不能再收发，重新用需要再 serial_open。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: textOutput(),
      execute: async (_args, exec) => {
        const result = await closeForSession(agentKey(exec))
        if (result.closed) return '串口已关闭。'
        if (result.detached) return `已从共享口断开；还有 ${result.remaining} 个会话在用，口保持打开。`
        return '串口本来就是关着的。'
      }
    },
    'close'
  )

  register(
    {
      name: 'serial_status',
      description:
        '看当前会话的串口状态：是否打开、口与参数、收发了多少、缓冲里有什么、最近收到的几行。AI 中途接手时先调它。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: textOutput(),
      execute: async (_args, exec) => {
        const view = statusForSession(agentKey(exec))
        const status = view.status
        const hub = hubForSession(agentKey(exec))
        const recent = hub.readFrom(Math.max(1, status.seq - 7), { dir: 'rx' }).chunks
        const lines = [statusLine(status), bufferLine(status)]
        if (view.shared) lines.push(`共享：${view.sharedWith} 个会话在用这个口。`)
        if (status.error) lines.push('最近一次错误：' + status.error)
        if (recent.length) {
          lines.push('── 最近收到的数据 ──')
          lines.push(clip(renderChunks(recent)))
        }
        return lines.join('\n')
      }
    },
    'status'
  )

  register(
    {
      name: 'serial_send',
      description:
        '向当前会话的串口发送数据（文本或十六进制），发完默认等 800ms 把设备的回包一起返回 —— 这是「发命令看回复」的常用姿势。等不到就返回「没有回包」，串口保持打开。',
      parameters: {
        type: 'object',
        properties: {
          data: { type: 'string', description: '要发送的内容：文本，或十六进制字符串（例：48 65 6C）' },
          encoding: { type: 'string', description: 'text（默认）或 hex' },
          lineEnding: { type: 'string', description: '行尾 none（默认）/ lf / crlf' },
          waitMs: { type: 'number', description: '发完等回包多久（毫秒），默认 800，0 = 不等' },
          until: { type: 'string', description: '等到回包里出现这段文字就立刻返回（子串匹配），可选' }
        },
        required: ['data'],
        additionalProperties: false
      },
      output: textOutput(),
      execute: async (args, exec) => {
        const hub = hubForSession(agentKey(exec))
        if (!hub.isOpen()) return '串口还没打开 —— 先调 serial_open。'
        const cursor = hub.seq + 1
        const result = await hub.write({
          data: args.data,
          encoding: args.encoding || 'text',
          lineEnding: args.lineEnding || 'none',
          source: 'ai'
        })
        const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number(args.waitMs ?? 800) || 0))
        const encoding = String(args.encoding || 'text').toLowerCase()
        const sent =
          `已发送 ${result.bytes} 字节（${encoding === 'hex' ? 'hex' : 'text'}` +
          (args.lineEnding && args.lineEnding !== 'none' ? ' + ' + String(args.lineEnding).toUpperCase() : '') +
          '）到 ' + hub.status().path + '。'
        if (waitMs === 0) {
          setCursor(exec, hub.seq + 1)
          return sent + '\n没有等回包（waitMs=0）。需要的话用 serial_read 读。'
        }
        const waited = await hub.waitForData({ cursor, waitMs, until: args.until })
        setCursor(exec, waited.nextCursor)
        const body = renderChunks(waited.chunks)
        if (!body) {
          return sent + `\n等了 ${waitMs} ms 没有回包（串口还开着）。`
        }
        const matched = args.until && waited.chunks.some((chunk) => chunk.text.includes(String(args.until)))
        return (
          sent +
          `\n── 回包（等了 ${waitMs} ms 以内${matched ? '，命中「' + args.until + '」' : ''}，收到 ${waited.chunks.reduce((sum, chunk) => sum + chunk.size, 0)} 字节）──\n` +
          clip(body)
        )
      }
    },
    'send'
  )

  register(
    {
      name: 'serial_read',
      description:
        '读串口新收到的数据（RX）。只回上次 read/send 之后的新数据，不重复。waitMs>0 时会等新数据（适合盯着看设备输出 / 等一条日志出现）。',
      parameters: {
        type: 'object',
        properties: {
          waitMs: { type: 'number', description: '最多等多久（毫秒），默认 0 = 立刻返回；上限 15000' },
          until: { type: 'string', description: '等到出现这段文字就立刻返回（子串匹配），可选' },
          format: { type: 'string', description: 'text（默认）/ hex / both' }
        },
        required: [],
        additionalProperties: false
      },
      output: textOutput(),
      execute: async (args, exec) => {
        const hub = hubForSession(agentKey(exec))
        const status = hub.status()
        const waitMs = Math.max(0, Math.min(MAX_WAIT_MS, Number(args.waitMs ?? 0) || 0))
        const cursor = cursorFor(exec, hub)
        const result = await hub.waitForData({ cursor, waitMs, until: args.until })
        if (!result.chunks.length) {
          return status.connected
            ? `等了 ${waitMs} ms 没有收到新数据（${status.path} @ ${status.baudRate} 仍打开）。`
            : '串口未打开，也没有新数据。'
        }
        setCursor(exec, result.nextCursor)
        const bytes = result.chunks.reduce((sum, chunk) => sum + chunk.size, 0)
        const missed = result.missed ? '（AI 游标之前的旧数据已被缓冲挤掉，这里从最早的还在的开始）\n' : ''
        return (
          `${status.connected ? `${status.path} @ ${status.baudRate}` : '串口已关闭'}：收到 ${bytes} 字节 / ${result.chunks.length} 块。\n` +
          missed +
          clip(renderChunks(result.chunks, { format: args.format || 'text' }))
        )
      }
    },
    'read'
  )

  register(
    {
      name: 'serial_clear',
      description: '清空串口缓冲（不影响串口连接）。看完一段日志、准备抓下一段时用。',
      parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      output: textOutput(),
      execute: async (_args, exec) => {
        const hub = hubForSession(agentKey(exec))
        hub.clear()
        setCursor(exec, hub.seq + 1)
        return '串口缓冲已清空（串口连接不变）。'
      }
    },
    'clear'
  )

  register(
    {
      name: 'serial_panel',
      description:
        '在当前会话的右侧栏打开「串口」窗口。默认 view=log：直接显示当前会话正在用的串口收发页；view=select：选口页。只影响界面，不开关串口。用户说「打开串口窗口 / 让我看看串口」时调用；不要自动调用。要开串口用 serial_open。',
      parameters: {
        type: 'object',
        properties: {
          view: {
            type: 'string',
            enum: ['log', 'select'],
            description: 'log（默认）=当前串口的收发页；select=选口页'
          }
        },
        required: [],
        additionalProperties: false
      },
      output: textOutput(),
      execute: async (args, exec) => {
        const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : ''
        const view = args && args.view === 'select' ? 'select' : 'log'
        panelRequest = { id: 'p' + ++panelRequestSeq, at: Date.now(), sessionId, view }
        return sessionId
          ? `已请求在发起会话的右侧栏打开「串口」${view === 'select' ? '选口页' : '当前串口的收发页'}（只影响界面，不开关串口）。${
              view === 'select' ? '你可以在里面选口连接。' : '当前会话没有连接时会落到选口页。'
            }如果你当前看的是别的会话，不会抢过去；切回这个会话后 60 秒内会自动打开。`
          : '已请求打开「串口」面板；没有会话信息，可能不会自动弹出，请手动点 + → 串口。'
      }
    },
    'panel'
  )

  /* ────────────────────────── 随插件注册技能：serial ────────────────────────── */

  /**
   * 技能名 `serial`：什么时候该开串口、怎么发、怎么等回包，以及口被占用 / 波特率 / ESP32 复位这些坑。
   *
   * 契约（host 的 `skills` 服务，与右侧栏插件同一份）：
   *   `ctx.skills.register({ name, description, content, whenToUse, invocation, source, resourceBase })`
   *   · `name` 只收小写 kebab-case ASCII；`description` 非空；
   *   · `source` 必须自己给（运行时注册填 `'runtime'`），否则模型一加载就报 `source must be a string`；
   *   · `resourceBase` 指向插件目录（`skill/` 就在它下面）；
   *   · `register()` 自己把生命周期挂到当前 ctx，不需要再包 ctx.effect。
   *
   * ⛔ 只 try/catch 记日志：技能注册失败（比如技能名撞了）不能把路由 / 工具 / 面板一起带下水。
   */
  for (const skill of SKILL_DEFS) {
    try {
      ctx.skills.register({
        name: skill.name,
        description: skill.description,
        whenToUse: skill.whenToUse,
        content: readFileSync(resolve(SKILL_DIR, skill.file), 'utf8'),
        invocation: { modelInvocable: true, userInvocable: true },
        source: 'runtime',
        resourceBase: { kind: 'directory', path: PLUGIN_DIR }
      })
    } catch (error) {
      log('注册「' + skill.name + '」技能失败（不影响串口工具与面板）：' + String((error && error.message) || error))
    }
  }

  return { ports, sessionPort, hubForSession, statusForSession, idleHub }
}

/* ────────────────────────────── 工具输出 ────────────────────────────── */

function textOutput() {
  return { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] }
}
