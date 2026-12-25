# wujie-canvas-agent-sync（画布代理与同步）

无界画布（Infinite Canvas）合并版插件：**画布代理执行器 + 画布同步**。版本 **2.1.4**，插件 id 为 `canvas-agent`。

一个插件同时提供：

1. **画布代理执行器**：让助手或外部工具通过网关队列创建生图/图片编辑/视频任务；画布打开项目时由页面内的 overlay 直接创建 loading 节点、实时更新进度、生成完成就地替换为结果节点，并为图片参考/编辑/视频参考自动建立来源节点连线；画布没打开时任务保留，打开任意画布项目后自动补建。
2. **画布双向同步**：本地不同浏览器（DSH 内嵌画布、Firefox、Chrome、Edge 等）各自读写本机 IndexedDB，通过网关共享快照和 Blob 素材库对齐版本，同步画布项目、节点、连线以及图片/视频素材。
3. **工具执行网关**：内置 15 个 `wujie_*` 工具的实际执行逻辑，供 DSH 薄桥或任意本地调用方使用：
   - 基础生成：`wujie_list_models`、`wujie_model_schema`、`wujie_generate_image`、`wujie_edit_image`、`wujie_generate_video`、`wujie_video_status`、`wujie_video_cancel`
   - 超分与 LoRA：`wujie_image_upscale`、`wujie_video_upscale`、`wujie_list_loras`（生成工具支持 `params.loras` 或顶层 `loras`，最多 10 个）
   - 图片工具包：`wujie_four_view`、`wujie_image_transform`（rotate/crop/scale/split）
   - 视频工具包：`wujie_video_interpolate`、`wujie_video_frame`、`wujie_video_reference_prepare`

## 功能说明

### 画布代理执行器

- 任务队列持久化在 `canvas-agent-data/jobs.json` 与 `canvas-agent-data/media/`；画布页面不可用时任务和素材不会丢失。
- 页面 overlay 轮询领取任务（worker 租约 9 秒）：先创建 loading 节点；视频显示阶段/百分比/步数；完成后下载素材并用原生 `host.uploadImage/uploadMedia` 入库，再更新原节点为成功结果；失败/取消显示错误节点。
- 参考图/参考视频来源能映射到已有生成节点时，自动调用 `host.applyOps([{ type: "connect_nodes", ... }])` 建连线；多图结果保留主节点并新增后续节点。
- 画布页面刷新或关闭后，已排队任务等待下一次项目页打开再交付；交付成功后 ack，保留 2 小时后清理已交付任务。

### 边生成边暂停同步（防刷新）

同步器每轮 tick 前先调用 `GET /api/plugins/canvas-agent/active`；只要网关还有未交付、排队或运行中的生成任务，就暂停全部同步（不推送、不拉取、不触发 `window.location.reload()`）。任务完成并交付后恢复同步，只把最终结果推送一次。2.0.5 起不再因为本地画布残留 loading 节点而暂停，避免另一标签页已交付任务后本地旧 loading 节点把同步永久锁住。2.0.6 起视频任务还带有看门狗心跳：只有仍在负责跟踪该任务的主体的心跳新鲜时，`running` 任务才计入 `active`；失联孤儿不会再无限暂停同步。生成中节点的 `title/stepProgress/预览字段` 在内容比较中也被忽略，避免进度更新触发对端刷新。

### 后台视频任务看门狗（2.0.6）

