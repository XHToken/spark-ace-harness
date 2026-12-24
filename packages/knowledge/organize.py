"""Scoped, deterministic mail conversations, user-defined names and live topic pages."""
import hashlib
import json
import re
from collections import defaultdict
from datetime import datetime
from email.utils import parseaddr

PREFIX = re.compile(r'^\s*(?:(?:回复|答复|转发|re|fw|fwd)(?:\[\d+\])?\s*[:：]\s*)+',re.I)
DECISION = re.compile(r'最终(?:确认|确定|决定|以)|已(?:批准|确认|决定)|同意(?:按|采用|执行)|确定(?:为|采用)|以.{1,60}为准|决定(?:按|采用|取消|改为|执行)|(?:approved|final decision)\b',re.I)
UNSURE = re.compile(r'尚未|未确认|待确认|暂定|拟定|建议|请确认|能否|是否|[?？]|撤销|作废|取消原|不再有效|not approved',re.I)
REVOKE = re.compile(r'撤销|作废|取消原|不再有效|推翻|废止|更正中')
DECISION_INTENT=re.compile('最终|最后确认|确定的|决策|拍板|结论|最后决定|最终方案|最终范围')
EMAILS = re.compile(r'[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}')


def alias(db,params):
    kind=params['kind']
    name=params['name'].strip()
    values=list(dict.fromkeys(a.strip() for a in params['aliases'] if a.strip()))
    if kind not in ('person','project') or not 1<=len(name)<=100 or len(values)>30 or any(len(s)>80 for s in values):
        raise ValueError('alias')
    if kind=='person':
        name=name.lower()
        if not EMAILS.fullmatch(name):
            raise ValueError('address')
    if params.get('remove'):
        db.execute('DELETE FROM kb_aliases WHERE kind=? AND name=?',(kind,name))
    else:
        db.execute('INSERT OR REPLACE INTO kb_aliases VALUES(?,?,?)',(kind,name,json.dumps(values)))
    return aliases(db)


def aliases(db):
    return [dict(kind=k,name=n,aliases=json.loads(v)) for k,n,v in
            db.execute('SELECT kind,name,aliases FROM kb_aliases ORDER BY kind,name')]


def people(db,scope):
    return db.execute("""SELECT DISTINCT sender,address FROM mail_headers h JOIN folders f ON f.id=h.folder
        WHERE enabled=1 AND address!='' AND (?='' OR folder=?)""",(scope,scope)).fetchall()


# Sender display names can also be products, teams or common words. Only
# narrow a general search when the question actually identifies a sender.
SENDER_BEFORE = re.compile(r'(?:发件人(?:是|为)?|来自|\bfrom|\bsender)\s*[:：]?\s*$')
SENDER_AFTER = re.compile(r'^\s*(?:(?:先生|女士|老师|同学|总)\s*)?(?:(?:的|发来(?:的)?|发给我(?:的)?|发(?:送|过)?的|寄来(?:的)?)\s*(?:所有|全部|最近的?)?\s*(?:邮件|来信|信件|邮箱消息)|发来|发送了|发过|发的|回复(?:了|的)|确认的|批准的)')
LATIN_WORD = re.compile(r'[a-z0-9_]')


def sender_mention(text,phrase,mail_view):
    if not phrase:
        return None
    start=text.find(phrase)
    while start>=0:
        end=start+len(phrase)
        left,right=text[:start],text[end:]
        embedded=((LATIN_WORD.match(phrase[0]) and LATIN_WORD.fullmatch(left[-1:])) or
                  (LATIN_WORD.match(phrase[-1]) and LATIN_WORD.match(right)))
        if not embedded and (mail_view or '@' in phrase or SENDER_BEFORE.search(left) or SENDER_AFTER.match(right)):
            return start,end
        start=text.find(phrase,start+1)
    return None


