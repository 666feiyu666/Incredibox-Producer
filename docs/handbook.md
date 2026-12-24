# 运行手册

启动、使用与排障入口。产品边界见 [设计总览](./design.md)。

## 启动

使用 Node.js >= 22.18 和 npm。在 Steam 启动选项填入 `--remote-debugging-port=9222`，启动 Incredibox。可在选版首页连接，再从编辑器切到作品对应的舞台。全屏时也可以切回编辑器，让编辑器覆盖游戏。仓库根目录运行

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

Bridge 启动时打印[工程库目录](./music-project.md#本地项目库目录)和 `libraryId`。指定独立目录时使用绝对路径，可选仓库内 `.data` 下的目录或仓库外的非临时目录。命令行参数 `--library-dir` 优先于环境变量 `IC_LIBRARY_DIR`。

```powershell
node packages/bridge/src/server.ts --library-dir D:\Incredibox-Library
```

### 多实例启动

Bridge 默认使用 `9451`。并行运行时为每个 Bridge 分配独立端口和[工程库目录](./music-project.md#多页面并发)。`npm run dev` 按 `IC_WS_PORT` 配置 Vite 代理。若另设 `IC_BRIDGE_URL`，地址必须指向同一 Bridge。

已有 Steam 实例时，可在另一个 PowerShell 窗口启动独立的开发模拟器。`IC_NO_SIM=0` 会启动模拟舞台，`IC_CDP_PORT` 指定它的调试端口。

```powershell
$env:IC_WS_PORT = '9462'
$env:IC_NO_SIM = '0'
$env:IC_CDP_PORT = '9233'
$env:IC_LIBRARY_DIR = Join-Path $PWD.Path '.data\sim\library'
npm run dev
```

在终端中找到 Vite 打印的地址，打开开发界面。按上例启动后，可访问 `http://127.0.0.1:9462/health`，通过 `library.dir` 和 `library.libraryId` 核对工程库。

## 使用

在工程库点击名称或“继续编辑”打开工程，也可新建或导入工程。编辑器左上角返回工程库。工程自动保存，单个工程可导出为 JSON。操作见[工程库与编辑器](./editor.md)。

选择与游戏一致的版本，点击“采用游戏时长”。旧作品如显示未知版本，请核对游戏版本后重新选择。播放前回到手动混音舞台，收起菜单。需要无声预热时先在对应槽位装好并静音一个起始角色。播放入口及空格操作见[编辑界面](./editor.md#时间试听与状态呈现)。

### 真机验收

保持 Bridge 运行，手动装载至少一个角色，关闭独奏并将所有角色静音，在另一个终端运行 `npm run test:steam`。脚本从当前舞台生成临时静音快照，检查错版、时长、等待中停止、过期停止、自然结束与舞台回读，分别报告游戏音频时钟与系统耗时。测试不写项目库。

至少两个角色时可运行 `npm run test:steam -- --gestures`。该项会撤下编号最大的已装载角色，下一轮装回并核对全场。测试时可以切回编辑器，勿手动操作游戏。中断后检查舞台。

完整工程验收会替换当前舞台。进入 V1 Alpha 后运行

```powershell
npm run test:project -- aicomposer/review/fixtures/review.v2.json
```

脚本沿用 CLI 播放通道，在每轮稳定区间核对角色、静音和独奏，结束时核对自然结束回执和舞台静音。CLI 的 cue 计数只含定时派发，循环头直接应用的快照另计。输出电平需另测。

## AI 辅助混音

[设计与数据关系](./aicomposer.md) · [Agent 技能](../.agents/skills/aicomposer/SKILL.md)

在仓库根目录运行。除播放和真机验收外，下列命令都可离线执行。用 `node aicomposer/cli.mjs --help` 查看选项。

### 复核作品

```powershell
node aicomposer/cli.mjs review aicomposer/review/fixtures/review.v2.json
node aicomposer/cli.mjs review aicomposer/review/fixtures/review.v2.json --cycles 1,3
node aicomposer/cli.mjs check aicomposer/review/fixtures/review.v2.json
```

`review <工程> [--notes <记录>] [--cycles <轮号列表>] [--compare <新版工程>]` 读取一次主工程，输出 JSON。标准输出只含报告。输入无效、记录来源不匹配、轮号越界或跨版本比较时，命令报错并返回非零退出码。

| 字段 | 判读 |
| --- | --- |
| `context` | 来源、版本、资料路径、用户目标、当前快照与 `historyCount`。省略历史正文。资料路径按 `references/versions/<versionId>.md` 精确匹配已知版本，缺少资料时为 `null` |
| `project.execution` | 查看 `blocking` 与 `issues`。设备阻塞时保留逻辑报告。自动化需要按退出码阻止起播时用 `check` |
| `project.bonuses` | `available` 按过场列出匹配和已选的轮号。`incompleteCycles` 列出已选但组合不全的轮次，`unknownCycles` 列出无法估时的已选轮次。`extraSec` 只合计已知增量，`estimatedTotalSec` 为[预计总时长](./music-project.md#bonus-组合与估时)，未知时为 `null` |
| `project.details[].bonusInfo` | 用 `--cycles` 查看指定轮的匹配状态和名称。`candidates[].missing` 按 B、E、M、V 代号列出缺少的音色 |
| `project.coverage` | 分角色统计在场轮数、逻辑可听时长和独奏目标时长。百分比分母为整曲展开轮数乘每轮单位数 |
| `project.repeated`、`project.variants` | 按音色集合和 Bonus 标记分组，忽略槽位顺序。分别列出窗口完全一致的轮次与同一阵容下的不同窗口 |
| `project.silentCycles` | 出现过全场静音窗口的轮次，整轮静音和局部静音都计入 |
| `project.details` | `--cycles` 指定主工程从 1 开始的展开轮号，英文逗号分隔。窗口单位见[时间与效果](./music-project.md#时间与效果) |
| `project.comparison` | 同源作品按片段 ID 和重复序号比较。`moved` 包含前文增删导致的顺移。`changed` 比较解析后的槽位、窗口与 Bonus。标题、时长和执行结果看两份摘要 |

### 单曲记录

`node aicomposer/review/context.mjs <工程> [--notes <旧记录>]` 输出可续用的完整记录。将输出另存为 UTF-8 JSON，按[单曲记录](../.agents/skills/aicomposer/references/project/context.md)填写目标和观察。用新文件接收输出，避免重定向截断正在读取的记录。`review` 摘要只用于查看。

来源按工程实际路径识别，指纹取自 shared 规范化后的作品。工程更新后用相同路径和原记录执行上述命令，另存新记录。移动文件时先核实作品归属。同路径换成另一首作品时另建记录。

只需要结构报告时运行 `node aicomposer/review/project.mjs <工程> [--cycles <轮号列表>] [--compare <新版工程>]`，输出与 `review` 的 `project` 一致。

### 录音测量

需要 Python 3、NumPy 和 PATH 中的 `ffmpeg`、`ffprobe`。运行 `python aicomposer/review/audio.py <录音文件> [--start <秒>] [--duration <秒>] [--cycle <周期秒>] [--grid <格数>]`。脚本读取首条单声道或双声道音轨，保留原采样率，输出 JSON。

- 已知轮头时用 `--start` 指定它在原录音中的时间，再传 `--cycle` 与 `--grid`。格数默认 8。分轮最多 4096 格，`complete` 标记完整轮。周期不明时省略分轮参数。
- 约 20 ms 的 RMS 窗低于 −40 dBFS 时计入低电平区间。相对上窗上升至少 6 dB 且达到 −40 dBFS 时记为候选，取窗内能量峰位置。零信号电平输出 `null`。`quietCount` 和 `riseCount` 统计全部事件，列表各保留前 100 项。

### 简化描述与编译

`node aicomposer/cli.mjs compose <文件.score.json> [-o <输出.json>]` 将[换装示例](../aicomposer/review/fixtures/change.score.json) 编译成[作品文件](./music-project.md)。默认在同目录生成去掉 `.score` 的 JSON。指定独立输出位置，避免覆盖原工程。

| 输入字段 | 含义 |
| --- | --- |
| `title`、`versionId` | 非空标题和游戏版本 |
| `durationSec`、`timingSource` | 每轮时长为正数。来源可为 `measured`、`manual`、`legacy-estimate`、`unknown`，默认 `manual` |
| `clips` | 有序的非空片段列表，每项一轮。每项有非空 `name` 和完整的七个 `slots`，ID 按输入顺序生成 |
| `slots` 各项 | `null` 撤下，数字 0–19 或 B1–B5、E1–E5、M1–M5、V1–V5 指定音色。四组依次对应编号 0–4、5–9、10–14、15–19。见[音色目录](../packages/shared/src/icons.ts) |
| `tailMute`、`bonus` | 可选。前者为从 0 开始的槽位下标列表，给相应角色加轮尾静音 `[875,1000)`。后者为 `true` 时标记 Bonus |

只在明确指定 `tailMute` 时写入尾静音。相邻轮同槽替换和跨槽换装由[设备规划](./game-control.md#换装时序)安排，有阻塞时不写文件。简化描述逐轮指定全部槽位。要保留 `hold`、独奏或任意区间，直接编辑 v2 作品。

### 校验与播放

`node aicomposer/cli.mjs check <工程>` 报告标称时长、逻辑指令和设备规划问题。Bonus 摘要另列可用组合、已选轮次、过场增量和预计总时长。`compose` 完成后也显示摘要，`play` 在有过场标记时先打印摘要。

`node aicomposer/cli.mjs play <工程> [--timeout <毫秒>] [--url <地址>]` 默认连 `ws://127.0.0.1:9451/host`。起播前核对版本和舞台。默认逐轮检查停滞，显式超时限制整次运行。按运行 ID 等待自然结束，取消、失败、超时、断线或控制器重载均报错。核对角色和收尾用[真机验收](#真机验收)。

### 维护与定位

| 现象 | 排查入口 |
| --- | --- |
| 旧版观察仍出现在当前记录里 | 在 [context.mjs](../aicomposer/review/context.mjs) 核对来源和内容指纹。检查反馈是否误写进了跨修订保留的目标字段 |
| 新增版本后找不到资料 | 核对[版本预设](../packages/shared/src/icons.ts)和同名资料文件。将资料链接到[技能入口](../.agents/skills/aicomposer/SKILL.md)或[版本研究](../.agents/skills/aicomposer/references/versions/study.md)，运行 `npm run test:review` |
| 比较结果与手动数卡片不同 | 从 [project.mjs](../aicomposer/review/project.mjs) 对照 [shared 编译器](../packages/shared/src/cycle-compile.ts) 的展开轮号与继承结果，检查两次导出是否保留了相同的片段 ID |
| 录音低电平与目标静音不一致 | 用 [audio.py](../aicomposer/review/audio.py) 的实际分析起点核对轮头，再查[回读与录音的差异](../.agents/skills/aicomposer/references/music/audio.md#对齐后仍有矛盾) |
| 换装时尾音缩短或播放中断 | 检查[转场检查面板](./editor.md#编排布局)中的提前量和 [play.mjs](../aicomposer/play.mjs) 的运行 ID、超时与结束回执 |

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
| 全空后起音失准或短暂出声 | 在空轮保留一个整轮静音的角色，或让下一轮从可听角色开始。见[舞台操作](./game-control.md#舞台操作) |
| 版本不一致 | 手动进入工程版本，或在编辑器点击切换按钮。切换会清空游戏舞台 |
| 静音一轮的系统耗时偏长 | 对照脚本报告的音频时钟，检查游戏窗口和音频设备。保留游戏测得的循环时长 |
| 时间未知或起播失准 | 检查循环观测与校准来源；清空舞台可能失去音频相位，不能把任意 BPM 当作对齐 |
| 转场检查显示“阻塞” | 定位片段，检查同轮音色是否重复占用，或[换装耗时](./game-control.md#换装时序)是否超过整轮时长 |
| 静音、独奏切换过密 | 按提示核对相邻操作的时间间隔。若实际演奏出现延迟，可拉开区间边界 |

开发排障使用 Bridge 的 `GET /health` 和 `GET /state`。游戏内控制台可通过 `window.__INCREDIBOX_AGENT__.status()` 和 `window.__INCREDIBOX_AGENT__.probe()` 读取舞台状态和结构。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| npm run sim | 构建 Guest、启动 Bridge 和模拟器 |
| npm run dev | Guest watch、Bridge 与 Vite 开发界面 |
| npm run bridge | 单独运行 Bridge |
| npm run build | 构建 Guest 与 Host |
| npm run typecheck | 检查四个包的源码与测试代码类型 |
| npm test | 四包单测、[模块依赖检查](../scripts/architecture.test.mjs)和 Host 保存流程集成测试。保存测试使用真实 Bridge、jsdom、fake-indexeddb 和 `.data/test` 隔离目录 |
| npm run test:steam | 连接已运行的 Steam 游戏验收 |
| `npm run test:project -- <工程路径>` | [真机逐轮验收](#真机验收)，会替换当前舞台 |
| npm run test:e2e | 先运行 `npm run build:guest`。在隔离的 Chrome 或 Edge 模拟舞台核对注入、构建标识、握手和刷新后的探测，关闭页面音频 |
| npm run verify | 依次执行 `typecheck`、`test`、`build`、`test:e2e`。AI 混音测试与 Steam 真机验收单独运行 |
| node aicomposer/cli.mjs --help | [AI 辅助混音](#ai-辅助混音)的复核、编译、校验和播放 |
| npm run test:review | 离线验证技能导航、音色目录、上下文、工程报告与录音分析，需要[录音测量](#录音测量)的依赖 |
