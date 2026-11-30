> 历史归档（2026-11-30）：以下保留当时的实施记录与后续补记，其中旧章节编号、能力描述、录制相关条目和验证次数不作为当前规格或当前验收结论。当前职责与规则见 [设计总览](../design.md)。

# 实施记录：循环片段编排（design.md M1–M3）

> 本文件是实施阶段的交付记录，不是规格。规格仍然在 [当前设计总览](../design.md)，运行说明在 [当前运行手册](../handbook.md)。
> 记录日期：本轮开发；对应 design.md 的开发计划 M1 / M2 / M3。
> **后续变更（本次）**：游戏原生录制能力已整体移除 —— `record:start/stop`、`mix:start/abort` 协议、Guest 的 `Mixer`、适配层的 `toggleRecord` / REC 选择器、Host 的「一键自动出带」与「整曲录制」全部删除，`CompositionPlayMode` 收敛为 `once | loop | arrange`。出带改用 OBS Studio 等外部录制工具。下文涉及录制的条目保留为历史记录。
> **后续变更（再下一次）**：旧 7×N 网格模式整体移除 —— `LegacyWorkspace` / `Bar` / `Grid` / `Palette` / `useProject`、shared 的 `edits.ts`（网格编辑）与 `REC_RED_LINE_SEC` 删除，Host 收敛为单一入口。v1 领域模型（`CompositionProject` / `compileProject` / `state.ts` / `serialize.ts`）仍是 v2 播放的底层管线，**保留**；旧谱迁移能力也保留，只能从「导入」进入。
> **后续变更（第三次）**：片段槽位改为**三态**（沿用上一轮 / 指定音色 / 撤下），不再要求每张卡片保存完整舞台。要改的行为：`CycleSlot` 增加 `mode`；`emptySlot` 默认 `hold`；新增 `resolveSlotIcon` / `resolveClipIcons`，`evaluateClipAt`、`audibleAt`、`silentTailUnits`、`silentHeadUnits` 接受基准舞台；`setSlotIcon` 换成 `setSlotMode`；`compileComposition` 维护继承链并新增 `precedingContext`（单卡试听先静默推演前面的卡片）；`planExecution` 的尾窗判断传入基准；序列化的 `mode` 为可选字段，旧作品缺省时按 `iconId === null → clear` 推导；旧谱迁移显式写 `clear/set`，不会变成「沿用」。UI 下拉改为三态、卡片摘要区分「指定 / 沿用」，试听按钮说明会先推演前置卡片。

## 1. 本轮完成的范围

| 阶段 | 状态 | 说明 |
| --- | --- | --- |
| M0 真机可执行边界测量 | **未开始** | 需要真实游戏（Steam 版）与前台窗口；本轮只在模拟器上验证 |
| M1 片段领域模型与迁移 | 完成 | v2 类型、校验、求值、编辑、复制、排序、重复展开、严格序列化、旧谱迁移报告 |
| M2 片段编辑与排列 UI | 完成 | 唯一入口是片段编排；旧 7×N 网格视图与网格编辑已移除 |
| M3 编译与模拟器演奏闭环 | 完成（模拟器） | `composition:play/stop`、逻辑编译 + 转场检查、循环试听、整曲演奏、播放头、问题回传 |
| M4 真机可靠执行 | **未开始** | 需要 M0 的测量数据；当前真机能力参数仍是「待确认的兼容默认值」 |
| M5 整体验收与旧入口收口 | 部分 | 默认入口已切换、e2e 覆盖新语义；真机验收与 handbook 更新未做 |

## 2. 新增 / 改动文件

### shared（领域层）

