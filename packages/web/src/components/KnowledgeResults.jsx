import { PeriodReport } from './PeriodReport.jsx'
import { useState } from 'react'
import { useStore } from '../store.js'
import style from './Knowledge.module.css'

const labels = { '风险':'Risk', '待办':'Action', '决策':'Decision', '进展':'Progress', '摘录':'Excerpt' }

// Keep model text inert. Only emphasize inline bold/code; never load links or remote images.
export function AnswerText({text,focusSource,count}) {
  return text.replace(/^#{1,6}\s+/gm,'').split(/(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60|\[\d+\])/g).map((piece,i)=>{
    if (piece.startsWith('**') && piece.endsWith('**') && piece.length>4) return <strong key={i}>{piece.slice(2,-2)}</strong>
    if (piece.startsWith('\x60') && piece.endsWith('\x60') && piece.length>2) return <code key={i}>{piece.slice(1,-1)}</code>
    const mark=/^\[(\d+)\]$/.exec(piece)
    if (mark && +mark[1]>0 && +mark[1]<=count) return <button type="button" className={style.citation} key={i} onClick={()=>focusSource(+mark[1])}>{piece}</button>
    return piece
  })
}

function jumpToHit(prefix,number) {
  const item = document.getElementById(prefix + number)
  const block = item?.closest('details')
  if (!block) return
  block.open = true
  item.focus({preventScroll:true})
  item.scrollIntoView?.({block:'nearest'})
}

function EvidenceBlocks({hits,t,prefix,expandFirst=false}) {
  const groups = new Map()
  hits.forEach((hit,i)=>{
    const key = JSON.stringify([hit.name,hit.title])
    if (!groups.has(key)) groups.set(key,[])
    groups.get(key).push({hit,number:i+1})
  })
  if (!groups.size) return null
  return <section className={style.evidence}>
    <h3>{t('检索依据','Sources')} · {groups.size}</h3>
    {Array.from(groups,([key,entries],i)=>{
      const {name,title,body} = entries[0].hit
      const subject = /\.(data|eml)$/i.test(title) && body.split('\n',1)[0].trim().slice(0,90)
      return <details key={key} open={expandFirst && i===0}>
        <summary>
          <span>{entries.map(e=>'['+e.number+']').join(' ')}</span>
          <strong>{subject || title || name}</strong>
          <small>{name}</small>
        </summary>
        {entries.map(({hit,number})=><div key={number} tabIndex={-1} id={prefix+number}>
          <small>[{number}] {subject && title+' · '}{hit.via==='notes' ? t('提炼关联 · ','From notes · '):''}{hit.location}</small>
          <div className={style.text}>{hit.body}</div>
        </div>)}
      </details>
    })}
  </section>
}

export function KnowledgeResults({ result, t, citationPrefix }) {
  const { api } = useStore.getState()
  const [saving, setSaving] = useState('')
  const [error, setError] = useState('')
  const [kind, setKind] = useState('')
  const { hits, cards, token, answer } = result
  const prefix = citationPrefix || (result.page ? 'kb-review-hit-' : 'kb-hit-')
  const focusSource = number=>jumpToHit(prefix,number)
  const count = key => cards.filter(c => c.kind === key).length
  const download = async format => {
    setSaving(format)
    setError('')
    try {
      const { content, name } = await api('kbExport', token, format)
      const blob = new Blob([Uint8Array.from(atob(content), c => c.charCodeAt(0))])
      const href = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = href
      link.download = name
      link.click()
      setTimeout(() => URL.revokeObjectURL(href), 30000)
    } catch (e) { setError(e.message) }
    finally { setSaving('') }
  }
  if (result.table) return <PeriodReport {...{result,t,download,saving,error}}/>
  if (result.daily) {
    const [headline,...coverage] = answer.split('\n\n')
    return <section className={style.dailyAnswer}>
      <div className={style.answer} role="status">
        <AnswerText text={headline} count={hits.length} focusSource={focusSource}/>
        {coverage.length>0 && <small>{coverage.join('\n\n')}</small>}
      </div>
      <EvidenceBlocks {...{hits,t,prefix}} />
    </section>
  }
  if (!hits.length) return <div role="status" className={style.intro}>{t('未找到相关原文。请缩短关键词、检查检索范围或更新来源。','No matches. Shorten the query or refresh your sources.')}</div>
  return <>
    {answer && <div className={style.answer} role="status"><AnswerText text={answer} count={hits.length} focusSource={focusSource}/></div>}
    {result.warnings?.map(warning=><p role="alert" key={warning}>{warning}</p>)}
    {result.sql && <pre className={style.sql}><code>{result.sql}</code></pre>}
    {result.fallback && !answer && <p role="status">{t('未启用问答模型，已列出相关原文。','No model enabled. Showing matching excerpts.')}</p>}
    {(result.cited === false || (result.ask && !answer)) && <p role="alert">{t('回答缺少有效引用，请核对原文。','Missing valid citations. Review the source text.')}</p>}
    {cards && <>
      <div className={style.summary}>
        <h3>{t('事项提炼','Findings')} · {cards.length}</h3>
        <p>{t('基于本次命中的','Based on')} {hits.length} {t('条片段。分类依据关键词，日期仅表示原文提及时间。','excerpts. Labels are inferred. Dates are mentions, not necessarily deadlines.')}</p>
        {result.degraded && <p role="status">{t('本地模型未返回可核实的综述，已保留原文提炼。','Local synthesis unavailable. Showing extracted text.')}</p>}
        {token && <div className={style.actions}>
          {[...new Set([...result.formats,'docx','xlsx'])].map(fmt => <button key={fmt} type="button" disabled={!!saving}
            onClick={() => download(fmt)}>{saving === fmt ? t('生成中…','Generating…') :
              fmt === 'docx' ? t('下载 Word 简报','Word report') : t('下载 Excel 台账','Excel tracker')}</button>)}
        </div>}
        <p>{t('下载包含本页全部分类和原文出处，15 分钟内有效。','Exports include all categories on this page. Available for 15 minutes.')}</p>
        {error && <p role="alert">{error}</p>}
        <details>
          <summary>{t('查看任务步骤','Task steps')}</summary>
          {result.steps.map((step,i) => <p key={i}>{i+1}. {step.tool === 'kb_search' ? t('检索','Search') + ' “' + step.term + '”' : t('提炼去重','Extract and deduplicate')} · {step.count}</p>)}
        </details>
      </div>
      <div className={style.filters}>
        <button type="button" aria-pressed={!kind} onClick={() => setKind('')}>{t('全部','All')}</button>
        {Object.keys(labels).filter(count).map(k => <button type="button" key={k} aria-pressed={kind === k} onClick={() => setKind(k)}>{t(k,labels[k])} {count(k)}</button>)}
      </div>
      {cards.filter(c => !kind || c.kind === kind).map((card,i) => <div className={style.fact} key={i}>
        <div><strong>{t(card.kind,labels[card.kind])}</strong>{card.owner && <span>{card.owner}</span>}{card.date && <span>{card.date}</span>}
        <button type="button" onClick={() => focusSource(card.ref)}>{t('原文','Source')} [{card.ref}]</button></div>
        {card.text}
      </div>)}
    </>}
    <EvidenceBlocks {...{hits,t,prefix}} expandFirst={!cards && !answer}/>
  </>
}
