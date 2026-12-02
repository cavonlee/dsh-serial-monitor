/**
 * dsh-serial-monitor 单测：串口核心（假串口，不碰真硬件）+ 插件注册/路由/工具。
 *
 * 跑法：node test/serial-core.test.mjs
 */
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import {
  SerialHub,
  parseHex,
  lineEndingBytes,
  prettyHex,
  explainPortError,
  renderChunks
} from '../lib/serial-core.js'
import { apply } from '../lib/index.js'

class FakePort extends EventEmitter {
  static async list() {
    return [
      { path: 'COM7', friendlyName: 'USB 串行设备', pnpId: 'USB\\VID_1234', vendorId: '1234', productId: '5678' },
      { path: 'COM1', friendlyName: '通信端口', pnpId: 'ACPI\\PNP0501' }
    ]
  }
  constructor(options) {
    super()
    this.options = options
    this.isOpen = false
    this.written = []
  }
  open(callback) {
    this.isOpen = true
    callback(null)
  }
  close(callback) {
    this.isOpen = false
    callback(null)
    this.emit('close')
  }
  write(buffer, callback) {
    this.written.push(buffer)
    callback(null)
  }
  drain(callback) {
    callback(null)
  }
  receive(text) {
    this.emit('data', Buffer.from(text, 'utf8'))
  }
}

test('parseHex 允许空格 / 0x / 大小写，奇数位报错', () => {
  assert.equal(parseHex('48 65 6c').toString(), 'Hel')
  assert.equal(parseHex('0x41,0x42').toString(), 'AB')
  assert.throws(() => parseHex('123'), /偶数/)
  assert.throws(() => parseHex(''), /空/)
})

test('lineEndingBytes 只认约定值', () => {
  assert.equal(lineEndingBytes('lf').toString(), '\n')
  assert.equal(lineEndingBytes('crlf').toString(), '\r\n')
  assert.equal(lineEndingBytes('none').length, 0)
  assert.throws(() => lineEndingBytes('eol'), /lineEnding/)
})

test('prettyHex / explainPortError', () => {
  assert.equal(prettyHex('48656c'), '48 65 6C')
  assert.match(explainPortError('COM10', new Error('Access denied')), /占用/)
  assert.match(explainPortError('COM10', new Error('File not found')), /不存在/)
})

class RecordingPort extends FakePort {
  constructor(options) {
    super(options)
    RecordingPort.instances.push(this)
  }
}
RecordingPort.instances = []

const fakeHubFactory = () => {
  const hub = new SerialHub()
  hub.SerialPortImpl = RecordingPort
  return hub
}

test('打开 / 收 / 发 / 读游标 / 清空', async () => {
  RecordingPort.instances = []
  const hub = new SerialHub({ maxChunks: 10, maxBytes: 4096, SerialPortImpl: RecordingPort })

  const status = await hub.open({ path: 'COM7', baudRate: 115200, source: 'ai' })
  assert.equal(status.connected, true)
  assert.equal(status.openedBy, 'ai')
  const device = RecordingPort.instances[0]
  device.receive('boot\n')
  await hub.write({ data: 'AT', lineEnding: 'crlf', source: 'ai' })
  assert.equal(device.written[0].toString(), 'AT\r\n')
  const read = hub.readFrom(1)
  assert.equal(read.chunks.length, 1)
  assert.equal(read.chunks[0].text, 'boot\n')
  assert.equal(read.chunks[0].dir, 'rx')
  assert.equal(read.chunks[0].source, 'device')
  const second = hub.readFrom(read.nextCursor)
  assert.equal(second.chunks.length, 0)
  const status2 = hub.status()
  assert.equal(status2.txBytes, 4)
  assert.equal(status2.rxBytes, 5)
  hub.clear()
  assert.equal(hub.chunks.length, 0)
  assert.equal(hub.status().rxBytes, 0)
  assert.ok(hub.seq > 0, '清空不重置 seq')
  await hub.close()
  assert.equal(hub.isOpen(), false)
})

test('waitForData 等到 until 命中就返回，超时也返回', async () => {
  RecordingPort.instances = []
  const hub = new SerialHub({ SerialPortImpl: RecordingPort })
  await hub.open({ path: 'COM7' })
  const device = RecordingPort.instances[0]
  const pending = hub.waitForData({ cursor: 1, waitMs: 500, until: 'READY' })
  setTimeout(() => device.receive('boot\n'), 10)
  setTimeout(() => device.receive('READY\n'), 30)
  const result = await pending
  assert.equal(result.chunks.map((chunk) => chunk.text).join(''), 'boot\nREADY\n')

  const started = Date.now()
  const empty = await hub.waitForData({ cursor: hub.seq + 1, waitMs: 60 })
  assert.equal(empty.chunks.length, 0)
  assert.ok(Date.now() - started >= 50)
  await hub.close()
})

