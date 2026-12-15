"""One request per systemd-activated Unix connection. The caller never sees a Docker socket."""
import json, os, re, secrets, selectors, subprocess, sys, tempfile, time

IMAGE = os.environ['COMPANION_IMAGE']
DOCKER = os.environ['COMPANION_DOCKER']
MAX_REQUEST = 1024 * 1024
MAX_OUTPUT = 8192

def validate(item):
    files = item['files']
    if type(files) is not list or not 1 <= len(files) <= 64:
        raise ValueError()
    seen = set()
    for f in files:
        name, text = f['name'], f['text']
        if not re.fullmatch(r'[A-Za-z0-9_.\-/]{1,200}',name) or name in seen:
            raise ValueError()
        if any(part in ('','.','..') for part in name.split('/')) or len(text.encode())>65536:
            raise ValueError()
        seen.add(name)
    if item['entry'] not in seen or not re.search(r'\.[cm]?js$',item['entry']):
        raise ValueError()
    return {'entry':item['entry'],'files':files}

def run(payload):
    start = time.monotonic()
    name = 'dsh-task-'+secrets.token_hex(12)
    cmd = [DOCKER,'run','--pull=never','-i','--rm','--name',name,
           '--network=none','--user=65534:65534','--read-only','--cap-drop=ALL',
           '--security-opt=no-new-privileges','--pids-limit=32','--cpus=0.6',
           '--memory=192m','--memory-swap=192m','--ulimit=nofile=128:128','--log-driver=none',
           '--tmpfs=/work:rw,nosuid,nodev,noexec,size=8m,uid=65534,gid=65534,mode=0700',
           '--workdir=/work', IMAGE, '/node','--max-old-space-size=96','/runner.cjs']
    streams = {'stdout':bytearray(),'stderr':bytearray()}
    clipped = False
    with tempfile.TemporaryFile() as source, selectors.DefaultSelector() as sel:
        source.write(json.dumps(payload,ensure_ascii=False).encode())
        source.seek(0)
        child = subprocess.Popen(cmd,stdin=source,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        try:
            for key in streams:
                sel.register(getattr(child,key),selectors.EVENT_READ,key)
            while sel.get_map():
                left = 18-(time.monotonic()-start)
                if left <= 0:raise TimeoutError()
                for key,_ in sel.select(left):
                    data = os.read(key.fd,16384)
                    if not data:
                        sel.unregister(key.fileobj)
                        continue
                    dest = streams[key.data]
                    room = MAX_OUTPUT-len(dest)
                    dest.extend(data[:room])
                    clipped |= len(data)>room
            rc=child.wait(timeout=2)
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()
                subprocess.run([DOCKER,'rm','-f',name],capture_output=True,timeout=6)
    if rc in (125,126,127):return {'error':'runtime'}
    return {'exitCode':rc,'truncated':clipped,'durationMs':round((time.monotonic()-start)*1000),
            **{k:bytes(v).decode('utf-8','replace') for k,v in streams.items()}}

def main():
    raw=sys.stdin.buffer.readline(MAX_REQUEST+1)
    if len(raw)>MAX_REQUEST or not raw.endswith(b'\n'):raise ValueError()
    request=json.loads(raw)
    if request == {'health':True}:
        status=subprocess.run([DOCKER,'image','inspect',IMAGE],capture_output=True,timeout=4)
        return {'reachable':status.returncode==0}
    return run(validate(request))

try: result=main()
except (TimeoutError,subprocess.TimeoutExpired):result={'error':'timeout'}
except Exception:result={'error':'invalid'}
print(json.dumps(result,ensure_ascii=False),flush=True)
