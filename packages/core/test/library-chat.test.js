import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,writeFile,mkdir,rm,readFile} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {LibraryChat,continueQuestion} from '../src/knowledge/chat.js'
import {Knowledge} from '../src/knowledge/service.js'
import {ConversationStore} from '../src/engine/store.js'

test('date and metric follow-ups preserve topic, avoid earlier date conflicts and respect a new topic',()=>{
  const q='昨天Demo新增用户数和UV怎么样？'
  const next=continueQuestion('那前天呢？',q)
  assert.match(next,/Demo/)
  assert.match(next,/前天/)
  assert.doesNotMatch(next,/昨天/)
  const count=continueQuestion('累计用户呢？',next)
  assert.match(count,/Demo/)
  assert.match(count,/累计用户/)
  assert.doesNotMatch(count,/新增|UV/)
  assert.equal(continueQuestion('请介绍另一个项目',q),'请介绍另一个项目')
  assert.match(continueQuestion('导出为 Excel',q),/Demo/)
  assert.match(continueQuestion('细节',q,true),/Demo/)
  const yesterday='昨天Demo的新增和活跃表现怎么样？顺便说一下累计用户规模。'
  const before=continueQuestion('那前天呢？',yesterday)
  assert.equal(before,'Demo 前天 新增、活跃、累计用户规模')
  assert.equal(continueQuestion('近十四天新增趋势是什么样的',before),'Demo 近十四天新增趋势是什么样的')
  assert.equal(continueQuestion('那过去两周呢？',before),'Demo 过去两周 新增、活跃、累计用户规模')
  assert.equal(continueQuestion('近十四天Demo的新增趋势是什么样的',before),'近十四天Demo的新增趋势是什么样的')
  assert.equal(continueQuestion('过去两周的新增呢？','近十四天Demo的新增趋势是什么样的'),'Demo 过去两周的新增')
  assert.equal(continueQuestion('近14天新增用户趋势呢？',before),'Demo 近14天新增用户趋势')
})

test('main library: confirm only chosen evidence, scoped follow-up, persisted answers isolated from ordinary conversation',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'local-chat-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const dataDir=path.join(base,'profile'),dir=path.join(base,'docs')
  await mkdir(dir)
  await writeFile(path.join(dir,'abc.txt'),'Ocean plan and blue milestones.')
  await writeFile(path.join(dir,'def.txt'),'Ocean plan and hidden evidence.')
  const model={source:'custom',baseUrl:'https://example.invalid/v1',modelId:'test',outputTokenLimit:500}
  const engine={dataDir,settings:()=>({model}),conversations:new ConversationStore(dataDir)}
  engine.snapshot=id=>engine.conversations.get(id)
  const kb=engine.knowledge=new Knowledge(engine)
  const [source]=await kb.update('add',{path:dir})
  const a=await engine.conversations.create({workspace:base})
  const b=await engine.conversations.create({workspace:base})
  const chat=new LibraryChat(engine)
  const payloads=[]
  t.mock.method(globalThis,'fetch',async(url,opts)=>{
    payloads.push(JSON.parse(JSON.parse(opts.body).messages[1].content))
    return Response.json({choices:[{message:{content:'Example answer [1]'}}]})
  })
  const ask=()=>chat.ask(a.id,{text:'Ocean plan',scope:source.id})
  const first=await ask()
  const token=first.preview.token
  const refs=[first.preview.hits.find(h=>h.title==='abc.txt').ref]
  assert.equal(payloads.length,0)
  await assert.rejects(chat.ask(b.id,{token,refs,confirmed:true}))
  await chat.ask(a.id,{token,cancel:true})
  await assert.rejects(chat.ask(a.id,{token,refs,confirmed:true}))
  assert.deepEqual(await chat.history(a.id),[])
  const next=await ask()
  assert.equal(payloads.length,0)
  const turn=await chat.ask(a.id,{token:next.preview.token,refs,confirmed:true})
  assert.equal(payloads.length,1)
  assert.equal(payloads[0].excerpts.length,1)
  assert.equal(turn.result.answer,'Example answer [1]')
  assert.equal((await engine.snapshot(a.id)).messages.length,0)
  const saved=await readFile(chat.file(a.id),'utf8')
  assert.doesNotMatch(saved,/milestones|hidden evidence|example\.invalid|token/)
  assert.ok(!saved.includes(next.preview.token))
  const restored=new LibraryChat(engine)
  assert.equal((await restored.view(a.id)).libraryTurns[0].summary.answer,'Example answer [1]')
  assert.deepEqual((await restored.evidence(a.id,turn.id)).map(h=>h.ref),refs)
  await assert.rejects(restored.evidence(b.id,turn.id))
  const follow=await chat.ask(a.id,{text:'那计划呢？',previousId:turn.id,scope:source.id})
  assert.match(follow.preview.query,/Ocean plan/)
  await chat.ask(a.id,{token:follow.preview.token,cancel:true})
  const changed=await chat.ask(a.id,{text:'那计划呢？',previousId:turn.id,scope:''})
  assert.doesNotMatch(changed.query,/Ocean plan/)
  assert.deepEqual(changed.result.hits,[])
  const stale=await ask()
  await kb.update('toggle',{id:source.id})
  await assert.rejects(chat.ask(a.id,{token:stale.preview.token,refs,confirmed:true}))
  await assert.rejects(ask())
  await assert.rejects(restored.evidence(a.id,turn.id))
  assert.equal(payloads.length,1)
  assert.deepEqual(await chat.history(b.id),[])
})

test('exact scoped daily query, follow-up trend and export use local results even on a custom model',async t=>{
  const base=await mkdtemp(path.join(os.tmpdir(),'library-daily-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const dataDir=path.join(base,'state'),dir=path.join(base,'data')
  await mkdir(dir)
  for(const d of ['09','10','11']) await writeFile(path.join(dir,d+'.txt'),
    'Orchid核心数据日报\n统计日期：2025-03-'+d+'\n当日新增用户数 60\n当日UV 120\n截止当日总用户数 240')
  const engine={dataDir,settings:()=>({model:{source:'custom'}}),conversations:new ConversationStore(dataDir)}
  engine.snapshot=id=>engine.conversations.get(id)
  engine.knowledge=new Knowledge(engine)
  await engine.knowledge.update('add',{path:dir})
  const {id}=await engine.conversations.create({workspace:base})
  const chat=new LibraryChat(engine)
  const one=await chat.ask(id,{text:'2025-03-10 Orchid新增用户数'})
  assert.match(one.result.answer,/60/)
  const two=await chat.ask(id,{text:'那 UV 呢？',previousId:one.id})
  assert.match(two.result.answer,/120/)
  assert.doesNotMatch(two.result.answer,/新增用户数/)
  const three=await chat.ask(id,{text:'2025-03-09 至 2025-03-11 Orchid 每天新增用户数和 UV，生成 Excel'})
  assert.equal(three.result.table.rows.length,3)
  assert.ok((await engine.knowledge.agent.export(three.result.token,'xlsx')).content.startsWith('UEs'))
})
