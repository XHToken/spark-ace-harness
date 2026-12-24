import {useEffect,useState} from 'react'
import {useStore} from '../../store.js'
import {useLanguage} from '../../i18n.js'
import {ScopeOptions} from '../KnowledgeSources.jsx'
import css from './LibrarySwitch.module.css'

export function LibrarySwitch({enabled,scope,locked,follow,canFollow,onChange}) {
  const zh=useLanguage().startsWith('zh')
  const t=(cn,en)=>zh ? cn : en
  const [sources,setSources]=useState([])
  const [error,setError]=useState('')
  const [retry,setRetry]=useState(0)
  const job=useStore(s=>s.kbBuild)
  const {api}=useStore.getState()
  useEffect(()=>{
    if(!enabled || job?.running)return
    let stale=false
    setError('')
    api('kbList').then(rows=>{
      if(!stale)setSources(rows.filter(s=>s.enabled && s.files>0))
    }).catch(e=>{if(!stale)setError(e.message)})
    return ()=>{stale=true}
  },[enabled,job?.running,job?.id,retry,api])
  const label=t('本地知识库','Library')
  const selected=sources.find(s=>s.id===scope)
  return <div className={css.controls}>
    <button type="button" className={css.toggle} disabled={locked} aria-pressed={enabled}
      aria-label={label} title={enabled?t('关闭知识库问答','Turn off library mode'):t('在当前会话中使用已建库的资料','Ask about indexed sources here')}
      onClick={()=>onChange({enabled:!enabled,scope:'',follow:false})}>
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.7"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M3 5c3-1 6-.8 9 1.2C15 4.2 18 4 21 5v14c-3-1-6-.8-9 1.2C9 18.2 6 18 3 19Z M12 6.2v14" />
      </svg>
      <span>{label}</span>{enabled && <span aria-hidden="true">✓</span>}
    </button>
    {enabled && (error ?
      <button type="button" className={css.toggle} title={error} onClick={()=>setRetry(n=>n+1)}>{t('重试','Retry')}</button> :
      <select aria-label={t('知识库检索范围','Library scope')} disabled={locked || job?.running}
        onFocus={()=>setRetry(n=>n+1)} value={scope} title={selected?.url || selected?.name || t('全部已启用来源','All enabled sources')}
        onChange={e=>onChange({scope:e.target.value,follow:false})}>
        <option value="">{job?.running?t('正在更新','Updating'):t('全部来源','All sources')}</option>
        {scope && !selected && <option value={scope} disabled>{t('来源不可用','Unavailable')}</option>}
        <ScopeOptions sources={sources} t={t} />
      </select>)}
    {enabled && canFollow && <button className={css.toggle} type="button" disabled={locked} aria-pressed={!!follow}
      title={t('将上一条知识库问题作为本次提问的上下文','Include the previous library question')}
      onClick={()=>onChange({follow:!follow})}>{t('接上文','Follow up')}</button>}
  </div>
}
