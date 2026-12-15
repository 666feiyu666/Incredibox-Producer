# Incredibox Producer

在工程库选择作品，在编辑器编排 Incredibox 的七个角色，由 Steam 游戏演奏。每个工程使用一个游戏版本，一个片段对应一轮游戏循环。

| 系统 | 功能 | 代码入口 |
| --- | --- | --- |
| [工程库与编辑器](./editor.md) | 工程管理、片段编排、试听和播放控制 | React / Vite Host |
| [音乐项目](./music-project.md) | 槽位、区间、编译、自动保存和文件交换 | shared / useCycleProject |
| [游戏控制与演奏](./game-control.md) | 舞台连接、执行规划、循环时钟、角色操作和状态回读 | Node Bridge / CDP / Guest |

Host 编辑工程草稿。播放时，shared 展开片段并计算每轮的角色状态，Guest 按游戏时钟调度，Bridge 发送真实输入。

## AI 辅助混音

[aicomposer](./aicomposer.md) 根据游戏版本查找音色资料，将单曲目标、工程中的声部变化与实际听辨联系起来。编辑器和命令行共用同一份作品，单曲评价按作品快照独立保存。

## 工程资料

[运行手册](./handbook.md)涵盖启动、命令行接口、实机验收和排障。开发状态与验收记录见[工作文档](./working.md)。
