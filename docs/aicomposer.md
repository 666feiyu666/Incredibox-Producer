# AI 辅助创作（aicomposer）

`aicomposer/` 是一个让 AI（或人）以「简化编排描述」谱曲、并把它编译成标准 `schemaVersion: 2` 作品的命令行工具。它复用 [音乐项目](./music-project.md) 的编译与 [游戏控制](./game-control.md) 的演奏路径，不引入新的作品语义；产物就是普通 `.v2.json`，可用 Host 导入或直接播放。

项目内提供 `.agents/skills/aicomposer` skill，AI 可直接按它调用本流程。

## 命令

入口是 `node aicomposer/cli.mjs`：

| 命令 | 作用 |
| --- | --- |
| `compose <score.json> [-o <out.json>]` | 编排描述 → 作品 JSON（自动校验并补换装静音） |
| `check <composition.json>` | 解析 + 逻辑编译 + 设备执行规划，报告阻塞与提示 |
| `play <composition.json> [--timeout ms]` | 连 Bridge 实机/模拟器整曲播放并回报结果 |

`compose` 缺省输出到 score 同目录的 `<name>.json`；`play` 缺省连 `ws://127.0.0.1:9451/host`。

## 编排描述（score）

JSON 文件，放 `aicomposer/scores/`。AI 只描述「每圈有哪些音色」，不用关心槽位三态、区间、换装窗口。

```json
{
  "title": "Alpha · Two",
  "versionId": "V1_Alpha",
  "durationSec": 5.3333,
  "timingSource": "measured",
  "clips": [
    { "name": "01 · Intro 1", "slots": [null, null, "E4", null, null, null, "V2"], "tailMute": [] },
    { "name": "02 · Intro 2", "slots": [null, "B4", "E4", null, null, null, "V2"], "tailMute": [1, 6] }
  ]
}
```

字段：

- `title` 作品标题；`versionId` 固定游戏版本（如 `V1_Alpha`）。
- `durationSec` 参考循环时长（秒），必填；`timingSource` 为 `measured | manual`，缺省 `manual`。
- `clips` 按顺序排列，每张卡恰好一轮循环；卡片有稳定 `name`，`id` 由工具生成。

`slots` 是长度 7 的数组，第 i 项是槽位 i 在本轮的生效音色：

| 写法 | 含义 |
| --- | --- |
| `null` | 撤下（clear） |
| 数字 `0–19` | 指定 iconId |
| 字符串 `"B1"`–`"V5"` | 指定音色（符号名，见下表） |

符号名是「分组首字母 + 组内序号 1–5」，与 [音色目录](../packages/shared/src/icons.ts) 的分组一致：

| 前缀 | 分组 | iconId |
| --- | --- | --- |
| B | beats | 0–4 |
| E | effects | 5–9 |
| M | melodies | 10–14 |
| V | voices | 15–19 |

`tailMute`（可选）是本圈结尾加静音 `[880,1000)` 的槽位下标列表，用于换装前的静音窗口；不写时由 `compose` 自动补。

每圈显式指定全部 7 个槽位，暂不支持「沿用上一轮（hold）」。

## 自动补换装静音

换音色是队列动作，[游戏控制](./game-control.md) 要求旧音色尾部留出静音窗口，否则设备执行规划会阻塞起播。`compose` 编译后跑设备执行规划，凡是「上一圈某槽位直接换成另一音色、且结尾没有静音」的转场，自动在该槽位补 `[880,1000)` 静音，并在输出里报告补了哪些位置。自动补后仍有阻塞（音色冲突、越界、超轮数等）则不产出文件，报错并定位到片段/槽位。

## 验收

| 场景 | 应有结果 |
| --- | --- |
| 符号名解析 | `B1–B5→0–4`、`E1–E5→5–9`、`M1–M5→10–14`、`V1–V5→15–19` 全覆盖 |
| compose 产出 | 生成合法 `schemaVersion: 2`，`parseComposition` 通过 |
| 自动补静音 | 换音色转场无需手写 `tailMute` 也能得到 `planExecution` 0 阻塞 |
| check | 有阻塞时非零退出码，并定位到片段/槽位/位置 |
| play | 连 Bridge 整曲播放到自然结束，回报 cue 数、迟到、错误 |
| 黄金样例 | 把 34 圈 `alpha_two` 写成 score，`compose` 自动补齐缺失静音，`planExecution` 0 阻塞并跑通 check + play |
