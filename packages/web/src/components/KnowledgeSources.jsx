import { MailTree, toggleFolder } from './MailTree.jsx'
import { useStore } from '../store.js'
import { Candidate, BuildBar } from './SourceQueue.jsx'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import css from './Knowledge.module.css'

const clients = { coremail:'Coremail', foxmail:'Foxmail', thunderbird:'Thunderbird', outlook:'Outlook', eml:'EML' }
const paths = {
  documents:'M2 6a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z M2 10h20',
  mail:'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2Z M3 7l9 6 9-6',
  online:'M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7L12 5 M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7L12 19',
}
const groups = [
  ['documents','本地文档','Local files'],
  ['mail','邮件','Mail'],
  ['online','在线文档','Online documents'],
]

export function ScopeOptions({ t, sources }) {
  return groups.map(([kind,cn,en]) => {
    const items = sources.filter(s => s.kind === kind && s.enabled && s.files > 0)
    return items.length ? <optgroup key={kind} label={t(cn,en)}>
      {items.map(s => <option key={s.id} value={s.id}>{s.url || s.name}</option>)}
    </optgroup> : null
  })
}

function SourceDialog({ title, close, children, footer, t }) {
  const ref = useRef(null)
  useLayoutEffect(()=>{
    const node = ref.current
    node.showModal()
    return ()=>node.close()
  },[])
  return <dialog ref={ref} className={css.sourceDialog} aria-labelledby="kb-source-title"
    onCancel={event=>{event.preventDefault();event.stopPropagation();close()}}>
    <header>
      <h3 id="kb-source-title">{title}</h3>
      <button type="button" onClick={close} aria-label={t('关闭来源窗口','Close sources')}>×</button>
    </header>
    <div className={css.sourceBody}>{children}</div>
    <footer>
      <span aria-live="polite">{footer}</span>
      <button type="button" onClick={close}>{t('完成','Done')}</button>
    </footer>
  </dialog>
}

function Source({ s, t, reveal, busy:locked, change, review, openTab, selected, select, error, browserAction }) {
  const row=useRef(null)
  useEffect(()=>{
    if(reveal)row.current?.scrollIntoView?.({block:'nearest'})
  },[reveal])
  return <div ref={row} className={css.savedRow}>
    <input type="checkbox" checked={selected} disabled={locked || !s.enabled} onChange={()=>select(s.id)}
      aria-label={t('更新','Refresh') + ' ' + (s.url || s.name)}/>
    <details className={css.item} open={reveal}>
    <summary>
      <span className={css.itemName} title={s.url || s.name}>{s.url || s.name}</span>
      <span className={css.itemCount}>{!s.enabled ? t('已停用','Off') :
        s.files + (s.kind === 'mail' ? t(' 封',' emails') : t(' 份',' files'))}</span>
    </summary>
    {s.url && <p>{s.url}</p>}
    {!!s.partial && <p role="alert">{t('仅采集部分可见内容','Only part of the document was captured')}</p>}
    {s.url && <div className={css.sourceButtons}>
      <button disabled={locked||!s.enabled} onClick={()=>browserAction(s.id,'login')}>{t('浏览器登录','Sign in')}</button>
      <button disabled={locked||!s.enabled} onClick={()=>browserAction(s.id,'read',s.url)}>{t('读取并总结','Read & summarize')}</button>
      <button disabled={locked} onClick={()=>browserAction(s.id,'clear')}>{t('清除此站登录','Clear session')}</button>
    </div>}
    {!!s.reused && <p>{t('上次更新复用','Reused last time')} · {s.reused}</p>}
    {!!s.emptyBodies && <p role="alert">{t('未提取到正文的邮件','Messages without readable body')} · {s.emptyBodies}</p>}
    {s.kind === 'mail' && <p>{clients[s.client]} · {s.client==='coremail' && (s.logical ? t('邮件文件夹 · ','Mailbox · ') : t('磁盘目录 · ','Disk folder · '))}{s.recursive ? t('包含子目录','Includes subfolders') : t('仅此目录','This folder only')}</p>}
    {!!(s.attachments || s.failed) && <p>{t('附件','Attachments')} · {s.attachments} {t('已读取','indexed')} · {s.failed} {t('已跳过','skipped')}</p>}
    <p>{new Date(s.updated*1000).toLocaleString()} · {s.skipped} {t('项跳过','skipped')}</p>
    {!!s.enabled && !!s.files && !s.indexedBlocks && <p>{t('更新一次即可生成提炼。','Refresh to prepare findings.')}</p>}
    <div className={css.sourceButtons}>
      {!!s.enabled && !!s.files && <button disabled={locked} onClick={()=>openTab('notes',s.id)}>{t('逐篇总结','Summaries')}</button>}
      {!!s.enabled && !!s.indexedBlocks && <button disabled={locked} onClick={() => review(s.id)}>{t('查看提炼','Findings')} · {s.indexedBlocks}</button>}
      <button disabled={locked} onClick={() => change('toggle',s.id)}>{s.enabled ? t('停用','Disable') : t('启用','Enable')}</button>
      <button disabled={locked || !s.enabled} onClick={() => change('refresh',s.id)}>{s.url ? t('联网更新','Fetch again') : t('更新','Refresh')}</button>
      <button disabled={locked} onClick={() => change('remove',s.id)}>{t('移除','Remove')}</button>
    </div>
    </details>
    {error && <p role="alert">{error}</p>}
  </div>
}

