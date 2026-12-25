import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { buildFtsQuery, tokenizeForIndex } from '../src/knowledge/tokenize.js'
import { KnowledgeStore } from '../src/knowledge/store.js'
import {
  canonicalRoot,
  extractHtmlMarkdown,
  extractEmlSections,
  extractEmlDocument,
  isAllowedWebIp,
  isPublicIp,
  scanLocalFolder,
  validatePublicWebUrl,
} from '../src/knowledge/ingest.js'
import { KnowledgeService } from '../src/knowledge/service.js'
import { parseJsonObject } from '../src/knowledge/synthesizer.js'
import { ConversationStore } from '../src/engine/store.js'
import { deliverableProblem } from '../src/policy/delivery-check.js'

test('parseJsonObject extracts the first balanced JSON object even with trailing text or braces', () => {
  const raw = '{"summary":"结论 {内部括号}","points":[{"kind":"共识","text":"ok","refs":[1]}]} 补充说明 {"extra":true}'
  const parsed = parseJsonObject(raw)
  assert.equal(parsed.summary, '结论 {内部括号}')
  assert.equal(parsed.points.length, 1)
})

test('tokenizer handles Chinese, short 2-char terms, and English identifiers cleanly', () => {
  const indexed = tokenizeForIndex('星港项目二期算力预算上限38.5万元 FIN-2026-0891')
  assert.ok(indexed.includes('星港'))
  assert.ok(indexed.includes('预算'))
  assert.ok(indexed.includes('fin'))
  assert.ok(indexed.includes('0891'))

  const { terms, ftsQuery } = buildFtsQuery('请问星港项目的预算上限是多少？')
  assert.ok(terms.includes('星港'))
  assert.ok(terms.includes('预算'))
  assert.ok(ftsQuery.includes('"预算"'))
})

test('defuddle extracts clean Markdown from noisy HTML pages', async () => {
  const html = `<!doctype html><html><head><title>Spark-ACE Architecture</title></head><body>
    <nav><a href="/">Home</a><a href="/pricing">Pricing</a></nav>
    <article><h1>Edge-Native Harness</h1><p>Spark-X2.6-1.7B achieves 90% office usability offline on a laptop.</p></article>
    <footer>Copyright 2026</footer>
  </body></html>`
  const extracted = await extractHtmlMarkdown(html, 'https://example.org/arch')
  assert.equal(extracted.title, 'Spark-ACE Architecture')
  assert.match(extracted.content, /90% office usability offline/)
})

test('URL and IP guards block private networks, localhost, credentials, and non-HTTPS', () => {
  assert.equal(isPublicIp('8.8.8.8'), true)
  assert.equal(isPublicIp('127.0.0.1'), false)
  assert.equal(isPublicIp('10.0.0.5'), false)
  assert.equal(isPublicIp('192.168.1.1'), false)
  assert.equal(isPublicIp('169.254.169.254'), false)
  assert.equal(isPublicIp('172.16.0.1'), false)
  assert.equal(isPublicIp('::1'), false)
  assert.equal(isAllowedWebIp('10.0.98.12'), true)
  assert.equal(isAllowedWebIp('192.168.1.1'), false)

  assert.equal(validatePublicWebUrl('https://docs.example.org/guide').href, 'https://docs.example.org/guide')
  assert.equal(validatePublicWebUrl('https://10.0.98.12/internal').hostname, '10.0.98.12')
  for (const bad of [
    'http://docs.example.org/guide',
    'https://localhost/secret',
    'https://127.0.0.1/secret',
    'https://user:pass@docs.example.org/',
    'https://docs.example.org:8443/internal',
  ]) {
    assert.throws(() => validatePublicWebUrl(bad))
  }
})

test('canonicalRoot resolves macOS/OS temp aliases while scanLocalFolder blocks nested symlinks', async t => {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-symlink-'))
  t.after(() => fs.rm(base, { recursive: true, force: true }))

  const notesDir = path.join(base, 'notes')
  const outsideDir = path.join(base, 'outside')
  await fs.mkdir(notesDir)
  await fs.mkdir(outsideDir)
  await fs.writeFile(path.join(notesDir, 'ok.md'), 'Project Orbit ships in May', 'utf8')
  const secretPath = path.join(outsideDir, 'secret.txt')
  await fs.writeFile(secretPath, 'TOP_SECRET_CANARY', 'utf8')

  try {
    await fs.symlink(secretPath, path.join(notesDir, 'escape.txt'))
    await fs.symlink(outsideDir, path.join(notesDir, 'escape-dir'))
  } catch {
    return t.skip('Symlink creation unavailable in this environment')
  }

  const root = await canonicalRoot(notesDir)
  const files = await scanLocalFolder(root)
  assert.deepEqual(files.map(f => f.relPath), ['ok.md'])
})

