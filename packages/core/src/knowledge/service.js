import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { readJson, writeJson } from '../engine/store.js'
import { deliverableProblem } from '../policy/delivery-check.js'
import {
  ALL_SUPPORTED_EXTS,
  BINARY_EXTS,
  COREMAIL_EXTS,
  MAIL_ARCHIVE_EXTS,
  MAIL_EXTS,
  HTML_EXTS,
  canonicalRoot,
  chunkSections,
  extractEmlDocument,
  extractHtmlMarkdown,
  fetchPublicWebDocument,
  validatePublicWebUrl,
  runPythonHelper,
  resolvesToEnterpriseWebIp,
  scanLocalFolder,
  sha256File,
} from './ingest.js'
import { KnowledgeStore } from './store.js'
import { KnowledgeSynthesizer } from './synthesizer.js'
import { discoverMailFolders, listMailChildren } from './mail.js'
import { dailyStatistics, parseDailyReport } from './daily.js'
import { BrowserLibrary } from './browser.js'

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

function continueKnowledgeQuestion(text, previous) {
  const clean = String(text || '').trim()
  if (!previous || clean.length > 80) return clean
  if (!/(?:呢|那|再|趋势|累计|昨天|前天|今天|UV|新增|活跃|多少|如何|怎么样)/i.test(clean)) return clean
  const base = String(previous).replace(/[?？。!！].*$/g, '').trim()
  return `${base}。追问：${clean}`.slice(0, 500)
}

export class KnowledgeService {
  constructor(engine) {
    this.engine = engine
    this.dataDir = path.join(engine.dataDir, 'knowledge')
    this.defaultDocsDir = path.join(os.homedir(), 'SparkACEHarness', 'knowledge-docs')
    this.store = null
    this.browser = new BrowserLibrary(engine.dataDir)
    this.synthesizer = new KnowledgeSynthesizer(engine)
    this.buildState = { running: false, sourceId: null, sourceName: '', processed: 0, total: 0, batchIndex: 0, batchTotal: 0, errors: [] }
    this.buildListeners = new Set()
    this.buildTail = Promise.resolve()
    this.refreshTimer = null
    this.activeChatIds = new Set()
    this.exports = new Map()
    this.distillTasks = new Map()
    this.mailDiscoveryCache = { at: 0, result: null }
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
    await this.#restorePendingPreviews()
    this.#applyRefreshSchedule()
  }

