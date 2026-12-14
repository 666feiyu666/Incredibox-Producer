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

作品主库是 Bridge 管理的本地目录，Bridge 启动时会打印实际位置与 `libraryId`。日常作品、开发库和验收库的目录划分见 [本地项目库目录](./music-project.md#本地项目库目录)。需要换位置时用绝对路径指定（可以指向仓库内 `.data` 或仓库外独立目录，但不能指向构建产物、源码目录或系统临时目录）：

```powershell
node packages/bridge/src/server.ts --library-dir D:\Incredibox-Library
```

开发入口与托管入口连接同一 Bridge 时读写同一目录；换浏览器不会换库。

### 多实例启动

目录隔离不分配网络端口。日常与开发 Bridge 默认都使用 `9451`；并行运行时为各实例分配不同端口。`npm run dev` 会把本次启动的 Bridge 地址传给 Vite 代理，所以只需设置 `IC_WS_PORT`；同时设置了不一致的 `IC_BRIDGE_URL` 时启动器直接报配置错误，不会让界面静默连到另一个库。独立启动 Vite 时仍可用 `IC_BRIDGE_URL` 指定目标。并行启动独立模拟器还要分配单独的 `IC_CDP_PORT`。例如，在另一个 PowerShell 中启动独立开发会话：

```powershell
$env:IC_WS_PORT = '9461'
$env:IC_BRIDGE_URL = 'http://127.0.0.1:9461'
$env:IC_CDP_PORT = '9233'
npm run dev
```

进入开发界面后，核对它访问的 `/health` 中 `library.dir` 与 `libraryId`，以及界面显示的保存位置，确认均为预期开发库。

## 使用

选择作品版本，创建片段，设置七槽位与效果；试听后复制变体、排序和设置重复，保存或导出 JSON。具体交互见 [编辑界面](./editor.md)，槽位继承和时间规则见 [音乐项目](./music-project.md)。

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
| 看不到作品 / 项目库不可用 | 核对 `/health` 里的 `library.dir` 与 `libraryId`；另一个 Bridge 是否占用同一目录、目录是否缺清单。旧版本的浏览器数据可以先用导出文件再从界面导入。规则见 [存储与标识](./music-project.md#存储与标识) |
| 开发界面显示日常库，或改端口后仍连到旧 Bridge | 核对 `IC_WS_PORT` 与 `IC_BRIDGE_URL` 是否指向同一实例（不一致时 `npm run dev` 会报配置错误），按 [多实例启动](#多实例启动) 配置并确认界面显示的库位置 |
| 游戏后台渲染未生效 | 重启 Bridge（使用 `npm run dev` 时重启开发服务）。若日志提示不支持后台渲染，暂时让游戏窗口部分可见 |
| 舞台被占用 | 退出暂停、菜单、随机模式、录制或回放。等待其他客户端结束演奏及收尾，再重新播放 |
| 收尾超时、游戏重载或断连 | 回到混音舞台，核实角色、独奏及静音状态，必要时手动静音。重连后从目标片段重新播放 |
| 全空后起音失准或静音被阻塞 | 在空轮保留一个整轮静音的角色，或让下一轮从可听角色开始。见[舞台操作](./game-control.md#舞台操作) |
| 版本不一致 | 手动进入工程版本，或在编辑器点击切换按钮。切换会清空游戏舞台 |
| 静音一轮的系统耗时偏长 | 对照脚本报告的音频时钟，检查游戏窗口和音频设备。保留游戏测得的循环时长 |
| 时间未知或起播失准 | 检查循环观测与校准来源；清空舞台可能失去音频相位，不能把任意 BPM 当作对齐 |
| 转场或密集效果被阻塞 | 按问题位置检查音色占用、空槽和尾部静音窗口；设备限制见 [游戏控制](./game-control.md) |

诊断入口保留探测、DOM 选择器画像、手动校准与日志。Bridge 提供 `GET /state`、`GET /screenshot`、`POST /eval`、`POST /input`、`POST /reload` 用于开发排障；项目库接口为 `GET /library`、`POST /library/commit`、`GET /library/recovery`、`POST /library/recovery/restore`、`DELETE /library/recovery/:id`、`GET /library/unreferenced`、`POST /library/cleanup`、`GET /library/manifest-raw`、`POST /library/rebuild`；截图可能将游戏带到前台。游戏内控制台入口为 `window.__INCREDIBOX_AGENT__`，可用 `status()`、`probe()` 检查。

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
