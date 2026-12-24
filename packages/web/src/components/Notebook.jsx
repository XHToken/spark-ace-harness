import { useEffect, useState } from 'react'
import { useStore } from '../store.js'
import css from './Notebook.module.css'

function Review({preview,t,submit,back,loading}) {
  const isTopic=preview.kind==='topic'
  return <section className={css.review}>
    <h3>{t('确认本次模型分析','Confirm model analysis')}</h3>
    <p>{t('格式或引用不合格时，可能向同一模型重发同一批资料修正一次。','Invalid output may trigger one retry with the same input.')}</p>
    <strong>{preview.modelId}</strong> · <bdi>{preview.origin || t('内置本机服务','Managed local service')}</bdi>
    <p>{isTopic ? t('模型将接收主题名称和下列文档的摘要、提炼要点。','Sends the topic name, summaries and extracted points.') :
      t('模型将逐篇读取下列文档的全部已索引文本，包含邮件正文和已解析附件。长文会分段发送，并合并摘要。','Sends all indexed text for the documents below, including email and parsed attachments. Long texts may require several calls.')}</p>
    {preview.origin && <p role="alert">{t('自定义服务可能保留请求。请核对资料范围和服务地址，敏感内容请改用本地模型。','The custom provider may keep requests. Use a local model for sensitive sources.')}</p>}
    {preview.plainHTTP && <p role="alert">{t('HTTP 未加密，正文和密钥可能被截获。','HTTP does not encrypt text or API keys.')}</p>}
    {isTopic && <p>{preview.name}</p>}
    <div className={css.scope}>{preview.documents.map(d=><div key={d.id}>{d.source} / {d.label} · {d.chars.toLocaleString()} {t('字','chars')}</div>)}</div>
    <p>{t('本次处理','Selected')} {preview.documents.length} {t('篇','documents')} · {t('跳过未变化','Unchanged')} {preview.skipped}</p>
    <div className={css.row}>
      <button className={css.primary} disabled={loading || !preview.documents.length} onClick={submit}>{preview.origin ? t('确认发送并开始','Send and start') : t('开始本地分析','Start locally')}</button>
      <button disabled={loading} onClick={back}>{t('返回选择','Back')}</button>
    </div>
  </section>
}

function DocumentNote({doc,t,load,close,forget}) {
  const note=doc.content
  const [focus,setFocus]=useState(0)
  const locate=ref=>{
    setFocus(ref)
    load(doc.id,Math.floor((ref-1)/12)*12)
  }
  return <>
    <div className={css.row}>
      <button onClick={close}>← {t('返回','Back')}</button>
      {note && <button onClick={()=>forget('document',doc.id)}>{t('删除分析','Delete analysis')}</button>}
    </div>
    <h3>{doc.label}</h3>
    <p>{doc.source} · {doc.chars.toLocaleString()} {t('字','chars')} · {doc.model || t('未总结','Pending')}</p>
    {note && <>
      <div className={css.note}>{note.summary}</div>
      <div className={css.row}>{note.tags.map(x=><span key={x} className={css.tag}>{x}</span>)}</div>
      <h4>{t('提炼要点','Key findings')} · {note.facts.length}</h4>
      {note.facts.map((fact,i)=><div key={i} className={css.fact}>
        <strong>{fact.type}</strong> {fact.text}
        <blockquote>{fact.quote}</blockquote>
        <button type="button" onClick={()=>locate(fact.ref)}>{t('核对原文','Verify')} [{fact.ref}]</button>
      </div>)}
    </>}
    <h4>{t('索引原文','Indexed text')}</h4>
    <div className={css.row}>
      <button disabled={!doc.offset} onClick={()=>load(doc.id,doc.offset-12)}>{t('上一页','Previous')}</button>
      <span>{doc.offset+1}–{doc.offset+doc.rows.length} / {doc.blocks}</span>
      <button disabled={doc.offset+12>=doc.blocks} onClick={()=>load(doc.id,doc.offset+12)}>{t('下一页','Next')}</button>
    </div>
    {doc.rows.map((r,i)=>{
      const ref=doc.offset+i+1
      const active=focus===ref
      return <details key={ref} open={active || (!focus && i===0)} ref={el=>{if(el && active)el.scrollIntoView({block:'nearest'})}}>
        <summary>[{ref}] {r.location}</summary>
        <div className={css.text}>{r.body}</div>
      </details>
    })}
  </>
}

