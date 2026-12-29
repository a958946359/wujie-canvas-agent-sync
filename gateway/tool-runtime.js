/**
 * Wujie Canvas (无界画布) tool bridge for DeepSeek Harness.
 *
 * DSH stays the only Agent: these Host tools call the local Wujie Canvas gateway
 * (http://127.0.0.1:8190 by default) directly, so the canvas's own built-in
 * assistant plugin is not needed. Nothing here starts or stops the workbench.
 *
 * Endpoints used (Wujie Canvas v1.0.4 gateway):
 * - GET  /health                         gateway probe
 * - GET  /api/agreement                  protocol version + sha256
 * - GET  /api/workflows/:id/schema       workflow parameter definitions
 * - GET  /v1/models                      available image/video models (consent-gated)
 * - POST /v1/images/generations          synchronous text-to-image (JSON)
 * - POST /v1/images/edits                synchronous image editing (multipart)
 * - POST /v1/videos                      asynchronous video submission (multipart)
 * - GET  /v1/videos/:id                  task status
 * - GET  /v1/videos/:id/content          finished video bytes
 * - POST /v1/videos/:id/cancel           cancel a task
 *
 * No @deepseek-ai package is imported: a locally linked Host-only bundle has no
 * Harness packages in its own node_modules. Tool definitions therefore use plain
 * JSON Schema and the registry is called through ctx.tools.register.
 *
 * @module dsh-wujie-bridge
 */

import { randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, posix, resolve as resolvePath } from 'node:path'
import { tmpdir } from 'node:os'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { registerToolkitAdapters } from './toolkit-adapters.js'

const execFileAsync = promisify(execFile)

export const name = 'wujie-bridge'

export const inject = ['tools', 'webServer']

const DEFAULTS = {
  // Where the Wujie Canvas trial/workbench lives. Used to read the live gateway URL
  // from infinite-canvas/web/dist/config.js and the accepted agreement client id.
  workbenchRoot: '',
  // Optional explicit gateway override. Empty = auto-discover at call time.
  gateway: '',
  // Where generated files are saved. Empty = <os tmpdir>/wujie-output.
  outputDir: '',
  // Client-side timeout for the synchronous image endpoints. The gateway itself
  // times out image requests after 10 minutes by default (REQUEST_TIMEOUT_MS).
  requestTimeoutMs: 15 * 60 * 1000,
  downloadTimeoutMs: 10 * 60 * 1000,
  pollIntervalMs: 2500,
  maxSchemaOptions: 60,
  // Optional explicitly accepted client id. Empty = reuse the newest accepted client
  // recorded by Wujie Canvas in comfyui-gateway/data/agreement-consent.json.
  clientId: '',
}

const MIME_EXT = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/webp', 'webp'],
  ['image/gif', 'gif'],
  ['image/avif', 'avif'],
  ['video/mp4', 'mp4'],
  ['video/webm', 'webm'],
  ['video/quicktime', 'mov'],
  ['video/x-matroska', 'mkv'],
  ['video/ogg', 'ogv'],
])

const EXT_MIME = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['webp', 'image/webp'],
  ['gif', 'image/gif'],
  ['avif', 'image/avif'],
  ['bmp', 'image/bmp'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['mkv', 'video/x-matroska'],
  ['ogv', 'video/ogg'],
  ['wav', 'audio/wav'],
  ['mp3', 'audio/mpeg'],
  ['flac', 'audio/flac'],
  ['m4a', 'audio/mp4'],
])

const VIDEO_TERMINAL = new Set(['completed', 'failed', 'cancelled'])
const FOUR_VIEW_PROMPT = 'Convert the character in the image to a Character Sheet showing a face close-up, front full body, side full body and back full body views'
const LORA_STACK_SCHEMA = {
  type: 'array',
  maxItems: 10,
  items: { type: 'object', properties: { name: { type: 'string' }, strength: { type: 'number' } }, required: ['name'] },
  description: 'Optional LoRA stack from wujie_list_loras, max 10; merged into params.loras. A stack already inside params.loras is also accepted.',
}

async function runFfmpeg(args, timeoutMs = 10 * 60 * 1000) {
  const candidates = [process.env.WUJIE_FFMPEG, 'ffmpeg'].filter(Boolean)
  let lastError = null
  for (const bin of candidates) {
    try {
      const { stderr } = await execFileAsync(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true })
      return stderr || ''
    } catch (error) {
      lastError = error
      if (error?.code === 'ENOENT') continue
      throw new Error(`ffmpeg 执行失败：${String(error?.stderr || error?.message || error).slice(-400)}`)
    }
  }
  throw new Error(`未找到 ffmpeg，无法执行本地图像/视频处理（${lastError?.message || 'ENOENT'}）`)
}

// Resolution order for ffprobe: explicit override, sibling of WUJIE_FFMPEG
// (the common portable-install layout), then PATH. Exported for unit tests.
export function ffprobeCandidates(env = process.env, platform = process.platform) {
  const candidates = []
  const explicit = String(env.WUJIE_FFPROBE || '').trim()
  if (explicit) candidates.push(explicit)
  const ffmpeg = String(env.WUJIE_FFMPEG || '').trim()
  if (ffmpeg) {
    const dir = dirname(ffmpeg)
    if (dir && dir !== '.' && dir !== ffmpeg) {
      candidates.push(platform === 'win32' ? join(dir, 'ffprobe.exe') : posix.join(dir.replaceAll('\\', '/'), 'ffprobe'))
    }
  }
  candidates.push('ffprobe')
  return [...new Set(candidates)]
}

async function probeMedia(path) {
  let output = ''
  let lastError = null
  for (const bin of ffprobeCandidates()) {
    try {
      const { stdout } = await execFileAsync(bin, ['-v', 'error', '-show_entries', 'stream=width,height,duration:format=duration', '-of', 'json', path], { timeout: 20000, maxBuffer: 2 * 1024 * 1024, windowsHide: true })
      output = stdout
      lastError = null
      break
    } catch (error) {
      lastError = error
      if (error?.code === 'ENOENT') continue
      throw new Error(`ffprobe 执行失败：${String(error?.stderr || error?.message || error).slice(-300)}`)
    }
  }
  if (lastError) {
    if (lastError.code === 'ENOENT') throw new Error(`未找到 ffprobe，无法读取本地媒体信息（${lastError.message}）`)
    throw new Error(`读取媒体信息失败：${String(lastError?.stderr || lastError?.message || lastError).slice(-300)}`)
  }
  const parsed = JSON.parse(output)
  const stream = (parsed.streams || []).find((item) => item.width && item.height) || {}
  const duration = Number(parsed.format?.duration || stream.duration) || 0
  return { width: Number(stream.width) || 0, height: Number(stream.height) || 0, duration }
}

const IMAGE_PATH_HINT = '本地文件绝对路径（或相对 DSH 进程工作目录的路径）'

// ---------------------------------------------------------------------------
// Settings and small helpers
// ---------------------------------------------------------------------------

function settingsOf(config) {
  const input = config && typeof config === 'object' ? config : {}
  const settings = { ...DEFAULTS, ...input }
  const positive = (value, fallback) => {
    const number = Number(value)
    return Number.isFinite(number) && number > 0 ? number : fallback
  }
  settings.requestTimeoutMs = positive(settings.requestTimeoutMs, DEFAULTS.requestTimeoutMs)
  settings.downloadTimeoutMs = positive(settings.downloadTimeoutMs, DEFAULTS.downloadTimeoutMs)
  settings.pollIntervalMs = Math.max(500, positive(settings.pollIntervalMs, DEFAULTS.pollIntervalMs))
  settings.maxSchemaOptions = Math.max(1, Math.floor(positive(settings.maxSchemaOptions, DEFAULTS.maxSchemaOptions)))
  settings.workbenchRoot = String(settings.workbenchRoot ?? '').trim()
  settings.gateway = String(settings.gateway ?? '').trim()
  settings.clientId = String(settings.clientId ?? '').trim()
  const rawOutput = String(settings.outputDir ?? '').trim()
  settings.outputDir = rawOutput ? resolvePath(rawOutput) : join(tmpdir(), 'wujie-output')
  return settings
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// The canvas page proxy is built once at plugin start. Prefer the live runtime
// gateway URL (which follows launcher port drift), then an explicit config override.
function gatewayAtStartup(settings) {
  if (settings.gateway) return settings.gateway
  try {
    const text = readFileSync(join(settings.workbenchRoot, 'infinite-canvas', 'web', 'dist', 'config.js'), 'utf8')
    const match = text.match(/"LOCAL_GATEWAY_URL"\s*:\s*"([^"]+)"/)
    if (match) return trimmedBase(match[1])
  } catch {
    // fall back to installCanvas's default gateway
  }
  return ''
}