- `wujie_generate_video`、`wujie_video_interpolate`、`wujie_video_upscale` 提交成功后即把 `taskId` 写入 `jobs.json`。`waitSeconds: 0` 或不传等待超时只表示本次调用不阻塞，**不再表示以后没人管任务**：任务会交给网关后台看门狗继续跟踪。
- 看门狗每 2 秒扫描一次（最多并行轮询 2 个后端任务），通过 `wujie_video_status` 同一个状态/下载/回写链路更新 `progress/phase/step/totalSteps`，完成后自动下载视频、上传为画布媒体，将任务置为 `succeeded / progress=1 / phase=completed`，页面据此把 loading 节点就地替换成结果节点。
- 前台等待（默认或显式 `waitSeconds > 0`）与看门狗通过 `watchOwner` / `heartbeatAt` 交接：前台等待正常轮询时保持心跳，看门狗不会重复抢占；等待超时返回后立即交棒给看门狗；若前台异常消失，心跳超过 8 秒未更新后由看门狗接管。
- 网关任务已不存在（404）时任务以 `failed` + `backend_task_lost` 错误收尾；连续 8 次轮询异常以 `watchdog_unreachable` 收尾；超过 2 小时仍未完成以 `task_timeout` 收尾。终态结果仍由画布 overlay 拉取并显示错误节点，不再留下永久 `running` 与 `active>0`。
- 插件停用/重载会清理旧计时器，重新启用后从 `jobs.json` 恢复 `watchOwner=supervisor` 或待接管的未完成任务，不依赖下一次工具调用。`wujie_video_status` 仍可用于主动查询进度；`wujie_video_cancel` 取消后看门狗会把 `cancelled` 写回画布任务。
- 进度口径：只写网关真实返回的 `progress/phase/steps`。`/v1/videos/:id` 返回的 `steps` 存在时才显示/记录 `step/totalSteps`；像 RIFE 这样网关不提供步数的任务只记录整体数值进度，不伪造 `0/N→N/N`。
- 并发保护：`wujie_generate_image`、`wujie_edit_image`、`wujie_generate_video`、`wujie_image_upscale`、`wujie_four_view`、`wujie_video_interpolate`、`wujie_video_upscale` 这些重工具共用插件网关的 FIFO 并发上限（默认 2 个在途，其余排队，请求取消会移出队列）；状态查询/取消/列表等轻量工具不受限制。看门狗轮询另有独立的并发上限 2。
- 视频超分模型：`wujie_video_upscale` 默认 `video-seedvr2-upscale`，也支持当前网关注册为 `upscale` 类的模型（例如 `video-relayvsr-2x`）。模型必须由网关标记为超分工作流，否则网关会返回 `not_upscale_workflow`；不同安装的注册表可能不同，以当前网关实际可用列表为准。2.0.8 清理了版本说明中的过时模型举例。

### 画布同步（本地跨浏览器）

- 通过网关保存共享画布快照（`canvas-agent-sync-data/snapshot.json`）和素材 Blob 库（`canvas-agent-sync-data/blobs/`，按 sha256 去重）；每个浏览器只保存本地 IndexedDB 副本，不依赖浏览器之间的 IndexedDB 互通。
- 支持项目/节点/连线及 `image_files`、`media_files` 素材的合并、去重、版本冲突重试；拉取/合并前自动保存备份到 `canvas-agent-sync-data/backups/`。
- 同一浏览器多个标签用 leader 锁选出同步窗口；不同浏览器各自作为独立客户端同步，适合 DSH 内嵌画布和 Firefox/Chrome/Edge 同时使用。
- 拉取远端改动时沿用画布重载机制；生成任务期间不会触发同步重载。
- **2.1.4 · 已有数据库自动补建素材仓库**：修复使用全新浏览器配置（尤其是 Kano 内嵌 WebView）时，本地 IndexedDB 已存在但只有 `app_state`、缺少 `image_files` / `media_files` / `image_previews` 时同步一直卡在拉取重试的问题。同步器打开现有数据库后会检查必需的对象仓库，发现缺失就关闭连接、提升数据库版本并只补建缺失仓库，保留已有画布数据；升级最多等待 8 秒，避免被其他旧连接无限阻塞。

## 安装与启用

