import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { zstdCompressSync } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { Knowledge } from '../src/knowledge/service.js'

async function fixture(t) {
  const base = await mkdtemp(path.join(tmpdir(), 'ace-folders-'))
  t.after(() => rm(base,{recursive:true,force:true}))
  const kb = new Knowledge({dataDir:path.join(base,'state')})
  const source = path.join(base,'inbox')
  await mkdir(source)
  return {base,kb,source}
}

test('mail selection only grants the displayed folders and cannot override document access',async t=>{
  const {kb,source} = await fixture(t)
  await mkdir(path.join(source,'child'))
  await writeFile(path.join(source,'letter.EML'),'Subject: Zebra\r\n\r\nisland')
  await writeFile(path.join(source,'report.txt'),'quartz')
  await writeFile(path.join(source,'child','private.eml'),'Subject: Hidden\r\n\r\notherword')
  const [doc] = await kb.update('add',{path:source})
  const scan = await kb.discoverMail('eml',source)
  assert.equal(scan.candidates.length,2)
  const {id} = scan.candidates.find(c=>path.basename(c.folder)==='inbox')
  assert.equal((await kb.run('list')).length,1)
  await assert.rejects(kb.addMail([source]))
  await assert.rejects(kb.addMail([]))
  const list = await kb.addMail([id])
  await assert.rejects(kb.addMail([id]))
  const mail = list.find(s=>s.kind==='mail')
  assert.equal(list.length,2)
  assert.equal(mail.files,1)
  assert.notEqual(doc.id,mail.id)
  const count = async(query,id='')=>(await kb.search({id,query})).hits.length
  assert.equal(await count('island',doc.id),0)
  assert.equal(await count('quartz',mail.id),0)
  assert.equal(await count('island',mail.id),1)
  assert.equal(await count('otherword'),0)
  await kb.refresh(mail.id)
  assert.equal(await count('otherword'),0)
  await kb.update('remove',{id:mail.id})
  assert.equal(await count('quartz'),1)
  assert.equal(await count('island'),0)
})

test('Coremail path mappings, archive and bounded local message decoding',async t=>{
  const {kb,source,base} = await fixture(t)
  const mapped=path.join(base,'moved')
  const archive=path.join(source,'account','archmails')
  await mkdir(archive,{recursive:true})
  await mkdir(path.join(mapped,'mails','sent'),{recursive:true})
  await writeFile(path.join(source,'account','datapath.dat'),'\ufeff+' + mapped + '*','utf16le')
  await writeFile(path.join(archive,'old.eml'),'Subject: History\r\n\r\narchiveonly')
  const raw=Buffer.from('Subject: Test\r\n\r\nstarport')
  const body=zstdCompressSync(raw.map(b=>b^28))
  const header=Buffer.alloc(96), footer=Buffer.alloc(32)
  header.write('cmms')
  header.writeUInt32LE(1,4)
  header.writeUInt32LE(raw.length,16)
  header.write('CMCD',64)
  header.writeUInt32LE(raw.length,68)
  header.writeUInt32LE(body.length,72)
  footer.write('CMCD')
  await writeFile(path.join(mapped,'mails','sent','1.data'),Buffer.concat([header,body,footer]))
  await writeFile(path.join(mapped,'mails','sent','2.data'),'unsupported')
  const scan=await kb.discoverMail('coremail',source)
  assert.equal(scan.candidates.length,2)
  const selected=scan.candidates.find(c=>c.folder.endsWith(path.sep+'mails'))
  assert.ok(selected.recursive)
  assert.equal(selected.count,2)
  const [mail]=await kb.addMail([selected.id])
  assert.equal(mail.skipped,1)
  assert.equal(mail.files,1)
  assert.equal((await kb.search({query:'starport'})).hits.length,1)
  assert.equal((await kb.search({query:'archiveonly'})).hits.length,0)
})