function textArg(value, field, { required = true, max = 20000 } = {}) {
  if (value === undefined || value === null) {
    if (!required) return undefined
    throw new Error(`缺少参数 \`${field}\``)
  }
  if (typeof value !== 'string') throw new Error(`参数 \`${field}\` 必须是字符串`)
  const text = value.trim()
  if (!text && required) throw new Error(`参数 \`${field}\` 不能为空`)
  if (text.length > max) throw new Error(`参数 \`${field}\` 过长（最多 ${max} 字符）`)
  return text || undefined
}

function objectArg(value, field) {
  if (value === undefined || value === null) return undefined
  let result = value
  if (typeof result === 'string') {
    try {
      result = JSON.parse(result)
    } catch {
      throw new Error(`参数 \`${field}\` 必须是 JSON 对象（或 JSON 对象字符串）`)
    }
  }
  if (!isPlainObject(result)) throw new Error(`参数 \`${field}\` 必须是 JSON 对象`)
  return result
}

function integerArg(value, field, { min = 1, max = 100 } = {}) {
  if (value === undefined || value === null) return undefined
  const number = Number(value)
  if (!Number.isInteger(number)) throw new Error(`参数 \`${field}\` 必须是整数`)
  if (number < min || number > max) throw new Error(`参数 \`${field}\` 必须在 ${min}–${max} 之间`)
  return number
}

function sizeArg(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw new Error('参数 `size` 必须是 "宽x高" 字符串，例如 "1024x1024"')
  const match = value.trim().match(/^(\d+)\s*[xX]\s*(\d+)$/)
  if (!match) throw new Error('参数 `size` 必须是 "宽x高" 字符串，例如 "1024x1024"')
  const width = Number(match[1])
  const height = Number(match[2])
  if (width <= 0 || height <= 0) throw new Error('参数 `size` 的宽高必须为正数')
  return `${width}x${height}`
}

function waitSecondsArg(value, field = 'waitSeconds', fallback = 0) {
  if (value === undefined || value === null) return fallback
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) throw new Error(`参数 \`${field}\` 必须是非负数秒`)
  return Math.min(180, Math.floor(number))
}

function shortText(value, max = 180) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function slugTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
}

function randomTag() {
  return randomBytes(2).toString('hex')
}

function trimmedBase(value) {
  let text = String(value || '').trim()
  if (!text) return ''
  text = text.replace(/\/+$/, '')
  text = text.replace(/\/v1$/i, '')
  return text
}

function mimeForPath(filePath) {
  const ext = extname(filePath).replace(/^\./, '').toLowerCase()
  return EXT_MIME.get(ext) || 'application/octet-stream'
}

function mimeOfExtension(ext) {
  return EXT_MIME.get(String(ext || '').replace(/^\./, '').toLowerCase()) || ''
}

function extensionOfMime(mime) {
  const clean = String(mime || '').split(';')[0].trim().toLowerCase()
  return MIME_EXT.get(clean) || ''
}

function extensionOfUrl(url) {
  try {
    const ext = extname(new URL(url, 'http://local.invalid').pathname).slice(1).toLowerCase()
    return /^[a-z0-9]{2,5}$/.test(ext) ? ext : ''
  } catch {
    return ''
  }
}

function jsonRender(value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function sleep(ms, signal) {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal?.aborted) {
      rejectPromise(new Error('请求已取消'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      rejectPromise(new Error('请求已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// ---------------------------------------------------------------------------
// HTTP against the Wujie Canvas gateway
// ---------------------------------------------------------------------------

function timeoutSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(Math.max(1, Math.floor(timeoutMs)))
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  const controller = new AbortController()
  const abort = () => controller.abort()
  if (signal.aborted || timeout.aborted) controller.abort()
  else {
    signal.addEventListener('abort', abort, { once: true })
    timeout.addEventListener('abort', abort, { once: true })
  }
  return controller.signal
}

async function fetchOrThrow(url, init, { base, timeoutMs, signal }) {
  try {
    return await fetch(url, { ...init, signal: timeoutSignal(signal, timeoutMs) })
  } catch (error) {
    if (signal?.aborted) throw new Error('请求已取消')
    if (error?.name === 'TimeoutError') {
      throw new Error(`无界画布网关请求超时（已等待 ${Math.round(timeoutMs / 1000)} 秒）`)
    }
    const cause = error?.cause?.code || error?.cause?.message || error?.message || String(error)
    throw new Error(`无法连接无界画布网关 ${base}（${cause}）。请确认无界画布正在运行（D:\\wujie\\start-local.bat 或启动器）。`)
  }
}

function errorFromText(status, text) {
  let parsed = null
  try {
    parsed = text ? JSON.parse(text) : null
  } catch {
    parsed = null
  }
  const err = parsed?.error
  let message = typeof err === 'string' ? err : err?.message ?? parsed?.message ?? ''
  const code = isPlainObject(err) && err.code ? String(err.code) : parsed?.code ? String(parsed.code) : ''
  if (!message) message = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 300) || `HTTP ${status}`
  return { message, code }
}

async function requestJson(base, pathname, { method = 'GET', headers = {}, json, body, timeoutMs = 30000, signal } = {}) {
  const url = new URL(pathname, `${base}/`).href
  const finalHeaders = { accept: 'application/json', ...headers }
  let payload = body
  if (json !== undefined) {
    finalHeaders['content-type'] = 'application/json'
    payload = JSON.stringify(json)
  }
  const response = await fetchOrThrow(url, { method, headers: finalHeaders, body: payload, redirect: 'error' }, { base, timeoutMs, signal })
  const text = await response.text()
  if (!response.ok) {
    const { message, code } = errorFromText(response.status, text)
    let full = `无界画布网关返回 HTTP ${response.status}：${message}`
    if (code) full += `（${code}）`
    if (code === 'agreement_required') {
      full = `无界画布的《使用协议》尚未同意：请先在无界画布页面同意协议（版本 ${AGREEMENT_CACHE.get(base)?.version || '1.0.0'}），再重试。`
    }
    const error = new Error(full)
    error.status = response.status
    error.code = code
    throw error
  }
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`无界画布网关返回了非 JSON 响应（HTTP ${response.status}，${pathname}）`)
  }
}

const AGREEMENT_CACHE = new Map()

async function readRuntimeGateway(settings) {
  if (!settings.workbenchRoot) return ''
  try {
    const text = await readFile(join(settings.workbenchRoot, 'infinite-canvas', 'web', 'dist', 'config.js'), 'utf8')
    const match = text.match(/"LOCAL_GATEWAY_URL"\s*:\s*"([^"]+)"/)
    if (match) return trimmedBase(match[1])
  } catch {
    // older layouts may not have this file; the explicit config / default is used next
  }
  return ''
}

async function candidateGateways(settings) {
  const list = []
  const add = (value) => {
    const base = trimmedBase(value)
    if (base && !list.includes(base)) list.push(base)
  }
  if (settings.gateway) {
    for (const part of settings.gateway.split(',')) add(part)
  }
  add(await readRuntimeGateway(settings))
  add('http://127.0.0.1:8190')
  return list
}

async function resolveGateway(settings, signal) {
  const candidates = await candidateGateways(settings)
  for (const base of candidates) {
    try {
      const response = await fetchOrThrow(new URL('/health', `${base}/`).href, {}, { base, timeoutMs: 1500, signal })
      if (!response.ok) continue
      const payload = await response.json().catch(() => null)
      if (payload?.status === 'ok') return base
    } catch (error) {
      if (signal?.aborted) throw error
      // try the next candidate (explicit port may be a stale pre-drift value)
    }
  }
  return candidates[0]
}

async function newestAcceptedClient(settings, agreement) {
  if (!settings.workbenchRoot) return ''
  try {
    const raw = await readFile(join(settings.workbenchRoot, 'comfyui-gateway', 'data', 'agreement-consent.json'), 'utf8')
    const consent = JSON.parse(raw.replace(/^\uFEFF/, ''))
    const clients = (Array.isArray(consent?.clients) ? consent.clients : [])
      .filter((entry) => entry && entry.version === agreement.version && entry.sha256 === agreement.sha256 && entry.clientId)
      .sort((a, b) => (Date.parse(b.acceptedAt) || 0) - (Date.parse(a.acceptedAt) || 0))
    return clients[0]?.clientId || ''
  } catch {
    return ''
  }
}

async function consentHeaders(base, settings, signal) {
  let agreement
  try {
    agreement = await requestJson(base, '/api/agreement', { timeoutMs: 20000, signal })
  } catch (error) {
    throw new Error(`无法读取无界画布使用协议信息：${error.message}`)
  }
  if (!agreement?.version || !agreement?.sha256) {
    throw new Error('无界画布 /api/agreement 返回了无法识别的协议信息')
  }
  AGREEMENT_CACHE.set(base, agreement)
  const clientId = settings.clientId || (await newestAcceptedClient(settings, agreement))
  if (!clientId) {
    throw new Error(
      `无界画布的《使用协议》（版本 ${agreement.version}）还没有在本机同意过。`
      + '请先在无界画布页面同意协议一次；插件不会自动替你同意。若已同意，请检查 config.workbenchRoot 是否指向有效的无界画布目录（D:\\wujie）。',
    )
  }
  return {
    'x-canvas-agreement-version': agreement.version,
    'x-canvas-agreement-sha256': agreement.sha256,
    'x-canvas-client-id': clientId,
  }
}

async function fetchModels(base, settings, signal) {
  const headers = await consentHeaders(base, settings, signal)
  const payload = await requestJson(base, '/v1/models', { headers, timeoutMs: 30000, signal })
  return Array.isArray(payload?.data) ? payload.data : []
}

function compactModel(model) {
  const meta = model.metadata || {}
  const labels = meta.variantLabels && typeof meta.variantLabels === 'object' ? meta.variantLabels : {}
  const modes = (Array.isArray(meta.variantModes) ? meta.variantModes : Object.keys(labels))
    .map((mode) => (labels[mode] ? `${mode}（${labels[mode]}）` : String(mode)))
  const params = (Array.isArray(meta.parameters) ? meta.parameters : [])
    .map((parameter) => parameter?.key)
    .filter((key) => typeof key === 'string' && key.length > 0)
  const row = {
    id: model.id,
    type: meta.type || 'unknown',
    label: meta.label || model.id,
    params,
  }
  if (modes.length > 0) row.modes = modes
  if (meta.description) row.description = shortText(meta.description, 220)
  if (meta.pickerHidden === true) row.pickerHidden = true
  return row
}

// ---------------------------------------------------------------------------
// File helpers
// ---------------------------------------------------------------------------

async function localFilesArg(value, field, { max = 8 } = {}) {
  if (value === undefined || value === null) return []
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list)) throw new Error(`参数 \`${field}\` 必须是字符串数组（本地文件路径）`)
  if (list.length > max) throw new Error(`参数 \`${field}\` 最多 ${max} 个文件`)
  const result = []
  for (const item of list) {
    if (typeof item !== 'string' || !item.trim()) throw new Error(`参数 \`${field}\` 的每一项都必须是非空路径字符串`)
    const path = resolvePath(item.trim())
    let info
    try {
      info = await stat(path)
    } catch {
      throw new Error(`文件不存在或无法访问：${path}`)
    }
    if (!info.isFile()) throw new Error(`不是普通文件：${path}`)
    result.push(path)
  }
  return result
}

