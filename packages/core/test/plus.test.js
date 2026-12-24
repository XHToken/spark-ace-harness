import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {EventEmitter} from 'node:events'
import {pathToFileURL} from 'node:url'
import {SparkACEHarness,Knowledge} from '../src/index.js'
import {BrowserLibrary,siteURL,sameDocument} from '../src/knowledge/browser-library.js'
import {period} from '../src/knowledge/schedules.js'

async function temp(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'ace-plus-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return dir
}

test('private browser is isolated by site, restricts document identity and never indexes login pages',async t=>{
  const base=await temp(t)
  for (const url of ['http://localhost/a','file:///foo','https://example.org/?access_token=x','http://169.254.169.254/'])assert.throws(()=>siteURL(url))
  const url='https://public.example.org/docx/alpha?view=1'
  assert.equal(sameDocument(url,'https://public.example.org/docx/other'),false)
  assert.equal(sameDocument(url,'https://login.example.org/'),false)
  assert.ok(siteURL('http://10.0.0.12/wiki'))
  let current='https://sso.example.org/',text='请先登录以查看此篇文档内容'
  const paths=[]
  const page={url:()=>current,bringToFront:async()=>{},goto:async()=>null,
    waitForTimeout:async()=>{},isClosed:()=>false,evaluate:async()=>({href:current,text,done:true})}
  const browser=new BrowserLibrary(base,async dir=>{
    paths.push(dir)
    return Object.assign(new EventEmitter(),{pages:()=>[page],newPage:async()=>page,async close(){this.emit('close')}})
  })
  await browser.login(url)
  await assert.rejects(browser.read(url),{readCode:'redirect'})
  current=url
  await assert.rejects(browser.read(url),{readCode:'signIn'})
  text='示例文档内容，项目审批已于十月确认。'
  const kb=new Knowledge({dataDir:base})
  kb.browser=browser
  const p=await kb.previewSource('online',url,true)
  const [s]=await kb.buildSource('online',p.id)
  assert.equal(s.browser,1)
  assert.ok((await kb.search({query:'项目审批'})).hits.length)
  current='https://sso.example.org/'
  await assert.rejects(kb.refresh(s.id),e=>e.readCode==='redirect' && e.message.includes('原索引已保留'))
  assert.equal((await kb.search({query:'项目审批'})).hits.length,1)
  await browser.login('https://other.example.org/doc')
  assert.notEqual(paths[0],paths[1])
  await browser.clear(url)
  assert.equal(browser.sessions.size,1)
  await browser.close()
})

test('weekly and monthly jobs use complete local periods, survive restart, skip repeats and protect downloads',async t=>{
  const now=new Date(2026,2,2,9,15)
  assert.equal(period({frequency:'week',time:'09:00'},now).from,'2026-02-23')
  assert.equal(period({frequency:'month',time:'09:00'},now).to,'2026-02-28')
  const root=await temp(t)
  const dataDir=path.join(root,'state')
  const dir=path.join(root,'docs')
  await mkdir(dir)
  await writeFile(path.join(dir,'example.txt'),'Demo日报\n统计日期：2026-02-26\n当日新增用户数25\n当日UV120\n截止当日总用户数500')
  const kb=new Knowledge({dataDir})
  const [src]=await kb.update('add',{path:dir})
  t.mock.method(Date,'now',()=>new Date(2026,1,22).getTime())
  await kb.schedule.edit('add',{scope:src.id,series:'Demo',frequency:'week',time:'09:00'})
  const after=new Knowledge({dataDir})
  await after.schedule.tick(now)
  await after.schedule.tick(now)
  const [rule]=await after.schedule.list()
  assert.equal(rule.history.length,1)
  const report=rule.history[0]
  assert.equal(report.ok,true)
  for(const fmt of ['xlsx','docx'])assert.ok((await after.schedule.download(report.id,fmt)).content.startsWith('UEs'))
  await after.update('toggle',{id:src.id})
  await assert.rejects(after.schedule.download(report.id,'xlsx'))
  await after.schedule.edit('remove',{id:rule.id})
  assert.deepEqual(await after.schedule.list(),[])
})

