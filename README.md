# wujie-canvas-agent-sync（画布代理与同步）

无界画布（Infinite Canvas）合并版插件：**画布代理执行器 + 画布同步**。版本 **2.0.2**，插件 id 为 `canvas-agent`。

一个插件同时提供：

1. **画布代理执行器**：让助手或外部工具通过网关队列创建生图/图片编辑/视频任务；画布打开项目时由页面内的 overlay 直接创建 loading 节点、实时更新进度、生成完成就地替换为结果节点，并为图片参考/编辑/视频参考自动建立来源节点连线；画布没打开时任务保留，打开任意画布项目后自动补建。
2. **画布双向同步**：本地不同浏览器（DSH 内嵌画布、Firefox、Chrome、Edge 等）各自读写本机 IndexedDB，通过网关共享快照和 Blob 素材库对齐版本，同步画布项目、节点、连线以及图片/视频素材。
3. **工具执行网关**：内置 `wujie_list_models`、`wujie_model_schema`、`wujie_generate_image`、`wujie_edit_image`、`wujie_generate_video`、`wujie_video_status`、`wujie_video_cancel` 的实际执行逻辑，供 DSH 薄桥或任意本地调用方使用。

## 功能说明

### 画布代理执行器

- 任务队列持久化在 `canvas-agent-data/jobs.json` 与 `canvas-agent-data/media/`；画布页面不可用时任务和素材不会丢失。
- 页面 overlay 轮询领取任务（worker 租约 9 秒）：先创建 loading 节点；视频显示阶段/百分比/步数；完成后下载素材并用原生 `host.uploadImage/uploadMedia` 入库，再更新原节点为成功结果；失败/取消显示错误节点。
- 参考图/参考视频来源能映射到已有生成节点时，自动调用 `host.applyOps([{ type: "connect_nodes", ... }])` 建连线；多图结果保留主节点并新增后续节点。
- 画布页面刷新或关闭后，已排队任务等待下一次项目页打开再交付；交付成功后 ack，保留 2 小时后清理已交付任务。

### 边生成边暂停同步（防刷新）

同步器每轮 tick 前先调用 `GET /api/plugins/canvas-agent/active`；只要网关还有未交付、排队或运行中的生成任务，或者本地画布快照里还有 `metadata.agentJobId` 且状态为 `loading/queued/running` 的节点，就暂停全部同步（不推送、不拉取、不触发 `window.location.reload()`）。任务完成并交付后恢复同步，只把最终结果推送一次。生成中节点的 `title/stepProgress/预览字段` 在内容比较中也被忽略，避免进度更新触发对端刷新。

### 画布同步（本地跨浏览器）

- 通过网关保存共享画布快照（`canvas-agent-sync-data/snapshot.json`）和素材 Blob 库（`canvas-agent-sync-data/blobs/`，按 sha256 去重）；每个浏览器只保存本地 IndexedDB 副本，不依赖浏览器之间的 IndexedDB 互通。
- 支持项目/节点/连线及 `image_files`、`media_files` 素材的合并、去重、版本冲突重试；拉取/合并前自动保存备份到 `canvas-agent-sync-data/backups/`。
- 同一浏览器多个标签用 leader 锁选出同步窗口；不同浏览器各自作为独立客户端同步，适合 DSH 内嵌画布和 Firefox/Chrome/Edge 同时使用。
- 拉取远端改动时沿用画布重载机制；生成任务期间不会触发同步重载。

## 安装与启用

1. 将本仓库放到无界画布网关数据目录的 `plugins/canvas-agent/`，即 `<workbench>/comfyui-gateway/data/plugins/canvas-agent/`。
2. 重启网关或在画布「节点插件」页面启用 `canvas-agent`。
3. 刷新本地画布页面（DSH 内嵌画布、Firefox/Chrome/Edge 等）以加载 2.0.x 客户端脚本；插件 id 仍为 `canvas-agent`，页面入口为 `/v1/plugins/canvas-agent/files/index.js`。
4. 如果从旧版升级：旧独立 `canvas-sync` 插件应停用并移出插件目录，避免重复同步；同步数据目录已由旧名迁为 `canvas-agent-sync-data`，网关会继续读取原快照和素材。
5. 画布打开项目后才会创建节点；没有打开项目时生成任务先保存在队列里。

运行环境：无界画布插件引擎 `>=0.24`，网关 `>=0.24`；生图/视频实际执行需要本机网关及 ComfyUI 工作流可用。插件不内置模型，不需要额外 npm 依赖。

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

## 网关接口

工具执行接口（需要无界画布协议同意头，如 `x-canvas-agreement-version`、`x-canvas-agreement-sha256`、`x-canvas-client-id`）：

- `GET /api/plugins/canvas-agent/tools` — 列出 7 个工具名称/描述。
- `POST /api/plugins/canvas-agent/tools/execute` — body `{ tool, args, settings? }`，返回 `{ ok: true, tool, result }`；`settings` 可含 `outputDir`、`workbenchRoot`、`requestTimeoutMs`、`downloadTimeoutMs`、`pollIntervalMs`。

任务队列接口：

- `POST /api/plugins/canvas-agent/jobs`、`GET /api/plugins/canvas-agent/jobs/:id`、`GET .../jobs/by-task/:taskId`
- `POST /api/plugins/canvas-agent/jobs/:id/update`、`PUT .../jobs/:id/media/:index`、`GET .../jobs/:id/media/:index`
- `POST /api/plugins/canvas-agent/poll`、`POST .../jobs/:id/ack`、`POST .../find-nodes-by-files`
- `GET /api/plugins/canvas-agent/active` — 返回未交付/进行中任务数量，供同步暂停判断。

同步接口（合并后仍保留原有 `/api/plugins/canvas-sync/*` 路径以兼容同步客户端与已打开页面）：

- `GET /api/plugins/canvas-sync/state`、`PUT/GET /api/plugins/canvas-sync/blob/:sha`、`POST /api/plugins/canvas-sync/push`、`POST /api/plugins/canvas-sync/backup`

## 文件结构

| 文件 | 说明 |
|---|---|
| `plugin.json` | 插件清单：id `canvas-agent`，名称「画布代理与同步」，版本 2.0.2 |
| `index.js` | 客户端：画布 overlay 执行器 + 合并的同步器（同一入口，`installCanvasSync` 内部作用域） |
| `gateway/index.js` | 网关：任务队列路由、工具执行路由、活跃任务查询、合并的同步路由 |
| `gateway/tool-runtime.js` | 7 个 `wujie_*` 工具的实际执行逻辑（原 DSH 桥接业务逻辑迁移） |

## 外部调用

- DSH 通过本仓库配套的 `dsh-wujie-canvas` 插件薄转发调用本插件工具。
- 其他本地客户端（如 Pi Agent / 脚本）可以直接向 `/api/plugins/canvas-agent/tools/execute` 发送请求；记得从无界画布获取当前协议同意头。后续可在此基础上接入 MCP/HTTP 工具。

## 许可

MIT（见 `LICENSE`）。
