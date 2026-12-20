"""仅同步校验过的静态参考素材和 JSON，不下载或执行第三方代码。"""
from pathlib import Path
from urllib.request import Request,urlopen
from hashlib import sha1,sha256
from concurrent.futures import ThreadPoolExecutor
import json, time

base=Path(__file__).resolve().parent/'素材'
base.mkdir(exist_ok=True)
main="TreapGoGo/deepseek-whale-girl"
extra="AATINF/deepseek-whale-girl-assets"
rev={main:"1a47dcdbe33beb1da1b342024675cd1bc9620ed5",extra:"662808e95d2d17f6d32cebb80b3f61623cd62e44"}
def get(url):
    for attempt in range(3):
        try:
            with urlopen(Request(url,headers={'User-Agent':'Q-chibi-asset-checker'}),timeout=15) as r:
                return r.read(12582912)
        except OSError:
            if attempt==2:raise
            time.sleep(1)
def sha(data):
    return sha1(('blob %d\0'%len(data)).encode()+data).hexdigest()
trees={repo:{r['path']:r['sha'] for r in json.loads(get('https://api.github.com/repos/'+repo+'/git/trees/'+rev[repo]+'?recursive=1'))['tree']} for repo in rev}
items=[(main,'site/assets/dafeiyu-chibi-character-sheet.png','01-大肥鱼参考.png')]
items.extend((main,'site/assets/workflows/comfyui-issue-2/chibi-seed'+n+'.json','seed'+n+'.json') for n in ('42','777','20260929'))
codes='C04 C05 C06 C07 C10 C12 C15 C17 C19 C21 C23 C25 C27 C31 C33 C40 C42 C49 C50 C51 C52 C78 C80 C82 C84 C90 C92'.split()
items.extend((extra,'share-1600/'+code+'.jpg',code+'.jpg') for code in codes)
def load(item):
    repo,path,name=item
    dest=base/name
    url='https://raw.githubusercontent.com/'+repo+'/'+rev[repo]+'/'+path
    if dest.exists():data=dest.read_bytes()
    else:data=get(url)
    if sha(data)!=trees[repo][path]:raise ValueError(name)
    if path.endswith('.json'):json.loads(data)
    if not dest.exists():dest.write_bytes(data)
    return {'file':name,'url':url,'sha256':sha256(data).hexdigest()}
with ThreadPoolExecutor(max_workers=5) as pool:
    checked=list(pool.map(load,items))
(base/'来源.json').write_text(json.dumps(checked,ensure_ascii=False,indent=2),encoding='utf8')
print(len(checked),'verified',sum((base/r['file']).stat().st_size for r in checked))
