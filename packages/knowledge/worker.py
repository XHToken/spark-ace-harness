"""Local-only text index. One operation per worker, private stdin/stdout protocol."""
import base64
import errno
import hashlib
import io
import json
import os
import re
import secrets
import sqlite3
import sys
import time
import unicodedata
import zipfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from content import extract, html_text, mail_parts
import coremail_catalog
import library_notes
import daily
import periods
import mail_batches
import organize
import ranking
import exact_answers
import fee_rules
import mail_answers
from mail_sources import children, discover, local, unpack_mail, SKIP_DIRS

FORMATS = {'.sql', '.pptx', '.html', '.htm', '.txt', '.md', '.csv', '.pdf', '.docx', '.xlsx', '.eml'}
MAX_FILES, MAX_BYTES, MAX_CHARS = 2000, 24 << 20, 500_000


def guard(event, args):
    if event in ('socket.connect', 'socket.getaddrinfo', 'subprocess.Popen', 'os.system'):
        raise PermissionError('offline')


def linked(path):
    return path.is_symlink() or getattr(path, 'is_junction', lambda: False)() or (
        getattr(path.lstat(), 'st_file_attributes', 0) & 1024)


def check_root(folder, data):
    if not folder.is_absolute() or str(folder).startswith('\\\\') or folder == Path(folder.anchor):
        raise ValueError('folder')
    if not local(folder) or not folder.is_dir() or any(linked(p) for p in (folder, *folder.parents)):
        raise ValueError('folder')
    root = folder.resolve(strict=True)
    if root == Path.home().resolve() or root.is_relative_to(data) or data.is_relative_to(root):
        raise ValueError('folder')
    return root


def parse(path, raw, stats):
    suffix = path.suffix.lower()
    if suffix in ('.docx', '.xlsx', '.pptx'):
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            if sum(i.file_size for i in archive.infolist()) > 80 << 20:
                raise ValueError('archive')
    if suffix == '.pdf':
        from pypdf import PdfReader
        for i, page in enumerate(PdfReader(io.BytesIO(raw)).pages, 1):
            yield f'p.{i}', page.extract_text()
    elif suffix == '.pptx':
        from pptx import Presentation
        from pptx.enum.shapes import MSO_SHAPE_TYPE
        def texts(shapes):
            for shape in shapes:
                if shape.shape_type == MSO_SHAPE_TYPE.GROUP:
                    yield from texts(shape.shapes)
                elif shape.has_table:
                    for row in shape.table.rows:
                        yield ' | '.join(cell.text for cell in row.cells)
                elif shape.has_text_frame:
                    yield shape.text
        for n, slide in enumerate(Presentation(io.BytesIO(raw)).slides, 1):
            yield f'幻灯片 {n}', '\n'.join(texts(slide.shapes))
    elif suffix == '.docx':
        from docx import Document
        doc = Document(io.BytesIO(raw))
        for i, paragraph in enumerate(doc.paragraphs, 1):
            yield f'¶{i}', paragraph.text
        for i, table in enumerate(doc.tables, 1):
            for j, row in enumerate(table.rows, 1):
                yield f'T{i} · R{j}', ' | '.join(cell.text for cell in row.cells)
    elif suffix == '.xlsx':
        from openpyxl import load_workbook
        workbook = load_workbook(io.BytesIO(raw), read_only=True, data_only=True, keep_links=False)
        for sheet in workbook:
            if (sheet.max_column or 0) > 1024:
                raise ValueError('width')
            for i, row in enumerate(sheet.values, 1):
                if i > 50000:
                    raise ValueError('rows')
                yield f'{sheet.title} · R{i}', ' | '.join(str(v) if v is not None else '' for v in row).strip(' |')
        workbook.close()
    elif suffix == '.eml':
        yield from mail_parts(raw, parse, FORMATS, stats)
    elif suffix in ('.html', '.htm'):
        yield 'HTML', html_text(raw.decode('utf-8-sig'))
    else:
        yield 'UTF-8', raw.decode('utf-8-sig')


