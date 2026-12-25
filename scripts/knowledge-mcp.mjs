import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SparkACEHarness } from '../packages/core/src/index.js'

const dataDir = process.env.SPARKACEHARNESS_HOME || path.join(os.homedir(), '.sparkaceharness')
const resourcesDir = process.env.SPARKACEHARNESS_RESOURCES || fileURLToPath(new URL('../resources/', import.meta.url))
const engine = await SparkACEHarness.open({ dataDir, resourcesDir })
const cliArgs = process.argv.slice(2)
const authorizedSources = new Set(cliArgs.flatMap((arg, index) => arg === '--source' && cliArgs[index + 1] ? [cliArgs[index + 1]] : []))
const allowAll = cliArgs.includes('--all-enabled')

const tools = [
  { name: 'kb_sources', description: 'List enabled local knowledge sources', inputSchema: { type: 'object', properties: {} } },
  { name: 'kb_search', description: 'Search local knowledge excerpts', inputSchema: { type: 'object', properties: { query: { type: 'string' }, sourceId: { type: 'string' } }, required: ['query'] } },
  { name: 'kb_evidence', description: 'Read a complete indexed document by id', inputSchema: { type: 'object', properties: { docId: { type: 'string' } }, required: ['docId'] } },
  { name: 'kb_threads', description: 'Find local email threads', inputSchema: { type: 'object', properties: { query: { type: 'string' }, sourceId: { type: 'string' } } } },
  { name: 'kb_decision', description: 'Find explicit decisions in local email', inputSchema: { type: 'object', properties: { query: { type: 'string' }, sourceId: { type: 'string' } } } },
  { name: 'kb_statistics', description: 'Compute local daily report statistics', inputSchema: { type: 'object', properties: { query: { type: 'string' }, sourceId: { type: 'string' } } } },
]

function response(id, value, tool = false) {
  return { jsonrpc: '2.0', id, result: tool ? { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] } : value }
}

async function callTool(name, args = {}) {
  const sources = engine.knowledge.overview().sources.filter(source => source.enabled)
  const permitted = sourceId => allowAll ? sources.some(source => source.id === sourceId) : authorizedSources.has(sourceId)
  const scoped = sourceId => {
    if (!sourceId || !permitted(sourceId)) throw new Error('此 MCP 会话没有授权该知识库来源，请使用 --source SOURCE_ID')
    return sourceId
  }
  if (name === 'kb_sources') return allowAll ? sources : sources.filter(source => authorizedSources.has(source.id))
  if (name === 'kb_search') return engine.knowledge.search({ query: args.query, sourceId: scoped(args.sourceId) })
  if (name === 'kb_evidence') {
    const detail = engine.knowledge.mailEvidence(args.docId)
    if (!permitted(detail.sourceId)) throw new Error('此 MCP 会话没有授权该文档所属来源')
    return detail
  }
  if (name === 'kb_threads') return engine.knowledge.mailThreads({ ...args, sourceId: scoped(args.sourceId) })
  if (name === 'kb_decision') return engine.knowledge.mailDecision({ ...args, sourceId: scoped(args.sourceId) })
  if (name === 'kb_statistics') return engine.knowledge.statistics({ ...args, sourceId: scoped(args.sourceId) })
  throw new Error(`Unknown knowledge tool: ${name}`)
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  const lines = buffer.split(/\r?\n/)
  buffer = lines.pop() || ''
  for (const line of lines) {
    if (!line.trim()) continue
    void (async () => {
      const request = JSON.parse(line)
      try {
        if (request.method === 'initialize') process.stdout.write(JSON.stringify(response(request.id, { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'sparkaceharness-knowledge', version: '0.1.0' } })) + '\n')
        else if (request.method === 'tools/list') process.stdout.write(JSON.stringify(response(request.id, { tools })) + '\n')
        else if (request.method === 'tools/call') process.stdout.write(JSON.stringify(response(request.id, await callTool(request.params?.name, request.params?.arguments), true)) + '\n')
        else if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'Method not found' } }) + '\n')
      } catch (error) {
        if (request.id !== undefined) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, error: { code: -32000, message: error.message } }) + '\n')
      }
    })()
  }
})
process.stdin.on('end', async () => { await engine.close() })
