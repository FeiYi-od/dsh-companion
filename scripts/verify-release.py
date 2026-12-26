"""Offline packaging test. This does not authenticate downloads from a remote server."""
from pathlib import Path
from tempfile import TemporaryDirectory
import hashlib
import json
import runpy
import shutil
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]


def verify(path):
    worker = runpy.run_path(str(ROOT / 'scripts/companion-update.py'))
    local = json.loads((ROOT / 'package.json').read_text(encoding='utf8'))
    version = local['version']
    tag = 'v' + version
    name = f'dsh-companion-{version}.tgz'
    asset = {
        'name': name, 'size': path.stat().st_size,
        'digest': 'sha256:' + hashlib.sha256(path.read_bytes()).hexdigest(),
        'browser_download_url': f"https://github.com/{worker['REPO']}/releases/download/{tag}/{name}",
    }
    ticket = {**asset, 'version': version, 'from': '0.0.1'}
    release = {'tag_name': tag, 'assets': [asset], 'draft': False, 'prerelease': False}
    with TemporaryDirectory() as folder:
        shutil.copyfile(path, Path(folder) / 'release.tgz')
        files = worker['verified_files'](Path(folder), ticket, release)
        for rel, blob in files.items():
            if rel == 'package.json':
                continue  # pnpm normalizes the manifest
            if (ROOT / rel).read_bytes() != blob:
                raise ValueError('Stale file: ' + rel)
    subprocess.run([sys.executable, '-B', str(ROOT / 'scripts/release-privacy.py'), str(path)], check=True)
    print(tag, len(files), 'files,', asset['digest'])


if __name__ == '__main__':
    manifest = json.loads((ROOT / 'package.json').read_text(encoding='utf8'))
    verify(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / f"dsh-companion-{manifest['version']}.tgz")