def tokens(text):
    normalized = unicodedata.normalize('NFKC', text).lower()
    for match in re.findall(r'[\u3400-\u9fff]+|[^\W_\u3400-\u9fff]+', normalized.replace('_', ' ')):
        if len(match) > 1 and '\u3400' <= match[0] <= '\u9fff':
            yield from (match[i:i+2] for i in range(len(match)-1))
        else:
            yield match[:64]


def chunks(path, root, stats):
    if path.stat().st_size > MAX_BYTES or path.stat().st_nlink > 1 or path.resolve(strict=True) != path:
        raise ValueError('file')
    with path.open('rb') as stream:
        raw = stream.read(MAX_BYTES + 1)
    if len(raw) > MAX_BYTES:
        raise ValueError('size')
    if path.suffix.lower() == '.data':
        raw = unpack_mail(raw)
        parser_path = path.with_suffix('.eml')
    else:
        parser_path = path
    yield from split_rows(str(path.relative_to(root)), parser_path, raw, stats)


def split_rows(title, path, raw, stats):
    size = 0
    for location, text in parse(path, raw, stats):
        text = re.sub(r'[\x00-\x08\x0b-\x1f]', ' ', text).strip()
        if not text:
            continue
        size += len(text)
        if size > MAX_CHARS:
            raise ValueError('size')
        for offset in range(0, len(text), 850):
            part = text[offset:offset + 950]
            yield (secrets.token_hex(16), title, f'{location} +{offset}', part,
                   ' '.join(tokens(path.stem + ' ' + location + ' ' + part)))
            if offset + 950 >= len(text):
                break


def save_blocks(db, key, rows):
    # Derive a local digest while parsing, without a model call or a second copy of the whole file.
    first = last = None
    for row in rows:
        ref, _, _, body, _ = row
        blockrow = db.execute('INSERT INTO parts VALUES(?,?,?,?,?,?)', (key, *row)).lastrowid
        first = first or blockrow
        last = blockrow
        cards = extract([{'body': body}])
        if not cards:
            continue
        useful = [c for c in cards if c['kind'] != '摘录'] or cards[:1]
        db.execute('INSERT INTO findings VALUES(?,?,?,?,?)',
                   (key, ref, int(useful[0]['kind'] == '摘录'), json.dumps(useful, ensure_ascii=False), blockrow))


    return first,last


def review(db, key, offset):
    records = db.execute('''
        SELECT f.name,p.ref,p.title,p.location,p.body,d.cards FROM findings d
        JOIN folders f ON d.folder=f.id JOIN parts p ON p.rowid=d.blockrow AND p.ref=d.ref AND p.folder=d.folder
        WHERE f.enabled=1 AND d.folder=? ORDER BY d.generic,d.rowid LIMIT 17 OFFSET ?
    ''', (key, offset)).fetchall()
    hits, cards = [], []
    for n, row in enumerate(records[:16], 1):
        hit = dict(row)
        for card in json.loads(hit.pop('cards')):
            cards.append({**card, 'ref':n})
        hits.append(hit)
    return dict(hits=hits, cards=cards, next=offset+16 if len(records)>16 else None)


def preview_folder(folder, data):
    """Count candidate filenames without reading any document or touching the index."""
    root = check_root(folder, data)
    names = []
    count = 0
    for here, dirs, files in os.walk(root):
        base = Path(here)
        dirs[:] = [d for d in sorted(dirs) if not d.startswith(('.', '$')) and
                   d not in ('node_modules', '__pycache__') and not linked(base / d)]
        for name in sorted(files):
            path = base / name
            if name.startswith(('.', '~', '$')) or path.suffix.lower() not in FORMATS - {'.eml'}:
                continue
            if linked(path) or not path.is_file():
                continue
            count += 1
            if len(names) < 5:
                names.append(str(path.relative_to(root)))
            if count > MAX_FILES:
                break
        if count > MAX_FILES:
            break
    return dict(name=root.name, count=count, names=names, limited=count > MAX_FILES)


def report(kind, processed, total):
    if not getattr(report, 'enabled', False):
        return
    now = time.monotonic()
    if processed not in (0, total) and now - getattr(report, 'last', 0) < 0.15:
        return
    report.last = now
    print(json.dumps(dict(progress=dict(kind=kind, processed=processed, total=total))), flush=True)


