"""Bounded lexical recall and evidence re-ranking. No external services."""
import re
import unicodedata
from collections import Counter
import library_notes

FILLER = re.compile(r'能不能|请帮我|帮我|给我|麻烦|我只想|请问|如何|怎么样|什么|哪些|多少|为何|为什么|能否|是否|顺便|一下|能直接|的话|了没|目前|应该|具体|里的|还有|分别|需要|是什么|怎么|进行|请提供|能提供')
ALIASES = (
    ('点赞','点踩','好评','差评','feedback','评价表','feedback_type'),
    ('收费','费用','计费','价格','付费标准','报价','付多少钱','要付'),
    ('账号','帐号','uid'), ('日活','活跃','uv'), ('激活','首次启动'),
    ('入口','网址','地址','链接'), ('升级','固件更新'),
    ('表名','数据表','表结构'), ('月度','月报'), ('首月','30天'),
)
GENERIC = {'问题','相关','分析','情况','业务','这里','现在','数据','统计','查询','能帮','进行','方面','要求','这个','的是','内容','资料','里面'}
QUOTE = re.compile(r'(?im)^\s*(?:[-—]{2,}\s*(?:原始邮件|原邮件|original message)|发件人[:：]|from:|>)')


def normalized(text):
    return unicodedata.normalize('NFKC',text).casefold()


def compared_terms(query):
    text=normalized(query)
    if not re.search(r'区别|差异|对比|异同|有何不同',text):
        return []
    clause=re.split(r'里的|中的|请问|比较|对比|[，。:：]',text)[-1]
    clause=re.split(r'有(?:什么|何|哪些|啥)?(?:区别|差异|不同|异同)|的(?:区别|差异|异同)|区别|差异|异同',clause)[0]
    terms=[s.strip() for s in re.split(r'和|与|、|以及|(?:\s+vs\.?\s+)',clause)]
    return terms if 2<=len(terms)<=4 and all(2<=len(t)<=30 for t in terms) else []


def phrases(query):
    text=FILLER.sub(' ',normalized(query))
    return [s for s in re.findall(r'[\u3400-\u9fff]{2,}|[a-z0-9_]{2,}',text) if s not in GENERIC]