test('mail source indexes EML locally without preparing the managed Python runtime', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mail-'))
  const mailDir = path.join(dir, 'mail')
  await fs.mkdir(mailDir)
  const eml = [
    'From: Alice <alice@example.com>',
    'To: Bob <bob@example.com>',
    'Subject: =?UTF-8?B?5Lya6K6u56Gu6K6k?=',
    'Date: Wed, 24 Dec 2026 10:00:00 +0800',
    'Content-Type: text/plain; charset=utf-8',
    '',
    '星港项目二期将在本周完成验收。',
  ].join('\r\n')
  await fs.writeFile(path.join(mailDir, 'message.eml'), eml, 'utf8')
  const kb = new KnowledgeService({ dataDir: dir, python: null, pythonStatus: { state: 'failed' }, settings: () => ({ model: { source: 'custom' } }) })
  t.after(() => kb.close())
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await kb.initialize()

  const sections = extractEmlSections(Buffer.from(eml, 'utf8'))
  assert.match(sections[0].text, /主题：会议确认/)
  assert.match(sections[0].text, /星港项目二期/)
  const mailDocument = extractEmlDocument(Buffer.from(eml, 'utf8'))
  assert.equal(mailDocument.metadata.senderAddress, 'alice@example.com')
  assert.equal(mailDocument.metadata.parentIds.length, 0)

  const source = await kb.addMailFolder(mailDir)
  assert.equal(source.kind, 'mail')
  assert.equal(source.docCount, 1)
  const result = kb.search({ query: '星港项目 验收' })
  assert.equal(result.hits.length, 1)
  assert.match(result.hits[0].text, /星港项目二期/)
  const threads = kb.mailThreads({ query: '会议确认' })
  assert.equal(threads.length, 1)
  assert.equal(threads[0].messages[0].senderAddress, 'alice@example.com')
})

test('KnowledgeStore persists sources, incremental docs, BM25 FTS5 search, notes, and topics', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-store-'))
  const store = new KnowledgeStore(path.join(dir, 'library.db'))
  t.after(() => store.close())
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const src = store.createSource({ kind: 'folder', name: '项目文档', uri: path.join(dir, 'docs') })
  const doc1 = store.upsertDocument(src.id, {
    relPath: '周报.md',
    title: '星港项目周报.md',
    ext: '.md',
    sizeBytes: 120,
    mtimeMs: 1000,
    sha256: 'sha1',
    chunks: [{ location: '正文', text: '星港项目二期计划于2026年12月30日上线，项目负责人为陈明远。' }],
  })
  const doc2 = store.upsertDocument(src.id, {
    relPath: '预算.txt',
    title: '预算审批单.txt',
    ext: '.txt',
    sizeBytes: 90,
    mtimeMs: 1000,
    sha256: 'sha2',
    chunks: [{ location: '正文', text: '星港项目二期算力预算上限为38.5万元，审批单号FIN-2026-0891。' }],
  })
  store.refreshSourceStats(src.id, null)

  const hits = store.searchChunks({ query: '星港项目预算上限是多少', limit: 5 })
  assert.ok(hits.length >= 1)
  assert.equal(hits[0].title, '预算审批单.txt')

  // Short 2-char Chinese query must match
  const shortHits = store.searchChunks({ query: '上线', limit: 5 })
  assert.equal(shortHits.length, 1)
  assert.equal(shortHits[0].title, '星港项目周报.md')

  // Disabling source excludes it from search immediately
  store.setSourceEnabled(src.id, false)
  assert.equal(store.searchChunks({ query: '预算', limit: 5 }).length, 0)
  store.setSourceEnabled(src.id, true)

  // Save notes & synthesize topic; updating source doc marks note & topic stale
  store.saveNote(doc1, { docSha256: 'sha1', modelId: 'local-1.7b', summary: '二期12月30日上线', tags: ['星港'], facts: [] })
  store.saveNote(doc2, { docSha256: 'sha2', modelId: 'local-1.7b', summary: '预算上限38.5万', tags: ['预算'], facts: [] })
  const topicId = store.saveTopic({
    name: '星港全景',
    modelId: 'local-1.7b',
    summary: '上线与预算已明确',
    points: [{ kind: '共识', text: '12月30日上线且预算38.5万', refs: [1, 2] }],
    docIds: [doc1, doc2],
  })
  assert.equal(store.listTopics().find(x => x.id === topicId)?.stale, false)

  // Updating doc1 content invalidates topic & marks note stale
  store.upsertDocument(src.id, {
    relPath: '周报.md',
    title: '星港项目周报.md',
    ext: '.md',
    sizeBytes: 130,
    mtimeMs: 2000,
    sha256: 'sha1-updated',
    chunks: [{ location: '正文', text: '星港项目二期调整为2027年1月5日上线。' }],
  })
  assert.equal(store.getDocumentDetail(doc1).note.stale, true)
  assert.equal(store.listTopics().find(x => x.id === topicId)?.stale, true)
})

