# 工作文档

> 这里记录待实现与开发中的事项。设计文档只描述设计本身，不管理实现状态；每一项都指向对应的设计位置，实现完成后从这里移除。

## 待实现

### 保存流程的真实浏览器验收

验收标准见 [项目库关键验收](./music-project.md#关键验收)，界面反馈见 [保存、恢复与导入反馈](./editor.md#保存恢复与导入反馈)。库层已有回归测试：`packages/shared/test/library-store.test.ts` 用内存存储与错误注入覆盖读取结果区分、修订冲突、原文保护、空库提交、自动快照与显式恢复点。以下场景仍只有代码路径，没有自动化覆盖：

| 场景 | 代码入口 | 缺的验收 |
| --- | --- | --- |
| 刷新、后台切换与关闭时的补写 | [useCycleProject.ts](../packages/host/src/app/useCycleProject.ts) | 真实浏览器里 `pagehide` / `visibilitychange` 是否在退出前提交最后一次编辑；写入失败后重开能否从恢复点找回 |
| 空库刷新与删除最后一个项目 | [useCycleProject.ts](../packages/host/src/app/useCycleProject.ts)、[CycleWorkspace.tsx](../packages/host/src/app/CycleWorkspace.tsx) | 删除到空库后刷新仍为空库、界面只留新建/导入入口、没有孤立草稿 |
| 双页面冲突 | [useCycleProject.ts](../packages/host/src/app/useCycleProject.ts) | 两个真实页面先后新增与编辑；旧页面进入冲突后导出草稿、合入最新库、放弃本地变更三条路径 |
| 整库导入与恢复点 | [useCycleProject.ts](../packages/host/src/app/useCycleProject.ts)、[ProjectStatus.tsx](../packages/host/src/components/ProjectStatus.tsx) | 预览 → 确认 → 提交成功后切换的完整回路；取消、含非法项目、写入失败、恢复点建立失败时原库不变 |
| Host Hook 自身的回归测试 | [useCycleProject.ts](../packages/host/src/app/useCycleProject.ts) | 仓库尚未引入 jsdom / @testing-library，保存状态机只能手工验证；补测试前需先定 Host 测试环境依赖 |

补充说明：

- 项目库读取是同步的（`localStorage`），界面不会出现「读取中」窗口；改为异步介质后需要补该状态（见下）。
- 独占写入使用浏览器 Web Locks；不支持 `navigator.locks` 的环境退化为同步提交，只靠修订号检查，双页面覆盖的风险高于支持 Web Locks 的浏览器。
- 测试必须使用隔离数据，不能接触用户真实项目库。

### 本地项目库目录接入 Host

设计见 [本地项目库目录](./music-project.md#本地项目库目录)、[文件提交与启动恢复](./music-project.md#文件提交与启动恢复)、[离线草稿与重连](./music-project.md#离线草稿与重连)、[旧浏览器项目库迁移](./music-project.md#旧浏览器项目库迁移)。

Bridge 侧已完成：目录配置与校验（`--library-dir` / `IC_LIBRARY_DIR` / `<home>/Incredibox-Producer/library`）、清单与不可变作品版本、写锁、原子提交、冲突与幂等回执、恢复点、未引用版本清理、HTTP 接口 `/library*`、`library` 变更广播、启动校验与退出释放锁，测试在 `packages/bridge/test/library-files.test.ts` 与 `config.test.ts`。

Host 仍以浏览器 `localStorage` 为主库，所以下面按顺序继续。第 3 步的 Bridge 侧接口已完成，剩余的是页面接线：

| 顺序 | 实现任务 | 代码边界与设计位置 |
| --- | --- | --- |
| 3 | 页面接线：Host 读取/提交改为调用 `/library*`，Vite 转发项目库请求，消费 `library` 广播，所有入口（读取、保存、导入导出、删除、恢复）改用目录回执 | [server.ts](../packages/bridge/src/server.ts)、[useCycleProject.ts](../packages/host/src/app/useCycleProject.ts)、[vite.config.ts](../packages/host/vite.config.ts)；[存储与标识](./music-project.md#存储与标识) |
| 4 | 保存接口改异步并保留领域校验；增加 IndexedDB 草稿、加载状态、目录回执与重连冲突处理 | [library-store.ts](../packages/shared/src/library-store.ts) 的旧库读取能力保留供迁移；[离线草稿与重连](./music-project.md#离线草稿与重连) |
| 5 | 旧来源迁移预览、原文包（`imports/<migrationId>/source.json`）、幂等回执与冲突映射；验证后保留浏览器旧数据 | [旧浏览器项目库迁移](./music-project.md#旧浏览器项目库迁移) |
| 6 | 目录与浏览器全流程验收，再切换默认主库路径 | [项目库关键验收](./music-project.md#关键验收)：隔离临时目录覆盖首次初始化、空库、部分写入、重启后读取/导出、双页面/双进程、重复迁移、磁盘失败及恢复点清理 |

尚未实现的相关入口（现有设计里已有，代码未做）：读取失败后的「放弃原数据并重建空库」在文件主库里还没有对应接口；未引用版本清理只提供接口，界面没有入口；`imports/` 原文包尚未写入。接入 Host 时这些一起补，测试不得使用用户实际根目录。

实现期间保留上节浏览器验收事项；迁移到文件主库后，同等场景转为 Bridge 提交与草稿恢复验收。
