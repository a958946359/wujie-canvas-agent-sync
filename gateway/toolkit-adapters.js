/**
 * Adapters for Wujie Canvas official toolkit capabilities:
 * - workflow-upscale (image/video super resolution)
 * - image-toolkit (four-view, crop, split, pixel upscale, rotate)
 * - video-toolkit (interpolation, video upscale, frame extraction, reference grid)
 * - comfyui-lora (LoRA listing and params.loras pass-through)
 *
 * All heavy work is delegated to the local Wujie gateway or local ffmpeg;
 * results are published back to the canvas through the canvas-agent job queue.
 */

import { mkdir, stat, writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

const describeImage = async (file) => ({
  path: file,
  mimeType: file.toLowerCase().endsWith('.jpg') || file.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : 'image/png',
  bytes: (await stat(file)).size,
})

const jsonRender = (value) => ({
  content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
})

// Machine-readable result contracts for tools implemented in this module.
// Properties are intentionally permissive where upstream adapters add extra
// metadata, while the fields external agents rely on are declared explicitly.
const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] }
const imageFileSchema = {
  type: 'object',
  properties: {
    path: { type: 'string' },
    mimeType: { type: 'string' },
    bytes: { type: 'integer' },
  },
  required: ['path'],
}
const imageListProperties = {
  count: { type: 'integer' },
  images: { type: 'array', items: imageFileSchema },
}
const publishProperties = {
  canvasAgentJob: nullableString,
  canvasNodesQueued: { type: 'integer' },
}
const publishedImageOutput = (properties, required) => ({
  type: 'object',
  properties: { ...properties, ...publishProperties },
  required,
})
const asyncVideoOutput = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    status: { type: 'string' },
    progress: { type: 'number' },
    phase: nullableString,
    step: { type: ['number', 'null'] },
    totalSteps: { type: ['number', 'null'] },
    model: { type: 'string' },
    error: nullableString,
    path: { type: 'string' },
    bytes: { type: 'integer' },
    mimeType: { type: 'string' },
    createdAt: { type: 'string' },
    completedAt: { type: 'string' },
    note: { type: 'string' },
    canvasAgentJob: nullableString,
    taskId: { type: 'string' },
    params: { type: 'object' },
    sourcePaths: { type: 'array', items: { type: 'string' } },
  },
  required: ['id', 'status'],
}

const numberArg = (value, field, { min = -Infinity, max = Infinity, fallback = undefined } = {}) => {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < min || number > max) {
    throw new Error(`参数 \`${field}\` 必须是 ${min}–${max} 之间的数字`)
  }
  return number
}

const clamp01 = (value, field) => numberArg(value, field, { min: 0, max: 1 })

const cleanText = (value, max = 120) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)

