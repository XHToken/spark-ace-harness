"""Connect a trusted, separately installed mailkb reader to the local application only."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('directory', type=Path, help='Trusted mailkb package directory')
    parser.add_argument('--home', type=Path, default=Path(os.environ.get('SPARKACEHARNESS_HOME') or
                                                         Path.home() / '.sparkaceharness'))
    parser.add_argument('--replace', action='store_true', help='Refresh a previously pinned version')
    args = parser.parse_args()
    folder = args.directory.resolve(strict=True)
    home = args.home.resolve()
    if folder.name != 'mailkb' or str(folder).startswith(('\\\\', '//')):
        parser.error('Choose an installed local mailkb directory')
    files = {}
    for name in ('__init__.py','folders.py','inventory.py','mail_formats.py'):
        source = folder / name
        if source.is_symlink() or not source.is_file():
            parser.error('Incomplete mailkb installation')
        files[name] = hashlib.sha256(source.read_bytes()).hexdigest()
    if home.is_relative_to(Path(__file__).resolve().parents[1]):
        parser.error('Keep local settings outside the source repository')
    home.mkdir(mode=0o700, parents=True, exist_ok=True)
    target = home / 'coremail-reader.json'
    data = json.dumps(dict(directory=str(folder), files=files))
    if target.exists() and not args.replace:
        if target.read_text(encoding='utf8') != data:
            parser.error('Existing configuration left unchanged. Review before --replace.')
        print('Reader already configured')
        return
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf8', dir=home, delete=False) as stream:
        stream.write(data)
    os.replace(stream.name,target)
    print('Configured local metadata reader. No mail opened.')


if __name__ == '__main__':
    main()
