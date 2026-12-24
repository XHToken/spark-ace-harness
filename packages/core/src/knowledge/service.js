import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readJson, writeJson } from '../engine/store.js'
import { deliverableProblem } from '../policy/delivery-check.js'
import {
  ALL_SUPPORTED_EXTS,
  BINARY_EXTS,
  HTML_EXTS,
  canonicalRoot,
  chunkSections,
  extractHtmlMarkdown,
  fetchPublicWebDocument,
  runPythonHelper,
  scanLocalFolder,
  sha256File,
} from './ingest.js'
import { KnowledgeStore } from './store.js'
import { KnowledgeSynthesizer } from './synthesizer.js'

const SAMPLE_DOCS = [
  {
    name: '星港项目二期周报.md',
    content: `# 星港项目二期周报（示例资料）

- **项目负责人**：陈明远
- **目标上线日期**：2026年12月30日
- **本周进展**：端侧 1.7B 模型离线问答已完成 20 项办公场景回归，交付可用率达到 90%。
- **待办事项**：
  1. 李晓峰：12月26日前完成 Windows 集显 Vulkan 驱动兼容性回归。
  2. 王思琪：12月28日前输出客户试点验收清单与培训手册。
- **当前风险**：部分客户内网文档仅支持离线导出，需确保本地知识库支持 Word / Excel / PDF / Markdown 无网索引。
`,
  },
  {
    name: '星港项目预算审批单.txt',
    content: `审批单号：FIN-2026-0891
归属项目：星港项目二期
预算上限：38.5万元（含测试终端采购 24 万元、外场联调差旅 8.5 万元、预备金 6 万元）
最终审批人：周建华
审批状态：已通过
备注：任何单笔超 5 万元支出需提前 3 个工作日书面报备财务部。
`,
  },
  {
    name: '星港交付里程碑.csv',
    content: `阶段,任务名称,负责人,目标日期,状态
M1,端侧原型验证,陈明远,2026-12-10,已完成
M2,跨格式办公联调,李晓峰,2026-12-22,进行中
M3,试点验收手册,王思琪,2026-12-28,进行中
M4,全量灰度发布,陈明远,2026-12-30,待开始
`,
  },
]

function safeFileName(name) {
  const base = path.basename(String(name || '')).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim()
  return base || `note-${Date.now()}.md`
}

export class KnowledgeService {
  constructor(engine) {
    this.engine = engine
    this.dataDir = path.join(engine.dataDir, 'knowledge')
    this.defaultDocsDir = path.join(os.homedir(), 'SparkACEHarness', 'knowledge-docs')
    this.store = null
    this.synthesizer = new KnowledgeSynthesizer(engine)
    this.buildState = { running: false, sourceId: null, sourceName: '', processed: 0, total: 0, errors: [] }
    this.buildListeners = new Set()
    this.buildTail = Promise.resolve()
    this.refreshTimer = null
    this.activeChatIds = new Set()
    this.exports = new Map()
  }

