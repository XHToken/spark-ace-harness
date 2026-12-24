"""Single-business-day facts from enabled daily reports. No model, no delivery-date inference."""
import re
import unicodedata
from datetime import date, timedelta
from quantities import number

FIELD = {
    'new': '当日新增用户数', 'total': '截止当日总用户数', 'uv': '当日UV',
    'active': '当日活跃UV', 'three': '近3日活跃UV', 'pv': '当日PV',
    'downloads': '当日总下载量', 'messages': '当日发送消息人数',
}
LABEL = {
    'new': r'当日新增用户(?:数|量)?',
    'total': r'(?:截止|截至)(?:当日)?(?:总|累计)用户(?:数|量)?|累计用户数',
    'uv': r'当日UV', 'active': r'当日活跃UV', 'three': r'近3日活跃UV',
    'pv': r'当日PV', 'downloads': r'当日总下载量', 'messages': r'当日发送消息人数',
}
RELATIVE = {'今日':0,'今天':0,'昨天':1,'昨日':1,'前天':2,'前日':2}
DAY = re.compile(r'(?<!\d)(?:(20\d{2})[年./-])?(\d{1,2})[月./-](\d{1,2})[日号]?(?!\d)')
SERIES = re.compile(r'^([^\n:：]{1,60}?)(?:核心数据|数据|核心)?日报',re.I)
STAMP = re.compile(r'(?:统计日期|数据日期|统计日):?(20\d\d)[年./-](\d\d?)[月./-](\d\d?)')
CUTOFF = re.compile(r'(?:数据截止(?:时间)?|生成时间):?(20\d\d[-/.]\d\d?[-/.]\d\d?)(\d\d:\d\d:\d\d)')


def normalize(text):
    return re.sub(r'\s+', '', unicodedata.normalize('NFKC', text)).lower()


# Normalize only relative report counts, never product names, dates or source text.
DURATION = re.compile(r'(最近|过去|最新|近)([0-9]+|[零〇一二两三四五六七八九十百千]+)(个?星期|个?礼拜|个?周|天|日|期)')


def report_query(question):
    def replace(match):
        prefix, literal, unit = match.groups()
        if prefix == '最新' and unit != '期':
            return match[0]
        count = int(number(literal))
        if unit.endswith(('周','星期','礼拜')):
            count *= 7
            unit = '天'
        return f'{prefix}{count}{unit}'
    return DURATION.sub(replace, normalize(question))


def plan(question, today):
    text = report_query(question)
    if re.search(r'订单|留存|环比|同比|设备|账号|付费|版本|渠道|地区|拆分|趋势|预测|转化|原因|对照|哪个|哪天|最多|最少|差多少|对比|比较|相比|健康|近\d+日(?!活跃)|上月|分析报告',text):
        return None
    if re.search(r'定义|口径|区别|差异|为什么|原因|是否健康|健康吗|同比|环比|对比|比较|趋势|报告|导出|台账|上周|本周|本月|最近|新增(?:设备|账号|帐号|订单|付费|注册)|留存|转化率|近\d+天', text):
        return None
    days = [today-timedelta(days=n) for word,n in RELATIVE.items() if word in text]
    try:
        for year,month,day in DAY.findall(text):
            explicit = date(int(year or today.year),int(month),int(day))
            if not year and explicit > today:
                explicit = explicit.replace(year=today.year-1)
            days.append(explicit)
        for y,m,d in re.findall(r'(?<!\d)(20\d\d)(\d\d)(\d\d)(?!\d)',text):
            days.append(date(int(y),int(m),int(d)))
    except ValueError:
        return None
    if len(set(days)) != 1:
        return None
    keys = metrics(text)
    return (days[0],keys) if keys else None


def metrics(text):
    keys = []
    if re.search(r'新增|拉新',text):
        keys.append('new')
    if re.search(r'累计|总用户|用户总|用户规模',text):
        keys.append('total')
    other = re.sub(r'近3日活跃(?:uv)?','',text)
    if '活跃uv' in other:
        keys.append('active')
    if 'uv' in other.replace('活跃uv',''):
        keys.append('uv')
    elif '活跃uv' not in other and re.search('日活|活跃',other):
        keys.append('activity')
    if '近3日活跃' in text:
        keys.append('three')
    if 'pv' in text:
        keys.append('pv')
    if '下载量' in text:
        keys.append('downloads')
    if '发送消息人数' in text:
        keys.append('messages')
    if not keys and '日报' in text:
        keys = ['new','total','activity']
    return keys