test('环形缓冲挤掉老数据时 missed=true', async () => {
  RecordingPort.instances = []
  const hub = new SerialHub({ SerialPortImpl: RecordingPort, maxChunks: 2, maxBytes: 1024 })
  await hub.open({ path: 'COM7' })
  const device = RecordingPort.instances[0]
  device.receive('a')
  device.receive('b')
  device.receive('c')
  const result = hub.readFrom(1)
  assert.equal(result.missed, true)
  assert.equal(result.chunks.length, 2)
  assert.equal(result.chunks[1].text, 'c')
  await hub.close()
})

test('renderChunks 支持 text / hex / both', () => {
  const chunks = [{ seq: 1, at: Date.now(), dir: 'rx', text: 'OK\n', hex: '4f4b0a', size: 3, source: 'device' }]
  assert.match(renderChunks(chunks), /OK/)
  assert.match(renderChunks(chunks, { format: 'hex' }), /4F 4B 0A/)
  assert.match(renderChunks(chunks, { format: 'both' }), /hex: 4F 4B 0A/)
})

test('两个会话可以同时打开不同串口，读取互不干扰', async () => {
  const tools = new Map()
  const disposers = []
  const ctx = {
    webServer: { register: () => () => {} },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      }
    },
    skills: { register: () => () => {} },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on: () => () => {}
  }
  const api = apply(ctx, { createHub: fakeHubFactory })
  RecordingPort.instances = []
  const agentA = { agent: { id: 'session-a' } }
  const agentB = { agent: { id: 'session-b' } }
  try {
    await tools.get('serial_open').execute({ path: 'COM9' }, agentA)
    const deviceA = RecordingPort.instances[0]
    await tools.get('serial_open').execute({ path: 'COM8' }, agentB)
    const deviceB = RecordingPort.instances[1]
    assert.equal(api.ports.size, 2)
    assert.equal(api.ports.get('COM9').hub.status().path, 'COM9')
    assert.equal(api.ports.get('COM8').hub.status().path, 'COM8')

    deviceA.receive('hello')
    deviceB.receive('world')
    const first = await tools.get('serial_read').execute({}, agentA)
    assert.match(first, /hello/)
    const second = await tools.get('serial_read').execute({}, agentB)
    assert.match(second, /world/)
    const again = await tools.get('serial_read').execute({}, agentA)
    assert.match(again, /没有收到新数据/)

    await tools.get('serial_close').execute({}, agentA)
    assert.equal(api.ports.has('COM9'), false)
    assert.equal(api.ports.has('COM8'), true, '关 A 不影响 B')
  } finally {
    for (const entry of api.ports.values()) await entry.hub.dispose()
    await api.idleHub.dispose()
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch {
        /* 忽略 */
      }
    }
  }
})

test('同一个口第二个会话直接共享，最后一个断开才关口', async () => {
  const tools = new Map()
  const disposers = []
  const ctx = {
    webServer: { register: () => () => {} },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      }
    },
    skills: { register: () => () => {} },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on: () => () => {}
  }
  const api = apply(ctx, { createHub: fakeHubFactory })
  RecordingPort.instances = []
  const agentA = { agent: { id: 'session-a' } }
  const agentB = { agent: { id: 'session-b' } }
  try {
    await tools.get('serial_open').execute({ path: 'COM9' }, agentA)
    const second = await tools.get('serial_open').execute({ path: 'COM9', baudRate: 9600 }, agentB)
    assert.match(second, /已经开着|共享/)
    assert.match(second, /参数没有改/, '共享时使用现有参数，不重开')
    assert.equal(RecordingPort.instances.length, 1, '同一个物理口只开一次')
    assert.equal(RecordingPort.instances[0].options.baudRate, 115200)

    const entry = api.ports.get('COM9')
    assert.equal(entry.sessions.size, 2)
    const device = RecordingPort.instances[0]
    device.receive('hello')
    const first = await tools.get('serial_read').execute({}, agentA)
    const shared = await tools.get('serial_read').execute({}, agentB)
    assert.match(first, /hello/)
    assert.match(shared, /hello/, '共享的会话也能读同一条数据')

    const closeA = await tools.get('serial_close').execute({}, agentA)
    assert.match(closeA, /还有 1 个会话/)
    assert.equal(api.ports.get('COM9').sessions.size, 1)
    assert.equal(api.ports.get('COM9').hub.isOpen(), true)

    const closeB = await tools.get('serial_close').execute({}, agentB)
    assert.match(closeB, /已关闭/)
    assert.equal(api.ports.has('COM9'), false)
  } finally {
    for (const entry of api.ports.values()) await entry.hub.dispose()
    await api.idleHub.dispose()
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch {
        /* 忽略 */
      }
    }
  }
})

