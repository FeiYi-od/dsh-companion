"""Read an npm tarball and its helper ZIPs without extracting files or echoing matches."""
import io
import json
from pathlib import Path
import re
import sys
import tarfile
import zipfile

# Include nested helpers and compiled JS strings, not just filenames or host source.
CHECKS = {
    "profile-path": r'(?i)[a-z]:[/\\]+(?:users[/\\]+(?!public\b|<)|我的程序[/\\]+)|/(?:home|Users)/(?!pwuser/\.cache/ms-playwright)[a-zA-Z0-9]{4,}/\.',
    "example-identity": r'(?i)@[\d]{8,12}\b|(?:user_id|sender_id|scope_owner_id|bot|private|qq)[\s:="]{1,6}\d{8,12}\b|wxid_[a-z0-9]{9,}\b',
    "credential": r'\b(?:github_pat_|ghp_|sk-)[a-zA-Z0-9_-]{24,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----',
    "subscription": r'https?://[^\s/]+/(?:link|sub)/[a-zA-Z0-9_-]{12,}',
    "local-endpoint": r'\b192\.168\.(?![01]\.)[0-9]{1,3}\.[0-9]{1,3}\b',
    "local-file": r'(?i)(?:^|/)(?:\.env|[^/]+\.(?:sqlite|db|pem|pfx|key)|media-voice.json|owner-bindings.json|active.json)$',
}
rules = [(key,re.compile(pattern)) for key,pattern in CHECKS.items()]

def check(name, blob):
    if name.lower().endswith('.zip'):
        with zipfile.ZipFile(io.BytesIO(blob)) as z:
            if sum(i.file_size for i in z.infolist()) > 160 * 1024 * 1024:
                raise ValueError("helper archive too large")
            for f in z.infolist():
                if not f.is_dir():
                    check(name+'/'+f.filename,z.read(f))
        return
    text = '' if b'\x00' in blob[:1024] else blob.decode('utf-8','replace')
    # Real weather belongs to a running user's private world, even when the city
    # is the only location in a file. Do not echo the location into build logs.
    if name.endswith('/worldbook.json') and '/persona/' in name:
        clock = json.loads(blob).get('worldview', {}).get('time', {})
        if clock.get('weatherProxyCity') or clock.get('weatherMode') == 'real-api':
            errors.append((name, 'private-weather-setting'))
    if name.endswith('/relationships.json') and '/persona/' in name:
        edges = json.loads(blob).get('edges', [])
        if any(edge.get('sharedHistory') for edge in edges):
            errors.append((name, 'private-relationship-history'))
    if '\\u' in text:
        text = re.sub(r'\\u([0-9A-Fa-f]{4})',lambda m:chr(int(m.group(1),16)),text)
    for kind,pattern in rules:
        if pattern.search(name if kind=='local-file' else text):
            errors.append((name,kind))
    scanned.append(name)

if __name__ == '__main__':
    errors, scanned = [], []
    with tarfile.open(Path(sys.argv[1]),'r:gz') as archive:
        for entry in archive:
            if entry.isdir():
                continue
            if not entry.isfile() or entry.size > 64 * 1024 * 1024:
                raise ValueError('unexpected artifact')
            check(entry.name,archive.extractfile(entry).read())
    print('Privacy scan:',len(scanned),'files,',len(errors),'findings')
    for path,kind in errors:
        print(path,kind)
    sys.exit(bool(errors))
