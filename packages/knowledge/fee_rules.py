"""Apply only explicit, parseable rows of a retrieved fee schedule."""
from decimal import Decimal
import operator
import re
import unicodedata

from quantities import number

NUM=r'(?:\d+(?:\.\d+)?[万亿]?|[零〇一二两三四五六七八九十百千][零〇一二两三四五六七八九十百千万亿]*)'
OPS={'超过':operator.gt,'大于':operator.gt,'少于':operator.lt,'小于':operator.lt,
     '不少于':operator.ge,'至少':operator.ge,'不超过':operator.le,'至多':operator.le,
     '>=':operator.ge,'<=':operator.le,'>':operator.gt,'<':operator.lt,'≥':operator.ge,'≤':operator.le}
BOUND=re.compile('('+'|'.join(sorted(OPS,key=len,reverse=True))+r')\s*('+NUM+r')\s*(条|个|次|台|人|款)?')
QUANTITY=re.compile('('+NUM+r')\s*(条|个|次|台|人|款)')
PRICE=re.compile(r'(.{1,60}?)\s+(\d+(?:\.\d+)?)\s*(元(?:/月)?|美元|人民币)?$')


def options(query,lines):
    rows=[]
    for line in lines:
        m=PRICE.fullmatch(line)
        if not m or re.search('大于|超过|少于|小于',m[1]):
            continue
        required=bool(re.search(r'\(\s*必选\s*\)',m[1]))
        label=re.sub(r'\(\s*(?:必选|选配|可选)\s*\)','',m[1]).strip()
        if required or (len(label)>=2 and label in query):
            rows.append((label,required,Decimal(m[2]),m[3]))
    req=[r[0] for r in rows if r[1]]
    other=[r[0] for r in rows if not r[1]]
    if not req or not other or len(set(req+other))!=len(rows):
        return
    answer=['明确必选：'+'、'.join(req)+'。[1]','本次另选（原表未标为必选）：'+'、'.join(other)+'。[1]']
    if re.search(r'不要|不选|排除|不含|不需要|不加',query):
        return
    if len({r[3] for r in rows})==1:
        answer.append('以上功能标价小计：'+' + '.join(str(r[2]) for r in rows)+' = '+
                      str(sum(r[2] for r in rows))+(rows[0][3] or '')+'。[1]')
    if not any(re.search(r'每月|元/月|按月|月费',line) for line in lines):
        answer.append('所引条款未明确按月计费，不能据此确定每月实付金额。[1]')
    else:
        answer.append('实际费用还需核对适用条件。[1]')
    return answer


def tiers(query,lines):
    groups=[]
    for part in re.split(r'[;。?!\n]',query):
        part=part.split(':')[-1].strip()
        values=QUANTITY.findall(re.sub('^另一条','',part))
        if len(values)>=2 and len({v[1] for v in values})==len(values):
            groups.append((part,{unit:number(n) for n,unit in values}))
        elif values and re.search('每天|每日|每月|每年|每周',part):
            return
    if not groups:
        return
    rules=[]
    for line in lines:
        bounds=list(BOUND.finditer(line))
        if len(bounds)<2:
            continue
        joins=[line[a.end():b.start()] for a,b in zip(bounds,bounds[1:])]
        if all('或' in j and '且' not in j for j in joins):
            combine=any
        elif all('且' in j and '或' not in j for j in joins):
            combine=all
        else:
            return
        name=line.split()[0]
        outcome=line[bounds[-1].end():].strip(' ,|')
        if not outcome or not re.search('收|费|分摊|计价|免费',outcome):
            continue
        term=re.search(r'(?:前|首)\s*('+NUM+r')\s*个?月',line)
        if re.search('仅限|除外|特殊|另有',line):
            return
        rules.append((name,bounds,combine,outcome,term[0] if term else None))
    if len(rules)<2:
        return
    result=[]
    inferred=False
    for part,values in groups:
        matches=[]
        for name,bounds,combine,outcome,term in rules:
            period=re.search('每天|每日|每月|每年|每周',bounds[0].string)
            if period and period[0].replace('每日','每天') not in part.replace('每日','每天'):
                return
            if term and not re.search('刚接入|刚刚接入|新接入|新业务',part):
                continue
            checks=[]
            used=set()
            for m in bounds:
                unit=m[3]
                if not unit and m[2][-1] in '万亿':
                    candidates=[u for u in values if u not in {x[3] for x in bounds}]
                    if len(candidates)!=1:
                        return
                    unit=candidates[0]
                    inferred=True
                if unit not in values or unit in used:
                    return
                used.add(unit)
                checks.append(OPS[m[1]](values[unit],number(m[2])))
            if combine(checks):
                matches.append((name,outcome,term))
        if not matches:
            result.append(part+'：未匹配明确档位，请核对边界条件。[1]')
        else:
            matches.sort(key=lambda r: not r[2])
            regular=[name+'，'+cost for name,cost,term in matches if not term]
            initial=[name+'（'+term+'）'+cost for name,cost,term in matches if term]
            if len(regular)>1 or len(initial)>1:
                return
            desc=initial+[(('期满后若规模不变，适用' if initial else '')+r) for r in regular]
            result.append(part+'：'+'；'.join(desc)+'。[1]')
    if inferred:
        result.append('原表的数量级未标明单位，以上按与提问相同的计量单位比较。[1]')
    return result


def resolve(query,hits):
    q=unicodedata.normalize('NFKC',query)
    if not re.search('收费|计费|费用|要付|价格|多少钱',q):
        return
    func=options if '必选' in q else tiers
    matches={}
    selectors=re.findall(r'[a-z][a-z0-9_]{2,}',q.casefold())
    for h in hits:
        if selectors and not any(s in (h['title']+' '+h['body']).casefold() for s in selectors):
            continue
        if not re.search('收费|计费|价格|费用',h['body']):
            continue
        lines=[re.sub(r'(?<=\d)\s+(?=[万亿])','',unicodedata.normalize('NFKC',s).strip())
               for s in h['body'].splitlines()]
        try:
            answer=func(q,lines)
        except (ValueError,ArithmeticError):
            continue
        if answer:
            matches[tuple(answer)]=h
    if len(matches)==1:
        answer,h=next(iter(matches.items()))
        return dict(direct=True,kind='pricing',answer='\n'.join(answer),hits=[h])