def interpret(db,query,scope,mail_view=False):
    names=defaultdict(set)
    projects=defaultdict(list)
    for sender,address in people(db,scope):
        names[address].add(address)
        if len(sender)>=2:
            names[sender.casefold()].add(address)
    for entry in aliases(db):
        if entry['kind']=='person':
            if entry['name'] in names:
                for phrase in entry['aliases']:
                    names[phrase.casefold()].add(entry['name'])
        else:
            for phrase in [entry['name'],*entry['aliases']]:
                projects[phrase.casefold()].append(entry)
    expanded=query
    author=''
    text=query.casefold()
    for phrase in sorted(names,key=len,reverse=True):
        mention=sender_mention(text,phrase,mail_view)
        if mention:
            matches=sorted(names[phrase])
            if len(matches)>1 and not any(m in text for m in matches):
                return dict(clarification=True,answer='“'+phrase+'”对应多人，请选择发件人。',choices=matches[:20],phrase=phrase,hits=[])
            author=next((m for m in matches if m in text),matches[0])
            start,end=mention
            expanded=expanded[:start]+' '+expanded[end:]
            break
    for phrase,entries in projects.items():
        if phrase in text:
            if len(entries)>1 and not any(a['name'].casefold() in text for a in entries):
                return dict(clarification=True,answer='项目别名有多个匹配，请选择项目。',choices=[a['name'] for a in entries],phrase=phrase,hits=[])
            for a in entries:
                if len(entries)==1 or a['name'].casefold() in text:
                    expanded+=' '+' '.join([a['name'],*a['aliases']])
    return dict(query=expanded,author=author)


def threads(db,scope='',query='',author=''):
    records=db.execute("""SELECT h.folder,h.title,h.subject,h.sender,h.address,h.message,h.parents,h.sent,
        substr(h.own,1,600) AS snippet, f.name, k.first_row
        FROM mail_headers h JOIN folders f ON f.id=h.folder JOIN kb_files k
        ON k.folder=h.folder AND k.title=h.title WHERE f.enabled=1 AND (?='' OR f.id=?) ORDER BY h.sent,h.title""",
        (scope,scope)).fetchall()
    parents={}
    def find(a):
        parents.setdefault(a,a)
        while parents[a]!=a:
            parents[a]=parents[parents[a]]
            a=parents[a]
        return a
    ids=[]
    for i,r in enumerate(records):
        refs=json.loads(r['parents'])
        key=r['message'] or 'row:'+str(i)
        ids.append(key)
        for ref in refs:
            parents[find(key)]=find(ref)
    # Only group subject-only replies if they have one unambiguous original in the same source.
    originals=defaultdict(set)
    for i,r in enumerate(records):
        if not PREFIX.match(r['subject']):
            originals[r['folder'],r['subject'].strip().casefold()].add(find(ids[i]))
    groups=defaultdict(list)
    for i,r in enumerate(records):
        key=find(ids[i])
        title=PREFIX.sub('',r['subject']).strip()
        if not json.loads(r['parents']) and PREFIX.match(r['subject']) and len(title)>=3:
            bases=originals[r['folder'],title.casefold()]
            if len(bases)==1:
                key=next(iter(bases))
        groups[key].append(r)
    terms={m[0] or m[1] for m in re.finditer(r'[a-z0-9_-]{2,}|(?=([一-鿿]{2}))',query.lower())}
    terms-=set('的最 最终 决策 要求 需求 确认 什么 是什 哪些 邮件 结论 多少 最后 怎么 终确 结果 事情'.split())
    result=[]
    for key,group in groups.items():
        if author and not any(r['address']==author for r in group):
            continue
        title=PREFIX.sub('',group[-1]['subject']).strip()
        score=sum(4 for word in terms if word in title.casefold())
        if terms:
            score+=max(sum(1 for word in terms if word in r['snippet'].casefold()) for r in group)
            if not score:continue
        result.append((score,group[-1]['sent'] or 0,hashlib.sha256((key+group[0]['title']).encode()).hexdigest(),title,group))
    return sorted(result,key=lambda x:(x[0],x[1]),reverse=True)


def thread_detail(db,group):
    entries=[]
    verdict=None
    seen=set()
    for r in group:
        if r['message'] and r['message'] in seen:continue
        seen.add(r['message'])
        content=db.execute('SELECT own FROM mail_headers WHERE folder=? AND title=?',(r['folder'],r['title'])).fetchone()[0]
        message=dict(sender=r['sender'] or r['address'],sent=datetime.fromtimestamp(r['sent']).isoformat(sep=' ',timespec='minutes') if r['sent'] else '',
                     text=content[:900],source=r['name'],title=r['title'],index=r['first_row'])
        entries.append(message)
        for line in re.split(r'(?<=[。！？；])|\n',content):
            if REVOKE.search(line):
                verdict=None
            if DECISION.search(line) and not UNSURE.search(line):
                verdict=dict(quote=line.strip()[:600],message=message)
    if any(not m['sent'] for m in entries):
        verdict=None
    return entries,verdict


