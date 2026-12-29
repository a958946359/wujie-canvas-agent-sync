# canvas-agent Agent 工具手册

面向 **DSH 以外的 Agent、脚本与其他调用方**。DSH 内置 Agent 由 `dsh-wujie-canvas` 插件的系统提示直接提供同等规则；本文件与网关 `GET /api/plugins/canvas-agent/tools` 的 `guidance` 保持同步。版本基线：**canvas-agent 2.6.1**。

> **范围说明**：本手册的工具通过网关任务队列工作，适合 DSH 外部工具、脚本和其他调用方，也支持画布未打开时先生成、打开后补建节点。无界画布内置创作助手（2.6.0+）在页面内直接调用原生 `host.generateNode`，不经过这里的任务队列。
>
> **部署/升级提示**：2.5.0 起 `gateway/index.js` 对 `tool-runtime.js`、`video-supervisor.js` 使用带 `?rev=` 的静态 ESM 导入，网关入口热重载时会加载对应的运行时版本；`toolkit-adapters.js` 等未带版本查询的模块仍受 Node ESM 缓存影响。若升级后行为仍像旧版，请重启一次无界网关/工作台；画布客户端脚本更新后刷新画布页面。此缓存只影响插件代码版本，不影响画布数据同步与持久化。

## 1. 如何发现与调用

- 发现工具：`GET http://127.0.0.1:<网关端口>/api/plugins/canvas-agent/tools`
  - 返回 `ok`、`plugin`、`schemaVersion`、`documentation`、`guidance`、`tools[]`。
  - 每个工具包含 `name`、`description`、`timeoutMs`、**完整的 `parameters` JSON Schema**；额外声明输出 schema 的工具会带 `outputSchema`。
  - 这是面向调用方主动查询的接口；DSH 使用自己的静态工具声明，不在每次模型调用时请求此接口。
- 执行工具：`POST /api/plugins/canvas-agent/tools/execute`
  - body：`{ "tool": "wujie_xxx", "args": { ... }, "settings": { ... } }`。
  - 执行生成/工具需要三个协议同意头：`x-canvas-agreement-version`、`x-canvas-agreement-sha256`、`x-canvas-client-id`。先 `GET /api/agreement` 读取当前 `version` 与 `sha256`；`clientId` 必须是用户已在无界画布页面点击同意后，本机记录中与当前版本和哈希匹配的客户端 id。DSH 的授权实现会从 `workbenchRoot/comfyui-gateway/data/agreement-consent.json` 的 `clients[]` 里选择 `version`、`sha256` 匹配且 `acceptedAt` 最新的 `clientId`。其他 Agent 应只复用已授权记录，不应伪造同意或自动替用户点击同意；无匹配记录时提示用户先在画布同意协议。只调用 `GET /tools` 发现工具不需要这三个头。
  - 返回 `{ "ok": true, "tool": "...", "result": ... }`；失败返回非 2xx 与 `{ ok:false, error, code? }`，不会伪装成成功。
- 本机网关端口以无界实际配置为准（本仓库测试环境使用 `8294`，其他安装可能不同）；可用网关 `GET /health` 确认服务。

## 2. 公共调用规则（guidance）

1. **模型生成先查再调**：先 `wujie_list_models` 拿 id，再 `wujie_model_schema(model)` 拿参数名/范围/默认值/模式；`params` 只传 schema 支持的键。生成模型 id 不可随意杜撰。
2. **本地输入必须用绝对路径**：图片编辑/四视图/超分/本地处理、视频插帧/超分/取帧等传可访问的本机绝对路径。
3. **LoRA**：`wujie_list_loras(q?)` 返回可用权重文件名；支持的生成/编辑/视频工具可在顶层 `loras` 或 `params.loras` 传最多 10 个 `[{name, strength}]`。
4. **等待与看门狗**：`waitSeconds` 只决定本次调用阻塞多久。异步视频任务返回 `queued/running` 或等待超时后，由网关看门狗继续跟踪、下载并回写进度/最终媒体到画布，**无需再次调用工具就能完成**。`wujie_video_status` 是可选主动查询；`wujie_video_cancel` 按任务 id 取消，终态由看门狗回写任务。
5. **结果与重试**：成功结果包含本地输出路径，并发布为画布 `agent-*` 节点。失败/取消是明确错误；重试请提交新任务，不复用已取消/已结束的任务 id（看门狗内部也拒绝重复终态）。
6. **本地依赖**：`wujie_image_transform` 与 `wujie_video_frame` 需要运行 canvas-agent 的机器同时有 `ffmpeg`、`ffprobe`；`wujie_video_reference_prepare` 只需 `ffmpeg`。缺依赖只让对应本地工具报错且不创建画布任务，其他网关/ComfyUI 工具不受影响。`ffmpeg` 用 `WUJIE_FFMPEG`（如设置）否则 `PATH`；`ffprobe` 依次用 `WUJIE_FFPROBE`、`WUJIE_FFMPEG` 同目录的 `ffprobe(.exe)`、`PATH`。
7. **视频生成模式**：`video-h3-ref2va-novdn` 需要 `mode:"reference"` 并提供参考图/音频/视频，或 `mode:"text"` 纯文生；缺参考素材或显存不足会返回明确错误。首次选择模型先查 `wujie_model_schema`。
8. **视频超分模型**：仅接受网关实际注册为 `upscale` 类的视频工作流。默认 `video-seedvr2-upscale`；`video-relayvsr-2x` 在已注册时可用。其他 id 会返回 `not_upscale_workflow`。画布“放大”的点击界面当前只展示图片工作流；视频超分是 Agent/API 能力。
9. **进度口径**：仅写网关真实返回的 `progress/phase/step/totalSteps`。RIFE 等没有步数的任务可能只有数值进度，不伪造 `0/N→N/N`。

