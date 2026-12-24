"""Temporary synthetic mailbox, no existing user profile or network required."""
import sqlite3
import tempfile
import sys
from pathlib import Path
from unittest.mock import patch
from email.message import EmailMessage
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'packages/knowledge'))
import worker
import mail_batches
import readonly

with tempfile.TemporaryDirectory(prefix='ace-large-') as tmp:
    home=Path(tmp).resolve()
    folder=home/'mail'
    folder.mkdir()
    data=home/'knowledge'
    data.mkdir()
    db=sqlite3.connect(data/'index.sqlite')
    def make(n,subject,text,sender='Li <li@example.invalid>',reply=''):
        m=EmailMessage()
        m['Date']=f'Mon, 21 Dec 2026 08:{n%60:02}:00 +0800'
        m['Message-ID']=f'<{n}@example.invalid>'
        if reply:m['In-Reply-To']=reply
        m['Subject']=subject
        m['From']=sender
        m.set_content(text)
        (folder/f'{n:05}.eml').write_bytes(m.as_bytes())
    make(1,'Orchid timeline','We could consider March.')
    make(2,'Re: Orchid timeline','最终确认改为五月。','Li <another@example.invalid>','<1@example.invalid>')
    make(3,'Re: Orchid timeline','收到，谢谢。\n-----原始邮件-----\n最终确认改为三月。',reply='<2@example.invalid>')
    for n in range(4,2010):
        (folder/f'{n:05}.eml').write_text(f'Subject: Routine {n}\n\nSynthetic message {n}.')
    params=dict(selections=[dict(path=str(folder),client='eml',recursive=False)])
    def stop(kind,done,total):
        if done==205:raise InterruptedError()
    try:
        with db,patch.object(worker,'report',stop):
            worker.execute(db,data,'mail',params)
    except InterruptedError:pass
    assert db.execute('SELECT count(*) FROM mail_stage').fetchone()[0]==200
    assert not db.execute('SELECT count(*) FROM parts').fetchone()[0]
    with db,patch.object(worker,'chunks',wraps=worker.chunks) as parser:
        rows=worker.execute(db,data,'mail',params)
        assert rows[0]['files']==2009 and parser.call_count==1809,parser.call_count
    key=rows[0]['id']
    def ask(text):
        return worker.execute(db,data,'search',dict(query=text,daily=True,id=key))
    with db:
        assert db.execute('SELECT count(*) FROM mail_stage').fetchone()[0]==0
        worker.execute(db,data,'alias',dict(kind='project',name='Orchid',aliases=['兰花']))
        worker.execute(db,data,'alias',dict(kind='person',name='li@example.invalid',aliases=['小李']))
        ref=ask('兰花最终决定是什么')
        assert '五月' in ref['answer'] and '三月' not in ref['answer'], ref
        assert len(ask('Li 的邮件')['choices'])==2
        assert ask('小李的邮件')
        assert any(t['kind']=='project' and t['count']==3 for t in worker.execute(db,data,'automatic',{}))
        assert worker.execute(db,data,'threads',dict(query='兰花'))['items'][0]['count']==3
    assert readonly.call(data,key,'kb_search',dict(query='兰花'))['hits']
    assert '五月' in readonly.call(data,key,'kb_decision',dict(query='兰花'))['answer']
    with db:worker.execute(db,data,'toggle',dict(id=key))
    assert not readonly.call(data,key,'kb_sources',{})['sources']
    db.close()
    print('PASS 2009 emails, paused at 205, 200 reused, 1809 resumed, aliases, decisions, sender ambiguity, automatic topics, read-only tools')
