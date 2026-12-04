/**
 * dsh-serial-monitor —— 客户端半边：右侧边栏一页「串口」。
 *
 * 落位（按 live Slot 契约核对，参照右侧栏插件）：
 *   · `sidebarRightTabs.register({ id, kind, keepMounted, priority:'extension', title, guide })` —— tab 类型；
 *   · `sidebar.right.pane.tab` / `sidebar.right.pane.tab.title` 两个 keyed slot，key **都用实现 id**；
 *   · 右侧栏是**可选依赖**：用 `ctx.inject(['sidebarRightTabs'], scope => …)` 包起来，
 *     没有右侧栏的 profile 里整段不跑，插件其余部分不受影响；**不自动弹面板**。
 *
 * 数据全走宿主半边（前缀 /dsh-serial-monitor）：
 *   GET  /status                 当前连接状态
 *   GET  /ports                  串口列表
 *   GET  /events                 SSE 实时流（优先）
 *   GET  /pending?since=         轮询兜底（SSE 不通时）
 *   POST /open /close /write /clear   （要 x-dsh-serial: 1）
 *
 * 界面口径：跟套件其他插件一致 —— 只用 DSH 主题变量、图标 1.5 描边、无框图标按钮、
 * 空态给一句可操作的话、不显示本机绝对路径。
 */
