import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { Knowledge } from '../src/knowledge/service.js'

test('previews do not index, access the network, or import unselected mail', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(),'ace-build-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const kb = new Knowledge({dataDir:path.join(tmp,'data')})
  const src = path.join(tmp,'docs')
  await mkdir(src)
  await writeFile(path.join(src,'project.md'),'secretproject')
  await writeFile(path.join(src,'mail.eml'),'Subject: Demo\r\n\r\nsecretmail')
  const docs = await kb.previewSource('documents',src)
  assert.deepEqual(docs.names,['project.md'])
  assert.equal(docs.count,1)
  assert.equal((await kb.previewSource('documents',src)).id,docs.id)
  const mail = (await kb.discoverMail('eml',src)).candidates[0]
  kb.mailChoices.get(mail.id).expires = 0
  await assert.rejects(kb.buildSource('mail',mail.id), /Scan again/)
  const url = await kb.previewSource('online','https://example.org/public')
  assert.equal(url.url,'https://example.org/public')
  await assert.rejects(kb.previewSource('online','https://localhost/'))
  assert.deepEqual(await kb.run('list'),[])
  await assert.rejects(kb.buildSource('documents',src))
  await assert.rejects(kb.buildSource('online',docs.id))
  const [doc] = await kb.buildSource('documents',docs.id)
  assert.equal(doc.kind,'documents')
  assert.equal((await kb.search({query:'secretmail'})).hits.length,0)
  await assert.rejects(kb.buildSource('documents',docs.id))
  const confirmed = (await kb.discoverMail('eml',src)).candidates[0]
  assert.equal((await kb.buildSource('mail',confirmed.id)).length,2)
  assert.equal((await kb.search({query:'secretmail'})).hits.length,1)
  await writeFile(path.join(src,'project.md'),'updatedproject')
  await kb.buildSource('indexed',doc.id)
  assert.equal((await kb.search({query:'updatedproject'})).hits.length,1)
  await kb.update('toggle',{id:doc.id})
  await assert.rejects(kb.buildSource('indexed',doc.id))
  kb.previews.get(url.id).expires = 0
  await assert.rejects(kb.buildSource('online',url.id))
})

test('background job owns validated sources and survives closing the preview, one failure and stale callbacks', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(),'ace-background-'))
  t.after(()=>rm(tmp,{recursive:true,force:true}))
  const kb = new Knowledge({dataDir:path.join(tmp,'state')})
  const folder = path.join(tmp,'documents')
  const lost = path.join(tmp,'removed')
  await mkdir(folder)
  await mkdir(lost)
  await writeFile(path.join(lost,'gone.txt'),'removed')
  await writeFile(path.join(folder,'a.txt'),'backgroundfirst')
  await writeFile(path.join(folder,'b.txt'),'backgroundsecond')
  await writeFile(path.join(folder,'mail.eml'),'Subject: test\r\n\r\nconfirmedmail')
  const doc = await kb.previewSource('documents',folder)
  const missing = await kb.previewSource('documents',lost)
  const mail = (await kb.discoverMail('eml',folder)).candidates[0]
  await rm(path.join(lost,'gone.txt'))
  await rm(lost,{recursive:true})
  const queue = [doc,missing,{kind:'mail',id:mail.id}]
  const events = []
  assert.throws(()=>kb.startBuild([]))
  assert.throws(()=>kb.startBuild([doc,doc]))
  assert.throws(()=>kb.startBuild([{id:folder,kind:'documents'}]))
  const initial = kb.startBuild(queue,state=>events.push(state))
  assert.equal(initial.running,true)
  assert.throws(()=>kb.startBuild(queue),/in progress/)
  kb.mailChoices.clear()
  kb.previews.clear()
  queue.length = 0
  await kb.buildDone
  const last = kb.buildStatus
  assert.equal(last.running,false)
  assert.equal(last.completed,3)
  assert.deepEqual(last.succeeded,[doc.id,mail.id])
  assert.deepEqual(Object.keys(last.errors),[missing.id])
  assert.match(last.errors[missing.id],/目录/)
  assert.ok(!last.errors[missing.id].includes(lost))
  assert.ok(events.some(s=>s.kind==='documents' && s.files===2 && s.processed===2))
  assert.ok(events.some(s=>s.kind==='mail' && s.processed===1))
  assert.equal(initial.completed,0)
  assert.ok(!JSON.stringify(events).includes('confirmedmail'))
  assert.equal((await kb.search({query:'confirmedmail'})).hits.length,1)
})