def index(db, folder, data, kind='documents', client='', recursive=True):
    if kind not in ('documents', 'mail'):
        raise ValueError('source kind')
    root = check_root(folder, data)
    def abort(error):
        raise error
    accepted = FORMATS - {'.eml'} if kind == 'documents' else (
        {'.eml', '.data'} if client == 'coremail' else {'.eml'})
    paths = []
    for here, dirs, files in os.walk(root, onerror=abort):
        if not recursive:
            dirs.clear()
        elif kind == 'mail':
            dirs[:] = [d for d in dirs if d.lower() not in SKIP_DIRS and not d.startswith('~')]
        base = Path(here)
        dirs[:] = [d for d in sorted(dirs) if not d.startswith(('.', '$')) and
                   d not in ('node_modules', '__pycache__') and not linked(base / d)]
        for name in sorted(files):
            path = base / name
            if name.startswith(('.', '~', '$')) or path.suffix.lower() not in accepted:
                continue
            if kind != 'mail' and len(paths) >= MAX_FILES:
                raise ValueError('limit')
            paths.append((root,path))
    name = root.name
    if kind == 'mail' and root.parent.name:
        name = f'{root.parent.name} / {root.name}'
    save_index(db, str(root), name, paths, kind, client, recursive)


def index_logical(db, scope, data):
    account,version,name,paths = coremail_catalog.resolve_scope(scope, data, check_root, linked)
    identity = 'coremail:' + hashlib.sha256(os.path.normcase(str(account)).encode()).hexdigest() + ':' + str(scope['fid'])
    # Direct and recursive selections of the same logical folder share a source identity.
    key = save_index(db, identity, name, paths, 'mail', 'coremail', scope['recursive'], allow_empty=True)
    if coremail_catalog.stamps(account, linked) != version:
        raise ValueError('mail catalog changed')
    db.execute('INSERT OR REPLACE INTO logical_mail VALUES(?,?)', (key, json.dumps(scope)))


# Bump the parser signature when fragment semantics change.
def fingerprint(path):
    info = path.stat()
    if linked(path) or not path.is_file() or info.st_nlink > 1 or path.resolve(strict=True) != path:
        raise ValueError('link')
    attrs = ['r3' if path.suffix.lower() in ('.data','.eml') else 'r2', str(path), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]
    return hashlib.sha256(json.dumps(attrs).encode()).hexdigest()


def drop_file(db, key, title, item):
    args = (item['first_row'],item['last_row'],key,title)
    db.execute('DELETE FROM findings WHERE folder=? AND blockrow BETWEEN ? AND ?', (key,*args[:2]))
    db.execute('DELETE FROM parts WHERE rowid BETWEEN ? AND ? AND folder=? AND title=?', args)
    db.execute('DELETE FROM kb_files WHERE folder=? AND title=?',(key,title))
    db.execute('DELETE FROM mail_headers WHERE folder=? AND title=?',(key,title))


