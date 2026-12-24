"""Date-based reporting from an enabled, scoped index. No model or top-k search."""
from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
import re

from daily import SERIES, FIELD, STAMP, CUTOFF, normalize, numbers, metrics, report_query

ONE = timedelta(days=1)
WINDOW = re.compile(r'(?:最近|过去|近)(?!3日活跃)(\d+)(?:天|日)')
LATEST = re.compile(r'(?:最新|最近|过去|近)(\d+)期')
SPAN = re.compile(r'(?:(20\d\d)[年./-])?(\d{1,2})[月./-](\d{1,2})[日号]?(?:至|到|~|—|-)(?:(20\d\d)[年./-])?(\d{1,2})[月./-](\d{1,2})[日号]?')
FLOW = {'new','pv','downloads'}
MAX_DAYS = 3650


def period_plan(query,today):
    text = report_query(query)
    if re.search('定义|口径|区别|为什么|机器|维度|留存|转化率|新增(?:订单|账号|设备|帐号|付费)|渠道|健康|归因',text):
        return None
    keys = metrics(text)
    if not keys:
        return None
    if 'activity' in keys:
        keys[keys.index('activity')] = 'uv'
    window,latest,span = WINDOW.search(text),LATEST.search(text),SPAN.search(text)
    all_days = '日报' in text and re.search('所有|全部|全量|每天|逐日|每日|历史|历次',text)
    if not (window or latest or span or all_days or re.search('本月|上月|上周|本周',text)):
        return None
    if '日报' not in text and not re.search('[a-z]{3,}',text):
        return None
    start=end=None
    last=0
    try:
        if span:
            y,m,d,y2,m2,d2=span.groups()
            start=date(int(y or today.year),int(m),int(d))
            end=date(int(y2 or start.year),int(m2),int(d2))
            if not y2 and end<start and int(m)>int(m2):
                end=end.replace(year=end.year+1)
        elif latest:
            last=int(latest[1])
            if not 1<=last<=MAX_DAYS:
                raise ValueError()
        elif window:
            end=today if re.search('含今天|含今日|截至今天|截至今日|到今天',text) else today-ONE
            count=int(window[1])
            if not 1<=count<=MAX_DAYS:
                raise ValueError()
            start=end-ONE*(count-1)
        elif '上周' in text:
            end=today-ONE*(today.weekday()+1)
            start=end-ONE*6
        elif '本周' in text:
            start,end=today-ONE*today.weekday(),today
        elif '上月' in text:
            end=today.replace(day=1)-ONE
            start=end.replace(day=1)
        elif '本月' in text:
            start,end=today.replace(day=1),today
        if start and not 0 <= (end-start).days < MAX_DAYS:
            raise ValueError()
    except ValueError:
        return {'error':'请检查日期，统计区间应为 1 至 3650 天。'}
    return dict(start=start,end=end,last=last,keys=list(dict.fromkeys(keys)),text=text)


def originals(db,scope):
    # Restrict candidates to the opening of each file. Exclude quoted history and attachments.
    rows=db.execute("""
        SELECT f.name,p.ref,p.folder,p.title,p.location,p.body,meta.sent
        FROM parts p JOIN folders f ON f.id=p.folder
        LEFT JOIN kb_files meta ON meta.folder=p.folder AND meta.title=p.title
        WHERE f.enabled=1 AND (?='' OR p.folder=?) AND p.location IN ('EML +0','UTF-8 +0','HTML +0')
          AND (p.body LIKE '%日报%' OR p.title LIKE '%日报%')
        ORDER BY p.rowid
    """,(scope,scope))
    for row in rows:
        body=re.split(r'(?im)^\s*(?:-{2,}\s*(?:原始邮件|原邮件|original message)|发件人[:：]|from:|>)',row['body'])[0]
        if not body.strip() or re.match(r'(?i)^\s*(?:re|fw|fwd|回复|转发)[:：]',body):
            continue
        title=body.strip().splitlines()[0]
        m=SERIES.search(normalize(title))
        if not m and row['location']!='EML +0':
            m=SERIES.search(normalize(row['title'].replace('\\','/').split('/')[-1]))
        if not m:
            continue
        label=m[1].strip(' -_【】')
        text=normalize(body)
        dates=set(STAMP.findall(text))
        values=numbers(text)
        target=None
        if len(dates)==1 and values:
            try:
                target=date(*map(int,next(iter(dates))))
            except ValueError:
                pass
        stamp=CUTOFF.search(text)
        eod=bool(stamp and stamp[2]=='23:59:59' and stamp[1].replace('/','-').replace('.','-')==str(target))
        yield label,target,dict(ref=row['ref'],subject=title[:130],sent=row['sent'],eod=eod,values=values)


