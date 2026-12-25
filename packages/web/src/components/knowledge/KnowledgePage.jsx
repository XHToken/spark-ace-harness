import { useEffect, useMemo, useRef, useState } from 'react'
import clsx from 'clsx'
import { useLanguage, useTranslation } from '../../i18n.js'
import { useStore } from '../../store.js'
import { Menu } from '../../ui/primitives.jsx'
import { Icon } from '../../ui/Icon.jsx'
import { FileTypeIcon } from '../../ui/FileTypeIcon.jsx'
import { Markdown } from '../../ui/Markdown.jsx'
import css from './KnowledgePage.module.css'

const UPLOAD_ACCEPT = '.docx,.xlsx,.pptx,.pdf,.md,.markdown,.txt,.csv,.tsv,.json,.yaml,.yml,.sql,.log,.html,.htm,.eml'

function downloadBase64({ name, content }) {
  const bytes = Uint8Array.from(atob(content), c => c.charCodeAt(0))
  const url = URL.createObjectURL(new Blob([bytes]))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 15_000)
}

function kindClass(kind) {
  if (kind === '决策' || kind === '共识') return css.kindDecision
  if (kind === '待办') return css.kindTodo
  if (kind === '风险' || kind === '差异') return css.kindRisk
  return css.kindFact
}

function SlimToggle({ checked, onChange, label, disabled }) {
  return (
    <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      className={css.slimSwitch} onClick={e => { e.stopPropagation(); onChange(!checked) }}>
      <span className={css.slimThumb} />
    </button>
  )
}

