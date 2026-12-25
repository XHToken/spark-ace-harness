import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { buildFtsQuery, tokenizeForIndex } from './tokenize.js'

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA foreign_keys = ON;
PRAGMA temp_store = MEMORY;

CREATE TABLE IF NOT EXISTS sources (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('default', 'folder', 'mail', 'web')),
  name TEXT NOT NULL,
  uri TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  doc_count INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  title TEXT NOT NULL,
  ext TEXT NOT NULL,
  size_bytes INTEGER NOT NULL DEFAULT 0,
  mtime_ms INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT NOT NULL,
  char_count INTEGER NOT NULL DEFAULT 0,
  chunk_count INTEGER NOT NULL DEFAULT 0,
  indexed_at INTEGER NOT NULL,
  UNIQUE(source_id, rel_path)
);

CREATE TABLE IF NOT EXISTS mail_messages (
  doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  subject TEXT NOT NULL DEFAULT '',
  sender TEXT NOT NULL DEFAULT '',
  sender_address TEXT NOT NULL DEFAULT '',
  recipients TEXT NOT NULL DEFAULT '',
  sent_at INTEGER,
  message_id TEXT NOT NULL DEFAULT '',
  parent_ids_json TEXT NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_mail_messages_sent ON mail_messages(sent_at);
CREATE INDEX IF NOT EXISTS idx_mail_messages_sender ON mail_messages(sender_address);

CREATE TABLE IF NOT EXISTS mail_batches (
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  rel_path TEXT NOT NULL,
  signature TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (source_id, rel_path)
);

CREATE TABLE IF NOT EXISTS chunks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  chunk_index INTEGER NOT NULL,
  location TEXT NOT NULL,
  text TEXT NOT NULL,
  title_tokens TEXT NOT NULL,
  body_tokens TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);
CREATE INDEX IF NOT EXISTS idx_chunks_source ON chunks(source_id);

CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
  title_tokens,
  body_tokens,
  content='chunks',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
  INSERT INTO chunks_fts(rowid, title_tokens, body_tokens)
  VALUES (new.id, new.title_tokens, new.body_tokens);
END;

CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, title_tokens, body_tokens)
  VALUES ('delete', old.id, old.title_tokens, old.body_tokens);
END;

CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE ON chunks BEGIN
  INSERT INTO chunks_fts(chunks_fts, rowid, title_tokens, body_tokens)
  VALUES ('delete', old.id, old.title_tokens, old.body_tokens);
  INSERT INTO chunks_fts(rowid, title_tokens, body_tokens)
  VALUES (new.id, new.title_tokens, new.body_tokens);
END;

