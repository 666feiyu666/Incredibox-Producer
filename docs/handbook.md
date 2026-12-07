# 运行手册

启动、使用与排障入口。产品边界见 [设计总览](./design.md)。

## 启动

需要 Node.js >= 22.18、npm，以及用于模拟器的 Chrome/Edge，或 Steam 版 Incredibox。

在仓库根目录安装依赖：

```powershell
npm install
```

无游戏时启动模拟器：

```powershell
npm run sim
```

真实游戏：在 Steam 启动选项填入 `--remote-debugging-port=9222`，通过 Steam 启动游戏，再运行：

```powershell
$env:IC_NO_SIM = '1'
npm run dev
```

| 入口 | 地址 |
| --- | --- |
| 开发界面（npm run dev） | http://127.0.0.1:5173/ |
| Bridge 托管界面（需已有 Host 构建） | http://127.0.0.1:9451/ |
| 模拟舞台 | http://127.0.0.1:9451/sim/ |
| 健康状态 | http://127.0.0.1:9451/health |

`npm run sim` 构建 Guest 并启动 Bridge/模拟器；首次使用托管界面前先运行 `npm run build` 生成 Host 静态文件。开发模式由 Vite 提供界面。

作品主库是 Bridge 管理的本地目录，Bridge 启动时会打印实际位置与 `libraryId`。日常作品在仓库根的 `.data\library`；`npm run dev` 用开发库 `.data\dev\library`，`npm run test:e2e` 用验收库 `.data\e2e\library`，三者互不影响、可以同时运行。三份目录都在 `.gitignore` 的 `.data/` 下，开发库与验收库可以直接删掉重建。需要换位置时用绝对路径指定（可以指向仓库内 `.data` 或仓库外独立目录，但不能指向构建产物、源码目录或系统临时目录）：

```powershell
node packages/bridge/src/server.ts --library-dir D:\Incredibox-Library
```

开发入口与托管入口连接同一 Bridge 时读写同一目录；换浏览器不会换库。

## 使用

选择作品版本，创建片段，设置七槽位与效果；试听后复制变体、排序和设置重复，保存或导出 JSON。具体交互见 [编辑界面](./editor.md)，槽位继承和时间规则见 [音乐项目](./music-project.md)。

真机操作保持游戏窗口在前台并进入 mix 界面。检查版本与循环时长，清理遮罩及残留舞台状态后再试听。原生录制不在产品范围内；需要出带时使用 OBS Studio 等外部工具。

## 排障

| 现象 | 优先检查 |
| --- | --- |
| 未连接 | 游戏是否通过 Steam 带调试端口启动；Bridge 是否运行；/health 与 /state |
| 界面打不开 | 开发模式检查 Vite；9451 托管模式检查是否构建 Host |
| 看不到作品 / 项目库不可用 | 核对 `/health` 里的 `library.dir` 与 `libraryId`；另一个 Bridge 是否占用同一目录、目录是否缺清单。旧版本的浏览器数据可以先用导出文件再从界面导入。规则见 [存储与标识](./music-project.md#存储与标识) |
| 换装/静音无反应 | 游戏是否前台、是否有 bonus/菜单遮罩、槽位和图标探测是否正确 |
| 版本不一致 | 使用切版本入口；失败时手动进入目标版本 mix 界面，再探测 |
| 时间未知或起播失准 | 检查循环观测与校准来源；清空舞台可能失去音频相位，不能把任意 BPM 当作对齐 |
| 转场或密集效果被阻塞 | 按问题位置检查音色占用、空槽和尾部静音窗口；设备限制见 [游戏控制](./game-control.md) |

诊断入口保留探测、DOM 选择器画像、手动校准与日志。Bridge 提供 `GET /state`、`GET /screenshot`、`POST /eval`、`POST /input`、`POST /reload` 用于开发排障；项目库接口为 `GET /library`、`POST /library/commit`、`GET /library/recovery`、`POST /library/recovery/restore`、`DELETE /library/recovery/:id`、`GET /library/unreferenced`、`POST /library/cleanup`、`GET /library/manifest-raw`、`POST /library/rebuild`；截图可能将游戏带到前台。游戏内控制台入口为 `window.__INCREDIBOX_AGENT__`，可用 `status()`、`probe()` 检查。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| npm run sim | 构建 Guest、启动 Bridge 和模拟器 |
| npm run dev | Guest watch、Bridge 与 Vite 开发界面 |
| npm run bridge | 单独运行 Bridge |
| npm run build | 构建 Guest 与 Host |
| npm run typecheck | 四个包的类型检查 |
| npm test | 单元测试与 Host 保存流程集成测试（真实 Bridge + jsdom + fake-indexeddb，使用 `.data/test` 隔离目录） |
| npm run test:e2e | 浏览器与模拟器端到端测试 |
| npm run verify | 类型检查、单测、构建及端到端测试 |
| node aicomposer/cli.mjs compose/check/play | AI 辅助创作工具，用法见 [aicomposer](./aicomposer.md) |

真机验收还需记录游戏版本、窗口条件、实际输入与声音结果。
