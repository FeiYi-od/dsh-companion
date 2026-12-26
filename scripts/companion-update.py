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
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

REPO = 'FeiYi-od/dsh-companion'
LIB = ('lib/index.js', 'lib/client.js', 'lib/chat-pdf-worker.js')
LIMIT = 48 * 1024 * 1024
REQUIRED = frozenset(LIB) | {'package.json', 'README.md', 'LICENSE', 'licenses/unpdf-and-pdfjs.txt',
                             'THIRD_PARTY_NOTICES.md', 'cordis.patch.yml'}
# Deployment files and persona templates never replace local settings.
DEPLOY = frozenset({
    'docs/acceptance-report-m33.md', 'docs/install-guide.md', 'docs/portable-deploy.md',
    'scripts/setup-portable.mjs', 'scripts/portable-doctor.mjs', 'scripts/_portable-common.mjs',
    'scripts/panel-contract-check.mjs', 'scripts/connect-qq.mjs', 'scripts/sync-stickers.mjs',
    'scripts/tag-stickers.mjs',
})
DISTRIBUTION = DEPLOY | {'persona/packs/original/' + name for name in (
    'character.json', 'creative-plan.json', 'life-log.sample.json', 'manifest.json', 'relationships.json',
    'study-plan.json', 'week-schedule.json', 'worldbook.json', 'growth/week-01.growth.json',
    'materials/sample-paper-repair.md',
)}
MAPS = frozenset('assets/maps/' + key + '.webp' for key in (
    'cottage', 'courtyard', 'desktop', 'gufeng', 'house', 'metro', 'nook', 'river-town', 'western', 'xianxia',
))
RESIDENT = frozenset('assets/resident/' + key + '.png' for key in ('source', 'a', 'b', 'c', 'd'))
DEFAULT_PACK = 'persona/packs/whale-default'
WHALE = frozenset(DEFAULT_PACK + '/' + name for name in (
    'character.json', 'worldbook.json', 'week-schedule.json', 'manifest.json',
    'relationships.json', 'creative-plan.json', 'materials/start.md',
))
EMOTE_IDS = tuple(f'{n:03d}' for n in range(1, 101))
EMOTES = frozenset('assets/dafeiyu/' + name + '.gif' for name in EMOTE_IDS) | {
    'assets/dafeiyu/NOTICE.txt', 'assets/dafeiyu/catalog.json',
}
NEIGHBORHOOD = 'assets/maps/neighborhood.webp'
RUNTIME = MAPS | RESIDENT | EMOTES | {
    NEIGHBORHOOD,
    'assets/resident/desk.webp', 'assets/resident/seat.webp',
    'lib/silk.wasm', 'lib/silk-codec.mjs', 'licenses/silk-wasm.txt', 'licenses/unpdf-and-pdfjs.txt',
    'scripts/dsh-models.zip', 'scripts/web-art-desktop.zip', 'scripts/voice-lab.zip',
}
MODERN = REQUIRED | DEPLOY | WHALE | RUNTIME
GUIDE = 'AGENT_GUIDE.md'
STAGED = RUNTIME | WHALE | frozenset(LIB) | {GUIDE}
PORTRAITS = ('classic.jpg', 'profile.jpg', 'mature.png')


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


def verify_emotes(contents):
    catalog = json.loads(contents['assets/dafeiyu/catalog.json'])
    require(isinstance(catalog, dict) and catalog.get('source') == 'https://github.com/diwer/ai-biaoqingbao'
            and catalog.get('revision') == 'f8419bba91dbb5e40a6dcb9416ffa7d25f15243c')
    items = catalog.get('items')
    require(isinstance(items, list) and len(items) == len(EMOTE_IDS))
    pending = set(EMOTE_IDS)
    for item in items:
        require(isinstance(item, dict) and isinstance(item.get('id'), str) and item['id'] in pending)
        pending.remove(item['id'])
        require(all(isinstance(item.get(key), str) and item[key].strip() for key in ('title', 'meaning', 'category')))
        data = contents['assets/dafeiyu/' + item['id'] + '.gif']
        require(data[:6] in (b'GIF87a', b'GIF89a') and hashlib.sha256(data).hexdigest() == item.get('sha256'))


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
    # The first two map releases predate the desktop map. No partial groups for newer packages.
    maps = MAPS - {'assets/maps/desktop.webp'} if target in ('0.1.0-m159', '0.1.0-m160') else MAPS
    modern = version(target) >= version('0.1.0-m176')
    if modern:
        allowed = MODERN if version(target) >= version('0.1.0-m182') else MODERN - {NEIGHBORHOOD}
        if version(target) >= version('0.1.0-m193'):
            allowed = allowed | {GUIDE}
    else:
        allowed = REQUIRED | DISTRIBUTION | maps | RESIDENT
    with tarfile.open(fileobj=io.BytesIO(blob), mode='r:gz') as tar:
        for member in tar:
            key = member.name.removeprefix('package/')
            require(member.name.startswith('package/') and member.type in (tarfile.REGTYPE, tarfile.AREGTYPE)
                    and not member.issparse() and key in allowed and key not in contents)
            require(0 <= member.size <= LIMIT and member.offset_data + member.size <= 2 * LIMIT)
            contents[key] = tar.extractfile(member).read()
    members = set(contents)
    if modern:
        require(members == allowed and all(contents.values()))
        verify_emotes(contents)
    else:
        require(REQUIRED <= members)
        require(members.isdisjoint(DISTRIBUTION) or DISTRIBUTION <= members)
        assets = members & (MAPS | RESIDENT)
        require(not assets or assets == maps or assets == MAPS | RESIDENT)
    package = json.loads(contents['package.json'])
    require(package['name'] == 'dsh-companion' and package['version'] == target)
    return contents


