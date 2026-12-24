import { startWeb } from '../packages/web/server/index.js'
import { Knowledge } from '../packages/core/src/knowledge/service.js'
import { fileURLToPath } from 'node:url'
import { mkdtemp,rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

const dataDir = await mkdtemp(path.join(os.tmpdir(),'ace-smoke-'))
const here = name => fileURLToPath(new URL('../'+name,import.meta.url))
let service
try {
  const kb = new Knowledge({dataDir})
  await kb.update('add',{path:here('examples/briefing')})
  service = await startWeb({dataDir,resourcesDir:here('resources'),port:0,openBrowser:false,dev:false,warmUp:false})
  const base = new URL(service.url).origin
  const auth = await fetch(service.url,{redirect:'manual'})
  const cookie = auth.headers.get('set-cookie').split(';')[0]
  const rpc = (name,args=[],headers={}) => fetch(base+'/api/call/'+name,{method:'POST',headers:{cookie,'content-type':'application/json',origin:base,...headers},body:JSON.stringify({args})})
  assert.equal((await rpc('kbList',[],{cookie:''})).status,401)
  assert.equal((await rpc('kbList',[],{origin:'https://example.invalid'})).status,403)
  assert.equal((await rpc('bootstrap')).status,200)
  const result = await rpc('kbSearch',[{query:'星港'}])
  assert.equal(result.headers.get('cache-control'),'no-store')
  assert.match((await result.json()).result.hits[0].body,/用户手册/)
  assert.equal((await fetch(base,{headers:{cookie}})).status,200)
  const req = await rpc('kbTask',[{query:'请根据星港项目生成周报和台账'}])
  const {result:task} = await req.json()
  assert.equal(task.cards.find(c=>c.owner==='陈晓').date,'6 月 9 日')
  assert.equal(task.hits.length,1)
  for(const format of ['docx','xlsx']) {
    const doc = await rpc('kbExport',[task.token,format])
    assert.equal(doc.status,200)
    const {result:file}=await doc.json()
    assert.equal(Buffer.from(file.content,'base64').subarray(0,2).toString(),'PK')
  }
  const [source] = (await (await rpc('kbList')).json()).result
  assert.equal((await rpc('kbReview',[source.id,0])).status,200)
  const call=async(name,...args)=>{
    const resp=await rpc(name,args)
    const data=await resp.json()
    assert.equal(resp.status,200,data.error)
    return data.result
  }
  const chat=await call('createConversation',path.join(dataDir,'work'))
  const turn=await call('kbChat',chat.id,{text:'星港',scope:source.id})
  assert.ok(turn.result.hits.length)
  const next=await call('kbChat',chat.id,{text:'导出为 Excel',scope:source.id,previousId:turn.id})
  assert.match(next.query,/星港/)
  assert.ok(next.result.token)
  for(const fmt of ['docx','xlsx'])assert.ok((await call('kbExport',next.result.token,fmt)).content.startsWith('UEs'))
  const restored=await call('conversation',chat.id)
  assert.equal(restored.messages.length,0)
  assert.equal(restored.libraryTurns.length,2)
  assert.ok(!JSON.stringify(restored).includes(next.result.token))
  assert.ok(!JSON.stringify(restored).includes('用户手册'))
  assert.equal((await rpc('kbChat',[chat.id,{scope:'gone',text:'星港'}])).status,500)
  await call('removeConversation',chat.id)
  console.log('PASS inline library chat, scoped follow-up, both downloads and isolated history')
  const readPlan=async()=> (await (await rpc('kbRefreshPlan')).json()).result
  assert.equal((await readPlan()).enabled,false)
  const plan={enabled:true,time:'08:30',interval:3,ids:[source.id]}
  assert.equal((await rpc('kbSaveRefreshPlan',[plan])).status,200)
  assert.equal((await readPlan()).interval,3)
  assert.equal((await rpc('kbSaveRefreshPlan',[{enabled:false}])).status,200)
  assert.equal((await readPlan()).next,null)
  console.log('PASS read, save and disable scheduled refresh')
  const start = await rpc('kbBuild',[[{kind:'indexed',id:source.id}]])
  const job = (await start.json()).result
  assert.equal(job.running,true)
  assert.equal(job.total,1)
  // The window and all event streams may disappear. Reconnect from a new HTTP client.
  const readStatus = async () => (await (await rpc('kbBuildStatus')).json()).result
  assert.equal((await rpc('kbBuildStatus',[],{cookie:''})).status,401)
  let status = await readStatus()
  const deadline = Date.now() + 120000
  while (status.running && Date.now() < deadline) {
    await new Promise(resolve=>setTimeout(resolve,150))
    status = await readStatus()
  }
  assert.equal(status.running,false)
  assert.equal(status.id,job.id)
  assert.deepEqual(status.succeeded,[source.id])
  assert.equal(status.files,1)
  assert.equal(status.processed,1)
  const events = await fetch(base+'/api/events',{headers:{cookie},signal:AbortSignal.timeout(15000)})
  const reader = events.body.getReader()
  let buffer = ''
  try {
    while (!buffer.includes(job.id)) {
      const {value,done}=await reader.read()
      if (done) break
      buffer += new TextDecoder().decode(value)
      if (buffer.length > 8000) break
    }
    assert.ok(buffer.includes('event: kb-build') && buffer.includes(job.id))
  } finally {await reader.cancel()}
  console.log('PASS detached build and status replay after reconnect')
  assert.equal((await rpc('kbChange',['toggle',source.id])).status,200)
  assert.notEqual((await rpc('kbExport',[task.token,'xlsx'])).status,200)
  console.log('PASS tasks, evidence, downloads and revocation')
  console.log('PASS authenticated local app, synthetic search and origin checks')
} finally {
  await service?.close()
  await rm(dataDir,{recursive:true,force:true})
}
