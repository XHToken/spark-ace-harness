import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import {Knowledge} from '../src/knowledge/service.js'

async function setup(t,local=false){
  const data=await mkdtemp(path.join(os.tmpdir(),'ace-note-'))
  t.after(()=>rm(data,{recursive:true,force:true}))
  const model={source:local?'local':'custom',modelId:'demo',id:'demo',baseUrl:'https://example.invalid/v1',outputTokenLimit:1400,contextWindow:6200}
  const engine={dataDir:path.join(data,'state'),settings:()=>({model}),models:{endpoint:()=>({...model,baseUrl:'http://127.0.0.1:1234/v1'})}}
  const kb=new Knowledge(engine)
  for(const name of ['A','B']){
    const folder=path.join(data,name)
    await mkdir(folder)
    await writeFile(path.join(folder,'private-file.txt'),name==='A'?'星港项目按计划推进。'.repeat(400):'星港项目已延期，等待审核。')
    await kb.update('add',{path:folder})
  }
  const calls=[]
  let invalid=false
  const request=t.mock.method(globalThis,'fetch',async (url,opts)=>{
    assert.ok(url.startsWith(local?'http://127.0.0.1:1234/':'https://example.invalid/'))
    assert.equal(opts.redirect,'error')
    assert.ok(!opts.body.includes('private-file.txt'))
    const body=JSON.parse(opts.body)
    const input=JSON.parse(body.messages[1].content)
    assert.equal(body.tools,undefined)
    calls.push(input)
    const data=input.excerpts ? {summary:'项目状态',tags:['星港'],facts:[{ref:input.excerpts[0].ref,quote:invalid?'不存在的引文':input.excerpts[0].text.slice(0,8),type:'进展',text:'状态记录'}]} :
      input.summaries ? {summary:'合并的项目状态',tags:['进度']} :
      {summary:'两份文档存在差异',points:[{type:'冲突',text:'按计划和延期的结论不同',refs:[1,2]}]}
    return Response.json({choices:[{message:{content:JSON.stringify(data)}}]})
  })
  const list=()=>kb.learning.store.list()
  const documents=(await list()).documents
  const ids=documents.map(d=>d.id)
  const start=async options=>{
    const preview=kb.learning.preview({ids,...options})
    kb.learning.start({token:preview.token,confirmed:true})
    await kb.buildDone
    return kb.buildStatus
  }
  return {kb,engine,model,data,list,calls,documents,ids,start,request,bad:()=>{invalid=true}}
}

test('explicit batch, long text, verified facts, reusable notes, editable topics and source revocation',async t=>{
  const {kb,engine,data,list,calls,documents,ids,start}=await setup(t)
  const preview=kb.learning.preview({ids})
  assert.equal(calls.length,0)
  assert.equal(preview.origin,'https://example.invalid')
  assert.throws(()=>kb.learning.start({token:preview.token}))
  assert.equal((await start({})).succeeded.length,2)
  assert.ok(calls.some(q=>q.summaries))
  assert.ok(calls.filter(q=>q.excerpts).length>=3)
  const reopened=new Knowledge(engine)
  assert.ok(reopened.learning.store.detail(ids[0]).content.facts[0].quote)
  assert.equal(reopened.learning.preview({ids}).skipped,2)
  assert.equal((await start({kind:'topic',name:'项目交付'})).succeeded.length,1)
  const byTag=await kb.search({query:'进度'})
  assert.ok(byTag.hits.some(h=>h.via==='notes' && h.body.includes('星港') && !h.body.includes('状态记录')))
  assert.equal((await kb.search({query:'项目交付',id:documents[0].folder})).hits.every(h=>h.name===documents[0].source),true)
  const [topic]=(await list()).topics
  assert.equal(reopened.learning.store.topic(topic.id).content.points[0].refs.length,2)
  assert.ok(!JSON.stringify(calls.at(-1)).includes('等待审核'))
  await start({kind:'topic',name:'交付核查',topicId:topic.id})
  assert.equal((await list()).topics[0].version,2)
  const doc=documents.find(d=>d.source==='A')
  await kb.refresh(doc.folder)
  assert.equal(kb.learning.preview({ids}).skipped,2)
  await kb.update('toggle',{id:doc.folder})
  assert.equal((await list()).topics.length,0)
  assert.throws(()=>kb.learning.store.detail(doc.id))
  await kb.update('toggle',{id:doc.folder})
  await writeFile(path.join(data,'A','private-file.txt'),'新内容')
  await kb.refresh(doc.folder)
  assert.equal(kb.learning.store.detail(doc.id).content,null)
  assert.equal(kb.learning.store.topic(topic.id).content,null)
  assert.equal(kb.learning.preview({ids}).skipped,1)
  kb.learning.store.remove('topic',topic.id)
  assert.equal((await list()).topics.length,0)
})

test('reject stale confirmation and unsupported quotes, support local-only tasks',async t=>{
  const {kb,model,ids,calls,start,bad}=await setup(t,true)
  const p=kb.learning.preview({ids})
  model.id='changed'
  assert.throws(()=>kb.learning.start({token:p.token,confirmed:true}))
  assert.equal(calls.length,0)
  bad()
  const job=await start({ids:[ids[0]]})
  assert.equal(Object.keys(job.errors).length,1)
  assert.equal(kb.learning.store.detail(ids[0]).content,null)
})

test('cancel in flight does not publish incomplete output',async t=>{
  const {kb,request,ids}=await setup(t)
  let ready
  const wait=new Promise(resolve=>{ready=resolve})
  request.mock.mockImplementation((_,opts)=>new Promise((resolve,reject)=>{
    opts.signal.addEventListener('abort',()=>reject(Error('abort')))
    ready()
  }))
  const {token}=kb.learning.preview({ids})
  const job=kb.learning.start({token,confirmed:true})
  await wait
  kb.learning.stop(job.id)
  await kb.buildDone
  assert.equal(kb.buildStatus.cancelled,true)
  assert.equal(kb.buildStatus.completed,0)
  assert.equal(kb.learning.store.detail(ids[0]).content,null)
})