def save_index(db, identity, name, paths, kind, client, recursive, allow_empty=False):
    row = db.execute('SELECT id FROM folders WHERE path=? AND kind=?', (identity, kind)).fetchone()
    key = row[0] if row else secrets.token_hex(12)
    db.execute('INSERT OR IGNORE INTO kb_refresh(folder,reused) VALUES(?,0)',(key,))
    previous = {r['title']:r for r in db.execute('SELECT * FROM kb_files WHERE folder=?',(key,))}
    staged = kind=='mail' and mail_batches.prepare(db,identity,paths,previous,fingerprint,chunks,report)
    if staged:
        db.execute('BEGIN IMMEDIATE')
    if not previous:
        db.execute('DELETE FROM mail_headers WHERE folder=?',(key,))
        db.execute('DELETE FROM parts WHERE folder=?', (key,))
        db.execute('DELETE FROM findings WHERE folder=?', (key,))
    done = skipped = reused = 0
    totals = dict(attachments=0, failed=0)
    initial=len(paths) if staged else 0
    def progress():
        report(kind,initial+done+skipped,initial+len(paths))
    progress()
    for base,path,title in mail_batches.named(paths):
        prior = previous.pop(title,None)
        try:
            signature = fingerprint(path)
            if prior and prior['signature'] == signature and not prior['failed'] and not prior['empty']:
                done += 1
                reused += 1
                for field in totals:
                    totals[field] += prior[field]
                progress()
                continue
            cached = mail_batches.staged(db,identity,title,signature) if staged else None
            if cached:
                stats,rows=cached
            else:
                stats = dict(attachments=0, failed=0, empty=0)
                rows = list(chunks(path, base, stats))
            if not rows or fingerprint(path) != signature:
                raise ValueError('empty or changed')
        except Exception:
            if prior:
                drop_file(db,key,title,prior)
            skipped += 1
            progress()
            continue
        if prior:
            drop_file(db,key,title,prior)
        rows = [(r[0],title,*r[2:]) for r in rows]
        first,last = save_blocks(db,key,rows)
        mail_batches.record(db,key,title,stats)
        db.execute('INSERT INTO kb_files VALUES(?,?,?,?,?,?,?,?,?)',
                   (key,title,signature,first,last,stats.get('sent'),stats['attachments'],stats['failed'],stats['empty']))
        done += 1
        for field in totals:
            totals[field] += stats[field]
        progress()
    if kind=='mail':
        db.execute('DELETE FROM mail_stage WHERE identity=?',(identity,))
    for title,prior in previous.items():
        drop_file(db,key,title,prior)
    db.execute('UPDATE kb_refresh SET reused=? WHERE folder=?',(reused,key))
    if kind == 'mail' and not done and (paths or not allow_empty):
        raise ValueError('no supported mail')
    db.execute('INSERT OR REPLACE INTO folders VALUES(?,?,?,?,?,?,?,?,?,?)',
               (key, identity, name, done, skipped, 1, int(time.time()), kind, client, int(recursive)))
    db.execute('INSERT OR REPLACE INTO extras VALUES(?,?,?,?)',
               (key, '', totals['attachments'], totals['failed']))
    if not reused or reused != done or previous or skipped:
        library_notes.sync(db,key)
    return key


def online(db, params):
    url = params['url']
    previous = db.execute('SELECT id FROM extras WHERE url=?', (url,)).fetchone()
    key = previous[0] if previous else secrets.token_hex(12)
    raw = base64.b64decode(params['content'], validate=True)
    rows = list(split_rows(url, Path(params['name']), raw, {}))
    if not rows or len(raw) > MAX_BYTES:
        raise ValueError('empty link')
    db.execute('DELETE FROM parts WHERE folder=?', (key,))
    db.execute('DELETE FROM findings WHERE folder=?', (key,))
    save_blocks(db, key, rows)
    db.execute('INSERT OR REPLACE INTO folders VALUES(?,?,?,?,?,?,?,?,?,?)',
               (key, url, params['host'], 1, 0, 1, int(time.time()), 'online', '', 0))
    db.execute('INSERT OR REPLACE INTO web_modes VALUES(?,?,?)',(key,int(params.get('browser',False)),int(params.get('partial',False))))
    db.execute('INSERT OR REPLACE INTO extras VALUES(?,?,0,0)', (key, url))
    library_notes.sync(db,key)