1. 将本仓库放到无界画布网关数据目录的 `plugins/canvas-agent/`，即 `<workbench>/comfyui-gateway/data/plugins/canvas-agent/`。
2. 重启网关或在画布「节点插件」页面启用 `canvas-agent`。
3. 刷新本地画布页面（DSH 内嵌画布、Firefox/Chrome/Edge 等）以加载 2.0.x 客户端脚本；插件 id 仍为 `canvas-agent`，页面入口为 `/v1/plugins/canvas-agent/files/index.js`。
4. 如果从旧版升级：旧独立 `canvas-sync` 插件应停用并移出插件目录，避免重复同步；同步数据目录已由旧名迁为 `canvas-agent-sync-data`，网关会继续读取原快照和素材。
5. 画布打开项目后才会创建节点；没有打开项目时生成任务先保存在队列里。

> **升级后请重启一次网关/工作台（2.1.2 起的重要说明）**
>
> 为满足市场安全扫描，2.1.2 把 `gateway/index.js → gateway/tool-runtime.js → gateway/toolkit-adapters.js` 的加载改为普通静态 ESM `import`，不再使用带 `?t=时间戳` 的动态导入。静态模块由同一个 Node 网关进程按固定 URL 缓存，因此**安装/更新 `canvas-agent` 后，请重启一次无界网关或整个工作台**，确保 `tool-runtime.js`、`toolkit-adapters.js` 等运行时文件全部加载磁盘上的新版。只重载外层插件入口而不重启进程时，工具运行时代码可能仍是旧缓存（例如版本号已是新版，但参数校验、输出字段或适配器行为仍像旧版）。
>
> 这只影响**插件程序代码的热更新**，不影响**画布数据的同步与保存**：项目、节点、连线、快照、图片/视频素材仍正常写入磁盘快照、浏览器 IndexedDB 和网关素材库，重启后不会因此丢失或回退到旧画布。更新后建议在插件页确认 enabled/版本，再刷新画布页面；若运行时行为与版本说明不一致，以重启网关进程后的结果为准。

运行环境：无界画布插件引擎 `>=0.24`，网关 `>=0.24`；生图/视频实际执行需要本机网关及 ComfyUI 工作流可用。插件不内置模型，不需要额外 npm 依赖。

可选本地依赖（ffmpeg / ffprobe，仅影响下列本地处理工具，不影响插件加载、画布同步与其他工具）：

- `wujie_image_transform`（rotate / crop / scale / split）与 `wujie_video_frame`（截取首帧 / 尾帧 / 指定时间帧）需要运行 canvas-agent 网关的电脑上有 `ffmpeg` 和 `ffprobe`（完整版 ffmpeg 的 `bin` 目录，或系统包管理器安装）。
- `wujie_video_reference_prepare`（多参参考图拼网格）只需要 `ffmpeg`。
- 可执行文件发现顺序：`ffmpeg` 用 `WUJIE_FFMPEG`（如设置）否则 `PATH`；`ffprobe` 用 `WUJIE_FFPROBE`（如设置）→ `WUJIE_FFMPEG` 同目录的 `ffprobe(.exe)`（便携版目录布局）→ `PATH`。`WUJIE_FFPROBE` 与 `WUJIE_FFMPEG` 都只覆盖对应可执行文件路径。
- 缺少依赖时，上述工具会在执行前/执行中直接返回错误（如「未找到 ffmpeg，无法执行本地图像/视频处理」或「读取媒体信息失败」），不会创建画布节点或任务记录，也不会改动原图/原视频；其余工具不依赖本机 ffmpeg（由网关/ComfyUI 侧执行）。

## 数据目录

| 目录 | 内容 |
|---|---|
| `comfyui-gateway/data/canvas-agent-data/jobs.json` | 生成任务队列、状态、进度、结果媒体索引、来源节点、结果文件路径映射 |
| `comfyui-gateway/data/canvas-agent-data/media/` | 交付画布用的结果素材字节 |
| `comfyui-gateway/data/canvas-agent-data/tool-outputs/` | 独立调用工具时的默认输出目录（DSH 可通过 settings 指定其他 outputDir） |
| `comfyui-gateway/data/canvas-agent-sync-data/snapshot.json` | 共享画布快照与 rev |
| `comfyui-gateway/data/canvas-agent-sync-data/blobs/` | 跨浏览器共享的图片/视频素材 Blob（sha256） |
| `comfyui-gateway/data/canvas-agent-sync-data/backups/` | 每次拉取/合并前自动备份 |