def resolve(items,keys):
    valid=[r for r in items if r['eod']] or items
    if len(valid)>1 and all(r['sent'] is not None for r in valid):
        last=max(r['sent'] for r in valid)
        valid=[r for r in valid if r['sent']==last]
    # Without a reliable ordering, never use rowid, a filename, or a larger number as recency.
    complete=[r for r in valid if all(k in r['values'] for k in keys)]
    if complete and all(all(r['values'].get(k,complete[0]['values'][k])==complete[0]['values'][k]
                            for k in keys) for r in valid):
        valid=complete
    conflicts=[k for k in keys if len({r['values'].get(k) for r in items})>1]
    values={}
    unresolved=[]
    for k in keys:
        choices={r['values'].get(k) for r in valid}
        if len(choices)==1:
            values[k]=choices.pop()
        else:
            values[k]=None
            unresolved.append(k)
    chosen=valid[0] if not unresolved else None
    return values,conflicts,unresolved,chosen


def summarize(rows,keys):
    stats=[]
    for key in keys:
        valid=[(r['day'],r['values'][key]) for r in rows if r['values'].get(key) is not None]
        if not valid:
            stats.append(dict(key=key,count=0))
            continue
        count=len(valid)
        values=[v for _,v in valid]
        stat=dict(key=key,count=count,first=valid[0],last=valid[-1],low=min(valid,key=lambda x:x[1]),
                  high=max(valid,key=lambda x:x[1]))
        if key!='total':
            stat['average']=round(sum(values)/count,2)
        if key in FLOW:
            stat['sum']=sum(values)
        if len(rows)==count and count>=2 and count%2==0:
            n=count//2
            start=sum(values[:n]);end=sum(values[n:])
            if start and key!='total':
                stat['change']=round((end-start)*100/start,2)
        stats.append(stat)
    return stats


