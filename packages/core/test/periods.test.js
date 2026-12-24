import {test} from 'node:test'
import assert from 'node:assert/strict'
import {Knowledge} from '../src/knowledge/service.js'
import {mkdtemp,mkdir,writeFile,rm,unlink} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {unzipSync,strFromU8} from 'fflate'

async function fixture(t) {
  const root=await mkdtemp(path.join(os.tmpdir(),'ace-range-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const dir=path.join(root,'reports')
  await mkdir(dir)
  const kb=new Knowledge({dataDir:path.join(root,'state'),settings:()=>({model:{source:'custom'}})})
  t.mock.method(globalThis,'fetch',()=>assert.fail('offline statistics contacted a model'))
  const add=async (n,day,num,uv,stamp,series='Orchid')=>{
    const subject=Buffer.from(series+'核心数据日报_'+day).toString('base64')
    const date=stamp?'Date: '+stamp+'\r\n':''
    const text='Subject: =?UTF-8?B?'+subject+'?=\r\n'+date+'Content-Type: text/plain; charset=utf-8\r\n\r\n统计日期：'+day+
      '\r\n当日新增用户数'+num+'\r\n当日UV'+uv+'\r\n截止当日总用户数3011\r\n近3日活跃UV999'
    await writeFile(path.join(dir,n+'.eml'),text)
  }
  const ingest=async()=> {
    const {candidates}=await kb.discoverMail('eml',dir)
    return (await kb.addMail([candidates[0].id]))[0]
  }
  return {kb,dir,add,ingest}
}

test('14 business days + revision: full scope, date totals, true metric workbook, source revocation',async t=>{
  const {kb,dir,add,ingest}=await fixture(t)
  for(let n=1;n<=14;n++)await add(n,'2025-03-'+String(n).padStart(2,'0'),n*7,n*30,'Sat, 15 Mar 2025 03:00:00 +0800')
  await add('0000','2025-03-14',100,430,'Sat, 15 Mar 2025 15:15:00 +0800')
  const s=await ingest()
  const prompt='帮我把所有Orchid日报中每天的新增和UV整理成一个Excel表格'
  const preview=await kb.customQuestions.preview({query:prompt})
  assert.equal(preview.table.rows.length,14)
  assert.equal(preview.table.stats[0].sum,737)
  assert.equal(preview.table.stats[1].sum,undefined)
  assert.equal(preview.table.versions.length,15)
  assert.equal(preview.table.rows.at(-1).values.uv,430)
  const request=await kb.agent.run({query:'2025年3月1日至3月14日Orchid新增用户的变化趋势',id:s.id})
  assert.equal(request.table.stats[0].sum,737)
  assert.equal(request.table.stats[0].high[1],100)
  const hit=await kb.agent.periodEvidence(request.token,request.table.rows.at(-1).selected-1)
  assert.match(hit.body,/当日新增用户数100/)
  const xlsx=await kb.agent.export(preview.token,'xlsx')
  const zip=unzipSync(Buffer.from(xlsx.content,'base64'))
  const sheet=strFromU8(zip['xl/worksheets/sheet1.xml'])
  assert.equal(sheet.match(/<row /g).length,15)
  assert.match(sheet,/<c r="B15"[^>]*><v>100<\/v>/)
  assert.ok(zip['xl/charts/chart1.xml'])
  assert.equal(strFromU8(zip['xl/worksheets/sheet2.xml']).match(/<row /g).length,16)
  const doc=await kb.agent.export(request.token,'docx')
  assert.match(strFromU8(unzipSync(Buffer.from(doc.content,'base64'))['word/document.xml']),/737/)
  const [updated]=await kb.refresh(s.id)
  assert.equal(updated.reused,15)
  await unlink(path.join(dir,'0000.eml'))
  await add(1,'2025-03-01',8,30,'Sat, 15 Mar 2025 03:00:00 +0800')
  const [changed]=await kb.refresh(s.id)
  assert.equal(changed.reused,13)
  const retry=await kb.search({query:prompt})
  assert.equal(retry.table.stats[0].sum,736)
  const external=new Knowledge(kb.engine)
  await external.update('toggle',{id:s.id})
  await assert.rejects(kb.agent.export(retry.token,'xlsx'))
  await assert.rejects(kb.agent.periodEvidence(retry.token,0))
})

test('missing dates, mixed series, zeros and unresolved conflicts never become invented values',async t=>{
  const {kb,add,ingest}=await fixture(t)
  await add('a','2025-01-01',0,7)
  await add('b','2025-01-03',20,9)
  await add('c','2025-01-03',22,9)
  await add('d','2025-01-02',800,50,null,'Orion')
  await ingest()
  const r=await kb.search({query:'所有Orchid日报的每日新增和UV'})
  assert.equal(r.table.rows[0].values.new,0)
  assert.equal(r.table.rows[1].status,'缺报')
  assert.equal(r.table.rows[2].values.new,null)
  assert.equal(r.table.rows[2].values.uv,9)
  assert.equal(r.table.stats[0].count,1)
  assert.equal(r.table.stats[1].average,8)
  assert.match((await kb.search({query:'全部日报的每日UV'})).answer,/多个日报/)
  assert.equal((await kb.search({query:'最新2期Orion日报新增'})).table.stats[0].sum,800)
})

test('source diversity, explicit terms and aliases avoid filler text; incremental refresh removes deleted files',async t=>{
  const {kb,dir}=await fixture(t)
  await writeFile(path.join(dir,'pricing.md'),'日志 SDK 是必选项。平台收费说明，自定义看板属于选配项目。')
  await writeFile(path.join(dir,'feedback.sql'),'select chat_id from demo.feedback where feedback_type in (1,2)')
  for(let i=0;i<13;i++)await writeFile(path.join(dir,i+'.txt'),'怎么样？多少钱？是什么？ | '+i)
  const [s]=await kb.update('add',{path:dir})
  assert.equal((await kb.search({query:'自定义看板是必选还是选配？要付多少钱？'})).hits[0].title,'pricing.md')
  assert.equal((await kb.search({query:'点赞点踩'})).hits[0].title,'feedback.sql')
  assert.deepEqual((await kb.search({query:'Orca是什么？对应的文档链接是什么'})).hits,[])
  await unlink(path.join(dir,'feedback.sql'))
  const [r]=await kb.refresh(s.id)
  assert.equal(r.reused,14)
  assert.equal((await kb.search({query:'feedback'})).hits.length,0)
})

test('a product sharing a sender name remains searchable without widening explicit mail filters',async t=>{
  const {kb,dir,ingest}=await fixture(t)
  const question='我们接入Starport，只要基础能力，再加实时分析和自定义看板，哪些是必选、哪些是选配？能直接算出每月要付多少钱吗？'
  await writeFile(path.join(dir,'pricing.md'),'Starport 收费说明：基础能力为必选。实时分析、自定义看板可选。')
  const [docs]=await kb.update('add',{path:dir})
  const mail=(address,subject)=>'From: STARPORT <'+address+'>\r\nSubject: '+subject+'\r\n\r\n'+subject
  await writeFile(path.join(dir,'notice.eml'),mail('alerts@example.invalid','noticeonly'))
  await ingest()
  const inbox=(await kb.run('list')).find(s=>s.kind==='mail')
  const first=async query=>(await kb.search({query})).hits[0]?.title
  assert.equal(await first(question),'pricing.md')
  assert.equal(await first('Starport 收费'),'pricing.md')
  assert.equal(await first('Starport 的邮件'),'notice.eml')
  assert.equal(await first('来自 Starport 的邮件'),'notice.eml')
  assert.deepEqual((await kb.search({query:'Starport 发来的邮件中有没有自定义看板收费说明？'})).hits,[])
  assert.ok(!(await kb.search({query:question,id:inbox.id})).hits.some(h=>h.title==='pricing.md'))
  assert.equal((await kb.run('threads',{query:'Starport'})).total,1)
  await writeFile(path.join(dir,'alerts.eml'),mail('second@example.invalid','othernotice'))
  await kb.refresh(inbox.id)
  assert.equal(await first(question),'pricing.md')
  assert.equal((await kb.search({query:'Starport 的邮件'})).choices.length,2)
  assert.equal(await first('alerts@example.invalid 的邮件'),'notice.eml')
  await kb.update('toggle',{id:docs.id})
  assert.ok(!(await kb.search({query:question})).hits.some(h=>h.title==='pricing.md'))
})

test('Chinese durations use the same offline calendar window on chat, preview and export paths',async t=>{
  const {kb,add,ingest}=await fixture(t)
  function dayAgo(days){
    const d=new Date()
    d.setDate(d.getDate()-days)
    return [d.getFullYear(),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0')].join('-')
  }
  for(const i of [1,2,14,15]) await add('item'+i,dayAgo(i),i,5*i)
  await ingest()
  const plain=await kb.search({query:'近14天orchid的新增趋势是什么样的',ask:true})
  assert.equal(plain.table.rows.length,14)
  assert.equal(plain.table.stats[0].sum,17)
  assert.equal(plain.table.rows[0].day,dayAgo(14))
  assert.equal(plain.table.rows.at(-1).day,dayAgo(1))
  const cn=await kb.search({query:'近十四天orchid的新增趋势是什么样的',ask:true})
  assert.deepEqual(cn.table,plain.table)
  const preview=await kb.customQuestions.preview({query:'过去两个星期 Orchid 新增趋势'})
  assert.deepEqual(preview.table,plain.table)
  const report=await kb.agent.run({query:'近十四天 Orchid 新增趋势导出 Excel'})
  assert.deepEqual(report.table,plain.table)
  assert.ok((await kb.agent.export(report.token,'xlsx')).content.startsWith('UEs'))
  const latest=await kb.search({query:'最近两期Orchid日报新增'})
  assert.equal(latest.table.rows.length,2)
  assert.equal(latest.table.stats[0].sum,3)
  const invalid=await kb.search({query:'最近四千天Orchid新增趋势',ask:true})
  assert.match(invalid.answer,/3650/)
})