export function KnowledgePage({ onBack }) {
  const t = useTranslation()
  const zh = useLanguage().startsWith('zh')
  const { api, pick, guard } = useStore.getState()
  const settings = useStore(s => s.settings)
  const kbBuild = useStore(s => s.kbBuild)
  const isLocal = settings?.model?.source === 'local'

  const [tab, setTab] = useState('qa')
  const [overview, setOverview] = useState(null)
  const [documents, setDocuments] = useState([])
  const [docSearch, setDocSearch] = useState('')
  const [collapsedSources, setCollapsedSources] = useState(() => new Set())
  const [selectedDocId, setSelectedDocId] = useState(null)
  const [docDetail, setDocDetail] = useState(null)
  const [checkedDocs, setCheckedDocs] = useState(() => new Set())
  const [topics, setTopics] = useState([])
  const [rawOpen, setRawOpen] = useState(false)
  const [openQuotes, setOpenQuotes] = useState({})

  const [dragging, setDragging] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [webFormOpen, setWebFormOpen] = useState(false)
  const [webUrl, setWebUrl] = useState('')
  const [webBusy, setWebBusy] = useState(false)
  const [webBrowser, setWebBrowser] = useState(false)
  const [mailFormOpen, setMailFormOpen] = useState(false)
  const [mailCandidates, setMailCandidates] = useState([])
  const [mailChildren, setMailChildren] = useState({})
  const [mailBusy, setMailBusy] = useState(false)
  const [folderBusy, setFolderBusy] = useState(false)
  const [buildBusy, setBuildBusy] = useState(false)
  const [refreshMenuOpen, setRefreshMenuOpen] = useState(false)
  const uploadInputRef = useRef(null)

  const [question, setQuestion] = useState('')
  const [qaScope, setQaScope] = useState('')
  const [qaBusy, setQaBusy] = useState(false)
  const [qaItems, setQaItems] = useState([])
  const [openExcerpt, setOpenExcerpt] = useState({})
  const [customPreview, setCustomPreview] = useState(null)
  const [previewRefs, setPreviewRefs] = useState(() => new Set())
  const [previewRedact, setPreviewRedact] = useState(true)

  const [distillBusy, setDistillBusy] = useState(false)
  const [topicName, setTopicName] = useState('')
  const [topicBusy, setTopicBusy] = useState(false)
  const [toolQuery, setToolQuery] = useState('')
  const [toolResult, setToolResult] = useState(null)
  const [toolBusy, setToolBusy] = useState(false)
  const [flash, setFlash] = useState('')

  const showFlash = msg => {
    setFlash(msg)
    setTimeout(() => setFlash(cur => (cur === msg ? '' : cur)), 3200)
  }

  async function refreshAll() {
    const [ov, docs, tps] = await Promise.all([
      api('kbOverview'),
      api('kbDocuments', { search: docSearch, limit: 2000 }),
      api('kbTopics'),
    ])
    setOverview(ov)
    setDocuments(docs)
    setTopics(tps)
    if (selectedDocId && docs.some(d => d.id === selectedDocId)) {
      setDocDetail(await api('kbDocumentDetail', selectedDocId).catch(() => null))
    } else if (docs.length && !selectedDocId) {
      setSelectedDocId(docs[0].id)
    }
  }

  useEffect(() => { void guard(() => refreshAll()) }, [])
  useEffect(() => { if (kbBuild && !kbBuild.running) void guard(() => refreshAll()) }, [kbBuild?.running])

  useEffect(() => {
    const timer = setTimeout(() => {
      void guard(async () => setDocuments(await api('kbDocuments', { search: docSearch, limit: 2000 })))
    }, 150)
    return () => clearTimeout(timer)
  }, [docSearch])

  useEffect(() => {
    setRawOpen(false)
    setOpenQuotes({})
    if (!selectedDocId) { setDocDetail(null); return }
    void guard(async () => setDocDetail(await api('kbDocumentDetail', selectedDocId)))
  }, [selectedDocId])

  const sources = overview?.sources || []
  const stats = overview?.stats || { docCount: 0, noteCount: 0, topicCount: 0 }
  const enabledSources = useMemo(() => sources.filter(s => s.enabled), [sources])
  const summarizedDocs = useMemo(() => documents.filter(d => d.note), [documents])

  const docsBySource = useMemo(() => {
    const map = new Map()
    for (const d of documents) {
      if (!map.has(d.sourceId)) map.set(d.sourceId, [])
      map.get(d.sourceId).push(d)
    }
    return map
  }, [documents])

  const toggleCollapse = id => setCollapsedSources(cur => {
    const next = new Set(cur)
    next.has(id) ? next.delete(id) : next.add(id)
    return next
  })

  const openDocument = docId => {
    setSelectedDocId(docId)
    setTab('docs')
  }

  async function handleUploadFiles(fileList) {
    const files = [...(fileList || [])]
    if (!files.length) return
    setUploading(true)
    try {
      const form = new FormData()
      for (const f of files) form.append('files', f)
      const res = await fetch('/api/knowledge/upload', { method: 'POST', body: form })
      const payload = await res.json()
      if (!res.ok) throw new Error(payload.error || `HTTP ${res.status}`)
      await refreshAll()
      showFlash(zh ? `已入库 ${payload.result.saved.length} 份文件` : `Indexed ${payload.result.saved.length} file(s)`)
    } catch (error) {
      useStore.setState({ error: error.message })
    } finally {
      setUploading(false)
    }
  }

  async function handleAddFolder() {
    const folder = await pick({ mode: 'directory', title: zh ? '选择文件夹' : 'Select folder' })
    if (!folder) return
    await guard(async () => {
      setFolderBusy(true)
      showFlash(zh ? '正在读取文件列表…' : 'Reading the file list…')
      try {
        const added = await api('kbPrepareFolder', folder)
        await refreshAll()
        showFlash(zh ? `已选择「${added.name}」，待构建 ${added.preview.fileCount} 个文件` : `Selected ${added.name}, ${added.preview.fileCount} files pending`)
      } finally {
        setFolderBusy(false)
      }
    })
  }

  async function addMailFolder(folder, logical = false, name = '', keepOpen = false) {
    if (!folder) return
    setMailBusy(true)
    try {
      const added = await api(logical ? 'kbPrepareMailLogical' : 'kbPrepareMailFolder', folder, name)
      if (!keepOpen) {
        setMailFormOpen(false)
        setMailCandidates([])
      }
      await refreshAll()
      showFlash(zh ? `已选择邮件「${added.name}」，待构建 ${added.preview.fileCount} 封` : `Selected mail ${added.name}, ${added.preview.fileCount} messages pending`)
    } finally {
      setMailBusy(false)
    }
  }

  async function handleManualMailFolder() {
    const folder = await pick({ mode: 'directory', title: zh ? '选择邮件文件夹（EML）' : 'Select mail folder (EML)' })
    if (folder) await guard(() => addMailFolder(folder))
  }

  async function handleMailChildren(folder) {
    await guard(async () => {
      const children = await api('kbMailChildren', folder)
      setMailChildren(current => ({ ...current, [folder]: children }))
    })
  }

  function toggleLogicalChildren(item) {
    setMailChildren(current => current[item.path] ? (() => { const next = { ...current }; delete next[item.path]; return next })() : ({ ...current, [item.path]: item.children || [] }))
  }

  async function handleAddMailFolder() {
    await guard(async () => {
      setMailBusy(true)
      setMailFormOpen(true)
      setMailCandidates([])
      showFlash(zh ? '正在自动识别邮件目录…' : 'Looking for local mail folders…')
      try {
        const candidates = await api('kbDiscoverMail')
        setMailCandidates(candidates)
        if (candidates.length === 1) {
          await addMailFolder(candidates[0].path)
        } else {
          setMailFormOpen(true)
          if (!candidates.length) showFlash(zh ? '没有自动找到 EML 邮件目录，请手动选择' : 'No EML folder found. Select one manually.')
        }
      } finally {
        setMailBusy(false)
      }
    })
  }

  async function handleAddWeb(event) {
    event.preventDefault()
    if (!webUrl.trim()) return
    setWebBusy(true)
    try {
      const added = await api('kbPrepareWeb', webUrl.trim(), '', webBrowser)
      setWebUrl('')
      setWebFormOpen(false)
      await refreshAll()
      showFlash(zh ? `已选择网页「${added.name}」，点击下方按钮开始构建` : `Selected ${added.name}. Build it below.`)
    } catch (error) {
      useStore.setState({ error: error.message })
    } finally {
      setWebBusy(false)
    }
  }

  async function handleBuildKnowledge() {
    if (buildBusy || kbBuild?.running) return
    await guard(async () => {
      setBuildBusy(true)
      showFlash(zh ? '正在构建/更新知识库…' : 'Building/updating the knowledge library…')
      try {
        await api('kbBuildKnowledge')
        await refreshAll()
        showFlash(zh ? '知识库构建/更新完成' : 'Knowledge library build/update complete')
      } finally {
        setBuildBusy(false)
      }
    })
  }

  async function handleKnowledgeTools() {
    if (toolBusy || !toolQuery.trim()) return
    await guard(async () => {
      setToolBusy(true)
      try {
        const [threads, decisions, statistics] = await Promise.all([
          api('kbMailThreads', { query: toolQuery, sourceId: qaScope }),
          api('kbMailDecision', { query: toolQuery, sourceId: qaScope }),
          api('kbStatistics', { query: toolQuery, sourceId: qaScope }),
        ])
        setToolResult({ threads, decisions, statistics })
      } finally {
        setToolBusy(false)
      }
    })
  }

  async function handleImportSamples() {
    await guard(async () => {
      await api('kbImportSamples')
      await refreshAll()
      showFlash(zh ? '已导入星港示例资料' : 'Imported samples')
    })
  }

  async function handleAsk(promptText = question) {
    const q = String(promptText || '').trim()
    if (!q || qaBusy) return
    setQaBusy(true)
    setCustomPreview(null)
    try {
      const history = qaItems.slice(-2).map(it => ({ question: it.query, answer: it.answer }))
      const res = await api('kbAsk', { query: q, sourceId: qaScope, history })
      if (res.preview) {
        setCustomPreview(res.preview)
        setPreviewRefs(new Set(res.preview.hits.map(h => h.ref)))
      } else {
        setQaItems(cur => [...cur, { id: crypto.randomUUID(), ...res }])
        setQuestion('')
      }
    } catch (error) {
      useStore.setState({ error: error.message })
    } finally {
      setQaBusy(false)
    }
  }

  async function handleConfirmCustom() {
    if (!customPreview || qaBusy) return
    setQaBusy(true)
    try {
      const res = await api('kbConfirmAsk', {
        token: customPreview.token,
        selectedRefs: [...previewRefs],
        redact: previewRedact,
      })
      setQaItems(cur => [...cur, { id: crypto.randomUUID(), query: customPreview.query, ...res }])
      setCustomPreview(null)
      setQuestion('')
    } catch (error) {
      useStore.setState({ error: error.message })
    } finally {
      setQaBusy(false)
    }
  }

  async function handleExport(item, format) {
    await guard(async () => {
      const file = await api('kbExport', {
        token: item.exportToken,
        format,
        title: item.query.slice(0, 24),
        question: item.query,
        answer: item.answer,
        citations: item.hits,
      })
      downloadBase64(file)
      showFlash(zh ? `已导出 ${file.name}` : `Exported ${file.name}`)
    })
  }

  async function handleSaveAsNote(item) {
    await guard(async () => {
      const refsText = (item.hits || []).map((h, i) => `- [${i + 1}] ${h.title} (${h.location})`).join('\n')
      const content = `## 问题\n\n${item.query}\n\n## 结论\n\n${item.answer}${refsText ? `\n\n## 来源\n\n${refsText}` : ''}`
      const saved = await api('kbSaveNoteDoc', { title: item.query.slice(0, 32), content, tags: ['问答沉淀'] })
      await refreshAll()
      showFlash(zh ? `已沉淀至 ${saved.fileName}` : `Saved ${saved.fileName}`)
    })
  }

  async function handleDistill(docId) {
    setDistillBusy(true)
    try {
      const task = await api('kbStartDistill', docId)
      let status = task
      while (status.state === 'running') {
        await new Promise(resolve => setTimeout(resolve, 700))
        status = await api('kbDistillStatus', task.id)
      }
      if (status.state === 'failed') throw new Error(status.error || '总结任务失败')
      if (status.state === 'stopped') throw new Error('总结任务已停止')
      setDocDetail(await api('kbDocumentDetail', docId))
      await refreshAll()
    } catch (error) {
      useStore.setState({ error: error.message })
    } finally {
      setDistillBusy(false)
    }
  }

  async function handleCreateTopic(event) {
    event.preventDefault()
    const ids = [...checkedDocs]
    if (!topicName.trim() || ids.length < 2) return
    setTopicBusy(true)
    try {
      await api('kbSaveTopic', { name: topicName.trim(), docIds: ids })
      setTopicName('')
      setCheckedDocs(new Set())
      await refreshAll()
      setTab('topics')
      showFlash(zh ? '主题已生成' : 'Topic created')
    } catch (error) {
      useStore.setState({ error: error.message })
    } finally {
      setTopicBusy(false)
    }
  }

  const refreshPlan = overview?.refreshPlan || { enabled: false, intervalMinutes: 60, includeWeb: false }

  return (
    <div className={css.page}>
      <header className={css.topbar}>
        <div className={css.titleGroup}>
          <button type="button" className={css.backButton} aria-label={t('返回对话')} onClick={onBack}>
            <Icon name="chevron-left-outline" size={18} />
          </button>
          <h1>{zh ? '本地知识库' : 'Local Library'}</h1>
        </div>

        <nav className={css.tabs} role="tablist">
          <button type="button" role="tab" aria-selected={tab === 'qa'}
            className={clsx(css.tab, tab === 'qa' && css.tabActive)} onClick={() => setTab('qa')}>
            <Icon name="search-outline" size={14} />
            <span>{zh ? '问答' : 'Ask'}</span>
          </button>
          <button type="button" role="tab" aria-selected={tab === 'docs'}
            className={clsx(css.tab, tab === 'docs' && css.tabActive)} onClick={() => setTab('docs')}>
            <Icon name="deliver-doc" size={14} />
            <span>{zh ? '文档' : 'Document'}</span>
            {stats.docCount > 0 && <span className={css.tabCount}>{stats.docCount}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'topics'}
            className={clsx(css.tab, tab === 'topics' && css.tabActive)} onClick={() => setTab('topics')}>
            <Icon name="layers-outline" size={14} />
            <span>{zh ? '主题' : 'Topics'}</span>
            {stats.topicCount > 0 && <span className={css.tabCount}>{stats.topicCount}</span>}
          </button>
          <button type="button" role="tab" aria-selected={tab === 'tools'}
            className={clsx(css.tab, tab === 'tools' && css.tabActive)} onClick={() => setTab('tools')}>
            <Icon name="mail-read-outline" size={14} />
            <span>{zh ? '邮件/日报' : 'Mail / Reports'}</span>
          </button>
        </nav>

        <div className={css.topActions}>
          <div className={css.modelPill}>
            <span className={isLocal ? css.dotLocal : css.dotCloud} />
            <span>{isLocal ? (settings?.model?.id || 'spark-x2.6-1.7b') : (settings?.model?.modelId || 'Custom')}</span>
          </div>

          <Menu open={refreshMenuOpen} onClose={() => setRefreshMenuOpen(false)} align="end"
            anchor={
              <button type="button" className={css.iconBtn} title={zh ? '定时更新' : 'Auto refresh'}
                onClick={() => setRefreshMenuOpen(v => !v)}>
                <Icon name="clock-outline" size={15} />
              </button>
            }>
            <div className={css.refreshPopover} onClick={e => e.stopPropagation()}>
              <div className={css.rowBetween}>
                <strong>{zh ? '定时增量更新' : 'Auto refresh'}</strong>
                <SlimToggle checked={refreshPlan.enabled} label="refresh"
                  onChange={enabled => void guard(async () => { await api('kbSaveRefreshPlan', { enabled }); await refreshAll() })} />
              </div>
              <div className={css.rowBetween}>
                <span>{zh ? '周期' : 'Interval'}</span>
                <select className={css.scopeSelect} value={refreshPlan.intervalMinutes}
                  onChange={e => void guard(async () => { await api('kbSaveRefreshPlan', { intervalMinutes: Number(e.target.value) }); await refreshAll() })}>
                  <option value={15}>{zh ? '15 分钟' : '15 min'}</option>
                  <option value={60}>{zh ? '1 小时' : '1 hour'}</option>
                  <option value={240}>{zh ? '4 小时' : '4 hours'}</option>
                  <option value={1440}>{zh ? '每天' : 'Daily'}</option>
                </select>
              </div>
              <label className={css.rowBetween}>
                <span>{zh ? '含公开网页' : 'Include web'}</span>
                <input type="checkbox" checked={refreshPlan.includeWeb}
                  onChange={e => void guard(async () => { await api('kbSaveRefreshPlan', { includeWeb: e.target.checked }); await refreshAll() })} />
              </label>
            </div>
          </Menu>
        </div>
      </header>

      {flash && (
        <div className={css.topbar} style={{ display: 'block', marginBottom: 10 }}>
          <div className={css.flashBanner}>
            <span>{flash}</span>
            <button type="button" className={css.miniBtn} onClick={() => setFlash('')}><Icon name="close-outline" size={13} /></button>
          </div>
        </div>
      )}

      <div className={css.body}>
        {/* Column 1: Unified Source -> Document tree */}
        <aside className={css.libraryRail}>
          <div
            className={clsx(css.dropzone, dragging && css.dropzoneActive)}
            onClick={() => uploadInputRef.current?.click()}
            onDragOver={e => { e.preventDefault(); setDragging(true) }}
            onDragLeave={() => setDragging(false)}
            onDrop={e => { e.preventDefault(); setDragging(false); void handleUploadFiles(e.dataTransfer.files) }}
          >
            <div className={css.formatFan} aria-hidden="true">
              {['a.docx', 'b.xlsx', 'c.pptx', 'd.pdf', 'e.md'].map(sample => (
                <span key={sample} className={css.formatFanItem}><FileTypeIcon path={sample} size={25} /></span>
              ))}
            </div>
            <div className={css.dropTitle}>
              {uploading ? (zh ? '正在索引…' : 'Indexing…') : (zh ? '拖入或上传文档' : 'Drop or upload files')}
            </div>
            <input ref={uploadInputRef} type="file" multiple accept={UPLOAD_ACCEPT} hidden
              onChange={e => { void handleUploadFiles(e.target.files); e.target.value = '' }} />
          </div>

          <div className={css.addActions}>
            <button type="button" className={css.addBtn} disabled={folderBusy} onClick={() => void handleAddFolder()}>
              <Icon name="folder-open-outline" size={14} />
              <span>{zh ? '文件夹' : 'Folder'}</span>
            </button>
            <button type="button" className={css.addBtn} disabled={mailBusy} onClick={() => void handleAddMailFolder()}>
              <Icon name="mail-unread-outline" size={14} />
              <span>{zh ? '邮件' : 'Mail'}</span>
            </button>
            <button type="button" className={css.addBtn} onClick={() => setWebFormOpen(v => !v)}>
              <Icon name="globe-outline" size={14} />
              <span>{zh ? '网页' : 'Web URL'}</span>
            </button>
          </div>

          {webFormOpen && (
            <form className={css.webAddBox} onSubmit={handleAddWeb}>
              <input className={css.input} type="url" required placeholder="https://..." value={webUrl}
                onChange={e => setWebUrl(e.target.value)} />
              <label className={css.browserOption}><input type="checkbox" checked={webBrowser} onChange={e => setWebBrowser(e.target.checked)} />
                <span>{zh ? '浏览器模式（企业内网或需要登录）' : 'Browser mode (intranet or sign-in)'}</span></label>
              <div className={css.rowBetween}>
                <button type="button" className={css.ghostBtn} onClick={() => setWebFormOpen(false)}>{t('取消')}</button>
                <button type="submit" className={clsx(css.primaryBtn, css.primaryBtnSm)} disabled={webBusy}>
                  {webBusy ? (zh ? '提取中…' : 'Fetching…') : (zh ? '导入' : 'Import')}
                </button>
              </div>
            </form>
          )}

          {mailFormOpen && (
            <div className={css.mailAddBox}>
              <div className={css.mailAddTitle}>{mailBusy ? (zh ? '正在扫描邮件目录和 Coremail 账号…' : 'Scanning mail folders and Coremail accounts…') : (zh ? '自动发现的 EML 邮件目录' : 'Discovered EML folders')}</div>
              {mailBusy && !mailCandidates.length && <div className={css.mailLoading}><span className={css.loadingDot} />{zh ? '正在读取目录和邮件元数据，请稍候…' : 'Reading folders and mail metadata…'}</div>}
              {mailCandidates.map(item => (
                <div key={item.path} className={css.mailCandidateGroup}>
                  <div className={css.mailCandidateLine}>
                    <button type="button" className={clsx(css.mailCandidate, !item.supported && css.mailCandidateUnsupported)} disabled={mailBusy || item.supported === false}
                      onClick={() => item.logical && item.children?.length ? toggleLogicalChildren(item) : void guard(() => addMailFolder(item.path, item.logical, item.name, true))}>
                      <span className={css.mailCandidateName}>{item.client === 'Coremail' && item.name.toLowerCase() === 'mails' ? (zh ? '邮件' : 'Mail') : item.client === 'Coremail' && item.name.toLowerCase() === 'archmails' ? (zh ? '归档邮件' : 'Archive') : item.name}</span>
                      <span className={css.mailCandidateMeta}>{item.supported === false ? (zh ? item.reason : 'Export to EML first') : item.recursive && !item.count ? (zh ? `${item.client} · 递归目录` : `${item.client} · recursive`) : `${item.client} · ${item.count} ${zh ? '封' : 'messages'}`}</span>
                    </button>
                    {item.supported !== false && <button type="button" className={css.ghostBtn}
                      onClick={() => item.recursive ? void guard(() => addMailFolder(item.path, item.logical, item.name, true)) : void handleMailChildren(item.path)}>
                      {item.recursive ? (zh ? '选择' : 'Select') : (zh ? '展开' : 'Expand')}
                    </button>}
                  </div>
                  {mailChildren[item.path]?.map(child => <button key={child.path} type="button" className={css.mailChild} onClick={() => void guard(() => addMailFolder(child.path, true, child.name, true))}>{child.name} · {child.count} {zh ? '封' : 'messages'}</button>)}
                </div>
              ))}
              {!mailCandidates.length && <div className={css.mailEmpty}>{zh ? '未找到标准 EML 目录' : 'No standard EML folder found'}</div>}
              <div className={css.rowBetween}>
                <button type="button" className={css.ghostBtn} onClick={() => void handleManualMailFolder()}>{zh ? '手动选择' : 'Choose manually'}</button>
                <button type="button" className={css.ghostBtn} onClick={() => setMailFormOpen(false)}>{t('取消')}</button>
              </div>
            </div>
          )}

          <div className={css.treeCard}>
            <div className={css.treeSearchWrap}>
              <input className={clsx(css.input, css.treeSearch)} type="search" value={docSearch}
                onChange={e => setDocSearch(e.target.value)} placeholder={zh ? '搜索资料…' : 'Filter files…'} />
            </div>

            <div className={css.treeScroll}>
              {sources.map(src => {
                const expanded = docSearch.trim() ? true : !collapsedSources.has(src.id)
                const srcDocs = docsBySource.get(src.id) || []
                const previewFiles = !srcDocs.length && !docSearch.trim() ? (src.preview?.files || []) : []
                const syncing = kbBuild?.running && kbBuild.sourceId === src.id
                const pct = syncing && kbBuild.total > 0 ? Math.min(100, Math.round((kbBuild.processed / kbBuild.total) * 100)) : 0
                return (
                  <div key={src.id} className={css.sourceGroup}>
                    <div className={css.sourceHeader} onClick={() => toggleCollapse(src.id)}>
                      <span className={clsx(css.chevron, expanded && css.chevronOpen)}>
                        <Icon name="triangle-right-fill" size={10} />
                      </span>
                      <span className={css.sourceTitle} title={src.uri}>{src.name}</span>
                      {src.status === 'pending' && <span className={css.sourcePending}>{zh ? '待构建' : 'Pending'}</span>}
                      <span className={css.sourceActions} onClick={e => e.stopPropagation()}>
                        {src.kind !== 'web' && (
                          <button type="button" className={css.miniBtn} title={zh ? '打开目录' : 'Open folder'}
                            onClick={() => void guard(() => api('openPath', src.uri))}>
                            <Icon name="folder-open-outline" size={13} />
                          </button>
                        )}
                        {src.kind === 'web' && (
                          <button type="button" className={css.miniBtn} title={zh ? '浏览器登录' : 'Browser sign-in'}
                            onClick={() => void guard(async () => { await api('kbBrowserLogin', src.id); await refreshAll(); showFlash(zh ? '浏览器已打开，请登录后刷新该来源' : 'Browser opened. Sign in, then refresh this source.') })}>
                            <Icon name="remote-connection-outline" size={13} />
                          </button>
                        )}
                        <button type="button" className={css.miniBtn} title={zh ? '刷新索引' : 'Sync'} disabled={syncing}
                          onClick={() => void guard(async () => { await api('kbSyncSource', src.id); await refreshAll() })}>
                          <Icon name="refresh-outline" size={13} />
                        </button>
                        {src.kind !== 'default' && (
                          <button type="button" className={clsx(css.miniBtn, css.miniBtnDanger)} title={zh ? '移除' : 'Remove'}
                            onClick={() => void guard(async () => { await api('kbRemoveSource', src.id); await refreshAll() })}>
                            <Icon name="trash-outline" size={13} />
                          </button>
                        )}
                      </span>
                      <SlimToggle checked={src.enabled} label={src.name}
                        onChange={enabled => void guard(async () => { await api('kbSetSourceEnabled', src.id, enabled); await refreshAll() })} />
                    </div>

                    {syncing && (
                      <div className={css.progressTrack}>
                        <div className={css.progressFill} style={{ width: `${Math.max(15, pct)}%` }} />
                      </div>
                    )}
                    {src.lastError && <div className={css.sourceError}>{src.lastError}</div>}

                    {expanded && (
                      <div className={css.docList}>
                        {previewFiles.map(file => (
                          <div key={`preview:${file}`} className={clsx(css.docRow, css.docRowPending)} title={file}>
                            <FileTypeIcon path={file} size={20} />
                            <span className={css.docRowTitle}>{file}</span>
                            <span className={css.previewPendingLabel}>{zh ? '待构建' : 'Pending'}</span>
                          </div>
                        ))}
                        {!srcDocs.length && !previewFiles.length && !docSearch && (
                          <div className={css.emptyTree}>{src.kind === 'mail' ? (zh ? '暂无邮件' : 'No mail') : (zh ? '暂无文档' : 'Empty')}</div>
                        )}
                        {previewFiles.length < (src.preview?.fileCount || 0) && (
                          <div className={css.previewMore}>{zh ? `还有 ${src.preview.fileCount - previewFiles.length} 个文件待构建` : `${src.preview.fileCount - previewFiles.length} more files pending`}</div>
                        )}
                        {srcDocs.map(doc => (
                          <div key={doc.id}
                            className={clsx(css.docRow, tab === 'docs' && selectedDocId === doc.id && css.docRowActive)}
                            title={doc.relPath} onClick={() => openDocument(doc.id)}>
                            <FileTypeIcon path={doc.title} size={20} />
                            <span className={css.docRowTitle}>{doc.title}</span>
                            {doc.note && (
                              <span className={clsx(css.statusDot, doc.note.stale ? css.statusStale : css.statusReady)}
                                title={doc.note.stale ? (zh ? '源已变更' : 'Stale') : (zh ? '已沉淀' : 'Distilled')} />
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          </div>
          <div className={css.buildPanel}>
            {kbBuild?.running && (
              <div className={css.buildProgress}>
                <div className={css.buildProgressHead}>
                  <span>{zh ? `正在处理：${kbBuild.sourceName || '知识库'}${kbBuild.batchTotal ? `（来源 ${kbBuild.batchIndex}/${kbBuild.batchTotal}）` : ''}` : `Processing ${kbBuild.sourceName || 'library'}${kbBuild.batchTotal ? ` (${kbBuild.batchIndex}/${kbBuild.batchTotal})` : ''}`}</span>
                  <span>{kbBuild.total > 0 ? `${Math.min(100, Math.round((kbBuild.processed / kbBuild.total) * 100))}%` : '…'}</span>
                </div>
                <div className={css.buildProgressTrack}>
                  <div className={css.buildProgressFill} style={{ width: `${kbBuild.total > 0 ? Math.max(4, Math.round((kbBuild.processed / kbBuild.total) * 100)) : 4}%` }} />
                </div>
              </div>
            )}
            <button type="button" className={css.primaryBtn} disabled={buildBusy || kbBuild?.running} onClick={() => void handleBuildKnowledge()}>
              {kbBuild?.running || buildBusy ? (zh ? '正在构建…' : 'Building…') : (zh ? '构建 / 更新知识库' : 'Build / Update Library')}
            </button>
          </div>
        </aside>

        {/* Column 2: Single clean focused canvas (no nested third column) */}
        <section className={css.mainPane}>
          {tab === 'qa' && (
            <div className={css.qaWrap}>
              <div className={css.qaScroll}>
                {!qaItems.length && !customPreview && (
                  <div className={css.emptyState}>
                    <div className={css.emptyIcon}><Icon name="database-outline" size={22} /></div>
                    <h2 className={css.emptyTitle}>
                      {stats.docCount > 0 ? (zh ? '向你的本地资料提问' : 'Ask your local library') : (zh ? '导入资料即可开始提问' : 'Add files to get started')}
                    </h2>
                    <div className={css.emptyActions}>
                      {stats.docCount === 0 ? (
                        <button type="button" className={css.primaryBtn} onClick={() => void handleImportSamples()}>
                          {zh ? '导入星港示例资料' : 'Import sample docs'}
                        </button>
                      ) : (
                        [
                          zh ? '星港项目二期的上线日期、负责人和预算上限？' : 'Launch date, owner, and budget cap?',
                          zh ? '梳理当前所有待办和责任人' : 'List all action items and owners',
                          zh ? '汇总当前主要风险与约束' : 'Summarize key risks',
                        ].map(sample => (
                          <button key={sample} type="button" className={css.promptChip} onClick={() => void handleAsk(sample)}>
                            <Icon name="sparkle" size={13} />
                            <span>{sample}</span>
                          </button>
                        ))
                      )}
                    </div>
                  </div>
                )}

                {qaItems.map(item => {
                  const expandedIdx = openExcerpt[item.id]
                  const activeHit = expandedIdx !== undefined ? item.hits?.[expandedIdx] : null
                  return (
                    <article key={item.id} className={css.qaItem}>
                      <div className={css.qaQuestion}>{item.query}</div>
                      <div className={css.qaAnswer}><Markdown text={item.answer} /></div>
                      {item.daily && item.exportToken && (
                        <div className={css.dailyExportBar}>
                          <span>{zh ? '已生成逐日统计，可直接下载表格' : 'Daily rows are ready to download'}</span>
                          <div className={css.dailyExportActions}>
                            <button type="button" className={css.actionBtn} onClick={() => void handleExport(item, 'docx')}>Word</button>
                            <button type="button" className={css.actionBtn} onClick={() => void handleExport(item, 'xlsx')}>Excel</button>
                          </div>
                        </div>
                      )}
                      {item.hits?.length > 0 && (
                        <>
                          <div className={css.citationsRow}>
                            {item.hits.map((hit, idx) => (
                              <button key={hit.ref} type="button"
                                className={clsx(css.citationChip, expandedIdx === idx && css.citationChipOpen)}
                                onClick={() => setOpenExcerpt(cur => ({ ...cur, [item.id]: cur[item.id] === idx ? undefined : idx }))}>
                                <span className={css.citationIndex}>[{idx + 1}]</span>
                                <FileTypeIcon path={hit.title} size={15} />
                                <span className={css.citationLabel}>{hit.title}</span>
                              </button>
                            ))}
                          </div>
                          {activeHit && (
                            <div className={css.excerptBox}>
                              <div className={css.excerptHead}>
                                <span>{activeHit.title} · {activeHit.location}</span>
                                <button type="button" className={css.miniBtn} onClick={() => setOpenExcerpt(cur => ({ ...cur, [item.id]: undefined }))}>
                                  <Icon name="close-outline" size={13} />
                                </button>
                              </div>
                              <pre className={css.excerptBody}>{activeHit.text}</pre>
                            </div>
                          )}
                        </>
                      )}
                      <div className={css.answerToolbar}>
                        <button type="button" className={css.toolLink} onClick={() => void handleSaveAsNote(item)}>
                          <Icon name="save-outline" size={13} />
                          <span>{zh ? '沉淀笔记' : 'Save note'}</span>
                        </button>
                        {item.hits?.length > 0 && (
                          <>
                            <button type="button" className={css.toolLink} onClick={() => void handleExport(item, 'docx')}>
                              <Icon name="download-outline" size={13} />
                              <span>Word</span>
                            </button>
                            <button type="button" className={css.toolLink} onClick={() => void handleExport(item, 'xlsx')}>
                              <Icon name="download-outline" size={13} />
                              <span>Excel</span>
                            </button>
                          </>
                        )}
                      </div>
                    </article>
                  )
                })}

                {customPreview && (
                  <div className={css.previewCard}>
                    <div className={css.previewTitle}>
                      <Icon name="shield-outline" size={15} />
                      <span>{zh ? `确认外发至 ${customPreview.origin}（${previewRefs.size} 段）` : `Confirm send to ${customPreview.origin}`}</span>
                    </div>
                    <div className={css.previewList}>
                      {customPreview.hits.map((h, i) => (
                        <label key={h.ref} className={css.previewRow}>
                          <input type="checkbox" checked={previewRefs.has(h.ref)}
                            onChange={e => setPreviewRefs(cur => {
                              const next = new Set(cur)
                              e.target.checked ? next.add(h.ref) : next.delete(h.ref)
                              return next
                            })} />
                          <div>
                            <strong>[{i + 1}] {h.title}</strong>
                            <div style={{ color: 'var(--dsw-alias-label-secondary)', marginTop: 2 }}>{h.text.slice(0, 120)}…</div>
                          </div>
                        </label>
                      ))}
                    </div>
                    <div className={css.rowBetween}>
                      <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12.5 }}>
                        <input type="checkbox" checked={previewRedact} onChange={e => setPreviewRedact(e.target.checked)} />
                        <span>{zh ? '先本机脱敏' : 'Redact locally'}</span>
                      </label>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <button type="button" className={css.ghostBtn} onClick={() => setCustomPreview(null)}>{t('取消')}</button>
                        <button type="button" className={clsx(css.primaryBtn, css.primaryBtnSm)} disabled={qaBusy || !previewRefs.size} onClick={() => void handleConfirmCustom()}>
                          {qaBusy ? (zh ? '发送中…' : 'Sending…') : (zh ? '确认发送' : 'Send')}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              <div className={css.qaComposer}>
                <div className={css.qaComposerBox}>
                  <select className={css.scopeSelect} value={qaScope} onChange={e => setQaScope(e.target.value)}>
                    <option value="">{zh ? '全部来源' : 'All sources'}</option>
                    {enabledSources.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
                  </select>
                  <textarea className={css.qaTextarea} rows={1} value={question}
                    placeholder={zh ? '输入问题，Enter 发送…' : 'Ask a question…'}
                    onChange={e => setQuestion(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void handleAsk() } }} />
                  <button type="button" className={clsx(css.primaryBtn, css.primaryBtnSm)} disabled={qaBusy || !question.trim()} onClick={() => void handleAsk()}>
                    {qaBusy ? (zh ? '思考中…' : 'Thinking…') : (zh ? '提问' : 'Ask')}
                  </button>
                </div>
              </div>
            </div>
          )}

          {tab === 'docs' && (
            <div className={css.readerWrap}>
              {!docDetail ? (
                <div className={css.emptyState}>
                  <div className={css.emptyIcon}><Icon name="deliver-doc" size={22} /></div>
                  <h2 className={css.emptyTitle}>{zh ? '在左侧选择一份文档' : 'Select a document from the left'}</h2>
                </div>
              ) : (
                <div className={css.readerInner}>
                  <div className={css.detailHead}>
                    <div className={css.detailTitleRow}>
                      <FileTypeIcon path={docDetail.title} size={34} />
                      <div>
                        <h2>{docDetail.title}</h2>
                        <div className={css.detailMeta}>
                          {docDetail.sourceName} · {docDetail.charCount.toLocaleString()} {zh ? '字' : 'chars'}
                        </div>
                      </div>
                    </div>
                    <button type="button" className={clsx(css.primaryBtn, css.primaryBtnSm)} disabled={distillBusy}
                      onClick={() => void handleDistill(docDetail.id)}>
                      <Icon name="sparkle" size={13} />
                      <span>{distillBusy ? (zh ? '提炼中…' : 'Distilling…') : docDetail.note ? (zh ? '更新提炼' : 'Refresh') : (zh ? 'AI 提炼' : 'Distill')}</span>
                    </button>
                  </div>

                  {docDetail.note ? (
                    <>
                      <div className={css.summaryHero}>
                        <p className={css.summaryText}>{docDetail.note.summary}</p>
                        {docDetail.note.tags?.length > 0 && (
                          <div className={css.tagsRow}>
                            {docDetail.note.tags.map(tag => <span key={tag} className={css.tagPill}>#{tag}</span>)}
                          </div>
                        )}
                      </div>

                      {docDetail.note.facts?.length > 0 && (
                        <div className={css.takeaways}>
                          {docDetail.note.facts.map((fact, idx) => (
                            <div key={idx} className={css.takeawayRow}>
                              <div className={css.takeawayMain}>
                                <span className={clsx(css.kindBadge, kindClass(fact.kind))}>{fact.kind}</span>
                                <span style={{ flex: 1 }}>{fact.text}</span>
                                {fact.quote && (
                                  <button type="button" className={css.quoteBtn}
                                    onClick={() => setOpenQuotes(cur => ({ ...cur, [idx]: !cur[idx] }))}>
                                    {openQuotes[idx] ? (zh ? '收起' : 'Hide') : (zh ? '引文' : 'Quote')}
                                  </button>
                                )}
                              </div>
                              {openQuotes[idx] && fact.quote && (
                                <div className={css.quoteReveal}>
                                  “{fact.quote}”{fact.location ? ` · ${fact.location}` : ''}
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className={css.emptyState}>
                      <button type="button" className={css.primaryBtn} disabled={distillBusy}
                        onClick={() => void handleDistill(docDetail.id)}>
                        <Icon name="sparkle" size={14} />
                        <span>{distillBusy ? (zh ? '正在提炼…' : 'Distilling…') : (zh ? 'AI 提炼笔记' : 'Distill Note')}</span>
                      </button>
                    </div>
                  )}

                  <button type="button" className={css.sourceToggle} onClick={() => setRawOpen(v => !v)}>
                    <Icon name={rawOpen ? 'chevron-up-outline' : 'chevron-down-outline'} size={13} />
                    <span>{rawOpen ? (zh ? '收起原文' : 'Hide source') : (zh ? `查看原文（${docDetail.chunks.length} 段）` : `View source (${docDetail.chunks.length})`)}</span>
                  </button>

                  {rawOpen && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {docDetail.chunks.slice(0, 12).map(ch => (
                        <div key={ch.id} className={css.chunkCard}>
                          <div className={css.chunkLoc}>{ch.location}</div>
                          <div style={{ whiteSpace: 'pre-wrap' }}>{ch.text}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {tab === 'topics' && (
            <div className={css.topicsWrap}>
              <div className={css.topicsInner}>
                <form className={css.topicBuilder} onSubmit={handleCreateTopic}>
                  <div className={css.topicInputRow}>
                    <input className={css.input} placeholder={zh ? '输入主题名，勾选 2 篇以上文档跨篇归纳…' : 'Topic title (select 2+ docs)…'}
                      value={topicName} onChange={e => setTopicName(e.target.value)} />
                    <button type="submit" className={css.primaryBtn} disabled={topicBusy || !topicName.trim() || checkedDocs.size < 2}>
                      <Icon name="sparkle" size={14} />
                      <span>{topicBusy ? (zh ? '归纳中…' : 'Working…') : (zh ? '生成主题' : 'Synthesize')}</span>
                    </button>
                  </div>
                  {summarizedDocs.length > 0 && (
                    <div className={css.citationsRow}>
                      {summarizedDocs.map(doc => {
                        const active = checkedDocs.has(doc.id)
                        return (
                          <button key={doc.id} type="button"
                            className={clsx(css.docPickChip, active && css.docPickChipActive)}
                            onClick={() => setCheckedDocs(cur => {
                              const next = new Set(cur)
                              active ? next.delete(doc.id) : next.add(doc.id)
                              return next
                            })}>
                            <FileTypeIcon path={doc.title} size={15} />
                            <span className={css.citationLabel}>{doc.title}</span>
                            {active && <Icon name="check-outline" size={12} />}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </form>

                {!topics.length ? (
                  <div className={css.emptyState}>
                    <div className={css.emptyIcon}><Icon name="layers-outline" size={22} /></div>
                    <h2 className={css.emptyTitle}>{zh ? '勾选上方文档，生成跨文档主题' : 'Select docs above to synthesize a topic'}</h2>
                  </div>
                ) : (
                  topics.map(tp => (
                    <article key={tp.id} className={css.topicCard}>
                      <div className={css.topicHeader}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                          <h3>{tp.name}</h3>
                          {tp.stale && <span className={clsx(css.kindBadge, css.kindRisk)}>{zh ? '待更新' : 'Stale'}</span>}
                        </div>
                        <div style={{ display: 'flex', gap: 2 }}>
                          <button type="button" className={css.miniBtn} title={zh ? '重新归纳' : 'Refresh'} disabled={topicBusy}
                            onClick={() => void guard(async () => {
                              setTopicBusy(true)
                              try { await api('kbSaveTopic', { id: tp.id, name: tp.name, docIds: tp.docs.map(d => d.id) }); await refreshAll() }
                              finally { setTopicBusy(false) }
                            })}>
                            <Icon name="refresh-outline" size={14} />
                          </button>
                          <button type="button" className={clsx(css.miniBtn, css.miniBtnDanger)} title={zh ? '删除' : 'Delete'}
                            onClick={() => void guard(async () => { await api('kbDeleteTopic', tp.id); await refreshAll() })}>
                            <Icon name="trash-outline" size={14} />
                          </button>
                        </div>
                      </div>

                      <div className={css.summaryHero}>
                        <p className={css.summaryText}>{tp.summary}</p>
                      </div>

                      <div className={css.takeaways}>
                        {tp.points.map((pt, idx) => (
                          <div key={idx} className={css.takeawayRow}>
                            <div className={css.takeawayMain}>
                              <span className={clsx(css.kindBadge, kindClass(pt.kind))}>{pt.kind}</span>
                              <span style={{ flex: 1 }}>{pt.text}</span>
                              {pt.refs?.length > 0 && (
                                <span style={{ fontSize: 11.5, color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' }}>
                                  {pt.refs.map(r => tp.docs[r - 1]?.title).filter(Boolean).join(' · ')}
                                </span>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>

                      <div className={css.citationsRow}>
                        {tp.docs.map(d => (
                          <span key={d.id} className={css.citationChip} style={{ cursor: 'default' }}>
                            <FileTypeIcon path={d.title} size={14} />
                            <span className={css.citationLabel}>{d.title}</span>
                          </span>
                        ))}
                      </div>
                    </article>
                  ))
                )}
              </div>
            </div>
          )}

          {tab === 'tools' && (
            <div className={css.toolsWrap}>
              <div className={css.toolsInner}>
                <form className={css.toolSearch} onSubmit={event => { event.preventDefault(); void handleKnowledgeTools() }}>
                  <input className={css.input} value={toolQuery} onChange={event => setToolQuery(event.target.value)}
                    placeholder={zh ? '输入邮件主题、项目名或日报日期与指标…' : 'Search mail threads or daily reports…'} />
                  <button type="submit" className={css.primaryBtn} disabled={toolBusy || !toolQuery.trim()}>
                    {toolBusy ? (zh ? '查询中…' : 'Searching…') : (zh ? '本地查询' : 'Search locally')}
                  </button>
                </form>
                {!toolResult ? (
                  <div className={css.emptyState}><div className={css.emptyIcon}><Icon name="mail-read-outline" size={22} /></div><h2 className={css.emptyTitle}>{zh ? '邮件线程和日报统计只在本机处理' : 'Mail threads and report statistics stay local'}</h2></div>
                ) : (
                  <>
                    <section className={css.toolCard}>
                      <h3>{zh ? '邮件线程' : 'Mail threads'}</h3>
                      {!toolResult.threads.length ? <div className={css.toolEmpty}>{zh ? '没有找到匹配线程' : 'No matching threads'}</div> : toolResult.threads.map(thread => (
                        <article key={thread.id} className={css.toolItem}>
                          <strong>{thread.subject || '(无主题)'}</strong>
                          {thread.messages.slice(0, 3).map(message => <div key={message.docId} className={css.toolMeta}>{message.sender} · {message.sentAt ? new Date(message.sentAt).toLocaleString() : ''}<br />{message.body.slice(0, 240)}</div>)}
                        </article>
                      ))}
                    </section>
                    <section className={css.toolCard}>
                      <h3>{zh ? '明确决策' : 'Explicit decisions'}</h3>
                      {!toolResult.decisions.length ? <div className={css.toolEmpty}>{zh ? '没有找到明确决策句' : 'No explicit decisions found'}</div> : toolResult.decisions.map(item => <div key={`${item.docId}-${item.sentence}`} className={css.toolItem}><strong>{item.sentence}</strong><div className={css.toolMeta}>{item.sender} · {item.sentAt ? new Date(item.sentAt).toLocaleString() : ''}</div></div>)}
                    </section>
                    <section className={css.toolCard}>
                      <h3>{zh ? '日报统计' : 'Daily report statistics'}</h3>
                      {!toolResult.statistics.rows.length ? <div className={css.toolEmpty}>{zh ? '没有识别到带业务日期和指标的日报' : 'No parseable daily reports found'}</div> : <div className={css.tableWrap}><table className={css.toolTable}><thead><tr><th>{zh ? '日期' : 'Day'}</th><th>{zh ? '来源' : 'Title'}</th>{toolResult.statistics.metrics.map(metric => <th key={metric}>{metric}</th>)}</tr></thead><tbody>{toolResult.statistics.rows.map(row => <tr key={`${row.day}-${row.title}`}><td>{row.day}</td><td>{row.title}</td>{toolResult.statistics.metrics.map(metric => <td key={metric}>{row[metric] ?? '—'}</td>)}</tr>)}</tbody></table></div>}
                    </section>
                  </>
                )}
              </div>
            </div>
          )}
        </section>
      </div>
    </div>
  )
}