## 3. 工具清单

所有工具通过 `/tools/execute` 调用；完整参数 schema 以 `GET /tools` 返回为准。下表是用途与关键参数摘要。

### 发现类

| 工具 | 用途 | 关键参数 | 返回/说明 |
|---|---|---|---|
| `wujie_list_models` | 列出当前可用图片/视频模型 | `type?: "image"｜"video"`，`includeHidden?: boolean` | `count`、`models[]`：id/type/label/modes/params/description；默认隐藏 draft/helper，主流程用可见模型 |
| `wujie_model_schema` | 查一个模型的参数定义与模式 | `model`（必填，来自 list_models） | `model`、`type`、`label`、`defaultMode`、`modes[]`、`parameterCount`、`parameters[]`（key/label/type/default/min/max/options/optionsTruncated/description） |
| `wujie_list_loras` | 列 ComfyUI LoRA 权重 | `q?: string` 名称子串过滤 | `count`、`loras: string[]` 文件名；用时组成 `{name,strength}` 栈 |

### 图片生成与编辑

| 工具 | 用途 | 关键参数 | 返回/说明 |
|---|---|---|---|
| `wujie_generate_image` | 文生图，同步返回本地图片并写入画布 | `model`、`prompt` 必填；`negative?`、`size?: "WxH"`、`n?:1–15`、`mode?`、`background?`、`quality?`、`params?`、`loras?` | `model`、`seed?`、`count`、`images[{path,bytes,mimeType}]`、`canvasNodesQueued?`、`canvasAgentJob?`。本地 GPU 可能阻塞数分钟；默认超时 16 分钟 |
| `wujie_edit_image` | 对 1–10 张本地参考图做编辑/重绘/扩图/移除，同步返回 | `model`、`prompt`、`images: string[]` 必填；`mode?`（如 qwen21 的 edit/inpaint/outpaint/remove）、`negative?`、`size?`、`n?:1–15`、`params?`、`loras?` | `model`、`mode?`、`count`、`images[]`、`canvasNodesQueued?`、`canvasAgentJob?`；用 `wujie_model_schema` 确认该模型支持的模式 |
| `wujie_image_upscale` | 图片超分 | `image` 必填；`model?` 默认 `image-esrgan-upscale`（快速 RealESRGAN，2x/4x 由 `upscale_model` 决定）；或 `image-seedvr2-upscale`（`params.resolution/seed/dit_model/blocks_to_swap/color_correction`）；`params?`、`prompt?` | `model`、`count`、`images[]`、`canvasAgentJob?`、`canvasNodesQueued?`。只使用当前网关 `/api/upscale/workflows` 可用的图片工作流 |
| `wujie_four_view` | 单角色参考图 → 一张四视图设定图（面部特写/正面/侧面/背面全身） | `image` 必填（单张角色图）；`prompt?` 覆盖默认英文四视图提示；`params?` | `model:"image-krea2-four-view"`、`count`、`images[]`、`canvasAgentJob?`。不适合多角色融合或多参考图网格 |

### 本地图片/视频工具（ffmpeg）

