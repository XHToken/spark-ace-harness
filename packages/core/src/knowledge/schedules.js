import path from 'node:path'
import {RefreshPlan} from './refresh-plan.js'
import fs from 'node:fs/promises'
import {randomUUID} from 'node:crypto'
import {readJson,writeJson} from '../engine/store.js'

const pad=n=>String(n).padStart(2,'0')
const stamp=d=>[d.getFullYear(),pad(d.getMonth()+1),pad(d.getDate())].join('-')

export function period(rule,now) {
  const [h,m]=rule.time.split(':').map(Number)
  const due=new Date(now.getFullYear(),now.getMonth(),now.getDate(),h,m)
  const weekly=rule.frequency==='week'
  if(weekly) {
    due.setDate(due.getDate()-(due.getDay()+6)%7)
    if(due>now)due.setDate(due.getDate()-7)
  } else {
    due.setDate(1)
    if(due>now)due.setMonth(due.getMonth()-1)
  }
  const start=new Date(due),end=new Date(due)
  if(weekly)start.setDate(start.getDate()-7)
  else start.setMonth(start.getMonth()-1)
  end.setDate(end.getDate()-1)
  return {due:due.getTime(),from:stamp(start),to:stamp(end)}
}

export class Schedule {
  constructor(kb) {
    this.kb=kb
    this.refresh=new RefreshPlan(kb)
    this.dir=path.join(kb.data,'reports')
    this.config=path.join(this.dir,'schedules.json')
    this.tail=Promise.resolve()
  }
  start(notify) {
    this.notify=notify
    this.timer=setInterval(()=>this.tick().catch(()=>{}),60000)
    this.timer.unref()
    this.tick().catch(()=>{})
  }
  async close(){ clearInterval(this.timer);await this.tail;await this.refresh.tail }
  async list(){ return readJson(this.config,[]) }
  async update(fn) {
    const job=this.tail.then(async()=>{
      const rules=await this.list()
      const changed=await fn(rules)
      if(changed)await writeJson(this.config,rules)
      return rules
    })
    this.tail=job.catch(()=>{})
    return job
  }
  async edit(action,params={}) {
    return this.update(async rules=>{
      if(action==='add'){
        const {frequency,time,scope,series}=params
        if(!['week','month'].includes(frequency) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
            !/^[\p{L}\p{N}_ .-]{1,55}$/u.test(series || '') || !series.trim() ||
            !(await this.kb.run('list')).some(r=>r.id===scope&&r.enabled))throw Error('请选择有效来源、日报产品和时间')
        if(rules.length>=40)throw Error('最多创建 40 个计划')
        rules.push({id:randomUUID(),scope,series:series.trim(),time,frequency,created:Date.now(),enabled:true,history:[]})
      }else{
        const rule=rules.find(r=>r.id===params.id)
        if(!rule)throw Error('计划不存在')
        if(action==='remove'){
          rules.splice(rules.indexOf(rule),1)
          for(const item of rule.history) await this.drop(item)
        }else if(action==='toggle'){
          rule.enabled=!rule.enabled
          if(rule.enabled)rule.created=Date.now()
        }else if(action==='run')await this.generate(rule,period({...rule,time:'00:00'},new Date()),true)
        else throw Error('无效操作')
      }
      return true
    })
  }
  file(id,fmt){
    if(!/^[0-9a-f-]{36}$/.test(id)||!['docx','xlsx'].includes(fmt))throw Error('无效文件')
    return path.join(this.dir,id+'.'+fmt)
  }
  async drop(item){
    for(const fmt of ['docx','xlsx'])await fs.rm(this.file(item.id,fmt),{force:true})
  }
  async generate(rule,range,manual=false){
    const record={id:randomUUID(),from:range.from,to:range.to,at:Date.now(),manual}
    try{
      const query=rule.series+'日报 '+range.from+' 至 '+range.to+' 新增用户、UV、累计用户'
      const report=await this.kb.search({query,id:rule.scope})
      if(!report.table)throw Error('no report')
      const docs=[]
      for(const fmt of ['xlsx','docx'])docs.push([fmt,await this.kb.agent.export(report.token,fmt)])
      await fs.mkdir(this.dir,{recursive:true,mode:0o700})
      for(const [fmt,doc] of docs)await fs.writeFile(this.file(record.id,fmt),Buffer.from(doc.content,'base64'),{mode:0o600,flag:'wx'})
      record.coverage=report.table.coverage
      record.ok=true
    }catch{
      await this.drop(record)
      record.ok=false
      record.coverage='未生成，请检查已启用的来源、日报日期、产品名和办公依赖。'
    }
    rule.history.unshift(record)
    if(rule.history.length>12)await this.drop(rule.history.pop())
    if(!manual)rule.last=range.due
  }
  async download(id,format){
    const rule=(await this.list()).find(r=>r.history.some(h=>h.id===id&&h.ok))
    if(!rule || !(await this.kb.run('list')).some(s=>s.id===rule.scope&&s.enabled))throw Error('报告来源不可用')
    const item=rule.history.find(h=>h.id===id)
    const content=await fs.readFile(this.file(id,format),'base64')
    return {name:'report-'+item.from+'-'+item.to+'.'+format,content}
  }
  tick(now=new Date()){
    if(this.kb.buildStatus?.running || this.ticking)return this.tail
    this.ticking=true
    return this.update(async rules=>{
      // Update indexes first when a report and a refresh are due together.
      await this.refresh.tick(now,this.notify)
      if(this.kb.buildStatus?.running)return false
      let changed=false
      for(const rule of rules.filter(r=>r.enabled)){
        const range=period(rule,now)
        if(range.due<rule.created || range.due<=rule.last)continue
        await this.generate(rule,range)
        changed=true
      }
      return changed
    }).finally(()=>{this.ticking=false})
  }
}