  async initialize() {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 })
    await fs.mkdir(this.defaultDocsDir, { recursive: true })
    const resolvedDefault = await fs.realpath(this.defaultDocsDir)
    this.defaultDocsDir = resolvedDefault
    this.store = new KnowledgeStore(path.join(this.dataDir, 'library.db'))

    const existingDefault = this.store.listSources().find(s => s.kind === 'default')
    if (!existingDefault) {
      this.store.createSource({ kind: 'default', name: '我的知识目录', uri: this.defaultDocsDir })
    }
    this.#applyRefreshSchedule()
  }

  async close() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
    await this.buildTail.catch(() => {})
    await this.synthesizer.close()
    this.store?.close()
    this.store = null
  }

  onBuildChange(listener) {
    this.buildListeners.add(listener)
    return () => this.buildListeners.delete(listener)
  }

  #emitBuild(patch) {
    this.buildState = { ...this.buildState, ...patch }
    for (const fn of this.buildListeners) {
      try { fn(this.buildState) } catch {}
    }
  }

  #ensurePythonExecutable() {
    const py = this.engine.python?.pythonExecutable
    if (!py) throw new Error('托管 Python 运行时尚未就绪，请稍候片刻重试')
    return py
  }

  async #ensurePythonReady() {
    if (this.engine.pythonStatus?.state !== 'ready') {
      await this.engine.python.prepare()
      this.engine.pythonStatus = { state: 'ready' }
    }
    return this.#ensurePythonExecutable()
  }

  overview() {
    const sources = this.store.listSources()
    const totalDocs = sources.reduce((sum, s) => sum + s.docCount, 0)
    const totalChunks = sources.reduce((sum, s) => sum + s.chunkCount, 0)
    const totalNotes = sources.reduce((sum, s) => sum + s.noteCount, 0)
    const topics = this.store.listTopics()
    const refreshPlan = this.getRefreshPlan()
    return {
      defaultDir: this.defaultDocsDir,
      sources,
      stats: {
        sourceCount: sources.length,
        enabledSourceCount: sources.filter(s => s.enabled).length,
        docCount: totalDocs,
        chunkCount: totalChunks,
        noteCount: totalNotes,
        topicCount: topics.length,
      },
      build: this.buildState,
      refreshPlan,
    }
  }

  getRefreshPlan() {
    return this.store.getMeta('refreshPlan', { enabled: false, intervalMinutes: 60, includeWeb: false, lastRunAt: 0 })
  }

  saveRefreshPlan(patch) {
    const current = this.getRefreshPlan()
    const enabled = Boolean(patch?.enabled)
    const intervalMinutes = Number(patch?.intervalMinutes ?? current.intervalMinutes)
    if (!Number.isSafeInteger(intervalMinutes) || intervalMinutes < 5 || intervalMinutes > 1440) {
      throw new Error('刷新间隔需在 5 到 1440 分钟之间')
    }
    const next = {
      enabled,
      intervalMinutes,
      includeWeb: Boolean(patch?.includeWeb ?? current.includeWeb),
      lastRunAt: current.lastRunAt || 0,
    }
    this.store.setMeta('refreshPlan', next)
    this.#applyRefreshSchedule()
    return next
  }

  #applyRefreshSchedule() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
    const plan = this.getRefreshPlan()
    if (!plan.enabled) return
    this.refreshTimer = setInterval(() => {
      void this.#tickRefresh()
    }, 60_000)
    this.refreshTimer.unref()
  }

  async #tickRefresh() {
    const plan = this.getRefreshPlan()
    if (!plan.enabled || this.buildState.running) return
    if (Date.now() - (plan.lastRunAt || 0) < plan.intervalMinutes * 60_000) return
    const sources = this.store.listSources().filter(s => s.enabled && (s.kind !== 'web' || plan.includeWeb))
    this.store.setMeta('refreshPlan', { ...plan, lastRunAt: Date.now() })
    for (const src of sources) {
      await this.syncSource(src.id).catch(() => {})
    }
  }

  async addFolder(folderPath, name = '') {
    const resolved = await canonicalRoot(folderPath)
    const label = String(name || '').trim() || path.basename(resolved)
    const source = this.store.createSource({ kind: 'folder', name: label, uri: resolved })
    return this.syncSource(source.id)
  }

  async addWebSource(url, name = '') {
    const fetched = await fetchPublicWebDocument(url)
    const label = String(name || '').trim() || fetched.title
    const source = this.store.createSource({ kind: 'web', name: label, uri: fetched.url })
    const chunks = chunkSections([{ location: '正文', text: fetched.markdown }])
    this.store.upsertDocument(source.id, {
      relPath: 'page.md',
      title: fetched.title,
      ext: '.md',
      sizeBytes: fetched.sizeBytes,
      mtimeMs: Date.now(),
      sha256: fetched.sha256,
      chunks,
    })
    this.store.refreshSourceStats(source.id, null)
    this.synthesizer.invalidatePreviews()
    return this.store.getSource(source.id)
  }

  /** Saves uploaded browser files directly into the default knowledge folder and indexes them immediately. */
  async uploadFilesToDefault(files) {
    if (!Array.isArray(files) || !files.length) throw new Error('请选择要上传的资料文件')
    const defaultSource = this.store.listSources().find(s => s.kind === 'default')
    if (!defaultSource) throw new Error('默认知识目录尚未初始化')

    const saved = []
    for (const file of files) {
      const safe = safeFileName(file.name)
      const ext = path.extname(safe).toLowerCase()
      if (!ALL_SUPPORTED_EXTS.has(ext)) {
        throw new Error(`暂不支持的文件格式：${safe}（支持 Word/Excel/PPT/PDF/MD/TXT/CSV/HTML/EML）`)
      }
      const target = path.join(this.defaultDocsDir, safe)
      await fs.writeFile(target, file.buffer)
      saved.push(safe)
    }
    const synced = await this.syncSource(defaultSource.id)
    return { saved, source: synced }
  }

  /** Drops bundled sample project documents into the default knowledge folder and indexes them. */
  async importSamples() {
    const defaultSource = this.store.listSources().find(s => s.kind === 'default')
    if (!defaultSource) throw new Error('默认知识目录尚未初始化')
    const sampleDir = path.join(this.defaultDocsDir, '星港项目示例')
    await fs.mkdir(sampleDir, { recursive: true })
    for (const item of SAMPLE_DOCS) {
      await fs.writeFile(path.join(sampleDir, item.name), item.content, 'utf8')
    }
    return this.syncSource(defaultSource.id)
  }

  /** Persists a valuable Q&A or note as a Markdown document inside the default knowledge directory and indexes it. */
  async saveNoteDocument({ title, content, tags = [] }) {
    const cleanTitle = String(title || '').trim().slice(0, 60) || `知识沉淀-${new Date().toISOString().slice(0, 10)}`
    const body = String(content || '').trim()
    if (!body) throw new Error('沉淀内容不能为空')
    const notesDir = path.join(this.defaultDocsDir, '沉淀笔记')
    await fs.mkdir(notesDir, { recursive: true })
    const fileName = safeFileName(`${cleanTitle}.md`)
    const frontmatter = tags.length ? `> 标签：${tags.join('、')}\n\n` : ''
    const md = `# ${cleanTitle}\n\n${frontmatter}${body}\n`
    await fs.writeFile(path.join(notesDir, fileName), md, 'utf8')
    const defaultSource = this.store.listSources().find(s => s.kind === 'default')
    const source = await this.syncSource(defaultSource.id)
    return { fileName, source }
  }

  setSourceEnabled(id, enabled) {
    this.synthesizer.invalidatePreviews()
    return this.store.setSourceEnabled(id, enabled)
  }

  removeSource(id) {
    this.synthesizer.invalidatePreviews()
    this.store.removeSource(id)
    return { ok: true }
  }

  /** Incrementally indexes one source (folder/default/web), reporting progress and explicit per-file errors. */
  syncSource(sourceId) {
    const task = this.buildTail.then(() => this.#syncSourceNow(sourceId))
    this.buildTail = task.catch(() => {})
    return task
  }

  async #syncSourceNow(sourceId) {
    const source = this.store.getSource(sourceId)
    if (!source) throw new Error('资料来源不存在')
    this.store.setSourceStatus(sourceId, 'indexing', null)
    this.#emitBuild({ running: true, sourceId, sourceName: source.name, processed: 0, total: 1, errors: [] })

    const errors = []
    try {
      if (source.kind === 'web') {
        const fetched = await fetchPublicWebDocument(source.uri)
        const chunks = chunkSections([{ location: '正文', text: fetched.markdown }])
        this.store.upsertDocument(sourceId, {
          relPath: 'page.md',
          title: fetched.title,
          ext: '.md',
          sizeBytes: fetched.sizeBytes,
          mtimeMs: Date.now(),
          sha256: fetched.sha256,
          chunks,
        })
        this.store.refreshSourceStats(sourceId, null)
        this.synthesizer.invalidatePreviews()
        this.#emitBuild({ running: false, processed: 1, total: 1, errors: [] })
        return this.store.getSource(sourceId)
      }

      const rootDir = await canonicalRoot(source.uri)
      const scanned = await scanLocalFolder(rootDir)
      const existingMap = this.store.listSourceDocsMap(sourceId)
      const seenPaths = new Set(scanned.map(f => f.relPath))

      // Remove deleted files from index
      const removedIds = []
      for (const [relPath, doc] of existingMap.entries()) {
        if (!seenPaths.has(relPath)) removedIds.push(doc.id)
      }
      if (removedIds.length) this.store.deleteDocumentsByIds(removedIds)

      // Determine changed/new files
      const toIndex = []
      for (const file of scanned) {
        const prev = existingMap.get(file.relPath)
        if (prev && prev.mtime_ms === file.mtimeMs && prev.size_bytes === file.sizeBytes) continue
        toIndex.push(file)
      }

      const total = toIndex.length
      let processed = 0
      this.#emitBuild({ running: true, sourceId, sourceName: source.name, processed: 0, total, errors: [] })

      const binaryBatch = []
      for (const file of toIndex) {
        if (BINARY_EXTS.has(file.ext)) {
          binaryBatch.push(file)
          continue
        }
        try {
          const { buf, sha256 } = await sha256File(file.fullPath)
          const prev = existingMap.get(file.relPath)
          if (prev && prev.sha256 === sha256) {
            processed += 1
            this.#emitBuild({ processed })
            continue
          }
          const rawText = buf.toString('utf8').replace(/^\uFEFF/, '')
          let sections
          if (HTML_EXTS.has(file.ext)) {
            const parsed = await extractHtmlMarkdown(rawText)
            sections = [{ location: '正文', text: parsed.content }]
          } else {
            sections = [{ location: '正文', text: rawText }]
          }
          const chunks = chunkSections(sections)
          if (!chunks.length) {
            errors.push(`${file.relPath}: 未提取到有效文本`)
          } else {
            this.store.upsertDocument(sourceId, {
              relPath: file.relPath,
              title: file.title,
              ext: file.ext,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              sha256,
              chunks,
            })
          }
        } catch (err) {
          errors.push(`${file.relPath}: ${err.message}`)
        }
        processed += 1
        this.#emitBuild({ processed, errors: [...errors] })
      }

      if (binaryBatch.length) {
        const pythonExe = await this.#ensurePythonReady()
        // Process binary files in small batches of 12 to keep progress responsive
        for (let i = 0; i < binaryBatch.length; i += 12) {
          const slice = binaryBatch.slice(i, i + 12)
          const res = await runPythonHelper(pythonExe, 'extract', {
            files: slice.map(f => ({ path: f.fullPath })),
          })
          const resultByPath = new Map((res.results || []).map(r => [r.path, r]))
          for (const file of slice) {
            try {
              const item = resultByPath.get(file.fullPath)
              if (!item || !item.ok) {
                errors.push(`${file.relPath}: ${item?.error || '解析失败'}`)
              } else {
                const { sha256 } = await sha256File(file.fullPath)
                const chunks = chunkSections(item.sections || [])
                if (!chunks.length) {
                  errors.push(`${file.relPath}: 未提取到有效文本（扫描版 PDF 暂不支持 OCR）`)
                } else {
                  this.store.upsertDocument(sourceId, {
                    relPath: file.relPath,
                    title: file.title,
                    ext: file.ext,
                    sizeBytes: file.sizeBytes,
                    mtimeMs: file.mtimeMs,
                    sha256,
                    chunks,
                  })
                }
              }
            } catch (err) {
              errors.push(`${file.relPath}: ${err.message}`)
            }
            processed += 1
            this.#emitBuild({ processed, errors: [...errors] })
          }
        }
      }

      const summaryError = errors.length ? `${errors.length} 个文件未能解析（${errors[0]}）` : null
      this.store.refreshSourceStats(sourceId, summaryError)
      this.synthesizer.invalidatePreviews()
      this.#emitBuild({ running: false, processed: total, total, errors })
      return this.store.getSource(sourceId)
    } catch (error) {
      this.store.setSourceStatus(sourceId, 'error', error.message)
      this.#emitBuild({ running: false, errors: [error.message] })
      throw error
    }
  }

  listDocuments(params) {
    return this.store.listDocuments(params)
  }

  getDocumentDetail(docId) {
    const detail = this.store.getDocumentDetail(docId)
    if (!detail) throw new Error('文档不存在或已被移除')
    return detail
  }

  async distillDocumentNote(docId) {
    const detail = this.getDocumentDetail(docId)
    const note = await this.synthesizer.summarizeDocument(detail)
    this.store.saveNote(docId, { docSha256: detail.sha256, ...note })
    return this.getDocumentDetail(docId)
  }

  deleteDocumentNote(docId) {
    this.store.deleteNote(docId)
    return { ok: true }
  }

  listTopics() {
    return this.store.listTopics()
  }

  async createOrRefreshTopic({ id = null, name, docIds }) {
    const cleanName = String(name || '').trim().slice(0, 80)
    if (!cleanName) throw new Error('请填写主题名称')
    if (!Array.isArray(docIds) || docIds.length < 2 || docIds.length > 30) {
      throw new Error('请选择 2 至 30 篇已沉淀笔记的文档')
    }
    const docs = docIds.map(docId => this.getDocumentDetail(docId))
    const missing = docs.filter(d => !d.note)
    if (missing.length) {
      throw new Error(`请先完成文档提炼：${missing.map(d => d.title).slice(0, 3).join('、')}`)
    }
    const synthesized = await this.synthesizer.synthesizeTopic(cleanName, docs)
    const topicId = this.store.saveTopic({
      id,
      name: cleanName,
      modelId: synthesized.modelId,
      summary: synthesized.summary,
      points: synthesized.points,
      docIds,
    })
    return this.store.listTopics().find(t => t.id === topicId)
  }

  deleteTopic(topicId) {
    this.store.deleteTopic(topicId)
    return { ok: true }
  }

  search({ query, sourceId = '', limit = 8 }) {
    const text = String(query || '').trim()
    if (!text) return { query: '', hits: [] }
    return { query: text, hits: this.store.searchChunks({ query: text, sourceId, limit }) }
  }

  /** Direct Q&A (used in KnowledgePage or chat composer). Returns answer or custom-model preview token. */
  async ask({ query, sourceId = '', limit = 8, history = [] }) {
    const text = String(query || '').trim()
    if (!text || text.length > 500) throw new Error('请输入 1 至 500 字的问题')
    const hits = this.store.searchChunks({ query: text, sourceId, limit })
    if (!hits.length) {
      return {
        query: text,
        answer: '当前已启用的知识库资料中未检索到相关内容，请尝试换个关键词或补充资料来源。',
        cited: false,
        hits: [],
        modelId: null,
        exportToken: null,
      }
    }
    const model = this.engine.settings().model
    if (model.source === 'custom') {
      const preview = this.synthesizer.createCustomPreview({ query: text, hits, sourceId, history })
      return { preview }
    }
    const result = await this.synthesizer.answerFromExcerpts(text, hits, { history })
    const exportToken = this.#registerExportPayload({ question: text, answer: result.answer, hits })
    return { query: text, ...result, hits, exportToken }
  }

  async confirmCustomAsk({ token, selectedRefs, redact = false, redactFn = null }) {
    const result = await this.synthesizer.executeCustomPreview({ token, selectedRefs, redact, redactFn })
    const exportToken = this.#registerExportPayload({ question: result.query || '', answer: result.answer, hits: result.hits })
    return { ...result, exportToken }
  }

  #registerExportPayload(payload) {
    const token = randomUUID()
    while (this.exports.size >= 24) {
      this.exports.delete(this.exports.keys().next().value)
    }
    const timer = setTimeout(() => this.exports.delete(token), 20 * 60_000)
    timer.unref()
    this.exports.set(token, payload)
    return token
  }

  /** Exports a Q&A answer + citations as a validated .docx or .xlsx file in memory. */
  async exportAnswer({ token = null, format = 'docx', title = '', question = '', answer = '', citations = [] }) {
    if (!['docx', 'xlsx'].includes(format)) throw new Error('仅支持导出 docx 或 xlsx 格式')
    let payload = { title, question, answer, citations }
    if (token) {
      const cached = this.exports.get(token)
      if (!cached) throw new Error('导出内容已过期，请重新检索后再导出')
      payload = {
        title: title || `知识库简报-${cached.question.slice(0, 18)}`,
        question: cached.question,
        answer: cached.answer,
        citations: cached.hits,
      }
    }
    if (!payload.answer) throw new Error('没有可导出的回答内容')
    const pythonExe = await this.#ensurePythonReady()
    const op = format === 'docx' ? 'export_docx' : 'export_xlsx'
    const res = await runPythonHelper(pythonExe, op, payload)
    const buffer = Buffer.from(res.content, 'base64')
    const fileName = `${safeFileName(payload.title || 'knowledge-brief').replace(/\.(docx|xlsx)$/i, '')}.${format}`
    const problem = deliverableProblem(fileName, buffer)
    if (problem) throw new Error(`导出文档未通过质量校验：${problem}`)
    return { name: fileName, content: res.content }
  }

  // --- Separate per-conversation library chat storage (never mixed into normal Harness history) ---

  #chatFile(conversationId) {
    return path.join(this.engine.conversations.directory(conversationId), 'library-chat.json')
  }

  async chatHistory(conversationId) {
    return readJson(this.#chatFile(conversationId), [])
  }

  async chatView(conversationId) {
    const conversation = await this.engine.snapshot(conversationId)
    const libraryTurns = await this.chatHistory(conversationId)
    return { ...conversation, libraryTurns }
  }

  async askInChat(conversationId, { text, sourceId = '', token = null, selectedRefs = null, redact = false, redactFn = null }) {
    if (this.activeChatIds.has(conversationId)) throw new Error('请等待上一条知识库问答完成')
    this.activeChatIds.add(conversationId)
    try {
      const conversation = await this.engine.snapshot(conversationId)
      if (conversation.run) throw new Error('当前对话正在运行 Agent 任务，请稍候')
      const history = await this.chatHistory(conversationId)

      let outcome
      let effectiveQuery = String(text || '').trim()
      if (token) {
        outcome = await this.confirmCustomAsk({ token, selectedRefs, redact, redactFn })
        effectiveQuery = effectiveQuery || outcome.query || ''
      } else {
        const recent = history.slice(-2).map(item => ({ question: item.query, answer: item.answer }))
        outcome = await this.ask({ query: effectiveQuery, sourceId, history: recent })
        if (outcome.preview) return { preview: outcome.preview }
      }

      const sourceName = sourceId ? (this.store.getSource(sourceId)?.name || '') : ''
      const turn = {
        id: randomUUID(),
        after: conversation.messages.length,
        query: effectiveQuery,
        sourceId,
        sourceName,
        answer: outcome.answer,
        cited: outcome.cited,
        redacted: Boolean(outcome.redacted),
        modelId: outcome.modelId,
        exportToken: outcome.exportToken,
        hits: (outcome.hits || []).map(h => ({
          ref: h.ref,
          docId: h.docId,
          sourceName: h.sourceName,
          title: h.title,
          ext: h.ext,
          location: h.location,
          text: h.text,
        })),
        createdAt: Date.now(),
      }
      await writeJson(this.#chatFile(conversationId), [...history, turn])
      if (!history.length && !conversation.messages.length && conversation.title === '新对话') {
        conversation.title = effectiveQuery.replace(/\s+/g, ' ').slice(0, 40)
        await this.engine.conversations.save(conversation)
      }
      return { turn }
    } finally {
      this.activeChatIds.delete(conversationId)
    }
  }
}