| 文件 | 职责 |
| --- | --- |
| `packages/shared/src/cycle-project.ts`（新增） | v2 类型（`CycleRange` / `CycleSlot` / `FocusRange` / `CycleClip` / `CycleComposition` / `ValidationIssue`）、`CYCLE_UNITS = 1000`、区间规范化、秒↔单位换算、§5.2 `audible` 公式求值、派生值、严格校验 |
| `packages/shared/src/cycle-edits.ts`（新增） | 新建 / 独立复制 / 排序 / 删除 / 重复次数 / 展开重复 / 槽位音色 / 静音区间 / 突出区间等纯编辑函数；全部返回新作品 |
| `packages/shared/src/cycle-compile.ts`（新增） | `expandRepeats`、`compileComposition`（逐轮边界状态 + 差量 + 确定性指令 ID + 快照）、`planToLegacyProject`（兼容旧事件管线）、`planExecution`（转场与真机能力检查） |
| `packages/shared/src/migration.ts`（新增） | `migrateLegacyProject` → `MigrationReport` |
| `packages/shared/src/serialize.ts` | 增加 `serializeComposition` / `parseComposition`（严格、不 clamp、分类返回 legacy / future-version / invalid） |
| `packages/shared/src/icons.ts` | 增加 `iconDisplayLabel`（`Melodies #10` 形式）与 `iconGroupLabel` |
| `packages/shared/src/protocol.ts`、`types.ts` | `composition:play` / `composition:stop`、`issues` 事件、`PlaybackCursor` |
| `packages/shared/test/cycle-*.test.ts`、`migration.test.ts`（新增） | 82 项新单测 |

### guest（游戏内运行时）

| 文件 | 职责 |
| --- | --- |
| `packages/guest/src/composition-runner.ts`（新增） | v2 演奏运行器：编译 + 转场检查 → 有阻塞项则拒绝起播并回传问题；关闭 autoBonus；上报播放头；停止时停录 / 静音受控舞台 / 恢复偏好；runId 隔离 |
| `packages/guest/src/transport.ts` | 循环试听（到末轮回绕并重新派发边界指令）、`setCursorProvider`、`setCompositionMode` |
| `packages/guest/src/agent.ts` | 接线 `composition:play` / `composition:stop`、`issues` 回传 |

### bridge

| 文件 | 职责 |
| --- | --- |
| `packages/bridge/src/server.ts` | 转发 v2 命令；`/state` 增加 `composition` 草稿（仅保存，重连不自动恢复演奏） |
| `packages/bridge/src/hub.ts` | 保存 v2 草稿、转发 `issues` |

### host

| 文件 | 职责 |
| --- | --- |
| `packages/host/src/app/useCycleProject.ts`（新增） | v2 草稿（`ib-composer:project:v2`，v1 键原样保留）、保存中/已保存/保存失败、按手势撤销、迁移待确认时不落盘、导入导出 |
| `packages/host/src/components/Arrangement.tsx`（新增） | 单条卡片序列：拖动排序、repeat 1–64、展开重复、复制、删除、每卡问题标记 |
| `packages/host/src/components/CycleEditor.tsx`（新增） | 七槽位 + 秒/百分比标尺、静音与突出区间的拖拽/缩放/移动、选区数值编辑、0.1s 吸附、单击只选择 |
| `packages/host/src/app/CycleWorkspace.tsx`（新增） | 试听一次 / 循环试听 / 从此片段播放 / 停止、播放头、门控原因、问题与转场面板、时钟校准 |
| `packages/host/src/app/App.tsx` | 应用外壳：Bridge 连接与运行时参数，唯一入口是片段编排 |
| `packages/host/src/app/useBridge.ts` | 接收 `issues` |

### 测试

| 文件 | 说明 |
| --- | --- |
| `scripts/e2e.mjs` | 新增第 5 段「片段编排（v2）」：整曲演奏（10 条断言）、循环试听（3 条） |

## 3. 关键实现决策