test('KnowledgeService end-to-end: upload, sample import, local Q&A, note/topic distillation, custom redaction preview, and isolated chat', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-service-'))

  // Stand-in local & custom OpenAI-compatible model server
  const receivedBodies = []
  const modelServer = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    receivedBodies.push(body)
    const sys = body.messages[0]?.content || ''
    let content = '根据资料，星港项目二期预算上限为 38.5 万元 [1]。'
    if (sys.includes('结构化知识笔记')) {
      content = JSON.stringify({
        summary: '本文记录了星港项目二期的关键节点与负责人。',
        tags: ['星港项目', '里程碑'],
        facts: [{ kind: '决策', text: '目标上线日期为2026年12月30日', ref: 1, quote: '目标上线日期：2026年12月30日' }],
      })
    } else if (sys.includes('跨文档主题综合助手')) {
      content = JSON.stringify({
        summary: '跨文档确认了上线节点与预算边界。',
        points: [{ kind: '共识', text: '项目二期预算 38.5 万、12月30日上线', refs: [1, 2] }],
      })
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
  await new Promise(resolve => modelServer.listen(0, '127.0.0.1', resolve))
  t.after(() => { modelServer.closeAllConnections(); modelServer.close() })
  const baseUrl = `http://127.0.0.1:${modelServer.address().port}/v1`

  const conversations = new ConversationStore(dir)
  let activeModel = { source: 'local', id: 'spark-x2.6-1.7b' }
  const fakeEngine = {
    dataDir: dir,
    conversations,
    python: null,
    pythonStatus: { state: 'idle' },
    settings: () => ({ model: activeModel }),
    models: {
      endpoint: () => ({ baseUrl, modelId: 'spark-x2.6-1.7b', providerKey: 'local-key', outputTokenLimit: 4096 }),
    },
    snapshot: id => conversations.get(id),
  }

  const kb = new KnowledgeService(fakeEngine)
  kb.defaultDocsDir = path.join(dir, 'default-docs')
  await kb.initialize()
  t.after(() => kb.close())
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  // 1. Import samples + upload custom file to default knowledge folder
  await kb.importSamples()
  const uploaded = await kb.uploadFilesToDefault([
    { name: '架构说明.md', buffer: Buffer.from('# 架构说明\n端侧模型运行于离线环境，默认零云端外发。', 'utf8') },
  ])
  assert.deepEqual(uploaded.saved, ['架构说明.md'])
  const overview = kb.overview()
  assert.equal(overview.stats.docCount, 4)

  // 2. Local model Q&A with citations
  const qa = await kb.ask({ query: '星港项目预算上限是多少？' })
  assert.equal(qa.cited, true)
  assert.ok(qa.hits.length >= 1)
  assert.match(qa.answer, /38\.5/)

  // 3. Distill 2 document notes + synthesize cross-doc topic
  const docs = kb.listDocuments({})
  const note1 = await kb.distillDocumentNote(docs[0].id)
  const note2 = await kb.distillDocumentNote(docs[1].id)
  assert.ok(note1.note.summary.length > 0)
  assert.ok(note2.note.summary.length > 0)
  const topic = await kb.createOrRefreshTopic({ name: '星港二期综合', docIds: [docs[0].id, docs[1].id] })
  assert.equal(topic.docs.length, 2)
  assert.ok(topic.points.length >= 1)

  // 4. Save Q&A as Markdown note back into default knowledge folder
  const savedNote = await kb.saveNoteDocument({ title: '预算结论沉淀', content: qa.answer, tags: ['预算'] })
  assert.ok(savedNote.fileName.endsWith('.md'))
  assert.equal(kb.overview().stats.docCount, 5)

  // 5. Switch to custom model -> requires preview & runs local redaction callback before egress
  activeModel = { source: 'custom', baseUrl, modelId: 'cloud-test', apiKey: 'k', contextWindow: 32768, outputTokenLimit: 4096 }
  const previewRes = await kb.ask({ query: '审批人周建华批准了多少预算？' })
  assert.ok(previewRes.preview?.token)
  const confirmed = await kb.confirmCustomAsk({
    token: previewRes.preview.token,
    selectedRefs: previewRes.preview.hits.map(h => h.ref),
    redact: true,
    redactFn: async text => ({ output: text.replaceAll('周建华', '[姓名_1]') }),
  })
  assert.equal(confirmed.redacted, true)
  const lastSent = JSON.stringify(receivedBodies.at(-1))
  assert.ok(!lastSent.includes('周建华'), 'Sensitive name must be redacted before egress')
  assert.ok(lastSent.includes('[姓名_1]'))

  // 6. Chat-mode library turns stay isolated from normal conversation.messages
  activeModel = { source: 'local', id: 'spark-x2.6-1.7b' }
  const conv = await conversations.create({ workspace: dir })
  const chatTurn = await kb.askInChat(conv.id, { text: '星港项目负责人是谁？' })
  assert.ok(chatTurn.turn?.answer)
  const rawConv = await conversations.get(conv.id)
  assert.equal(rawConv.messages.length, 0, 'Ordinary harness transcript must stay untouched')
  const view = await kb.chatView(conv.id)
  assert.equal(view.libraryTurns.length, 1)
})

