"""Optional systemd update worker. Install root-owned outside the plugin tree.
Invoke with python3 -I -S, absolute home, host unit, numeric uid and gid.
Only the supervisor may restart the configured unit. File and network operations
are performed in a separate process with the host's unprivileged identity.
"""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

REPO = 'FeiYi-od/dsh-companion'
LIB = ('lib/index.js', 'lib/client.js', 'lib/chat-pdf-worker.js')
LIMIT = 48 * 1024 * 1024


def require(ok):
    if not ok:
        raise ValueError('Update precondition failed')


def version(text):
    match = re.fullmatch(r'(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-m([1-9]\d{0,7}))?', text, re.ASCII)
    require(match)
    return tuple(int(part or 10**8) for part in match.groups())


def load(path):
    require(not path.is_symlink() and path.stat().st_size <= 1024 * 1024)
    return json.loads(path.read_bytes())


def save(path, value):
    with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as temp:
        json.dump(value, temp, ensure_ascii=False, indent=2)
        temp.flush()
        os.fsync(temp.fileno())
    os.replace(temp.name, path)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Unexpected API redirect')


def latest():
    api = 'https://api.github.com/repos/' + REPO + '/releases/latest'
    with urllib.request.build_opener(NoRedirect()).open(api, timeout=14) as response:
        return json.loads(response.read(1024 * 1024))


def verified_files(folder, ticket, release):
    target = ticket['version']
    require(version(target) > version(ticket['from']))
    tag = 'v' + target
    require(release['tag_name'] == tag and not release['draft'] and not release['prerelease'])
    name = 'dsh-companion-' + target + '.tgz'
    asset, = [x for x in release['assets'] if x['name'] == name]
    require(asset['browser_download_url'] == f'https://github.com/{REPO}/releases/download/{tag}/{name}')
    path = folder / 'release.tgz'
    require(not path.is_symlink() and path.stat().st_size == asset['size'] == ticket['size'] <= LIMIT)
    blob = path.read_bytes()
    require('sha256:' + hashlib.sha256(blob).hexdigest() == asset['digest'] == ticket['digest'])
    contents = {}
    allowed = set(LIB) | {'package.json', 'README.md', 'LICENSE', 'licenses/unpdf-and-pdfjs.txt',
                          'THIRD_PARTY_NOTICES.md', 'cordis.patch.yml'}
    with tarfile.open(fileobj=io.BytesIO(blob), mode='r:gz') as tar:
        for member in tar:
            key = member.name.removeprefix('package/')
            require(member.name.startswith('package/') and member.isfile() and key in allowed and key not in contents)
            require(member.size <= LIMIT and member.offset_data + member.size <= 2 * LIMIT)
            contents[key] = tar.extractfile(member).read()
    require(set(contents) == allowed)
    package = json.loads(contents['package.json'])
    require(package['name'] == 'dsh-companion' and package['version'] == target)
    return contents


def prepare(home, folder, ticket):
    plugin = home / 'plugin'
    require(not plugin.is_symlink() and not (plugin / 'lib').is_symlink())
    manifest = load(plugin / 'package.json')
    require(manifest['name'] == 'dsh-companion' and manifest['version'] == ticket['from'])
    require(-10 < time.time() - ticket['timestamp'] / 1000 < 180)
    contents = verified_files(folder, ticket, latest())
    incoming = json.loads(contents['package.json'])
    for key in ('dependencies', 'engines', 'dsh', 'peerDependencies', 'optionalDependencies'):
        require(manifest.get(key) == incoming.get(key))
    for name, sql in [('companion.db', "select count(*) from companion_creative_job where status='running'"),
                      ('deferred-inbox/messages.db', "select count(*) from inbox where state='sending'")]:
        db = home / 'data' / name
        if db.is_file():
            with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True, timeout=2) as reader:
                require(reader.execute(sql).fetchone()[0] == 0)
    # The local persona, host patch and all deployment-specific files stay local.
    stage = Path(tempfile.mkdtemp(prefix='.update-', dir=home))
    try:
        shutil.copytree(plugin, stage, symlinks=True, dirs_exist_ok=True)
        for name in LIB:
            path = stage / name
            require(not path.is_symlink() and path.is_file())
            path.write_bytes(contents[name])
        save(stage / 'package.json', {**manifest, 'version': ticket['version']})
        backup = home / 'deploy-backups'
        backup.mkdir(exist_ok=True, mode=0o700)
        require(not backup.is_symlink())
        dest = Path(tempfile.mkdtemp(prefix='auto-' + ticket['from'] + '-', dir=backup))
        save(folder / 'swap.json', {'backup': dest.name, 'version': ticket['version']})
        (folder / 'running.json').unlink(missing_ok=True)
        plugin.rename(dest / 'plugin')
        try:
            stage.rename(plugin)
        except Exception:
            (dest / 'plugin').rename(plugin)
            raise
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def undo(home, folder):
    state = load(folder / 'swap.json')
    require(re.fullmatch(r'auto-[a-z0-9._-]+', state['backup']))
    backup = home / 'deploy-backups' / state['backup']
    require((backup / 'plugin').is_dir())
    plugin = home / 'plugin'
    if plugin.exists():
        plugin.rename(backup / 'failed')
    (backup / 'plugin').rename(plugin)
    (folder / 'running.json').unlink(missing_ok=True)


def worker(home, action):
    folder = home / 'data/updates'
    path = folder / 'request.json'
    if action == 'undo':
        undo(home, folder)
        return
    if action in ('failed', 'done'):
        try:
            ticket = load(path)
            save(folder / 'result.json', {'ok': action == 'done', 'from': ticket['from'], 'version': ticket['version']})
        finally:
            (folder / 'swap.json').unlink(missing_ok=True)
            path.unlink(missing_ok=True)
        return
    ticket = load(path)
    if action == 'prepare':
        require(not (folder / 'swap.json').exists())
        prepare(home, folder, ticket)
    elif action == 'health':
        for _ in range(45):
            time.sleep(1)
            try:
                running = load(folder / 'running.json')
                if running['version'] == ticket['version']:
                    os.kill(int(running['pid']), 0)
                    time.sleep(3)
                    os.kill(int(running['pid']), 0)
                    return
            except (OSError, KeyError, ValueError):
                pass
        raise TimeoutError('Host did not report the requested version')
    else:
        raise ValueError('Unknown action')


def supervise(home, unit, uid, gid):
    require(uid > 0 and gid > 0 and home.is_absolute() and re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.@-]*\.service', unit))

    def child(action, limit=45):
        try:
            return subprocess.run([sys.executable, '-I', '-S', __file__, str(home), action],
                                  user=uid, group=gid, extra_groups=[], timeout=limit, check=False).returncode == 0
        except subprocess.TimeoutExpired:
            return False

    def service(command):
        try:
            return subprocess.run(['/usr/bin/systemctl', command, unit], timeout=45, check=False).returncode == 0
        except subprocess.TimeoutExpired:
            return False

    ok = (child('prepare') and service('restart') and child('health', 55) and service('is-active'))
    if not ok and child('undo'):
        service('restart')
    if not child('done' if ok else 'failed') or not ok:
        raise SystemExit(1)


if __name__ == '__main__':
    os.umask(0o077)
    if os.geteuid() == 0:
        supervise(Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))
    else:
        worker(Path(sys.argv[1]), sys.argv[2])