window.__ModuleLoader__.load({
  id: 'dsh-serial-monitor',
  factory(require) {
    const react = require('react')
    const h = react.createElement
    const ROUTE = '/dsh-serial-monitor'
    const TAB_ID = 'dsh-serial-monitor'
    const TAB_KIND = 'serial'
    const PANEL_VIEW_EVENT = 'dsh-serial-monitor:panel-view'
    /** AI 请求的打开视图；面板还没挂载时先存这里，挂载后读。 */
    let pendingPanelView = null

    const MAX_LINES = 2000
    const BAUD_RATES = [
      1200, 2400, 4800, 9600, 14400, 19200, 28800, 38400, 57600, 74880,
      115200, 128000, 230400, 250000, 256000, 460800, 500000, 921600,
      1000000, 1500000, 2000000
    ]
    const STORE = {
      path: 'dsh-serial-monitor:path',
      baud: 'dsh-serial-monitor:baud',
      ending: 'dsh-serial-monitor:ending',
      hexSend: 'dsh-serial-monitor:hex-send',
      viewHex: 'dsh-serial-monitor:view-hex',
      viewTime: 'dsh-serial-monitor:view-time'
    }
    const ICON_STROKE = 1.5

    /* ────────────────────────────── 小工具 ────────────────────────────── */

    function loadString(key, fallback) {
      try {
        const value = window.localStorage.getItem(key)
        return value === null ? fallback : value
      } catch {
        return fallback
      }
    }
    function saveString(key, value) {
      try {
        window.localStorage.setItem(key, String(value))
      } catch {
        /* 存不了就算了 */
      }
    }
    function loadNumber(key, fallback) {
      const n = Number(loadString(key, ''))
      return Number.isFinite(n) && n > 0 ? n : fallback
    }
    function log(message) {
      try {
        console.log('[dsh-serial-monitor] ' + message)
      } catch {
        /* 没 console 就算了 */
      }
    }
    function describe(error) {
      return String((error && error.message) || error || '未知错误')
    }
    function safely(label, operation) {
      try {
        return operation()
      } catch (error) {
        log(label + ' 失败（内置行为保持不变）：' + describe(error))
        return () => {}
      }
    }
    /** 界面里不出现本机绝对路径：盘符 / UNC 只留最后一段。 */
    function shortPaths(text) {
      return String(text ?? '')
        .replace(/[A-Za-z]:\\[^\s"'<>|]+/g, (match) => {
          const index = Math.max(match.lastIndexOf('\\'), match.lastIndexOf('/'))
          return index >= 0 ? match.slice(index + 1) : match
        })
        .replace(/\\\\[^\s"'<>|]+/g, (match) => {
          const index = Math.max(match.lastIndexOf('\\'), match.lastIndexOf('/'))
          return index > 1 ? match.slice(index + 1) : match
        })
    }
    function prettyHex(hex) {
      const clean = String(hex || '')
      const out = []
      for (let i = 0; i < clean.length; i += 2) out.push(clean.slice(i, i + 2))
      return out.join(' ').toUpperCase()
    }
    function humanBytes(n) {
      const value = Number(n) || 0
      if (value < 1024) return value + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(value < 10 * 1024 ? 1 : 0) + ' KB'
      return (value / 1024 / 1024).toFixed(1) + ' MB'
    }
    function clock(at) {
      const date = new Date(Number(at) || Date.now())
      const pad = (value, width = 2) => String(value).padStart(width, '0')
      return pad(date.getHours()) + ':' + pad(date.getMinutes()) + ':' + pad(date.getSeconds()) + '.' + pad(date.getMilliseconds(), 3)
    }
    /** 控制字符替换成 `·`，保留换行/制表符（数据本身不动，只影响显示）。 */
    function escapeText(text) {
      return String(text ?? '')
        .replace(/\r/g, '')
        .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '·')
    }
    /** 每个数据块只显示到最后一个非空行，避免块尾换行多出一行空行。 */
    function lineBody(chunk, viewHex) {
      if (viewHex) return prettyHex(chunk.hex)
      const text = escapeText(chunk.text).replace(/\n$/, '')
      return text || (chunk.text ? '' : prettyHex(chunk.hex))
    }
    /** 纯换行 / 空白的数据块：只保留一行空行，不重复打时间与方向。 */
    function isBlankChunk(chunk, viewHex) {
      return !viewHex && chunk.dir === 'rx' && chunk.text.length > 0 && chunk.text.trim() === ''
    }
    function sameStatus(a, b) {
      return Boolean(a && b && a.connected === b.connected && a.path === b.path && a.openedAt === b.openedAt)
    }
    /** 串口下拉的一行：`COM10 · USB 串行设备`（friendlyName 里重复的 `(COM10)` 去掉）。 */
    function portLabel(port) {
      const raw = String(port.friendlyName || port.manufacturer || '')
      const clean = raw.replace(/\s*[（(][^（）()]*[）)]\s*$/, '').trim()
      return port.path + (clean ? ' · ' + clean : '')
    }

    async function request(path, options) {
      const response = await fetch(ROUTE + path, options)
      let data = null
      try {
        data = await response.json()
      } catch {
        data = null
      }
      if (!response.ok) throw new Error((data && data.error) || 'HTTP ' + response.status)
      if (!data) throw new Error('宿主返回的不是 JSON')
      if (data.ok === false) throw new Error(data.error || '请求失败')
      return data
    }
    const getJson = (path) => request(path, { headers: { 'cache-control': 'no-cache' } })
    const postJson = (path, body) =>
      request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-dsh-serial': '1' },
        body: JSON.stringify(body || {})
      })

    /* ────────────────────────────── 图标 ────────────────────────────── */

    function svg(size, children) {
      return h(
        'svg',
        {
          width: size,
          height: size,
          viewBox: '0 0 16 16',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: ICON_STROKE,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true
        },
        children
      )
    }
    function SerialIcon(props) {
      const size = (props && props.size) || 20
      // 串口接口：外壳 + 三根针（不是终端窗口）
      return svg(size, [
        h('rect', { key: 'r', x: 1.5, y: 3.5, width: 13, height: 9, rx: 2 }),
        h('path', { key: 'a', d: 'M5 6.5v3' }),
        h('path', { key: 'b', d: 'M8 6.5v3' }),
        h('path', { key: 'c', d: 'M11 6.5v3' })
      ])
    }

    /** 判断串口类型：按厂家 / VID 认，认不出就当通用 USB 串口 */
    function portKind(port) {
      const p = String((port && port.path) || '').toLowerCase()
      const v = String((port && port.vendorId) || '').toLowerCase()
      const m = String((port && port.manufacturer) || '').toLowerCase()
      if (p.indexOf('bluetooth') >= 0 || m.indexOf('bluetooth') >= 0) return 'bt'
      if (v === '303a' || m.indexOf('espressif') >= 0) return 'esp'
      if (v === '10c4' || m.indexOf('silicon') >= 0) return 'cp'
      if (v === '1a86' || m.indexOf('wch') >= 0) return 'ch'
      if (v === '0403' || m.indexOf('ftdi') >= 0) return 'ftdi'
      return 'usb'
    }
    /** 每种串口一个图形：芯片（带引脚）/ 蓝牙 / 通用插头 */
    function PortIcon(props) {
      const size = (props && props.size) || 15
      const kind = (props && props.kind) || 'usb'
      if (kind === 'bt') {
        return svg(size, [h('path', { key: 'b', d: 'M8 2v12M8 2l4 3-4 3 4 3-4 3M8 8L4 5.5M8 8l-4 2.5' })])
      }
      if (kind === 'usb') {
        return svg(size, [
          h('rect', { key: 'r', x: 1.5, y: 3.5, width: 13, height: 9, rx: 2 }),
          h('path', { key: 'a', d: 'M5 6.5v3M8 6.5v3M11 6.5v3' })
        ])
      }
      return svg(size, [
        h('rect', { key: 'r', x: 4.5, y: 4.5, width: 7, height: 7, rx: 1.2 }),
        h('path', { key: 'a', d: 'M4.5 6.5H2M4.5 9.5H2M11.5 6.5H14M11.5 9.5H14' })
      ])
    }
    /** 列表标题：优先友好名 / 厂家，没有就用路径短名 */
    function portTitle(port) {
      if (!port) return ''
      if (port.friendlyName) return String(port.friendlyName)
      if (port.manufacturer) return String(port.manufacturer)
      return String(port.path || '').replace(/^\/dev\/(tty|cu)\./, '')
    }
    function RefreshIcon(props) {
      const size = (props && props.size) || 16
      return svg(size, [
        h('path', { key: 'a', d: 'M13 8a5 5 0 1 1-1.5-3.6' }),
        h('path', { key: 'b', d: 'M13 2.6V5h-2.4' })
      ])
    }
    function CopyIcon(props) {
      const size = (props && props.size) || 16
      return svg(size, [
        h('rect', { key: 'a', x: 5.5, y: 5.5, width: 7.5, height: 8, rx: 1.5 }),
        h('path', { key: 'b', d: 'M10.5 5.5V4A1.5 1.5 0 0 0 9 2.5H4A1.5 1.5 0 0 0 2.5 4v6A1.5 1.5 0 0 0 4 11.5h1.5' })
      ])
    }
    function ClearIcon(props) {
      const size = (props && props.size) || 16
      return svg(size, [
        h('path', { key: 'a', d: 'M2.5 4.2h11' }),
        h('path', { key: 'b', d: 'M6 4.2V2.8h4v1.4' }),
        h('path', { key: 'c', d: 'M4 4.2l.7 8.2a1.4 1.4 0 0 0 1.4 1.3h3.8a1.4 1.4 0 0 0 1.4-1.3l.7-8.2' })
      ])
    }
    function SendIcon(props) {
      const size = (props && props.size) || 15
      return svg(size, [
        h('path', { key: 'a', d: 'M2.5 8h9.2' }),
        h('path', { key: 'b', d: 'M8.4 4.7 11.7 8l-3.3 3.3' })
      ])
    }
    function MoreIcon(props) {
      const size = (props && props.size) || 15
      return h(
        'svg',
        { width: size, height: size, viewBox: '0 0 16 16', fill: 'currentColor', stroke: 'none', 'aria-hidden': true },
        h('circle', { key: 'a', cx: 3.2, cy: 8, r: 1.1 }),
        h('circle', { key: 'b', cx: 8, cy: 8, r: 1.1 }),
        h('circle', { key: 'c', cx: 12.8, cy: 8, r: 1.1 })
      )
    }
    function CheckIcon(props) {
      const size = (props && props.size) || 13
      return svg(size, [h('path', { key: 'a', d: 'M3 8.4 6.3 11.6 13 4.6' })])
    }
    function ChevronIcon(props) {
      const size = (props && props.size) || 9
      return svg(size, [h('path', { key: 'a', d: 'M4 6l4 4 4-4' })])
    }
    function HashIcon(props) {
      const size = (props && props.size) || 14
      return svg(size, [
        h('path', { key: 'a', d: 'M5.8 2.5 3.2 13.5M12.8 2.5l-2.6 11' }),
        h('path', { key: 'b', d: 'M2.5 6h11M2 10h11' })
      ])
    }
    function ClockIcon(props) {
      const size = (props && props.size) || 14
      return svg(size, [
        h('circle', { key: 'a', cx: 8, cy: 8, r: 5.5 }),
        h('path', { key: 'b', d: 'M8 5v3.2l2.2 1.3' })
      ])
    }

    /* ────────────────────────────── 样式 ────────────────────────────── */

    const STYLE_ID = 'dsh-serial-monitor-style'
    const CSS = `
.sfs-root{--sfs-accent:#4d6bfe;--sfs-accent-soft:rgba(77,107,254,.12);display:flex;flex-direction:column;height:100%;min-height:0;position:relative;overflow:hidden;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#0f1115);font-size:13px}
.sfs-root *{box-sizing:border-box}
.sfs-head{height:48px;flex:none;display:flex;align-items:center;gap:8px;padding:0 10px 0 16px;border-bottom:.5px solid var(--dsw-alias-border-l1,rgba(15,17,21,.06));position:relative;z-index:20}
.sfs-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-idle-primary,#c9cdd4);flex:none}
.sfs-dot.on{background:var(--dsw-alias-state-success-primary,#22c55e)}
.sfs-name{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:12px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:42%}
.sfs-baud{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:10px;color:var(--dsw-alias-label-secondary,#6e747c);white-space:nowrap}
.sfs-ai{flex:none;font-size:9px;line-height:15px;padding:0 4px;border-radius:3px;color:var(--sfs-accent);background:var(--sfs-accent-soft)}
.sfs-grow{flex:1;min-width:0}
.sfs-count{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:9.5px;color:var(--dsw-alias-label-secondary,#6e747c);white-space:pre;letter-spacing:.2px;font-variant-numeric:tabular-nums}
.sfs-live{font-size:9.5px;color:var(--dsw-alias-label-secondary,#6e747c);white-space:nowrap}
.sfs-disconnect{height:26px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font:inherit;font-size:11.5px;cursor:pointer;flex:none}
.sfs-disconnect:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.sfs-disconnect:disabled{opacity:.45;cursor:default}
.sfs-more-wrap{position:relative;flex:none;display:flex}
.sfs-more{width:26px;height:26px;min-width:26px;padding:0;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary,#6e747c);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;flex:none}
.sfs-more:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-more svg{display:block;width:15px;height:15px}
.sfs-menu{position:absolute;top:31px;right:0;width:174px;padding:4px;background:var(--dsw-alias-bg-base,#fff);border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.1));border-radius:10px;box-shadow:0 10px 30px rgba(15,17,21,.14);z-index:40}
.sfs-mi{display:flex;align-items:center;gap:8px;width:100%;height:30px;padding:0 8px;border:0;border-radius:6px;background:transparent;color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:11.5px;cursor:pointer;text-align:left;white-space:nowrap}
.sfs-mi:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.sfs-mi > svg{flex:none;width:14px;height:14px;color:var(--dsw-alias-label-secondary,#6e747c)}
.sfs-check{display:inline-flex;margin-left:auto;color:var(--sfs-accent)}
.sfs-check svg{display:block;width:13px;height:13px}
.sfs-sep{height:1px;margin:4px 6px;background:var(--dsw-alias-border-l1,rgba(15,17,21,.06))}
.sfs-error{flex:none;margin:8px 16px 0;padding:6px 9px;border-radius:8px;background:rgba(236,19,19,.06);color:var(--dsw-alias-state-error-primary,#c92a2a);font-size:11px;line-height:1.5;word-break:break-all}
.sfs-body{flex:1;min-height:0;display:flex;position:relative}
.sfs-log{flex:1;min-height:0;overflow:auto;padding:12px 16px 96px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;user-select:text;scrollbar-width:thin}
.sfs-log-hint{padding:0 24px;color:var(--dsw-alias-label-secondary,#6e747c);font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei','PingFang SC',sans-serif;font-size:11px;line-height:1.6;text-align:center}
.sfs-log-empty{position:absolute;left:0;right:0;top:0;bottom:76px;display:flex;align-items:center;justify-content:center;pointer-events:none}
.sfs-line{display:flex;align-items:flex-start;gap:8px;padding:1px 0}
.sfs-blank{height:10px}
.sfs-time{width:56px;flex:none;color:var(--dsw-alias-label-secondary,#6e747c);font-size:9.5px;line-height:18px;font-variant-numeric:tabular-nums}
.sfs-dir{width:10px;flex:none;color:var(--dsw-alias-label-tertiary,#b0b5bc);font-size:10.5px;line-height:18px}
.sfs-line.tx .sfs-dir{color:var(--sfs-accent)}
.sfs-text{flex:1;min-width:0;color:var(--dsw-alias-label-primary,#1f2328);font-size:11.5px;line-height:18px;white-space:pre-wrap;word-break:break-all}
.sfs-line.tx .sfs-text{color:var(--sfs-accent)}
.sfs-tag{margin-left:8px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI','Microsoft YaHei','PingFang SC',sans-serif;font-size:9px;line-height:15px;padding:0 4px;border-radius:3px;color:var(--sfs-accent);background:var(--sfs-accent-soft)}
.sfs-fade{position:absolute;left:0;right:0;bottom:0;height:104px;pointer-events:none;background:linear-gradient(to bottom,transparent,var(--dsw-alias-bg-base,#fff) 62%)}
.sfs-empty{flex:1;display:flex;align-items:center;justify-content:center;padding:0 28px 76px;min-height:0}
.sfs-empty-inner{width:300px;max-width:100%;display:flex;flex-direction:column;align-items:center;gap:9px}
.sfs-empty-icon{color:var(--dsw-alias-label-tertiary,#c9cdd4);margin-bottom:1px}
.sfs-empty-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-empty-sub{font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary,#6e747c);text-align:center;max-width:280px}
.sfs-field{width:100%;height:34px;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.12));border-radius:10px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:12px;outline:none}
.sfs-field:focus{border-color:var(--sfs-accent);box-shadow:0 0 0 3px rgba(77,107,254,.12)}
.sfs-connect{width:100%;height:36px;margin-top:2px;border:0;border-radius:10px;background:var(--sfs-accent);color:#fff;font:inherit;font-size:12.5px;font-weight:500;cursor:pointer}
.sfs-connect:hover:not(:disabled){background:#3f5be8}
.sfs-connect:disabled{opacity:.45;cursor:default}
.sfs-refresh{margin-top:1px;padding:2px 6px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-secondary,#6e747c);font:inherit;font-size:10.5px;cursor:pointer}
.sfs-refresh:hover:not(:disabled){color:var(--sfs-accent);background:var(--sfs-accent-soft)}
.sfs-refresh:disabled{opacity:.5;cursor:default}
.sfs-composer{position:absolute;left:16px;right:16px;bottom:20px;height:52px;padding:0 8px 0 14px;display:flex;align-items:center;gap:8px;background:var(--dsw-alias-bg-base,#fff);border:.5px solid rgba(77,107,254,.16);border-radius:16px;box-shadow:0 10px 30px rgba(77,107,254,.12);z-index:15}
.sfs-prompt{flex:none;color:var(--sfs-accent);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:14px}
.sfs-input{flex:1;min-width:0;height:32px;padding:0;border:0;outline:0;background:transparent;color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-size:12.5px}
.sfs-input::placeholder{color:var(--dsw-alias-label-tertiary,#8a9099)}
.sfs-hex{height:24px;padding:0 6px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-secondary,#6e747c);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:9.5px;letter-spacing:.2px;cursor:pointer;flex:none}
.sfs-hex:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.sfs-hex.on{color:var(--sfs-accent);background:var(--sfs-accent-soft)}
.sfs-divider{width:1px;height:15px;flex:none;background:var(--dsw-alias-border-l2,rgba(15,17,21,.1))}
.sfs-ending{position:relative;flex:none}
.sfs-ending select{height:24px;padding:0 13px 0 4px;border:0;border-radius:4px;background:transparent;color:var(--dsw-alias-label-secondary,#61666b);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:9.5px;cursor:pointer;appearance:none;outline:none}
.sfs-ending select:disabled{opacity:.5;cursor:default}
.sfs-ending svg{position:absolute;right:1px;top:50%;transform:translateY(-50%);width:9px;height:9px;color:var(--dsw-alias-label-tertiary,#8a9099);pointer-events:none}
.sfs-send{width:36px;height:36px;min-width:36px;padding:0;border:0;border-radius:50%;background:var(--sfs-accent);color:#fff;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;box-shadow:0 2px 6px rgba(77,107,254,.3);flex:none}
.sfs-send:hover:not(:disabled){background:#3f5be8}
.sfs-send:disabled{background:rgba(120,130,150,.35);box-shadow:none;cursor:default}
.sfs-send svg{display:block;width:16px;height:16px}
.sfs-foot{position:absolute;left:0;right:0;bottom:3px;text-align:center;font-size:9px;color:var(--dsw-alias-label-secondary,#6e747c);pointer-events:none;z-index:16}
.sfs-toast{position:absolute;left:50%;bottom:82px;transform:translateX(-50%);background:#0f1115;color:#fff;font-size:11px;line-height:1.4;padding:5px 10px;border-radius:8px;z-index:30;box-shadow:0 6px 18px rgba(0,0,0,.18);white-space:nowrap}
.sfs-jump{position:absolute;right:18px;bottom:84px;height:24px;padding:0 9px;border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.1));border-radius:12px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1f2328);font:inherit;font-size:11px;cursor:pointer;box-shadow:0 2px 8px rgba(0,0,0,.1);z-index:18}
.sfs-tabtitle{display:inline-flex;align-items:center;gap:5px;min-width:0}
.sfs-tabtitle svg{display:block;width:14px;height:14px;flex:none}
/* ── 连接页（A · 当前连接卡） ── */
.sfs-connect-view{flex:1;min-width:0;width:100%;height:100%;min-height:0;display:flex;flex-direction:column;background:var(--dsw-alias-bg-base,#fff)}
.sfs-connect-head{height:52px;flex:none;box-sizing:border-box;padding:0 16px;display:flex;align-items:center;gap:8px;border-bottom:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.06))}
.sfs-connect-title{font-size:13px;font-weight:600;letter-spacing:.1px;color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-connect-eyebrow{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:9px;letter-spacing:.8px;color:var(--dsw-alias-label-tertiary,#a0a5ad)}
.sfs-iconbtn{width:32px;height:32px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#6e747c);cursor:pointer;display:inline-flex;align-items:center;justify-content:center}
.sfs-iconbtn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.sfs-iconbtn:disabled{opacity:.5;cursor:default}
.sfs-connect-page{flex:1;min-height:0;overflow-y:auto;padding:20px;display:flex;flex-direction:column;gap:14px;box-sizing:border-box}
.sfs-overline{font-size:10px;font-weight:600;letter-spacing:.9px;color:var(--dsw-alias-label-tertiary,#8a9099)}
.sfs-current-card{box-sizing:border-box;padding:16px;border:.5px solid rgba(77,107,254,.24);border-radius:14px;background:var(--dsw-alias-bg-layer-2,#f8faff)}
.sfs-current-top{display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap}
.sfs-current-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:16px;font-weight:600;letter-spacing:.2px;color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-current-meta{margin-top:6px;padding-left:15px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:10.5px;color:var(--dsw-alias-label-secondary,#6e747c);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sfs-current-actions{margin-top:14px;padding-left:15px;display:flex;align-items:center;gap:8px}
.sfs-primary-sm{height:34px;padding:0 14px;border:0;border-radius:9px;background:var(--sfs-accent);color:#fff;font:inherit;font-size:12px;font-weight:600;cursor:pointer;box-shadow:0 2px 6px rgba(77,107,254,.22)}
.sfs-primary-sm:hover{background:#3f5be8}
.sfs-ghost-sm{height:34px;padding:0 12px;border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.1));border-radius:9px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#6e747c);font:inherit;font-size:12px;cursor:pointer}
.sfs-ghost-sm:hover{background:rgba(38,49,72,.04)}
.sfs-chip{font-size:9px;line-height:16px;padding:0 5px;border-radius:4px;font-weight:500;white-space:nowrap}
.sfs-chip.ok{color:#22c55e;background:rgba(34,197,94,.14)}
.sfs-chip.accent{color:var(--sfs-accent);background:var(--sfs-accent-soft)}
.sfs-chip.neutral{color:var(--dsw-alias-label-secondary,#6e747c);background:var(--dsw-alias-bg-layer-3,rgba(120,130,150,.14))}
.sfs-section-head{display:flex;align-items:center;gap:8px;margin-top:2px}
.sfs-section-title{font-size:12px;font-weight:600;color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-section-count{font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a9099)}
.sfs-textbtn{height:28px;padding:0 4px;border:0;background:transparent;color:var(--dsw-alias-label-secondary,#6e747c);font:inherit;font-size:10.5px;cursor:pointer;display:inline-flex;align-items:center;gap:4px}
.sfs-textbtn:hover{color:var(--sfs-accent)}
.sfs-ports{border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.08));border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);overflow:hidden}
.sfs-port{width:100%;height:54px;box-sizing:border-box;padding:0 12px;display:flex;align-items:center;gap:10px;border:0;border-top:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.06));background:var(--dsw-alias-bg-layer-1,#fff);text-align:left;cursor:pointer;font:inherit}
.sfs-port:first-child{border-top:0}
.sfs-port.on{background:rgba(77,107,254,.14)}
.sfs-port-check{width:18px;height:18px;flex:none;border-radius:50%;border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.12));box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;color:#fff}
.sfs-port.on .sfs-port-check{background:var(--sfs-accent);border-color:var(--sfs-accent)}
.sfs-port-ico{width:28px;height:28px;flex:none;border-radius:8px;background:var(--dsw-alias-bg-layer-3,rgba(120,130,150,.14));color:var(--dsw-alias-label-tertiary,#8a9099);display:inline-flex;align-items:center;justify-content:center}
.sfs-port.on .sfs-port-ico{background:rgba(77,107,254,.22);color:var(--sfs-accent)}
.sfs-port-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.sfs-port-name{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:12.5px;font-weight:600;letter-spacing:.2px;color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-port-sub{font-size:10.5px;color:var(--dsw-alias-label-secondary,#6e747c);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sfs-port-empty{padding:18px 12px;text-align:center;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a9099)}
.sfs-baud-row{display:flex;align-items:center;gap:10px}
.sfs-baud-label{width:52px;flex:none;font-size:11px;color:var(--dsw-alias-label-secondary,#6e747c)}
.sfs-baud-select,.sfs-baud-input{flex:1;min-width:0;height:42px;box-sizing:border-box;padding:0 10px;border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.1));border-radius:10px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115);font:inherit;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:12px;outline:none}
.sfs-baud-select:focus,.sfs-baud-input:focus{border-color:rgba(77,107,254,.45)}
.sfs-baud-unit{flex:none;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono',monospace;font-size:10.5px;color:var(--dsw-alias-label-tertiary,#8a9099)}
.sfs-connect-action{height:44px;box-sizing:border-box;border-radius:12px;font:inherit;font-size:12.5px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:7px}
.sfs-connect-action.outline{border:.5px solid var(--dsw-alias-border-l2,rgba(15,17,21,.12));background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-primary,#0f1115)}
.sfs-connect-action.outline:hover:not(:disabled){background:rgba(38,49,72,.04)}
.sfs-connect-action.primary{border:0;background:var(--sfs-accent);color:#fff;box-shadow:0 2px 6px rgba(77,107,254,.22)}
.sfs-connect-action.primary:hover:not(:disabled){background:#3f5be8}
.sfs-connect-action:disabled{opacity:.45;cursor:default;box-shadow:none}
.sfs-connect-hint{font-size:10.5px;line-height:1.6;color:var(--dsw-alias-label-tertiary,#8a9099);padding:0 2px}
`

    function insertStyles() {
      try {
        if (document.getElementById(STYLE_ID)) return () => {}
        const style = document.createElement('style')
        style.id = STYLE_ID
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          try {
            style.remove()
          } catch {
            /* 已经没了 */
          }
        }
      } catch (error) {
        log('插入样式失败：' + describe(error))
        return () => {}
      }
    }

    /* ────────────────────────────── 面板 ────────────────────────────── */

    function SerialPanel(props) {
      const sessionId = props && props.sessionId ? String(props.sessionId) : ''
      const sessionQuery = sessionId ? '?session=' + encodeURIComponent(sessionId) : ''
      const sessionSuffix = sessionId ? '&session=' + encodeURIComponent(sessionId) : ''
      const [status, setStatus] = react.useState(null)
      const [ports, setPorts] = react.useState(null)
      const [portsLoading, setPortsLoading] = react.useState(false)
      const [path, setPath] = react.useState(() => loadString(STORE.path, ''))
      const [baud, setBaud] = react.useState(() => loadNumber(STORE.baud, 115200))
      const [customBaud, setCustomBaud] = react.useState(false)
      const [ending, setEnding] = react.useState(() => loadString(STORE.ending, 'lf'))
      const [hexSend, setHexSend] = react.useState(() => loadString(STORE.hexSend, '') === '1')
      const [viewHex, setViewHex] = react.useState(() => loadString(STORE.viewHex, '') === '1')
      const [showTime, setShowTime] = react.useState(() => loadString(STORE.viewTime, '1') !== '0')
      const [logLines, setLogLines] = react.useState([])
      const [input, setInput] = react.useState('')
      const [busy, setBusy] = react.useState(false)
      const [error, setError] = react.useState('')
      const [copied, setCopied] = react.useState('')
      const [stick, setStick] = react.useState(true)
      const [live, setLive] = react.useState('connecting')
      const [menuOpen, setMenuOpen] = react.useState(false)
      /** 'select' = 选口/连接页；'log' = 收发页。面板每次打开默认落到选口页。 */
      const [view, setView] = react.useState('select')
      const active = props && props.active !== undefined ? Boolean(props.active) : true
      const wasActive = react.useRef(active)

      const logEl = react.useRef(null)
      const lastSeq = react.useRef(0)
      const statusRef = react.useRef(null)
      const copiedTimer = react.useRef(null)
      const menuRef = react.useRef(null)
      const history = react.useRef([])
      const historyIndex = react.useRef(-1)
      /** 还没收到换行的 RX 行：后续数据块并进同一行，避免「PORT / A: ...」被拆成两条。 */
      const openRx = react.useRef(null)
      const entryId = react.useRef(0)
      const flushTimer = react.useRef(null)
      const lastIntent = react.useRef(null)

      const flashCopied = react.useCallback((message) => {
        setCopied(message)
        if (copiedTimer.current) clearTimeout(copiedTimer.current)
        copiedTimer.current = setTimeout(() => setCopied(''), 1600)
      }, [])
      react.useEffect(
        () => () => {
          if (copiedTimer.current) clearTimeout(copiedTimer.current)
          if (flushTimer.current) clearTimeout(flushTimer.current)
        },
        []
      )

      /* 右上角「…」菜单：点外面 / ESC 关闭（不做全局常驻监听）。 */
      react.useEffect(() => {
        if (!menuOpen) return undefined
        const onPointerDown = (event) => {
          if (menuRef.current && !menuRef.current.contains(event.target)) setMenuOpen(false)
        }
        const onKeyDown = (event) => {
          if (event.key === 'Escape') setMenuOpen(false)
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [menuOpen])

      const applyStatus = react.useCallback((value) => {
        if (!value) return
        statusRef.current = value
        setStatus((previous) => ({
          ...value,
          shared: value.shared !== undefined ? value.shared : previous && previous.shared,
          sharedWith: value.sharedWith !== undefined ? value.sharedWith : previous && previous.sharedWith
        }))
      }, [])

      react.useEffect(() => {
        if (!status || !status.connected) setView('select')
      }, [status && status.connected])

      react.useEffect(() => {
        /* 页签从隐藏变回活动时，重新落到选口页；AI 明确要求 log 时不要把它盖掉。 */
        if (active && !wasActive.current) {
          const intent = lastIntent.current
          if (intent && intent.view === 'log' && Date.now() - Number(intent.at || 0) < 3000) {
            lastIntent.current = null
          } else {
            setView('select')
          }
        }
        wasActive.current = active
      }, [active])

      react.useEffect(() => {
        const applyIntent = (intent) => {
          if (!intent || String(intent.sessionId) !== String(sessionId)) return
          if (Date.now() - Number(intent.at || 0) > 60000) return
          lastIntent.current = intent
          setView(intent.view === 'select' ? 'select' : 'log')
          if (pendingPanelView === intent) pendingPanelView = null
        }
        applyIntent(pendingPanelView)
        const onIntent = (event) => applyIntent(event.detail)
        window.addEventListener(PANEL_VIEW_EVENT, onIntent)
        return () => window.removeEventListener(PANEL_VIEW_EVENT, onIntent)
      }, [sessionId])

      const applyChunk = react.useCallback((chunk) => {
        if (!chunk || typeof chunk.seq !== 'number') return
        if (chunk.seq <= lastSeq.current) return
        lastSeq.current = chunk.seq
        const cap = (next) => (next.length > MAX_LINES ? next.slice(next.length - MAX_LINES) : next)
        if (chunk.dir === 'rx' && chunk.text) {
          let entry = openRx.current
          if (!entry) {
            entry = { id: 'e' + ++entryId.current, at: chunk.at, dir: 'rx', source: 'device', text: '', hex: '', size: 0 }
            openRx.current = entry
          }
          entry.text += chunk.text
          entry.hex += chunk.hex || ''
          entry.size += chunk.size || 0
          const snapshot = { ...entry }
          setLogLines((previous) => {
            const index = previous.findIndex((item) => item.id === snapshot.id)
            if (index < 0) return cap(previous.concat([snapshot]))
            const next = previous.slice()
            next[index] = snapshot
            return next
          })
          if (entry.text.endsWith('\n')) openRx.current = null
          if (flushTimer.current) clearTimeout(flushTimer.current)
          flushTimer.current = setTimeout(() => {
            openRx.current = null
            flushTimer.current = null
          }, 400)
          return
        }
        /* TX，或解不出文本的二进制 RX：各自成条，遇到 TX 先把半行 RX 收口。 */
        openRx.current = null
        if (flushTimer.current) {
          clearTimeout(flushTimer.current)
          flushTimer.current = null
        }
        const entry = {
          id: 'e' + ++entryId.current,
          at: chunk.at,
          dir: chunk.dir,
          source: chunk.source || 'device',
          text: chunk.text || '',
          hex: chunk.hex || '',
          size: chunk.size || 0
        }
        setLogLines((previous) => cap(previous.concat([entry])))
      }, [])

      const resetLog = react.useCallback(() => {
        lastSeq.current = 0
        openRx.current = null
        if (flushTimer.current) {
          clearTimeout(flushTimer.current)
          flushTimer.current = null
        }
        setLogLines([])
      }, [])

      /**
       * 面板被复用到另一个会话时，旧会话的日志 / 状态 / 选口不能带过来。
       * （每个会话一个 hub；SSE 会按 sessionQuery 重连，这里负责把本地残留清掉。）
       */
      const previousSession = react.useRef(sessionId)
      react.useEffect(() => {
        if (previousSession.current === sessionId) return
        previousSession.current = sessionId
        resetLog()
        statusRef.current = null
        setStatus(null)
        setPath('')
        const pending =
          pendingPanelView && String(pendingPanelView.sessionId) === String(sessionId)
            ? pendingPanelView
            : lastIntent.current && String(lastIntent.current.sessionId) === String(sessionId)
              ? lastIntent.current
              : null
        setView(pending && pending.view !== 'select' && Date.now() - Number(pending.at || 0) < 60000 ? 'log' : 'select')
      }, [sessionId, resetLog])

      /* 串口列表 */
      const refreshPorts = react.useCallback(async () => {
        setPortsLoading(true)
        try {
          const data = await getJson('/ports')
          const list = Array.isArray(data.ports) ? data.ports : []
          setPorts(list)
          setPath((current) => {
            if (current && list.some((port) => port.path === current)) return current
            return list.length ? list[0].path : current
          })
        } catch (failure) {
          setError(shortPaths('读取串口列表失败：' + describe(failure)))
          setPorts([])
        } finally {
          setPortsLoading(false)
        }
      }, [])

      react.useEffect(() => {
        void refreshPorts()
      }, [refreshPorts])

      /* 实时流：SSE 优先，连不上就退到轮询 */
      react.useEffect(() => {
        let stopped = false
        let source = null
        let pollTimer = null
        let guard = null
        let gotEvent = false

        const startPolling = () => {
          if (stopped) return
          setLive('poll')
          const tick = async () => {
            if (stopped) return
            try {
              const data = await getJson('/pending?since=' + lastSeq.current + '&limit=500' + sessionSuffix)
              if (stopped) return
              if (data.status) applyStatus(data.status)
              if (data.missed && lastSeq.current > 0) resetLog()
              for (const chunk of data.chunks || []) applyChunk(chunk)
              setLive('poll')
            } catch {
              if (!stopped) setLive('down')
            }
            if (!stopped) pollTimer = setTimeout(tick, 400)
          }
          void tick()
        }

        try {
          source = new EventSource(ROUTE + '/events' + sessionQuery)
          source.addEventListener('status', (event) => {
            gotEvent = true
            setLive('sse')
            try {
              applyStatus(JSON.parse(event.data))
            } catch {
              /* 坏帧就算了 */
            }
          })
          source.addEventListener('data', (event) => {
            gotEvent = true
            try {
              applyChunk(JSON.parse(event.data))
            } catch {
              /* 坏帧就算了 */
            }
          })
          source.addEventListener('reset', () => resetLog())
          source.addEventListener('gap', () => setLive('gap'))
          source.onerror = () => {
            if (stopped) return
            if (!gotEvent && source) {
              try {
                source.close()
              } catch {
                /* 已经关了 */
              }
              source = null
              startPolling()
            }
          }
          guard = setTimeout(() => {
            if (!gotEvent && !stopped) {
              try {
                if (source) source.close()
              } catch {
                /* 已经关了 */
              }
              source = null
              startPolling()
            }
          }, 2000)
        } catch {
          startPolling()
        }

        return () => {
          stopped = true
          if (guard) clearTimeout(guard)
          if (pollTimer) clearTimeout(pollTimer)
          try {
            if (source) source.close()
          } catch {
            /* 已经关了 */
          }
        }
      }, [applyChunk, applyStatus, resetLog, sessionQuery, status && status.path])

      /* 状态轮询：SSE 只推数据块，收 / 发的字节数得单独刷新（断开、出错也靠它跟上） */
      react.useEffect(() => {
        let stopped = false
        let timer = null
        const tick = async () => {
          if (stopped) return
          try {
            const data = await getJson('/status' + sessionQuery)
            if (!stopped && data.status) {
              data.status.shared = data.shared
              data.status.sharedWith = data.sharedWith
              applyStatus(data.status)
            }
          } catch {
            /* 拉不到就等下一轮 */
          }
          if (!stopped) timer = setTimeout(tick, 1500)
        }
        timer = setTimeout(tick, 1200)
        return () => {
          stopped = true
          if (timer) clearTimeout(timer)
        }
      }, [applyStatus, sessionQuery])

      /* 记住选项 */
      react.useEffect(() => saveString(STORE.path, path), [path])
      react.useEffect(() => saveString(STORE.baud, String(baud)), [baud])
      react.useEffect(() => saveString(STORE.ending, ending), [ending])
      react.useEffect(() => saveString(STORE.hexSend, hexSend ? '1' : '0'), [hexSend])
      react.useEffect(() => saveString(STORE.viewHex, viewHex ? '1' : '0'), [viewHex])
      react.useEffect(() => saveString(STORE.viewTime, showTime ? '1' : '0'), [showTime])

      /* 贴底滚动 */
      react.useEffect(() => {
        const element = logEl.current
        if (!element || !stick) return
        element.scrollTop = element.scrollHeight
      }, [logLines, stick, viewHex, showTime])

      const onScroll = react.useCallback(() => {
        const element = logEl.current
        if (!element) return
        const distance = element.scrollHeight - element.scrollTop - element.clientHeight
        setStick(distance < 12)
      }, [])

      const jumpToLatest = react.useCallback(() => {
        const element = logEl.current
        if (element) element.scrollTop = element.scrollHeight
        setStick(true)
      }, [])

      const connect = react.useCallback(async () => {
        if (!path) {
          setError('先选一个串口')
          return
        }
        if (!Number.isFinite(baud) || baud <= 0) {
          setError('波特率要填正数')
          return
        }
        setBusy(true)
        setError('')
        try {
          const data = await postJson('/open' + sessionQuery, { path, baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none' })
          const previous = statusRef.current
          const next = data.status
          if (next) {
            next.shared = data.shared
            next.sharedWith = data.sharedWith
          }
          applyStatus(next)
          if (next && next.connected && (!previous || !previous.connected || previous.path !== next.path)) {
            resetLog()
            lastSeq.current = Number(next.seq) || 0
          }
          if (next && next.connected) setView('log')
          setCustomBaud(false)
        } catch (failure) {
          setError(shortPaths(describe(failure)))
        } finally {
          setBusy(false)
        }
      }, [applyStatus, baud, path, resetLog, sessionQuery])

      const disconnect = react.useCallback(async () => {
        setBusy(true)
        setError('')
        try {
          const data = await postJson('/close' + sessionQuery, {})
          applyStatus(data.status)
          setView('select')
        } catch (failure) {
          setError(shortPaths(describe(failure)))
        } finally {
          setBusy(false)
        }
      }, [applyStatus, sessionQuery])

      const clear = react.useCallback(async () => {
        resetLog()
        setError('')
        try {
          const data = await postJson('/clear' + sessionQuery, {})
          applyStatus(data.status)
        } catch (failure) {
          setError(shortPaths(describe(failure)))
        }
      }, [applyStatus, resetLog, sessionQuery])

      const send = react.useCallback(async () => {
        if (!input.length) return
        if (!status || !status.connected) {
          setError('串口还没连接')
          return
        }
        setBusy(true)
        setError('')
        try {
          const data = await postJson('/write' + sessionQuery, { data: input, encoding: hexSend ? 'hex' : 'text', lineEnding: ending })
          applyStatus(data.status)
          const list = history.current
          if (list[list.length - 1] !== input) list.push(input)
          if (list.length > 50) list.splice(0, list.length - 50)
          historyIndex.current = -1
          setInput('')
        } catch (failure) {
          setError(shortPaths(describe(failure)))
        } finally {
          setBusy(false)
        }
      }, [applyStatus, ending, hexSend, input, status, sessionQuery])

      const onInputKeyDown = react.useCallback(
        (event) => {
          if (event.nativeEvent && event.nativeEvent.isComposing) return
          if (event.key === 'Enter' && !event.shiftKey) {
            event.preventDefault()
            void send()
            return
          }
          if (event.key === 'ArrowUp') {
            const list = history.current
            if (!list.length) return
            event.preventDefault()
            historyIndex.current = Math.min(historyIndex.current + 1, list.length - 1)
            setInput(list[list.length - 1 - historyIndex.current])
            return
          }
          if (event.key === 'ArrowDown') {
            if (historyIndex.current < 0) return
            event.preventDefault()
            historyIndex.current -= 1
            const list = history.current
            setInput(historyIndex.current < 0 ? '' : list[list.length - 1 - historyIndex.current])
          }
        },
        [send]
      )

      const copyLog = react.useCallback(async () => {
        if (!logLines.length) {
          flashCopied('没有内容')
          return
        }
        const text = logLines
          .map((chunk) => {
            const body = lineBody(chunk, viewHex)
            if (!body) return ''
            return (showTime ? '[' + clock(chunk.at) + '] ' : '') + (chunk.dir === 'rx' ? 'RX ' : 'TX ') + body
          })
          .filter(Boolean)
          .join('\n')
        try {
          if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(text)
          } else {
            const area = document.createElement('textarea')
            area.value = text
            area.style.position = 'fixed'
            area.style.opacity = '0'
            document.body.appendChild(area)
            area.select()
            document.execCommand('copy')
            area.remove()
          }
          flashCopied('已复制')
        } catch (failure) {
          setError(shortPaths('复制失败：' + describe(failure)))
        }
      }, [flashCopied, logLines, showTime, viewHex])

      const connected = Boolean(status && status.connected)
      const showLog = connected && view === 'log'
      const openedByAi = connected && status.openedBy === 'ai'
      const knownPort = ports && ports.some((port) => port.path === path)
      const name = connected ? status.path : '未连接'
      const meta = connected
        ? `${status.baudRate} · ${status.dataBits}${String(status.parity || 'none').toUpperCase().charAt(0)}${status.stopBits}`
        : ''
      const baudOptions = BAUD_RATES.includes(baud) && !customBaud ? BAUD_RATES : [...BAUD_RATES, baud].filter((value, index, list) => list.indexOf(value) === index)
      const banner = error || (status && status.error ? shortPaths('串口错误：' + status.error) : '')
      const closeMenu = () => setMenuOpen(false)
      const menuItem = (key, Icon, label, action) =>
        h(
          'button',
          {
            key,
            type: 'button',
            role: 'menuitem',
            className: 'sfs-mi',
            onClick: () => {
              closeMenu()
              void action()
            }
          },
          Icon({ size: 14 }),
          h('span', null, label)
        )
      const menuToggle = (key, Icon, label, checked, action) =>
        h(
          'button',
          {
            key,
            type: 'button',
            role: 'menuitemcheckbox',
            'aria-checked': checked ? 'true' : 'false',
            className: 'sfs-mi',
            onClick: () => {
              closeMenu()
              action()
            }
          },
          Icon({ size: 14 }),
          h('span', null, label),
          checked ? h('span', { className: 'sfs-check' }, CheckIcon({ size: 13 })) : null
        )

      const currentPort = connected && ports ? ports.find((port) => port.path === status.path) : null
      const currentMeta = connected
        ? `${status.baudRate} · ${status.dataBits}${String(status.parity || 'none').toUpperCase().charAt(0)}${status.stopBits}` +
          (currentPort && currentPort.friendlyName ? ` · ${currentPort.friendlyName}` : '')
        : ''
      const portRows =
        ports && ports.length
          ? ports.map((port) =>
              h(
                'button',
                {
                  key: port.path,
                  type: 'button',
                  className: 'sfs-port' + (path === port.path ? ' on' : ''),
                  'aria-pressed': path === port.path ? 'true' : 'false',
                  onClick: () => setPath(port.path)
                },
                h('span', { className: 'sfs-port-check' }, path === port.path ? CheckIcon({ size: 11 }) : null),
                h('span', { className: 'sfs-port-ico' }, PortIcon({ size: 15, kind: portKind(port) })),
                h(
                  'span',
                  { className: 'sfs-port-copy' },
                  h('span', { className: 'sfs-port-name' }, portTitle(port)),
                  h('span', { className: 'sfs-port-sub' }, port.path)
                ),
                connected && status.path === port.path
                  ? h('span', { className: 'sfs-chip ok' }, '已连接')
                  : port.isUsb
                    ? h('span', { className: 'sfs-chip neutral' }, 'USB')
                    : null
              )
            )
          : [h('div', { key: 'ports-empty', className: 'sfs-port-empty' }, portsLoading ? '正在找串口…' : '没有发现串口')]

      const connectView = h(
        'div',
        { className: 'sfs-connect-view' },
        h(
          'div',
          { className: 'sfs-connect-head' },
          h('span', { className: 'sfs-connect-title' }, '串口'),
          h('span', { className: 'sfs-connect-eyebrow' }, 'SERIAL'),
          h('span', { className: 'sfs-grow' }),
          h(
            'button',
            {
              type: 'button',
              className: 'sfs-iconbtn',
              'aria-label': '刷新串口列表',
              title: '刷新串口列表',
              disabled: portsLoading,
              onClick: () => void refreshPorts()
            },
            RefreshIcon({ size: 15 })
          )
        ),
        h(
          'div',
          { className: 'sfs-connect-page' },
          connected ? h('div', { className: 'sfs-overline' }, '当前连接') : null,
          connected
            ? h(
                'div',
                { className: 'sfs-current-card' },
                h(
                  'div',
                  { className: 'sfs-current-top' },
                  h('span', { className: 'sfs-dot on' }),
                  h('span', { className: 'sfs-current-path' }, status.path),
                  h('span', { className: 'sfs-chip ok' }, '已连接'),
                  h('span', { className: 'sfs-grow' }),
                  status.shared
                    ? h('span', { className: 'sfs-chip accent' }, status.sharedWith ? `共享 ${status.sharedWith}` : '共享')
                    : null
                ),
                h('div', { className: 'sfs-current-meta' }, currentMeta),
                h(
                  'div',
                  { className: 'sfs-current-actions' },
                  h('button', { type: 'button', className: 'sfs-primary-sm', onClick: () => setView('log') }, '查看数据'),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'sfs-ghost-sm',
                      disabled: busy,
                      onClick: () => void disconnect()
                    },
                    '断开'
                  )
                )
              )
            : null,
          h(
            'div',
            { className: 'sfs-section-head' },
            h('span', { className: 'sfs-section-title' }, connected ? '换一个口' : '选择一个串口'),
            h(
              'span',
              { className: 'sfs-section-count' },
              portsLoading ? '正在找…' : ports ? `${ports.length} 个设备` : ''
            ),
            h('span', { className: 'sfs-grow' }),
            h(
              'button',
              { type: 'button', className: 'sfs-textbtn', disabled: portsLoading, onClick: () => void refreshPorts() },
              RefreshIcon({ size: 12 }),
              '刷新'
            )
          ),
          h('div', { className: 'sfs-ports' }, portRows),
          h(
            'div',
            { className: 'sfs-baud-row' },
            h('span', { className: 'sfs-baud-label' }, '波特率'),
            customBaud
              ? h('input', {
                  className: 'sfs-baud-input',
                  type: 'number',
                  min: 1,
                  value: Number.isFinite(baud) && baud > 0 ? String(baud) : '',
                  title: '自定义波特率',
                  'aria-label': '自定义波特率',
                  onChange: (event) => {
                    const value = Number(event.target.value)
                    if (Number.isFinite(value) && value > 0) setBaud(Math.floor(value))
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter') void connect()
                  }
                })
              : h(
                  'select',
                  {
                    className: 'sfs-baud-select',
                    value: String(baud),
                    disabled: busy,
                    title: '波特率',
                    'aria-label': '波特率',
                    onChange: (event) => {
                      if (event.target.value === '__custom') {
                        setCustomBaud(true)
                        return
                      }
                      setBaud(Number(event.target.value))
                    }
                  },
                  baudOptions.map((value) => h('option', { key: value, value: String(value) }, String(value) + ' 波特')),
                  h('option', { key: '__custom', value: '__custom' }, '其它…')
                ),
            h('span', { className: 'sfs-baud-unit' }, '8N1')
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sfs-connect-action ' + (connected ? 'outline' : 'primary'),
              disabled: busy || !path,
              onClick: () => void connect()
            },
            SerialIcon({ size: 15 }),
            busy ? '打开中…' : '连接选中的口'
          ),
          h(
            'div',
            { className: 'sfs-connect-hint' },
            '同一个物理口可以被多个会话共享；后开的会话直接沿用现有连接和参数。'
          )
        )
      )

      return h(
        'div',
        { className: 'sfs-root' },
        h(
          'div',
          { className: 'sfs-head', style: view === 'select' ? { display: 'none' } : undefined },
          h('span', { className: 'sfs-dot' + (connected ? ' on' : '') }),
          h('span', { className: 'sfs-name', title: connected ? status.path : '串口未连接' }, name),
          connected ? h('span', { className: 'sfs-baud', title: '波特率 · 数据位 / 校验 / 停止位' }, meta) : null,
          openedByAi ? h('span', { className: 'sfs-ai', title: '这个串口是 AI 打开的' }, 'AI') : null,
          h('span', { className: 'sfs-grow' }),
          connected
            ? h(
                'span',
                { className: 'sfs-count', title: '接收 / 发送' },
                '↓ ' + humanBytes(status.rxBytes) + '   ↑ ' + humanBytes(status.txBytes)
              )
            : null,
          connected
            ? h(
                'span',
                { className: 'sfs-live' },
                live === 'sse' ? '实时' : live === 'poll' ? '轮询' : live === 'down' ? '断开' : '…'
              )
            : null,
          showLog
            ? h('button', { type: 'button', className: 'sfs-disconnect', disabled: busy, onClick: () => setView('select') }, '换口')
            : null,
          connected
            ? h('button', { type: 'button', className: 'sfs-disconnect', disabled: busy, onClick: () => void disconnect() }, '断开')
            : null,
          h(
            'div',
            { className: 'sfs-more-wrap', ref: menuRef },
            h(
              'button',
              {
                type: 'button',
                className: 'sfs-more',
                title: '更多操作',
                'aria-label': '更多操作',
                'aria-haspopup': 'menu',
                'aria-expanded': menuOpen ? 'true' : 'false',
                onClick: () => setMenuOpen((value) => !value)
              },
              MoreIcon({ size: 15 })
            ),
            menuOpen
              ? h(
                  'div',
                  { className: 'sfs-menu', role: 'menu' },
                  menuItem('refresh', RefreshIcon, '刷新串口列表', () => refreshPorts()),
                  menuItem('copy', CopyIcon, '复制日志', () => copyLog()),
                  menuItem('clear', ClearIcon, '清空日志', () => clear()),
                  h('div', { className: 'sfs-sep' }),
                  menuToggle('hex', HashIcon, 'HEX 显示', viewHex, () => setViewHex((value) => !value)),
                  menuToggle('time', ClockIcon, '时间戳', showTime, () => setShowTime((value) => !value))
                )
              : null
          )
        ),
        banner ? h('div', { className: 'sfs-error' }, banner) : null,
        h(
          'div',
          { className: 'sfs-body' },
          showLog
            ? h(
                'div',
                { className: 'sfs-log', ref: logEl, onScroll },
                logLines.length === 0
                  ? h(
                      'div',
                      { className: 'sfs-log-empty' },
                      h('div', { className: 'sfs-log-hint' }, '还没有收到数据。设备一输出，就会实时出现在这里。')
                    )
                  : logLines.map((chunk) => {
                      const blank = isBlankChunk(chunk, viewHex)
                      if (blank) return h('div', { key: chunk.id || String(chunk.seq), className: 'sfs-blank' })
                      return h(
                        'div',
                        { key: chunk.id || String(chunk.seq), className: 'sfs-line ' + (chunk.dir === 'rx' ? 'rx' : 'tx') },
                        showTime ? h('span', { className: 'sfs-time' }, clock(chunk.at)) : null,
                        h('span', { className: 'sfs-dir' }, chunk.dir === 'rx' ? '‹' : '›'),
                        h(
                          'span',
                          { className: 'sfs-text' },
                          lineBody(chunk, viewHex),
                          chunk.dir === 'tx' && chunk.source === 'ai' ? h('span', { className: 'sfs-tag' }, 'AI') : null
                        )
                      )
                    })
              )
            : connectView,
          showLog ? h('div', { className: 'sfs-fade' }) : null
        ),
        showLog && !stick && logLines.length
          ? h('button', { type: 'button', className: 'sfs-jump', onClick: jumpToLatest }, '↓ 最新')
          : null,
        h(
          'div',
          { className: 'sfs-composer', style: view === 'select' ? { display: 'none' } : undefined },
          h('span', { className: 'sfs-prompt' }, '›'),
          h('input', {
            className: 'sfs-input',
            placeholder: connected ? (hexSend ? '十六进制，例：48 65 6C' : '发送内容，回车发送') : '串口未连接',
            value: input,
            disabled: !connected || busy,
            spellCheck: false,
            'aria-label': '发送内容',
            onChange: (event) => setInput(event.target.value),
            onKeyDown: onInputKeyDown
          }),
          h(
            'button',
            {
              type: 'button',
              className: 'sfs-hex' + (hexSend ? ' on' : ''),
              title: '按十六进制发送',
              'aria-pressed': hexSend ? 'true' : 'false',
              onClick: () => setHexSend((value) => !value)
            },
            'HEX'
          ),
          h('span', { className: 'sfs-divider' }),
          h(
            'div',
            { className: 'sfs-ending' },
            h(
              'select',
              {
                value: ending,
                disabled: !connected || busy,
                title: '发送时追加的行尾',
                'aria-label': '行尾',
                onChange: (event) => setEnding(event.target.value)
              },
              h('option', { value: 'none' }, '无'),
              h('option', { value: 'lf' }, 'LF'),
              h('option', { value: 'crlf' }, 'CRLF')
            ),
            ChevronIcon({ size: 9 })
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'sfs-send',
              title: '发送',
              'aria-label': '发送',
              disabled: !connected || busy || !input.length,
              onClick: () => void send()
            },
            SendIcon({ size: 16 })
          )
        ),
        h(
          'div',
          { className: 'sfs-foot', style: view === 'select' ? { display: 'none' } : undefined },
          openedByAi ? 'AI 正在用这个串口；你发的也会进同一条线' : 'AI 与你在同一串口上收发'
        ),
        copied ? h('div', { className: 'sfs-toast' }, copied) : null
      )

    }

    function SerialTabTitle() {
      return h('span', { className: 'sfs-tabtitle' }, SerialIcon({ size: 14 }), h('span', null, '串口'))
    }

    /* ────────────────────────────── 注册 ────────────────────────────── */

    return {
      inject: ['slots'],
      apply(ctx) {
        safely('注入样式', () => ctx.effect(insertStyles, 'dsh-serial-monitor: styles'))

        safely('注册右侧栏（可选依赖 sidebarRightTabs）', () =>
          ctx.inject(['sidebarRightTabs', 'sidebarRight'], (scope) => {
            safely('注册串口 tab 类型', () =>
              scope.effect(
                () =>
                  scope.sidebarRightTabs.register({
                    id: TAB_ID,
                    kind: TAB_KIND,
                    keepMounted: true,
                    priority: 'extension',
                    title: () => '串口',
                    guide: [
                      {
                        id: TAB_ID,
                        order: 35,
                        title: () => '串口',
                        description: () => '串口监视 / AI 收发',
                        icon: SerialIcon
                      }
                    ]
                  }),
                'dsh-serial-monitor: tab type'
              )
            )
            safely('注册串口面板', () =>
              scope.effect(
                () =>
                  scope.slots.inject('sidebar.right.pane.tab', () =>
                    safely('注册串口面板 body', () => scope.slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, SerialPanel))
                  ),
                'dsh-serial-monitor: tab body'
              )
            )
            safely('注册串口标题', () =>
              scope.effect(
                () =>
                  scope.slots.inject('sidebar.right.pane.tab.title', () =>
                    safely('注册串口 title', () => scope.slots.register({ name: 'sidebar.right.pane.tab.title', key: TAB_ID }, SerialTabTitle))
                  ),
                'dsh-serial-monitor: tab title'
              )
            )
            /* AI 显式调 serial_panel 时，才在**发起会话**打开面板。
               ⛔ 不是「开串口就弹」，也不是「哪个会话在屏幕就弹哪个」——只认请求里的 sessionId。 */
            safely('注册「AI 请求打开串口面板」', () =>
              scope.effect(() => {
                let stopped = false
                let lastId = ''
                const timer = setInterval(async () => {
                  if (stopped) return
                  try {
                    let response = await fetch(ROUTE + '/panel', { headers: { 'cache-control': 'no-cache' } })
                    let data = response.ok ? await response.json() : null
                    if (!data || !data.panel) {
                      /* 兼容还没有 /panel 的旧宿主：旧的 /status 也带 panel */
                      response = await fetch(ROUTE + '/status', { headers: { 'cache-control': 'no-cache' } })
                      data = await response.json()
                    }
                    const request = data && data.panel
                    if (!request || !request.id || request.id === lastId) return
                    if (Date.now() - Number(request.at || 0) > 60000) return
                    const mounted = scope.sidebarRight.mounted
                    const sessionId = typeof mounted?.getSnapshot === 'function' ? mounted.getSnapshot() : mounted
                    if (!sessionId || String(sessionId) !== String(request.sessionId)) return
                    lastId = String(request.id)
                    const intent = {
                      sessionId: String(request.sessionId),
                      view: request.view === 'select' ? 'select' : 'log',
                      at: Date.now()
                    }
                    pendingPanelView = intent
                    scope.sidebarRight.openTabIn(sessionId, TAB_KIND)
                    try {
                      window.dispatchEvent(new CustomEvent(PANEL_VIEW_EVENT, { detail: intent }))
                    } catch {
                      /* 事件发不出去，面板挂载时会读 pendingPanelView */
                    }
                    try {
                      await fetch(ROUTE + '/panel-ack', {
                        method: 'POST',
                        headers: { 'content-type': 'application/json', 'x-dsh-serial': '1' },
                        body: JSON.stringify({ id: request.id })
                      })
                    } catch {
                      /* ack 失败就算了；lastId 已记住，不会重复弹 */
                    }
                  } catch {
                    /* 拉不到状态就等下一轮 */
                  }
                }, 1500)
                return () => {
                  stopped = true
                  clearInterval(timer)
                }
              }, 'dsh-serial-monitor: panel request')
            )
          })
        )
      }
    }
  }
})