async function addFileToForm(form, field, filePath, signal) {
  if (signal?.aborted) throw new Error('请求已取消')
  let data
  try {
    data = await readFile(filePath)
  } catch (error) {
    throw new Error(`读取文件失败：${filePath}（${error.message}）`)
  }
  const type = mimeForPath(filePath)
  form.append(field, new Blob([data], { type }), basename(filePath))
}

async function downloadResult(base, settings, headers, urlOrPath, signal) {
  const absolute = new URL(urlOrPath, `${base}/`).href
  const sameOrigin = new URL(absolute).origin === new URL(base).origin
  const response = await fetchOrThrow(
    absolute,
    { headers: sameOrigin ? { ...headers } : {}, redirect: 'follow' },
    { base, timeoutMs: settings.downloadTimeoutMs, signal },
  )
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    const { message, code } = errorFromText(response.status, text)
    throw new Error(`下载生成结果失败（HTTP ${response.status}）：${message}${code ? `（${code}）` : ''}`)
  }
  const bytes = Buffer.from(await response.arrayBuffer())
  const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()
  const urlExt = extensionOfUrl(absolute)
  return { bytes, mime, urlExt }
}

async function saveImagePayload(base, settings, headers, payload, signal) {
  const items = Array.isArray(payload?.data) ? payload.data : []
  if (items.length === 0) throw new Error('无界画布网关没有返回图片')
  await mkdir(settings.outputDir, { recursive: true })
  const stamp = slugTime()
  const saved = []
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index] || {}
    if (typeof item.url === 'string' && item.url) {
      const { bytes, mime, urlExt } = await downloadResult(base, settings, headers, item.url, signal)
      const ext = extensionOfMime(mime) || urlExt || 'png'
      const path = join(settings.outputDir, `wujie-image-${stamp}-${index + 1}-${randomTag()}.${ext}`)
      await writeFile(path, bytes)
      saved.push({ path, bytes: bytes.length, mimeType: mime || mimeOfExtension(ext) || 'image/png' })
    } else if (typeof item.b64_json === 'string' && item.b64_json) {
      const bytes = Buffer.from(item.b64_json, 'base64')
      const path = join(settings.outputDir, `wujie-image-${stamp}-${index + 1}-${randomTag()}.png`)
      await writeFile(path, bytes)
      saved.push({ path, bytes: bytes.length, mimeType: 'image/png' })
    } else {
      throw new Error(`第 ${index + 1} 张结果没有 url 或 b64_json`)
    }
  }
  return saved
}

function existingVideoPath(settings, id) {
  const safeId = String(id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80) || 'video'
  return { safeId, dir: settings.outputDir }
}

async function findSavedVideo(settings, id) {
  const { safeId, dir } = existingVideoPath(settings, id)
  for (const ext of ['mp4', 'webm', 'mov', 'mkv', 'ogv']) {
    const path = join(dir, `wujie-video-${safeId}.${ext}`)
    try {
      const info = await stat(path)
      if (info.isFile() && info.size > 0) {
        return { path, bytes: info.size, mimeType: mimeOfExtension(ext) || 'video/mp4' }
      }
    } catch {
      // try the next extension
    }
  }
  return null
}

async function saveVideoContent(base, settings, headers, id, signal) {
  const existing = await findSavedVideo(settings, id)
  if (existing) return existing
  const { bytes, mime, urlExt } = await downloadResult(base, settings, headers, `/v1/videos/${encodeURIComponent(id)}/content`, signal)
  if (bytes.length === 0) throw new Error('视频任务已完成，但下载到的文件是 0 字节')
  await mkdir(settings.outputDir, { recursive: true })
  const { safeId, dir } = existingVideoPath(settings, id)
  const ext = extensionOfMime(mime) || urlExt || 'mp4'
  const path = join(dir, `wujie-video-${safeId}.${ext}`)
  await writeFile(path, bytes)
  return { path, bytes: bytes.length, mimeType: mime || mimeOfExtension(ext) || 'video/mp4' }
}

// ---------------------------------------------------------------------------
// Video task helpers
// ---------------------------------------------------------------------------

function snapshotOf(data, id) {
  const snapshot = {
    id: data?.id || id,
    status: String(data?.status || 'unknown'),
    progress: typeof data?.progress === 'number' ? data.progress : 0,
  }
  if (data?.phase) snapshot.phase = String(data.phase)
  if (data?.steps && typeof data.steps === 'object') {
    const step = data.steps.step ?? data.steps.current
    const total = data.steps.total
    if (step !== undefined) snapshot.step = Number(step) || 0
    if (total !== undefined) snapshot.totalSteps = Number(total) || 0
  }
  if (data?.preview && typeof data.preview === 'object') {
    if (typeof data.preview.url === 'string' && data.preview.url.trim()) {
      snapshot.previewUrl = data.preview.url.trim().slice(0, 1000)
    }
    if (typeof data.preview.mime === 'string' && data.preview.mime.trim()) {
      snapshot.previewMime = data.preview.mime.trim().slice(0, 100)
    }
    const previewStep = Number(data.preview.step)
    const previewTotal = Number(data.preview.total)
    if (Number.isFinite(previewStep)) snapshot.previewStep = Math.max(0, Math.round(previewStep))
    if (Number.isFinite(previewTotal)) snapshot.previewTotal = Math.max(0, Math.round(previewTotal))
  }
  if (data?.model) snapshot.model = String(data.model)
  if (data?.error) {
    snapshot.error = typeof data.error === 'string'
      ? data.error
      : (data.error.message || JSON.stringify(data.error))
  }
  const isoText = (value) => {
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value * 1000).toISOString()
    return String(value)
  }
  if (data?.created_at !== undefined && data?.created_at !== null) snapshot.createdAt = isoText(data.created_at)
  if (data?.completed_at !== undefined && data?.completed_at !== null) snapshot.completedAt = isoText(data.completed_at)
  return snapshot
}

