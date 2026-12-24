"""Read-only knowledge tools shared by MCP and the explicitly enabled local agent."""
import contextlib
import sqlite3
import json

TOOLS = {
    'kb_search': ('Search scoped excerpts and return references.', 'query'),
    'kb_evidence': ('Fetch an original excerpt by its exact reference.', 'ref'),
    'kb_statistics': ('Compute daily report metrics with business dates and coverage.', 'query'),
    'kb_threads': ('Find local email threads by project or sender.', 'query'),
    'kb_decision': ('Find the last explicit decision in a matching thread.', 'query'),
    'kb_topics': ('List auto-organized topics visible in the selected sources.', None),
    'kb_sources': ('List enabled sources in this grant.', None),
}


def schemas():
    for name,(description,arg) in TOOLS.items():
        properties={arg:dict(type='string',minLength=1,maxLength=400)} if arg else {}
        yield dict(name=name,description=description,annotations=dict(readOnlyHint=True,destructiveHint=False,openWorldHint=False),
                   inputSchema=dict(type='object',properties=properties,required=list(properties),additionalProperties=False))


def call(data,scope,name,args):
    import daily,periods,organize,ranking
    from worker import tokens
    param=TOOLS[name][1]
    if not isinstance(args,dict) or set(args) != ({param} if param else set()):
        raise ValueError('arguments')
    if param and (not isinstance(args[param],str) or not 0<len(args[param].strip())<=400):
        raise ValueError('value')
    with contextlib.closing(sqlite3.connect((data/'index.sqlite').as_uri()+'?mode=ro',uri=True)) as db:
        db.row_factory=sqlite3.Row
        db.execute('PRAGMA query_only=ON')
        db.execute('BEGIN')
        rows=[dict(r) for r in db.execute("SELECT id,name,kind,files FROM folders WHERE enabled=1 AND (?='' OR id=?)",(scope,scope))]
        if name=='kb_sources':
            return dict(sources=rows)
        if not rows:
            raise ValueError('disabled')
        if name=='kb_evidence':
            hit=db.execute("""SELECT f.name,p.title,p.ref,p.location,p.body FROM parts p
              JOIN folders f ON p.folder=f.id WHERE f.enabled=1 AND (?='' OR f.id=?) AND p.ref=?""",
              (scope,scope,args['ref'])).fetchone()
            if not hit:
                raise ValueError('scope')
            return dict(hit)
        if name=='kb_topics':
            topics=organize.automatic(db,scope)
            return dict(topics=[dict(name=t['name'],kind=t['kind'],count=t['count']) for t in topics[:60]])
        query=args['query']
        if name=='kb_statistics':
            result=periods.lookup(db,query,scope) or daily.lookup(db,query,scope)
            if not result:
                return dict(answer='请指定日报名称、时间和指标。')
            if result.get('table'):
                table=result['table']
                return dict(answer=result['answer'],rows=table['rows'][:31],truncated=len(table['rows'])>31,
                            refs=[v['ref'] for v in table['versions'][:31]])
            return result
        if name=='kb_threads':
            return organize.dispatch(db,'threads',dict(query=query,id=scope))
        intent=organize.interpret(db,query,scope)
        if intent.get('clarification'):
            return intent
        if name=='kb_decision':
            return organize.decisions(db,scope,intent['query']+' 最终决定',intent['author']) or dict(answer='未找到明确决定。')
        return dict(hits=ranking.search(db,intent['query'],scope,6,tokens,intent['author']))