def numbers(text):
    out = {}
    for key,pattern in LABEL.items():
        match = re.search('(?:'+pattern+r')[:|]*(\d{1,3}(?:,\d{3})+|\d+)(?!\d)',text,re.I)
        if match:
            out[key]=int(match[1].replace(',',''))
    return out


def lookup(db, query, scope='', today=None):
    requested = normalize(query)
    request = plan(query, today or date.today())
    if not request:
        return None
    target, keys = request
    previous = None
    records = {}
    labels=set()
    # Read the complete scoped set, independent of FTS ranking, chunk order and top-k.
    for row in db.execute("""
        SELECT f.name, p.folder,p.ref,p.title,p.location,p.body
        FROM parts p JOIN folders f ON f.id=p.folder
        WHERE f.enabled=1 AND (?='' OR f.id=?) AND p.body LIKE '%日报%'
          AND p.location IN ('EML +0','UTF-8 +0','HTML +0')
        ORDER BY p.rowid
    """,(scope or '',scope or '')):
        body=row['body'].strip()
        if not body or re.match(r'(?i)^(?:re|fw|fwd|回复|转发)[:：]',body):
            continue
        match=SERIES.search(normalize(body.splitlines()[0]))
        if not match and row['location']!='EML +0':
            match=SERIES.search(normalize(row['title'].replace('\\','/').split('/')[-1]))
        if not match:
            continue
        label=match[1].strip(' -_【】')
        if not label or (label not in requested and not (scope and label in normalize(row['name']) and
                '日报' in row['name'] and not re.search('[a-z]{3,}',requested))):
            continue
        labels.add(label)
        text=normalize(body)
        stamp=STAMP.search(text)
        if not stamp:
            continue
        try:
            available = date(*map(int,stamp.groups()))
        except ValueError:
            continue
        if available != target:
            if available < target and (not previous or available>previous) and numbers(text):
                previous=available
            continue
        values=numbers(text)
        if not values:
            continue
        cutoff=CUTOFF.search(text)
        end=cutoff[2] if cutoff and cutoff[1].replace('/','-').replace('.','-')==target.isoformat() else ''
        hit={k:row[k] for k in ('name','ref','title','location','body')}
        identity=(row['folder'],row['title'])
        records[identity]=(hit,values,end)
    if not labels and '日报' not in requested:
        return None
    if len(labels)>1:
        return dict(daily=True,hits=[],answer='有多个日报系列，请明确产品或限定来源。')
    if not records:
        hint=f'此前最近可用的日报日期为 {previous}，可刷新邮件来源后重试。' if previous else ''
        return dict(daily=True,hits=[],answer=f'{target}：当前检索范围内没有找到这一天的日报数据。'+hint)
    options=list(records.values())
    if any(end=='23:59:59' for _,_,end in options):
        options=[r for r in options if r[2]=='23:59:59']
    # Use the explicit day-UV edition when the legacy report only has active UV.
    if 'activity' in keys or 'uv' in keys:
        if any('uv' in v for _,v,_ in options):
            options=[r for r in options if 'uv' in r[1]]
    unique={}
    for hit,values,_ in options:
        selected=[]
        for k in keys:
            if k=='activity':
                k='uv' if 'uv' in values else 'active' if 'active' in values else 'uv'
            selected.append((k,values.get(k)))
        unique.setdefault(tuple(selected),hit)
    hits,lines=[],[]
    for values,hit in unique.items():
        hits.append(hit)
        description='；'.join(f"{FIELD[k]} {v if v is not None else '未提供'}" for k,v in values)
        lines.append(f'{target}：{description}。[{len(hits)}]')
    if len(unique)>1:
        lines.append('同日版本数值不一致，已分别列出，请核对原文。')
    lines.append(f'\n覆盖当前可访问日报原文中的 1 个业务日期；同日重复/修订 {len(records)-1} 封。')
    return dict(daily=True,hits=hits,answer='\n'.join(lines))
