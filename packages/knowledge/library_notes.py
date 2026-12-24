"""Stable document identities and revision-aware note storage shared by both runtimes."""
import hashlib
import json


def install(db):
    db.executescript("""
        CREATE TABLE IF NOT EXISTS kb_documents(
            id TEXT PRIMARY KEY,folder TEXT NOT NULL,title TEXT NOT NULL,label TEXT NOT NULL,
            digest TEXT NOT NULL,first_row INTEGER,last_row INTEGER,chars INTEGER,blocks INTEGER);
        CREATE INDEX IF NOT EXISTS kb_folder_documents ON kb_documents(folder);
        CREATE TABLE IF NOT EXISTS kb_notes(
            doc TEXT PRIMARY KEY,digest TEXT,provider TEXT,model TEXT,updated INTEGER,content TEXT);
        CREATE TABLE IF NOT EXISTS kb_topics(
            id TEXT PRIMARY KEY,name TEXT NOT NULL,version INTEGER,provider TEXT,model TEXT,
            updated INTEGER,content TEXT);
        CREATE TABLE IF NOT EXISTS kb_members(
            topic TEXT,doc TEXT,ordinal INTEGER,PRIMARY KEY(topic,doc));
        CREATE INDEX IF NOT EXISTS kb_members_by_doc ON kb_members(doc);
        CREATE TABLE IF NOT EXISTS kb_manifest(folder TEXT PRIMARY KEY);
    """)


def invalidate(db, doc):
    db.execute('DELETE FROM kb_notes WHERE doc=?', (doc,))
    db.execute('UPDATE kb_topics SET content=NULL WHERE id IN (SELECT topic FROM kb_members WHERE doc=?)', (doc,))


def forget(db, doc):
    invalidate(db, doc)
    db.execute('DELETE FROM kb_members WHERE doc=?', (doc,))
    db.execute('DELETE FROM kb_documents WHERE id=?', (doc,))


def sync(db, folder, remove=False):
    old = dict(db.execute('SELECT id,digest FROM kb_documents WHERE folder=?', (folder,)))
    grouped = {}
    if not remove:
        for rowid,title,position,body in db.execute(
                'SELECT rowid,title,location,body FROM parts WHERE folder=? ORDER BY rowid', (folder,)):
            if title not in grouped:
                label = title
                if position.startswith('EML'):
                    label = body.splitlines()[0][:120] or title
                grouped[title] = [hashlib.sha256(),rowid,rowid,0,0,label]
            group = grouped[title]
            group[0].update(json.dumps([position,body],ensure_ascii=False).encode())
            group[2] = rowid
            group[3] += len(body)
            group[4] += 1
    for title,(hasher,first,last,chars,count,label) in grouped.items():
        uid = hashlib.sha256((folder + '\0' + title).encode()).hexdigest()
        digest = hasher.hexdigest()
        if old.pop(uid, digest) != digest:
            invalidate(db, uid)
        db.execute('INSERT OR REPLACE INTO kb_documents VALUES(?,?,?,?,?,?,?,?,?)',
                   (uid,folder,title,label,digest,first,last,chars,count))
    for uid in old:
        forget(db, uid)
    if old:
        db.execute('DELETE FROM kb_topics WHERE NOT EXISTS (SELECT 1 FROM kb_members WHERE topic=kb_topics.id)')
    if remove:
        db.execute('DELETE FROM kb_manifest WHERE folder=?',(folder,))
    else:
        db.execute('INSERT OR IGNORE INTO kb_manifest VALUES(?)',(folder,))


def backfill(db):
    # Upgrade prior databases on the first visit to the notes view. Never contact a model here.
    folders = db.execute('SELECT id FROM folders WHERE enabled=1 AND id NOT IN (SELECT folder FROM kb_manifest)').fetchall()
    for folder, in folders:
        sync(db,folder)


def evidence(db, folder, query, limit):
    """An exact topic, tag or summary phrase may point to evidence. Never cite generated text."""
    phrase = query.strip().casefold()
    if len(phrase) < 2:
        return []
    matches = set()
    for title, doc in db.execute("""
        SELECT t.name,m.doc FROM kb_topics t JOIN kb_members m ON t.id=m.topic
        WHERE t.content IS NOT NULL AND NOT EXISTS(
            SELECT 1 FROM kb_members x JOIN kb_documents k ON k.id=x.doc
            JOIN folders f ON f.id=k.folder WHERE x.topic=t.id AND f.enabled=0)
    """):
        if title.casefold() in phrase or phrase in title.casefold():
            matches.add(doc)
    output = []
    for row in db.execute("""
        SELECT d.id,d.first_row,d.last_row,d.folder,d.title,n.content,f.name
        FROM kb_notes n JOIN kb_documents d ON n.doc=d.id AND d.digest=n.digest
        JOIN folders f ON f.id=d.folder AND f.enabled=1
        WHERE (?='' OR d.folder=?) ORDER BY n.updated DESC
    """, (folder,folder)):
        note = json.loads(row['content'])
        related = row['id'] in matches or phrase in note['summary'].casefold() or any(
            len(tag) >= 2 and tag.casefold() in phrase for tag in note['tags'])
        fact = next((f for f in note['facts'] if phrase in f['text'].casefold()), None)
        if not fact and not related:
            continue
        fact = fact or note['facts'][0]
        source = db.execute("""
            SELECT ref,location,body FROM parts WHERE rowid BETWEEN ? AND ? AND folder=? AND title=?
            ORDER BY rowid LIMIT 1 OFFSET ?
        """, (row['first_row'],row['last_row'],row['folder'],row['title'],fact['ref']-1)).fetchone()
        if source:
            output.append(dict(source, name=row['name'], title=row['title'], via='notes'))
        if len(output) == limit:
            break
    return output