升级或回滚前请先备份上述数据目录；不要在不同分支间直接覆盖正在使用的 `snapshot.json`。

**任务与输出保留策略**：网关在每次保存任务状态时清理已交付（`delivered=true`）且交付超过 2 小时的 `jobs.json` 记录及 `media/` 中对应交付副本（`DELIVERED_KEEP_MS=2h`）；未交付/运行中任务不会按时间删除，由看门狗继续跟踪。`tool-outputs/` 及用户指定 `outputDir` 里的本地结果文件、以及画布已插入的 Blob 不会被该清理删除，需要时由用户/运维按磁盘情况自行归档清理。备份目录由网关按自身策略滚动清理。

## 网关接口

工具执行接口（需要无界画布协议同意头，如 `x-canvas-agreement-version`、`x-canvas-agreement-sha256`、`x-canvas-client-id`）：

- `GET /api/plugins/canvas-agent/tools` — 列出 15 个工具，除名称/描述/`timeoutMs` 外返回每个工具的完整 `parameters` JSON Schema、可用时的 `outputSchema`，以及顶层 `guidance` 公共调用规则（等待/看门狗、结果回写、LoRA、ffmpeg 依赖、模型模式/超分限制）；面向 DSH 之外 Agent 的手册见 [`docs/AGENT_TOOLS.md`](docs/AGENT_TOOLS.md)。
- `POST /api/plugins/canvas-agent/tools/execute` — body `{ tool, args, settings? }`，返回 `{ ok: true, tool, result }`；`settings` 可含 `outputDir`、`workbenchRoot`、`requestTimeoutMs`、`downloadTimeoutMs`、`pollIntervalMs`。

任务队列接口：

- `POST /api/plugins/canvas-agent/jobs`、`GET /api/plugins/canvas-agent/jobs/:id`、`GET .../jobs/by-task/:taskId`
- `POST /api/plugins/canvas-agent/jobs/:id/update`、`PUT .../jobs/:id/media/:index`、`GET .../jobs/:id/media/:index`
- `POST /api/plugins/canvas-agent/poll`、`POST .../jobs/:id/ack`、`POST .../find-nodes-by-files`
- `GET /api/plugins/canvas-agent/active` — 返回仍有效（终端待交付，或运行中且心跳新鲜）的任务数量与列表，供同步暂停判断；同时附带 `supervisor` 看门狗运行状态（接管/完成/失败/超时/失联计数、在途轮询数与各任务状态）。任务 `publicJob` 新增 `heartbeatAt`、`watchOwner`、`watchdogPending` 诊断字段，旧客户端可忽略。

同步接口（合并后仍保留原有 `/api/plugins/canvas-sync/*` 路径以兼容同步客户端与已打开页面）：

- `GET /api/plugins/canvas-sync/state`、`PUT/GET /api/plugins/canvas-sync/blob/:sha`、`POST /api/plugins/canvas-sync/push`、`POST /api/plugins/canvas-sync/backup`

## 文件结构