def lookup(db,query,scope='',today=None):
    # A selected report folder supplies the series when a question omits the product name.
    if scope and '日报' not in query and not re.search('[a-z]{3,}', normalize(query).replace('excel','')):
        folder=db.execute('SELECT name FROM folders WHERE enabled=1 AND id=?',(scope,)).fetchone()
        if folder and '日报' in folder[0]:
            query='日报 '+query
    request=period_plan(query,today or date.today())
    if not request:
        return None
    if request.get('error'):
        return dict(daily=True,hits=[],answer=request['error'])
    text=request['text']
    series=defaultdict(list)
    for label,d,item in originals(db,scope or ''):
        series[label].append((d,item))
    names=[s for s in series if s and s in text]
    if not names and '日报' in text and not re.search('[a-z]{3,}',text.replace('excel','').replace('xlsx','')):
        # A named Chinese series must not silently fall back to the only available series.
        phrase=re.search(r'([\u3400-\u9fff]+)日报',text)
        if phrase and not re.fullmatch('(?:帮我|请|整理|统计|导出|汇总|查询|一下|的|每天|所有|全部|全量|逐日|历史|每日|最近|期|天|把|和|将|给我|最新|份)+',phrase[1]):
            return dict(daily=True,hits=[],answer='未匹配到指定的日报系列，请核对产品名。')
        names=list(series)
    if not names:
        if '日报' not in text:
            return None
        return dict(daily=True,hits=[],answer='当前检索范围没有匹配的日报，请核对产品名和启用来源。')
    if len(names)>1:
        exact=[s for s in names if s+'日报' in text or s+'核心数据日报' in text]
        if len(exact)==1:
            names=exact
        else:
            return dict(daily=True,hits=[],answer='有多个日报系列，请明确产品或限定来源：'+'、'.join(names[:10]))
    name=names[0]
    groups=defaultdict(list)
    ignored=0
    for d,record in series[name]:
        if d is None:
            ignored+=1
            continue
        if request['start'] and not request['start']<=d<=request['end']:
            continue
        groups[d].append(record)
    if not groups:
        return dict(daily=True,hits=[],answer='所选期间未找到可核实业务日期的日报，不使用其他日期补值。')
    keys=request['keys']
    if request['last']:
        days=sorted(groups)[-request['last']:]
    else:
        start=request['start'] or min(groups)
        end=request['end'] or max(groups)
        if (end-start).days>=MAX_DAYS:
            return dict(daily=True,hits=[],answer='跨度超过 3650 天，请指定更小的日期范围。')
        days=[start+i*ONE for i in range((end-start).days+1)]
    if 'uv' in keys and 'active' not in keys and any('active' in r['values'] for d in days for r in groups[d]):
        keys.append('active')
    rows=[];versions=[]
    conflicts=duplicates=unresolved=0
    for d in days:
        items=groups.get(d,[])
        if not items:
            rows.append(dict(day=str(d),values={},refs=[],status='缺报'))
            continue
        duplicates+=len(items)-1
        vals,changed,unknown,chosen=resolve(items,keys)
        conflicts+=bool(changed)
        unresolved+=bool(unknown)
        refs=[]
        for item in items:
            refs.append(len(versions)+1)
            sent=item['sent']
            versions.append(dict(day=str(d),ref=item['ref'],subject=item['subject'],values=item['values'],
                                 sent=datetime.fromtimestamp(sent,timezone.utc).astimezone().isoformat(timespec='seconds') if sent else '',
                                 chosen=item is chosen))
        status=[]
        if unknown:
            status.append('版本冲突待核：'+'、'.join(FIELD[k] for k in unknown))
        elif changed:
            status.append('修订选版')
        elif len(items)>1:
            status.append('同日重复')
        missing=[FIELD[k] for k in keys if vals[k] is None and k not in unknown]
        if missing:
            status.append('未提供：'+'、'.join(missing))
        rows.append(dict(day=str(d),values=vals,refs=refs,selected=refs[items.index(chosen)] if chosen else None,
                         status='；'.join(status)))
    count=sum(bool(r['refs']) for r in rows)
    stats=summarize(rows,keys)
    lines=[f"{days[0]} 至 {days[-1]}，共 {count} 个有报日。"]
    for s in stats:
        label=FIELD[s['key']]
        if not s['count']:
            lines.append(f'{label}：无可用值。')
            continue
        desc=[]
        if 'sum' in s: desc.append(f"合计 {s['sum']:,}")
        if 'average' in s: desc.append(f"日均 {s['average']:,.2f}")
        if s['key']=='total': desc.append(f"截至 {s['last'][0]} 为 {s['last'][1]:,}")
        else: desc.extend([f"最高 {s['high'][1]:,}（{s['high'][0]}）",f"最低 {s['low'][1]:,}（{s['low'][0]}）"])
        if 'change' in s: desc.append(f"后半段较前半段 {s['change']:+.2f}%")
        if s['count']!=len(rows): desc.append(f"仅计 {s['count']} 天")
        lines.append(label+'：'+'，'.join(desc)+'。')
    metadata=f'缺报 {len(rows)-count} 天；同日重复/修订 {duplicates} 封；数值冲突 {conflicts} 天，其中待核 {unresolved} 天。'
    if ignored: metadata+=f'另有 {ignored} 封无法解析，未计入。'
    if request['last']>count: metadata+=f"所选范围仅有 {count} 期。"
    if unresolved: metadata+='请核对原文；旧索引可在本机更新一次以补录邮件时间。'
    table=dict(series=name,rows=rows,versions=versions,fields=[dict(key=k,label=FIELD[k]) for k in keys],
               stats=stats,coverage=metadata,mode='latest' if request['last'] else 'calendar')
    table['revision']=hashlib.sha256(json.dumps(table,sort_keys=True).encode()).hexdigest()
    return dict(daily=True,hits=[],answer='\n'.join(lines)+'\n\n'+metadata,table=table)