async function readVideoSnapshot(base, settings, headers, id, signal) {
  let data
  try {
    data = await requestJson(base, `/v1/videos/${encodeURIComponent(id)}`, { headers, timeoutMs: 30000, signal })
  } catch (error) {
    if (error?.status === 404) throw new Error(`视频任务不存在：${id}`)
    throw error
  }
  const snapshot = snapshotOf(data, id)
  if (snapshot.status === 'completed') {
    const saved = await saveVideoContent(base, settings, headers, id, signal)
    Object.assign(snapshot, saved)
  }
  return snapshot
}

async function waitForVideo(base, settings, headers, id, waitSeconds, signal, onSnapshot) {
  const deadline = Date.now() + waitSeconds * 1000
  let snapshot
  for (;;) {
    snapshot = await readVideoSnapshot(base, settings, headers, id, signal)
    if (typeof onSnapshot === 'function') {
      try { await onSnapshot(snapshot) } catch { /* progress report is best effort */ }
    }
    if (VIDEO_TERMINAL.has(snapshot.status)) break
    if (Date.now() >= deadline) break
    await sleep(Math.min(settings.pollIntervalMs, Math.max(0, deadline - Date.now())), signal)
  }
  if (snapshot.status === 'failed') {
    return { ...snapshot }
  }
  return snapshot
}

// ---------------------------------------------------------------------------
// Plugin registration
// ---------------------------------------------------------------------------

/**
 * Register the Wujie Canvas tools on the Host tool registry.
 *
 * @param ctx - plugin context carrying the tools service.
 * @param config - the cordis.patch.yml row config.
 */
