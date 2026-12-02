# dsh-serial-monitor

> A serial port monitor plugin for [DeepSeek Harness](https://github.com/deepseek-ai): live UART log in the right sidebar,
> plus AI tools to open, send to, read from, and wait on a serial port.

把「串口助手」搬进 DSH 右侧栏：**AI 能自己开串口、发命令、读回包；你在同一页实时看着**。
串口由**宿主进程**持有 —— 刷新页面不断线、面板关掉串口照旧开着、AI 随时能读写。

## Features

- 右侧栏实时串口监视：文本 / HEX、时间戳、复制、清空、发送历史。
- **每个会话一个当前口**：两个会话可以同时连**不同的口**；同一个物理口可以被多个会话**共享**，第二个会话直接挂上去并提示已开启，最后一个断开才关口。
- 7 个 AI 工具：列口 / 打开 / 关闭 / 状态 / 发送 / 读取 / 清空；发送默认等 800ms 把回包一起返回。
- AI 与人在**同一个口**上收发：AI 发的行标 **AI**，人发的 AI 也读得到。
- AI 打开串口不会自动弹面板；需要你看时，AI 可以显式调 `serial_panel` 打开当前连接的收发页（没连接会落到选口页，只开在发起会话）。
- 串口由宿主持有，刷新页面不断线，AI 不依赖面板。
- 随插件注册 `serial` 技能：什么时候该开串口、怎么发 / 等回包，以及口被占用、波特率、ESP32 复位这些坑。
- 界面按 DeepSeek 外观：浮底圆角输入条、蓝色圆形发送、全宽日志，次要操作收进 `…`。

## Install

需要 DSH（Web 或 Desktop）的右侧栏；宿主要能加载原生模块 `serialport`。

```powershell
git clone https://github.com/cavonlee/dsh-serial-monitor.git
dsh plugin --profile desktop add ./dsh-serial-monitor
```

也可以在 DSH 的「插件」页添加本地目录。装完**重启 DSH**（宿主半边 + 技能需要重启加载）。

如果依赖没自动装好，在插件目录跑一次：

```powershell
cd dsh-serial-monitor
pnpm install
```

## Usage

1. 右侧栏「选项」里点 **串口**。AI 用串口时不会自动弹面板；面板打开默认是**选口页**。
2. 选口页是「当前连接卡 + 端口列表」：选串口 + 波特率 → **连接**；已连接时点 **查看数据** 进收发，点 **断开** 释放，点列表里别的口再连接就是换口。
3. 底部输入条回车发送；条内 `HEX` 切换十六进制发送，`LF` 选行尾。
4. 右上角 `…`：刷新 / 复制 / 清空 / HEX 显示 / 时间戳。
5. AI 想让你看串口时会调 `serial_panel`：默认打开发起会话**当前连接的收发页**；要看选口页传 `view: 'select'`。手动点 `+ → 串口` 仍是选口页。

### AI tools

| Tool | Purpose |
|---|---|
| `serial_ports` | 列串口（USB 优先），带名称 / 厂商 / VID·PID / SN |
| `serial_open` | 打开（默认 115200 8N1），换参数会先关再开 |
| `serial_close` | 关闭 |
| `serial_status` | 连接状态 + 收发统计 + 最近几行 |
| `serial_send` | 发文本 / 十六进制，**默认等 800ms 把回包一起返回**；可 `until` 等某段文字 |
| `serial_read` | 读上次之后的新数据（不重复），`waitMs` 可盯着等 |
| `serial_clear` | 清缓冲 |
| `serial_panel` | AI **显式请求**在发起会话打开右侧栏「串口」窗口；默认 `view=log` 直接看当前连接的收发，`view=select` 选口页；只影响 UI，不开关串口 |

### Skill

`serial`（正文 `skill/serial.md`）—— 什么时候该开串口、怎么发 / 怎么等回包，以及口被占用、
波特率不对、ESP32 打开就复位这些坑。AI 在用户说「串口 / COMx / 看板子输出 / 烧录后看日志」时会自动加载。

技能走 `ctx.skills.register`（DSH 的 `skills` 服务），不往用户的 `skills` 目录丢文件；
`source: 'runtime'`、`resourceBase` 指向插件目录；注册单独 try/catch，失败只记日志，不影响路由 / 工具 / 面板。

## Design

- **串口在宿主**（`serialport` 原生模块，N-API 预编译，Electron 直接加载，不需要编译工具链），
  不是浏览器 Web Serial：所以 AI 工具、面板、刷新后的页面看到的是**同一个口**。
- 收到的数据进**环形缓冲**（512 KB / 4000 块），面板按 `seq` 追平，AI 工具按自己的游标读新数据。
- 面板实时流优先 **SSE**（`GET /dsh-serial-monitor/events`）；SSE 连不上自动退到 400ms 轮询（`/pending`）。
- 路由只挂自己的前缀 `/dsh-serial-monitor`；`POST` 一律要求 `x-dsh-serial: 1`；**绝不碰 `registerFallback` / `tapIndex`**。
- 右侧栏是**可选依赖**：用 `ctx.inject(['sidebarRightTabs','sidebarRight'])` 包起来，没有右侧栏的 profile 里这段整体跳过。
- 前端只依赖 React（由 DSH 模块表提供），没有额外 UI 库。

## Limitations

- **同一个物理口可以被多个会话共享**：第二个会话直接挂到已开的口上并提示“已经开启”，使用现有参数；要改参数得所有会话先断开，最后一个断开才关口。
- 日志只在内存，**不落盘**；刷新页面后面板会重放当前缓冲（最多 512 KB），宿主重启就没了。
- 依赖本机串口驱动；蓝牙串口（COM 口但连不上）会打开失败，报错里会说明。
- 没有自动重连 / 断线重开：USB 拔了要重新点连接（或让 AI 调 `serial_open`）。
- `serialport` 是原生依赖；没有预编译包的平台需要本地编译工具链。

## Development

```
dsh-serial-monitor/
  package.json
  cordis.patch.yml
  lib/index.js         宿主：路由 + 7 个 AI 工具 + serial 技能
  lib/serial-core.js   串口核心（可单测，不依赖 DSH）
  client/client.js     右侧栏面板（window.__ModuleLoader__）
  skill/serial.md      随插件注册的 serial 技能正文
  locale/*.json        插件市场标题 / 描述
  icon.svg
  docs/DETAIL.md       插件详情页
  test/                node test/serial-core.test.mjs
```

```powershell
cd dsh-serial-monitor
pnpm install
node --check lib\index.js
node --check lib\serial-core.js
node --check client\client.js
node test\serial-core.test.mjs
```

`serialport` 装在插件自己的 `node_modules`。本机首次开发 / 换目录后跑一次 `pnpm install`。

## License

MIT © 2026 Cavon Lee. `serialport`（MIT）作为依赖随包安装。