def migrate_sources(db):
    """Split pre-category indexes by the stored relative filename, never reopen files."""
    if any(row['name'] == 'kind' for row in db.execute('PRAGMA table_info(folders)')):
        return
    db.execute('BEGIN IMMEDIATE')
    if any(row['name'] == 'kind' for row in db.execute('PRAGMA table_info(folders)')):
        return
    db.execute('ALTER TABLE folders RENAME TO legacy_sources')
    db.execute("""CREATE TABLE folders(id TEXT PRIMARY KEY,path TEXT,name TEXT,
        files INTEGER,skipped INTEGER,enabled INTEGER,updated INTEGER,kind TEXT,
        client TEXT,recursive INTEGER,UNIQUE(path,kind))""")
    for src in db.execute('SELECT * FROM legacy_sources').fetchall():
        key = src['id']
        online_row = db.execute('SELECT url FROM extras WHERE id=?', (key,)).fetchone()
        kind = 'online' if online_row and online_row['url'] else 'documents'
        if kind == 'documents':
            count = db.execute("""SELECT count(DISTINCT title) FROM parts
                WHERE folder=? AND lower(substr(title,-4))='.eml'""", (key,)).fetchone()[0]
            if count and count >= src['files']:
                kind = 'mail'
            elif count:
                mail = secrets.token_hex(12)
                db.execute("""INSERT INTO folders VALUES(?,?,?,?,?,?,?,?,?,?)""",
                           (mail,src['path'],src['name'],count,0,src['enabled'],src['updated'],'mail','eml',1))
                db.execute("""UPDATE parts SET folder=? WHERE folder=? AND lower(substr(title,-4))='.eml'""",
                           (mail,key))
                db.execute('UPDATE findings SET folder=? WHERE folder=? AND ref IN (SELECT ref FROM parts WHERE folder=?)',
                           (mail,key,mail))
                db.execute('UPDATE extras SET id=? WHERE id=?', (mail,key))
                db.execute('UPDATE legacy_sources SET files=files-? WHERE id=?', (count,key))
        db.execute('INSERT INTO folders SELECT *,?,?,? FROM legacy_sources WHERE id=?',
                   (kind, 'eml' if kind == 'mail' else '', int(kind != 'online'), key))
    db.execute('DROP TABLE legacy_sources')


