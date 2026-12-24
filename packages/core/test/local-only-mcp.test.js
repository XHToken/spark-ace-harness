import assert from 'node:assert/strict'
import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { McpServers } from '../src/mcp/servers.js'
import { SparkACEHarness } from '../src/engine/engine.js'
import { emptyTranscript } from '../src/engine/transcript.js'

test('local-only stdio servers are absent from custom model configs and pinned to the run snapshot', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'local-only-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true }))
  const servers = new McpServers({ directory })
  await servers.save('library', { command: 'python', localOnly: true })
  assert.equal(await servers.forRun(), null)
  await servers.save('regular', { command: 'node' })
  const remote = await servers.forRun({ localModel: false })
  assert.deepEqual(Object.keys(remote.config.mcpServers), ['regular'])
  const local = await servers.forRun({ localModel: true })
  await servers.setEnabled('library', false)
  assert.equal(local.localOnly, true)
  assert.equal(local.config.mcpServers.library.env.SPARKACEHARNESS_LOCAL_ONLY, '1')
  assert.equal((await servers.forRun({ localModel: true })).localOnly, false)
  await assert.rejects(servers.save('bad', { url: 'https://example.org', localOnly: true }))
})

test('a conversation exposed to a local-only server cannot be resumed on a custom model', async () => {
  const engine = Object.create(SparkACEHarness.prototype)
  const conversation = { ...emptyTranscript(), id: 'test', title: 'test' }
  engine.conversations = { get: async () => conversation, save: async () => {}, directory: () => '.', pendingWrites: new Map() }
  engine.current = { model: { source: 'local' } }
  engine.attach = async () => []
  engine.runs = new Map()
  engine.endpoint = () => ({})
  engine.catalog = async () => ({})
  engine.mcp = { forRun: async ({ localModel }) => ({ localOnly: localModel }) }
  engine.instructions = { get: async () => { throw Error('end of fixture') } }
  const run = async () => {
    const events = []
    for await (const event of engine.send({ conversationId: 'test', text: 'request' })) events.push(event)
    return events.at(-1).error
  }
  assert.match(await run(), /end of fixture/)
  assert.equal(conversation.localOnly, true)
  engine.current.model.source = 'custom'
  engine.endpoint = () => assert.fail('must refuse before resolving the custom endpoint')
  assert.match(await run(), /MCP/)
})

test('optional stdio library handles root aliases, nested links and scoped lookups', t => {
  const candidates = process.platform === 'win32' ? ['py', 'python'] : ['python3']
  const python = [process.env.PYTHON, ...candidates].filter(Boolean).find(command => {
    const probe = spawnSync(command, ['-I', '-B', '-c', 'import sys; sys.exit(sys.version_info < (3,11))'],
      { windowsHide: true, timeout: 10000 })
    return probe.status === 0
  })
  if (!python) return t.skip('Optional Python 3.11+ is unavailable')
  const script = fileURLToPath(new URL('../../../examples/local-library/test_server.py', import.meta.url))
  const result = spawnSync(python, ['-I', '-B', script], { windowsHide: true, encoding: 'utf8', timeout: 30000 })
  assert.equal(result.status, 0, result.stderr)
})
