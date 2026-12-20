"""The importer checks every downloaded file against the pinned commit's digests. No download, no model, no network."""
import hashlib
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'vla'))
import vla_demo as demo   # noqa: E402

blob = lambda data: hashlib.sha1(f'blob {len(data)}\0'.encode() + data).hexdigest()


class Manifest(unittest.TestCase):
    def setUp(self):
        self.folder = Path(tempfile.mkdtemp())
        self.files = {'config.json': b'{"type": "act"}', 'model.safetensors': b'weights'}
        for name, data in self.files.items():
            (self.folder / name).write_bytes(data)
        self.info = SimpleNamespace(siblings=[
            SimpleNamespace(rfilename='config.json', blob_id=blob(self.files['config.json']), lfs=None, size=15),
            SimpleNamespace(rfilename='model.safetensors', blob_id='0' * 40, lfs=SimpleNamespace(sha256=hashlib.sha256(b'weights').hexdigest()), size=7),
            SimpleNamespace(rfilename='README.md', blob_id='1' * 40, lfs=None, size=1),
        ])

    def test_records_the_sha256_of_every_checked_file(self):
        out = demo.manifest(self.folder, demo.expected_digests(self.info), ['config.json', 'model.safetensors'], prefix='backbone:')
        self.assertEqual(out, {f'backbone:{n}': hashlib.sha256(d).hexdigest() for n, d in self.files.items()})

    def test_a_changed_or_missing_file_is_refused(self):
        expected = demo.expected_digests(self.info)
        (self.folder / 'config.json').write_bytes(b'{"type": "evil"}')
        with self.assertRaises(demo.Refused) as changed:
            demo.manifest(self.folder, expected, ['config.json'])
        self.assertEqual(changed.exception.code, 'INTEGRITY_MISMATCH')
        with self.assertRaises(demo.Refused):
            demo.manifest(self.folder, expected, ['README.md'])


if __name__ == '__main__':
    unittest.main()
