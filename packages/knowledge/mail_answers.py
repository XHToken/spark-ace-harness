"""Local, attributed extracts from indexed mail. No model or filesystem access."""
from collections import defaultdict
from datetime import datetime
import re
from exact_answers import direct, compact
from organize import PREFIX

SEPARATOR = re.compile(r'[\r\n]+')
NOISE = re.compile(r'(?i)(?:@|https?://|电话|手机号|发件人|收件人|抄送|^\s*(?:tel|mail|add\.|m\.p\.)\s*[:：]|密码|口令|密钥)')
REPLIES = re.compile(r'(?im)^(?:-+\s*(?:原始邮件|original message)|发件人[:：]|from:)')


def brief(text):
    for line in SEPARATOR.split(text):
        line=line.strip()
        if 12<=len(line)<=200 and not NOISE.search(line) and re.search('提取|统计|新增|调整|配置|明细|需要|需求|口径',line):
            return line
    return ''


def timeline(db,query,scope):
    inventory = re.search(r'(?:整理|汇总|列出|梳理|盘点|汇集|查找|统计|看看)(?:一下)?(.{2,24}?)(?:目前|至今|一共|都|曾经|提了|有哪些|所有|全部|历年|的需求)',query)
    duration = re.search(r'([^，。？,?]{2,24}?)(?:开发|建设|实施|项目)?(?:总共|一共)?(?:用了多久|耗时|花了多久|工期)',query)
    if inventory and re.search('需求|事项',query):
        topic=inventory[1].strip()
        requirement=True
    elif duration:
        topic=duration[1].strip()
        requirement=False
    else:
        return
    topic=re.sub(r'^(?:帮我|请问|关于|查询|所有|全部|一下)','',topic).strip(' 的')
    if len(topic)<2:
        return
    # Group by normalized thread subject before selecting a representative.
    # Use the current body only, not the signatures and histories of replies.
    groups=defaultdict(list)
    rows=db.execute("""SELECT h.subject,h.sent,h.sender,substr(h.own,1,1200) AS snippet,
        f.name,p.ref,p.title,p.location,p.body FROM mail_headers h
        JOIN folders f ON f.id=h.folder JOIN kb_files k ON k.folder=h.folder AND k.title=h.title
        JOIN parts p ON p.rowid=k.first_row AND p.folder=h.folder AND p.title=h.title
        WHERE f.enabled AND (?='' OR f.id=?) ORDER BY h.sent DESC,p.rowid DESC""",(scope,scope))
    for row in rows:
        subject=PREFIX.sub('',row['subject']).strip()
        if not subject or NOISE.search(subject):
            continue
        title=compact(subject)
        if compact(topic) not in title:
            continue
        if requirement and not re.search('需求|申请|提取|统计|提数',title):
            continue
        groups[title].append((subject,row))
    if not groups:
        return
    hits=[]
    lines=[]
    def cite(row):
        hits.append({k:row[k] for k in ('name','ref','title','location','body')})
        return '['+str(len(hits))+']'
    if requirement:
        for versions in list(groups.values())[:100]:
            subject,row=max(versions,key=lambda item:(not PREFIX.match(item[1]['subject']),bool(brief(item[1]['snippet']))))
            detail=brief(row['snippet'])
            if detail and compact(detail) not in compact(row['body']):
                detail=''
            lines.append(subject+('：'+detail if detail and detail!=subject else '')+' '+cite(row))
        header=f'按已启用邮件的主题匹配到 {len(groups)} 组，归并 {sum(map(len,groups.values()))} 封邮件。'
        if len(lines)<len(groups):
            header+=f'仅展示前 {len(lines)} 组。'
        return direct('requests',[header+'主题数不等于独立需求数。',*lines],hits)
    records=sorted((row for group in groups.values() for _,row in group),key=lambda r:r['sent'] or 0)
    seen=set()
    for row in records:
        event=next((s.strip() for s in SEPARATOR.split(row['snippet']) if
                    re.search('排期|开发|调研|交付|验收|上线|完成|沟通|同步.{0,5}进展',s) and 8<=len(s)<=190
                    and not NOISE.search(s) and compact(s) in compact(row['body'])),None)
        day=datetime.fromtimestamp(row['sent']).date().isoformat() if row['sent'] else '日期不详'
        if not event:
            event=next((s.strip() for s in SEPARATOR.split(row['body'])
                        if re.search('排期|调研|同步.{0,5}进展|预计|计划|交付|验收|上线',s)
                        and 8<=len(s)<=190 and not NOISE.search(s) and not PREFIX.match(s) and not s.strip().endswith(('：',':'))
                        and '主题' not in s and s.strip()!=row['subject'].strip()),None)
            if event:
                event='邮件含引文，日期以原文为准。'+event
        event=event or row['subject'].strip()
        identity=(row['sender'],day,event)
        if identity in seen:
            continue
        seen.add(identity)
        sender=row['sender']
        label=sender if sender and not NOISE.search(sender) and not re.search(r'\d{6,}',sender) else '未具名'
        lines.append(f'{day} · 发件人 {label}：{event} '+cite(row))
        if len(lines)>=16:
            break
    if lines:
        # Keep plans separate from confirmed delivery dates.
        for row in records:
            planned=next((s.strip() for s in SEPARATOR.split(row['body']) if 12<=len(s)<=200
                         and re.search(r'计划|预计|日前|月底前',s) and re.search('上线|交付|验收|完成',s)
                         and not NOISE.search(s)),None)
            if planned:
                marker=next((f'[{i}]' for i,h in enumerate(hits,1) if h['ref']==row['ref']),None) or cite(row)
                if not any(planned in s for s in lines):
                    lines.insert(0,'计划记录（非实际交付时间）：'+planned+' '+marker)
                break
        return direct('milestones',['未核实完整开工和交付日期，不能用往来邮件的时间差计算总工期。以下是相关邮件的发件人和阶段记录，不能据此认定完整项目成员名单。',*lines],hits)