test('AI 请求打开面板只带发起会话，ack 后清掉', async () => {
  const routes = []
  const tools = new Map()
  const disposers = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      }
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      }
    },
    skills: { register: () => () => {} },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on: () => () => {}
  }
  const api = apply(ctx)
  const call = async (method, path, headers = {}, body) => {
    let text = ''
    const res = {
      headersSent: false,
      writeHead() {
        this.headersSent = true
      },
      end(value) {
        text = String(value || '')
      }
    }
    const req = {
      method,
      url: path,
      headers,
      async *[Symbol.asyncIterator]() {
        if (body !== undefined) yield Buffer.from(JSON.stringify(body))
      }
    }
    await routes[0].handler(req, res)
    return JSON.parse(text)
  }
  try {
    const message = await tools.get('serial_panel').execute({}, { agent: { id: 'session-panel' } })
    assert.match(message, /已请求/)

    const first = await call('GET', '/dsh-serial-monitor/status')
    assert.equal(first.panel.sessionId, 'session-panel')
    assert.equal(first.panel.view, 'log')
    assert.ok(first.panel.id)

    const ack = await call('POST', '/dsh-serial-monitor/panel-ack', { 'x-dsh-serial': '1' }, { id: first.panel.id })
    assert.equal(ack.ok, true)

    const second = await call('GET', '/dsh-serial-monitor/status')
    assert.equal(second.panel, null)
  } finally {
    for (const entry of api.ports.values()) await entry.hub.dispose()
    await api.idleHub.dispose()
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch {
        /* 忽略 */
      }
    }
  }
})

test('插件注册 8 个工具 + 前缀路由 + serial 技能，工具能列串口', async () => {
  const routes = []
  const tools = new Map()
  const skills = []
  const disposers = []
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route)
        return () => {}
      }
    },
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => {}
      }
    },
    skills: {
      register(definition) {
        skills.push(definition)
        return () => {}
      }
    },
    effect(fn) {
      const disposer = fn()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    on() {
      return () => {}
    }
  }
  const api = apply(ctx)
  try {
    assert.deepEqual([...tools.keys()].sort(), [
      'serial_clear',
      'serial_close',
      'serial_open',
      'serial_panel',
      'serial_ports',
      'serial_read',
      'serial_send',
      'serial_status'
    ])
    assert.equal(routes.length, 1)
    assert.equal(routes[0].kind, 'prefix')
    assert.equal(routes[0].path, '/dsh-serial-monitor')

    assert.equal(skills.length, 1)
    assert.equal(skills[0].name, 'serial')
    assert.equal(skills[0].source, 'runtime')
    assert.equal(skills[0].resourceBase.kind, 'directory')
    assert.match(skills[0].description, /串口/)
    assert.match(skills[0].content, /serial_ports/)

    const ports = await tools.get('serial_ports').execute({})
    assert.match(ports, /发现|没有发现/)

    const status = await tools.get('serial_status').execute({})
    assert.match(status, /串口/)

    // 未打开时发送 / 读取给出可读提示，而不是抛异常
    const sent = await tools.get('serial_send').execute({ data: 'AT' })
    assert.match(sent, /还没打开/)

    // 路由：GET /ports 回 JSON
    let captured = ''
    const res = {
      headersSent: false,
      writeHead(status, headers) {
        this.status = status
        this.headers = headers
        this.headersSent = true
      },
      end(body) {
        captured = String(body || '')
      }
    }
    await routes[0].handler({ method: 'GET', url: '/dsh-serial-monitor/ports', headers: {} }, res)
    const parsed = JSON.parse(captured)
    assert.equal(parsed.ok, true)
    assert.ok(Array.isArray(parsed.ports))
  } finally {
    for (const entry of api.ports.values()) await entry.hub.dispose()
    await api.idleHub.dispose()
    for (const dispose of disposers) {
      try {
        await dispose()
      } catch {
        /* 忽略 */
      }
    }
  }
})
