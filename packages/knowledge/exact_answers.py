"""Local, source-bound lookups. Never send stored paths or URLs to a model."""
import re
import sqlite3
from pathlib import Path
from urllib.parse import urlsplit
from ranking import normalized, compared_terms


def direct(kind, lines, hits):
    return dict(direct=True, kind=kind, answer='\n'.join(lines), hits=hits)


def compact(value):
    return re.sub(r'[\s\u200b_-]+', '', normalized(value))


def lookup_rows(question, hits):
    compare = compared_terms(question)
    if compare:
        matches = {}
        for h in hits:
            label, _, value = h['body'].partition('|')
            key = normalized(label.strip())
            if key in compare and value and '|' not in value and len(value)<320:
                matches.setdefault(key, {})[value.strip()] = h
        if all(len(matches.get(k,{})) == 1 for k in compare):
            rows = [next(iter(matches[k].values())) for k in compare]
            if len({(h['name'],h['title']) for h in rows}) == 1:
                return direct('definitions', [h['body'].replace(' | ','：',1)+f' [{i}]'
                              for i,h in enumerate(rows,1)], rows)
    if '表名' in question and 'sql' not in question.lower():
        found = {}
        for h in hits:
            for line in h['body'].splitlines():
                cells = [v.strip() for v in line.split('|')]
                names = [v for v in cells if re.fullmatch(r'[a-zA-Z_][\w.]*',v)]
                if len(names)==1 and any(len(c)>=4 and c!=names[0] and c in question for c in cells):
                    found[names[0]] = h
        if len(found)==1:
            name, hit = next(iter(found.items()))
            return direct('table', [f'表名为 {name}。[1]'], [hit])


def locate(db, question, scope):
    if not re.search('文件.{0,6}(?:在哪|哪里|位置|路径)|(?:文档|资料)在哪|文件路径', question):
        return
    matches = {}
    rows = db.execute("""SELECT f.name,f.path,p.ref,p.title,p.location,p.body
        FROM kb_files k JOIN folders f ON k.folder=f.id
        JOIN parts p ON p.rowid=k.first_row AND p.folder=k.folder AND p.title=k.title
        WHERE f.kind='documents' AND f.enabled AND (?='' OR f.id=?)""",(scope,scope))
    text=compact(question)
    for row in rows:
        stem=compact(Path(row['title']).stem)
        base=re.sub(r'(?:20\d\d(?:[./年]?\d{1,2}){0,2}|v\d+(?:\.\d+)*)$','',stem)
        if (len(stem)>=3 and stem in text) or (len(base)>=5 and base in text):
            hit=dict(row)
            path=Path(hit.pop('path')) / hit['title']
            matches[str(path)]=hit
    if matches:
        shown=list(matches.items())[:20]
        lines=[f'{path} [{i}]' for i,(path,_) in enumerate(shown,1)]
        if len(matches)>len(shown):
            lines.append(f'共 {len(matches)} 份匹配文件，列出前 {len(shown)} 份。')
        return direct('file', lines, [h for _,h in shown])


URL = re.compile(r'https?://[^\s\u200b<>"，。；、）]+',re.I)


def links(question,hits):
    if not re.search('地址|入口|链接|网址',question):
        return
    names=[s for s in re.findall('[a-z][a-z0-9_-]{2,}',normalized(question))
           if s not in ('http','https','url','api','sdk')]
    if not names:
        return
    target=names[-1]
    token=re.compile(r'(?<![a-z0-9])'+re.escape(target)+r'(?![a-z0-9])')
    pairs={}
    for h in hits:
        rows=h['body'].splitlines()
        for j,line in enumerate(rows):
            matches=URL.findall(line)
            if len(matches)!=1:
                continue
            label=line.split(matches[0],1)[0].strip(' ：:\u200b')
            if label in ('','链接','网址','地址') and j:
                label=rows[j-1].strip(' ：:\u200b')
            if not token.search(normalized(label)) or len(label)>90:
                continue
            if any(n!=target and n not in normalized(question) for n in re.findall('[a-z][a-z0-9_-]{2,}',normalized(label))):
                continue
            if re.search('密码|口令|密钥|token|secret|password',line,re.I):
                continue
            # Prefer the direct label and address on one line over a section header.
            if matches[0] not in pairs or token.search(normalized(line.split(matches[0],1)[0])):
                pairs[matches[0]]=(label,h)
    if pairs:
        used=[]
        lines=[]
        for url,(label,h) in pairs.items():
            if h not in used:
                used.append(h)
            lines.append(f'{label}：{url} [{used.index(h)+1}]')
        return direct('address',lines,used)
    # A web document may contain no URL in its body. Its own URL is only
    # relevant if the title of the indexed page identifies the requested item.
    for h in hits:
        if not h['title'].startswith(('https://','http://')) or not h['location'].endswith(' +0'):
            continue
        lines=h['body'].splitlines()
        if not lines or compact(lines[0])!=target or not urlsplit(h['title']).hostname:
            continue
        answer=[]
        if re.search('是什么|介绍|做什么',question):
            definition=next((s.strip() for line in lines[1:] for s in re.split('[；;。]',line)
                             if token.match(normalized(s.strip()).removeprefix('而 ')) and
                             re.search('是|用于|提供|负责',s[:42])),None)
            if definition:
                answer.append(definition+' [1]')
        answer.append('文档链接：'+h['title']+' [1]')
        return direct('document_link',answer,[h])