  async #restorePendingPreviews() {
    for (const source of this.store.listSources().filter(item => item.status === 'pending' && !item.preview && item.kind !== 'web')) {
      try {
        const files = await scanLocalFolder(await canonicalRoot(source.uri), { kind: source.kind })
        this.store.setSourcePreview(source.id, { fileCount: files.length, files: files.slice(0, 20).map(file => file.relPath) })
      } catch {
        // The source remains pending and will surface its error when the user builds it.
      }
    }
  }

  async close() {
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer)
      this.refreshTimer = null
    }
    await this.buildTail.catch(() => {})
    await this.synthesizer.close()
    await this.browser.close()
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
    const enabled = patch?.enabled === undefined ? Boolean(current.enabled) : Boolean(patch.enabled)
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

  async prepareFolder(folderPath, name = '') {
    const resolved = await canonicalRoot(folderPath)
    const label = String(name || '').trim() || path.basename(resolved)
    const preview = await scanLocalFolder(resolved, { kind: 'folder' })
    const source = this.store.createSource({ kind: 'folder', name: label, uri: resolved })
    this.store.setSourceStatus(source.id, 'pending', null)
    const summary = { fileCount: preview.length, files: preview.slice(0, 20).map(file => file.relPath) }
    this.store.setSourcePreview(source.id, summary)
    return { ...this.store.getSource(source.id), preview: summary }
  }

  async addMailFolder(folderPath, name = '') {
    const resolved = await canonicalRoot(folderPath)
    const label = String(name || '').trim() || path.basename(resolved)
    const source = this.store.createSource({ kind: 'mail', name: label, uri: resolved })
    return this.syncSource(source.id)
  }

  async prepareMailFolder(folderPath, name = '') {
    const resolved = await canonicalRoot(folderPath)
    const label = String(name || '').trim() || path.basename(resolved)
    const preview = await scanLocalFolder(resolved, { kind: 'mail' })
    const source = this.store.createSource({ kind: 'mail', name: label, uri: resolved })
    this.store.setSourceStatus(source.id, 'pending', null)
    const summary = { fileCount: preview.length, files: preview.slice(0, 20).map(file => file.relPath) }
    this.store.setSourcePreview(source.id, summary)
    return { ...this.store.getSource(source.id), preview: summary }
  }

  async discoverMailFolders() {
    if (this.mailDiscoveryCache.result && Date.now() - this.mailDiscoveryCache.at < 60_000) return this.mailDiscoveryCache.result
    const physical = await discoverMailFolders()
    const py = this.engine.python?.pythonExecutable
    if (!py || this.engine.pythonStatus?.state !== 'ready') {
      this.mailDiscoveryCache = { at: Date.now(), result: physical }
      return physical
    }
    const bases = [...new Set(physical.filter(item => item.client === 'Coremail').map(item => path.dirname(item.path)))]
    if (!bases.length) {
      this.mailDiscoveryCache = { at: Date.now(), result: physical }
      return physical
    }
    try {
      const result = await runPythonHelper(py, 'coremail_catalog', { data: this.dataDir, bases })
      const logical = []
      for (const catalog of result.catalogs || []) {
        const nodesById = new Map((catalog.nodes || []).map(node => [node.fid, node]))
        const scopeFor = node => `coremail:${Buffer.from(JSON.stringify({ account: catalog.account, roots: catalog.roots, fid: node.fid, recursive: true })).toString('base64url')}`
        const candidateFor = node => ({
          path: scopeFor(node), name: node.name, client: 'Coremail', count: node.count,
          supported: true, logical: true, recursive: true,
          children: (node.children || []).map(childId => {
            const child = nodesById.get(childId)
            return child ? candidateFor(child) : null
          }).filter(Boolean),
        })
        for (const node of catalog.nodes || []) {
          if (node.parent != null || !node.count) continue
          logical.push(candidateFor(node))
        }
      }
      const resultList = logical.length ? logical : physical
      this.mailDiscoveryCache = { at: Date.now(), result: resultList }
      return resultList
    } catch {
      this.mailDiscoveryCache = { at: Date.now(), result: physical }
      return physical
    }
  }

  async prepareMailLogical(pathValue, name = '') {
    if (!String(pathValue).startsWith('coremail:')) throw new Error('Coremail 逻辑目录无效')
    const source = this.store.createSource({ kind: 'mail', name: String(name || '').trim() || 'Coremail 邮件', uri: pathValue })
    this.store.setSourceStatus(source.id, 'pending', null)
    this.store.setSourcePreview(source.id, { fileCount: 0, files: [], logical: true })
    return this.store.getSource(source.id)
  }

  async mailChildren(folderPath) {
    return listMailChildren(folderPath)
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

  async prepareWebSource(url, name = '', browser = false) {
    const validated = browser ? new URL(String(url).trim()) : validatePublicWebUrl(url)
    if (browser && !['http:', 'https:'].includes(validated.protocol)) throw new Error('浏览器网页只支持 HTTP(S) 地址')
    const label = String(name || '').trim() || validated.hostname + validated.pathname
    const source = this.store.createSource({ kind: 'web', name: label, uri: validated.href })
    this.store.setSourceStatus(source.id, 'pending', null)
    this.store.setSourceBrowser(source.id, browser)
    const summary = { url: validated.href, fileCount: 0, files: [] }
    this.store.setSourcePreview(source.id, summary)
    return { ...this.store.getSource(source.id), preview: summary }
  }

  async browserLoginSource(sourceId) {
    const source = this.store.getSource(sourceId)
    if (!source || source.kind !== 'web') throw new Error('网页来源不存在')
    await this.browser.login(source.uri)
    this.store.setSourceBrowser(source.id, true)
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

  async buildAll() {
    const sources = this.store.listSources().filter(source => source.enabled)
    const results = []
    this.#emitBuild({ running: true, batchIndex: 0, batchTotal: sources.length, processed: 0, total: 0, errors: [] })
    for (const [index, source] of sources.entries()) {
      this.#emitBuild({ batchIndex: index + 1, batchTotal: sources.length, sourceId: source.id, sourceName: source.name })
      try {
        results.push(await this.syncSource(source.id))
      } catch (error) {
        results.push({ ...source, status: 'error', lastError: error.message })
      }
    }
    this.#emitBuild({ running: false, batchIndex: sources.length, batchTotal: sources.length })
    return results
  }

  async #syncSourceNow(sourceId) {
    const source = this.store.getSource(sourceId)
    if (!source) throw new Error('资料来源不存在')
    this.store.setSourceStatus(sourceId, 'indexing', null)
    this.#emitBuild({ running: true, sourceId, sourceName: source.name, processed: 0, total: 1, errors: [] })

    const errors = []
    try {
      if (source.kind === 'mail' && source.uri.startsWith('coremail:')) {
        const pythonExe = await this.#ensurePythonReady()
        const scope = JSON.parse(Buffer.from(source.uri.slice('coremail:'.length), 'base64url').toString('utf8'))
        const result = await runPythonHelper(pythonExe, 'coremail_extract', { data: this.dataDir, scope })
        let processed = 0
        for (const item of result.results || []) {
          try {
            if (!item.ok) throw new Error(item.error || '邮件解析失败')
            const file = await fs.stat(item.path)
            const raw = await fs.readFile(item.path)
            const sha256 = createHash('sha256').update(raw).digest('hex')
            const chunks = chunkSections(item.sections || [])
            if (!chunks.length) throw new Error('邮件正文为空')
            this.store.upsertDocument(sourceId, { relPath: item.title, title: path.basename(item.title), ext: '.eml', sizeBytes: file.size, mtimeMs: file.mtimeMs, sha256, chunks })
          } catch (error) { errors.push(`${item.title || item.path}: ${error.message}`) }
          processed += 1
          this.#emitBuild({ processed, total: result.results?.length || 0, errors: [...errors] })
        }
        this.store.refreshSourceStats(sourceId, errors.length ? `${errors.length} 封邮件未能解析` : null)
        this.#emitBuild({ running: false, processed, total: result.results?.length || 0, errors })
        return this.store.getSource(sourceId)
      }
      if (source.kind === 'web') {
        const enterprise = source.browser || await resolvesToEnterpriseWebIp(source.uri).catch(() => false)
        if (enterprise && !source.browser) this.store.setSourceBrowser(source.id, true)
        const fetched = enterprise ? await this.browser.read(source.uri) : await fetchPublicWebDocument(source.uri)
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
      const scanned = await scanLocalFolder(rootDir, { kind: source.kind })
      if (source.kind === 'mail') this.store.prepareMailBatch(sourceId, scanned)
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
        if (BINARY_EXTS.has(file.ext) || COREMAIL_EXTS.has(file.ext) || MAIL_ARCHIVE_EXTS.has(file.ext)) {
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
          let mail
          if (MAIL_EXTS.has(file.ext)) {
            const extracted = extractEmlDocument(buf)
            sections = extracted.sections
            mail = extracted.metadata
            // Reuse the managed extractor when it is already ready so Office/PDF
            // attachments inside an EML message become searchable. Plain mail
            // body indexing keeps the Node fallback and never blocks on Python.
            if (this.engine.pythonStatus?.state === 'ready' && this.engine.python?.pythonExecutable) {
              try {
                const extractedByPython = await runPythonHelper(this.engine.python.pythonExecutable, 'extract', { files: [{ path: file.fullPath }] })
                const item = extractedByPython.results?.[0]
                if (item?.ok && item.sections?.length) sections = item.sections
              } catch {}
            }
          } else if (HTML_EXTS.has(file.ext)) {
            const parsed = await extractHtmlMarkdown(rawText)
            sections = [{ location: '正文', text: parsed.content }]
          } else {
            sections = [{ location: '正文', text: rawText }]
          }
          const chunks = chunkSections(sections)
          if (!chunks.length) {
            errors.push(`${file.relPath}: 未提取到有效文本`)
            if (source.kind === 'mail') this.store.markMailBatch(sourceId, file.relPath, 'failed', '未提取到有效文本')
          } else {
            this.store.upsertDocument(sourceId, {
              relPath: file.relPath,
              title: file.title,
              ext: file.ext,
              sizeBytes: file.sizeBytes,
              mtimeMs: file.mtimeMs,
              sha256,
              chunks,
              mail,
            })
            if (source.kind === 'mail') this.store.markMailBatch(sourceId, file.relPath, 'done')
          }
        } catch (err) {
          errors.push(`${file.relPath}: ${err.message}`)
          if (source.kind === 'mail') this.store.markMailBatch(sourceId, file.relPath, 'failed', err.message)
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
                if (source.kind === 'mail') this.store.markMailBatch(sourceId, file.relPath, 'failed', item?.error || '解析失败')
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
                  if (source.kind === 'mail') this.store.markMailBatch(sourceId, file.relPath, 'done')
                }
              }
            } catch (err) {
              errors.push(`${file.relPath}: ${err.message}`)
              if (source.kind === 'mail') this.store.markMailBatch(sourceId, file.relPath, 'failed', err.message)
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

  startDistillTask(docId) {
    const id = randomUUID()
    const task = { id, docId, state: 'running', error: null, startedAt: Date.now(), finishedAt: 0 }
    this.distillTasks.set(id, task)
    void this.distillDocumentNote(docId).then(() => {
      task.state = 'completed'
      task.finishedAt = Date.now()
    }).catch(error => {
      task.state = 'failed'
      task.error = error.message
      task.finishedAt = Date.now()
    })
    return task
  }

  distillTaskStatus(id) {
    const task = this.distillTasks.get(id)
    if (!task) throw new Error('总结任务不存在或已过期')
    return { ...task }
  }

  stopDistillTask(id) {
    const task = this.distillTasks.get(id)
    if (!task) throw new Error('总结任务不存在或已过期')
    if (task.state === 'running') {
      task.state = 'stopped'
      task.finishedAt = Date.now()
    }
    return { ...task }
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
    if (!Array.isArray(docIds) || docIds.length < 2 || docIds.length > 50) {
      throw new Error('请选择 2 至 50 篇已沉淀笔记的文档')
    }
    const docs = docIds.map(docId => this.getDocumentDetail(docId))
    const missing = docs.filter(d => !d.note || d.note.stale)
    if (missing.length) {
      throw new Error(`请先完成或更新文档提炼：${missing.map(d => d.title).slice(0, 3).join('、')}`)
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

  mailThreads(params = {}) {
    return this.store.listMailThreads(params)
  }

  mailDecision(params = {}) {
    return this.store.findMailDecision(params)
  }

  mailEvidence(docId) {
    return this.getDocumentDetail(docId)
  }

  mailBatchStatus(sourceId) {
    return this.store.mailBatchSummary(sourceId)
  }

  statistics({ query = '', sourceId = '' } = {}) {
    const rows = this.store.listDocumentTexts({ sourceId }).map(row => {
      const parsed = parseDailyReport(row.title, row.body)
      return parsed ? { ...parsed, docId: row.id, sourceId: row.source_id, sourceName: row.source_name, sentAt: row.sent_at || null, body: row.body } : null
    }).filter(Boolean)
    return dailyStatistics(rows, query)
  }

  #isDailyQuestion(query) {
    return /日报|新增|UV|活跃|累计|PV|趋势|(?:最近|近|过去)\s*[0-9０-９]+\s*(?:天|日)/i.test(String(query || ''))
  }

  #dailyAnswer(result) {
    const rows = result.rows || []
    const metrics = result.metrics || []
    const labels = { new: '新增', uv: 'UV', active: '活跃', total: '累计', pv: 'PV' }
    const first = rows[0], last = rows.at(-1)
    const summary = result.summary.map(item => `${labels[item.metric] || item.metric}有效 ${item.count} 天${item.sum !== undefined ? `，合计 ${item.sum}` : ''}${item.last !== undefined ? `，末值 ${item.last}` : ''}`).join('；')
    const note = [`覆盖 ${rows.length} 天`, first && last ? `${first.day} 至 ${last.day}` : '无日期范围', result.missingDays ? `缺报 ${result.missingDays} 天` : '无缺报', result.conflicts ? `冲突 ${result.conflicts} 天` : '无指标冲突'].join('，')
    return `日报统计（本地规则）\n${note}\n${summary}\n\n逐日明细已生成，可点击上方 Excel 导出。`
  }

  /** Direct Q&A (used in KnowledgePage or chat composer). Returns answer or custom-model preview token. */
  async ask({ query, sourceId = '', limit = 8, history = [] }) {
    const text = String(query || '').trim()
    if (!text || text.length > 500) throw new Error('请输入 1 至 500 字的问题')
    if (this.#isDailyQuestion(text)) {
      const statistics = this.statistics({ query: text, sourceId })
      if (statistics.rows.length) {
        const hits = statistics.rows.map((row, index) => ({
          ref: String(index + 1), docId: row.docId, sourceId: row.sourceId, sourceName: row.sourceName,
          title: row.title, relPath: row.title, ext: '.txt', location: '日报正文',
          text: row.body.slice(0, 1200), score: 1,
        }))
        const answer = this.#dailyAnswer(statistics)
        const exportToken = this.#registerExportPayload({ question: text, answer, hits, dailyRows: statistics.rows, dailyMetrics: statistics.metrics })
        return { query: text, answer, cited: true, hits, modelId: 'local-rules', exportToken, daily: true }
      }
      return { query: text, answer: '日报统计（本地规则）\n未找到目标日期的可解析日报数据，当前日期可能缺报，或该来源尚未完成更新。', cited: false, hits: [], modelId: 'local-rules', exportToken: null, daily: true }
    }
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
        dailyRows: cached.dailyRows || null,
        dailyMetrics: cached.dailyMetrics || null,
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
      const previousQuestion = history.at(-1)?.query || ''
      let effectiveQuery = continueKnowledgeQuestion(text, previousQuestion)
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
        conversationId,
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
          sha256: h.sha256 || '',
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

  async chatEvidence(conversationId, turnId) {
    const turn = (await this.chatHistory(conversationId)).find(item => item.id === turnId)
    if (!turn?.hits?.length) throw new Error('没有可核对的知识库引用')
    return turn.hits.map(hit => {
      const detail = this.getDocumentDetail(hit.docId)
      if (hit.sha256 && detail.sha256 !== hit.sha256) throw new Error('原文已更新，请重新检索后再核对')
      return detail
    })
  }
}