0. **槽位三态（第三次变更）**：`hold` / `set` / `clear` 让卡片只描述变化。继承链只与 `mode` 有关、与循环内位置无关，所以解析一次即可复用到整轮；「沿用」与「指定」解析后撞到同一音色属于作者可能没意识到的冲突，静态校验看不到，由 `compileComposition` 在求值后报阻塞错误。单卡试听为保证「试听 = 整曲」，先在编译期静默推演前面的卡片（`precedingContext`），推演不产生指令。
1. **数据源只保留一份**：v2 作品是唯一可写主数据源；历史 v1 JSON（`ib-composer:project:v1`）不再有专属编辑视图，只能通过「导入」触发一次性迁移。
2. **逻辑与设备分离**：`compileComposition` 只回答「应该听到什么」，`planExecution` 回答「当前设备能不能做到」，有阻塞项就拒绝正式播放。
3. **旧管线兼容而非重写**：一个展开循环映射为一个 `bar`、固定 8 拍换算尺度，`u < 1000`；`EQUIP` 仍由旧调度器提前派发。
4. **清空也是队列机制**（本轮实测修正）：真机/模拟器的「清空槽位」要到下一个循环头才生效，所以 `icon → 空位` 的清空指令会在上一轮尾部（`beat = 8`，即 `u = 875`）提前排队，既保证目标循环起点无残留，也不截短上一轮尾部。
5. **突出不编译成原生 SOLO**：第一版用按公式算出的静音掩码，独奏结束后的恢复行为可测试（§5.2 第 7 条）。
6. **边界复位显式化**：每轮 `u=0` 都编译完整期望状态，差量只与「上一轮计划末态」比较；尾部静音留下的 `muted=true` 一定会在下一轮起点生成显式 `unmute`。
7. **音色标识可追溯**：UI 显示 `Melodies #10` 形式；未经核实的 Bass/Bell 名称不再出现在界面上。

## 4. 验证结果

| 命令 | 结果 |
| --- | --- |
| `npm run typecheck` | 四个包通过 |
| `npm test` | 104 项通过 |
| `npm run build` | Guest IIFE + Host 站点构建成功 |
| `npm run test:e2e` | 全部通过（45 项断言），其中 v2 段落 13 项 |
| `npm run verify` | 整链通过（typecheck → 单测 → 构建 → e2e） |

> 说明：中间有一次 e2e 运行时，v1 段落的历史断言「相邻小节起点间隔中位偏差 < 12ms」因本机负载跑到 18.7–29.3ms 而失败（同一会话内另几次为 10.7ms 通过）。该断言度量的是浏览器 `setTimeout` 抖动，与本轮改动无关，最终整链运行通过。

模拟器（单循环 4s）上的 v2 结论：
- A(1) → B(1) → A2(1) 三轮回放共 10 条派生指令，一条不多一条不少；
- B 的第 3 槽位在循环边界换装（提前 1 拍派发），起点静音；
- 4–5s 突出期间其余角色被静音、目标角色解除自身静音；突出结束后按公式恢复，不出现「全部解除」；
- B 尾部静音（6–8s）不会泄漏到下一轮，再播 A 时显式 `unmute`；
- 清空在上一轮尾部提前排队，演奏结束时舞台回到 A 的配置；
- 循环试听每轮重新派发同一轮内容（≥2 次），停止后回到 idle 且播放头清空。

## 5. 尚未支持 / 需要真机确认

1. **M0 真机测量缺失**：`DEFAULT_DEVICE_CAPABILITIES`（最短操作间隔 0.09s、换装准备窗口 0.30s）全部是待确认值，不能当作真机保证。
2. **真机适配层仍是 DOM 兜底**：`icon → 空位` 的队列语义、跨槽位音色搬移、密集静音能否在窗口内完成，都需要真机实测后才能放行。
3. **从片段中间起播的冷启动**：首轮的空位清理依赖「舞台预热 + 快照」，若舞台上残留旧角色且清空要等下一个循环头，第一轮可能仍带着残留（已被 `planExecution` 之外的路径掩盖，M4 需补启动前验证）。
4. **全静音 / 冷启动无循环相位**：仍沿用旧实现的外推/退化行为，没有新增「先建立经验证相位再起播」的流程。
5. **真实输入反馈与取消**：`input:exec` 尚未带 `runId` / `batchId` 与 `input:result` 回执；当前「停止」依赖调度器取消定时器，不是设备级取消。
6. **观测能力**：`observesStage` 在真机仍为 false，`observedStage` 没有实现，错误只能靠 cue 回执与日志判断。
7. **旧 SOLO / 循环内换装**：迁移只给阻塞报告与预览，没有自动改写 UI。
8. **音色名称**：各版本真实音色名未核实，界面只用「分组 + 编号」。