export function apply(ctx, config) {
  const settings = settingsOf(config)
  let canvasApi = null

  // Queue freshly generated image files for the currently open Wujie Canvas
  // project. The page-side embed bridge (served into the v1.0.4 front-end by
  // canvas-host.js) picks the command up when a project route is visible and
  // inserts a real image node into that project's IndexedDB store.
  async function queueCanvasImages(images) {
    if (!canvasApi || typeof canvasApi.queue !== 'function') return 0
    let queued = 0
    for (const image of images) {
      try {
        const data = await readFile(image.path)
        canvasApi.queue('add_image_node', {
          dataBase64: data.toString('base64'),
          mimeType: image.mimeType || 'image/png',
          fileName: basename(image.path),
          title: basename(image.path),
        })
        queued += 1
      } catch {
        // Canvas insertion is best effort; a queue failure must not fail generation.
      }
    }
    return queued
  }

  // ---- live canvas agent jobs ---------------------------------------------
  // Jobs are persisted on the Wujie gateway (canvas-agent plugin). The canvas
  // page materializes them as real nodes immediately: loading first, then
  // progress/result in place. If no canvas page is open, jobs wait in the
  // gateway and are delivered the next time a project is opened.
  function agentJobTitle(prompt, fallback) {
    const text = String(prompt || '').replace(/\s+/g, ' ').trim()
    return (fallback + (text ? '：' + text.slice(0, 18) : '')).slice(0, 60)
  }

  async function agentCreate(base, headers, payload, signal) {
    try {
      const data = await requestJson(base, '/api/plugins/canvas-agent/jobs', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        json: payload,
        timeoutMs: 15000,
        signal,
      })
      return typeof data?.job?.id === 'string' ? data.job.id : null
    } catch {
      return null
    }
  }

  async function agentUpdate(base, headers, jobId, patch) {
    if (!jobId) return null
    try {
      return await requestJson(base, `/api/plugins/canvas-agent/jobs/${encodeURIComponent(jobId)}/update`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        json: patch,
        timeoutMs: 15000,
      })
    } catch {
      return null
    }
  }

  // Stream ComfyUI sampler frames for synchronous image generation/editing.
  // Wujie binds a submitted prompt to the X-Request-Id header we send, then
  // exposes the latest preview and step via /api/progress/:requestId.
  function startImageProgressReporter(base, headers, jobId, signal) {
    if (!jobId) return { requestId: '', async stop() {} }
    const requestId = 'img_' + String(jobId).replace(/[^\w.:-]/g, '')
    const controller = new AbortController()
    let stopped = false
    let timer = null
    let active = Promise.resolve()
    let lastSignature = ''
    const abort = () => {
      stopped = true
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      controller.abort()
    }
    if (signal) {
      if (signal.aborted) abort()
      else signal.addEventListener('abort', abort, { once: true })
    }
    const poll = async () => {
      if (stopped) return
      try {
        const progress = await requestJson(base, `/api/progress/${encodeURIComponent(requestId)}`, {
          headers,
          timeoutMs: 5000,
          signal: controller.signal,
        })
        if (stopped || !progress || typeof progress !== 'object') return
        const patch = {}
        const rawPreview = typeof progress.preview_url === 'string' ? progress.preview_url.trim() : ''
        if (rawPreview && /^(?:https?:\/\/|\/(?!\/)|data:image\/|blob:)/i.test(rawPreview)) {
          patch.previewUrl = rawPreview.slice(0, 1000)
          if (typeof progress.preview_mime === 'string' && progress.preview_mime.trim()) {
            patch.previewMime = progress.preview_mime.trim().slice(0, 100)
          }
        }
        const total = Math.max(0, Math.round(Number(progress.total) || 0))
        if (total > 0) {
          const step = Math.min(total, Math.max(0, Math.round(Number(progress.step) || 0)))
          patch.step = step
          patch.totalSteps = total
          patch.progress = Math.min(0.95, 0.05 + (step / total) * 0.9)
          patch.phase = 'sampling'
          if (patch.previewUrl) {
            patch.previewStep = step
            patch.previewTotal = total
          }
        }
        if (Object.keys(patch).length > 0) {
          const signature = JSON.stringify(patch)
          if (signature !== lastSignature) {
            lastSignature = signature
            await agentUpdate(base, headers, jobId, patch)
          }
        }
      } catch {
        // Preview reporting is best effort and must never break generation.
      }
      if (!stopped) timer = setTimeout(() => { active = poll() }, 700)
    }
    active = poll()
    return {
      requestId,
      async stop() {
        abort()
        if (signal) signal.removeEventListener('abort', abort)
        try { await active } catch { /* ignore */ }
      },
    }
  }

  async function agentFindByTask(base, headers, taskId) {
    if (!taskId) return null
    try {
      const data = await requestJson(base, `/api/plugins/canvas-agent/jobs/by-task/${encodeURIComponent(taskId)}`, {
        headers,
        timeoutMs: 10000,
      })
      return data?.job || null
    } catch {
      return null
    }
  }

  async function agentFindNodeIdsForFiles(base, headers, paths) {
    if (!Array.isArray(paths) || paths.length === 0) return []
    try {
      const data = await requestJson(base, '/api/plugins/canvas-agent/find-nodes-by-files', {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        json: { paths },
        timeoutMs: 10000,
      })
      const results = Array.isArray(data?.results) ? data.results : []
      return [...new Set(results.map((item) => item && item.nodeId).filter(Boolean))]
    } catch {
      return []
    }
  }

  async function agentUploadMedia(base, settings, headers, jobId, index, bytes, mimeType, fileName) {
    if (!jobId) return false
    try {
      const url = new URL(`/api/plugins/canvas-agent/jobs/${encodeURIComponent(jobId)}/media/${index}`, `${base}/`).href
      const response = await fetchOrThrow(url, {
        method: 'PUT',
        headers: {
          ...headers,
          'content-type': mimeType || 'application/octet-stream',
          'x-media-mime': mimeType || 'application/octet-stream',
          'x-media-name': encodeURIComponent(fileName || `media-${index}`),
        },
        body: bytes,
      }, { base, timeoutMs: 120000 })
      return Boolean(response && response.ok)
    } catch {
      return false
    }
  }

  async function agentPublishImages(base, settings, headers, jobId, images) {
    if (!jobId) return false
    let uploaded = 0
    for (let index = 0; index < images.length; index += 1) {
      const image = images[index]
      try {
        const bytes = await readFile(image.path)
        const ok = await agentUploadMedia(base, settings, headers, jobId, index, bytes, image.mimeType || 'image/png', basename(image.path))
        if (ok) uploaded += 1
      } catch {
        // keep uploading the rest
      }
    }
    if (uploaded === 0) {
      await agentUpdate(base, headers, jobId, { state: 'failed', error: '生成成功但结果回传画布失败' })
      return false
    }
    await agentUpdate(base, headers, jobId, { state: 'succeeded', progress: 1 })
    return true
  }

  async function syncVideoJobSnapshot(base, settings, headers, jobId, snapshot, watch = {}) {
    if (!jobId || !snapshot) return
    if (snapshot.status === 'completed') {
      let uploaded = false
      try {
        const bytes = await readFile(snapshot.path)
        uploaded = await agentUploadMedia(base, settings, headers, jobId, 0, bytes, snapshot.mimeType || 'video/mp4', basename(snapshot.path))
      } catch {
        uploaded = false
      }
      if (uploaded) {
        await agentUpdate(base, headers, jobId, {
          state: 'succeeded', progress: 1, phase: 'completed',
          ...(snapshot.path ? { resultFiles: [snapshot.path] } : {}),
        })
      } else {
        await agentUpdate(base, headers, jobId, { state: 'failed', error: '视频已生成但结果回传画布失败' })
      }
      return
    }
    if (snapshot.status === 'failed') {
      await agentUpdate(base, headers, jobId, { state: 'failed', error: snapshot.error || '视频生成失败' })
      return
    }
    if (snapshot.status === 'cancelled') {
      await agentUpdate(base, headers, jobId, { state: 'cancelled', error: '视频生成已取消' })
      return
    }
    // A foreground waiter refreshes this heartbeat on every poll. When nobody
    // is waiting (waitSeconds <= 0 or the wait timed out) the job is handed to
    // the gateway's video supervisor, which adopts it and keeps polling.
    const activeWatcher = watch.active === true
    const patch = {
      state: 'running',
      heartbeatAt: Date.now(),
      watchOwner: activeWatcher ? (watch.owner || 'foreground') : 'pending',
      watchdogPending: !activeWatcher,
    }
    if (typeof snapshot.id === 'string' && snapshot.id) patch.taskId = snapshot.id
    if (typeof snapshot.progress === 'number') patch.progress = snapshot.progress
    if (snapshot.phase) patch.phase = snapshot.phase
    if (typeof snapshot.step === 'number') patch.step = snapshot.step
    if (typeof snapshot.totalSteps === 'number') patch.totalSteps = snapshot.totalSteps
    if (typeof snapshot.previewUrl === 'string' && snapshot.previewUrl) {
      try {
        patch.previewUrl = new URL(snapshot.previewUrl, base + '/').toString().slice(0, 1000)
      } catch {
        patch.previewUrl = snapshot.previewUrl
      }
      if (snapshot.previewMime) patch.previewMime = snapshot.previewMime
      if (typeof snapshot.previewStep === 'number') patch.previewStep = snapshot.previewStep
      if (typeof snapshot.previewTotal === 'number') patch.previewTotal = snapshot.previewTotal
    }
    await agentUpdate(base, headers, jobId, patch)
  }

  const register = (tool) => {
    const disposer = ctx.tools.register(tool)
    return disposer
  }

  // ---- wujie_list_models --------------------------------------------------
  register({
    name: 'wujie_list_models',
    description:
      'List the image/video models currently available in the local Wujie Canvas (无界画布) gateway. '
      + 'Returns model ids, type, label, selectable workflow modes and parameter keys. '
      + 'Models the canvas picker marks as hidden (draft/helper workflows) are omitted by default; '
      + 'pass includeHidden:true to show them anyway. '
      + 'Call this first, then wujie_model_schema before generating so parameters are passed correctly. '
      + 'Requires Wujie Canvas running and its usage agreement accepted once in the canvas.',
    parameters: {
      type: 'object',
      properties: {
        type: {
          type: 'string',
          enum: ['image', 'video'],
          description: 'Optional filter: only image models or only video models.',
        },
        includeHidden: {
          type: 'boolean',
          description: 'Include models the canvas normally hides from its picker (draft/helper workflows). Default false.',
        },
      },
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          count: { type: 'integer' },
          models: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string' },
                type: { type: 'string' },
                label: { type: 'string' },
                params: { type: 'array', items: { type: 'string' } },
                modes: { type: 'array', items: { type: 'string' } },
                description: { type: 'string' },
                pickerHidden: { type: 'boolean' },
              },
              required: ['id', 'type', 'label'],
            },
          },
        },
        required: ['count', 'models'],
      },
      render: (_args, value) => jsonRender(value),
    },
    timeoutMs: 60000,
    async execute(args = {}, exec = {}) {
      if (args.type !== undefined && args.type !== 'image' && args.type !== 'video') {
        throw new Error('参数 `type` 只能是 "image" 或 "video"')
      }
      const base = await resolveGateway(settings, exec.signal)
      const models = await fetchModels(base, settings, exec.signal)
      const rows = models
        .filter((model) => args.includeHidden === true || model.metadata?.pickerHidden !== true)
        .map(compactModel)
        .filter((model) => !args.type || model.type === args.type)
      return { count: rows.length, models: rows }
    },
  })

  // ---- wujie_model_schema -------------------------------------------------
  register({
    name: 'wujie_model_schema',
    description:
      'Read a Wujie Canvas workflow model\'s parameter definitions: keys, labels, types, defaults, '
      + 'min/max ranges, option lists and mode variants. Use this to choose workflow-specific `params` '
      + 'for wujie_generate_image / wujie_edit_image / wujie_generate_video. '
      + 'Pass `model` exactly as returned by wujie_list_models.',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model id from wujie_list_models, e.g. "image-qwen21" or "video-h3-ref2va-novdn".' },
      },
      required: ['model'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          type: { type: 'string' },
          label: { type: 'string' },
          defaultMode: { type: 'string' },
          modes: {
            type: 'array',
            items: {
              type: 'object',
              properties: { key: { type: 'string' }, label: { type: 'string' } },
              required: ['key'],
            },
          },
          parameterCount: { type: 'integer' },
          parameters: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                key: { type: 'string' },
                label: { type: 'string' },
                type: { type: 'string' },
                default: {},
                min: { type: 'number' },
                max: { type: 'number' },
                options: { type: 'array' },
                optionsTruncated: { type: 'integer' },
                description: { type: 'string' },
              },
              required: ['key'],
            },
          },
        },
        required: ['model', 'parameters'],
      },
      render: (_args, value) => jsonRender(value),
    },
    timeoutMs: 60000,
    async execute(args = {}, exec = {}) {
      const model = textArg(args.model, 'model', { max: 200 })
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const models = await fetchModels(base, settings, exec.signal)
      const metadata = models.find((entry) => entry.id === model || entry.metadata?.workflowId === model)
      let schemaPayload
      try {
        schemaPayload = await requestJson(base, `/api/workflows/${encodeURIComponent(model)}/schema`, { timeoutMs: 30000, signal: exec.signal })
      } catch (error) {
        throw new Error(`读取模型 ${model} 的参数定义失败：${error.message}（先用 wujie_list_models 确认可用模型 id）`)
      }
      const schema = schemaPayload?.schema || {}
      const meta = metadata?.metadata || {}
      const labels = meta.variantLabels || schema.variantLabels || {}
      const modeKeys = Array.isArray(meta.variantModes) ? meta.variantModes : (Array.isArray(schema.variantModes) ? schema.variantModes : Object.keys(labels))
      const modes = modeKeys.map((key) => ({ key, ...(labels[key] ? { label: String(labels[key]) } : {}) }))
      const parameters = []
      for (const parameter of Array.isArray(schema.parameters) ? schema.parameters : []) {
        if (!parameter || !parameter.key) continue
        const row = { key: parameter.key }
        if (parameter.label !== undefined) row.label = String(parameter.label)
        if (parameter.type !== undefined) row.type = String(parameter.type)
        if (parameter.default !== undefined && parameter.default !== null) row.default = parameter.default
        if (typeof parameter.min === 'number') row.min = parameter.min
        if (typeof parameter.max === 'number') row.max = parameter.max
        if (Array.isArray(parameter.options) && parameter.options.length > 0) {
          row.options = parameter.options.slice(0, settings.maxSchemaOptions)
          if (parameter.options.length > settings.maxSchemaOptions) row.optionsTruncated = parameter.options.length
        }
        if (parameter.description) row.description = shortText(parameter.description, 240)
        parameters.push(row)
      }
      const result = {
        model,
        type: meta.type || schema.type || '',
        label: meta.label || schema.label || metadata?.id || model,
      }
      if (meta.defaultMode) result.defaultMode = meta.defaultMode
      if (modes.length > 0) result.modes = modes
      result.parameterCount = parameters.length
      result.parameters = parameters
      return result
    },
  })

  // ---- wujie_generate_image ----------------------------------------------
  register({
    name: 'wujie_generate_image',
    description:
      'Generate image(s) synchronously with a Wujie Canvas (无界画布) workflow model, then download them '
      + 'to local files. Use wujie_list_models for the model id and wujie_model_schema for parameter names. '
      + '`params` carries workflow parameters such as seed/steps/cfg/sampler/scheduler; top-level `mode` '
      + 'selects a variant (e.g. Qwen "t2i"). `size` is "WIDTHxHEIGHT". This can block for minutes on the '
      + 'local GPU; the default timeout is 15 minutes. For local reference-image editing use wujie_edit_image.',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Available image model id, e.g. "image-z-image-turbo".' },
        prompt: { type: 'string', description: 'What to draw (positive prompt).' },
        negative: { type: 'string', description: 'Optional negative prompt.' },
        size: { type: 'string', description: 'Optional output size "WIDTHxHEIGHT", e.g. "1024x1024".' },
        n: { type: 'integer', minimum: 1, maximum: 15, description: 'Optional image count (default 1).' },
        mode: { type: 'string', description: 'Optional workflow variant key from wujie_model_schema, e.g. "t2i".' },
        background: { type: 'string', description: 'Optional background, e.g. "transparent" when the workflow supports it.' },
        quality: { type: 'string', description: 'Optional quality keyword supported by the workflow.' },
        loras: LORA_STACK_SCHEMA,
        params: {
          type: 'object',
          description: 'Optional workflow-specific parameters object from wujie_model_schema, e.g. {"seed":123,"steps":8,"cfg":1}.',
          additionalProperties: true,
        },
      },
      required: ['model', 'prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          seed: { type: 'integer' },
          count: { type: 'integer' },
          canvasNodesQueued: { type: 'integer' },
          canvasAgentJob: { type: 'string' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                bytes: { type: 'integer' },
                mimeType: { type: 'string' },
              },
              required: ['path'],
            },
          },
        },
        required: ['model', 'count', 'images'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `生成 ${value.count} 张图片（${value.model}${value.seed !== undefined ? `，seed ${value.seed}` : ''}）：\n`
          + value.images.map((image) => `${image.path}（${Math.round(image.bytes / 1024)} KB）`).join('\n')
          + (value.canvasNodesQueued ? `\n已排队写入当前画布：${value.canvasNodesQueued} 张（打开画布项目后自动出现对应图片节点）` : ''),
      }],
    },
    timeoutMs: 16 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const model = textArg(args.model, 'model', { max: 200 })
      const prompt = textArg(args.prompt, 'prompt', { max: 40000 })
      const body = { model, prompt, response_format: 'url' }
      const negative = textArg(args.negative, 'negative', { required: false })
      if (negative !== undefined) body.negative = negative
      const size = sizeArg(args.size)
      if (size !== undefined) body.size = size
      const count = integerArg(args.n, 'n', { min: 1, max: 15 })
      if (count !== undefined) body.n = count
      const mode = textArg(args.mode, 'mode', { required: false, max: 100 })
      if (mode !== undefined) body.mode = mode
      const background = textArg(args.background, 'background', { required: false, max: 100 })
      if (background !== undefined) body.background = background
      const quality = textArg(args.quality, 'quality', { required: false, max: 100 })
      if (quality !== undefined) body.quality = quality
      const params = objectArg(args.params, 'params')
      const requestParams = Array.isArray(args.loras) && args.loras.length > 0
        ? { ...(params || {}), loras: args.loras }
        : params
      if (requestParams !== undefined) body.params = requestParams

      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const jobId = await agentCreate(base, headers, {
        kind: 'image',
        title: agentJobTitle(prompt, '图片'),
        prompt,
        model,
        mode: mode || '',
        params: body.params || {},
        expectedCount: count || 1,
        originWorkerId: exec.workerId || '',
      }, exec.signal)
      if (jobId) await agentUpdate(base, headers, jobId, { state: 'running', progress: 0.05 })
      const reporter = startImageProgressReporter(base, headers, jobId, exec.signal)
      let payload
      let images
      try {
        payload = await requestJson(base, '/v1/images/generations', {
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/json',
            ...(reporter.requestId ? { 'x-request-id': reporter.requestId } : {}),
          },
          json: body,
          timeoutMs: settings.requestTimeoutMs,
          signal: exec.signal,
        })
        images = await saveImagePayload(base, settings, headers, payload, exec.signal)
      } catch (error) {
        if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: error?.message || String(error) })
        throw error
      } finally {
        await reporter.stop()
      }
      const result = { model, count: images.length, images }
      if (typeof payload?.seed === 'number' && Number.isFinite(payload.seed)) result.seed = payload.seed
      const live = jobId ? await agentPublishImages(base, settings, headers, jobId, images) : false
      if (live) {
        result.canvasAgentJob = jobId
        await agentUpdate(base, headers, jobId, { resultFiles: images.map((image) => image.path) })
      } else {
        const queued = await queueCanvasImages(images)
        if (queued > 0) result.canvasNodesQueued = queued
      }
      return result
    },
  })

  // ---- wujie_edit_image ---------------------------------------------------
  register({
    name: 'wujie_edit_image',
    description:
      'Edit / inpaint / outpaint / remove with a Wujie Canvas image model using one or more local reference '
      + 'images (uploaded to the local gateway as multipart). Use wujie_list_models and wujie_model_schema '
      + 'first: pick a model that has an edit-like mode (e.g. image-qwen21 "edit"/"inpaint"/"remove"/'
      + '"outpaint", image-h3image "edit"). `images` are local file paths, usually previous outputs from '
      + 'wujie_generate_image. `params` carries workflow parameters. Blocks until generation finishes.',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Image model id that supports editing variants, e.g. "image-qwen21".' },
        prompt: { type: 'string', description: 'Edit instruction / description of the desired result.' },
        images: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          description: `Reference image paths (${IMAGE_PATH_HINT}); order matters.`,
        },
        mode: { type: 'string', description: 'Variant key from wujie_model_schema. Defaults to "edit" when the model has it, else the first non-t2i mode.' },
        negative: { type: 'string', description: 'Optional negative prompt.' },
        size: { type: 'string', description: 'Optional output size "WIDTHxHEIGHT".' },
        n: { type: 'integer', minimum: 1, maximum: 15, description: 'Optional result count (default 1; some single-shot modes force 1).' },
        loras: LORA_STACK_SCHEMA,
        params: {
          type: 'object',
          description: 'Optional workflow parameters (seed, steps, cfg, megapixels, etc.) from wujie_model_schema.',
          additionalProperties: true,
        },
      },
      required: ['model', 'prompt', 'images'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          model: { type: 'string' },
          mode: { type: 'string' },
          count: { type: 'integer' },
          canvasNodesQueued: { type: 'integer' },
          canvasAgentJob: { type: 'string' },
          images: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string' },
                bytes: { type: 'integer' },
                mimeType: { type: 'string' },
              },
              required: ['path'],
            },
          },
        },
        required: ['model', 'count', 'images'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: `编辑完成：${value.count} 张图片（${value.model}${value.mode ? ` / ${value.mode}` : ''}）：\n`
          + value.images.map((image) => `${image.path}（${Math.round(image.bytes / 1024)} KB）`).join('\n')
          + (value.canvasNodesQueued ? `\n已排队写入当前画布：${value.canvasNodesQueued} 张（打开画布项目后自动出现对应图片节点）` : ''),
      }],
    },
    timeoutMs: 16 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const model = textArg(args.model, 'model', { max: 200 })
      const prompt = textArg(args.prompt, 'prompt', { max: 40000 })
      const files = await localFilesArg(args.images, 'images', { max: 8 })
      if (files.length === 0) throw new Error('缺少参考图：参数 `images` 至少需要一个本地图片路径')
      const params = objectArg(args.params, 'params')
      const requestParams = Array.isArray(args.loras) && args.loras.length > 0
        ? { ...(params || {}), loras: args.loras }
        : params
      const negative = textArg(args.negative, 'negative', { required: false })
      const size = sizeArg(args.size)
      const count = integerArg(args.n, 'n', { min: 1, max: 15 })

      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      let mode = textArg(args.mode, 'mode', { required: false, max: 100 })
      if (!mode) {
        const models = await fetchModels(base, settings, exec.signal)
        const meta = models.find((entry) => entry.id === model)?.metadata
        if (meta) {
          const modes = Array.isArray(meta.variantModes) ? meta.variantModes : []
          if (modes.includes('edit')) mode = 'edit'
          else if (modes.length > 0) {
            const nonT2i = modes.find((key) => !['t2i', 'txt2img', 'text2img', 'generate'].includes(key))
            if (nonT2i) mode = nonT2i
            else throw new Error(`模型 ${model} 只有 ${modes.join(', ')} 模式，不能确定编辑模式；请明确传 mode（如 "edit"）。`)
          }
        }
      }

      const form = new FormData()
      form.append('model', model)
      form.append('prompt', prompt)
      form.append('response_format', 'url')
      if (mode !== undefined) form.append('mode', mode)
      if (negative !== undefined) form.append('negative', negative)
      if (size !== undefined) form.append('size', size)
      if (count !== undefined) form.append('n', String(count))
      if (requestParams !== undefined) form.append('params', JSON.stringify(requestParams))
      for (const file of files) await addFileToForm(form, 'image', file, exec.signal)

      const sourceNodeIds = mergeSourceNodeIds(exec.sourceNodeIds, await agentFindNodeIdsForFiles(base, headers, files))
      const jobId = await agentCreate(base, headers, {
        kind: 'edit',
        title: agentJobTitle(prompt, '编辑'),
        prompt,
        model,
        mode: mode || '',
        params: requestParams || {},
        sourceNodeIds,
        expectedCount: count || 1,
        originWorkerId: exec.workerId || '',
      }, exec.signal)
      if (jobId) await agentUpdate(base, headers, jobId, { state: 'running', progress: 0.05 })
      const reporter = startImageProgressReporter(base, headers, jobId, exec.signal)
      let payload
      let images
      try {
        payload = await requestJson(base, '/v1/images/edits', {
          method: 'POST',
          headers: { ...headers, ...(reporter.requestId ? { 'x-request-id': reporter.requestId } : {}) },
          body: form,
          timeoutMs: settings.requestTimeoutMs,
          signal: exec.signal,
        })
        images = await saveImagePayload(base, settings, headers, payload, exec.signal)
      } catch (error) {
        if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: error?.message || String(error) })
        throw error
      } finally {
        await reporter.stop()
      }
      const result = { model, count: images.length, images }
      if (mode !== undefined) result.mode = mode
      const live = jobId ? await agentPublishImages(base, settings, headers, jobId, images) : false
      if (live) {
        result.canvasAgentJob = jobId
        await agentUpdate(base, headers, jobId, { resultFiles: images.map((image) => image.path) })
      } else {
        const queued = await queueCanvasImages(images)
        if (queued > 0) result.canvasNodesQueued = queued
      }
      return result
    },
  })

  // ---- wujie_generate_video ----------------------------------------------
  register({
    name: 'wujie_generate_video',
    description:
      'Submit an asynchronous video generation task to Wujie Canvas (无界画布) and, by default, wait up '
      + 'to 30 seconds for it. If it is still running when the wait ends, the gateway watchdog keeps tracking '
      + 'it in the background and writes progress/final media back to the canvas automatically; calling '
      + 'wujie_video_status is optional for checking progress yourself. Once the blocking wait sees completion the tool downloads '
      + 'the video to a local file and returns its `path`. Use wujie_model_schema first for the chosen model: '
      + '`params` carries seed/steps/cfg/transition_step/lowres_scale etc.; `mode` selects a variant; `images` '
      + 'are local reference image paths uploaded to the gateway (order matters; max 8); `videos` max 1 and '
      + '`audios` max 2 are optional local reference paths. `size` is "WIDTHxHEIGHT"; `seconds` sets clip '
      + 'length; `ratio` (e.g. "16:9") and `resolution_name` are optional top-level pass-throughs. '
      + 'Set waitSeconds:0 to return right after submission.',
    parameters: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Available video model id, e.g. "video-h3-ref2va-novdn".' },
        prompt: { type: 'string', description: 'What happens in the video: subject, action, camera, style.' },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: `Optional local reference image paths (${IMAGE_PATH_HINT}); order matters, up to 8.`,
        },
        videos: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local reference video paths (at most 1).',
        },
        audios: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional local reference audio paths (at most 2).',
        },
        seconds: { type: 'number', description: 'Optional clip length in seconds; workflows have their own limits.' },
        size: { type: 'string', description: 'Optional output size "WIDTHxHEIGHT".' },
        ratio: { type: 'string', description: 'Optional aspect ratio pass-through, e.g. "16:9".' },
        resolution_name: { type: 'string', description: 'Optional resolution/quality name pass-through used by some video workflows.' },
        mode: { type: 'string', description: 'Optional workflow variant key from wujie_model_schema.' },
        loras: LORA_STACK_SCHEMA,
        params: {
          type: 'object',
          description: 'Optional workflow parameters from wujie_model_schema, e.g. {"seed":123,"steps":8,"cfg":1}.',
          additionalProperties: true,
        },
        interpolation: { type: 'string', enum: ['off', '2x', '3x'], description: 'Optional frame interpolation (needs the interpolation plugin; default off).' },
        waitSeconds: { type: 'number', minimum: 0, maximum: 180, description: 'How long to poll before returning (default 30, max 180). Use 0 to return immediately.' },
      },
      required: ['model', 'prompt'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
          progress: { type: 'number' },
          phase: { type: 'string' },
          step: { type: 'number' },
          totalSteps: { type: 'number' },
          model: { type: 'string' },
          error: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'integer' },
          mimeType: { type: 'string' },
          createdAt: { type: 'string' },
          completedAt: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['id', 'status'],
      },
      render: (_args, value) => {
        if (value.path) {
          return [{ type: 'text', text: `视频任务 ${value.id} 已完成（${value.model || 'video'}）：${value.path}（${Math.round((value.bytes || 0) / 1024)} KB）` }]
        }
        if (VIDEO_TERMINAL.has(value.status)) {
          return [{ type: 'text', text: `视频任务 ${value.id} 状态：${value.status}${value.error ? ` — ${value.error}` : ''}` }]
        }
        return [{
          type: 'text',
          text: `视频任务 ${value.id} 已提交，当前状态 ${value.status}，进度 ${value.progress ?? 0}。`
            + '网关看门狗会在后台继续跟踪并自动回写画布结果，无需再次调用 wujie_video_status（也可主动查询进度）。',
        }]
      },
    },
    timeoutMs: 5 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const model = textArg(args.model, 'model', { max: 200 })
      const prompt = textArg(args.prompt, 'prompt', { max: 40000 })
      const images = await localFilesArg(args.images, 'images', { max: 8 })
      const videos = await localFilesArg(args.videos, 'videos', { max: 1 })
      const audios = await localFilesArg(args.audios, 'audios', { max: 2 })
      const params = objectArg(args.params, 'params')
      const mergedParams = { ...(params || {}) }
      if (Array.isArray(args.loras) && args.loras.length > 0) mergedParams.loras = args.loras
      if (args.interpolation !== undefined) {
        if (!['off', '2x', '3x'].includes(args.interpolation)) throw new Error('参数 `interpolation` 只能是 "off"、"2x" 或 "3x"')
        mergedParams.interpolation = args.interpolation
      }
      const seconds = args.seconds === undefined || args.seconds === null ? undefined : Number(args.seconds)
      if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) throw new Error('参数 `seconds` 必须是正数')
      const size = sizeArg(args.size)
      const ratio = textArg(args.ratio, 'ratio', { required: false, max: 30 })
      const resolutionName = textArg(args.resolution_name, 'resolution_name', { required: false, max: 60 })
      const mode = textArg(args.mode, 'mode', { required: false, max: 100 })
      const waitSeconds = waitSecondsArg(args.waitSeconds, 'waitSeconds', 30)

      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const form = new FormData()
      form.append('model', model)
      form.append('prompt', prompt)
      if (mode !== undefined) form.append('mode', mode)
      if (seconds !== undefined) form.append('seconds', String(seconds))
      if (size !== undefined) form.append('size', size)
      if (ratio !== undefined) form.append('ratio', ratio)
      if (resolutionName !== undefined) form.append('resolution_name', resolutionName)
      if (Object.keys(mergedParams).length > 0) form.append('params', JSON.stringify(mergedParams))
      for (const file of images) await addFileToForm(form, 'image', file, exec.signal)
      for (const file of videos) await addFileToForm(form, 'videos', file, exec.signal)
      for (const file of audios) await addFileToForm(form, 'audios', file, exec.signal)

      const sourceNodeIds = mergeSourceNodeIds(exec.sourceNodeIds, await agentFindNodeIdsForFiles(base, headers, [...images, ...videos]))
      const jobId = await agentCreate(base, headers, {
        kind: 'video',
        title: agentJobTitle(prompt, '视频'),
        prompt,
        model,
        mode: mode || '',
        params: mergedParams,
        sourceNodeIds,
        expectedCount: 1,
        originWorkerId: exec.workerId || '',
      }, exec.signal)
      let created
      try {
        created = await requestJson(base, '/v1/videos', {
          method: 'POST',
          headers,
          body: form,
          timeoutMs: 60000,
          signal: exec.signal,
        })
      } catch (error) {
        if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: error?.message || String(error) })
        throw error
      }
      const id = typeof created?.id === 'string' ? created.id : ''
      if (!id) {
        if (jobId) await agentUpdate(base, headers, jobId, { state: 'failed', error: '网关没有返回视频任务 id' })
        throw new Error('无界画布网关接受了视频请求，但没有返回任务 id')
      }
      const onSnapshot = jobId
        ? (snap) => syncVideoJobSnapshot(base, settings, headers, jobId, snap, { active: true, owner: 'foreground' })
        : undefined
      if (waitSeconds <= 0) {
        if (jobId) await syncVideoJobSnapshot(base, settings, headers, jobId, snapshotOf(created, id), { active: false })
        return { ...snapshotOf(created, id), model, note: '任务已提交；画布任务由网关看门狗在后台跟踪，完成会自动回写结果，无需再次调用 wujie_video_status（也可主动查询）。' }
      }
      const snapshot = await waitForVideo(base, settings, headers, id, waitSeconds, exec.signal, onSnapshot)
      if (snapshot.model === undefined) snapshot.model = created?.model || model
      if (!VIDEO_TERMINAL.has(snapshot.status)) {
        // The blocking wait ended but the render is still alive: immediately
        // hand the job to the supervisor instead of leaving it orphaned.
        if (jobId) await agentUpdate(base, headers, jobId, { heartbeatAt: Date.now(), watchOwner: 'pending', watchdogPending: true })
        snapshot.note = '仍在生成；网关看门狗会在后台继续跟踪并自动回写结果，无需再次调用 wujie_video_status（也可主动查询）。'
      }
      return snapshot
    },
  })

  // ---- wujie_video_status -------------------------------------------------
  register({
    name: 'wujie_video_status',
    description:
      'Check a Wujie Canvas video task by id. Returns status, progress, error and timing. Optionally blocks up '
      + 'to waitSeconds (max 180) polling every few seconds. When the task is completed it downloads the video '
      + 'once to the plugin output directory and returns its local `path`. Statuses: queued / running / '
      + 'cancelling / completed / failed / cancelled.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id returned by wujie_generate_video.' },
        waitSeconds: { type: 'number', minimum: 0, maximum: 180, description: 'Poll up to this many seconds if the task is still running (default 0 = return immediately).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
          progress: { type: 'number' },
          phase: { type: 'string' },
          step: { type: 'number' },
          totalSteps: { type: 'number' },
          model: { type: 'string' },
          error: { type: 'string' },
          path: { type: 'string' },
          bytes: { type: 'integer' },
          mimeType: { type: 'string' },
          createdAt: { type: 'string' },
          completedAt: { type: 'string' },
          note: { type: 'string' },
        },
        required: ['id', 'status'],
      },
      render: (_args, value) => jsonRender(value),
    },
    timeoutMs: 4 * 60 * 1000,
    async execute(args = {}, exec = {}) {
      const id = textArg(args.id, 'id', { max: 200 })
      const waitSeconds = waitSecondsArg(args.waitSeconds, 'waitSeconds', 0)
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      const existingJob = await agentFindByTask(base, headers, id)
      const jobId = existingJob?.id || null
      const supervised = args._supervisor === true
      const activeWatcher = waitSeconds > 0 || supervised
      const onSnapshot = jobId
        ? (snap) => syncVideoJobSnapshot(base, settings, headers, jobId, snap, { active: activeWatcher, owner: supervised ? 'supervisor' : 'foreground' })
        : undefined
      let snapshot
      if (waitSeconds > 0) {
        snapshot = await waitForVideo(base, settings, headers, id, waitSeconds, exec.signal, onSnapshot)
      } else {
        snapshot = await readVideoSnapshot(base, settings, headers, id, exec.signal)
        if (jobId) await onSnapshot(snapshot)
      }
      if (jobId && !supervised && !VIDEO_TERMINAL.has(snapshot.status)) {
        // A user-facing wait that returned while still running hands ownership
        // to the background supervisor.
        await agentUpdate(base, headers, jobId, { heartbeatAt: Date.now(), watchOwner: 'pending', watchdogPending: true })
      }
      if (!VIDEO_TERMINAL.has(snapshot.status)) snapshot.note = '仍在生成；网关看门狗已在后台继续跟踪并会自动回写结果，也可再次调用 wujie_video_status 主动查询（waitSeconds 最长 180）。'
      return snapshot
    },
  })

  // ---- wujie_video_cancel -------------------------------------------------
  register({
    name: 'wujie_video_cancel',
    description:
      'Cancel a queued or running Wujie Canvas video task by id. Queued tasks become cancelled immediately; '
      + 'running tasks enter cancelling and are interrupted in ComfyUI. Returns the task snapshot.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Video task id returned by wujie_generate_video.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: { type: 'string' },
          progress: { type: 'number' },
          error: { type: 'string' },
        },
        required: ['id', 'status'],
      },
      render: (_args, value) => jsonRender(value),
    },
    timeoutMs: 60000,
    async execute(args = {}, exec = {}) {
      const id = textArg(args.id, 'id', { max: 200 })
      const base = await resolveGateway(settings, exec.signal)
      const headers = await consentHeaders(base, settings, exec.signal)
      let payload
      try {
        payload = await requestJson(base, `/v1/videos/${encodeURIComponent(id)}/cancel`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          json: {},
          timeoutMs: 45000,
          signal: exec.signal,
        })
      } catch (error) {
        if (error?.status === 404) throw new Error(`视频任务不存在：${id}`)
        throw error
      }
      const result = snapshotOf(payload, id)
      const existingJob = await agentFindByTask(base, headers, id)
      if (existingJob?.id) await syncVideoJobSnapshot(base, settings, headers, existingJob.id, result)
      return result
    },
  })

  registerToolkitAdapters({
    register, settings,
    textArg, integerArg, objectArg, sizeArg, waitSecondsArg,
    localFilesArg, addFileToForm, downloadResult, saveImagePayload,
    saveVideoContent, waitForVideo, snapshotOf, VIDEO_TERMINAL,
    requestJson, fetchOrThrow, consentHeaders, resolveGateway, trimmedBase,
    agentCreate, agentUpdate, agentFindNodeIdsForFiles, agentPublishImages,
    agentUploadMedia, syncVideoJobSnapshot, agentJobTitle, queueCanvasImages,
    runFfmpeg, probeMedia, FOUR_VIEW_PROMPT,
  })
}