def request_fields(query,hits):
    if not hits or not hits[0]['location'].startswith('EML'):
        return
    top=hits[0]
    body=REPLIES.split(top['body'],1)[0]
    lines=[s.strip() for s in SEPARATOR.split(body) if s.strip() and not NOISE.search(s)]
    if not lines:
        return
    subject=lines[0]
    names=re.findall(r'[a-z][a-z0-9_-]{2,}',query.casefold())
    if names and not any(n in body.casefold() for n in names):
        return
    terms=set(re.findall(r'(?=([一-鿿]{2}))',query)) - {'使用','情况','需求','哪些','首月','怎么','统计'}
    if not names and not any(w in subject for w in terms):
        return
    # A period for filtering the cohort and the observation window are distinct.
    if re.search(r'按自然月|首月|激活后|观察期',query) and re.search('首月|使用|观察',subject):
        window=next((s for s in lines if re.search(r'(?:从|自).{1,15}(?:激活|注册|开通|首次使用).{0,8}\d+\s*[天日]',s)),None)
        if window and not re.search('自然月',window):
            selected=[s for s in lines if s==window or re.search(r'(机型|型号|时间|指标|范围)[:：]|时间在.{0,18}[年月日]',s)]
            return direct('window',['按各自的起始时间计算观察期，不按自然月划分。[1]',
                          *(s+' [1]' for s in selected)], [top])
    if re.search('多少[人个名位]|人数|数量',query) and re.search('机型|型号|范围',query):
        scope=[s for s in lines if re.search(r'(机型|型号|区间|时间)(?:范围)?[:：]',s)]
        count=next((s for s in lines if re.search(r'(?i)top\s*\d+|\d+\s*(?:人|名|位)',s)
                    and re.search('用户|人员|提取|抽取|选取',s)),None)
        if scope and count and any(re.search('机型|型号',s) for s in scope):
            return direct('scope',[s+' [1]' for s in [count,*scope]],[top])


def identifiers(query,hits):
    key=re.search(r'(?i)([a-z][a-z0-9]{1,18})[\s_-]*(id|编号)',query)
    if not key or not re.search(r'哪些|哪个|是什么|列出|多少',query):
        return
    field=re.compile(r'(?i)(?<![a-z0-9])'+re.escape(key[1])+r'[\s_-]*'+re.escape(key[2])+
                     r'\s*[:：]\s*([a-z0-9_.-]{2,60}(?:\s*[,，、]\s*[a-z0-9_.-]{2,60})*)\s*$')
    found={}
    topic=set(re.findall(r'(?=([一-鿿]{2}))',query))-{'哪些','什么','统计','数据','的是','列出','多少'}
    for h in hits:
        if topic and not any(w in h['body'] for w in topic):
            continue
        for line in h['body'].splitlines():
            match=field.search(line)
            if match and not NOISE.search(line):
                for value in re.split(r'[,，、]\s*',match[1]):
                    found.setdefault(value.strip(),h)
    if found:
        used=[]
        values=[]
        for value,h in found.items():
            if h not in used:
                used.append(h)
            values.append(f'{value} [{used.index(h)+1}]')
        return direct('identifiers',['命中原文中明确标注的 '+key[0]+'：'+'、'.join(values)],used)
