import { useState } from 'react'
import css from './Knowledge.module.css'

export function CustomQuestion({preview,t,busy,sending,send,cancel}) {
  const [refs,setRefs] = useState([])
  const {modelId,origin,plainHTTP,hits,query} = preview
  const all = refs.length === hits.length
  return <section className={css.confirmQuestion} aria-label={t('确认发送范围','Review excerpts')}>
    <h3>{t('确认发送范围','Review excerpts')}</h3>
    <strong>{modelId}</strong> · <bdi>{origin}</bdi>
    {plainHTTP && <p role="alert">{t('此服务使用 HTTP，问题和片段将以明文传输。','This service uses HTTP. Your question and text will travel unencrypted.')}</p>}
    <p>{t('仅发送以下问题和勾选的正文。请先核对是否含敏感信息。','Only your question and selected text will be shared. Check for sensitive information.')}</p>
    <div className={css.text}>{query}</div>
    <label className={css.selectAll}>
      <input type="checkbox" checked={all} disabled={busy}
        onChange={e=>setRefs(e.target.checked ? hits.map(h=>h.ref) : [])}/>
      {t('全选片段','Select all')} · {hits.length}
    </label>
    <div className={css.excerpts}>
      {hits.map((hit,i)=><label key={hit.ref}>
        <input type="checkbox" checked={refs.includes(hit.ref)} disabled={busy}
          onChange={e=>setRefs(e.target.checked ? [...refs,hit.ref] : refs.filter(ref=>ref!==hit.ref))}/>
        <span>
          <strong>{i+1}. {hit.title} · {hit.location}</strong>
          <span className={css.text}>{hit.body}</span>
        </span>
      </label>)}
    </div>
    <div className={css.actions}>
      <button type="button" disabled={busy || !refs.length} onClick={()=>send(refs)}>
        {sending ? t('等待回答…','Waiting…') : t('确认发送','Send once') + ' (' + refs.length + ')'}
      </button>
      <button type="button" disabled={busy} onClick={cancel}>{t('取消','Cancel')}</button>
    </div>
  </section>
}