// ---------------------------------------------------------------------------
// Canvas-agent gateway runner (business logic formerly in dsh-wujie-bridge).
// The DSH bridge now only forwards {tool,args} to /tools/execute; this runtime
// owns generation, video progress/cancel sync, file outputs and canvas jobs.
// ---------------------------------------------------------------------------
function mergeSourceNodeIds(explicit, discovered) {
  const out = []
  const seen = new Set()
  for (const list of [explicit, discovered]) {
    for (const raw of Array.isArray(list) ? list : []) {
      const id = String(raw || '').trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      out.push(id)
      if (out.length >= 16) return out
    }
  }
  return out
}

export function createWujieToolRunner(config = {}) {
  const tools = new Map()
  const fakeCtx = { tools: { register(tool) { tools.set(tool.name, tool); return () => {} } } }
  apply(fakeCtx, config)
  return {
    names: [...tools.keys()],
    list() {
      return [...tools.values()].map((tool) => ({
        name: tool.name,
        description: tool.description || "",
        timeoutMs: tool.timeoutMs || 0,
        // Expose the same argument contract the DSH adapter receives so other
        // agents can build valid calls from GET /tools without reading source.
        parameters: tool.parameters || { type: 'object', properties: {} },
        ...(tool.output && tool.output.schema ? { outputSchema: tool.output.schema } : {}),
      }))
    },
    async execute(name, args = {}, signal, context = {}) {
      const tool = tools.get(name)
      if (!tool) {
        const error = new Error('未知的画布工具：' + name)
        error.code = 'UNKNOWN_TOOL'
        throw error
      }
      return await tool.execute(args || {}, {
        signal,
        sourceNodeIds: Array.isArray(context && context.sourceNodeIds) ? context.sourceNodeIds : [],
        workerId: typeof context?.workerId === "string" ? context.workerId : "",
      })
    },
  }
}
