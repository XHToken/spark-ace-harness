// Local office agent. Only the host can select a source, contact a model or authorize a download.
import { randomUUID } from 'node:crypto'
import { deliverableProblem } from '../policy/delivery-check.js'

const expired = () => new Error('资料或任务已变化，请重新提炼 / Refresh your task')
const LIMIT = 16
const allowed = ['docx','xlsx']

export function requestedOutputs(text) {
  const formats = []
  if (/报告|周报|月报|简报|纪要|word|docx|report|brief/i.test(text)) formats.push('docx')
  if (/台账|表格|清单|excel|xlsx|tracker|register/i.test(text)) formats.push('xlsx')
  return formats.length ? formats : allowed
}

// The local model can propose short search terms only. It never receives a file handle,
// a data source selector, a URL-fetching tool, or the ordinary chat's extensions.
async function plan(engine, query, complete) {
  const reply = await complete(engine, [
    {role:'system', content:'Plan a read-only library task. Return only JSON {"queries":["..."]}. Extract 1 to 3 short search phrases copied verbatim from the request. Prefer project or entity names over generic terms. No other actions.'},
    {role:'user', content:query},
  ], 600)
  try {
    const phrases = JSON.parse(reply.replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/g,'')).queries
    return phrases.filter(q => typeof q === 'string' && q.length >= 2 && q.length <= 60 && query.includes(q)).slice(0,3)
  } catch { return [] }
}

export class OfficeAgent {
  tasks = new Map()
  constructor(kb, complete, answer) {
    this.kb = kb
    this.complete = complete
    this.answer = answer
  }
  invalidate() { this.tasks.clear() }
  check(revision) {
    if (this.kb.revision !== revision) throw expired()
  }
  async run({ query, id='', ai=false }) {
    if (typeof query !== 'string' || !query.trim() || query.length > 400 ||
        typeof id !== 'string' || typeof ai !== 'boolean') throw Error('Invalid task')
    const rev = this.kb.revision
    // Resolve exact daily statistics before any model planning or top-k retrieval.
    if (/日报|近\s*[0-9０-９零〇一二两三四五六七八九十百千]+\s*(?:[天日期]|个?(?:周|星期|礼拜))|最近|过去|最新|本周|上周|上月|本月|\d{1,2}[月./-]\d{1,2}/i.test(query)) {
      const report=await this.kb.run('period',{query,id})
      this.check(rev)
      if(report) return this.periodResult(report,{query,id,rev})
    }
    const { engine } = this.kb
    if (ai && engine.settings().model.source !== 'local') throw Error('请选择内置本地模型 / Local model required')
    const steps = []
    let phrases = [], degraded = false
    if (ai) {
      try { phrases = await plan(engine,query,this.complete) }
      catch { degraded = true }
    }
    const queries = [...new Set([...phrases,query.trim()])]
    const found = new Map()
    for (const term of queries) {
      this.check(rev)
      const rows = await this.kb.run('search',{ query:term, id, task:true })
      steps.push({ tool:'kb_search', term, count:rows.length })
      for (const row of rows) if (!found.has(row.ref)) found.set(row.ref,row)
      if (found.size >= LIMIT) break
    }
    this.check(rev)
    const hits = [...found.values()].slice(0,LIMIT)
    if (!hits.length) return { hits, cards:[], steps }
    const cards = await this.kb.run('digest',{hits})
    this.check(rev)
    steps.push({tool:'kb_extract', count:cards.length})
    let answer = null
    if (ai && !degraded && cards.length) {
      const condensed = hits.map((h,i) => ({...h,body:cards.filter(c => c.ref===i+1).map(c=>c.text).join(' ').slice(0,450)}))
      try { answer = await this.answer(engine,query,condensed) } catch { degraded = true }
      if (!answer) degraded = true
    }
    this.check(rev)
    return this.preview({ rev,id,query,hits,cards,answer,degraded,steps })
  }
  async review(id,offset=0) {
    if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id) ||
        !Number.isSafeInteger(offset) || offset < 0 || offset%16) throw expired()
    const rev = this.kb.revision
    const {hits,cards,next} = await this.kb.run('review',{id,offset})
    this.check(rev)
    if (!hits.length) throw new Error('没有可用提炼，请检查来源并更新索引 / Refresh this source first')
    const query = hits[0].name + ' · 资料提炼 ' + (offset+1) + '–' + (offset+hits.length)
    const result = this.preview({rev,id,query,hits,cards,steps:[{tool:'kb_extract',count:cards.length}]})
    return {...result,page:{id,offset,next}}
  }
  preview({rev,id,query,hits,cards,answer=null,degraded=false,steps}) {
    const result = { hits, cards, answer, degraded, steps, formats:requestedOutputs(query) }
    if (cards.length) {
      result.token = randomUUID()
      while (this.tasks.size >= 8) this.tasks.delete(this.tasks.keys().next().value)
      this.tasks.set(result.token,{rev, expires:Date.now()+900000, id, query, hits, cards, answer})
    }
    return result
  }
  periodResult(result,{query,id,rev}) {
    if (!result.table) return result
    const token=randomUUID()
    while (this.tasks.size>=8) this.tasks.delete(this.tasks.keys().next().value)
    const refs=result.table.versions.map(r=>r.ref)
    this.tasks.set(token,{rev,expires:Date.now()+900000,id,query,refs,revision:result.table.revision})
    return {...result,token,formats:['xlsx','docx']}
  }
  async periodEvidence(token,index) {
    const task=this.tasks.get(token)
    if(!task?.refs || !Number.isInteger(index) || !task.refs[index] || Date.now()>=task.expires) throw expired()
    this.check(task.rev)
    const hit=await this.kb.run('periodEvidence',{id:task.id,ref:task.refs[index]})
    this.check(task.rev)
    if(!hit)throw expired()
    return hit
  }
  async export(token, format) {
    const task = this.tasks.get(token)
    if (!task || Date.now() >= task.expires || !allowed.includes(format)) throw expired()
    this.check(task.rev)
    if(task.revision){
      const {id,query,revision}=task
      const content=await this.kb.run('periodExport',{id,query,revision,format})
      this.check(task.rev)
      if(!content) throw expired()
      const name='daily-report-'+token.slice(0,8)+'.'+format
      if(deliverableProblem(name,Buffer.from(content,'base64')))throw Error('日报文件校验未通过 / Invalid report')
      return {name,content}
    }
    // Recheck the source IDs in SQLite, including changes made by a second process.
    const refs = task.hits.map(h => h.ref)
    const verify = async () => {
      if (!await this.kb.run('current',{id:task.id,refs})) throw expired()
      this.check(task.rev)
    }
    await verify()
    let files
    try { files = await this.kb.run('export',{...task,formats:[format]}) }
    catch { throw Error('生成失败，请检查知识库 Python 中是否已安装 python-docx 和 openpyxl / Check Office dependencies') }
    await verify()
    const content = files[format], name = 'knowledge-' + token.slice(0,8) + '.' + format
    if (!content || deliverableProblem(name, Buffer.from(content,'base64'))) throw Error('文件校验未通过 / Invalid Office document')
    return { name, content }
  }
}
