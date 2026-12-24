"""Check automatic recognition on a synthetic profile without reading the current user's mail."""
import os
import sqlite3
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'packages/knowledge'))
from mail_sources import discover, mail_locations
from worker import check_root, linked


def exercise():
    with TemporaryDirectory(prefix='ace-profile-') as directory:
        home = Path(directory).resolve()
        data = home / 'state'
        known = mail_locations(home, {})
        coremail = home / 'AppData/Roaming/Coremail'
        assert coremail in known['coremail']
        assert home / 'Documents/Outlook Files' in known['outlook']
        inbox = coremail / 'test' / 'mails' / 'inbox'
        fox = home / 'Documents/Foxmail/Storage/Example'
        docs = home / 'Documents/Project'
        eml = home / 'Downloads/EML'
        for folder in [inbox, fox, docs, eml]:
            folder.mkdir(parents=True)
            (folder / 'sample.eml').write_bytes(b'Subject: fixture\r\n\r\nHello')
        (inbox / 'sample.data').write_bytes(b'not a message')
        # Restrict discovery to fixture paths, even on machines with a real desktop client.
        with patch('mail_sources.mail_locations', return_value={
                key:[p for p in locations if p.is_relative_to(home)] for key,locations in known.items()
        }), patch('pathlib.Path.read_bytes', side_effect=AssertionError('read mail during preview')), \
                patch('sqlite3.connect', side_effect=AssertionError('opened DB during preview')):
            scan = discover('auto', None, data, check_root, linked)
            assert {item['client'] for item in scan['items']} == {'coremail','foxmail','eml'}
            assert sum(item['count'] for item in scan['items']) == 4
            assert not scan['limited']
            assert len(discover('coremail',None,data,check_root,linked)['items']) == 1
            assert not discover('outlook',None,data,check_root,linked)['items']
            assert not data.exists()
    print('PASS automatic discovery, client selection and metadata-only preview')


if __name__ == '__main__':
    exercise()