def sql_example(db,question,hits):
    if not re.search('sql',question,re.I) or not re.search('示例|例子|查询|原文',question):
        return
    sources={}
    matches={}
    for h in hits:
        if not h['title'].lower().endswith('.sql') or h['location'].startswith('EML'):
            continue
        row=db.execute('SELECT folder,title FROM parts WHERE ref=?',(h['ref'],)).fetchone()
        if not row or tuple(row) in sources:
            continue
        sources[tuple(row)]=h
        parts=list(db.execute("""SELECT p.ref,p.location,p.body FROM parts p JOIN folders f ON f.id=p.folder
             WHERE f.enabled AND p.folder=? AND p.title=? ORDER BY p.rowid""",tuple(row)))
        # Reassemble only verified overlapping offsets of this one file.
        full=''
        source_type=None
        for part in parts:
            m=re.fullmatch(r'(.+) \+(\d+)',part['location'])
            if not m or (full and m[1]!=source_type):
                break
            source_type=m[1]
            start=int(m[2])
            if start>len(full) or full[start:]!=part['body'][:len(full)-start]:
                break
            full=full[:start]+part['body']
        else:
            for comment in re.finditer(r'(?m)^[ \t]*--[ \t]*([^\r\n]+)',full):
                words=compact(comment[1])
                anchors=set(words[i:i+2] for i in range(len(words)-1) if words[i:i+2] in compact(question))
                if not anchors or anchors<={'查询','示例','数据','会话','提取','原文','ql','sq'}:
                    continue
                chunk=full[comment.end():comment.end()+12000]
                begin=re.match(r'(?is)\s*(?:insert\s+(?:into|overwrite)\s+[^;\n]+\n\s*)?(select\b)',chunk)
                if not begin:
                    continue
                query=chunk[begin.start(1):]
                for end in re.finditer(';',query):
                    sql=query[:end.end()].strip()
                    if not sqlite3.complete_statement(sql):
                        continue
                    tables=list(dict.fromkeys(re.findall(r'(?i)\b(?:from|join)\s+([\w.]+)',sql)))
                    unquoted=re.sub(r'''(?:'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\n]*|/\*.*?\*/)''','',sql,flags=re.S)
                    if unquoted.count('(')!=unquoted.count(')') or re.search(r'(?i)\b(?:insert|update|delete|drop|truncate|alter|merge)\b',unquoted):
                        break
                    if tables and not re.search(r'(?i)(?:[=,+*/-]|\b(?:where|and|or|join|on|from|by))\s*;$',sql):
                        offset=comment.end()+begin.start(1)
                        matched=[dict(h,**dict(p)) for p in parts if int(p['location'].rsplit('+',1)[1]) < offset+len(sql)
                                 and int(p['location'].rsplit('+',1)[1])+len(p['body'])>offset]
                        matches[sql]=(len(anchors),tables,matched)
                    break
    if matches:
        best=max(m[0] for m in matches.values())
        candidates=[(sql,tables,parts) for sql,(score,tables,parts) in matches.items() if score==best]
        if len(candidates)==1:
            sql,tables,parts=candidates[0]
            refs=''.join(f'[{n+1}]' for n in range(len(parts)))
            return dict(direct=True,kind='sql',answer='读取表：'+'、'.join(tables)+'。'+refs+
                        '\n原文查询，仅展示，未执行。',sql=sql,hits=parts)
    if sources:
        return direct('sql_incomplete',['未定位到唯一、完整且匹配的查询语句。请核对 SQL 原文件，未执行任何语句。'],hits)


def dated_summary(question,hits):
    # Extract comparable observations only from a dated source whose heading
    # identifies the requested subject. Never splice metrics across reports.
    stamp=re.search(r'(?<!\d)20\d{6}(?!\d)',question)
    if not stamp or not re.search('汇报|分析材料|整理.*结论',question):
        return
    anchors=set(re.findall(r'[a-z][a-z0-9_-]+',normalized(question)))
    words=set(re.findall(r'(?=([一-鿿]{2}))',question))-{'分析','材料','汇报','整理','结论','一下','用户'}
    for h in hits:
        lines=[s.strip(' \t\u200b') for s in h['body'].splitlines()]
        heading=normalized(h['title']+' '+lines[0])
        if stamp[0] not in heading or (anchors and not any(w in heading for w in anchors)):
            continue
        context=next((s for s in lines if re.match(r'.{0,10}(观察区间|统计期间|统计区间|数据范围)[:：]',s)),None)
        candidates=[s for s in lines if 15<=len(s)<=460 and re.search(r'\d',s)
                    and re.search('上升|下降|增长|下滑|收缩|回落|上涨|减少',s) and any(w in s for w in words)]
        if context and candidates:
            best=max(candidates,key=lambda s:(len(set(w for w in words if w in s)),len(s)))
            title=next((s for s in reversed(lines[:lines.index(best)]) if 10<len(s)<100 and
                        any(w in s for w in words) and re.search('回落|增长|下降|收缩|下滑',s)),None)
            intro=[title+' [1]'] if title else []
            return direct('report_extract',intro+[best+' [1]',re.split('[；;]',context)[0]+' [1]'],[h])