| 文件 | 说明 |
|---|---|
| `plugin.json` | 插件清单：id `canvas-agent`，名称「画布代理与同步」，版本 2.1.4 |
| `index.js` | 客户端：画布 overlay 执行器 + 合并的同步器（同一入口，`installCanvasSync` 内部作用域） |
| `gateway/index.js` | 网关：任务队列路由、工具执行路由（含重工具并发上限）、活跃任务查询、看门狗接线、合并的同步路由 |
| `gateway/video-supervisor.js` | 视频后台看门狗：接管/恢复/心跳存活判定、404/连续异常/超时收尾、并发限制与 `/active` 存活判定 |
| `gateway/tool-runtime.js` | 基础 7 个 `wujie_*` 工具的实际执行逻辑（原 DSH 桥接业务逻辑迁移） |
| `gateway/toolkit-adapters.js` | 超分、图片/视频便捷工具包、LoRA 等 8 个适配工具的实现 |
| `tests/video-supervisor.test.mjs` | 看门狗与并发器单元测试（不随投稿包分发） |
| `tests/tools-contract.test.mjs` | 15 个工具的公开契约、LoRA/输出 schema、ffprobe 发现顺序及纯静态 ESM 导入守卫（`node --test tests/*.test.mjs`；不随投稿包分发） |
| `docs/AGENT_TOOLS.md` | 面向 DSH 之外 Agent/脚本的工具手册：发现调用、公共 guidance、15 个工具参数/返回/依赖与示例（不随投稿包分发，同步到魔搭数据集） |

## 外部调用

- DSH 通过本仓库配套的 `dsh-wujie-canvas` 插件薄转发调用本插件工具。
- 其他本地客户端（如 Pi Agent / 脚本）可以先 `GET /api/plugins/canvas-agent/tools` 读取 `guidance` 与各工具 `parameters` schema（手册见 [`docs/AGENT_TOOLS.md`](docs/AGENT_TOOLS.md)），再向 `/api/plugins/canvas-agent/tools/execute` 发送请求；记得从无界画布获取当前协议同意头。后续可在此基础上接入 MCP/HTTP 工具。

## 权限与数据访问声明

按无界画布投稿 skill 的清单约定填写：

- `permissions.network: ["gateway"]`：只访问本机无界画布网关（工具执行通过 `http://127.0.0.1:<网关端口>` 的网关接口，由网关再调用本机 ComfyUI/工作流）；不访问外部网络，不直连 ComfyUI，不包含任何 API Key/token。
- `permissions.secrets: "none"`：不读取、保存或回传密钥。
- `permissions.storage: "plugin"` / `permissions.fs: "plugin"`：网关只为插件自身写入队列、素材、共享快照、Blob 和备份；落点在网关 `data/canvas-agent-data` 与 `data/canvas-agent-sync-data`，不在插件安装目录内，不改用户其他文件。停用/卸载保留这些数据以便重新启用后恢复。
- `defaultEnabled: false`：按投稿指引第三方插件默认禁用；首次发现后是否启用由用户在插件页决定（本机手动启用状态不受影响）。
- `contributes.canvasOverlays: ["canvas-agent-host"]`：客户端通过 `ctx.canvas.canvasOverlays.register` 注册的 overlay id；`contributes.routes` 列出实际挂载的 `/api/plugins/canvas-agent/*` 和兼容保留的 `/api/plugins/canvas-sync/*` 路由前缀（仅声明，实际挂载由网关入口 `apply` 完成）。
- **官方检查器 WARNING（共 16 条，均不是运行时错误，无 ERROR）**：
  - 14 条来自浏览器本地存储：客户端必须直接使用浏览器的 `localStorage`（同步版本标记、标签页 leader 锁、客户端 id）、`sessionStorage`（agent worker id）和画布同源 IndexedDB（读取/写回 `canvas_store`、`image_files`、`media_files`）才能同步现有画布数据；这些是画布原生数据格式所需，无法用 `ctx.canvas.storage` 的插件键值存储替代。
  - 2 条来自 `gateway/tool-runtime.js` 的 `process.env.WUJIE_FFMPEG`、`process.env.WUJIE_FFPROBE` 读取（`reads process.env; use host services`）：仅用于可选覆盖本地 `ffmpeg`/`ffprobe` 可执行文件路径，不读取、不保存任何 API Key/token/密钥。
- 画布页面内的生成节点只通过宿主公开的 `ctx.canvas.canvasOverlays`、原生节点 `host.addNode/updateNode/updateMetadata/uploadImage/uploadMedia/applyOps` API 写入；不使用宿主私有包或 `@/` 导入，不修改宿主核心文件。

## 许可

MIT（见 `LICENSE`）。
