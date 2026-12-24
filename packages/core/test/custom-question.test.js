import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { Knowledge } from '../src/knowledge/service.js'

test('custom Q&A previews locally and only sends approved text once to the active model', async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(),'kb-confirm-'))
  const requests=[]
  const server=createServer(async (req,res)=>{
    let raw=''
    for await (const chunk of req) raw+=chunk
    requests.push({url:req.url, body:JSON.parse(raw), auth:req.headers.authorization})
    res.writeHead(200,{'Content-Type':'text/event-stream'})
    res.write('data: '+JSON.stringify({choices:[{delta:{content:'区别'}}]})+'\n\n')
    res.end('data: '+JSON.stringify({choices:[{delta:{content:' [1]'}}]})+'\n\ndata: [DONE]\n\n')
  })
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  t.after(async()=>{server.close();await rm(tmp,{recursive:true,force:true})})
  const model={source:'custom',modelId:'demo',apiKey:'fixture',baseUrl:'http://127.0.0.1:'+server.address().port+'/v1/',outputTokenLimit:512}
  const kb=new Knowledge({dataDir:path.join(tmp,'app'),settings:()=>({model})})
  const docs=path.join(tmp,'docs')
  await mkdir(docs)
  await writeFile(path.join(docs,'private-name.txt'),'演示 新增用户按人员统计。')
  await writeFile(path.join(docs,'another-name.txt'),'演示 隐私片段。')
  const [source]=await kb.update('add',{path:docs})
  const preview=()=>kb.customQuestions.preview({query:'演示',id:source.id})
  const first=await preview()
  assert.equal(first.hits.length,2)
  assert.equal(first.plainHTTP,true)
  assert.equal(first.origin,'http://127.0.0.1:'+server.address().port)
  assert.ok(!JSON.stringify(first).includes('fixture'))
  const refs=[first.hits.find(h=>h.title==='private-name.txt').ref]
  await assert.rejects(kb.customQuestions.submit({token:first.token,refs}))
  assert.equal(requests.length,0)
  const submit=token=>kb.customQuestions.submit({confirmed:true,token,refs})
  const result=await submit(first.token)
  assert.equal(result.answer,'区别 [1]')
  assert.equal(result.cited,true)
  assert.equal(result.hits.length,1)
  const {body,auth,url}=requests[0]
  assert.equal(url,'/v1/chat/completions')
  assert.equal(auth,'Bearer fixture')
  assert.equal(body.tools,undefined)
  assert.equal(body.messages.length,2)
  assert.deepEqual(JSON.parse(body.messages[1].content),{question:'演示',excerpts:[{citation:1,text:'演示 新增用户按人员统计。'}]})
  await assert.rejects(submit(first.token))
  const second=await preview()
  model.modelId='changed'
  await assert.rejects(submit(second.token))
  const third=await preview()
  await kb.update('toggle',{id:source.id})
  await assert.rejects(submit(third.token))
  assert.equal(requests.length,1)
  assert.deepEqual((await preview()).hits,[])
})

test('custom answers handle JSON without citations and reject redirects or stale references',async t=>{
  const model={source:'custom',modelId:'demo',baseUrl:'https://example.org/v1',outputTokenLimit:500}
  const kb=new Knowledge({dataDir:'fixture',settings:()=>({model})})
  kb.search=async()=>({hits:[{ref:'r',body:'demo'}]})
  kb.run=async()=>true
  let calls=0
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    calls++
    assert.equal(opts.redirect,'error')
    return Response.json({choices:[{message:{content:'A reply'}}]})
  })
  const preview=await kb.customQuestions.preview({query:'q'})
  const send=(token,refs)=>kb.customQuestions.submit({token,refs,confirmed:true})
  const response=await send(preview.token,['r'])
  assert.equal(response.cited,false)
  assert.equal(response.answer,'A reply')
  const stale=await kb.customQuestions.preview({query:'q'})
  kb.run=async()=>false
  await assert.rejects(send(stale.token,['r']))
  const wrong=await kb.customQuestions.preview({query:'q'})
  await assert.rejects(send(wrong.token,['not-a-hit']))
  assert.equal(calls,1)
})
