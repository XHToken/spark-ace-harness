"""Run with python -I -B examples/local-library/test_server.py."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import server


class ScopedLibraryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name) / 'notes'
        self.root.mkdir()
        self.note = self.root / 'project.md'
        self.note.write_text('Project Orbit\n确认交付日期为五月。', encoding='utf-8')
        self.library = server.Library(server.canonical_root(self.root))

    def test_alias_parent_is_canonical_but_nested_links_are_excluded(self):
        parent = self.root.parent
        alias = parent / 'alias'
        real = parent / 'real'
        real.mkdir()
        self.root = self.root.rename(real / 'notes')
        other = parent / 'other'
        other.mkdir()
        outside = other / 'not-visible.txt'
        outside.write_text('Orbit hidden')
        try:
            if os.name == 'nt':
                # Directory junctions do not need Windows developer mode.
                subprocess.run(['node', '-e',
                    "const fs=require('node:fs'); for(const [target,link] of JSON.parse(process.argv[1])) "
                    "fs.symlinkSync(target,link,'junction')",
                    json.dumps([[str(real), str(alias)], [str(other), str(self.root/'link')]])],
                    check=True, timeout=10)
                os.link(outside, self.root / 'outside.txt')
            else:
                alias.symlink_to(real, target_is_directory=True)
                (self.root / 'link').symlink_to(other, target_is_directory=True)
                (self.root / 'outside.txt').symlink_to(outside)
        except OSError as exc:
            self.skipTest(f'Creating links is unavailable on this host ({exc.errno})')
        root = server.canonical_root(alias / 'notes')
        self.assertEqual(root, self.root.resolve())
        hits = server.Library(root).search('Orbit')['hits']
        self.assertEqual([item['file'] for item in hits], ['project.md'])

    def test_invalid_and_changed_references(self):
        hit = self.library.search('交付日期')['hits'][0]
        self.assertEqual(hit, self.library.evidence(hit['ref']))
        with self.assertRaises(KeyError):
            self.library.evidence('../other')
        self.note.write_text('replacement')
        with self.assertRaises(ValueError):
            self.library.evidence(hit['ref'])

    def test_file_scope_and_result_budget(self):
        for name in ['.hidden.md', 'untouched.exe', 'different.bin']:
            (self.root / name).write_text('indigo')
        self.assertEqual(self.library.search('indigo')['hits'], [])
        for i in range(8):
            (self.root / f'{i}.txt').write_text('indigo')
        results = self.library.search('indigo')
        self.assertTrue(results['truncated'])
        self.assertEqual(len(results['hits']), 6)

    def test_protocol_and_redacted_diagnostics(self):
        calls = [
            {'id': 1, 'method': 'initialize', 'params': {'protocolVersion': '2025-06-18'}},
            {'method': 'notifications/initialized'},
            {'id': 2, 'method': 'tools/list'},
            {'id': 3, 'method': 'tools/call', 'params': {'name': 'kb_search', 'arguments': {'query': 'Orbit'}}},
            {'id': 4, 'method': 'tools/call', 'params': {'name': 'kb_search',
              'arguments': {'query': 'private-marker', 'path': '../other'}}},
        ]
        for allowed in ['0', '1']:
            child = subprocess.run(
                [sys.executable, '-I', '-B', server.__file__, '--root', str(self.root)],
                env={**os.environ, 'SPARKACEHARNESS_LOCAL_ONLY': allowed}, capture_output=True, check=True,
                input=('\n'.join(map(json.dumps, calls)) + '\n').encode(), timeout=15)
            results = [json.loads(line)['result'] for line in child.stdout.splitlines()]
            self.assertEqual(len(results), 4)
            self.assertTrue(all(t['annotations']['readOnlyHint'] for t in results[1]['tools']))
            if allowed == '1':
                self.assertIn('Orbit', results[2]['content'][0]['text'])
            else:
                self.assertTrue(results[2]['isError'])
            self.assertTrue(results[3]['isError'])
            self.assertNotIn(b'private-marker', child.stderr + child.stdout)
            self.assertNotIn(str(self.root).encode(), child.stderr + child.stdout)
            self.assertLess(len(child.stderr), 400)
            self.assertIn(b'ValueError' if allowed == '1' else b'PermissionError', child.stderr)


if __name__ == '__main__':
    unittest.main()
