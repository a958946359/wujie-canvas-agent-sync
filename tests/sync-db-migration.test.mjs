import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { id, version } from '../index.js'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('plugin.json', root), 'utf8'))
const clientSource = readFileSync(new URL('index.js', root), 'utf8')

test('release version is consistent across client and plugin manifest', () => {
  assert.equal(id, 'canvas-agent')
  assert.equal(version, '2.1.4')
  assert.equal(manifest.id, id)
  assert.equal(manifest.version, version)
})

test('existing canvas databases are upgraded in place when media stores are missing', () => {
  // Regression guard for the Kano embedded WebView failure: an existing DB with only
  // app_state never fires onupgradeneeded on a plain indexedDB.open(DB_NAME) again.
  const required = clientSource.match(/const REQUIRED_STORES = \[([^\]]+)\];/)?.[1] || ''
  for (const store of ['app_state', 'image_files', 'image_previews', 'media_files']) {
    assert.match(required, new RegExp('"' + store + '"'))
  }
  assert.match(clientSource, /async function openDb\(\) \{/)
  assert.match(clientSource, /openDbAtVersion\(nextVersion\)/)
  assert.match(clientSource, /db\.version \+ 1/)
  assert.match(clientSource, /REQUIRED_STORES\.filter\(\(store\) => !db\.objectStoreNames\.contains\(store\)\)/)
  assert.match(clientSource, /db\.objectStoreNames\.contains\(store\)\) db\.createObjectStore\(store\)/)
  assert.match(clientSource, /request\.onblocked = \(\) => \{/)
  assert.match(clientSource, /升级画布数据库超时/)
})