CREATE TABLE IF NOT EXISTS notes (
  doc_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
  doc_sha256 TEXT NOT NULL,
  model_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags_json TEXT NOT NULL,
  facts_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  model_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  points_json TEXT NOT NULL,
  stale INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS topic_docs (
  topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
  doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  PRIMARY KEY (topic_id, doc_id)
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`

export class KnowledgeStore {
  constructor(dbPath) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 })
    this.dbPath = dbPath
    this.db = new DatabaseSync(dbPath)
    this.db.exec(SCHEMA_SQL)
    this.#migrateMailSourceKind()
    this.#ensureMailMessageColumns()
  }

  #ensureMailMessageColumns() {
    const columns = new Set(this.db.prepare('PRAGMA table_info(mail_messages)').all().map(row => row.name))
    const additions = [
      ['subject', "TEXT NOT NULL DEFAULT ''"],
      ['sender', "TEXT NOT NULL DEFAULT ''"],
      ['sender_address', "TEXT NOT NULL DEFAULT ''"],
      ['recipients', "TEXT NOT NULL DEFAULT ''"],
      ['sent_at', 'INTEGER'],
      ['message_id', "TEXT NOT NULL DEFAULT ''"],
      ['parent_ids_json', "TEXT NOT NULL DEFAULT '[]'"],
    ]
    for (const [name, definition] of additions) {
      if (!columns.has(name)) this.db.exec(`ALTER TABLE mail_messages ADD COLUMN ${name} ${definition}`)
    }
  }

  #migrateMailSourceKind() {
    const row = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'sources'").get()
    if (!row?.sql || row.sql.includes("'mail'")) return
    this.db.exec('PRAGMA foreign_keys = OFF')
    try {
      this.db.exec('BEGIN')
      this.db.exec(`
        CREATE TABLE sources_new (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK (kind IN ('default', 'folder', 'mail', 'web')),
          name TEXT NOT NULL,
          uri TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 1,
          status TEXT NOT NULL DEFAULT 'idle',
          last_error TEXT,
          doc_count INTEGER NOT NULL DEFAULT 0,
          chunk_count INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )
      `)
      this.db.exec('INSERT INTO sources_new SELECT * FROM sources')
      this.db.exec('DROP TABLE sources')
      this.db.exec('ALTER TABLE sources_new RENAME TO sources')
      this.db.exec('COMMIT')
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch {}
      throw error
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON')
    }
  }

  close() {
    this.db?.close()
    this.db = null
  }

  transaction(fn) {
    this.db.exec('BEGIN')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  getMeta(key, fallback = null) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row ? JSON.parse(row.value) : fallback
  }

  setMeta(key, value) {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, JSON.stringify(value))
  }

  listSources() {
    return this.db.prepare(`
      SELECT s.*,
             (SELECT COUNT(*) FROM notes n JOIN documents d ON d.id = n.doc_id WHERE d.source_id = s.id) AS note_count
      FROM sources s
      ORDER BY CASE s.kind WHEN 'default' THEN 0 WHEN 'folder' THEN 1 WHEN 'mail' THEN 2 ELSE 3 END, s.created_at ASC
    `).all().map(row => ({
      id: row.id,
      kind: row.kind,
      name: row.name,
      uri: row.uri,
      enabled: Boolean(row.enabled),
      status: row.status,
      lastError: row.last_error || null,
      docCount: row.doc_count,
      chunkCount: row.chunk_count,
      noteCount: row.note_count,
      preview: this.getMeta(`sourcePreview:${row.id}`, null),
      browser: Boolean(this.getMeta(`sourceBrowser:${row.id}`, false)),
      updatedAt: row.updated_at,
      createdAt: row.created_at,
    }))
  }

  getSource(id) {
    const row = this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id)
    if (!row) return null
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      uri: row.uri,
      enabled: Boolean(row.enabled),
      status: row.status,
      lastError: row.last_error || null,
      docCount: row.doc_count,
      chunkCount: row.chunk_count,
      preview: this.getMeta(`sourcePreview:${row.id}`, null),
      browser: Boolean(this.getMeta(`sourceBrowser:${row.id}`, false)),
      updatedAt: row.updated_at,
      createdAt: row.created_at,
    }
  }

  findSourceByUri(uri) {
    const row = this.db.prepare('SELECT id FROM sources WHERE uri = ?').get(uri)
    return row ? this.getSource(row.id) : null
  }

  createSource({ kind, name, uri }) {
    const existing = this.findSourceByUri(uri)
    if (existing) return existing
    const id = randomUUID().replace(/-/g, '').slice(0, 24)
    const now = Date.now()
    this.db.prepare(`
      INSERT INTO sources (id, kind, name, uri, enabled, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 'idle', ?, 0)
    `).run(id, kind, name, uri, now)
    return this.getSource(id)
  }

  setSourceEnabled(id, enabled) {
    const res = this.db.prepare('UPDATE sources SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, id)
    if (!res.changes) throw new Error('资料来源不存在')
    return this.getSource(id)
  }

  renameSource(id, name) {
    const clean = String(name || '').trim().slice(0, 80)
    if (!clean) throw new Error('名称不能为空')
    const res = this.db.prepare('UPDATE sources SET name = ? WHERE id = ?').run(clean, id)
    if (!res.changes) throw new Error('资料来源不存在')
    return this.getSource(id)
  }

  removeSource(id) {
    const src = this.getSource(id)
    if (!src) throw new Error('资料来源不存在')
    if (src.kind === 'default') throw new Error('默认知识库目录不可删除，可选择停用或清空文件')
    this.db.prepare('DELETE FROM sources WHERE id = ?').run(id)
    this.clearSourcePreview(id)
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(`sourceBrowser:${id}`)
  }

  setSourceStatus(id, status, lastError = null) {
    this.db.prepare('UPDATE sources SET status = ?, last_error = ? WHERE id = ?').run(status, lastError, id)
  }

  setSourcePreview(id, preview) {
    this.setMeta(`sourcePreview:${id}`, preview || null)
  }

  clearSourcePreview(id) {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(`sourcePreview:${id}`)
  }

  setSourceBrowser(id, enabled) {
    this.setMeta(`sourceBrowser:${id}`, Boolean(enabled))
  }

  prepareMailBatch(sourceId, files) {
    const now = Date.now()
    const statement = this.db.prepare(`INSERT INTO mail_batches (source_id, rel_path, signature, status, error, updated_at)
      VALUES (?, ?, ?, 'pending', NULL, ?) ON CONFLICT(source_id, rel_path) DO UPDATE SET signature=excluded.signature,
      status=CASE WHEN mail_batches.signature=excluded.signature AND mail_batches.status='done' THEN 'done' ELSE 'pending' END,
      error=NULL, updated_at=excluded.updated_at`)
    this.transaction(() => { for (const file of files) statement.run(sourceId, file.relPath, `${file.sizeBytes}:${file.mtimeMs}`, now) })
  }

  markMailBatch(sourceId, relPath, status, error = null) {
    this.db.prepare('UPDATE mail_batches SET status = ?, error = ?, updated_at = ? WHERE source_id = ? AND rel_path = ?')
      .run(status, error, Date.now(), sourceId, relPath)
  }

  mailBatchSummary(sourceId) {
    return this.db.prepare('SELECT status, COUNT(*) AS count FROM mail_batches WHERE source_id = ? GROUP BY status').all(sourceId)
  }

  refreshSourceStats(sourceId, lastError = null) {
    const counts = this.db.prepare(`
      SELECT COUNT(DISTINCT d.id) AS docs, COALESCE(SUM(d.chunk_count), 0) AS chunks
      FROM documents d WHERE d.source_id = ?
    `).get(sourceId)
    this.db.prepare(`
      UPDATE sources
      SET doc_count = ?, chunk_count = ?, status = ?, last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(counts.docs, counts.chunks, lastError ? 'partial' : 'ready', lastError, Date.now(), sourceId)
    this.clearSourcePreview(sourceId)
  }

  listSourceDocsMap(sourceId) {
    const rows = this.db.prepare('SELECT id, rel_path, mtime_ms, sha256, size_bytes FROM documents WHERE source_id = ?').all(sourceId)
    return new Map(rows.map(r => [r.rel_path, r]))
  }

  upsertDocument(sourceId, { relPath, title, ext, sizeBytes, mtimeMs, sha256, chunks, mail = null }) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT id, sha256 FROM documents WHERE source_id = ? AND rel_path = ?').get(sourceId, relPath)
      const docId = existing ? existing.id : randomUUID().replace(/-/g, '').slice(0, 24)
      const charCount = chunks.reduce((sum, c) => sum + c.text.length, 0)
      const now = Date.now()

      if (existing) {
        this.db.prepare('DELETE FROM chunks WHERE doc_id = ?').run(docId)
        this.db.prepare(`
          UPDATE documents
          SET title = ?, ext = ?, size_bytes = ?, mtime_ms = ?, sha256 = ?, char_count = ?, chunk_count = ?, indexed_at = ?
          WHERE id = ?
        `).run(title, ext, sizeBytes, mtimeMs, sha256, charCount, chunks.length, now, docId)
        if (existing.sha256 !== sha256) {
          this.db.prepare('UPDATE topics SET stale = 1 WHERE id IN (SELECT topic_id FROM topic_docs WHERE doc_id = ?)').run(docId)
        }
      } else {
        this.db.prepare(`
          INSERT INTO documents (id, source_id, rel_path, title, ext, size_bytes, mtime_ms, sha256, char_count, chunk_count, indexed_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(docId, sourceId, relPath, title, ext, sizeBytes, mtimeMs, sha256, charCount, chunks.length, now)
      }

      const insertChunk = this.db.prepare(`
        INSERT INTO chunks (doc_id, source_id, chunk_index, location, text, title_tokens, body_tokens)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      const titleTokens = tokenizeForIndex(`${title} ${relPath}`)
      chunks.forEach((chunk, idx) => {
        insertChunk.run(docId, sourceId, idx, chunk.location, chunk.text, titleTokens, tokenizeForIndex(chunk.text))
      })
      if (mail) {
        this.db.prepare('INSERT OR REPLACE INTO mail_messages (doc_id, subject, sender, sender_address, recipients, sent_at, message_id, parent_ids_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
          .run(docId, mail.subject || '', mail.sender || '', mail.senderAddress || '', mail.recipients || '', mail.sentAt || null, mail.messageId || '', JSON.stringify(mail.parentIds || []))
      } else {
        this.db.prepare('DELETE FROM mail_messages WHERE doc_id = ?').run(docId)
      }
      return docId
    })
  }

  deleteDocumentsByIds(docIds) {
    if (!docIds.length) return
    this.transaction(() => {
      const del = this.db.prepare('DELETE FROM documents WHERE id = ?')
      for (const id of docIds) del.run(id)
    })
  }

  listDocuments({ sourceId = '', search = '', limit = 200 } = {}) {
    const clauses = ['1=1']
    const args = []
    if (sourceId) {
      clauses.push('d.source_id = ?')
      args.push(sourceId)
    }
    if (search.trim()) {
      clauses.push('(d.title LIKE ? OR d.rel_path LIKE ?)')
      const like = `%${search.trim()}%`
      args.push(like, like)
    }
    args.push(limit)
    const rows = this.db.prepare(`
      SELECT d.*, s.name AS source_name, s.kind AS source_kind, s.enabled AS source_enabled,
             n.summary AS note_summary, n.tags_json AS note_tags, n.doc_sha256 AS note_sha256,
             n.model_id AS note_model, n.updated_at AS note_updated_at
      FROM documents d
      JOIN sources s ON s.id = d.source_id
      LEFT JOIN mail_messages mm ON mm.doc_id = d.id
      LEFT JOIN notes n ON n.doc_id = d.id
      WHERE ${clauses.join(' AND ')}
      ORDER BY d.indexed_at DESC, d.title ASC
      LIMIT ?
    `).all(...args)

    return rows.map(row => ({
      id: row.id,
      sourceId: row.source_id,
      sourceName: row.source_name,
      sourceKind: row.source_kind,
      sourceEnabled: Boolean(row.source_enabled),
      relPath: row.rel_path,
      title: row.title,
      ext: row.ext,
      sizeBytes: row.size_bytes,
      mtimeMs: row.mtime_ms,
      sha256: row.sha256,
      charCount: row.char_count,
      chunkCount: row.chunk_count,
      indexedAt: row.indexed_at,
      note: row.note_summary ? {
        summary: row.note_summary,
        tags: JSON.parse(row.note_tags || '[]'),
        stale: row.note_sha256 !== row.sha256,
        modelId: row.note_model,
        updatedAt: row.note_updated_at,
      } : null,
    }))
  }

  getDocumentDetail(docId) {
    const row = this.db.prepare(`
      SELECT d.*, s.name AS source_name, s.uri AS source_uri, s.kind AS source_kind,
             mm.subject AS mail_subject, mm.sender AS mail_sender, mm.sender_address AS mail_sender_address,
             mm.recipients AS mail_recipients, mm.sent_at AS mail_sent_at, mm.message_id AS mail_message_id,
             mm.parent_ids_json AS mail_parent_ids,
             n.summary AS note_summary, n.tags_json AS note_tags, n.facts_json AS note_facts,
             n.doc_sha256 AS note_sha256, n.model_id AS note_model, n.updated_at AS note_updated_at
      FROM documents d
      JOIN sources s ON s.id = d.source_id
      LEFT JOIN mail_messages mm ON mm.doc_id = d.id
      LEFT JOIN notes n ON n.doc_id = d.id
      WHERE d.id = ?
    `).get(docId)
    if (!row) return null
    const chunks = this.db.prepare(`
      SELECT id, chunk_index, location, text FROM chunks WHERE doc_id = ? ORDER BY chunk_index ASC
    `).all(docId)
    return {
      id: row.id,
      sourceId: row.source_id,
      sourceName: row.source_name,
      sourceUri: row.source_uri,
      sourceKind: row.source_kind,
      relPath: row.rel_path,
      title: row.title,
      ext: row.ext,
      sizeBytes: row.size_bytes,
      sha256: row.sha256,
      charCount: row.char_count,
      chunkCount: row.chunk_count,
      indexedAt: row.indexed_at,
      chunks: chunks.map(c => ({ id: c.id, index: c.chunk_index, location: c.location, text: c.text })),
      note: row.note_summary ? {
        summary: row.note_summary,
        tags: JSON.parse(row.note_tags || '[]'),
        facts: JSON.parse(row.note_facts || '[]'),
        stale: row.note_sha256 !== row.sha256,
        modelId: row.note_model,
        updatedAt: row.note_updated_at,
      } : null,
      mail: row.mail_message_id !== undefined && row.mail_message_id !== null ? {
        subject: row.mail_subject,
        sender: row.mail_sender,
        senderAddress: row.mail_sender_address,
        recipients: row.mail_recipients,
        sentAt: row.mail_sent_at,
        messageId: row.mail_message_id,
        parentIds: JSON.parse(row.mail_parent_ids || '[]'),
      } : null,
    }
  }

  saveNote(docId, { docSha256, modelId, summary, tags, facts }) {
    this.transaction(() => {
      this.db.prepare(`
        INSERT OR REPLACE INTO notes (doc_id, doc_sha256, model_id, summary, tags_json, facts_json, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(docId, docSha256, modelId, summary, JSON.stringify(tags), JSON.stringify(facts), Date.now())
      this.db.prepare('UPDATE topics SET stale = 1 WHERE id IN (SELECT topic_id FROM topic_docs WHERE doc_id = ?)').run(docId)
    })
  }

  deleteNote(docId) {
    this.db.prepare('DELETE FROM notes WHERE doc_id = ?').run(docId)
  }

  listTopics() {
    const rows = this.db.prepare('SELECT * FROM topics ORDER BY updated_at DESC').all()
    const docStmt = this.db.prepare(`
      SELECT d.id, d.title, d.ext, s.name AS source_name
      FROM topic_docs td
      JOIN documents d ON d.id = td.doc_id
      JOIN sources s ON s.id = d.source_id
      WHERE td.topic_id = ?
      ORDER BY d.title ASC
    `)
    return rows.map(row => ({
      id: row.id,
      name: row.name,
      modelId: row.model_id,
      summary: row.summary,
      points: JSON.parse(row.points_json || '[]'),
      stale: Boolean(row.stale),
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      docs: docStmt.all(row.id).map(d => ({ id: d.id, title: d.title, ext: d.ext, sourceName: d.source_name })),
    }))
  }

  saveTopic({ id = null, name, modelId, summary, points, docIds }) {
    return this.transaction(() => {
      const topicId = id || randomUUID().replace(/-/g, '').slice(0, 24)
      const now = Date.now()
      if (id) {
        this.db.prepare(`
          UPDATE topics SET name = ?, model_id = ?, summary = ?, points_json = ?, stale = 0, updated_at = ?
          WHERE id = ?
        `).run(name, modelId, summary, JSON.stringify(points), now, topicId)
        this.db.prepare('DELETE FROM topic_docs WHERE topic_id = ?').run(topicId)
      } else {
        this.db.prepare(`
          INSERT INTO topics (id, name, model_id, summary, points_json, stale, updated_at, created_at)
          VALUES (?, ?, ?, ?, ?, 0, ?, ?)
        `).run(topicId, name, modelId, summary, JSON.stringify(points), now, now)
      }
      const link = this.db.prepare('INSERT OR IGNORE INTO topic_docs (topic_id, doc_id) VALUES (?, ?)')
      for (const docId of docIds) link.run(topicId, docId)
      return topicId
    })
  }

  deleteTopic(topicId) {
    this.db.prepare('DELETE FROM topics WHERE id = ?').run(topicId)
  }

  searchChunks({ query, sourceId = '', limit = 8 }) {
    const { terms, ftsQuery } = buildFtsQuery(query)
    if (!ftsQuery) return []
    const rows = this.db.prepare(`
      SELECT c.id AS chunk_id, c.doc_id, c.source_id, c.chunk_index, c.location, c.text,
             d.title, d.rel_path, d.ext, d.sha256, s.name AS source_name,
             bm25(chunks_fts, 3.0, 1.0) AS rank
      FROM chunks_fts
      JOIN chunks c ON c.id = chunks_fts.rowid
      JOIN documents d ON d.id = c.doc_id
      JOIN sources s ON s.id = c.source_id
      WHERE chunks_fts MATCH ?
        AND s.enabled = 1
        AND (? = '' OR c.source_id = ?)
      ORDER BY rank ASC
      LIMIT ?
    `).all(ftsQuery, sourceId, sourceId, Math.max(limit * 3, 24))

    // Re-score lightly by distinct query term coverage so multi-aspect questions surface diverse hits
    const scored = rows.map(row => {
      const hay = `${row.title} ${row.text}`.normalize('NFKC').toLowerCase()
      let coverage = 0
      for (const term of terms) {
        if (hay.includes(term)) coverage += 1
      }
      return { row, coverage, score: -row.rank + coverage * 1.5 }
    })
    scored.sort((a, b) => b.score - a.score)

    // Cap per-document dominance to max 3 chunks so multi-document synthesis stays balanced
    const perDoc = new Map()
    const picked = []
    for (const item of scored) {
      const count = perDoc.get(item.row.doc_id) || 0
      if (count >= 3) continue
      perDoc.set(item.row.doc_id, count + 1)
      picked.push({
        ref: String(item.row.chunk_id),
        chunkId: item.row.chunk_id,
        docId: item.row.doc_id,
        sourceId: item.row.source_id,
        sourceName: item.row.source_name,
        title: item.row.title,
        relPath: item.row.rel_path,
        ext: item.row.ext,
        sha256: item.row.sha256,
        location: item.row.location,
        text: item.row.text,
        score: Number(item.score.toFixed(3)),
      })
      if (picked.length >= limit) break
    }
    return picked
  }

  getChunksByIds(chunkIds) {
    if (!chunkIds.length) return []
    const numeric = chunkIds.map(Number).filter(Number.isSafeInteger)
    if (!numeric.length) return []
    const placeholders = numeric.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT c.id AS chunk_id, c.doc_id, c.source_id, c.location, c.text,
             d.title, d.rel_path, d.ext, d.sha256, s.name AS source_name
      FROM chunks c
      JOIN documents d ON d.id = c.doc_id
      JOIN sources s ON s.id = c.source_id
      WHERE c.id IN (${placeholders}) AND s.enabled = 1
    `).all(...numeric)
    const byId = new Map(rows.map(r => [String(r.chunk_id), {
      ref: String(r.chunk_id),
      chunkId: r.chunk_id,
      docId: r.doc_id,
      sourceId: r.source_id,
      sourceName: r.source_name,
      title: r.title,
      relPath: r.rel_path,
      ext: r.ext,
      sha256: r.sha256,
      location: r.location,
      text: r.text,
    }]))
    return chunkIds.map(id => byId.get(String(id))).filter(Boolean)
  }

  listMailThreads({ query = '', sourceId = '', limit = 20 } = {}) {
    const clauses = ['s.enabled = 1', 'mm.doc_id IS NOT NULL']
    const args = []
    if (sourceId) { clauses.push('d.source_id = ?'); args.push(sourceId) }
    if (query.trim()) {
      clauses.push('(mm.subject LIKE ? OR mm.sender LIKE ? OR mm.recipients LIKE ? OR EXISTS (SELECT 1 FROM chunks cx WHERE cx.doc_id = d.id AND cx.text LIKE ?))')
      const like = `%${query.trim()}%`
      args.push(like, like, like, like)
    }
    const rows = this.db.prepare(`
      SELECT d.id AS doc_id, d.title, d.rel_path, d.source_id, s.name AS source_name,
             mm.subject, mm.sender, mm.sender_address, mm.recipients, mm.sent_at,
             mm.message_id, mm.parent_ids_json,
             COALESCE(group_concat(c.text, '\n'), '') AS body
      FROM mail_messages mm
      JOIN documents d ON d.id = mm.doc_id
      JOIN sources s ON s.id = d.source_id
      LEFT JOIN chunks c ON c.doc_id = d.id
      WHERE ${clauses.join(' AND ')}
      GROUP BY d.id
      ORDER BY COALESCE(mm.sent_at, 0) DESC
      LIMIT ?
    `).all(...args, Math.max(1, Math.min(Number(limit) || 20, 100)))
    const threads = new Map()
    for (const row of rows) {
      const parents = JSON.parse(row.parent_ids_json || '[]')
      const subject = String(row.subject || '').replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, '').trim().toLowerCase()
      const key = parents[0] || subject || row.message_id || row.doc_id
      const thread = threads.get(key) || { id: key, subject: row.subject, sourceName: row.source_name, messages: [] }
      thread.messages.push({
        docId: row.doc_id, title: row.title, relPath: row.rel_path, sender: row.sender,
        senderAddress: row.sender_address, recipients: row.recipients, sentAt: row.sent_at,
        messageId: row.message_id, body: row.body,
      })
      threads.set(key, thread)
    }
    return [...threads.values()].slice(0, Math.max(1, Math.min(Number(limit) || 20, 100)))
  }

  findMailDecision({ query = '', sourceId = '' } = {}) {
    const threads = this.listMailThreads({ query, sourceId, limit: 40 })
    const patterns = /决定|决议|确认|批准|同意|通过|拒绝|不再|已定|approved|agreed|decided|rejected/i
    const candidates = []
    for (const thread of threads) {
      for (const message of thread.messages) {
        for (const sentence of String(message.body || '').split(/(?<=[。！？!?；;])|\r?\n/).map(item => item.trim()).filter(Boolean)) {
          if (patterns.test(sentence) && !/是否|能否|请确认|有没有|为什么/.test(sentence)) {
            candidates.push({ ...message, threadId: thread.id, sentence })
          }
        }
      }
    }
    candidates.sort((a, b) => (b.sentAt || 0) - (a.sentAt || 0))
    return candidates.slice(0, 10)
  }

  listDocumentTexts({ sourceId = '' } = {}) {
    const args = []
    const filter = sourceId ? 'WHERE d.source_id = ? AND s.enabled = 1' : 'WHERE s.enabled = 1'
    if (sourceId) args.push(sourceId)
    return this.db.prepare(`
      SELECT d.id, d.title, d.source_id, s.name AS source_name, MAX(mm.sent_at) AS sent_at, GROUP_CONCAT(c.text, '\n') AS body
      FROM documents d JOIN chunks c ON c.doc_id = d.id
      JOIN sources s ON s.id = d.source_id
      LEFT JOIN mail_messages mm ON mm.doc_id = d.id
      ${filter}
      GROUP BY d.id
      ORDER BY d.title ASC
    `).all(...args)
  }
}