test('Python helper extracts Office docs and exports deliverable-validated docx/xlsx when managed Python exists', async t => {
  const managedPy = path.join(os.homedir(), '.sparkaceharness', 'runtime', 'python', 'bin', 'python')
  const hasPy = await fs.stat(managedPy).then(() => true, () => false)
  if (!hasPy) return t.skip('Managed Python runtime not provisioned on this runner')

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-office-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  const kb = new KnowledgeService({
    dataDir: dir,
    conversations: new ConversationStore(dir),
    python: { pythonExecutable: managedPy, prepare: async () => {} },
    pythonStatus: { state: 'ready' },
    settings: () => ({ model: { source: 'local', id: 'spark-x2.6-1.7b' } }),
    models: {},
    snapshot: async () => ({}),
  })
  kb.defaultDocsDir = path.join(dir, 'default-docs')
  await kb.initialize()
  t.after(() => kb.close())

  const docx = await kb.exportAnswer({
    format: 'docx',
    title: '星港项目简报',
    question: '预算上限是多少？',
    answer: '预算上限为 38.5 万元 [1]。',
    citations: [{ sourceName: '示例', title: '预算审批单.txt', location: '正文', text: '预算上限：38.5万元' }],
  })
  assert.equal(deliverableProblem(docx.name, Buffer.from(docx.content, 'base64')), null)

  const xlsx = await kb.exportAnswer({
    format: 'xlsx',
    title: '星港项目台账',
    question: '预算上限是多少？',
    answer: '预算上限为 38.5 万元 [1]。',
    citations: [{ sourceName: '示例', title: '预算审批单.txt', location: '正文', text: '预算上限：38.5万元' }],
  })
  assert.equal(deliverableProblem(xlsx.name, Buffer.from(xlsx.content, 'base64')), null)

  // Now feed the generated .docx & .xlsx right back into defaultDocsDir and verify full binary extraction + FTS5 search!
  await kb.uploadFilesToDefault([
    { name: '回流测试简报.docx', buffer: Buffer.from(docx.content, 'base64') },
    { name: '回流测试台账.xlsx', buffer: Buffer.from(xlsx.content, 'base64') },
  ])
  const docxHit = kb.search({ query: '38.5 万元' })
  assert.ok(docxHit.hits.some(h => h.title === '回流测试简报.docx'))
  assert.ok(docxHit.hits.some(h => h.title === '回流测试台账.xlsx'))
})