| 工具 | 用途 | 关键参数 | 返回/依赖 |
|---|---|---|---|
| `wujie_image_transform` | 本地图片旋转/裁切/缩放/切分 | `image`、`operation:"rotate"｜"crop"｜"scale"｜"split"` 必填；rotate：`angle` 度数；crop：`x,y,width,height`（0–1 归一化或 >1 像素，默认参数按 schema）；scale：`scale`（0.05–16）或 `width`/`height`，至少给一项；split：`rows`、`cols` 默认 2 | `count`、`images[]`（split 为多张）、`canvasAgentJob?`。输出为 PNG/JPG 存插件输出目录并写画布。需要 ffmpeg+ffprobe |
| `wujie_video_frame` | 截取视频首帧/尾帧/指定时间帧 PNG | `video` 必填；`position?:"first"｜"last"｜"time"` 默认 first；`time?` 秒（position=time 时用） | `images[{path,bytes,...}]`；写画布。需要 ffmpeg+ffprobe |
| `wujie_video_reference_prepare` | 把 2–4 张参考图拼成 2 列网格 PNG，作为多参参考生成的近似准备 | `images: string[]` 必填（2–4 张）；`width?` 默认 768；`height?` 默认 432（每格尺寸） | `grid`、`rows`、`cols`、`images[]`、`canvasAgentJob?`；写入画布。只需 ffmpeg；是本地辅助合成，不是原版多参考推理加速本身 |

### 异步视频

| 工具 | 用途 | 关键参数 | 返回/说明 |
|---|---|---|---|
| `wujie_generate_video` | 向 Wujie 视频模型提交生成任务 | `model`、`prompt` 必填；`mode?`（H3 用 reference/text）、`images?: string[]`（最多 8，顺序重要）、`videos?`（最多 1）、`audios?`（最多 2）、`seconds?`、`size?:"WxH"`、`ratio?`、`resolution_name?`、`params?`、`interpolation?:"off"｜"2x"｜"3x"`、`loras?`、`waitSeconds?` 默认 30、最大 180 | 等待中完成则含 `path/bytes/mimeType`；否则返回 `id/status/progress/phase/step/totalSteps/model/note` 等，后台看门狗接管并自动交付。`mode`/模型参数先用 schema 确认 |
| `wujie_video_interpolate` | RIFE 视频插帧，提升帧率 | `video` 本地路径必填；`multiplier?:"2x"｜"3x"` 默认 2x；`waitSeconds?` 默认 120（0 立即返回） | 返回 `id/status/progress/phase/path?/bytes?/canvasAgentJob?/note?`；超时由看门狗完成并写画布。可能只有数值进度、无步数 |
| `wujie_video_upscale` | 视频超分 | `video` 本地路径必填；`model?` 默认 `video-seedvr2-upscale`，可用 `video-relayvsr-2x`（当网关注册为 upscale 时）；`params?`；`waitSeconds?` 默认 180 | `id/status/progress/phase/path?/bytes?/canvasAgentJob?/note?`；超时/0 由看门狗完成。未注册为 upscale 的模型 id 网关拒绝 `not_upscale_workflow` |
| `wujie_video_status` | 可选地主动查询视频任务状态 | `id` 必填；`waitSeconds?` 0–180 默认 0 | `id/status/progress/phase/step?/totalSteps?/model/error/path?/bytes?/mimeType?/createdAt/completedAt/note?`；完成时下载一次到输出目录。状态 queued/running/cancelling/completed/failed/cancelled |
| `wujie_video_cancel` | 取消排队/运行中的视频任务 | `id` 必填 | 返回任务快照；排队任务立即 cancelled，运行中可能先返回 cancelling 并由 ComfyUI 中断；看门狗随后把终态写回画布任务 |

## 4. 最小调用示例

```bash
BASE=http://127.0.0.1:8294
# 1) 发现工具、参数 schema 与共享规则
curl -s "$BASE/api/plugins/canvas-agent/tools" > tools.json

# 2) 查询模型与参数定义（POST 需要画布协议同意头）
curl -s -X POST "$BASE/api/plugins/canvas-agent/tools/execute" \
  -H 'content-type: application/json' \
  -H "x-canvas-agreement-version: <version>" \
  -H "x-canvas-agreement-sha256: <sha256>" \
  -H "x-canvas-client-id: <clientId>" \
  -d '{"tool":"wujie_model_schema","args":{"model":"image-z-image-turbo"}}'
```

- 异步插帧/超分/视频生成：提交时可用 `waitSeconds:0` 立即拿任务 id；无论是否调用 `wujie_video_status`，看门狗都会继续并自动把结果交付画布。需要自己跟踪时轮询 `/api/plugins/canvas-agent/jobs/<canvasAgentJob>` 或 `wujie_video_status`。
- 画布任务状态/交付可通过 `GET /api/plugins/canvas-agent/active` 查看，`active=0` 表示没有未交付或运行中任务。

## 5. 相关文档

- 仓库与安装说明：[README](../README.md)
- GitHub：https://github.com/a958946359/wujie-canvas-agent-sync
- 魔搭数据集：https://www.modelscope.cn/datasets/a958946359/wujie-canvas-agent-sync
