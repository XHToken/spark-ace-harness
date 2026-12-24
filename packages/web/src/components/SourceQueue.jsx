import css from './Knowledge.module.css'

export function Candidate({ item, t, busy, selected, select, discard, error, browserAction }) {
  return <div className={css.candidate} data-selected={selected || undefined}>
    <label>
      <input type="checkbox" disabled={busy} checked={selected}
        onChange={() => select(item.id)} />
      <span>{item.name}</span>
      <small>{item.url ? item.browser ? t('浏览器模式','Browser') : t('待联网','Online') : item.count + t(' 份',' files')}</small>
    </label>
    {item.names ? <details>
      <summary>{t('文件预览','File preview')}</summary>
      {item.names.map(name => <div key={name}>{name}</div>)}
      {item.count > item.names.length && <div>…</div>}
    </details> : <div className={css.address}>{item.url}</div>}
    {item.url && <div className={css.sourceButtons}>
      <button disabled={busy} onClick={()=>browserAction(item.id,'login')}>{t('浏览器登录','Sign in')}</button>
      <button disabled={busy} onClick={()=>browserAction(item.id,'read',item.url)}>{t('读取并总结','Read & summarize')}</button>
    </div>}
    {error && <p role="alert">{error}</p>}
    <button type="button" disabled={busy} onClick={()=>discard(item.id)}>{t('移除预览','Discard')}</button>
  </div>
}

export function BuildProgress({job,t,compact=false,sidebar=false}) {
  const {completed,total,processed,files,kind} = job
  const percent = Math.min(99,Math.floor(100 * (completed + (files ? processed/files : 0)) / total))
  const stage = kind === 'topic' ? t('归纳主题','Synthesizing') :
    kind === 'merge' ? t('合并分段摘要','Merging') :
    kind === 'summary' ? t('已处理分段','Segments') :
    kind === 'online' ? t('读取在线文档','Fetching document') :
    !files ? t('正在准备','Preparing') : processed === files ? t('正在保存','Saving') :
    kind === 'mail' ? t('邮件','Mail') : t('文件','Files')
  const stageName = job.learning ? t('知识提炼中','Analyzing') :
    job.scheduled ? t('定时更新中','Scheduled refresh') : job.refresh ? t('刷新知识库中','Refreshing library') :
    sidebar ? t('构建中','Building') : t('正在构建知识库','Building library')
  const summary = stageName + ' · ' + percent + '%'
  return <div className={css.meter} title={summary}>
    {!compact && <div><strong>{stageName}</strong>
      <span>{completed+1}/{total} · {percent}%</span></div>}
    <progress aria-label={summary} max={100} value={percent || processed ? percent : undefined}/>
    {!sidebar && <small>{stage}{files ? ' '+processed+' / '+files : ''} · {t('可关闭此窗口，请保持本机服务运行','Keep the local service running')}</small>}
  </div>
}

function sourceLabel(source,t,index) {
  if (!source) return t('来源','Source')+' '+(index+1)
  const kind=source.kind==='mail' ? (source.client==='coremail' ? 'Coremail' : t('邮件','Mail')) :
    source.kind==='online' ? t('在线文档','Online') : t('本地文档','Local files')
  // A Coremail logical name starts with the account. Show only the folder trail.
  let name=source.name || ''
  if (source.logical && name.includes(' / ')) name=name.split(' / ').slice(1).join(' / ')
  else if (source.kind==='online') {
    try { name=new URL(source.url).hostname } catch { name='' }
  } else name=(name || source.folder || '').split(/[\\/]/).at(-1)
  name=name.replace(/[^\s/]+@[^\s/]+/g,'…')
  return kind+' · '+(name || t('来源 ','Source ')+(index+1))
}

function BuildFailures({job,sources,previews,t,reveal}) {
  const failures=Object.entries(job.errors)
  const items=new Map([...sources,...previews].map(s=>[s.id,s]))
  return <div className={css.buildFailures} role="alert">
    <strong>{job.scheduled ? t('定时更新','Scheduled refresh') : job.refresh ? t('刷新','Refresh') : t('构建','Build')}
      {' · '}{t('成功','Succeeded')} {job.succeeded.length} · {t('失败','Failed')} {failures.length}</strong>
    {failures.map(([id,error],i)=>{
      const [cn,en]=error.split(' / ')
      const source=items.get(id)
      return <div key={id}>
        <div className={css.failureHeading}>
          <b>{sourceLabel(source,t,i)}</b>
          {source && sources.includes(source) && <button type="button" aria-haspopup="dialog"
            onClick={()=>reveal(source)}>{t('查看来源','View source')} ›</button>}
        </div>
        <div>{t(cn,en || cn)}</div>
      </div>
    })}
  </div>
}

export function BuildBar({t, queue, busy, job, notice, build, sources, previews, reveal}) {
  const failed=job && !job.learning && !job.running && Object.keys(job.errors).length>0
  const online = queue.filter(s=>s.kind === 'online').length
  return <div className={css.buildBar}>
    {job?.running ? <BuildProgress job={job} t={t}/> : <>
      {failed && <BuildFailures key={job.id} {...{job,sources,previews,t,reveal}}/>}
      <div aria-live="polite">
        {notice && <div>{notice}</div>}
        {queue.length ? t('已选','Selected') + ' ' + queue.length + t(' 个来源',' sources') +
          (online ? ' · '+online+t(' 个需联网',' online') : '') :
          !notice && !failed && t('勾选来源以生成或更新索引和提炼','Select sources to index and extract')}
      </div>
      <button type="button" disabled={busy || !queue.length} onClick={build}>{t('生成知识库','Build library')}</button>
    </>}
  </div>
}
