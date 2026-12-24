import test from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import {mkdtemp,mkdir,writeFile,rm,readFile} from 'node:fs/promises'
import {Knowledge} from '../src/knowledge/service.js'
import {nextRefresh} from '../src/knowledge/refresh-plan.js'

async function fixture(t){
  const dir=await mkdtemp(path.join(os.tmpdir(),'ace-refresh-'))
  t.after(()=>rm(dir,{force:true,recursive:true}))
  return {dir,engine:{dataDir:path.join(dir,'profile')}}
}

test('daily and hourly plans persist, defer when busy, catch up once and skip inactive sources',async t=>{
  const {engine}=await fixture(t)
  const kb=new Knowledge(engine)
  const plan=kb.schedule.refresh
  const now=new Date(2026,11,30,9,0)
  assert.equal((await plan.get()).enabled,false)
  const docs='d'.repeat(24), mail='e'.repeat(24), web='a'.repeat(24)
  const rows=[docs,mail,web].map(id=>({id,enabled:true}))
  kb.run=async()=>rows
  const spec={enabled:true,interval:0,time:'09:00',ids:[docs,mail]}
  for(const p of [{ids:[]},{ids:[docs,docs]},{ids:['missing']},{interval:2},{time:'24:00'}]){
    await assert.rejects(plan.save({...spec,...p},now))
  }
  const saved=await plan.save(spec,now)
  assert.equal(saved.next,+new Date(2026,11,31,9,0))
  assert.equal(nextRefresh({...spec,interval:3},now),+now+3*3600000)
  const reopened=new Knowledge(engine)
  const runs=[],events=[]
  reopened.run=async()=>rows
  reopened.refresh=async id=>{runs.push(id)}
  reopened.schedule.notify=state=>events.push(state)
  await reopened.schedule.tick(new Date(saved.next-1))
  const later=new Date(2027,0,3,14)
  reopened.buildStatus={running:true}
  await reopened.schedule.tick(later)
  assert.deepEqual(runs,[])
  reopened.buildStatus=null
  rows[1].enabled=false
  await Promise.all([reopened.schedule.tick(later),reopened.schedule.tick(later)])
  await reopened.schedule.tick(later)
  assert.deepEqual(runs,[docs])
  assert.equal(events[0].scheduled,true)
  assert.equal(events.at(-1).running,false)
  const result=await reopened.schedule.refresh.get()
  assert.deepEqual(result.last,{at:+later,ok:1,failed:0,skipped:1})
  assert.equal(result.next,+new Date(2027,0,4,9))
  const hourly=await reopened.schedule.refresh.save({...spec,interval:1,ids:[web,docs]},later)
  reopened.refresh=async id=>{runs.push(id);if(id===web)throw Error('fixture private failure')}
  await reopened.schedule.tick(new Date(hourly.next))
  assert.deepEqual(runs,[docs,web,docs])
  assert.equal((await plan.get()).last.failed,1)
  assert.ok(!(await readFile(plan.file,'utf8')).includes('private failure'))
  await plan.save({enabled:false})
  await reopened.schedule.tick(new Date(2027,0,5))
  assert.equal(runs.length,3)
})

test('scheduled refresh finds new documents and mail without a second folder selection',async t=>{
  const {dir,engine}=await fixture(t)
  const kb=new Knowledge(engine)
  const src=path.join(dir,'source')
  await mkdir(src)
  await writeFile(path.join(src,'a.txt'),'old document')
  await writeFile(path.join(src,'a.eml'),'Subject: old\r\n\r\nold mail')
  const folder=await kb.previewSource('documents',src)
  await kb.buildSource('documents',folder.id)
  const mail=(await kb.discoverMail('eml',src)).candidates[0]
  const sources=await kb.buildSource('mail',mail.id)
  assert.equal(sources.length,2)
  const saved=await kb.schedule.refresh.save({enabled:true,ids:sources.map(s=>s.id),interval:1,time:'09:00'})
  await writeFile(path.join(src,'b.txt'),'newdocumentfixture')
  await writeFile(path.join(src,'b.eml'),'Subject: update\r\n\r\nnewmailfixture')
  await kb.schedule.tick(new Date(saved.next))
  assert.equal(kb.buildStatus.succeeded.length,2)
  for(const query of ['newdocumentfixture','newmailfixture']) {
    assert.ok((await kb.search({query})).hits.length)
  }
})