test('legacy mixed index split preserves enabled state and works after the source goes offline',async t=>{
  const {kb,source}=await fixture(t)
  await writeFile(path.join(source,'plain.txt'),'bluebird')
  await writeFile(path.join(source,'letter.eml'),'Subject: old\r\n\r\noldmail')
  const [doc]=await kb.update('add',{path:source})
  const scan=await kb.discoverMail('eml',source)
  const mail=(await kb.addMail([scan.candidates[0].id])).find(s=>s.kind==='mail')
  const db=new DatabaseSync(path.join(kb.data,'index.sqlite'))
  try {
    db.prepare('UPDATE parts SET folder=? WHERE folder=?').run(doc.id,mail.id)
    db.prepare('UPDATE findings SET folder=? WHERE folder=?').run(doc.id,mail.id)
    db.prepare('DELETE FROM extras WHERE id=?').run(mail.id)
    db.exec("CREATE TABLE old AS SELECT id,path,name,2 AS files,skipped,0 AS enabled,updated FROM folders WHERE kind='documents'; DROP TABLE folders; ALTER TABLE old RENAME TO folders")
  } finally {db.close()}
  await rm(path.join(source,'letter.eml'))
  const rows=await kb.run('list')
  assert.equal(rows.length,2)
  assert.equal(rows.every(row=>row.files===1 && !row.enabled),true)
  assert.equal((await kb.search({query:'oldmail'})).hits.length,0)
  const id=rows.find(s=>s.kind==='mail').id
  await kb.update('toggle',{id})
  assert.equal((await kb.search({query:'oldmail'})).hits.length,1)
  assert.equal((await kb.search({query:'bluebird'})).hits.length,0)
  assert.ok((await kb.agent.review(id)).cards.length)
})

test('Coremail: expand a large root, choose subfolders and preserve the exact selection on refresh',async t=>{
  const {kb,source}=await fixture(t)
  const root = path.join(source,'mails')
  const inbox = path.join(root,'Inbox')
  const pick = path.join(inbox,'Project')
  const ignore = path.join(inbox,'Private')
  const archive = path.join(root,'Archive')
  for (const folder of [pick,ignore,archive]) await mkdir(folder,{recursive:true})
  for (const [dir,text] of [[pick,'visiblealpha'],[ignore,'hiddenbeta'],[inbox,'directonly'],[archive,'hiddengamma']]) {
    await writeFile(path.join(dir,'body.eml'),'Subject: Demo\r\n\r\n'+text)
  }
  const {candidates:[parent]}=await kb.discoverMail('coremail',root)
  assert.equal(parent.count,4)
  // Check authorization for a large parent without creating thousands of fixture files.
  kb.mailChoices.get(parent.id).item.count=33767
  assert.equal(kb.selectedMail([parent.id])[0].count,33767)
  await assert.rejects(kb.mailChildren(root))
  const page=await kb.mailChildren(parent.id)
  assert.equal(page.candidates.length,2)
  const mail=page.candidates.find(c=>c.name==='Inbox')
  assert.equal(mail.count,3)
  const sub=await kb.mailChildren(mail.id)
  const selected=sub.candidates.find(c=>c.name==='Project')
  const layer=sub.candidates.find(c=>c.direct)
  assert.equal(layer.count,1)
  assert.equal(selected.count,1)
  assert.equal(selected.recursive,false)
  assert.equal(JSON.stringify(sub).includes('visiblealpha'),false)
  assert.deepEqual(await kb.run('list'),[])
  assert.throws(()=>kb.startBuild([mail,selected].map(c=>({kind:'mail',id:c.id}))),/Overlapping/)
  kb.startBuild([layer,selected].map(c=>({kind:'mail',id:c.id})))
  await kb.buildDone
  assert.equal(kb.buildStatus.succeeded.length,2)
  const rows=await kb.run('list')
  for(const s of rows) await kb.refresh(s.id)
  for (const word of ['visiblealpha','directonly','hiddenbeta','hiddengamma']) {
    assert.equal((await kb.search({query:word})).hits.length,word.startsWith('hidden')?0:1)
  }
  kb.mailChoices.get(parent.id).expires=0
  await assert.rejects(kb.mailChildren(parent.id),/Scan again/)
})
