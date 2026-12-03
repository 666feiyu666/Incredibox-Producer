# Incredibox Producer — Agent 工作规范

外接 Steam《Incredibox》的循环片段编排器：浏览器里“一个片段 = 一轮游戏循环”编曲，经 CDP 注入 Guest 驱动游戏演奏。React/Vite Host + Node Bridge + 注入式 Guest + shared 领域层。

## Project

- 四个包：`packages/shared`（领域模型、槽位三态、逻辑编译、序列化/迁移）、`packages/guest`（注入运行时：adapter / audio-clock / transport / composition-runner）、`packages/bridge`（CDP 连接、命令转发、真实输入、静态托管）、`packages/host`（React 编排 UI）。
- `sim/` 内置模拟舞台（非官方）；`scripts/` 开发编排与 e2e；`aicomposer/` AI 辅助创作 CLI（compose / check / play），把简化编排描述编译成 schemaVersion 2 作品。
- 作品唯一数据源是 `CycleComposition`（schemaVersion 2）；播放状态、编译结果、设备延迟都不写进作品。

## Commands

- `npm run typecheck` — 四包 tsc 类型检查
- `npm test` — vitest 单测（shared）
- `npm run build` — 构建 Guest + Host
- `npm run sim` — 构建 Guest + 起 Bridge/模拟器
- `npm run dev` — Guest watch + Bridge + Vite
- `npm run test:e2e` — 浏览器 + 模拟器端到端
- `npm run verify` — typecheck → test → build → e2e

## Architecture

- Host 只编辑作品草稿，不直接发控制指令；播放走 v2 的 `composition:play` / `composition:stop`。
- shared 分两步：`compileComposition` 回答“应该听到什么”，`planExecution` 回答“设备能否做到”，两者不合并。
- Guest 用游戏 AudioContext 循环观测作时钟；EQUIP/CLEAR 是队列（下一个循环头生效），MUTE/SOLO 是即时；换装提前 1 拍派发，起播先舞台预热。
- 真机输入必须走 Bridge 的 CDP 真实手势（游戏不认 JS 合成事件）。

## Conventions

- 文档只在 `docs/` 维护：`design.md` 总览、`editor.md` / `game-control.md` / `music-project.md` 三核心、`handbook.md` 运行手册、`working.md` 待实现。每条规则只在所属文档写一次，其余引用。
- 设计文档只描述功能与设计，不写“未实现 / 不代表 / 待验证”等防御或解释性说明；实现状态只记在 `docs/working.md`。
- 术语：一个片段 = 一轮游戏循环，“循环”≠音乐理论“小节”；槽位三态 `hold` / `set` / `clear`；区间半开 `[start, end)`，单位 0–1000。
- 改 shared 逻辑（cycle-*）后跑 `npm run typecheck && npm test`；改文档后跑 `git diff --check`。

## 分工（模型角色）

- **flash**：主要开发——实现功能、写代码、跑测试，处理常规 bug。
- **pro**：负责文档（`docs/` 的设计与开发文档的撰写、维护），以及 flash 无法解决的代码排查（debugging）、疑难修复。
- 约定：
  - 常规开发（新功能、常规改动）交给 flash；pro 不直接实现功能，先写文档/规范，把实现需求与验收标准写清楚供 flash 接手。
  - flash 遇到解决不了的问题（疑难 bug、架构疑难）时转交 pro 排查修复；pro 修复后把结论与教训写回文档。

## Notes

（空）
