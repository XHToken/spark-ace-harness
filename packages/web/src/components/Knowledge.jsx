import { LibraryTools, Clarify } from './LibraryTools.jsx'
import { RefreshSettings } from './RefreshSettings.jsx'
import { Notebook } from './Notebook.jsx'
import { CustomQuestion } from './CustomQuestion.jsx'
import { BuildProgress } from './SourceQueue.jsx'
import { KnowledgeSources, ScopeOptions } from './KnowledgeSources.jsx'
import { KnowledgeResults } from './KnowledgeResults.jsx'
import { Component, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useStore } from '../store.js'
import { useLanguage } from '../i18n.js'
import { Icon } from '../ui/Icon.jsx'
import style from './Knowledge.module.css'

// Isolate portal failures so a rendering error cannot unmount the conversation.
class LibraryBoundary extends Component {
  state = { failed:false }
  static getDerivedStateFromError() { return { failed:true } }
  render() {
    if (!this.state.failed) return this.props.children
    const { t, close } = this.props
    return <div className={style.recovery} role="alert">
      <span>{t('知识库未能打开，请关闭后重试。','The library could not open. Close it and try again.')}</span>
      <button type="button" onClick={close}>{t('关闭','Close')}</button>
    </div>
  }
}

export function KnowledgeEntry({ wide, css }) {
  const [open,setOpen] = useState(false)
  const [request,setRequest] = useState(null)
  useEffect(() => {
    const start = e => { setRequest(String(e.detail || '').slice(0,400)); setOpen(true) }
    window.addEventListener('knowledge-task', start)
    return () => window.removeEventListener('knowledge-task', start)
  }, [])
  const zh = useLanguage().startsWith('zh')
  const t = (cn,en) => zh ? cn : en
  const job = useStore(s => s.kbBuild)
  const label = t('本地知识库','Local library')
  const close = () => {setOpen(false);setRequest(null)}
  return <div className={[css.triggerRow, !wide && css.railRow,job?.running && style.withProgress].filter(Boolean).join(' ')}>
    <button type="button" className={[css.trigger,!wide && css.rail].filter(Boolean).join(' ')}
      title={label} aria-label={label} aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Icon name="folder-open-outline" size={wide ? 16 : 18} />
      {wide && <span className={css.triggerLabel}>{label}</span>}
    </button>
    {job?.running && <div className={style.sideProgress}>
      <BuildProgress job={job} t={t} compact={!wide} sidebar />
    </div>}
    {open && createPortal(<LibraryBoundary t={t} close={close}>
      <Knowledge request={request} close={close} />
    </LibraryBoundary>, document.body)}
  </div>
}

const tools = [
  ['notes','逐篇总结','Summaries'], ['topics','知识主题','Topics'],
  ['discussions','邮件与别名','Mail & aliases'], ['schedule','定时报告','Schedules'],
  ['refresh','定时更新','Scheduled refresh'],
]

