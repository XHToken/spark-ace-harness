import {useEffect,useState} from 'react'
import css from './Knowledge.module.css'

const format=ts=>new Date(ts).toLocaleString(undefined,{dateStyle:'short',timeStyle:'short'})

export function RefreshSettings({api,sources,t,busy,job,loadingList}) {
  const [plan,setPlan]=useState(null)
  const [draft,setDraft]=useState(null)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const [saved,setSaved]=useState(false)
  const [retry,setRetry]=useState(0)
  const completed=job?.scheduled && !job.running ? job.id : null
  useEffect(()=>{
    let stale=false
    setError('')
    api('kbRefreshPlan').then(data=>{
      if(!stale)setPlan(data)
    }).catch(e=>{if(!stale)setError(e.message)})
    return ()=>{stale=true}
  },[completed,retry])
  const active=sources.filter(s=>s.enabled)
  const form=draft || plan
  const ids=form?.ids ?? active.filter(s=>!s.url && s.kind!=='online').map(s=>s.id)
  const selected=active.filter(s=>ids.includes(s.id))
  const locked=busy || saving || loadingList
  const change=patch=>{
    setDraft({...form,ids,...patch})
    setSaved(false);setError('')
  }
  async function save(e) {
    e.preventDefault()
    if(locked)return
    setSaving(true);setError('');setSaved(false)
    try {
      const result=await api('kbSaveRefreshPlan',{enabled:form.enabled,interval:form.interval,time:form.time,
        ids:selected.map(s=>s.id)})
      setPlan(result);setDraft(null);setSaved(true)
    } catch(e) { setError(e.message) }
    finally { setSaving(false) }
  }
  return <section className={css.plan}>
    {error && <p role="alert">
      {error.includes('未知接口') ? t('请先重启本地服务，在项目目录重新运行 pnpm web 后打开新页面。','Restart pnpm web and open the new page to enable scheduled updates.') : error}
      {!plan && <button onClick={()=>setRetry(n=>n+1)}>{t('重试','Retry')}</button>}
    </p>}
    {!form && !error && <p role="status">{t('正在读取设置…','Loading settings…')}</p>}
    {form && <form onSubmit={save}>
      <label><input type="checkbox" disabled={locked} checked={form.enabled}
        onChange={e=>change({enabled:e.target.checked})}/>{t('启用定时更新','Enable scheduled refresh')}</label>
      <p>{t('按本机时间更新索引，不调用模型。可关闭知识库窗口，请保持本地服务运行。重启后补跑最近一次错过的更新。','Uses local time, without model calls. Keep the local service running. Missed updates catch up once after restart.')}</p>
      {form.enabled && <>
        <div className={css.actions}>
          <label>{t('更新频率','Frequency')}
            <select value={form.interval} disabled={locked} onChange={e=>change({interval:Number(e.target.value)})}>
              <option value={0}>{t('每天','Daily')}</option>
              {[1,3,6,12].map(n=><option key={n} value={n}>{t('每 '+n+' 小时','Every '+n+(n===1?' hour':' hours'))}</option>)}
            </select>
          </label>
          {!form.interval && <input type="time" aria-label={t('更新时间','Refresh time')} value={form.time}
            disabled={locked} required onChange={e=>change({time:e.target.value})}/>}
        </div>
        <h3>{t('更新范围','Sources')} · {selected.length}/{active.length}</h3>
        {!active.length && <p>{t('请先添加并启用资料来源。','Add and enable a source first.')}</p>}
        {active.map(s=><label key={s.id} className={css.planSource}>
          <input type="checkbox" checked={ids.includes(s.id)} disabled={locked}
            onChange={e=>change({ids:e.target.checked ? [...ids,s.id] : ids.filter(id=>id!==s.id)})}/>
          <span>{s.kind==='mail' ? t('邮件','Mail') : s.kind==='online' ? t('需联网','Online') : t('文档','Files')}</span>
          {s.url || s.name}
        </label>)}
        <p>{t('只更新已勾选且启用的来源。新添加的来源需单独勾选。在线文档会按原方式联网读取。','Only selected active sources refresh. New sources require selection. Online sources use the network.')}</p>
      </>}
      <div className={css.actions}>
        <button type="submit" disabled={locked || (form.enabled && !selected.length)}>{saving?t('保存中…','Saving…'):t('保存设置','Save settings')}</button>
        {draft && <span>{t('尚未保存','Unsaved changes')}</span>}
        {saved && <span role="status">{t('已保存','Saved')}</span>}
      </div>
      <p>{plan.enabled ? t('下次更新','Next refresh')+' · '+format(plan.next) : t('当前未启用','Currently off')}</p>
      {plan.last && <p>{t('上次定时更新','Last scheduled refresh')} · {format(plan.last.at)}<br/>
        {t('成功','Updated')} {plan.last.ok} · {t('失败','Failed')} {plan.last.failed} · {t('跳过','Skipped')} {plan.last.skipped}</p>}
    </form>}
  </section>
}
