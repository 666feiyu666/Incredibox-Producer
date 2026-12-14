# 运行手册

启动、使用与排障入口。产品边界见 [设计总览](./design.md)。

## 启动

使用 Node.js >= 22.18 和 npm。在 Steam 启动选项填入 `--remote-debugging-port=9222`，启动 Incredibox，进入混音舞台。全屏时也可以切回编辑器，让编辑器覆盖游戏。仓库根目录运行

```powershell
npm install
npm run dev
```

开发模式默认连接 Steam。无游戏时可用 `npm run sim` 启动 Chrome/Edge 模拟舞台。

| 入口 | 地址 |
| --- | --- |
| 开发界面（npm run dev） | http://localhost:5173/ |
| Bridge 托管界面（需已有 Host 构建） | http://127.0.0.1:9451/ |
| 模拟舞台 | http://127.0.0.1:9451/sim/ |
| 健康状态 | http://127.0.0.1:9451/health |

`npm run sim` 构建 Guest 并启动 Bridge/模拟器；首次使用托管界面前先运行 `npm run build` 生成 Host 静态文件。开发模式由 Vite 提供界面。

Bridge 启动时打印[工程库目录](./music-project.md#本地项目库目录)和 `libraryId`。用 `--library-dir` 指定独立目录，例如

```powershell
node packages/bridge/src/server.ts --library-dir D:\Incredibox-Library
```

### 多实例启动

Bridge 默认使用 `9451`。并行运行时为各实例分配不同端口。`npm run dev` 将 `IC_WS_PORT` 传给 Vite 代理，独立启动 Vite 时用 `IC_BRIDGE_URL` 指定 Bridge。独立模拟器使用单独的 `IC_CDP_PORT`。

```powershell
$env:IC_WS_PORT = '9461'
$env:IC_BRIDGE_URL = 'http://127.0.0.1:9461'
$env:IC_CDP_PORT = '9233'
npm run dev
```

通过 `/health` 中的 `library.dir` 和 `libraryId` 核对当前工程库。

## 使用

在工程库点击名称或“继续编辑”打开工程，也可新建或导入工程。编辑器左上角返回工程库。工程自动保存，单个工程可导出为 JSON。操作见[工程库与编辑器](./editor.md)。

选择与游戏一致的版本，点击“采用游戏时长”。旧作品如显示未知版本，请核对游戏版本后重新选择。播放前回到手动混音舞台，收起菜单。需要无声预热时先在对应槽位装好并静音一个起始角色。播放入口及空格操作见[编辑界面](./editor.md#时间试听与状态呈现)。

### 真机验收

保持 Bridge 运行，手动装载至少一个角色，关闭独奏并将所有角色静音，在另一个终端运行 `npm run test:steam`。脚本从当前舞台生成临时静音快照，检查错版、时长、等待中停止、过期停止、自然结束与舞台回读，分别报告游戏音频时钟与系统耗时。测试不写项目库。

至少两个角色时可运行 `npm run test:steam -- --gestures`。该项会撤下编号最大的已装载角色，下一轮装回并核对全场。测试时可以切回编辑器，勿手动操作游戏。中断后检查舞台。

完整工程验收会替换当前舞台。进入 V1 Alpha 后运行

```powershell
npm run test:project -- compositions/alpha_two.json
```

脚本沿用 CLI 播放通道，在每轮稳定区间核对角色、静音和独奏，结束时核对自然结束回执和舞台静音。CLI 的 cue 计数只含定时派发，循环头直接应用的快照另计。输出电平需另测。

## 排障

| 现象 | 优先检查 |
| --- | --- |
| 未连接 | 游戏是否通过 Steam 带调试端口启动；Bridge 是否运行；/health 与 /state |
| 界面打不开 | 开发模式检查 Vite；9451 托管模式检查是否构建 Host |
| 找不到工程 | 在 `/health` 核对[工程库目录](./music-project.md#本地项目库目录)。工程库损坏时选择恢复时间，核对工程名称后确认 |
| 开发界面连到其他库 | 按[多实例启动](#多实例启动)核对 `IC_WS_PORT` 和 `IC_BRIDGE_URL` |
| 游戏后台渲染未生效 | 重启 Bridge（使用 `npm run dev` 时重启开发服务）。若 Bridge 终端提示不支持后台渲染，暂时让游戏窗口部分可见 |
| 舞台被占用 | 退出暂停、菜单、随机模式、录制或回放。等待其他客户端结束演奏及收尾，再重新播放 |
| 收尾超时、游戏重载或断连 | 回到混音舞台，核实角色、独奏及静音状态，必要时手动静音。重连后从目标片段重新播放 |
| 全空后起音失准或静音被阻塞 | 在空轮保留一个整轮静音的角色，或让下一轮从可听角色开始。见[舞台操作](./game-control.md#舞台操作) |
| 版本不一致 | 手动进入工程版本，或在编辑器点击切换按钮。切换会清空游戏舞台 |
| 静音一轮的系统耗时偏长 | 对照脚本报告的音频时钟，检查游戏窗口和音频设备。保留游戏测得的循环时长 |
| 时间未知或起播失准 | 检查循环观测与校准来源；清空舞台可能失去音频相位，不能把任意 BPM 当作对齐 |
| 转场或密集效果被阻塞 | 按问题位置检查音色占用、空槽和尾部静音窗口；设备限制见 [游戏控制](./game-control.md) |

开发排障使用 Bridge 的 `GET /health` 和 `GET /state`。游戏内控制台可通过 `window.__INCREDIBOX_AGENT__.status()` 和 `window.__INCREDIBOX_AGENT__.probe()` 读取舞台状态和结构。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| npm run sim | 构建 Guest、启动 Bridge 和模拟器 |
| npm run dev | Guest watch、Bridge 与 Vite 开发界面 |
| npm run bridge | 单独运行 Bridge |
| npm run build | 构建 Guest 与 Host |
| npm run typecheck | 四个包的类型检查 |
| npm test | 单元测试与 Host 保存流程集成测试（真实 Bridge + jsdom + fake-indexeddb，使用 `.data/test` 隔离目录） |
| npm run test:steam | 连接已运行的 Steam 游戏验收 |
| npm run test:e2e | 隔离浏览器中的注入、握手和刷新恢复测试 |
| npm run verify | 类型检查、单测、构建及连接测试 |
| node aicomposer/cli.mjs compose/check/play | AI 辅助创作工具，用法见 [aicomposer](./aicomposer.md) |
