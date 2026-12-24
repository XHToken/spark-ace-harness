import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { unzipSync,strFromU8 } from 'fflate'
import { Knowledge } from '../src/knowledge/service.js'
import { documentURL, publicAddress, asDocument } from '../src/knowledge/online.js'

async function fixture(t,model={source:'custom'}) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(),'ace-office-'))
  t.after(()=>fs.rm(tmp,{recursive:true,force:true}))
  const kb = new Knowledge({dataDir:path.join(tmp,'state'),settings:()=>({model}),
    models:{endpoint:()=>({baseUrl:'http://127.0.0.1:3210/v1',modelId:'fake',outputTokenLimit:900})}})
  const dir = path.join(tmp,'docs')
  await fs.mkdir(dir)
  return {kb,dir}
}

test('public HTTPS only, no credentials, private destinations or redirects',()=>{
  for (const url of ['https://127.0.0.1/','https://[::1]/','http://example.com','https://name@example.org/','https://example.org/?access=mock','https://example.org:9000/', 'https://a.local/','file:///tmp/example','https://2130706433']) {
    assert.throws(()=>documentURL(url))
  }
  for (const address of ['127.0.0.1','169.254.169.254','192.168.1.1','100.64.0.5','10.1.1.1','172.26.1.1','::1','224.0.0.1']) assert.equal(publicAddress(address),false)
  assert.ok(publicAddress('93.184.216.34'))
  assert.equal(documentURL('https://example.org/#section').href,'https://example.org/')
  assert.throws(()=>asDocument(documentURL('https://example.org/'),'application/zip',Buffer.from('bad')))
})

test('read attachments without writing them, verify citations, generate safe Office output and revoke',async t=>{
  const {kb,dir}=await fixture(t)
  const payload = Buffer.from('=1+2 星港存在延期风险，责任人为陈晓，截止日期为 6 月 9 日。').toString('base64')
  await fs.writeFile(path.join(dir,'letter.eml'),[
    'Subject: Project','MIME-Version: 1.0','Content-Type: multipart/mixed; boundary=ace','',
    '--ace','Content-Type: text/html; charset=utf-8','','<p>newsalpha</p><script>invisible</script>',
    '--ace','Content-Type: text/plain','Content-Disposition: attachment; filename="../../brief.txt"',
    'Content-Transfer-Encoding: base64','',payload,
    '--ace','Content-Type: application/octet-stream','Content-Disposition: attachment; filename="skip.exe"','','abc',
    '--ace--',''
  ].join('\r\n'))
  const scan=await kb.discoverMail('eml',dir)
  const [s]=await kb.addMail([scan.candidates[0].id])
  assert.equal(s.attachments,1)
  assert.ok(s.indexedBlocks>=2)
  const reopened = new Knowledge(kb.engine)
  const summary = await reopened.agent.review(s.id)
  assert.ok(summary.cards.some(c=>c.owner==='陈晓'))
  assert.equal(summary.page.next,null)
  assert.equal(s.failed,1)
  assert.deepEqual(await fs.readdir(dir),['letter.eml'])
  assert.equal((await kb.search({query:'newsalpha'})).hits.length,1)
  assert.equal((await kb.search({query:'invisible'})).hits.length,0)
  await assert.rejects(kb.agent.run({query:'星港',ai:true}),/Local model/)
  const task=await kb.agent.run({query:'星港项目报告和 Excel 台账',id:s.id})
  assert.equal(task.cards[0].kind,'风险')
  assert.equal(task.cards[0].owner,'陈晓')
  assert.equal(task.cards[0].date,'6 月 9 日')
  assert.match(task.hits[0].location,/brief.txt/)
  assert.doesNotMatch(task.hits[0].location,/\.\./)
  const doc=await kb.agent.export(task.token,'docx')
  const book=await kb.agent.export(task.token,'xlsx')
  const part=(file,name)=>strFromU8(unzipSync(Buffer.from(file.content,'base64'))[name])
  assert.match(part(doc,'word/document.xml'),/brief.txt/)
  const sheet=part(book,'xl/worksheets/sheet1.xml')
  assert.doesNotMatch(sheet,/<f[ >]/)
  assert.match(sheet.replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))),/=1\+2 星港/)
  await assert.rejects(kb.agent.export(task.token,'exe'))
  await kb.update('toggle',{id:s.id})
  await assert.rejects(kb.agent.export(task.token,'xlsx'))
  assert.deepEqual((await kb.agent.run({query:'星港'})).hits,[])
  await assert.rejects(reopened.agent.review(s.id))
  await assert.rejects(reopened.agent.export(summary.token,'docx'))
})

test('HTML refresh, search scope and second-process revocation',async t=>{
  const {kb,dir}=await fixture(t)
  const url=documentURL('https://example.org/notice')
  const read=text=>kb.run('online',asDocument(url,'text/html;charset=utf-8',Buffer.from(text)))
  const [s]=await read('<h2>项目延期</h2><script>badscript</script><p>新消息</p>')
  await fs.writeFile(path.join(dir,'a.txt'),'项目延期')
  await kb.update('add',{path:dir})
  const task=await kb.agent.run({query:'项目延期',id:s.id})
  assert.equal(task.hits.length,1)
  assert.doesNotMatch(task.hits[0].body,/badscript/)
  assert.equal(task.hits[0].title,url.href)
  await read('<p>验收完成</p>')
  await assert.rejects(kb.agent.export(task.token,'docx'),/Refresh/)
  assert.equal((await kb.search({query:'延期',id:s.id})).hits.length,0)
  assert.equal((await kb.search({query:'验收',id:s.id})).hits.length,1)
  await kb.update('remove',{id:s.id})
  assert.equal((await kb.search({query:'验收'})).hits.length,0)
})

test('local model may select terms and summarize, never query arbitrary data',async t=>{
  const {kb,dir}=await fixture(t,{source:'local',id:'sample'})
  await fs.writeFile(path.join(dir,'demo.txt'),'星港项目已批准。')
  await kb.update('add',{path:dir})
  let calls=0
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    assert.equal(url,'http://127.0.0.1:3210/v1/chat/completions')
    assert.equal(options.redirect,'error')
    const content = ++calls===1 ? '{"queries":["星港","other"]}' : '项目已批准 [1]'
    return Response.json({choices:[{message:{content}}]})
  })
  const task=await kb.agent.run({query:'星港项目进度',ai:true})
  assert.equal(calls,2)
  assert.equal(task.answer,'项目已批准 [1]')
  assert.ok(!task.steps.some(s=>s.term==='other'))
})