def check_asset_paths(root, names):
    # Check parents before descending. Reject links (including dangling ones) and junctions.
    for name in names:
        require(name in STAGED)
        path = root / name
        part = root
        for component in ('.', *Path(name).parts):
            part = part / component
            try:
                info = part.lstat()
            except FileNotFoundError:
                break
            require(not getattr(info, 'st_reparse_tag', 0))
            require(stat.S_ISREG(info.st_mode) if part == path else stat.S_ISDIR(info.st_mode))


def stage_assets(stage, names, contents):
    check_asset_paths(stage, names)
    for name in names:
        path = stage / name
        path.parent.mkdir(parents=True, exist_ok=True)
        data = contents[name]
        if path.exists() and path.stat().st_size == len(data) and path.read_bytes() == data:
            continue
        # Replace only the named entry in the private stage, leaving sibling files untouched.
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as temp:
            temp.write(data)
        os.replace(temp.name, path)


def portrait_inventory(home, migrate=False):
    """Preserve private files apart from the replaceable package. Never overwrite a newer file."""
    data = home / 'data'
    dest = data / 'identity'
    require(data.is_dir() and not data.is_symlink() and not dest.is_symlink())
    legacy = home / 'plugin/assets/identity'
    hashes = {}
    for name in PORTRAITS:
        path = dest / name
        require(not path.is_symlink())
        if migrate and not path.exists() and (legacy / name).exists():
            src = legacy / name
            require(src.resolve() == src and src.is_file() and 8 <= src.stat().st_size <= 3 * 1024 * 1024)
            dest.mkdir(mode=0o700, exist_ok=True)
            with path.open('xb') as output:
                output.write(src.read_bytes())
        if path.exists():
            require(path.is_file() and 8 <= path.stat().st_size <= 3 * 1024 * 1024)
            hashes[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    return hashes


def verify_stage(plugin, inventory):
    check_asset_paths(plugin, inventory)
    for key, digest in inventory.items():
        require(hashlib.sha256((plugin / key).read_bytes()).hexdigest() == digest)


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
    # Only ship a missing template. An existing persona tree is never merged or patched.
    assets = (MAPS | RESIDENT).intersection(contents)
    if WHALE <= contents.keys():
        assets = RUNTIME.intersection(contents)
        check_asset_paths(plugin, WHALE)
        if not (plugin / DEFAULT_PACK).exists():
            assets = assets | WHALE
    if GUIDE in contents:
        assets = assets | {GUIDE}
    check_asset_paths(plugin, [*LIB, *assets])
    portraits = portrait_inventory(home, migrate=True)
    inventory = {key: hashlib.sha256(contents[key]).hexdigest() for key in (*LIB, *assets)}
    stage = Path(tempfile.mkdtemp(prefix='.update-', dir=home))
    try:
        shutil.copytree(plugin, stage, symlinks=True, dirs_exist_ok=True)
        require(all((stage / name).is_file() for name in LIB))
        stage_assets(stage, [*LIB, *sorted(assets)], contents)
        verify_stage(stage, inventory)
        fields = {key: incoming[key] for key in ('version', 'releasedAt', 'files') if key in incoming}
        save(stage / 'package.json', {**manifest, **fields})
        backup = home / 'deploy-backups'
        backup.mkdir(exist_ok=True, mode=0o700)
        require(not backup.is_symlink())
        dest = Path(tempfile.mkdtemp(prefix='auto-' + ticket['from'] + '-', dir=backup))
        save(folder / 'swap.json', {'backup': dest.name, 'version': ticket['version'],
                                    'portraits': portraits, 'inventory': inventory})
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
        swap = load(folder / 'swap.json')
        require(swap['portraits'] == portrait_inventory(home))
        verify_stage(home / 'plugin', swap['inventory'])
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