def decisions(db,scope,query,author):
    # A request to write a conclusion is different from looking up a past decision.
    if re.search(r'汇报结论|分析结论|报告结论|(?:整理|撰写|写|生成|输出).{0,12}结论',query) and not re.search(r'拍板|最后确认|最终决定|最终确认',query):
        return None
    if not DECISION_INTENT.search(query):
        return None
    groups=threads(db,scope,query,author)
    if not groups:return None
    if len(groups)>1 and groups[0][0]==groups[1][0]:
        return dict(clarification=True,answer='命中多个讨论，请明确邮件主题。',hits=[],
                    choices=list(dict.fromkeys(g[3] for g in groups[:8])),phrase='')
    _,_,_,title,group=groups[0]
    entries,verdict=thread_detail(db,group)
    if not verdict:
        return dict(daily=True,answer='“'+title+'”未找到可确认的最终决定，请查看邮件线程。',hits=[])
    msg=verdict['message']
    if author and not any(r['first_row']==msg['index'] and r['address']==author for r in group):
        return dict(daily=True,answer='当前决定并非由所选发件人确认，请核对讨论线程。',hits=[])
    hit=db.execute("""SELECT f.name,p.title,p.location,p.ref,p.body FROM parts p JOIN folders f ON f.id=p.folder
      WHERE f.enabled=1 AND p.folder=(SELECT folder FROM parts WHERE rowid=?) AND p.title=?
      AND instr(p.body,?)>0 ORDER BY p.rowid LIMIT 1""",(msg['index'],msg['title'],verdict['quote'])).fetchone()
    if not hit:return None
    return dict(daily=True,decision=True,hits=[dict(hit)],answer=msg['sent']+' · '+msg['sender']+'：'+verdict['quote']+' [1]\n\n来自“'+title+'”的明确表态，请核对原文。')


def automatic(db,scope=''):
    docs=db.execute("""SELECT d.id,d.label,d.title,d.folder,f.name,n.content
      FROM kb_documents d JOIN folders f ON f.id=d.folder
      LEFT JOIN kb_notes n ON n.doc=d.id AND d.digest=n.digest WHERE f.enabled=1 AND (?='' OR f.id=?)""",(scope,scope))
    projects=[a for a in aliases(db) if a['kind']=='project']
    result={}
    for d in docs:
        note=json.loads(d['content']) if d['content'] else {}
        keys=[('folder',d['name'],d['folder'])]
        sub=d['title'].replace('\\','/').rsplit('/',1)
        if len(sub)==2 and '://' not in d['title']:
            keys.append(('folder',d['name']+' / '+sub[0],d['folder']+'/'+sub[0]))
        text=' '.join([d['name'],d['label'],d['title'],note.get('summary',''),*note.get('tags',[])]).casefold()
        for a in projects:
            if any(word.casefold() in text for word in [a['name'],*a['aliases']]):
                keys.append(('project',a['name'],a['name']))
        for tag in note.get('tags',[]):
            keys.append(('tag',tag,tag.casefold()))
        for kind,name,key in keys:
            k=(kind,key)
            item=result.setdefault(k,dict(kind=kind,name=name,count=0,ready=0,docs=[],examples=[]))
            item['count']+=1
            if len(item['examples'])<4:item['examples'].append(d['label'][:100])
            if note:
                item['ready']+=1
                if len(item['docs'])<50:item['docs'].append(d['id'])
    return sorted([v for v in result.values() if v['kind']!='tag' or v['count']>=2],
                  key=lambda item:(item['kind']!='project',-item['count']))[:150]


def dispatch(db,op,args):
    scope=args.get('id','') or ''
    if op=='alias':return alias(db,args)
    if op=='aliases':return aliases(db)
    if op=='automatic':return automatic(db)
    if op=='threads':
        query=args.get('query','')[:200]
        intent=interpret(db,query,scope,mail_view=True)
        if intent.get('clarification'):return intent
        groups=threads(db,scope,intent['query'],intent['author'])
        if args.get('thread'):
            for _,_,key,title,group in groups:
                if key==args['thread']:
                    entries,verdict=thread_detail(db,group)
                    offset=max(0,int(args.get('offset',0)))
                    return dict(title=title,count=len(entries),entries=entries[offset:offset+20],decision=verdict)
            raise ValueError('unknown thread')
        offset=max(0,int(args.get('offset',0)))
        return dict(total=len(groups),items=[dict(id=k,title=title,count=len(g)) for _,_,k,title,g in groups[offset:offset+30]])
    raise ValueError('unsupported operation')