export function KnowledgeSources({ t, sources, busy, change, review, api, job, openTab, onSourcesChanged, sourceError, listError, loadingList, retryList }) {
  const [panel,setPanel] = useState(null)
  const [expanded,setExpanded] = useState('')
  const [previews,setPreviews] = useState([])
  const [checked,setChecked] = useState([])
  const [includeWeb,setIncludeWeb] = useState(false)
  const enabled=sources.filter(s=>s.enabled)
  const webCount=enabled.filter(s=>s.kind==='online' || s.url).length
  const refreshable=enabled.filter(s=>includeWeb || (s.kind!=='online' && !s.url))
  const [scan,setScan] = useState(null)
  const [url,setURL] = useState('')
  const [browser,setBrowser] = useState(false)
  async function browserAction(id,action,address) {
    if (locked) return
    if(action==='clear' && !confirm(t('清除这个站点的专用登录状态？','Remove the login profile for this site?'))) return
    setLoading('online');setNotice('');setErrors(old=>({...old,[id]:''}))
    try{
      const rows=await api('kbBrowser',id,action)
      if(action==='read'){
        discard(id)
        onSourcesChanged(rows)
        const source=rows.find(s=>s.url===address)
        if(source)showNotes('notes',source.id)
        setNotice(t('原文已读取。请选中文档并确认模型总结。','Indexed. Select and confirm model analysis.'))
      }else{
        if(action==='login')setPreviews(list=>list.map(p=>p.id===id?{...p,browser:true}:p))
        const message=action==='login'?t('请在独立窗口登录并确认正文，再点“读取并总结”或生成知识库。','Sign in in the separate window, then read the document.'):t('登录状态已清除','Session cleared')
        if (panel) setPanel(current=>current===panel ? {...current,message} : current)
        else setNotice(message)
      }
    }catch(e){setErrors(old=>({...old,[id]:e.message}))}
    finally{setLoading('')}
  }
  const [errors,setErrors] = useState({})
  const { startBuild } = useStore.getState()
  const [notice,setNotice] = useState('')
  useEffect(()=>{
    // A removed or disabled source must not rejoin a later build on re-enable.
    const allowed = new Set([...sources.filter(s=>s.enabled),...previews].map(s=>s.id))
    setChecked(ids=>ids.every(id=>allowed.has(id)) ? ids : ids.filter(id=>allowed.has(id)))
  },[sources,previews])
  const [loading,setLoading] = useState('')
  const locked = !!loading || busy
  const queue = [...previews,...sources.filter(s=>s.enabled).map(s=>({...s,indexed:true}))]
    .filter(item=>checked.includes(item.id))
    .sort((a,b)=>Number(b.kind==='mail' && !b.indexed)-Number(a.kind==='mail' && !a.indexed))
  function select(id) {
    setNotice('')
    const nodes = new Map(previews.map(item=>[item.id,item]))
    setChecked(ids=>toggleFolder(ids,nodes.get(id) || {id},nodes))
  }
  async function expand(item) {
    setLoading('mail')
    setErrors(old=>({...old,[item.id]:''}))
    try {
      const page = await api('kbMailChildren',item.id,item.next ?? 0)
      const parents = [...(item.parents || []),item.id]
      const children = page.candidates.map(child=>({
        ...child, kind:'mail', client:item.client, parents,
        folder:child.logical ? child.folder : child.direct ? item.folder : item.folder + (item.folder.includes('\\') ? '\\' : '/') + child.name
      }))
      setPreviews(rows=>[
        ...rows.map(row=>row.id===item.id ? {...row,loaded:true,next:page.next,limited:page.limited} : row),
        ...children,
      ])
    } catch(e) { setErrors(old=>({...old,[item.id]:e.message})) }
    finally { setLoading('') }
  }
  function discard(id) {
    setNotice('')
    setPreviews(rows=>rows.filter(row=>row.id!==id))
    setChecked(ids=>ids.filter(k=>k!==id))
  }
  function clearMail() {
    const ids = new Set(previews.filter(x=>x.kind==='mail').map(x=>x.id))
    setScan(null); setNotice('')
    setPreviews(rows=>rows.filter(row=>row.kind!=='mail'))
    setChecked(old=>old.filter(id=>!ids.has(id)))
  }
  async function preview(kind, manual=false) {
    setLoading(kind)
    setNotice('')
    setErrors(e=>({...e,[kind]:''}))
    try {
      if (kind==='mail') {
        const result = await api('kbFindMail',client,manual)
        if (!result) return
        if ((client === 'auto' || client === 'coremail') && result.folderProtocol !== 1) {
          throw Error(t('本地服务仍使用旧版邮件识别。请在启动终端按 Ctrl+C，重新运行 pnpm web，再从新页面识别。','Restart pnpm web and use the new page to enable mailbox names.'))
        }
        clearMail()
        setScan(result)
        setPreviews(rows=>[...rows,...result.candidates.map(row=>({
          ...row,kind,client:clients[row.client] || row.client
        }))])
      } else {
        if(kind==='online'){
          const links=[...new Set(url.split(/\r?\n/).map(v=>v.trim()).filter(Boolean))]
          const accepted = new Map()
          const failed = []
          let firstError
          let offerBrowser=!browser
          for (const link of links) {
            try {
              let item
              try {item=await api('kbPreviewURL',link,browser)}
              catch(error){
                if (!offerBrowser) throw error
                if (!confirm(t('以下地址无法作为公开直链读取。仅为此链接启用浏览器模式？请确认地址可信。','Use browser mode for this link only? Check that the address is trusted.')+'\n'+link)) {
                  offerBrowser=false
                  throw error
                }
                item=await api('kbPreviewURL',link,true)
              }
              accepted.set(item.id,item)
            } catch (error) {
              firstError ??= error
              failed.push(link)
            }
          }
          // Keep successful links selected. Retry only the lines that failed.
          setPreviews(rows=>[...rows.filter(r=>!accepted.has(r.id)),...accepted.values()])
          setChecked(ids=>[...new Set([...ids,...accepted.keys()])])
          setURL(failed.join('\n'))
          if (failed.length) throw Error(
            t('输入框中保留了 ','Kept ')+failed.length+t(' 个未添加的链接。',' failed links for retry. ')+firstError.message
          )
          return
        }
        const item=await api('kbPreviewFolder')
        if (!item) return
        setExpanded(kind)
        setPreviews(rows=>[...rows.filter(r=>r.id!==item.id),item])
        setChecked(ids=>[...new Set([...ids,item.id])])
      }
    } catch(e) {
      setExpanded(kind)
      setErrors(prev=>({...prev,[kind]:e.message}))
    }
    finally { setLoading('') }
  }
  useEffect(() => {
    if (job?.learning) { setNotice('');return }
    if (!job || job.running) return
    const completed = new Set(job.succeeded)
    setChecked(ids=>ids.filter(id=>!completed.has(id)))
    setPreviews(items=>items.filter(item=>!completed.has(item.id) && !item.parents?.some(id=>completed.has(id))))
    setErrors(job.errors)
    const failed = Object.keys(job.errors).length
    setNotice(failed
      ? ''
      : (job.refresh ? t('知识库已刷新','Library refreshed') : t('知识库已生成','Library ready'))+' · '+completed.size+t(' 个来源',' sources'))
  },[job?.id,job?.running])
  async function build(items=queue) {
    if (locked || !items.length) return
    setLoading('build'); setErrors({}); setNotice('')
    try {
      await startBuild(items.map(item=>({kind:item.indexed ? 'indexed' : item.kind,id:item.id})))
      setExpanded('')
    } catch (e) { setNotice(e.message) }
    finally { setLoading('') }
  }
  const dismiss = () => setPanel(null)
  function showNotes(tab,id) {
    dismiss()
    openTab(tab,id)
  }
  const [client,setClient] = useState('auto')
  return <aside className={css.sources}>
    <div className={css.sourceScroll}>
    <h3>{t('资料来源','Sources')}</h3>
    {listError && <p role="alert">{listError} <button type="button" disabled={busy}
      onClick={retryList}>{t('重新加载来源','Reload sources')}</button></p>}
    {groups.map(([kind,cn,en]) => {
      const items = sources.filter(s => s.kind === kind)
      const pending = previews.filter(s=>s.kind===kind)
      const roots = pending.filter(item=>!item.parents).length
      const total = items.reduce((n,s)=>n+(s.enabled ? s.files : 0),0)
      const folder = kind==='documents'
      const adding = expanded===kind
      const collapse = adding && !folder
      const selected = queue.filter(s=>s.kind===kind)
      const queued = selected.filter(s=>!s.indexed).length
      const updating = selected.length-queued
      const label = t(cn,en)
      const view = () => setPanel({kind})
      const add = () => {
        dismiss()
        if (folder) void preview(kind)
        else setExpanded(kind)
      }
      return <section className={css.group} key={kind} data-kind={kind}>
        <div className={css.groupTitle}>
          <button type="button" className={css.viewSources} aria-haspopup="dialog"
            aria-label={t('查看','View ')+label} onClick={view}>
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[kind]}/></svg>
            <span>
              <strong>{label}</strong>
              <small>{items.length + t(' 个来源',' sources')} · {total.toLocaleString()}{kind==='mail' ? t(' 封',' emails') : t(' 份',' files')}</small>
            </span>
            <span>{t('查看','View')} ›</span>
          </button>
          <button type="button" className={css.addSource} disabled={locked && !collapse}
            aria-expanded={folder ? undefined : adding}
            aria-label={(collapse ? t('收起','Collapse ') : t('添加','Add '))+label}
            onClick={collapse ? ()=>setExpanded('') : add}>
            {collapse ? t('收起','Collapse') : t('＋ 添加','＋ Add')}
          </button>
        </div>
        {updating>0 && <button type="button" className={css.queueLink} onClick={view}>
          {t('已选更新','Selected for refresh')} · {updating} ›
        </button>}
        {pending.length>0 && !collapse && <button type="button" className={css.queueLink}
          aria-expanded={adding} onClick={()=>setExpanded(adding ? '' : kind)}>
          {kind==='mail' ? t('邮件预览','Mail preview') : t('待添加','Pending')+' '+roots} · {t('已选','Selected')} {queued} {adding ? t('收起','Collapse') : '›'}
        </button>}
        {adding && (!folder || pending.length>0 || errors[kind]) && <div className={css.inlineAdd}>
          {kind === 'mail' && <>
            <select aria-label={t('邮件客户端','Mail client')} value={client} disabled={locked} onChange={e=>{clearMail();setClient(e.target.value)}}>
              <option value="auto">{t('自动匹配客户端','All supported clients')}</option>
              {Object.entries(clients).map(([id,label]) => <option key={id} value={id}>{label}</option>)}
            </select>
            <div className={css.sourceButtons}>
              <button className={css.discover} disabled={locked} onClick={()=>preview(kind)}>{t('自动识别目录','Detect folders')}</button>
              <button disabled={locked} onClick={()=>preview(kind,true)}>{t('手动选择','Browse')}</button>
            </div>
            <p>{t('先预览目录，勾选后才读取邮件及附件。','Preview folders before indexing mail and attachments.')}</p>
          </>}
          {kind === 'online' && <form className={css.linkForm} onSubmit={e=>{e.preventDefault();void preview(kind)}}>
            <label><input type="checkbox" checked={browser} onChange={e=>setBrowser(e.target.checked)} disabled={locked}/>{t('浏览器模式 · 内网或登录文档','Browser mode · intranet or sign-in')}</label>
            <textarea rows={2} aria-label={t(cn,en)} value={url} onChange={e=>setURL(e.target.value)}
              maxLength={12000} placeholder={t('每行一个链接','One URL per line')} autoComplete="off" required disabled={locked}/>
            <button type="submit" disabled={locked || !url.trim()}>{t('添加链接','Add link')}</button>
            <p>{browser?t('允许 HTTP(S) 和企业站点，登录状态按站点保存在本机。请仅添加可信链接。','Only trusted sites. Login stays on this device.'):t('仅公开 HTTPS 直链。登录文档请启用浏览器模式。','Public HTTPS links only. For login, enable browser mode.')}</p>
          </form>}
          {loading===kind && !panel && <p role="status">{t('正在读取来源信息…','Checking sources…')}</p>}
          {errors[kind] && <p role="alert">{errors[kind]}</p>}
          {kind==='mail' && scan && (!scan.candidates.length || pending.length>0) && <div className={css.scanNote}>
            <span>{pending.length ? t('候选目录','Candidates')+' · '+roots : t('未发现可导入目录，请手动选择。','No folders found. Try Browse.')}</span>
            <button type="button" disabled={locked} onClick={clearMail}>{t('清除预览','Clear')}</button>
            {scan.limited && <p>{t('仅显示部分结果，可展开子目录继续查看。','Partial scan. Expand to check individual folders.')}</p>}
            {!!scan.unmatched && <p>{t('未确认归属，未纳入邮件文件夹','Not mapped to a folder')} · {scan.unmatched}</p>}
            {scan.warnings?.includes('busy') && <p role="status">{t('Coremail 正在更新目录。请等待同步完成，完全退出客户端后重新识别。','Finish syncing and exit Coremail before scanning again.')}</p>}
            {scan.warnings?.some(code=>code!=='busy') && <p role="status">{t('部分邮件未匹配到客户端目录，请检查本机读取器和账号存储路径。','Check the local reader and account storage paths.')}</p>}
            {pending.some(s=>s.client==='Coremail' && !s.logical) && <p>{t('标注「磁盘目录」的是存储路径，数字编号不代表客户端分类。','Storage paths are marked separately. Numbers are not mailbox labels.')}</p>}
            {!!scan.unsupported && <p>{t('暂不支持的邮件文件','Unsupported files')} · {scan.unsupported}</p>}
          </div>}
          {kind==='mail' && pending.length>0 && <MailTree items={pending} busy={locked}
            {...{checked,select,expand,errors,t}} />}
          {kind!=='mail' && pending.length>0 && <div className={css.pendingList}>
            {pending.map(item=><Candidate key={item.id} {...{item,t,select,discard,browserAction}} error={errors[item.id]}
              selected={checked.includes(item.id)} busy={locked}/>)}
          </div>}
        </div>}
        {panel?.kind===kind && <SourceDialog t={t} close={dismiss}
          title={label+' · '+t('已有来源','Saved sources')}
          footer={t('已选更新','Selected to refresh')+' · '+updating}>
          {panel.changing && sourceError && <p role="alert">{sourceError}</p>}
          {items.length ? <>
            <p>{t('点击名称查看详情，勾选需要更新的来源。','Open a source for details. Check sources to refresh.')}</p>
            {items.map(s=><Source key={s.id} {...{s,t,select,browserAction}} reveal={panel.reveal===s.id} busy={locked}
              openTab={showNotes} review={id=>{dismiss();review(id)}}
              selected={!!s.enabled && checked.includes(s.id)} error={errors[s.id]}
              change={(op,id)=>{
                if (op==='refresh') {dismiss();void build([{id,indexed:true}])}
                else if (change(op,id)) setPanel({...panel,changing:true,message:''})
              }} />)}
          </> : <>
            <p>{t('还没有添加来源。','No sources yet.')}</p>
            <button type="button" className={css.discover} disabled={locked} onClick={add}>{t('＋ 添加','＋ Add')}</button>
          </>}
          {!loading && panel.message && <p role="status">{panel.message}</p>}
          {loading==='online' && kind==='online' && <p role="status">{t('正在处理…','Working…')}</p>}
        </SourceDialog>}
      </section>
    })}
    {!busy && !loadingList && !listError && !sources.length && !previews.length && <button className={css.sample} type="button" disabled={locked}
      onClick={()=>change('sample')}>{t('导入示例并搜索「星港」','Import sample and search for 星港')}</button>}
    <small>{t('索引以明文保存在本机，请只添加可信来源。','Plain-text local storage. Add trusted sources only.')}</small>
    </div>
    {!job?.running && enabled.length>0 && <div className={css.refreshBar}>
      <button type="button" disabled={locked || loadingList || !!listError || !refreshable.length}
        title={t('扫描已启用的文档和邮件目录，复用未变化的内容','Refresh enabled folders and reuse unchanged content')}
        onClick={()=>{
          void build(refreshable.map(s=>({id:s.id,indexed:true})))
          setIncludeWeb(false)
        }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
          <path d="M20 10a8 8 0 1 0-2 8 M20 4v6h-6"/>
        </svg>
        {t('刷新已有知识库','Refresh library')}
      </button>
      {!!webCount && <label title={t('勾选后会联网读取已启用的在线文档','Include all enabled online documents')}>
        <input type="checkbox" disabled={locked} checked={includeWeb} onChange={e=>setIncludeWeb(e.target.checked)}/>
        {t('含在线文档','Include web')} ({webCount})
      </label>}
    </div>}
    <BuildBar {...{t,queue,job,notice,sources,previews}} build={()=>build()} busy={locked}
      reveal={s=>setPanel({kind:s.kind,reveal:s.id})} />
  </aside>
}
