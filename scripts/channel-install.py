"""DSH web channel installer for a single Linux host. Run this root-owned file
with python3 -I -S. Only the service supervisor runs as root. All package,
network, dependency, profile and backup operations run as the DSH user.
"""
import hashlib
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import socket
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request
import urllib.error

SOURCE = 'https://raw.githubusercontent.com/FeiYi-od/dsh-channel-plugins/main/'
PORTS = {'bilibili': 6721, 'wechat': 6722, 'zhihu': 6731, 'douyin': 6732, 'xiaoheihe': 6741, 'tieba': 6742}
LIMIT = 25 * 1024 * 1024


def require(ok):
    if not ok:
        raise ValueError('Channel installation precondition failed')


def regular(path, limit=1024 * 1024):
    require(path.resolve() == path and path.is_file() and path.stat().st_size <= limit)
    return path.read_bytes()


def read(path):
    return json.loads(regular(path))


def save(path, value, mode=0o600):
    with tempfile.NamedTemporaryFile('wb', dir=path.parent, delete=False) as temp:
        os.fchmod(temp.fileno(), mode)
        temp.write(value if isinstance(value, bytes) else (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode())
        temp.flush()
        os.fsync(temp.fileno())
    os.replace(temp.name, path)


def version(text):
    require(re.fullmatch(r'(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}', text, re.ASCII))
    return tuple(map(int, text.split('.')))


class Direct(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('Unexpected redirect')


def fetch_catalog():
    with urllib.request.build_opener(Direct()).open(SOURCE + 'catalog.json', timeout=15) as response:
        return json.loads(response.read(1024 * 1024))


def verify(ticket, blob, catalog):
    name = ticket['id']
    platform = name.removeprefix('dsh-channel-')
    require(platform in PORTS and name == 'dsh-channel-' + platform)
    target = ticket['version']
    version(target)
    plugin, = [p for p in catalog['plugins'] if p['id'] == name]
    require(plugin['version'] == target and plugin['platform'] == platform)
    require(plugin['downloadUrl'] == SOURCE + 'packages/' + name + '-' + target + '.tgz')
    require(len(blob) <= LIMIT and hashlib.sha256(blob).hexdigest() == ticket['sha256'] == plugin['sha256'])
    required = {'package.json', 'lib/index.js', 'cordis.patch.yml'}
    if platform == 'tieba':
        required.update({'lib/tieba.py', 'requirements.txt'})
    allowed = required | {'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md'}
    contents = {}
    with tarfile.open(fileobj=io.BytesIO(blob), mode='r:gz') as archive:
        for member in archive:
            key = member.name.removeprefix('package/')
            path = PurePosixPath(key)
            require(member.isfile() and member.name == 'package/' + key and str(path) == key and not path.is_absolute())
            require('..' not in path.parts and '\\' not in key and key not in contents and len(contents) < 512)
            require(key in allowed or (platform == 'bilibili' and key.startswith('lib/vendor/')))
            require(0 <= member.size <= LIMIT and member.offset_data + member.size <= 2 * LIMIT)
            contents[key] = archive.extractfile(member).read()
    require(required <= contents.keys())
    package = json.loads(contents['package.json'])
    require(package['name'] == name and package['version'] == target and package['main'] == 'lib/index.js')
    require(package['dsh']['bundle']['patch'] == './cordis.patch.yml')
    require(package.get('dependencies', {}) == ({'douyin-im': '1.1.0'} if platform == 'douyin' else {}))
    return contents


def dependencies(root, platform, stage):
    node = root / 'node/bin/node'
    env = {'PATH': str(node.parent) + ':/usr/bin:/bin', 'LANG': 'C.UTF-8', 'HOME': str(stage.parent),
           'npm_config_userconfig': '/dev/null', 'npm_config_registry': 'https://registry.npmjs.org/'}

    def run(args, timeout=90):
        subprocess.run(args, cwd=stage, env=env, capture_output=True, check=True, timeout=timeout)

    run([node, '--check', 'lib/index.js'], 15)
    if platform == 'douyin':
        npm = root / 'node/lib/node_modules/npm/bin/npm-cli.js'
        with tempfile.TemporaryDirectory(dir=stage.parent) as tmp:
            env['npm_config_cache'] = tmp
            run([node, npm, 'install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund',
                 '--no-package-lock', '--no-save', '--fetch-retries=1', '--fetch-timeout=30000', 'douyin-im@1.1.0'])
        run([node, '--input-type=module', '-e',
             'const sdk=await import("douyin-im");if(typeof sdk.createClient!=="function")process.exit(1)'], 15)
    elif platform == 'tieba':
        require(regular(stage / 'requirements.txt').strip() == b'aiotieba==4.9.0')
        venv = root / 'dsh-channel-tieba/venv'
        require(venv.resolve() == venv)
        python = venv / 'bin/python3'
        if not venv.exists():
            run([sys.executable, '-I', '-m', 'venv', '--without-pip', venv])
        try:
            run([python, '-I', '-c', 'import aiotieba,importlib.metadata;assert importlib.metadata.version("aiotieba")=="4.9.0"'])
        except subprocess.CalledProcessError:
            run([sys.executable, '-I', '-m', 'pip', '--python', python, 'install', '--only-binary=:all:',
                 '--disable-pip-version-check', '--no-cache-dir', 'aiotieba==4.9.0'])
            run([python, '-I', '-c', 'import aiotieba'])


def idle(home):
    require(not (home / 'data/updates/request.json').exists())
    for name, query in [('companion.db', "select count(*) from companion_creative_job where status='running'"),
                        ('deferred-inbox/messages.db', "select count(*) from inbox where state='sending'")]:
        db = home / 'data' / name
        if db.is_file():
            with sqlite3.connect(db.as_uri() + '?mode=ro', uri=True, timeout=2) as reader:
                require(reader.execute(query).fetchone()[0] == 0)


class Installation:
    def __init__(self, home):
        self.home = home
        root = self.root = home.parent
        self.folder = home / 'data/channel-installs'
        self.request = self.folder / 'request.json'
        self.result = self.folder / 'result.json'
        self.swap = self.folder / 'swap.json'
        self.ticket = ticket = read(self.request)
        name = self.name = ticket['id']
        self.platform = name.removeprefix('dsh-channel-')
        require(self.platform in PORTS and name == 'dsh-channel-' + self.platform)
        self.job = ticket['job']
        require(re.fullmatch(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', self.job))
        self.archive = self.folder / (self.job + '.tgz')
        self.channel = root / name
        self.target = self.channel / 'plugin'
        self.profile = root / 'dsh-home/profiles/web'
        self.manifest = self.profile / 'package.json'
        self.link = self.profile / 'node_modules' / name
        self.backup = home / 'deploy-backups' / ('channel-' + self.job)
        require(self.folder.resolve() == self.folder)

    def check_paths(self):
        for path in [self.channel, self.target, self.link.parent, self.backup]:
            require(path.resolve() == path)

    def progress(self, phase):
        save(self.result, {**self.ticket, 'phase': phase})

    def prepare(self):
        reason = 'rejected'
        try:
            require(-10 < time.time() - self.ticket['timestamp'] / 1000 < 180)
            self.progress('preparing')
            files = verify(self.ticket, regular(self.archive, LIMIT), fetch_catalog())
            reason = 'conflict'
            self.check_paths()
            require(not self.swap.exists() and not self.backup.exists())
            original = regular(self.manifest)
            doc = json.loads(original)
            deps = doc['dependencies']
            bundles = doc['dsh']['profile']['bundles']
            expected = 'link:' + str(self.target)
            require(isinstance(bundles, list) and bundles.count(self.name) <= 1 and 'dsh-companion' in bundles)
            require(deps.get(self.name, expected) == expected)
            linked = self.link.is_symlink()
            require(self.link.resolve() == self.target if linked else not self.link.exists())
            present = self.target.exists()
            if present:
                previous = read(self.target / 'package.json')
                require(previous['name'] == self.name)
                old, new = version(previous['version']), version(self.ticket['version'])
                require(new > old or (new == old and not (linked and self.name in bundles and self.name in deps)))
            else:
                with socket.socket() as sock:
                    require(sock.connect_ex(('127.0.0.1', PORTS[self.platform])) != 0)
            self.channel.mkdir(mode=0o700, exist_ok=True)
            with tempfile.TemporaryDirectory(prefix='.install-', dir=self.channel) as tmp:
                stage = Path(tmp) / 'plugin'
                for key, data in files.items():
                    path = stage / key
                    path.parent.mkdir(parents=True, exist_ok=True)
                    with path.open('xb') as stream:
                        stream.write(data)
                reason = 'dependency'
                dependencies(self.root, self.platform, stage)
                reason = 'busy'
                idle(self.home)
                reason = 'conflict'
                self.progress('configuring')
                require(regular(self.manifest) == original)
                self.backup.mkdir(mode=0o700, parents=True)
                save(self.backup / 'web-package.json', original)
                mode = stat.S_IMODE(self.manifest.stat().st_mode) & 0o777
                deps[self.name] = expected
                if self.name not in bundles:
                    bundles.append(self.name)
                save(self.swap, {'job': self.job, 'linked': linked, 'present': present, 'mode': mode})
                if present:
                    self.target.rename(self.backup / 'plugin')
                stage.rename(self.target)
                if not linked:
                    self.link.symlink_to(self.target, target_is_directory=True)
                save(self.manifest, doc, mode)
                (self.folder / 'running.json').unlink(missing_ok=True)
                self.progress('restarting')
        except Exception:
            self.progress(reason)
            raise

    def undo(self):
        if not self.swap.exists():
            raise SystemExit(2)
        self.check_paths()
        state = read(self.swap)
        require(state['job'] == self.job)
        original = regular(self.backup / 'web-package.json')
        if not state['linked'] and self.link.is_symlink():
            require(self.link.resolve() == self.target)
            self.link.unlink()
        old = self.backup / 'plugin'
        if not state['present'] or old.is_dir():
            if self.target.exists():
                self.target.rename(self.backup / 'failed')
            if state['present']:
                old.rename(self.target)
        save(self.manifest, original, state['mode'])
        self.progress('rolledback')

    def health(self):
        for _ in range(50):
            time.sleep(1)
            try:
                pid = read(self.folder / 'running.json')['pid']
                os.kill(pid, 0)
                require(read(self.target / 'package.json')['version'] == self.ticket['version'])
                require(self.link.resolve() == self.target)
                require(self.name in read(self.manifest)['dsh']['profile']['bundles'])
                url = 'http://127.0.0.1:' + str(PORTS[self.platform]) + '/state'
                try:
                    with urllib.request.build_opener(urllib.request.ProxyHandler({}), Direct()).open(url, timeout=2) as resp:
                        require(json.loads(resp.read(1024 * 1024))['ok'] is True)
                except urllib.error.HTTPError as err:
                    require(err.code == 401 and json.loads(err.read(8192))['ok'] is False)
                time.sleep(3)
                os.kill(pid, 0)
                return
            except (OSError, KeyError, ValueError, TypeError):
                pass
        raise TimeoutError('Host or channel not ready')

    def finish(self, success):
        if success:
            self.progress('installed')
        elif self.swap.exists() or not self.result.exists() or read(self.result).get('phase') not in (
                'dependency', 'busy', 'conflict', 'rejected'):
            if not self.result.exists() or read(self.result).get('phase') != 'rolledback':
                self.progress('failed')
        self.archive.unlink(missing_ok=True)
        if success or read(self.result).get('phase') == 'rolledback':
            self.swap.unlink(missing_ok=True)
        self.request.unlink(missing_ok=True)


def supervise(home, unit, uid, gid):
    require(uid > 0 and gid > 0 and home.is_absolute() and re.fullmatch(r'[A-Za-z0-9_.@-]+\.service', unit))

    def child(action, limit=30):
        try:
            return subprocess.run([sys.executable, '-I', '-S', __file__, str(home), action],
                                  user=uid, group=gid, extra_groups=[], timeout=limit,
                                  env={'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8'}).returncode == 0
        except subprocess.TimeoutExpired:
            return False

    def service(action):
        try:
            return subprocess.run(['/usr/bin/systemctl', action, unit], timeout=60).returncode == 0
        except subprocess.TimeoutExpired:
            return False

    ok = False
    try:
        ok = child('prepare', 170) and service('restart') and child('health', 65) and service('is-active')
    finally:
        if not ok and child('undo'):
            service('restart')
        if not child('done' if ok else 'failed') or not ok:
            raise SystemExit(1)


if __name__ == '__main__':
    os.umask(0o077)
    if os.geteuid() == 0:
        supervise(Path(sys.argv[1]), sys.argv[2], int(sys.argv[3]), int(sys.argv[4]))
    else:
        home, action = Path(sys.argv[1]), sys.argv[2]
        job = Installation(home)
        if action == 'prepare':
            job.prepare()
        elif action == 'undo':
            job.undo()
        elif action == 'health':
            job.health()
        else:
            require(action in ('done', 'failed'))
            job.finish(action == 'done')
