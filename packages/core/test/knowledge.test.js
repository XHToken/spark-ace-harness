import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { Knowledge, answer } from '../src/knowledge/service.js'
import { inferenceDispatcher } from '../src/model/inference-http.js'
import { LocalModelGateway } from '../src/model/local-gateway.js'
import { createServer } from 'node:http'

test('synthetic folder, refresh, scoped retrieval, controls and local-only model', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'ace-library-'))
  t.after(() => rm(tmp,{ recursive:true,force:true }))
  const path1 = path.join(tmp,'public_examples')
  await mkdir(path1)
  const file = path.join(path1,'plan.md')
  await writeFile(file,'模拟项目星港上线计划 Alpha 842')
  await writeFile(path.join(path1,'.hidden.md'),'forbiddenfruit')
  await writeFile(path.join(path1,'letter.eml'),'Subject: Oranges\r\nContent-Type: text/plain\r\n\r\norchard')
  const kb = new Knowledge({dataDir:path.join(tmp,'app'),settings:()=>({model:{source:'custom'}})})
  const [entry] = await kb.update('add',{path:path1})
  const id = entry.id
  assert.equal(entry.files,1)
  assert.equal(entry.kind,'documents')
  const search = async (query,scope=id) => (await kb.search({query,id:scope})).hits
  assert.equal((await search('星港'))[0].title,'plan.md')
  assert.equal((await search('orchard')).length,0)
  assert.equal((await search('forbiddenfruit')).length,0)
  assert.equal((await search('Alpha','wrong')).length,0)
  await assert.rejects(kb.search({query:'Alpha',ask:true}), /managed local/)
  await kb.update('toggle',{id})
  assert.deepEqual(await search('Alpha',''),[])
  await kb.update('toggle',{id})
  await writeFile(file,'Beta')
  await kb.update('refresh',{id})
  assert.deepEqual(await search('Alpha'),[])
  assert.equal((await search('Beta')).length,1)
  await kb.update('remove',{id})
  assert.deepEqual(await search('Beta'),[])
  assert.deepEqual(await kb.run('list'),[])
  await assert.rejects(kb.update('add',{path:tmp}))
})

test('reject external endpoint even for local profile', async () => {
  const fake = {settings:()=>({model:{source:'local'}}),models:{endpoint:()=>({baseUrl:'https://example.invalid/v1'})}}
  await assert.rejects(answer(fake,'question',[]), /gateway required/)
})

test('non-streaming knowledge answers use the long timeout transport on both local hops', async t => {
  const server=createServer(async (req,res)=>{
    let text=''
    for await (const chunk of req) text+=chunk
    assert.equal(JSON.parse(text).stream,false)
    res.writeHead(200,{'content-type':'application/json'})
    res.end(JSON.stringify({choices:[{message:{content:'Found [1]'}}]}))
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(()=>server.close())
  let forwarded=false
  const gateway=new LocalModelGateway({
    acquire:async()=>({runtime:{baseURL:'http://127.0.0.1:'+server.address().port+'/v1',token:'fixture'},release(){}}),
    fetchImpl:(url,options)=>{
      assert.equal(options.dispatcher,inferenceDispatcher)
      forwarded=true
      return fetch(url,options)
    },
  })
  const ep=await gateway.start()
  t.after(()=>gateway.stop())
  const engine={settings:()=>({model:{source:'local',id:'test'}}),
    models:{endpoint:()=>({baseUrl:ep.baseURL,providerKey:ep.token,modelId:'test',outputTokenLimit:256})}}
  assert.equal(await answer(engine,'demo',[{body:'Found'}]),'Found [1]')
  assert.ok(forwarded)
})

test('model evidence stays in a dedicated request, invalid citation rejected', async t => {
  const originalTimeout=AbortSignal.timeout.bind(AbortSignal)
  const deadlines=[]
  t.mock.method(AbortSignal,'timeout',ms=>{deadlines.push(ms);return originalTimeout(ms)})
  const fake = {settings:()=>({model:{source:'local'}}),models:{endpoint:()=>({modelId:'fixture',baseUrl:'http://127.0.0.1:3000/v1',outputTokenLimit:512})}}
  let reply = 'Fact [1]'
  t.mock.method(globalThis,'fetch',async (url,options) => {
    assert.equal(options.redirect,'error')
    assert.equal(options.dispatcher,inferenceDispatcher)
    assert.equal(JSON.parse(options.body).tools,undefined)
    return Response.json({choices:[{message:{content:reply}}]})
  })
  const query = () => answer(fake,'question',[{body:'Fact'}])
  assert.equal(await query(),reply)
  assert.equal(deadlines[0],15*60_000)
  reply = 'Fact [9]'
  assert.equal(await query(),null)
})

test('local inference reports the failure class without returning provider details',async t=>{
  const engine={settings:()=>({model:{source:'local',id:'fixture'}}),
    models:{endpoint:()=>({baseUrl:'http://127.0.0.1:19000/v1',outputTokenLimit:256})}}
  let response='ErrorOutOfDeviceMemory private-marker'
  t.mock.method(globalThis,'fetch',async()=>{if(!response)throw new DOMException('private-marker','TimeoutError')
    return new Response(response,{status:503})})
  await assert.rejects(answer(engine,'demo',[]),e=>e.message.includes('显存不足') && !e.message.includes('private-marker'))
  response='private-marker'
  await assert.rejects(answer(engine,'demo',[]),e=>e.message.includes('503') && !e.message.includes('private-marker'))
  response=''
  await assert.rejects(answer(engine,'demo',[]),/超过 15 分钟/)
})
