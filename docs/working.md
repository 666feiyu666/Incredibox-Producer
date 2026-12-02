# 工作文档

> 这里记录待实现与开发中的事项。设计文档只描述设计本身，不管理实现状态；每一项都指向对应的设计位置，实现完成后从这里移除。

## 待实现

| 条目 | 设计位置 | 要做什么 |
| --- | --- | --- |
| 跨槽搬移 | [游戏控制](./game-control.md)「操控面 / 时钟与设备规划」 | `planExecution` 直接阻塞；改为编排“先释放旧槽、再装载新槽”的 clear+equip 序列，用窗口检查替代阻塞 |
| 项目库 | [音乐项目](./music-project.md)「项目管理与项目库」 | `useCycleProject` 仍是单作品；实现 `ib-composer:library:v1`、项目列表 UI、新建/打开/重命名/删除/排序，以及旧单键迁移 |
| 独奏（原生 SOLO） | [音乐项目](./music-project.md)「时间与效果」 | 仅定义了语义；补 `soloRanges` 数据模型、编译输出 `setSolo`、编辑器独奏工具 |
| 七态状态流 | [游戏控制](./game-control.md)「播放生命周期」 | `Transport` 仅有 idle / arming / playing；补齐 validating / preparing / waitingBoundary / stopping / error |
| 输入回执与舞台观测 | [游戏控制](./game-control.md)「协议与执行反馈」 | `input:exec` 无 runId/batchId；补 `input:result` 回执、desiredStage / commandedStage / observedStage |