def execute(db, data, op, params):
    db.row_factory = sqlite3.Row
    db.executescript("""
        PRAGMA secure_delete=ON;
        PRAGMA temp_store=MEMORY;
        CREATE TABLE IF NOT EXISTS folders(id TEXT PRIMARY KEY,path TEXT UNIQUE,name TEXT,
            files INTEGER,skipped INTEGER,enabled INTEGER,updated INTEGER);
        CREATE TABLE IF NOT EXISTS findings(folder TEXT,ref TEXT PRIMARY KEY,generic INTEGER,cards TEXT,blockrow INTEGER);
        CREATE INDEX IF NOT EXISTS findings_by_folder ON findings(folder,generic);
        CREATE TABLE IF NOT EXISTS kb_files(folder TEXT,title TEXT,signature TEXT,first_row INTEGER,
            last_row INTEGER,sent INTEGER,attachments INTEGER,failed INTEGER,empty INTEGER,PRIMARY KEY(folder,title));
        CREATE TABLE IF NOT EXISTS kb_refresh(folder TEXT PRIMARY KEY,reused INTEGER);
        CREATE TABLE IF NOT EXISTS logical_mail(id TEXT PRIMARY KEY, scope TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS extras(id TEXT PRIMARY KEY,url TEXT,attachments INTEGER,failed INTEGER);
        CREATE VIRTUAL TABLE IF NOT EXISTS parts USING fts5(
            folder UNINDEXED,ref UNINDEXED,title UNINDEXED,location UNINDEXED,body UNINDEXED,terms);
    """)
    library_notes.install(db)
    mail_batches.install(db)
    migrate_sources(db)
    if op == 'prepareNotes':
        library_notes.backfill(db)
        return True
    key = params.get('id')
    if op in ('threads','aliases','alias','automatic'):
        return organize.dispatch(db,op,params)
    if op == 'review':
        return review(db, key, params['offset'])
    if op == 'export':
        from office import export
        return export(params)
    if op == 'digest':
        return extract(params['hits'])
    if op == 'chatEvidence':
        refs = params['refs']
        marks = ','.join('?' for _ in refs)
        rows = db.execute(f'''
            SELECT f.name,p.ref,p.title,p.location,p.body FROM parts p JOIN folders f ON p.folder=f.id
            WHERE f.enabled=1 AND (?='' OR f.id=?) AND p.ref IN ({marks})
        ''',(key,key,*refs))
        by_ref = {r['ref']:dict(r) for r in rows}
        return [by_ref[ref] for ref in refs if ref in by_ref]
    if op == 'current':
        refs = params['refs']
        marks = ','.join('?' for _ in refs)
        found = db.execute(f'''
            SELECT count(*) FROM parts p JOIN folders f ON p.folder=f.id
            WHERE f.enabled=1 AND (?='' OR f.id=?) AND p.ref IN ({marks})
        ''', (key, key, *refs)).fetchone()[0]
        return bool(refs) and found == len(refs)
    if op == 'periodEvidence':
        ref = params['ref']
        hit = db.execute('''SELECT f.name,p.ref,p.title,p.location,p.body FROM parts p
            JOIN folders f ON f.id=p.folder WHERE f.enabled=1 AND p.ref=? AND (?='' OR p.folder=?)''',
            (ref,key or '',key or '')).fetchone()
        return dict(hit) if hit else None
    if op in ('period','periodExport'):
        result = periods.lookup(db, params['query'], key)
        if op == 'period':
            return result
        table = (result or {}).get('table')
        if not table or table['revision'] != params['revision']:
            return None
        from period_office import export
        return export(result, params['format'])
    if op == 'search':
        query = params['query'].strip()
        if params.get('daily') and len(query) <= 400:
            answer = periods.lookup(db,query,key) or daily.lookup(db, query, key)
            if answer is not None:
                return answer
        intent=organize.interpret(db,query,key or '')
        if intent.get('clarification'):
            return intent if params.get('daily') else []
        if params.get('daily'):
            decision=organize.decisions(db,key or '',intent['query'],intent['author'])
            if decision:
                return decision
        general = params.get('daily') and not intent['author']
        if general:
            local = (exact_answers.locate(db,query,key or '') or
                     mail_answers.timeline(db,query,key or ''))
            if local:
                return local
        hits = ranking.search(db, intent['query'], key or '', 16 if params.get('task') else 8, tokens, intent['author'])
        if general and hits:
            return (exact_answers.sql_example(db,query,hits) or exact_answers.lookup_rows(query,hits)
                    or exact_answers.links(query,hits) or exact_answers.dated_summary(query,hits)
                    or fee_rules.resolve(query,hits)
                    or mail_answers.request_fields(query,hits) or mail_answers.identifiers(query,hits) or hits)
        return hits
    if op == 'online':
        online(db, params)
    elif op == 'add':
        index(db, Path(params['path']), data)
    elif op == 'mail':
        for selected in params['selections']:
            if selected.get('logical'):
                index_logical(db, selected['scope'], data)
            else:
                index(db, Path(selected['path']), data, 'mail', selected['client'], selected['recursive'])
    elif op == 'refresh':
        src = db.execute('SELECT * FROM folders WHERE id=? AND enabled=1', (key,)).fetchone()
        scope = db.execute('SELECT scope FROM logical_mail WHERE id=?', (key,)).fetchone()
        if scope and src:
            index_logical(db, json.loads(scope['scope']), data)
        else:
            index(db, Path(src['path']), data, src['kind'], src['client'], bool(src['recursive']))
    elif op == 'toggle':
        db.execute('UPDATE folders SET enabled=1-enabled WHERE id=?', (key,))
    elif op == 'remove':
        db.execute('DELETE FROM mail_stage WHERE identity IN (SELECT path FROM folders WHERE id=?)',(key,))
        db.execute('DELETE FROM mail_headers WHERE folder=?',(key,))
        db.execute('DELETE FROM web_modes WHERE folder=?',(key,))
        library_notes.sync(db,key,remove=True)
        db.execute('DELETE FROM kb_files WHERE folder=?',(key,))
        db.execute('DELETE FROM kb_refresh WHERE folder=?',(key,))
        db.execute('DELETE FROM findings WHERE folder=?', (key,))
        db.execute('DELETE FROM logical_mail WHERE id=?', (key,))
        db.execute('DELETE FROM extras WHERE id=?', (key,))
        db.execute('DELETE FROM parts WHERE folder=?', (key,))
        db.execute('DELETE FROM folders WHERE id=?', (key,))
        db.execute("INSERT INTO parts(parts) VALUES('optimize')")
    elif op != 'list':
        raise ValueError('operation')
    return [dict(r) for r in db.execute("""
        SELECT f.id,name,files,skipped,enabled,updated,kind,client,recursive,url,attachments,failed,
            (SELECT browser FROM web_modes WHERE folder=f.id) AS browser,
            (SELECT partial FROM web_modes WHERE folder=f.id) AS partial,
            coalesce((SELECT reused FROM kb_refresh WHERE folder=f.id),0) AS reused,
            (SELECT count(*) FROM kb_files WHERE folder=f.id AND empty=1) AS emptyBodies,
            EXISTS(SELECT 1 FROM logical_mail l WHERE l.id=f.id) AS logical,
            (SELECT count(*) FROM findings d WHERE d.folder=f.id) AS indexedBlocks FROM folders f
        LEFT JOIN extras e ON f.id=e.id ORDER BY updated DESC
    """)]


