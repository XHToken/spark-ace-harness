"""Offline stdio MCP contract test with two non-sensitive, unrelated scopes."""
from pathlib import Path
import sys, json, tempfile, subprocess, sqlite3, hashlib
base=Path(__file__).resolve().parents[1]/'packages'/'knowledge'
sys.path.insert(0,str(base))
from worker import execute
with tempfile.TemporaryDirectory(prefix='ace-mcp-') as temp:
    home=Path(temp).resolve()
    data=home/'knowledge'
    data.mkdir()
    file=data/'index.sqlite'
    db=sqlite3.connect(file)
    with db:
        for folder in ('apple','banana'):
            path=home/folder
            path.mkdir()
            (path/'report.txt').write_text('test '+folder)
            execute(db,data,'add',{'path':str(path)})
        key=db.execute("SELECT id FROM folders WHERE name='apple'").fetchone()[0]
        ref=db.execute("SELECT ref FROM parts WHERE folder!=?",(key,)).fetchone()[0]
    db.close()
    digest=hashlib.sha256(file.read_bytes()).digest()
    messages=[]
    def send(method,params):
        messages.append(json.dumps(dict(id=len(messages),jsonrpc='2.0',method=method,params=params)))
    send('initialize',{'protocolVersion':'2025-06-18'})
    send('tools/list',{})
    for name,args in [('kb_search',dict(query='test')),('kb_evidence',dict(ref=ref)),('kb_sources',{}),('delete',{})]:
        send('tools/call',dict(name=name,arguments=args))
    proc=subprocess.run([sys.executable,'-I','-B',str(base/'mcp_server.py'),'--home',str(home),'--source',key],
        input='\n'.join(messages)+'\n',text=True,capture_output=True,check=True,timeout=90)
    answers=[json.loads(line)['result'] for line in proc.stdout.splitlines()]
    assert len(answers[1]['tools'])==7 and all(t['annotations']['readOnlyHint'] for t in answers[1]['tools'])
    assert 'apple' in str(answers[2]) and 'banana' not in str(answers)
    assert answers[3]['isError'] and answers[5]['isError']
    assert hashlib.sha256(file.read_bytes()).digest()==digest
    print('PASS MCP stdio handshake, tool schema, scoped search, cross-source rejection, read-only database')