function Knowledge({ close, request }) {
  const dialog = useRef(null)
  const updates = useRef(null)
  const zh = useLanguage().startsWith('zh')
  const t = (cn,en) => zh ? cn : en
  const model = useStore(s => s.settings?.model)
  const local = model?.source === 'local'
  const custom = model?.source === 'custom'
  const modelId = useStore(s => s.settings?.model?.id)
  const modelReady = useStore(s => s.models?.models?.some(m => m.id === modelId && m.installed && m.settings))
  const { api, openSettings } = useStore.getState()
  const job = useStore(s=>s.kbBuild)
  const building = !!job?.running
  const previousJob = useRef(job?.id)
  const view = useRef(null)
  const [sources,setSources] = useState([])
  const [listError,setListError] = useState('')
  const [loadingList,setLoadingList] = useState(true)
  const [retry,setRetry] = useState(0)
  const listVersion = useRef(0)
  const [findings,setFindings] = useState(null)
  const [query,setQuery] = useState(request ?? '')
  const [useAI,setUseAI] = useState(false)
  const [scope,setScope] = useState('')
  const [result,setResult] = useState(null)
  const [tab,setTab] = useState('tasks')
  const [noteSource,setNoteSource] = useState('')
  const openTab = (next,folder='') => {
    setTab(next);setNoteSource(folder);setError('');setFindings(null)
    if(view.current) view.current.scrollTop=0
  }
  const [working,setBusy] = useState(false)
  const [sending,setSending] = useState(false)
  useEffect(()=>{
    setResult(current=>current?.preview ? null : current)
  },[model])
  const busy = working || building || sending
  const [error,setError] = useState('')
  async function run(fn) {
    if (view.current) view.current.scrollTop = 0
    setError(''); setBusy(true); setResult(null)
    try { await fn() } catch (e) { setError(e.message) } finally { setBusy(false) }
  }
  useEffect(() => {
    const node = dialog.current
    if (!node.open) node.showModal()
    if (typeof BroadcastChannel === 'undefined') return () => node.close()
    const channel = new BroadcastChannel('ace-knowledge-library')
    updates.current = channel
    channel.onmessage = () => close()
    return () => { updates.current = null; channel.close(); node.close() }
  }, [])
  // A slow initial list must not overwrite a newer snapshot from an import.
  useEffect(() => {
    const version = ++listVersion.current
    // Reconnecting can deliver the finished job without a running event.
    if (building || previousJob.current!==job?.id) {
      previousJob.current=job?.id
      setError('')
      setResult(null)
      setFindings(null)
    }
    setLoadingList(true)
    setListError('')
    api('kbList').then(rows => {
      if (version === listVersion.current) setSources(rows)
    }).catch(e => {
      if (version === listVersion.current) setListError(e.message)
    }).finally(()=>{
      if (version === listVersion.current) setLoadingList(false)
    })
    return () => { listVersion.current++ }
  },[building,job?.id,retry])
  function onSourcesChanged(rows) {
    listVersion.current++
    setLoadingList(false)
    setListError('')
    setSources(rows)
    setFindings(null)
    setResult(null)
    setError('')
    // Posting through the listening channel notifies other views without closing this one.
    updates.current?.postMessage('invalidate')
  }
  function change(op,id) {
    if (op === 'remove' && !confirm(t('移除此来源的本地索引？原文件会保留。','Remove this index and keep the original files?'))) return
    return run(async () => {
      const rows = await (op === 'sample' ? api('kbSample') : api('kbChange',op,id))
      onSourcesChanged(rows)
      if (op === 'sample') {
        const term = '星港'
        setTab('tasks'); setQuery(term); setScope('')
        setResult(await api('kbSearch',{query:term}))
      }
    })
  }
  const enabled = sources.filter(s => s.enabled && s.files > 0)
  const ready = !loadingList && !listError && enabled.some(s => !scope || s.id === scope) && !!query.trim()
  const canAsk = local && modelReady
  async function review(id,offset=0) {
    if (busy) return
    setBusy(true); setError('')
    const version=listVersion.current
    try {
      const data = await api('kbReview',id,offset)
      if (version!==listVersion.current) return
      openTab('tasks',id)
      setFindings(data)
    } catch(e) { setError(e.message) }
    finally { setBusy(false) }
  }
  const task = () => run(async () => {
    setResult(await api('kbTask',{query,id:scope,ai:!!(useAI && canAsk)}))
  })
  const sendToAgent = () => run(async()=>{
    if (!canAsk || !scope || !ready) return
    if (!confirm(t('将所选来源的只读查询工具绑定到新本机会话？检索结果会保存在对话历史中。本会话仅允许内置模型。','Grant this new local conversation read access to one source? Evidence stays in the conversation history.'))) return
    const c=await api('kbAgent',scope)
    const store=useStore.getState()
    await store.select(c.id)
    await store.send(query.trim(),[])
    close()
  })
  function clarify(term,choice){
    const pos=term ? query.toLowerCase().indexOf(term) : -1
    setQuery(pos>=0 ? query.slice(0,pos)+choice+query.slice(pos+term.length) : choice+' 最终决定')
    setResult(null)
  }
  const askCustom = () => run(async () => {
    const preview = await api('kbQuestionPreview',{query,id:scope})
    // A period report also has a token, used only for exports.
    if (preview.token && preview.origin && model!==useStore.getState().settings?.model) {
      throw Error(t('模型已切换，请重新提问。','Model changed. Ask again.'))
    }
    setResult(preview.token && preview.origin ? {preview} : preview)
  })
  async function sendCustom(refs) {
    const token = result?.preview?.token
    if (!token || busy) return
    setSending(true); setError('')
    try {
      const response = await api('kbQuestionSend',{token,refs,confirmed:true})
      setResult(response)
    } catch (e) {
      setError(e.message); setResult(null)
    } finally {
      setSending(false)
      if (view.current) view.current.scrollTop = 0
    }
  }
  const search = ask => run(async () => {
    const data = await api('kbSearch',{query,id:scope,ask})
    setResult({...data,ask,fallback:!ask && !canAsk && !custom})
  })
  const canSubmit = ready && !busy && !result?.preview
  function ask() {
    if (!canSubmit) return
    if (custom) void askCustom()
    else void search(!!canAsk)
  }
  function selectScope(value) {
    setScope(value); setResult(null); setError('')
  }
  const selected = enabled.find(s=>s.id===scope)
  const unavailable = t('来源不可用，请重新选择','Source unavailable. Choose again.')
  const tool = findings ? ['findings','查看提炼','Findings'] : tools.find(([key])=>key===tab)
  const manage = () => {close();openSettings('models')}
  const [toolsOpen,setToolsOpen] = useState(false)
  const trigger = useRef(null)
  const menu = useRef(null)
  const more = t('更多工具','More tools')
  function dismissOutside(event) {
    if (toolsOpen && !menu.current?.contains(event.target)) setToolsOpen(false)
  }
  function dismissTools() {
    setToolsOpen(false)
    trigger.current?.focus()
  }
  function pickTool(action) {
    dismissTools()
    action()
  }
  return <dialog ref={dialog} aria-labelledby="kb-title" className={style.panel}
    onPointerDownCapture={dismissOutside} onFocusCapture={dismissOutside}
    onCancel={event=>{
      if (!toolsOpen) return close()
      event.preventDefault()
      dismissTools()
    }}>
    <header>
      <h2 id="kb-title">{t('本地知识库','Local library')}</h2>
      <div ref={menu} className={style.more}>
        <button type="button" ref={trigger} aria-expanded={toolsOpen} aria-label={more} title={more}
          onClick={()=>setToolsOpen(open=>!open)}>•••</button>
        {toolsOpen && <div className={style.tools} role="group" aria-label={more}>
          <div className={style.toolGrid}>
            {tools.map(([key,cn,en])=><button key={key} type="button" aria-pressed={tab===key}
              disabled={working || sending} onClick={()=>pickTool(()=>openTab(key))}>{t(cn,en)}</button>)}
            <button type="button" disabled={busy} onClick={()=>pickTool(manage)}>{t('管理模型','Manage models')}</button>
          </div>
          {!tool && <>
            <label>{t('检索范围','Search in')}
              <select disabled={busy} value={scope} onChange={e=>selectScope(e.target.value)}>
                <option value="">{t('所有已启用来源','All enabled sources')}</option>
                {scope && !selected && <option disabled value={scope}>{unavailable}</option>}
                <ScopeOptions {...{t,sources}} />
              </select>
            </label>
            {canAsk && <label><input type="checkbox" checked={useAI} disabled={busy} onChange={e=>setUseAI(e.target.checked)} />
              {t('导出时使用内置模型生成综述','Summarize locally for export')}</label>}
            <div className={style.toolGrid}>
              <button type="button" disabled={!ready || busy} onClick={()=>pickTool(()=>search(false))}>{t('搜索原文','Search text')}</button>
              <button type="button" disabled={!ready || busy} onClick={()=>pickTool(task)}>{t('整理事项与导出','Prepare Office files')}</button>
              {canAsk && <button type="button" disabled={!ready || busy || !scope} onClick={()=>pickTool(sendToAgent)}
                title={t('请先选择一个来源','Choose one source')}>{t('交给本机 Agent','Local Agent')}</button>}
            </div>
          </>}
        </div>}
      </div>
      <button type="button" onClick={close} aria-label={t('关闭','Close')}>×</button>
    </header>
    <section className={style.main}>
      <KnowledgeSources {...{t,sources,busy,change,review,api,job,openTab,onSourcesChanged}} sourceError={error}
        listError={listError} loadingList={loadingList} retryList={()=>setRetry(n=>n+1)} />
      <article ref={view}>
        {tool && <>
          <div className={style.toolHeading}>
            <button type="button" disabled={working} onClick={()=>openTab('tasks')}>{t('← 返回问答','← Back to Q&A')}</button>
            <strong>{t(tool[1],tool[2])}{findings && ' · '+findings.hits[0].name}</strong>
          </div>
          {error && <p role="alert">{error}</p>}
          {findings ? <>
            <div className={style.actions}>
              <button disabled={busy || !findings.page.offset} onClick={()=>review(noteSource,findings.page.offset-16)}>{t('上一页','Previous')}</button>
              <span>{findings.hits.length ? findings.page.offset+1 : 0} – {findings.page.offset+findings.hits.length}</span>
              <button disabled={busy || findings.page.next===null} onClick={()=>review(noteSource,findings.page.next)}>{t('下一页','Next')}</button>
            </div>
            <KnowledgeResults key={noteSource+findings.page.offset} result={findings} t={t} />
          </> : tab==='refresh' ? <RefreshSettings {...{t,api,sources,job,busy,loadingList}} /> :
          ['discussions','schedule'].includes(tab) ? <LibraryTools key={tab} {...{tab,api,sources,t,busy}}/> :
            <Notebook key={tab+noteSource} {...{t,api,job,sources,tab,openTab,manage}} initialSource={noteSource} />}
        </>}
        {/* Preserve the draft, expanded evidence and report page while using a tool. */}
        <div hidden={!!tool}>
          <form className={style.question} onSubmit={e=>{e.preventDefault();ask()}}>
            <textarea aria-label={t('向知识库提问','Ask the library')}
              title={t('Enter 提问，Shift + Enter 换行','Enter to ask, Shift + Enter for a new line')} maxLength={400} rows={3} disabled={working || sending}
              placeholder={loadingList ? t('正在加载资料…','Loading sources…') : enabled.length ? t('向知识库提问…','Ask the library…') : t('请先在左侧生成或启用知识库','Build or enable a source first')}
              value={query} onChange={e=>{setQuery(e.target.value);setResult(null);setError('')}}
              onKeyDown={e=>{
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
                e.preventDefault()
                if (!e.repeat) ask()
              }}/>
            <div>
              {scope && <button type="button" className={style.scope} disabled={busy} title={selected?.url || selected?.name || unavailable}
                aria-label={t('恢复所有已启用来源','Use all enabled sources')} onClick={()=>selectScope('')}>
                <span>{selected?.name || selected?.url || unavailable}</span> ×
              </button>}
              <button type="submit" disabled={!canSubmit}>{t('提问','Ask')} ↑</button>
            </div>
          </form>
          {working && !building && <p role="status">{t('正在处理…','Working…')}</p>}
          {!tool && error && <p role="alert">{error}</p>}
          {result?.clarification && <Clarify result={result} choose={clarify} t={t}/>}
          {result?.preview && <CustomQuestion key={result.preview.token} preview={result.preview} t={t}
            busy={busy} sending={sending} send={sendCustom} cancel={()=>setResult(null)}/>}
          {result && !result.preview && !result.clarification && <KnowledgeResults key={result.token || query} result={result} t={t} />}
        </div>
      </article>
    </section>
  </dialog>
}
