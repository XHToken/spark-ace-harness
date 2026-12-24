import path from 'node:path'
import {readJson,writeJson} from '../engine/store.js'

export function nextRefresh(plan,now) {
  if (plan.interval) return now.getTime()+plan.interval*3600000
  const [hour,minute]=plan.time.split(':').map(Number)
  const next=new Date(now)
  next.setHours(hour,minute,0,0)
  if (next<=now) next.setDate(next.getDate()+1)
  return next.getTime()
}

// Persist only the selected source IDs, timing and aggregate counts. Source paths,
// browser profiles and job error details stay out of the scheduling file.
export class RefreshPlan {
  constructor(kb) {
    this.kb=kb
    this.file=path.join(kb.data,'refresh-plan.json')
    this.tail=Promise.resolve()
  }
  get() {
    return readJson(this.file,{enabled:false,interval:0,time:'09:00',ids:null,next:null,last:null})
  }
  serialize(fn) {
    const task=this.tail.then(fn)
    this.tail=task.catch(()=>{})
    return task
  }
  save(input,now=new Date()) {
    return this.serialize(async()=>{
      const old=await this.get()
      if (input?.enabled===false) {
        const plan={...old,enabled:false,next:null}
        await writeJson(this.file,plan)
        return plan
      }
      const {enabled,interval,time,ids}=input || {}
      if (enabled!==true || ![0,1,3,6,12].includes(interval) ||
          typeof time!=='string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time) ||
          !Array.isArray(ids) || !ids.length || ids.length>500 || new Set(ids).size!==ids.length)
        throw Error('请选择来源和有效的更新时间 / Invalid update schedule')
      const available=new Set((await this.kb.run('list')).filter(s=>s.enabled).map(s=>s.id))
      if (ids.some(id=>!available.has(id))) throw Error('来源已变更，请重新选择 / Choose active sources')
      const plan={enabled,interval,time,ids,next:nextRefresh({interval,time},now),last:old.last}
      await writeJson(this.file,plan)
      return plan
    })
  }
  tick(now,notify) {
    return this.serialize(async()=>{
      const started=Date.now()
      const plan=await this.get()
      if (!plan.enabled || !Number.isFinite(plan.next) || now.getTime()<plan.next || this.kb.buildStatus?.running) return
      const available=new Set((await this.kb.run('list')).filter(s=>s.enabled).map(s=>s.id))
      const items=plan.ids.filter(id=>available.has(id)).map(id=>({kind:'indexed',id}))
      // A manual build can start while listing sources. Leave this run due until idle.
      if (this.kb.buildStatus?.running) return
      const last={at:now.getTime(),ok:0,failed:0,skipped:plan.ids.length-items.length}
      let finished
      if (items.length) {
        this.kb.startBuild(items,state=>{
          if (!state.running) finished=state
          else notify?.(state)
        },true)
        await this.kb.buildDone
        last.ok=finished.succeeded.length
        last.failed=Object.keys(finished.errors).length
      }
      // Catch up once after downtime, skipping slots missed during the scan.
      const end=new Date(now.getTime()+Math.max(0,Date.now()-started))
      try { await writeJson(this.file,{...plan,last,next:nextRefresh(plan,end)}) }
      finally { if(finished) notify?.(finished) }
    })
  }
}