test('scoped Pi conversation receives read-only tools, checks grant and refuses to send history to a custom model',async t=>{
  const base=await temp(t)
  const engine=new SparkACEHarness({dataDir:path.join(base,'state'),resources:{
    skills:path.resolve('resources/skills'),pythonRuntime:path.resolve('resources/python'),uv:'unused',
    catalog:{models:[]},llamaDirectory:base,llamaPin:{}
  }})
  engine.python.ready=async()=>true
  await engine.initialize()
  t.after(()=>engine.close())
  await engine.updateSettings({workspace:path.join(base,'work')})
  const dir=path.join(base,'docs')
  await mkdir(dir)
  await writeFile(path.join(dir,'fact.txt'),'Orchid approved')
  const [s]=await engine.knowledge.update('add',{path:dir})
  engine.endpoint=()=>({modelId:'fixture',modelName:'fake',baseUrl:'http://127.0.0.1:1234/v1',contextWindow:8192,outputTokenLimit:1024})
  const c=await engine.knowledgeConversation(s.id)
  let hit=false
  engine.harness.run=async function*(args){
    assert.equal(args.resources.mcp,null)
    const b=args.skillBridge
    assert.ok(b.tools.some(t=>t.name==='kb_search'))
    const r=await fetch(b.url,{method:'POST',headers:{Authorization:'Bearer '+b.token},body:JSON.stringify({jsonrpc:'2.0',id:'x',method:'tools/call',params:{name:'kb_search',arguments:{query:'Orchid'}}})})
    const response=await r.json()
    assert.match(response.result.content[0].text,/Orchid approved/)
    hit=true
  }
  const send=async()=>{for await(const event of engine.send({conversationId:c.id,text:'test'}))if(event.error)throw Error(event.error)}
  await send()
  assert.ok(hit)
  await engine.knowledge.update('toggle',{id:s.id})
  await assert.rejects(send)
  engine.current.model={source:'custom'}
  await assert.rejects(send,/本机模型/)
})

test('one correction using the same approved input, no retry on network error',async t=>{
  const model={source:'custom',baseUrl:'https://example.invalid/v1',modelId:'demo',outputTokenLimit:1000}
  const kb=new Knowledge({dataDir:await temp(t),settings:()=>({model})})
  const requests=[]
  const input={excerpts:[{ref:1,text:'实际共 20 件'}]}
  const plan={revision:kb.revision,model}
  const signal=new AbortController().signal
  const mock=t.mock.method(globalThis,'fetch',async(url,options)=>{
    requests.push(JSON.parse(options.body).messages)
    const facts=[{ref:1,quote:'实际共 20 件',text:requests.length===1?'共 200 件':'共 20 件'}]
    return Response.json({choices:[{message:{content:JSON.stringify({summary:'汇总',facts})}}]})
  })
  const result=await kb.learning.infer(plan,'extract',input,signal)
  assert.equal(result.facts[0].text,'共 20 件')
  assert.equal(requests.length,2)
  assert.deepEqual(requests[0][1],requests[1][1])
  let failures=0
  mock.mock.mockImplementation(async()=>{failures++;throw Error('offline')})
  await assert.rejects(kb.learning.infer(plan,'extract',input,signal))
  assert.equal(failures,1)
})

test('online refresh waits for the exact document after a redirect and skips loading screens',async t=>{
  const root=await temp(t)
  const url='https://example.org/doc/target'
  let current='about:blank',waits=0,reads=0
  const page={
    url:()=>current,bringToFront:async()=>{},isClosed:()=>false,
    async goto(){current='https://login.example.org/start';return {status:()=>200,url:()=>current}},
    async waitForTimeout(){if(++waits===2)current=url},
    async evaluate(){
      assert.equal(current,url)
      const text=++reads<4 ? '正在加载，请耐心等待…' : 'Synthetic text after the document renders.'
      return {href:current,text,done:true}
    },
  }
  const ctx=Object.assign(new EventEmitter(),{pages:()=>[page],newPage:async()=>page,async close(){this.emit('close')}})
  const library=new BrowserLibrary(root,async()=>ctx)
  const doc=await library.read(url)
  assert.equal(Buffer.from(doc.content,'base64').toString(),'Synthetic text after the document renders.')
  assert.ok(reads>=5)
  for(const [data,code] of [
    [{text:'正在加载，请耐心等待…'},'loading'],[{blocked:true},'signIn'],
    [{text:'无访问权限，请联系管理员'},'denied'],[{text:''},'empty'],[{text:'',embedded:true},'embedded'],
  ]) {
    page.evaluate=async()=>({...data,href:current,done:true})
    await assert.rejects(library.read(url),{readCode:code})
  }
  page.evaluate=async()=>{throw Error('private details')}
  await assert.rejects(library.read(url),e=>e.readCode==='script' && !e.message.includes('private details'))
  current='about:blank'
  page.goto=async()=>({status:()=>403})
  await assert.rejects(library.read(url),e=>e.readCode==='denied' && e.message.includes('403'))
  page.goto=async()=>{throw Object.assign(Error('private link'),{name:'TimeoutError'})}
  await assert.rejects(library.read(url),{readCode:'timeout'})
  await library.close()
})
