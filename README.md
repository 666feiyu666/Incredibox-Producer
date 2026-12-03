# Incredibox Producer

给 Steam 版《Incredibox》做一套外接的循环片段编排器：在浏览器里「一个片段 = 一轮游戏循环」编曲，经 Chrome DevTools Protocol 把一段运行时注入游戏，跟着游戏自己的音频循环，把 7 个小人的换装、静音、突出/独奏精确踩在循环边界上。不改游戏文件、不装常驻外挂进程。

## 结构

- `packages/shared` — 领域模型、槽位三态、逻辑编译、序列化/迁移
- `packages/guest` — 注入运行时：adapter / audio-clock / transport / composition-runner
- `packages/bridge` — CDP 连接、命令转发、真实输入、静态托管
- `packages/host` — React 编排 UI
- `sim/` — 内置模拟舞台（非官方）；`scripts/` — 开发编排与 e2e

## 文档

- 设计总览：[docs/design.md](docs/design.md)
- 编辑界面：[docs/editor.md](docs/editor.md)
- 游戏控制与演奏：[docs/game-control.md](docs/game-control.md)
- 音乐项目：[docs/music-project.md](docs/music-project.md)
- 启动、使用与排障：[docs/handbook.md](docs/handbook.md)

## 命令

| 命令 | 用途 |
| --- | --- |
| npm run typecheck | 四包类型检查 |
| npm test | vitest 单测 |
| npm run build | 构建 Guest + Host |
| npm run sim | 构建 Guest + 起 Bridge/模拟器 |
| npm run dev | Guest watch + Bridge + Vite |
| npm run test:e2e | 浏览器 + 模拟器端到端 |
| npm run verify | typecheck → test → build → e2e |

游戏原生录制不在产品范围内；出带使用 OBS Studio 等外部工具。
