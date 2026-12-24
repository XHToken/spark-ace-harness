import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {Knowledge} from '../src/knowledge/service.js'
import {checkAnswer} from '../src/knowledge/answer-quality.js'

async function setup(t){
  const root=await mkdtemp(path.join(os.tmpdir(),'evidence-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const dir=path.join(root,'library')
  await mkdir(dir)
  const kb=new Knowledge({dataDir:path.join(root,'profile'),settings:()=>({model:{source:'custom',baseUrl:'https://example.org/v1'}})})
  t.mock.method(globalThis,'fetch',()=>assert.fail('exact lookup must stay local'))
  const ask=(query,id='')=>kb.customQuestions.preview({query,id})
  return {kb,dir,ask}
}

test('exact fields stay local, keep references and obey source revocation',async t=>{
  const {kb,dir,ask}=await setup(t)
  await writeFile(path.join(dir,'业务口径手册.md'),'注册设备 | 在区间内首次出现的硬件编号\n用户账号 | 去重的注册标识\nalpha.events | 试用明细表')
  await writeFile(path.join(dir,'systems.txt'),'StudioPro：https://example.org/pro\nStudio：https://example.org/main\nStudio入口：https://example.org/other')
  const [source]=await kb.update('add',{path:dir})
  const address=await ask('Studio入口地址是什么？')
  assert.equal(address.kind,'address')
  assert.match(address.answer,/\/main/)
  assert.doesNotMatch(address.answer,/\/pro/)
  assert.match((await ask('试用明细表的表名是什么？')).answer,/alpha\.events/)
  assert.match((await ask('业务口径手册的文件在哪？')).answer,/业务口径手册\.md/)
  assert.equal((await ask('Studio入口地址是什么？','a'.repeat(24))).hits.length,0)
  await kb.update('toggle',{id:source.id})
  assert.equal((await ask('业务口径手册的文件在哪？')).hits.length,0)
})

test('SQL offsets restore a full read query without the destination or subsequent statements',async t=>{
  const {kb,dir,ask}=await setup(t)
  const start='-- '+'a'.repeat(835)+'\n;\n-- 退货流水\ninsert into table demo.copy\n'
  const sql="select event_id from demo.events inner join demo.returns using(event_id) where flag = 'x;y' group by event_id;"
  const file=path.join(dir,'events.sql')
  await writeFile(file,start+sql+'\ndelete from other;')
  const [row]=await kb.update('add',{path:dir})
  const result=await ask('退货流水查询 SQL 示例')
  assert.equal(result.sql,sql)
  assert.equal(result.hits.length,2)
  assert.doesNotMatch(result.answer,/demo\.copy/)
  await writeFile(file,start+sql.split('flag')[0]+'flag =')
  await kb.refresh(row.id)
  const partial=await ask('退货流水查询 SQL 示例')
  assert.equal(partial.kind,'sql_incomplete')
  assert.equal(partial.sql,undefined)
})

test('variable rates, strict boundaries and scoped comparisons come from the original rows',async t=>{
  const {kb,dir,ask}=await setup(t)
  await writeFile(path.join(dir,'plans.txt'),[
    '平台收费标准','企业版 每日大于 30 万条或项目超过 8 个 按用量收费',
    '团队版 每日少于 30 万条且项目少于 8 个 按功能收费',
    '接入通道（必选） 230','离线报表 370'
  ].join('\n'))
  await writeFile(path.join(dir,'metrics.txt'),'访客数 | 去重浏览器的数量')
  await writeFile(path.join(dir,'glossary.txt'),'访问量 | 打开页面的次数')
  await kb.update('add',{path:dir})
  const choice=await ask('平台收费，接入通道和离线报表，哪些必选，要付多少钱？')
  assert.match(choice.answer,/230 \+ 370 = 600/)
  assert.match(choice.answer,/不能据此确定/)
  const rates=await ask('平台业务每天二十九万条、两个项目；每天30万条、八个项目；每天5万条、九个项目。分别如何收费？')
  assert.match(rates.answer,/团队版.*\n.*未匹配.*\n.*企业版/)
  const comparison=await ask('访客数和访问量有什么区别？')
  assert.ok(comparison.hits.some(h=>h.body.includes('访客数')))
  assert.ok(comparison.hits.some(h=>h.body.includes('访问量')))
})

test('multi-subject mail, exact fields and dated reports do not get treated as decisions',async t=>{
  const {kb,dir,ask}=await setup(t)
  const mail=async(i,subject,body)=>writeFile(path.join(dir,i+'.eml'),
    'From: Writer <writer@example.org>\r\nSubject: =?UTF-8?B?'+Buffer.from(subject).toString('base64')+'?=\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n'+body)
  for(let n=1;n<=12;n++)await mail(n,'灯塔试点需求 '+n,'请协助统计试点数据，第 '+n+' 组。')
  await mail(13,'Re: 灯塔试点需求 1','收到')
  await mail(14,'灯塔设备样本提取需求','提取活跃用户 TOP 36\n机型范围：A1、A2')
  await mail(15,'灯塔设备首月使用','型号：A2\n从首次注册时间起45天内，统计使用量')
  const candidate=(await kb.discoverMail('eml',dir)).candidates[0]
  await kb.buildSource('mail',candidate.id)
  const list=await ask('帮我整理一下灯塔试点都有哪些需求')
  assert.equal(list.hits.length,12)
  assert.match((await ask('灯塔设备提取需求涉及哪些机型、多少人？')).answer,/TOP 36/)
  assert.match((await ask('灯塔设备首月使用按自然月吗？')).answer,/45天/)
  await writeFile(path.join(dir,'memo.txt'),'灯塔用户分析_20250120\n观察区间：一月上旬\n总流量增长约 8%，但分组流量出现下降。')
  await kb.update('add',{path:dir})
  const report=await ask('结合20250120的灯塔用户分析材料，流量增长说明什么？整理一段汇报结论。')
  assert.equal(report.kind,'report_extract')
  assert.match(report.answer,/8%/)
})

test('answer diagnostics can flag unsupported claims even with a valid citation number',()=>{
  assert.ok(checkAnswer('取多少人','确认设备范围。[1]',[{body:'提取 TOP 37'}]).length)
  assert.ok(checkAnswer('比例','上升 52%。[1]',[{body:'55%'}]).length)
  assert.deepEqual(checkAnswer('比例','上升 55%。[1]',[{body:'55%'}]),[])
  assert.ok(checkAnswer('观察期','按自然月计算。[1]',[{body:'注册之后30天内'}]).length)
  assert.ok(checkAnswer('SQL 示例','select a from b where id =',[{body:'some text'}]).length)
})
