---
name: aicomposer
description: "在 Incredibox Producer 项目里用 aicomposer 谱曲：把每圈音色写成 score，再跑 compose/check/play；先读 docs/aicomposer.md 了解格式"
---

# aicomposer —— AI 辅助创作

用户要给 Steam Incredibox 写一段「每圈什么音色」的循环编排（类似 `compositions/alpha_two.json` 那种表）时，走这个流程，不要手写临时脚本。

## 先读设计

`docs/aicomposer.md` 是唯一规则来源：score 字段、符号名映射、自动补静音、验收标准都在那里。本 skill 只是操作摘要。

## 流程

1. **写 score**：`aicomposer/scores/<name>.score.json`
   - 每圈一张卡，`slots` 长度 7；元素是 `null`（撤下）、数字 `0-19`，或符号名 `"B1"`–`"V5"`。
   - 符号名 = 分组首字母 + 组内序号：B=beats(0-4)、E=effects(5-9)、M=melodies(10-14)、V=voices(15-19)。
   - `durationSec` 填实测循环时长（V1 Alpha 实测 5.3333s；不确定时用 Bridge `/health` 的 `loopDuration` 确认）。
   - **不要手写 `tailMute`**：换音色需要的尾部静音由 `compose` 自动补；只有用户明确要求某槽位结尾淡出时才写。
2. **生成**：`node aicomposer/cli.mjs compose <score> -o compositions/<name>.json`
   - 看输出应为「0 阻塞」，并列出自动补了哪些静音。
3. **校验**：`node aicomposer/cli.mjs check <composition>` → 应「✓ 无阻塞」，退出码 0。
4. **播放**：`node aicomposer/cli.mjs play <composition> --timeout <ms>`
   - 需要 Bridge 在跑（`npm run bridge`，或游戏带 `--remote-debugging-port=9222`）。
   - **串行等待**：播放期间不要并行跑其他命令——抢 CPU 会让游戏掉帧、lateMs 变大甚至超时。
   - 34 圈约 181s，timeout 给 320000 以上。
   - 成功标志：`✓ 播放完成：N 条 cue，迟到 0，错误 0`。

## 失败排查

- `compose` 报阻塞：按 issue 的片段/槽位定位，常见是同一圈重复 iconId、iconId 越界、总轮数超限。
- `play` 连不上：Bridge 没起或游戏没带调试端口；先 `curl http://127.0.0.1:9451/health`。
- 播放迟到/超时：多半是并行操作抢 CPU，改串行并放宽 timeout 重跑。

## 产物去向

score 放 `aicomposer/scores/`，生成的作品放 `compositions/`，两者都进仓库。
