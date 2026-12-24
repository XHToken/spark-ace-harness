"""Private staging for re-runnable import batches. Staging rows are never searchable."""
import json
import time
import zlib

BATCH = 200


def install(db):
    db.executescript("""
    CREATE TABLE IF NOT EXISTS mail_stage(
        identity TEXT,title TEXT,signature TEXT,payload BLOB,created INTEGER,
        PRIMARY KEY(identity,title));
    CREATE TABLE IF NOT EXISTS mail_headers(
        folder TEXT,title TEXT,subject TEXT,sender TEXT,address TEXT,message TEXT,
        parents TEXT,sent INTEGER,own TEXT,PRIMARY KEY(folder,title));
    CREATE INDEX IF NOT EXISTS mail_by_sender ON mail_headers(sender);
    CREATE TABLE IF NOT EXISTS kb_aliases(kind TEXT,name TEXT,aliases TEXT,PRIMARY KEY(kind,name));
    CREATE TABLE IF NOT EXISTS web_modes(folder TEXT PRIMARY KEY,browser INTEGER,partial INTEGER);
    """)


def named(paths):
    from hashlib import sha256
    seen=set()
    for base,path in paths:
        title=str(path.relative_to(base))
        if title in seen:
            title=sha256(str(base).encode()).hexdigest()[:16]+'/'+title
        seen.add(title)
        yield base,path,title


def prepare(db,identity,paths,previous,fingerprint,chunks,report):
    """Commit bounded batches privately, then publish the whole selected scope atomically."""
    if len(paths)<=BATCH:
        return False
    db.execute('DELETE FROM mail_stage WHERE created<?',(int(time.time())-86400,))
    db.commit()
    for n,(base,path,title) in enumerate(named(paths),1):
        try:
            sig=fingerprint(path)
            old=previous.get(title)
            if old and old['signature']==sig and not old['failed'] and not old['empty']:
                continue
            if db.execute('SELECT 1 FROM mail_stage WHERE identity=? AND title=? AND signature=?',
                          (identity,title,sig)).fetchone():
                continue
            stats=dict(attachments=0,failed=0,empty=0)
            try:
                rows=list(chunks(path,base,stats))
            except Exception:
                continue
            if not rows or fingerprint(path)!=sig:
                continue
            data=json.dumps([stats,rows],ensure_ascii=False).encode()
            db.execute('INSERT OR REPLACE INTO mail_stage VALUES(?,?,?,?,?)',
                       (identity,title,sig,zlib.compress(data,1),int(time.time())))
        except (OSError,ValueError,KeyError,ImportError,UnicodeError):
            continue
        finally:
            if n%BATCH==0 or n==len(paths):
                db.commit()
            report('mail',n,len(paths)*2)
    return True


def staged(db,identity,title,sig):
    row=db.execute('SELECT payload FROM mail_stage WHERE identity=? AND title=? AND signature=?',
                   (identity,title,sig)).fetchone()
    if row:
        return json.loads(zlib.decompress(row[0]))


def record(db,key,title,stats):
    h=stats.get('header')
    if h:
        db.execute('INSERT OR REPLACE INTO mail_headers VALUES(?,?,?,?,?,?,?,?,?)',
                   (key,title,h['subject'],h['sender'],h['address'],h['message'],
                    json.dumps(h['parents']),stats.get('sent'),h['own']))
