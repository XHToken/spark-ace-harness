import {useState} from 'react'
import {useLanguage} from '../../i18n.js'
import {useStore} from '../../store.js'
import {CustomQuestion} from '../CustomQuestion.jsx'
import {KnowledgeResults} from '../KnowledgeResults.jsx'
import {Clarify} from '../LibraryTools.jsx'
import css from '../Knowledge.module.css'

export function LibraryReply({turn,conversationId}) {
  const zh=useLanguage().startsWith('zh')
  const t=(cn,en)=>zh?cn:en
  const {askLibrary,cancelLibrary,confirmLibrary,guard,api}=useStore.getState()
  const [evidence,setEvidence]=useState(null)
  const [reading,setReading]=useState(false)
  async function readEvidence(){
    setReading(true)
    try { setEvidence(await api('kbChatEvidence',conversationId,turn.id)) }
    finally { setReading(false) }
  }
  const busy=useStore(s=>!!s.kbBuild?.running || !!s.open[conversationId]?.run ||
    !!s.library[conversationId]?.pending?.working)
  const pending=useStore(s=>s.library[conversationId]?.pending)
  const {result,preview,working,scope,source,error,summary}=turn
  const cancel=()=>cancelLibrary(conversationId)
  const ask=(text,independent=true)=>guard(()=>askLibrary(text,{scope,independent,source}))
  function choose(term,choice) {
    const q=turn.query
    const index=term ? q.toLowerCase().indexOf(term.toLowerCase()) : -1
    cancel()
    return ask(index>=0 ? q.slice(0,index)+choice+q.slice(index+term.length) : choice+' 最终决定')
  }
  return <section className={css.inlineReply} aria-label={t('知识库回答','Library answer')}>
    <div className={css.replyHead}>
      <strong>{t('本地知识库','Library')}</strong>
      <span>{scope ? source || t('指定来源','Selected source') : t('全部来源','All sources')}</span>
    </div>
    {turn.query && turn.query!==turn.text && !preview && <div className={css.replyContext}>{t('本次检索','Query')} · {turn.query}</div>}
    {preview ? <CustomQuestion key={preview.token} preview={preview} t={t} busy={busy} sending={!!working}
      send={refs=>guard(()=>confirmLibrary(conversationId,refs))} cancel={cancel}/> :
      working ? <p role="status">{t('正在检索知识库…','Searching the library…')}</p> :
      error ? <div role="alert">{error}
        <div className={css.actions}>
          <button disabled={busy} onClick={()=>{cancel();void ask(turn.query || turn.text,!!turn.query)}}>{t('重试','Retry')}</button>
          <button disabled={busy} onClick={cancel}>{t('关闭','Dismiss')}</button>
        </div>
      </div> :
      result?.clarification ? <>
        <Clarify result={result} choose={choose} t={t}/>
        <button onClick={cancel}>{t('取消','Cancel')}</button>
      </> : result ? <KnowledgeResults result={result} t={t} citationPrefix={'chat-hit-'+turn.id+'-'}/> :
      summary ? <>
        {evidence ? <KnowledgeResults result={{...summary,hits:evidence}} t={t} citationPrefix={'chat-hit-'+turn.id+'-'}/> : <>
        {summary.answer && <div className={css.answer}>{summary.answer}</div>}
        {summary.sql && <pre className={css.sql}><code>{summary.sql}</code></pre>}
        {summary.warnings?.map(w=><p key={w} role="alert">{w}</p>)}
        {summary.cited===false && <p role="alert">{t('原回答缺少有效引用。','The answer lacked valid citations.')}</p>}
        </>}
        <div className={css.historyNotice}>
          <span>{summary.answer || summary.refs?.length || summary.exported ?
            t('历史记录','Saved reply') : t('未找到相关原文。','No matching excerpts.')}</span>
          {!!summary.refs?.length && !evidence && <button disabled={reading || busy} onClick={()=>guard(readEvidence)}>
            {reading?t('读取中…','Loading…'):t('查看依据','View sources')}
          </button>}
          <button disabled={busy || !!pending} onClick={()=>ask(turn.query)}>{t('重新检索','Search again')}</button>
        </div>
      </> : null}
  </section>
}
