import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp, mkdir, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import path from 'node:path'
import {Knowledge} from '../src/knowledge/service.js'

test('business date beats generic terms and daily results stay local on both model routes',async t=>{
  const base=await mkdtemp(path.join(tmpdir(),'daily-'))
  t.after(()=>rm(base,{recursive:true,force:true}))
  const model={source:'custom',baseUrl:'https://example.invalid/v1',modelId:'fixture'}
  const kb=new Knowledge({dataDir:path.join(base,'state'),settings:()=>({model})})
  const folder=path.join(base,'Orchid日报')
  await mkdir(folder)
  const add=(file,date,nums)=>writeFile(path.join(folder,file+'.txt'),'Orchid 核心数据日报\n统计日期：'+date+'\n指标\n'+nums)
  await add('a','2025-01-12','当日新增用户数 16\n截止当日总用户数 188\n当日 UV 51\n近3日活跃UV 98')
  await add('b','2025-01-11','当日新增用户数 15\n截止当日总用户数 172\n当日UV 41')
  await add('c','2025-01-11','当日新增用户数 15\n截止当日总用户数 172\n当日UV 42')
  await add('d','2025-01-10','当日新增用户数 0\n当日活跃UV 44')
  await add('e','2025-01-10','当日新增用户数 0\n当日活跃UV 44')
  await writeFile(path.join(folder,'noise.txt'),'怎么样？ | 66\n当日累计用户数的定义')
  const [source]=await kb.update('add',{path:folder})
  const request=t.mock.method(globalThis,'fetch',()=>assert.fail('No model needed'))
  const query='2025年1月12日Orchid的新增和活跃表现怎么样？顺便说一下累计用户规模。'
  const answer='2025-01-12：当日新增用户数 16；截止当日总用户数 188；当日UV 51。[1]\n\n覆盖当前可访问日报原文中的 1 个业务日期；同日重复/修订 0 封。'
  const result=await kb.customQuestions.preview({query})
  assert.equal(result.answer,answer)
  assert.equal(result.token,undefined)
  assert.equal(result.hits.length,1)
  assert.equal(result.hits[0].title,'a.txt')
  model.source='local'
  assert.equal((await kb.search({query,ask:true})).answer,answer)
  assert.equal((await kb.search({query:query.replace('Orchid',''),id:source.id})).answer,answer)
  const missing=await kb.search({query:'2025-01-15 Orchid新增和UV'})
  assert.match(missing.answer,/没有找到/)
  assert.equal(missing.hits.length,0)
  assert.equal((await kb.search({query,id:'unrelated'})).hits.length,0)
  const conflict=await kb.search({query:'2025-01-11 Orchid UV'})
  assert.equal(conflict.hits.length,2)
  assert.match(conflict.answer,/不一致/)
  assert.match(conflict.answer,/修订 1 封/)
  const zero=await kb.search({query:'2025-01-10 Orchid新增和活跃'})
  assert.match(zero.answer,/新增用户数 0；当日活跃UV 44/)
  assert.equal(zero.hits.length,1)
  assert.match(zero.answer,/修订 1 封/)
  assert.match((await kb.search({query:'2025-01-10 Orchid当日UV'})).answer,/当日UV 未提供/)
  assert.equal((await kb.search({query:'昨天Orchid的新增用户定义是什么？'})).daily,undefined)
  await kb.update('toggle',{id:source.id})
  assert.equal((await kb.search({query})).hits.length,0)
  assert.equal(request.mock.calls.length,0)
})
