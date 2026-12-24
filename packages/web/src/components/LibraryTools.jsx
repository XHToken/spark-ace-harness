import {useEffect,useRef,useState} from 'react'
import {useStore} from '../store.js'
import css from './Notebook.module.css'

export function Clarify({result,choose,t}) {
  return <section className={css.note} role="status">
    <strong>{result.answer}</strong>
    <div className={css.row}>{result.choices.map(choice=>
      <button key={choice} onClick={()=>choose(result.phrase,choice)}>{choice}</button>)}</div>
    <small>{t('选择后可核对问题，再继续搜索。','Review the revised query before searching.')}</small>
  </section>
}

export function LibraryTools({tab,sources,t,busy}) {
  const {api}=useStore.getState()
  const [error,setError]=useState('')
  const [working,setWorking]=useState(false)
  const [query,setQuery]=useState('')
  const [scope,setScope]=useState('')
  const [kind,setKind]=useState('project')
  const [name,setName]=useState('')
  const [words,setWords]=useState('')
  const [items,setItems]=useState([])
  const [threads,setThreads]=useState(null)
  const [thread,setThread]=useState(null)
  const [frequency,setFrequency]=useState('week')
  const [time,setTime]=useState('09:00')
  const [off,setOff]=useState(0)
  const [detailOff,setDetailOff]=useState(0)
  const locked=busy||working
  const options=sources.filter(s=>s.enabled && (tab!=='discussions'||s.kind==='mail'))
  const missingScope=!!scope && !options.some(s=>s.id===scope)
  const stamp=JSON.stringify(options.map(s=>[s.id,s.updated,s.files]))
  const revision=useRef(0)
  useEffect(()=>{
    revision.current++
    setThread(null);setThreads(null);setOff(0);setDetailOff(0)
  },[stamp])
  const run=async fn=>{
    setError('');setWorking(true)
    try{await fn()}catch(e){setError(e.message)}finally{setWorking(false)}
  }
  const update=()=>run(async()=>{
    if(tab==='discussions')setItems(await api('kbAliases'))
    else setItems(await api('kbSchedules'))
  })
  useEffect(()=>{ if(!busy)void update() },[busy])
  function search(offset=0){
    void run(async()=>{
      const current=revision.current
      const data=await api('kbThreads',{query,id:scope,offset})
      if(current!==revision.current)return
      setThread(null);setOff(offset);setThreads(data)
    })
  }
  function inspect(id,offset=0) {
    void run(async()=>{
      const current=revision.current
      const result=await api('kbThreads',{query,id:scope,offset,thread:id})
      if(current!==revision.current)return
      setDetailOff(offset);setThread({...result,id})
    })
  }
  const alias=(params)=>run(async()=>{
    setItems(await api('kbAlias',params));setName('');setWords('');setThreads(null);setThread(null)
  })
  function schedule(action,params){
    if(action==='remove' && !confirm(t('删除计划及其历史报告？','Remove this schedule and its saved files?')))return
    void run(async()=>{setItems(await api('kbSchedule',action,params))})
  }
  function download(id,fmt){
    void run(async()=>{
      const file=await api('kbReport',id,fmt)
      const href=URL.createObjectURL(new Blob([Uint8Array.from(atob(file.content),c=>c.charCodeAt(0))]))
      const a=document.createElement('a');a.href=href;a.download=file.name;a.click()
      setTimeout(()=>URL.revokeObjectURL(href),30000)
    })
  }
  const source=<select aria-label={t('来源','Source')} value={scope} disabled={locked}
    onChange={e=>{setScope(e.target.value);setThread(null);setThreads(null)}}>
    <option value="">{tab==='discussions'?t('所有邮件','All mail'):t('选择日报来源','Select report source')}</option>
    {missingScope && <option disabled value={scope}>{t('来源不可用，请重新选择','Choose another source')}</option>}
    {options.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}
  </select>
  return <section className={css.book}>
    {error && <p role="alert">{error}</p>}
    {working && <p role="status">{t('正在处理…','Working…')}</p>}
    {tab==='discussions'?<>
      <h3>{t('邮件讨论与决策','Discussions and decisions')}</h3>
      <p>{t('首次使用请先更新邮件来源。根据邮件引用关系归并，回复中引用的旧正文不参与决策判断。','Refresh mail sources first. Thread links come from reply headers. Quoted history is excluded.')}</p>
      <div className={css.row}>{source}
        <input className={css.input} aria-label={t('搜索邮件','Find mail')} disabled={locked} value={query} maxLength={200}
          onChange={e=>{setQuery(e.target.value);setThreads(null);setThread(null)}} placeholder={t('主题、项目或发件人','Subject, project or sender')}/>
        <button className={css.primary} disabled={locked||missingScope} onClick={()=>search()}>{t('查找讨论','Search')}</button>
      </div>
      {threads?.clarification && <Clarify result={threads} t={t} choose={(term,who)=>{setQuery(who);setThreads(null)}}/>}
      {thread ? <>
        <button disabled={locked} onClick={()=>setThread(null)}>{t('返回列表','Back')}</button>
        <h4>{thread.title}</h4>
        <div className={css.note}>{thread.decision ?
          <><strong>{t('最近明确表态 · 请核对','Last explicit decision · verify')}</strong>
            <p>{thread.decision.quote}</p><small>{thread.decision.message.sent} · {thread.decision.message.sender}</small></> :
          t('未确认最终决定，请查看邮件原文。','No verified decision. Review messages.')}</div>
        {thread.entries.map(m=><details key={m.index}>
          <summary>{m.sent || '—'} · {m.sender} · {m.text.slice(0,32)}</summary>
          <div className={css.text}>{m.text}</div><small>{m.source} / {m.title}</small>
        </details>)}
        <div className={css.row}>
          <button disabled={locked||!detailOff} onClick={()=>inspect(thread.id,detailOff-20)}>{t('上一页','Previous')}</button>
          {detailOff+1}–{detailOff+thread.entries.length} / {thread.count}
          <button disabled={locked||detailOff+20>=thread.count} onClick={()=>inspect(thread.id,detailOff+20)}>{t('下一页','Next')}</button>
        </div>
      </> : threads?.items && <>
        {threads.items.map(item=><button key={item.id} className={css.line} disabled={locked} onClick={()=>inspect(item.id)}>{item.title||t('无主题','Untitled')} · {item.count}</button>)}
        <div className={css.row}>
          <button disabled={locked||!off} onClick={()=>search(off-30)}>{t('上一页','Previous')}</button>
          {threads.total ? off+1 : 0}–{off+threads.items.length} / {threads.total}
          <button disabled={locked||off+30>=threads.total} onClick={()=>search(off+30)}>{t('下一页','Next')}</button>
        </div>
      </>}
      <h3>{t('项目和人员别名','Project and sender aliases')}</h3>
      <div className={css.row}>
        <select value={kind} aria-label={t('类型','Type')} onChange={e=>setKind(e.target.value)}>
          <option value="project">{t('项目名','Project')}</option>
          <option value="person">{t('人员邮箱','Sender')}</option>
        </select>
        <input className={css.input} value={name} maxLength={100} aria-label={t('正式名称','Canonical name')} onChange={e=>setName(e.target.value)}
          placeholder={kind==='project'?t('项目正式名称','Project name'):'person@example.org'}/>
      </div>
      <div className={css.row}>
        <input className={css.input} aria-label={t('别名','Aliases')} value={words} onChange={e=>setWords(e.target.value)} placeholder={t('别名，用逗号分隔','Comma-separated aliases')}/>
        <button disabled={locked||!name.trim()||!words.trim()} onClick={()=>alias({kind,name,aliases:words.split(/[,，、]/)})}>{t('保存别名','Save')}</button>
      </div>
      {items.map(a=><div key={a.kind+a.name} className={css.row}>
        <button onClick={()=>{setKind(a.kind);setName(a.name);setWords(a.aliases.join(', '))}}>{a.name} · {a.aliases.join(' / ')}</button>
        <button disabled={locked} onClick={()=>alias({...a,remove:true})}>{t('删除','Remove')}</button>
      </div>)}
    </> : <>
      <h3>{t('定时生成周报和月报','Scheduled reports')}</h3>
      <p>{t('按本机时间生成上一完整周或月的日报统计。只读当前索引，不发邮件、不调用模型。请保持本地服务运行，重启时补最近一期。','Summarizes the last complete week or month using indexed daily reports. No model or email. Restart catches up the latest period.')}</p>
      <div className={css.row}>{source}
        <input className={css.input} aria-label={t('日报产品','Series')} value={name} onChange={e=>setName(e.target.value)} maxLength={55}
          placeholder={t('日报产品名，如 Orchid','Series, e.g. Orchid')}/>
      </div>
      <div className={css.row}>
        <select aria-label={t('周期','Period')} value={frequency} onChange={e=>setFrequency(e.target.value)}>
          <option value="week">{t('每周一 · 周报','Mondays')}</option><option value="month">{t('每月 1 日 · 月报','First of month')}</option>
        </select>
        <input aria-label={t('时间','Time')} type="time" value={time} onChange={e=>setTime(e.target.value)}/>
        <button disabled={locked||missingScope||!name.trim()||!scope||!time} className={css.primary} onClick={()=>schedule('add',{scope,frequency,time,series:name.trim()})}>{t('添加计划','Schedule')}</button>
        <button disabled={locked} onClick={update}>{t('刷新','Refresh')}</button>
      </div>
      {items.map(rule=><div className={css.fact} key={rule.id}>
        <strong>{rule.series}</strong> {rule.frequency==='week'?t('周一','Mon'):t('每月1日','Monthly')} {rule.time} · {options.find(s=>s.id===rule.scope)?.name||t('来源失效','Unavailable')}
        <div className={css.row}>
          <button disabled={locked||!options.some(s=>s.id===rule.scope)} onClick={()=>schedule('run',{id:rule.id})}>{t('立即生成','Run now')}</button>
          <button disabled={locked} onClick={()=>schedule('toggle',{id:rule.id})}>{rule.enabled?t('暂停','Pause'):t('启用','Enable')}</button>
          <button disabled={locked} onClick={()=>schedule('remove',{id:rule.id})}>{t('删除','Delete')}</button>
        </div>
        {rule.history.map(h=><details key={h.id}>
          <summary>{h.from} – {h.to} · {h.ok?t('已生成','Ready'):t('失败','Failed')}</summary>
          <p>{h.coverage}</p>
          {h.ok && ['xlsx','docx'].map(fmt=><button disabled={locked} key={fmt} onClick={()=>download(h.id,fmt)}>{fmt==='xlsx'?'Excel':'Word'}</button>)}
        </details>)}
      </div>)}
      <p>{t('每个计划保留最近 12 次结果，文件以明文保存在本机。','Keeps the last 12 results in plain text on this machine.')}</p>
    </>}
  </section>
}