export function registerToolkitAdapters(ctx) {
  const {
    register, settings,
    textArg, integerArg, objectArg, sizeArg, waitSecondsArg,
    localFilesArg, addFileToForm, downloadResult, saveImagePayload,
    saveVideoContent, waitForVideo, snapshotOf, VIDEO_TERMINAL,
    requestJson, fetchOrThrow, consentHeaders, resolveGateway, trimmedBase,
    agentCreate, agentUpdate, agentFindNodeIdsForFiles, agentPublishImages,
    agentUploadMedia, syncVideoJobSnapshot, agentJobTitle, queueCanvasImages,
    runFfmpeg, probeMedia, FOUR_VIEW_PROMPT,
  } = ctx

  const publishLocalImages = async (base, headers, jobId, images) => {
    if (!jobId) return { canvasAgentJob: null, canvasNodesQueued: await queueCanvasImages(images) }
    const live = await agentPublishImages(base, settings, headers, jobId, images)
    if (!live) return { canvasAgentJob: null, canvasNodesQueued: await queueCanvasImages(images) }
    await agentUpdate(base, headers, jobId, {
      resultFiles: images.map((image) => image.path),
    })
    return { canvasAgentJob: jobId, canvasNodesQueued: 0 }
  }

  const createJob = async (base, headers, payload, signal) => {
    const sourceNodeIds = await agentFindNodeIdsForFiles(base, headers, payload.sourcePaths || [])
    return await agentCreate(base, headers, {
      kind: payload.kind,
      title: payload.title,
      prompt: payload.prompt || '',
      model: payload.model || '',
      mode: payload.mode || '',
      params: payload.params || {},
      sourceNodeIds,
      expectedCount: payload.expectedCount || 1,
    }, signal)
  }

  const runAsyncVideo = async ({
    base, headers, endpoint, form, title, prompt, model, params, sourcePaths, waitSeconds, signal, extra = {},
  }) => {
    const jobId = await createJob(base, headers, { kind: 'video', title, prompt, model, params, sourcePaths }, signal)
    if (jobId) await agentUpdate(base, headers, jobId, { state: 'running', progress: 0.05 })
    let created
    try {
      created = await requestJson(base, endpoint, { method: 'POST', headers, body: form, timeoutMs: 60000, signal })
    } catch (error) {
      if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: error?.message || String(error) })
      throw error
    }
    const id = typeof created?.id === 'string' ? created.id : ''
    if (!id) {
      if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: '网关没有返回视频任务 id' })
      throw new Error('网关没有返回视频任务 id')
    }
    if (jobId) await agentUpdate(base, headers, jobId, { taskId: id })
    const activeWatcher = waitSeconds > 0
    const onSnapshot = jobId ? (snap) => syncVideoJobSnapshot(base, settings, headers, jobId, snap, { active: activeWatcher }) : undefined
    let snapshot
    if (waitSeconds <= 0) {
      snapshot = snapshotOf(created, id)
      if (onSnapshot) await onSnapshot(snapshot)
    } else {
      snapshot = await waitForVideo(base, settings, headers, id, waitSeconds, signal, onSnapshot)
    }
    if (snapshot.status === 'completed') {
      const saved = await saveVideoContent(base, settings, headers, id, signal)
      if (jobId) {
        await agentUpdate(base, headers, jobId, { resultFiles: [saved.path] })
      }
      return { ...snapshot, path: saved.path, canvasAgentJob: jobId || undefined, ...extra }
    }
    if (snapshot.status === 'failed' || snapshot.status === 'cancelled') {
      return { ...snapshot, canvasAgentJob: jobId || undefined, ...extra }
    }
    if (jobId) {
      // waitSeconds: 0 (or a timed-out wait) must not orphan the canvas job:
      // hand it to the gateway supervisor so it is finished in the background.
      await agentUpdate(base, headers, jobId, { heartbeatAt: Date.now(), watchOwner: 'pending', watchdogPending: true })
    }
    return { ...snapshot, note: '任务已交给网关看门狗在后台继续跟踪，完成后会自动回写画布；无需再次调用 wujie_video_status（也可主动查询）。', canvasAgentJob: jobId || undefined, ...extra }
  }

  // ---- wujie_list_loras ---------------------------------------------------
  register({
    name: 'wujie_list_loras',
    description: '列出当前无界画布 ComfyUI 中可用的 LoRA 权重文件。可在 wujie_generate_image / wujie_edit_image / wujie_generate_video 的 params.loras 里传入 [{name, strength}] 叠加（最多 10 个）。',
    parameters: { type: 'object', properties: { q: { type: 'string', description: '按名称过滤（可选）' } } },
    output: { schema: { type: 'object', properties: { count: { type: 'integer' }, loras: { type: 'array', items: { type: 'string' } } }, required: ['count', 'loras'] } },
    render: jsonRender,
    timeoutMs: 30000,
    async execute(args = {}, exec = {}) {
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const data = await requestJson(base, '/api/loras', { headers, timeoutMs: 30000, signal: exec.signal })
      let loras = Array.isArray(data?.loras) ? data.loras.map(String) : []
      const q = textArg(args.q, 'q', { required: false, max: 100 })
      if (q) loras = loras.filter((name) => name.toLowerCase().includes(q.toLowerCase()))
      return { count: loras.length, loras }
    },
  })

  // ---- wujie_image_upscale -----------------------------------------------
  register({
    name: 'wujie_image_upscale',
    description: '用无界画布的超分工作流（ESRGAN 快速放大或 SeedVR2 AI 超分）放大图片。模型默认 image-esrgan-upscale，也可选 image-seedvr2-upscale。',
    parameters: {
      type: 'object',
      required: ['image'],
      properties: {
        image: { type: 'string', description: '输入图片本地绝对路径' },
        model: { type: 'string', description: '超分工作流 id：image-esrgan-upscale（默认）或 image-seedvr2-upscale' },
        params: { type: 'object', description: '工作流参数：SeedVR2 支持 resolution/seed/color_correction/blocks_to_swap；ESRGAN 支持 upscale_model' },
        prompt: { type: 'string', description: '可选提示词' },
      },
    },
    output: { schema: publishedImageOutput({ model: { type: 'string' }, ...imageListProperties }, ['model', 'count', 'images']) },
    render: jsonRender,
    timeoutMs: 16 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const images = await localFilesArg(args.image ?? args.images, 'image', { max: 1 })
      const model = textArg(args.model, 'model', { required: false, max: 120 }) || 'image-esrgan-upscale'
      const params = objectArg(args.params, 'params') || {}
      const prompt = textArg(args.prompt, 'prompt', { required: false, max: 4000 }) || ''
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const workflows = await requestJson(base, '/api/upscale/workflows', { headers, timeoutMs: 15000, signal: exec.signal })
      const available = (workflows?.workflows || []).filter((item) => item.available !== false).map((item) => item.id)
      if (available.length && !available.includes(model)) {
        throw new Error(`超分工作流 ${model} 不可用；当前可用：${available.join(', ')}`)
      }
      const sourceNodeIds = await agentFindNodeIdsForFiles(base, headers, images)
      const jobId = await createJob(base, headers, {
        kind: 'image', title: '图片超分', prompt: 'AI 超分放大', model, params, sourcePaths: images,
      }, exec.signal)
      if (jobId) await agentUpdate(base, headers, jobId, { state: 'running', progress: 0.05 })
      const form = new FormData()
      form.append('model', model)
      form.append('response_format', 'url')
      if (prompt) form.append('prompt', prompt)
      if (Object.keys(params).length) form.append('params', JSON.stringify(params))
      await addFileToForm(form, 'image', images[0], exec.signal)
      let payload, saved
      try {
        payload = await requestJson(base, '/v1/images/upscale', {
          method: 'POST', headers, body: form, timeoutMs: settings.requestTimeoutMs, signal: exec.signal,
        })
        saved = await saveImagePayload(base, settings, headers, payload, exec.signal)
      } catch (error) {
        if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: error?.message || String(error) })
        throw error
      }
      const published = await publishLocalImages(base, headers, jobId, saved, images)
      return { model, count: saved.length, images: saved, ...published }
    },
  })

  // ---- wujie_four_view ---------------------------------------------------
  register({
    name: 'wujie_four_view',
    description: '把参考图里的角色生成四视图角色设定图（面部特写、正面全身、侧面全身、背面全身），复用图片便捷工具包的 image-krea2-four-view 工作流。',
    parameters: {
      type: 'object',
      required: ['image'],
      properties: {
        image: { type: 'string', description: '角色参考图本地绝对路径' },
        prompt: { type: 'string', description: '可选，覆盖默认四视图提示词' },
        params: { type: 'object', description: '可选额外编辑参数' },
      },
    },
    output: { schema: publishedImageOutput({ model: { type: 'string' }, prompt: { type: 'string' }, ...imageListProperties }, ['model', 'count', 'images']) },
    render: jsonRender,
    timeoutMs: 16 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const images = await localFilesArg(args.image ?? args.images, 'image', { max: 1 })
      const prompt = textArg(args.prompt, 'prompt', { required: false, max: 4000 }) || FOUR_VIEW_PROMPT
      const params = objectArg(args.params, 'params') || {}
      const model = 'image-krea2-four-view'
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const jobId = await createJob(base, headers, {
        kind: 'edit', title: '角色四视图', prompt, model, params, sourcePaths: images,
      }, exec.signal)
      if (jobId) await agentUpdate(base, headers, jobId, { state: 'running', progress: 0.05 })
      const form = new FormData()
      form.append('model', model)
      form.append('prompt', prompt)
      form.append('n', '1')
      form.append('response_format', 'url')
      form.append('output_format', 'png')
      if (Object.keys(params).length) form.append('params', JSON.stringify(params))
      await addFileToForm(form, 'image', images[0], exec.signal)
      let payload, saved
      try {
        payload = await requestJson(base, '/v1/images/edits', {
          method: 'POST', headers, body: form, timeoutMs: settings.requestTimeoutMs, signal: exec.signal,
        })
        saved = await saveImagePayload(base, settings, headers, payload, exec.signal)
      } catch (error) {
        if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: error?.message || String(error) })
        throw error
      }
      const published = await publishLocalImages(base, headers, jobId, saved, images)
      return { model, prompt, count: saved.length, images: saved, ...published }
    },
  })

  // ---- wujie_image_transform ---------------------------------------------
  register({
    name: 'wujie_image_transform',
    description: '对图片做本地几何处理：rotate（旋转）、crop（裁切，支持归一化 0–1 或像素）、scale（按比例或目标像素放大）、split（按行列切图）。返回新图片路径并写入画布节点。',
    parameters: {
      type: 'object',
      required: ['image', 'operation'],
      properties: {
        image: { type: 'string', description: '输入图片本地绝对路径' },
        operation: { type: 'string', enum: ['rotate', 'crop', 'scale', 'split'] },
        angle: { type: 'number', description: 'rotate 的角度（如 90/180/270 或任意角度）' },
        x: { type: 'number', description: 'crop 左上角 x（0–1 归一化，或 >1 视为像素）' },
        y: { type: 'number', description: 'crop 左上角 y' },
        width: { type: 'number', description: 'crop 宽度，或 scale 的目标宽度' },
        height: { type: 'number', description: 'crop 高度，或 scale 的目标高度' },
        scale: { type: 'number', description: 'scale 的倍率（如 2 表示 2 倍）' },
        rows: { type: 'integer', description: 'split 行数，默认 2' },
        cols: { type: 'integer', description: 'split 列数，默认 2' },
      },
    },
    output: { schema: publishedImageOutput({ operation: { type: 'string', enum: ['rotate', 'crop', 'scale', 'split'] }, ...imageListProperties }, ['operation', 'count', 'images']) },
    render: jsonRender,
    timeoutMs: 10 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const images = await localFilesArg(args.image, 'image', { max: 1 })
      const op = String(args.operation || '').trim().toLowerCase()
      if (!['rotate', 'crop', 'scale', 'split'].includes(op)) throw new Error('operation 只能是 rotate/crop/scale/split')
      const input = images[0]
      const info = await probeMedia(input)
      if (!info.width || !info.height) throw new Error('无法读取输入图片尺寸')
      const ext = extname(input).toLowerCase() === '.jpg' || extname(input).toLowerCase() === '.jpeg' ? '.jpg' : '.png'
      const outputs = []
      const stamp = Date.now().toString(36)
      const outPath = (suffix) => join(settings.outputDir, `wujie-${op}-${stamp}-${suffix}${ext}`)
      await mkdir(settings.outputDir, { recursive: true })
      const readOut = describeImage

      if (op === 'rotate') {
        const angle = numberArg(args.angle, 'angle', { fallback: 90 })
        const vf = angle % 90 === 0
          ? `transpose=${((Math.round(angle / 90) % 4) + 4) % 4}`
          : `rotate=${angle}*PI/180`
        await runFfmpeg(['-y', '-i', input, '-vf', vf, outPath('rotated')], 5 * 60 * 1000)
        outputs.push(await readOut(outPath('rotated')))
      } else if (op === 'crop') {
        const toPx = (value, size, field) => {
          const n = numberArg(value, field, { min: 0, fallback: 0 })
          return n <= 1 ? Math.round(n * size) : Math.round(n)
        }
        const x = toPx(args.x, info.width, 'x')
        const y = toPx(args.y, info.height, 'y')
        const rawW = numberArg(args.width, 'width', { min: 0, fallback: (info.width - x) / info.width })
        const rawH = numberArg(args.height, 'height', { min: 0, fallback: (info.height - y) / info.height })
        const w = Math.max(1, Math.round(rawW <= 1 ? rawW * info.width : rawW))
        const h = Math.max(1, Math.round(rawH <= 1 ? rawH * info.height : rawH))
        if (x + w > info.width || y + h > info.height) throw new Error('裁切区域超出原图范围')
        await runFfmpeg(['-y', '-i', input, '-vf', `crop=${w}:${h}:${x}:${y}`, outPath('cropped')], 5 * 60 * 1000)
        outputs.push(await readOut(outPath('cropped')))
      } else if (op === 'scale') {
        const scale = numberArg(args.scale, 'scale', { min: 0.05, max: 16, fallback: 1 })
        if (args.scale === undefined && args.width === undefined && args.height === undefined) {
          throw new Error('scale 操作需要提供 scale 或 width/height 其中至少一个')
        }
        const w = args.width !== undefined ? Math.round(numberArg(args.width, 'width', { min: 2, max: 16384 })) : Math.round(info.width * scale)
        const h = args.height !== undefined ? Math.round(numberArg(args.height, 'height', { min: 2, max: 16384 })) : Math.round(info.height * scale)
        await runFfmpeg(['-y', '-i', input, '-vf', `scale=${w}:${h}:flags=lanczos`, outPath(`x${w}`)], 10 * 60 * 1000)
        outputs.push(await readOut(outPath(`x${w}`)))
      } else {
        const rows = integerArg(args.rows, 'rows', { min: 1, max: 12 }) ?? 2
        const cols = integerArg(args.cols, 'cols', { min: 1, max: 12 }) ?? 2
        for (let r = 0; r < rows; r += 1) {
          for (let c = 0; c < cols; c += 1) {
            const w = Math.floor(info.width / cols)
            const h = Math.floor(info.height / rows)
            const x = c * w
            const y = r * h
            const file = outPath(`r${r + 1}c${c + 1}`)
            await runFfmpeg(['-y', '-i', input, '-vf', `crop=${w}:${h}:${x}:${y}`, file], 5 * 60 * 1000)
            outputs.push(await readOut(file))
          }
        }
      }

      const display = cleanText(args.title, 40) || ({ rotate: '图片旋转', crop: '图片裁切', scale: '图片放大', split: '图片切分' })[op]
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const jobId = await createJob(base, headers, {
        kind: 'image', title: display, prompt: display, model: `local:${op}`, params: args, sourcePaths: images, expectedCount: outputs.length,
      }, exec.signal)
      const published = await publishLocalImages(base, headers, jobId, outputs, images)
      return { operation: op, count: outputs.length, images: outputs, ...published }
    },
  })

  // ---- wujie_video_interpolate -------------------------------------------
  register({
    name: 'wujie_video_interpolate',
    description: '使用 RIFE 对视频插帧（2x 或 3x），复用视频便捷工具包的 /v1/videos/interpolate 接口。',
    parameters: {
      type: 'object',
      required: ['video'],
      properties: {
        video: { type: 'string', description: '输入视频本地绝对路径' },
        multiplier: { type: 'string', enum: ['2x', '3x'], description: '插帧倍率，默认 2x' },
        waitSeconds: { type: 'number', description: '等待完成秒数，0 表示立即返回任务 id，默认 120' },
      },
    },
    output: { schema: asyncVideoOutput },
    render: jsonRender,
    timeoutMs: 20 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const videos = await localFilesArg(args.video ?? args.videos, 'video', { max: 1 })
      const multiplier = String(args.multiplier || '2x').trim().toLowerCase()
      if (!['2x', '3x'].includes(multiplier)) throw new Error('multiplier 只能是 2x 或 3x')
      const waitSeconds = waitSecondsArg(args.waitSeconds, 'waitSeconds', 120)
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const form = new FormData()
      form.append('multiplier', multiplier)
      await addFileToForm(form, 'video', videos[0], exec.signal)
      return await runAsyncVideo({
        base, headers, endpoint: '/v1/videos/interpolate', form,
        title: `视频插帧 ${multiplier}`, prompt: `视频插帧 ${multiplier}`, model: 'video-rife',
        params: { multiplier }, sourcePaths: videos, waitSeconds, signal: exec.signal,
      })
    },
  })

  // ---- wujie_video_upscale -----------------------------------------------
  register({
    name: 'wujie_video_upscale',
    description: '视频超分放大，复用 /v1/videos/upscale 接口，按显存自动收敛参数。默认 video-seedvr2-upscale；也支持网关注册为 upscale 类的模型，例如 video-relayvsr-2x。模型必须由网关标记为超分工作流，否则网关会返回 not_upscale_workflow。',
    parameters: {
      type: 'object',
      required: ['video'],
      properties: {
        video: { type: 'string', description: '输入视频本地绝对路径' },
        model: { type: 'string', description: '网关注册为超分类别的视频工作流 id；默认 video-seedvr2-upscale，亦可选 video-relayvsr-2x（以当前网关实际可用列表为准）' },
        params: { type: 'object', description: '工作流参数，如 resolution/detail/seed/batch_size' },
        waitSeconds: { type: 'number', description: '等待完成秒数，默认 180' },
      },
    },
    output: { schema: asyncVideoOutput },
    render: jsonRender,
    timeoutMs: 25 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const videos = await localFilesArg(args.video ?? args.videos, 'video', { max: 1 })
      const model = textArg(args.model, 'model', { required: false, max: 120 }) || 'video-seedvr2-upscale'
      const params = objectArg(args.params, 'params') || {}
      const waitSeconds = waitSecondsArg(args.waitSeconds, 'waitSeconds', 180)
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const form = new FormData()
      form.append('model', model)
      if (Object.keys(params).length) form.append('params', JSON.stringify(params))
      await addFileToForm(form, 'video', videos[0], exec.signal)
      return await runAsyncVideo({
        base, headers, endpoint: '/v1/videos/upscale', form,
        title: '视频超分', prompt: '视频超分放大', model, params, sourcePaths: videos, waitSeconds, signal: exec.signal,
      })
    },
  })

  // ---- wujie_video_frame -------------------------------------------------
  register({
    name: 'wujie_video_frame',
    description: '从视频提取首帧 / 尾帧 / 指定时间点的一帧，保存为 PNG 并写入画布节点。复用视频便捷工具包的首帧/尾帧/当前帧能力。',
    parameters: {
      type: 'object',
      required: ['video'],
      properties: {
        video: { type: 'string', description: '输入视频本地绝对路径' },
        position: { type: 'string', enum: ['first', 'last', 'time'], description: '提取位置，默认 first' },
        time: { type: 'number', description: 'position=time 时的秒数' },
      },
    },
    output: { schema: publishedImageOutput({ position: { type: 'string', enum: ['first', 'last', 'time'] }, seek: { type: 'number' }, ...imageListProperties }, ['position', 'images']) },
    render: jsonRender,
    timeoutMs: 5 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const videos = await localFilesArg(args.video ?? args.videos, 'video', { max: 1 })
      const position = String(args.position || 'first').trim().toLowerCase()
      if (!['first', 'last', 'time'].includes(position)) throw new Error('position 只能是 first/last/time')
      const info = await probeMedia(videos[0])
      let seek = '0'
      if (position === 'last') seek = String(Math.max(0, (info.duration || 0) - 0.05))
      else if (position === 'time') seek = String(numberArg(args.time, 'time', { min: 0, max: info.duration || 3600, fallback: 0 }))
      await mkdir(settings.outputDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
      const file = join(settings.outputDir, `wujie-frame-${position}-${stamp}-${Math.random().toString(36).slice(2, 6)}.png`)
      await runFfmpeg(['-y', '-ss', seek, '-i', videos[0], '-frames:v', '1', file], 5 * 60 * 1000)
      const out = [await describeImage(file)]
      const label = position === 'first' ? '截取视频首帧' : position === 'last' ? '截取视频尾帧' : '截取视频帧'
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const jobId = await createJob(base, headers, {
        kind: 'image', title: label, prompt: label, model: 'ffmpeg:frame', params: { position, seek }, sourcePaths: videos,
      }, exec.signal)
      const published = await publishLocalImages(base, headers, jobId, out, videos)
      return { position, seek: Number(seek), images: out, ...published }
    },
  })

  // ---- wujie_video_reference_prepare -------------------------------------
  register({
    name: 'wujie_video_reference_prepare',
    description: '把多张参考图拼成一张参考网格图，模拟视频便捷工具包的「多参生视频参考加速」预处理，便于作为单张参考图传入 wujie_generate_video。',
    parameters: {
      type: 'object',
      required: ['images'],
      properties: {
        images: { type: 'array', items: { type: 'string' }, description: '2–4 张本地参考图路径' },
        width: { type: 'integer', description: '每格宽度，默认 768' },
        height: { type: 'integer', description: '每格高度，默认 432' },
      },
    },
    output: { schema: publishedImageOutput({ grid: imageFileSchema, rows: { type: 'integer' }, cols: { type: 'integer' }, ...imageListProperties }, ['grid', 'rows', 'cols', 'images']) },
    render: jsonRender,
    timeoutMs: 5 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const images = await localFilesArg(args.images, 'images', { max: 4 })
      if (images.length < 2) throw new Error('参考加速网格至少需要 2 张参考图')
      const cellW = integerArg(args.width, 'width', { min: 128, max: 2048 }) ?? 768
      const cellH = integerArg(args.height, 'height', { min: 128, max: 2048 }) ?? 432
      const cols = images.length === 2 ? 2 : 2
      const rows = Math.ceil(images.length / cols)
      await mkdir(settings.outputDir, { recursive: true })
      const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
      const file = join(settings.outputDir, `wujie-ref-grid-${stamp}-${Math.random().toString(36).slice(2, 6)}.png`)
      const ff = ['-y']
      for (const image of images) ff.push('-i', image)
      const filters = images.map((_, idx) => `[${idx}:v]scale=${cellW}:${cellH}:force_original_aspect_ratio=decrease,pad=${cellW}:${cellH}:(ow-iw)/2:(oh-ih)/2:color=white[g${idx}]`)
      const stackInputs = []
      for (let r = 0; r < rows; r += 1) {
        const rowIds = []
        for (let c = 0; c < cols; c += 1) {
          const idx = r * cols + c
          if (idx < images.length) rowIds.push(`[g${idx}]`)
          else {
            const blank = `e${r}${c}`
            filters.push(`color=c=white:s=${cellW}x${cellH}[${blank}]`)
            rowIds.push(`[${blank}]`)
          }
        }
        filters.push(`${rowIds.join('')}hstack=inputs=${cols}[row${r}]`)
        stackInputs.push(`[row${r}]`)
      }
      if (rows > 1) filters.push(`${stackInputs.join('')}vstack=inputs=${rows}[out]`)
      else filters.push(`${stackInputs[0]}null[out]`)
      ff.push('-filter_complex', filters.join(';'), '-map', '[out]', '-frames:v', '1', file)
      await runFfmpeg(ff, 5 * 60 * 1000)
      const out = [await describeImage(file)]
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const jobId = await createJob(base, headers, {
        kind: 'image', title: '多参视频参考加速', prompt: '多参视频参考加速网格', model: 'ffmpeg:ref-grid', sourcePaths: images,
      }, exec.signal)
      const published = await publishLocalImages(base, headers, jobId, out, images)
      return { grid: out[0], rows, cols, images: out, ...published }
    },
  })
}
