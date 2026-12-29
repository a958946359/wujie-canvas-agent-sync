import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createWujieToolRunner, ffprobeCandidates } from '../gateway/tool-runtime.js'

// This map is the public contract. The DSH bridge keeps its own test with the
// same required-argument snapshot so the two static declarations cannot drift
// silently when either side adds or renames a tool.
const REQUIRED = {
  wujie_list_models: [],
  wujie_model_schema: ['model'],
  wujie_generate_image: ['model', 'prompt'],
  wujie_edit_image: ['model', 'prompt', 'images'],
  wujie_generate_video: ['model', 'prompt'],
  wujie_video_status: ['id'],
  wujie_video_cancel: ['id'],
  wujie_list_loras: [],
  wujie_image_upscale: ['image'],
  wujie_four_view: ['image'],
  wujie_image_transform: ['image', 'operation'],
  wujie_video_interpolate: ['video'],
  wujie_video_upscale: ['video'],
  wujie_video_frame: ['video'],
  wujie_video_reference_prepare: ['images'],
}

const runner = createWujieToolRunner({})

test('gateway exposes exactly the 15 contracted tools', () => {
  assert.deepEqual([...runner.names].sort(), Object.keys(REQUIRED).sort())
  assert.equal(runner.names.length, 15)
})

test('every gateway tool has discoverable object parameters and a safe required list', () => {
  for (const tool of runner.list()) {
    assert.equal(typeof tool.name, 'string')
    assert.ok(tool.description.length > 0, `${tool.name} description`)
    assert.equal(tool.timeoutMs > 0, true, `${tool.name} timeoutMs`)
    assert.equal(tool.parameters?.type, 'object', `${tool.name} parameters.type`)
    assert.equal(typeof tool.parameters.properties, 'object', `${tool.name} properties`)
    const required = tool.parameters.required || []
    assert.deepEqual([...required].sort(), [...REQUIRED[tool.name]].sort(), `${tool.name} required contract`)
    for (const key of required) assert.ok(Object.hasOwn(tool.parameters.properties, key), `${tool.name}.${key} declared`)
    assert.equal(JSON.stringify(tool.parameters).includes('function'), false)
    assert.doesNotThrow(() => JSON.stringify(tool.parameters))
  }
})

test('all 15 tools expose an outputSchema and generation tools declare bounded loras stacks', () => {
  const tools = new Map(runner.list().map((tool) => [tool.name, tool]))
  for (const name of Object.keys(REQUIRED)) {
    const schema = tools.get(name).outputSchema
    assert.equal(schema?.type, 'object', `${name} outputSchema.type`)
    assert.equal(typeof schema.properties, 'object', `${name} outputSchema.properties`)
  }
  for (const name of ['wujie_generate_image', 'wujie_edit_image', 'wujie_generate_video']) {
    const loras = tools.get(name).parameters.properties.loras
    assert.equal(loras.type, 'array')
    assert.equal(loras.maxItems, 10)
    assert.deepEqual(loras.items.required, ['name'])
  }
  const up = tools.get('wujie_video_upscale')
  assert.match(up.description, /upscale/i)
  assert.equal(JSON.stringify(up).includes('video-esrgan_2x'), false)
})

test('ffprobe resolution prefers explicit override, then ffmpeg sibling, then PATH', () => {
  assert.deepEqual(ffprobeCandidates({}, 'win32'), ['ffprobe'])
  assert.deepEqual(ffprobeCandidates({ WUJIE_FFMPEG: 'C:\\tools\\ffmpeg\\bin\\ffmpeg.exe' }, 'win32'), [
    'C:\\tools\\ffmpeg\\bin\\ffprobe.exe', 'ffprobe',
  ])
  assert.deepEqual(ffprobeCandidates({ WUJIE_FFMPEG: '/opt/ffmpeg/bin/ffmpeg', WUJIE_FFPROBE: '/custom/ffprobe' }, 'linux'), [
    '/custom/ffprobe', '/opt/ffmpeg/bin/ffprobe', 'ffprobe',
  ])
  assert.deepEqual(ffprobeCandidates({ WUJIE_FFMPEG: 'ffmpeg', WUJIE_FFPROBE: 'ffprobe' }, 'linux'), ['ffprobe'])
})

test('marketplace gateway modules use static ESM imports only (no computed dynamic import)', () => {
  // The marketplace scanner hard-blocks dynamic import(), including cache-busting
  // template literals. Keep the runtime graph statically analyzable.
  const files = [
    '../gateway/index.js',
    '../gateway/assistant.js',
    '../gateway/tool-runtime.js',
    '../gateway/toolkit-adapters.js',
    '../gateway/video-supervisor.js',
  ]
  for (const relative of files) {
    const source = readFileSync(new URL(relative, import.meta.url), 'utf8')
    assert.equal(/\bimport\s*\(/.test(source), false, `${relative} must not contain dynamic import()`)
  }
  const gateway = readFileSync(new URL('../gateway/index.js', import.meta.url), 'utf8')
  const runtime = readFileSync(new URL('../gateway/tool-runtime.js', import.meta.url), 'utf8')
  // Version query strings keep Node ESM cache-busting synchronous and static;
  // the marketplace scan check is tracked separately before any submission.
  assert.match(gateway, /import \{ createWujieToolRunner \} from "\.\/tool-runtime\.js(?:\?rev=[\w.-]+)?";/)
  assert.match(gateway, /import \{ createLimiter, createVideoSupervisor, isJobLive \} from "\.\/video-supervisor\.js(?:\?rev=[\w.-]+)?";/)
  assert.match(runtime, /import \{ registerToolkitAdapters \} from '\.\/toolkit-adapters\.js'/)
})