def search(db,query,folder,limit,tokenize,author=""):
    if not query or len(query)>400:
        return []
    compare=compared_terms(query)
    hints=compare+phrases(query)
    primary=list(dict.fromkeys(w for s in hints for w in tokenize(s) if w not in GENERIC))[:48]
    if not primary:
        primary=list(dict.fromkeys(tokenize(query)))[:32]
    if not primary and not author:
        return []
    query_norm=normalized(query)
    groups=[g for g in ALIASES if any(word in query_norm for word in g)]
    expanded=list(dict.fromkeys(w for g in groups for s in g for w in tokenize(s) if w not in primary))[:32]
    codes=[s for s in hints if re.fullmatch(r'[a-z][a-z0-9_]{2,}',s) and s not in ('excel','word','docx','xlsx','sql','app')]
    candidates={}
    fusion=Counter()

    def recall(words,weight,cap,operator=' OR '):
        if not words:
            return
        match=operator.join('"'+w+'"' for w in words)
        hits=db.execute("""
            SELECT f.name,p.ref,p.title,p.location,p.body FROM parts p JOIN folders f ON p.folder=f.id
            WHERE parts MATCH ? AND f.enabled=1 AND (?='' OR f.id=?)
            AND (?='' OR EXISTS (SELECT 1 FROM mail_headers h WHERE h.folder=p.folder AND h.title=p.title AND h.address=?))
            ORDER BY rank,p.rowid LIMIT ?
        """,(match,folder,folder,author,author,cap))
        for pos,row in enumerate(hits,1):
            candidates.setdefault(row['ref'],dict(row))
            fusion[row['ref']]+=weight/(35+pos)

    for term in compare:
        recall(list(dict.fromkeys(tokenize(term)))[:12],1.5,60,' AND ')
    recall(primary,1,180)
    recall(expanded,0.55,80)
    if codes:
        recall(list(dict.fromkeys(w for c in codes for w in tokenize(c)))[:12],0.8,80)
    if 2<=len(primary)<=12:
        recall(primary,1,40,' AND ')
    if author and not re.sub(r'邮件|的|发来|来自|发件人|查找|发送|所有|全部|最近|[\s，。？?]+','',query):
        hits=db.execute("""SELECT f.name,p.ref,p.title,p.location,p.body FROM mail_headers h
          JOIN folders f ON f.id=h.folder JOIN kb_files k ON k.folder=h.folder AND k.title=h.title
          JOIN parts p ON p.rowid=k.first_row AND p.folder=h.folder AND p.title=h.title
          WHERE f.enabled AND h.address=? AND (?='' OR h.folder=?) ORDER BY h.sent DESC LIMIT ?""",(author,folder,folder,limit))
        return [dict(h) for h in hits]
    for pos,hit in enumerate([] if author else library_notes.evidence(db,folder,query,4)):
        if hit['ref'] not in candidates:
            candidates[hit['ref']]=hit
        fusion[hit['ref']]+=1.5/(35+pos)

    def score(item):
        ref,h=item
        title=normalized(h['title']+' '+h['location'])
        body=normalized(h['body'])
        text=title+' '+body
        points=45*fusion[ref]
        if compare and body.partition('|')[0].strip() in compare:
            points+=12
        points+=sum(3 for c in codes if c in text)
        points+=sum(1.45 if w in body else 0.85 if w in title else 0 for w in primary)
        points+=sum(min(5,len(s)*0.52) for s in hints if s in text)
        points+=sum(2.5 for group in groups if any(w in text for w in group))
        points+=sum(1.1 for term in expanded if term in text)*0.45
        if any(s in title for s in hints if len(s)>=3):
            points+=1
        if h.get('via')=='notes':
            points+=2
        if h['location'].startswith('EML'):
            current=QUOTE.split(body,1)[0]
            if current!=body and not any(w in current for w in primary):
                points*=0.55
        return points

    # Queries for named systems should not be answered with unrelated links or table names.
    needs_address = bool(re.search(r'地址|链接|入口|网址|文档在哪', query_norm))
    systems=[word for word in codes if word not in ('http','https','url','api','sdk')]
    required=systems[-1] if systems and (needs_address or re.search('是什么|是啥|什么系统',query_norm)) else None
    if required:
        token=re.compile(r'(?<![a-z0-9])'+re.escape(required)+r'(?![a-z0-9])')
        candidates={ref:hit for ref,hit in candidates.items()
                    if token.search(normalized(' '.join([hit['title'],hit['location'],hit['body']])))}
        if needs_address:
            candidates={ref:hit for ref,hit in candidates.items()
                        if (hit['title'].startswith(('https://','http://')) and hit['location'].endswith(' +0') and
                            normalized(hit['body'].splitlines()[0].strip())==required)
                        or re.search(r'(?i)https?://|(?:[a-z0-9_-]+\.)+[a-z]{2,}[/:\s]|\b(?:\d{1,3}\.){3}\d{1,3}\b',hit['body'])}
    unique=set()
    counts=Counter()
    ranked=[]
    reserve=[]
    for _,hit in sorted(candidates.items(),key=score,reverse=True):
        content=re.sub(r'\s+',' ',normalized(hit['body'])).strip()
        identity=(hit['name'], hit['title'], content)
        if hit['location'].startswith('EML'):
            identity=('mail',content)
        if identity in unique:
            continue
        unique.add(identity)
        key=(hit['name'],hit['title'])
        counts[key]+=1
        (ranked if counts[key]<=max(3,limit//2) else reserve).append(hit)
    results=ranked+reserve
    if compare:
        paired=[]
        for term in compare:
            best=next((h for h in results if normalized(h['body']).partition('|')[0].strip()==term),None)
            if best and best not in paired:
                paired.append(best)
        return (paired+[h for h in results if h not in paired])[:limit]
    return results[:limit]