export function Notebook({t,api,job,sources,tab,openTab,initialSource,manage}) {
  const {acceptBuild}=useStore.getState()
  const model=useStore(s=>s.settings?.model)
  const [auto,setAuto]=useState([])
  const [group,setGroup]=useState('')
  const [library,setLibrary]=useState({documents:[],topics:[]})
  const [ids,setIds]=useState([])
  const [filter,setFilter]=useState('')
  const [source,setSource]=useState(initialSource || '')
  const [name,setName]=useState('')
  const [editing,setEditing]=useState(null)
  const [force,setForce]=useState(false)
  const [doc,setDoc]=useState(null)
  const [topic,setTopic]=useState(null)
  const [preview,setPreview]=useState(null)
  const [loading,setLoading]=useState(false)
  const [error,setError]=useState('')
  const [page,setPage]=useState(0)
  const [refresh,setRefresh]=useState(0)
  const synthesis=tab==='topics'
  const busy=loading || job?.running
  const stamp=sources.map(s=>[s.id,s.enabled,s.updated].join('-')).join('/')
  useEffect(()=>{
    setPreview(null);setDoc(null);setTopic(null);setError('')
    setLibrary({documents:[],topics:[]});setAuto([])
    setSource(current=>sources.some(s=>s.enabled && s.id===current) ? current : '')
    if(job?.running) return
    let stale=false
    setLoading(true)
    api('kbNotebook').then(async data=>{
      if(stale)return
      const generated=synthesis ? await api('kbAutomatic') : []
      if(stale)return
      setAuto(generated)
      setLibrary(data)
      const available=new Set(data.documents.map(d=>d.id))
      setIds(old=>old.filter(id=>available.has(id)))
      setPage(0)
    }).catch(e=>{if(!stale){setIds([]);setError(e.message)}}).finally(()=>{if(!stale)setLoading(false)})
    return ()=>{stale=true}
  },[job?.running,job?.id,stamp,refresh])
  useEffect(()=>setPreview(null),[model])
  async function call(fn) {
    setError('');setLoading(true)
    try{await fn()}catch(e){setError(e.message)}finally{setLoading(false)}
  }
  const docs=library.documents
  const visible=docs.filter(d=>(!synthesis || d.updated) && (!source || d.folder===source) &&
    [d.label,d.title,d.source,d.search].some(v=>v?.toLowerCase().includes(filter.trim().toLowerCase())))
  const showing=visible.slice(page,page+25)
  const selected=new Set(ids)
  const toggle=id=>setIds(old=>old.includes(id)?old.filter(k=>k!==id):[...old,id])
  const load=(id,offset=0)=>call(async()=>setDoc(await api('kbDocument',id,offset)))
  const readTopic=id=>call(async()=>setTopic(await api('kbTopic',id)))
  const clear=()=>{setIds([]);setEditing(null);setName('');setPreview(null)}
  function forget(kind,id) {
    if(!confirm(t('确认删除这份生成结果？原文件及索引保留，相关主题需要重新归纳。','Delete the generated result? Sources are kept. Related topics may need updating.'))) return
    void call(async()=>{await api('kbForget',kind,id);clear();setRefresh(x=>x+1)})
  }
  const prepare=()=>call(async()=>{
    setPreview(await api('kbLearnPreview',{kind:synthesis?'topic':'documents',ids,name,topicId:editing,force}))
  })
  const submit=()=>call(async()=>{
    const status=await api('kbLearnStart',{token:preview.token,confirmed:true})
    acceptBuild(status)
    setPreview(null)
    if(synthesis)clear()
  })
  const label=model?.source==='custom'?model.modelId:model?.id
  const failed=Object.keys(job?.errors || {})
  return <div className={css.book}>
    {error && <p role="alert">{error}</p>}
    {job?.learning && <section className={css.note} role="status">
      {job.running ? t('后台分析中','Analyzing') : job.cancelled ? t('任务已停止','Stopped') : t('上次分析','Last analysis')}
      {' · '}{t('完成','Completed')} {job.succeeded.length}/{job.total} · {t('失败','Failed')} {failed.length}
      {job.running && <button onClick={()=>call(()=>api('kbLearnStop',job.id))}>{t('停止','Stop')}</button>}
      {!!failed.length && <p>{Object.values(job.errors)[0]}</p>}
    </section>}
    {job?.running ? <p>{t('左下角可查看进度。关闭窗口后仍在后台执行。','See progress in the sidebar. Closing this window will not interrupt the job.')}</p> :
     preview ? <Review {...{preview,t,submit,loading}} back={()=>setPreview(null)}/> :
     doc ? <DocumentNote {...{doc,t,load,forget}} close={()=>setDoc(null)}/> :
     topic ? <>
       <div className={css.row}>
         <button onClick={()=>setTopic(null)}>← {t('返回','Back')}</button>
         <button onClick={()=>{
           setName(topic.name);setEditing(topic.id)
           setIds(topic.documents.filter(d=>d.content).map(d=>d.id));setTopic(null);setSource('');setFilter('');setPage(0)
         }}>{t('调整资料并更新','Edit and update')}</button>
         <button onClick={()=>forget('topic',topic.id)}>{t('删除主题','Delete topic')}</button>
       </div>
       <h3>{topic.name} · v{topic.version}</h3>
       <p>{topic.model} · {new Date(topic.updated).toLocaleString()}</p>
       {topic.content ? <>
         <div className={css.note}>{topic.content.summary}</div>
         {topic.content.shortened && <p>{t('受上下文限制，归纳时采用了部分摘要。','Some summaries were shortened to fit the context.')}</p>}
         {topic.content.points.map((point,i)=><div className={css.fact} key={i}>
           <strong>{point.type}</strong> {point.text}
           {point.refs.map(ref=><button key={ref} onClick={()=>load(topic.documents[ref-1].id)}>[{ref}]</button>)}
         </div>)}
       </> : <p>{t('来源已变化，旧结论已隐藏。请先补齐文档总结，再更新主题。','Sources changed. Refresh notes and then this topic.')}</p>}
       <h4>{t('主题依据','Source documents')}</h4>
       {topic.documents.map((d,i)=><button key={d.id} className={css.line} onClick={()=>load(d.id)}>[{i+1}] {d.label} · {d.source}</button>)}
     </> : <>
      {synthesis && <>
        <h3>{t('自动主题','Automatic topics')} · {auto.length}</h3>
        <p>{t('按来源、文件夹、项目别名及共同标签自动归类。选择主题预览资料，确认后才会调用模型。','Generated locally from folders, projects and shared tags. Review before using a model.')}</p>
        <input className={css.input} aria-label={t('筛选自动主题','Filter groups')} value={group} onChange={e=>setGroup(e.target.value)} placeholder={t('筛选自动主题','Filter groups')}/>
        <div className={css.scope}>
          {auto.filter(a=>a.name.toLowerCase().includes(group.toLowerCase())).map((a,i)=><details key={i}>
            <summary>{a.kind==='project'?t('项目','Project'):a.kind==='tag'?t('标签','Tag'):t('目录','Folder')} · {a.name} · {a.ready}/{a.count} {t('已总结','ready')}</summary>
            {a.examples.map((v,j)=><p key={j}>{v}</p>)}
            <button disabled={busy||a.ready<2} onClick={()=>{
              setEditing(null);setName(a.name.slice(0,100));setIds(a.docs)
              setSource('');setFilter('');setPage(0)
            }}>{t('选择已总结资料','Select summaries')} ({a.docs.length})</button>
            <button onClick={()=>openTab('notes')}>{t('补充总结','Summarize more')}</button>
          </details>)}
        </div>
        <h3>{t('已保存的主题','Saved topics')} · {library.topics.length}</h3>
        {library.topics.map(row=><button key={row.id} className={css.line} onClick={()=>readTopic(row.id)}>
          <strong>{row.name}</strong> · {row.docs.length} {t('篇','docs')} · v{row.version} {row.stale ? t('待更新','Outdated'):''}
        </button>)}
        <h3>{editing?t('更新主题','Update topic'):t('新建主题','New topic')}</h3>
        <input className={css.input} aria-label={t('主题名称','Topic name')} maxLength={100} value={name}
          onChange={e=>setName(e.target.value)} placeholder={t('例如：星港项目进展与风险','Topic name')}/>
      </>}
      <p>{synthesis ? t('从已总结资料中选 2–50 篇，可跨目录、邮件和网页。对比共识、变化和冲突，保存为主题。','Compare 2–50 summaries across sources and save a topic.') :
        t('选择已索引的资料。模型将逐篇生成摘要、主题词和有原文依据的事项。长文分段处理，已完成结果保留在本机。','Select indexed documents for summaries, tags and sourced findings. Long texts are split. Results stay on this device.')}</p>
      <div className={css.row}>
        <select value={source} aria-label={t('限定来源','Source')} onChange={e=>{setSource(e.target.value);setPage(0)}}>
          <option value="">{t('全部已启用来源','All enabled sources')}</option>
          {sources.filter(s=>s.enabled).map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
        <input className={css.input} value={filter} onChange={e=>{setFilter(e.target.value);setPage(0)}}
          placeholder={t('查标题、摘要、主题词','Search notes')} aria-label={t('查找资料','Find documents')}/>
      </div>
      <div className={css.row}>
        <button disabled={busy || !visible.length} onClick={()=>setIds([...new Set([...ids,...visible.map(d=>d.id)])])}>{t('全选筛选结果','Select filtered')} ({visible.length})</button>
        <button disabled={busy} onClick={clear}>{t('清空选择','Clear selection')}</button>
        {!synthesis && <label><input type="checkbox" checked={force} onChange={e=>setForce(e.target.checked)}/>{t('重新生成','Regenerate')}</label>}
      </div>
      {!loading && !visible.length && <p>{synthesis ? t('暂无匹配的总结。请先完成逐篇总结。','Summarize documents first.') : t('没有匹配资料。请检查来源和筛选条件。','No matching documents.')}</p>}
      {synthesis && !visible.length && <button onClick={()=>openTab('notes')}>{t('去逐篇总结','Summarize documents')}</button>}
      {showing.map(d=><div className={css.pick} key={d.id}>
        <input aria-label={d.label} type="checkbox" checked={selected.has(d.id)} onChange={()=>toggle(d.id)}/>
        <button onClick={()=>load(d.id)}><strong>{d.label}</strong>
          <small>{d.source} · {d.chars.toLocaleString()} {t('字','chars')} · {failed.includes(d.id)?t('失败','Failed'):d.updated?t('已总结','Ready'):t('待总结','Pending')}</small>
        </button>
      </div>)}
      {visible.length>25 && <div className={css.row}>
        <button disabled={!page} onClick={()=>setPage(page-25)}>{t('上一页','Previous')}</button>
        {page+1}–{page+showing.length}/{visible.length}
        <button disabled={page+25>=visible.length} onClick={()=>setPage(page+25)}>{t('下一页','Next')}</button>
      </div>}
      <div className={css.dock}>
        {loading ? t('处理中…','Working…') : <><span>{t('已选','Selected')} {ids.length} · {label}</span>
        <button onClick={manage}>{t('模型','Models')}</button>
        <button className={css.primary} disabled={busy || !ids.length || (synthesis && (!name.trim() || ids.length<2 || ids.length>50))}
          onClick={prepare}>{synthesis?t('预览跨文档归纳','Review synthesis'):t('预览总结范围','Review selection')}</button></>}
      </div>
    </>}
  </div>
}
