# Incredibox Producer

在工程库选择作品，在编辑器编排 Incredibox 的七个角色，由 Steam 游戏演奏。每个工程使用一个游戏版本，一个片段对应一轮游戏循环。

| 系统 | 功能 | 代码入口 |
| --- | --- | --- |
| [工程库与编辑器](./editor.md) | 工程管理、片段编排、试听和播放控制 | React / Vite Host |
| [音乐项目](./music-project.md) | 槽位、区间、编译、自动保存和文件交换 | shared / useCycleProject |
| [游戏控制与演奏](./game-control.md) | 舞台连接、执行规划、循环时钟、角色操作和状态回读 | Node Bridge / CDP / Guest |

Host 编辑工程草稿。播放时，shared 展开片段并计算每轮的角色状态，Guest 按游戏时钟调度，Bridge 发送真实输入。

## 代码边界

| 入口 | 负责的工作 | 内部分工 |
| --- | --- | --- |
| [shared](../packages/shared/src/index.ts) | 为 Host、Guest、Bridge 和 CLI 提供同一套作品与消息类型 | 作品模型、时间区间、舞台求值和校验各自独立。逻辑编译给出每轮目标，执行规划按设备估算时序 |
| [Host 工程会话](../packages/host/src/app/useCycleProject.ts) | 向界面提供当前工程、保存状态和编辑操作 | 历史记录、草稿比对、导入导出与工程操作复用同一份会话状态，保存由同一个队列协调 |
| [Bridge 文件存储](../packages/bridge/src/library-files.ts) | 打开工程库并维护单写入会话 | 清单和版本文件、目录锁、提交、恢复和清理共用相同的路径与写入规则 |
| [Bridge 游戏连接](../packages/bridge/src/cdp.ts) | 管理 CDP 会话、注入和重连 | [目标选择](../packages/bridge/src/cdp/targets.ts)限定游戏页面范围，[输入队列](../packages/bridge/src/cdp/input-queue.ts)按顺序执行手势并取消过期操作 |
| [Guest 播放调度](../packages/guest/src/transport.ts) | 协调起播、推进、暂停派发和收尾 | 时钟推算、舞台操作和定时派发各自维护所需状态，游戏操作经适配器执行 |

Host、Bridge 和 Guest 通过 `@ic/shared` 的公共入口共享协议。Host 和 Guest 各自通过 Bridge 通信。跨进程的请求和回执见[控制协议](../packages/shared/src/protocol.ts)和[工程库协议](../packages/shared/src/library-protocol.ts)。

## AI 辅助混音

[aicomposer](./aicomposer.md) 根据游戏版本查找音色资料，将单曲目标、工程中的声部变化与实际听辨联系起来。编辑器和命令行共用同一份作品，单曲评价按作品快照独立保存。

## 工程资料

[运行手册](./handbook.md)涵盖启动、命令行接口、实机验收和排障。开发状态与验收记录见[工作文档](./working.md)。
