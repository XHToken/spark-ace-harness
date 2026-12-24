import { useEffect, useRef, useState } from 'react'
import { useStore } from '../store.js'
import css from './PeriodReport.module.css'

const size=14
const number = n => n == null ? '—' : n.toLocaleString()
function Trend({rows,field,t}) {
  const values = rows.map(r=>r.values[field.key])
  const nums=values.filter(v=>v!=null)
  if(nums.length<2)return null
  const low=Math.min(...nums), high=Math.max(...nums)
  const x=i=>10+560*i/(rows.length-1)
  const y=v=>high===low ? 63 : 110-(v-low)*94/(high-low)
  const d=values.map((v,i)=>v==null?'':(values[i-1]==null?'M':'L')+x(i)+' '+y(v)).join(' ')
  const peak=values.indexOf(high)
  return <div className={css.trend}>
    <div><strong>{field.label}</strong><span>{t('最低','Low')} {number(low)} · {t('最高','High')} {number(high)}</span></div>
    <svg role="img" aria-label={field.label} viewBox="0 0 580 128">
      {[16,63,110].map(h=><path key={h} d={'M10 '+h+' H570'} stroke="currentColor" opacity=".15" />)}
      <path d={d} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinejoin="round" />
      {values.map((v,i)=>v!=null && <circle key={i} cx={x(i)} cy={y(v)} r={i===peak?4:rows.length>75?1:3} fill="currentColor">
        <title>{rows[i].day+' · '+number(v)}</title>
      </circle>)}
    </svg>
    <div><span>{rows[0].day}</span><span>{rows.at(-1).day}</span></div>
  </div>
}

export function PeriodReport({result,t,download,saving,error}) {
  const {table,token}=result
  const [metric,setMetric]=useState(0)
  const [start,setStart]=useState(()=>Math.floor((table.rows.length-1)/size)*size)
  const [detail,setDetail]=useState(null)
  const evidence = useRef(null)
  useEffect(()=>{
    if (detail) evidence.current?.scrollIntoView?.({block:'nearest'})
  },[detail])
  const [reading,setReading]=useState(false)
  const [warning,setWarning]=useState('')
  const {api}=useStore.getState()
  async function show(row) {
    setWarning('')
    if(detail?.day===row.day){setDetail(null);return}
    setDetail(null);setReading(true)
    try {
      const versions=await Promise.all(row.refs.map(async ref=>({
        meta:table.versions[ref-1],ref,source:await api('kbPeriodEvidence',token,ref-1)
      })))
      setDetail({day:row.day,versions})
    } catch(e){setWarning(e.message)}
    finally{setReading(false)}
  }
  return <section className={css.report}>
    <div className={css.head}>
      <h3>{table.series} · {t('逐日统计','Daily metrics')}</h3>
      <button type="button" disabled={!!saving} onClick={()=>download('xlsx')}>{saving==='xlsx'?t('生成中…','Preparing…'):t('下载 Excel','Excel')}</button>
      <button type="button" disabled={!!saving} onClick={()=>download('docx')}>{saving==='docx'?t('生成中…','Preparing…'):t('Word 简报','Word')}</button>
    </div>
    {error && <p role="alert">{error}</p>}
    <div className={css.answer}>{result.answer.split('\n\n')[0]}</div>
    <p>{table.coverage}</p>
    {table.fields.length>1 && <div className={css.tabs}>
      {table.fields.map((field,i)=><button type="button" key={field.key} onClick={()=>setMetric(i)} aria-pressed={metric===i}>{field.label}</button>)}
    </div>}
    <Trend rows={table.rows} field={table.fields[metric]} t={t}/>
    <div className={css.scroll}><table>
      <thead><tr><th>{t('业务日期','Date')}</th>{table.fields.map(f=><th key={f.key}>{f.label}</th>)}<th>{t('依据','Sources')}</th><th>{t('核对','Notes')}</th></tr></thead>
      <tbody>{table.rows.slice(start,start+size).map(row=><tr key={row.day}>
        <td>{row.day}</td>{table.fields.map(f=><td key={f.key}>{number(row.values[f.key])}</td>)}
        <td>{row.refs.length>0 && <button type="button" aria-expanded={detail?.day===row.day} disabled={reading}
          onClick={()=>show(row)}>{row.refs.length} {t('份','refs')}</button>}</td>
        <td>{row.status}</td>
      </tr>)}</tbody>
    </table></div>
    <div className={css.tabs}>
      {table.rows.length>size && <>
        <button type="button" disabled={start===0 || reading} onClick={()=>{setStart(0);setDetail(null)}}>{t('首页','First')}</button>
        <button type="button" disabled={start===0 || reading} onClick={()=>{setStart(start-size);setDetail(null)}}>{t('上一页','Previous')}</button>
        <span>{start+1}–{Math.min(start+size,table.rows.length)} / {table.rows.length}</span>
        <button type="button" disabled={reading || start+size>=table.rows.length} onClick={()=>{setStart(start+size);setDetail(null)}}>{t('下一页','Next')}</button>
        <button type="button" disabled={reading || start+size>=table.rows.length} onClick={()=>{setStart(Math.floor((table.rows.length-1)/size)*size);setDetail(null)}}>{t('末页','Last')}</button>
      </>}
    </div>
    <p>{t('缺报、未提供或冲突待核均显示为 —。点击依据查看原文。导出包含全部日期和版本。','Missing or disputed values are blank. Select a source to inspect. Excel includes all dates and versions.')}</p>
    {warning && <p role="alert">{warning}</p>}
    {reading && <p role="status">{t('正在读取…','Loading…')}</p>}
    {detail && <div key={detail.day} ref={evidence}>
      {detail.versions.map(({meta,ref,source})=><details key={ref} open>
        <summary>#{ref} · {meta.chosen?t('采用','Selected'):t('对照','Compare')} · {source.name} · {meta.sent || detail.day}</summary>
        <div className={css.text}>{source.body}</div>
      </details>)}
    </div>}
  </section>
}
