"""Verify inputs to optional model summaries without loading a personal profile."""
import sqlite3
import sys
from tempfile import TemporaryDirectory
from pathlib import Path
from pptx import Presentation
from pptx.util import Inches

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/'packages/knowledge'))
from worker import execute, guard


def run():
    with TemporaryDirectory(prefix='ace-notes-') as tmp:
        root=Path(tmp).resolve()
        data=root/'state'
        folder=root/'demo'
        folder.mkdir()
        (folder/'query.sql').write_text('SELECT 1 AS fixturedata', encoding='utf-8')
        ppt=Presentation()
        slide=ppt.slides.add_slide(ppt.slide_layouts[6])
        slide.shapes.add_textbox(Inches(1), Inches(1), Inches(2), Inches(1)).text='模拟幻灯片'
        ppt.save(folder/'test.pptx')
        (folder/'old.eml').write_bytes(b'MIME-Version: 1.0\r\nSubject: test\r\nContent-Type: multipart/related;\r\n boundary=---=_CM_abc\r\n\r\n-----=_CM_abc\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<p>repairedtext</p>\r\n-----=_CM_abc--\r\n')
        sys.addaudithook(guard)
        with sqlite3.connect(':memory:') as db:
            docs=execute(db,data,'add',dict(path=str(folder)))
            assert docs[0]['files']==2
            execute(db,data,'mail',dict(selections=[dict(path=str(folder),client='eml',recursive=False)]))
            for token in ['fixturedata','模拟幻灯片','repairedtext']:
                result=execute(db,data,'search',dict(query=token))
                assert len(result)==1 and token in result[0]['body']
            assert db.execute('SELECT count(*) FROM kb_documents').fetchone()[0]==3
            db.execute('DELETE FROM kb_documents')
            db.execute('DELETE FROM kb_manifest')
            execute(db,data,'prepareNotes',{})
            assert db.execute('SELECT count(*) FROM kb_documents').fetchone()[0]==3
            assert db.execute('SELECT count(*) FROM kb_notes').fetchone()[0]==0
        print('PASS PPTX, SQL, historical multipart mail and offline upgrade')


if __name__=='__main__':
    run()