def failure_code(exc):
    # Only stable, allowlisted codes leave the worker. Never forward exception
    # text, which may include account names, local paths or message fragments.
    if isinstance(exc, sqlite3.Error):
        code = (getattr(exc, 'sqlite_errorcode', 0) or 0) & 255
        if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            return 'DB_BUSY'
        if code == sqlite3.SQLITE_FULL:
            return 'DISK_FULL'
        if code in (sqlite3.SQLITE_READONLY, sqlite3.SQLITE_PERM):
            return 'ACCESS'
        if code in (sqlite3.SQLITE_NOTADB, sqlite3.SQLITE_CORRUPT):
            return 'DB_FORMAT'
        return 'DB_READ'
    if isinstance(exc, OSError):
        if getattr(exc, 'winerror', None) in (32, 33):
            return 'FILE_BUSY'
        if exc.errno == errno.ENOSPC:
            return 'DISK_FULL'
        if isinstance(exc, PermissionError):
            return 'ACCESS'
        if isinstance(exc, FileNotFoundError):
            return 'MISSING'
        return 'IO'
    if isinstance(exc, ImportError):
        return 'DEPENDENCY'
    if isinstance(exc, ValueError):
        return {
            'folder':'ROOT', 'limit':'TOO_MANY', 'no supported mail':'MAIL_EMPTY',
            'metadata missing':'METADATA_MISSING', 'unsafe metadata':'METADATA_UNSAFE',
            'client updating -wal':'COREMAIL_WAL', 'client updating -journal':'COREMAIL_JOURNAL',
            'oversized catalog':'CATALOG_SIZE', 'mail store too large':'MAIL_LIMIT',
            'invalid folder catalog':'CATALOG_INVALID', 'empty folder catalog':'CATALOG_EMPTY',
            'catalog changed':'CATALOG_CHANGED', 'mail catalog changed':'MAIL_CHANGED',
            'storage changed':'STORAGE_CHANGED', 'folder no longer available':'FOLDER_GONE',
            'reader':'READER_CONFIG', 'reader missing':'READER_MISSING',
            'reader changed':'READER_CHANGED', 'wrong reader':'READER_CONFIG',
            'empty link':'WEB_EMPTY',
        }.get(str(exc), 'UNKNOWN')
    return 'UNKNOWN'


def main():
    sys.addaudithook(guard)
    os.umask(0o077)
    request = json.loads(sys.stdin.buffer.read())
    report.enabled = request.get('progress', False)
    data = Path(request['data']).resolve()
    if request['op'] == 'readonly':
        from readonly import call
        print(json.dumps(call(data,**request['params']),ensure_ascii=True))
        return
    if request['op'] == 'previewFolder':
        print(json.dumps(preview_folder(Path(request['params']['path']), data), ensure_ascii=True))
        return
    if request['op'] == 'mailChildren':
        params = request['params']
        result = children(params['folder'], data, check_root, linked, params['offset'])
        print(json.dumps(result, ensure_ascii=True))
        return
    if request['op'] == 'discover':
        params = request['params']
        result = discover(params['client'], params.get('hint'), data, check_root, linked,
                          logical=params.get('folderProtocol') == 1)
        result['folderProtocol'] = params.get('folderProtocol', 0)
        print(json.dumps(result, ensure_ascii=True))
        return
    try:
        database_request(data, request)
    except Exception as exc:
        if request['op'] not in ('refresh', 'mail', 'add', 'online'):
            raise
        print(json.dumps({'kbError': failure_code(exc)}))
        raise SystemExit(1) from None


def database_request(data, request):
    data.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = sqlite3.connect(data / 'index.sqlite', timeout=10)
    try:
        with db:
            result = execute(db, data, request['op'], request['params'])
        print(json.dumps(result, ensure_ascii=True))
    finally:
        db.close()


if __name__ == '__main__':
    main()
