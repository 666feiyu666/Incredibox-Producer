---
name: aicomposer
description: "在 Incredibox Producer 中研究游戏版本、音色和 Bonus，听辨与比较已有混音，管理单曲上下文，检查重复、Solo、轮内静音和换装，剪混用户提供的片段，编译已有 score 或验收 Bridge 演奏。"
---

# aicomposer

本项目优先评价**耐听度和技巧丰富度**。主题能被感知即可，具体任务的审美偏好优先。以实际听辨为基础，用音乐理论解释差异，用 Incredibox 的操作和时序核对原因。不要将技巧次数、音色数量、峰值或运行成功率换算成审美分数。

## 从用户的问题开始

| 输入或问题 | 先读 | 需要进一步判断时 |
| --- | --- | --- |
| 录音、两版听感、耐听度 | [听辨与评价](references/music/listening.md) | [音乐知识](references/music/fundamentals.md)解释原因，[录音分析](references/music/audio.md)定位信号 |
| 音色、玩家昵称、Bonus | 指定版本的目录，如 [V1 Alpha](references/versions/V1_Alpha.md) | [版本研究](references/versions/study.md)核对来源与适用条件 |
| 单曲目标和上次反馈 | [工作记录](references/project/context.md) | 查同一首作品的历史快照 |
| 轮内交替、Solo、剪辑、演奏 | [工程操作](references/project/operations.md) | [运行手册](../../../docs/handbook.md#ai-辅助混音)查命令与报告字段 |

只加载与问题有关的资料。独立研究版本时跳过单曲。听感比较时先听可用录音并记下印象，再查片段名、图标和工程窗口。只有工程时给出能定位的结构发现和回听问题。

## 复核已有工程

在仓库根目录运行 `node aicomposer/cli.mjs review <工程.json>`。已有单曲记录时加 `--notes <记录.json>`。根据问题选择后续动作。

1. 从 `context.brief` 区分用户目标和制作人假设。查看 `context.current` 的本版观察。只有追溯旧版时才打开完整历史。
2. 查音色时跟随 `context.reference`。它指向当前版本的完整目录。值为 `null` 时保留图标编号，按版本研究流程补证据。指定文件限定编辑目标，实际提供的素材限定剪混范围。
3. 从 `project` 摘要选出有意义的对照。用 `--cycles` 查看具体窗口，修改前后用 `--compare` 检查差异。分开核对逻辑状态、设备回读、录音信号和实际听感。

## 交付

回答最重要的问题，给出可复核位置与判断依据。保留作品原有语言和名称。讨论或研究时保持原文件不变。剪辑仅使用已有片段，缺失的声音不凭名称补写。改后核对继承、重复、换装和阻塞，有对应实测才报告播放或听感结果。交接时将单曲取舍保存在工作记录中。
