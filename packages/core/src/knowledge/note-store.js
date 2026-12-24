import { DatabaseSync } from 'node:sqlite'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

const changed = () => Error('资料或提炼结果有变化，请重新选择 / Refresh the selected sources')
const docs = `SELECT d.id,d.folder,d.label,d.title,d.chars,d.blocks,d.digest,f.name AS source,
 n.provider,n.model,n.updated,n.content
 FROM kb_documents d JOIN folders f ON f.id=d.folder
 LEFT JOIN kb_notes n ON n.doc=d.id AND n.digest=d.digest WHERE f.enabled=1`
const visibleTopics = `SELECT t.* FROM kb_topics t WHERE NOT EXISTS (
 SELECT 1 FROM kb_members m JOIN kb_documents d ON d.id=m.doc
 JOIN folders f ON d.folder=f.id WHERE m.topic=t.id AND f.enabled=0)`

export class NoteStore {
  constructor(kb) { this.kb=kb }
  withDB(action, write=false) {
    const db = new DatabaseSync(path.join(this.kb.data,'index.sqlite'),{open:true,allowExtension:false,timeout:3000})
    try {
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA secure_delete=ON; PRAGMA temp_store=MEMORY;')
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
      const result = action(db)
      db.exec('COMMIT')
      return result
    } finally { db.close() }
  }
  async list() {
    await this.kb.run('prepareNotes')
    return this.withDB(db=>{
      const documents = db.prepare(docs.replace(',n.content',",json_extract(n.content,'$.summary') || ' ' || json_extract(n.content,'$.tags') AS search")+' ORDER BY d.first_row DESC').all()
      const topics = db.prepare(visibleTopics.replace('t.*','t.id,t.name,t.version,t.model,t.updated,t.content IS NULL AS stale')+
        ' ORDER BY t.updated DESC').all()
      const members = db.prepare('SELECT doc FROM kb_members WHERE topic=? ORDER BY ordinal')
      for(const t of topics) t.docs=members.all(t.id).map(m=>m.doc)
      return {documents,topics}
    })
  }
  get(db,id) {
    const doc=db.prepare(docs+' AND d.id=?').get(id)
    if(!doc) throw changed()
    return {...doc,content:doc.content ? JSON.parse(doc.content) : null}
  }
  blocks(db,id) {
    return db.prepare('SELECT p.location,p.body FROM kb_documents d JOIN parts p ON p.rowid BETWEEN d.first_row AND d.last_row AND p.folder=d.folder AND p.title=d.title WHERE d.id=? ORDER BY p.rowid').all(id)
  }
  detail(id,offset=0) {
    if(!Number.isSafeInteger(offset)||offset<0) throw changed()
    return this.withDB(db=>{
      const doc=this.get(db,id)
      const rows=this.blocks(db,id)
      return {...doc,offset,rows:rows.slice(offset,offset+12)}
    })
  }
  topic(id) {
    return this.withDB(db=>{
      const row=db.prepare(visibleTopics+' AND t.id=?').get(id)
      if(!row) throw changed()
      const members=db.prepare('SELECT doc FROM kb_members WHERE topic=? ORDER BY ordinal').all(id)
      return {...row,content:row.content ? JSON.parse(row.content) : null,
        documents:members.map(m=>this.get(db,m.doc))}
    })
  }
  remove(kind,id) {
    this.withDB(db=>{
      if(kind==='topic'){
        db.prepare('DELETE FROM kb_members WHERE topic=?').run(id)
        db.prepare('DELETE FROM kb_topics WHERE id=?').run(id)
      } else if(kind==='document'){
        this.get(db,id)
        db.prepare('DELETE FROM kb_notes WHERE doc=?').run(id)
        db.prepare('UPDATE kb_topics SET content=NULL WHERE id IN (SELECT topic FROM kb_members WHERE doc=?)').run(id)
      } else throw changed()
    },true)
  }
  verify(db,documents,topic) {
    for(const old of documents){
      const doc=this.get(db,old.id)
      if(doc.digest!==old.digest || doc.updated!==old.updated) throw changed()
    }
    if(topic && db.prepare(visibleTopics+' AND t.id=?').get(topic.id)?.version!==topic.version) throw changed()
  }
  saveNote(doc,content,model,provider) {
    this.withDB(db=>{
      this.verify(db,[doc])
      db.prepare('INSERT OR REPLACE INTO kb_notes VALUES(?,?,?,?,?,?)').run(
        doc.id,doc.digest,provider,model,Date.now(),JSON.stringify(content))
      db.prepare('UPDATE kb_topics SET content=NULL WHERE id IN (SELECT topic FROM kb_members WHERE doc=?)').run(doc.id)
    },true)
  }
  saveTopic(plan,content) {
    return this.withDB(db=>{
      this.verify(db,plan.documents,plan.topic)
      const id=plan.topic?.id || randomUUID()
      db.prepare('INSERT OR REPLACE INTO kb_topics VALUES(?,?,?,?,?,?,?)').run(
        id,plan.name,(plan.topic?.version || 0)+1,plan.provider,plan.modelId,Date.now(),JSON.stringify(content))
      db.prepare('DELETE FROM kb_members WHERE topic=?').run(id)
      const insert=db.prepare('INSERT INTO kb_members VALUES(?,?,?)')
      plan.documents.forEach((d,i)=>insert.run(id,d.id,i))
      return id
    },true)
  }
}
