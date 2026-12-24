// Local synthetic fixture only. No user profile, remote model, or credentials.
import assert from 'node:assert/strict'
import http from 'node:http'
import {mkdtemp,rm,mkdir,writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {startWeb} from '../packages/web/server/index.js'
import {Knowledge} from '../packages/core/src/index.js'
const tmp=await mkdtemp(path.join(tmpdir(),'ace-learning-'))
const dataDir=path.join(tmp,'state')
const resourcesDir=fileURLToPath(new URL('../resources',import.meta.url))
let web,api,calls=0
const model=http.createServer(async(req,res)=>{
  let body=''
  for await(const b of req)body+=b
  const obj=JSON.parse(body)
  assert.equal(obj.tools,undefined)
  const input=JSON.parse(obj.messages[1].content)
  const first=input.excerpts?.[0]
  const result=first ? {summary:'进度核对',tags:['验收'],facts:[{ref:first.ref,quote:first.text.slice(0,5),text:'进度待核',type:'进展'}]} :
    {summary:'两份进度不同',points:[{type:'差异',text:'日期不一致',refs:[1,2]}]}
  calls++
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(result)}}]})+'\n\ndata: [DONE]\n\n')
})
async function connect(){
  web=await startWeb({dataDir,resourcesDir,port:0,openBrowser:false,dev:false,warmUp:false})
  const origin=new URL(web.url).origin
  const cookie=(await fetch(web.url,{redirect:'manual'})).headers.get('set-cookie').split(';')[0]
  api=async(method,...args)=>{
    const res=await fetch(origin+'/api/call/'+method,{method:'POST',headers:{origin,cookie,'Content-Type':'application/json'},body:JSON.stringify({args})})
    const json=await res.json()
    if(!res.ok) throw Error(json.error)
    return json.result
  }
}
async function analyze(options){
  const preview=await api('kbLearnPreview',options)
  const job=await api('kbLearnStart',{token:preview.token,confirmed:true})
  let status=job
  while(status.running){
    await new Promise(resolve=>setTimeout(resolve,100))
    status=await api('kbBuildStatus')
  }
  assert.deepEqual(status.errors,{})
  assert.equal(status.completed,job.total)
}
try{
  await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve))
  const dir=path.join(tmp,'example')
  await mkdir(dir)
  await writeFile(path.join(dir,'example.sql'),'-- Project Alpha\nselect 1')
  await writeFile(path.join(dir,'example.md'),'Project Alpha revised delivery')
  const kb=new Knowledge({dataDir})
  await kb.update('add',{path:dir})
  await connect()
  await api('updateSettings',{model:{source:'custom',baseUrl:'http://127.0.0.1:'+model.address().port+'/v1',modelId:'fixture',contextWindow:8192,outputTokenLimit:1800}})
  const ids=(await api('kbNotebook')).documents.map(d=>d.id)
  assert.equal(ids.length,2)
  assert.equal(calls,0)
  await analyze({ids})
  assert.equal(calls,2)
  await analyze({ids,kind:'topic',name:'项目交付'})
  assert.equal(calls,3)
  await web.close(); web=null
  await connect()
  const library=await api('kbNotebook')
  const page=await api('kbTopic',library.topics[0].id)
  assert.equal(page.documents.length,2)
  assert.equal(page.content.points.length,1)
  const note=await api('kbDocument',ids[0])
  assert.ok(note.rows[0].body.includes(note.content.facts[0].quote))
  assert.equal((await api('kbLearnPreview',{ids})).skipped,2)
  console.log('PASS authenticated model preview, SSE summaries, cross-document topic, source verification and restart')
} finally {
  await web?.close()
  model.close()
  await rm(tmp,{recursive:true,force:true})
}
