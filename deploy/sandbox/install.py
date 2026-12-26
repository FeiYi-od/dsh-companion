"""Install the optional Linux worker once, as root. Usage: install.py PLUGIN_UID NODE_BINARY"""
from pathlib import Path
import io, os, re, subprocess, sys, tarfile, tempfile

def install(uid,node,runner,worker):
    if os.geteuid()!=0 or uid<=0 or not node.is_file():raise ValueError('Expected root, non-root service uid and Node binary')
    base=Path('/usr/local/lib/dsh-sandbox')
    socket=Path('/etc/systemd/system/dsh-sandbox.socket')
    service=socket.with_name('dsh-sandbox@.service')
    for dest in (base,socket,service,Path('/run/dsh-sandbox.sock')):
        if dest.exists() or dest.is_symlink():raise FileExistsError(dest)
    docker='/usr/bin/docker'
    with tempfile.TemporaryFile() as image:
        with tarfile.open(fileobj=image,mode='w') as tar:
            def add(name,content):
                f=tarfile.TarInfo(name)
                f.size=len(content)
                f.mode=0o555
                tar.addfile(f,io.BytesIO(content))
            add('node',node.read_bytes())
            add('runner.cjs',runner)
            for name in ['libdl.so.2','libstdc++.so.6','libm.so.6','libgcc_s.so.1','libpthread.so.0','libc.so.6','ld-linux-x86-64.so.2']:
                add(('lib64/' if name.startswith('ld-') else 'lib/x86_64-linux-gnu/')+name,(Path('/lib/x86_64-linux-gnu')/name).read_bytes())
        image.seek(0)
        image_id=subprocess.check_output([docker,'import','-'],stdin=image,timeout=60).decode().strip()
    if not re.fullmatch('sha256:[0-9a-f]{64}',image_id):raise ValueError('Image error')
    # Immutable digest only. No registry pull, exposed port, bind mount, system shell or privileged user.
    subprocess.run([docker,'run','--rm','--pull=never','--network=none','--user=65534:65534',
        '--read-only','--cap-drop=ALL','--security-opt=no-new-privileges',image_id,'/node','--version'],check=True,timeout=12)
    base.mkdir(mode=0o755)
    (base/'worker.py').write_bytes(worker)
    (base/'worker.py').chmod(0o644)
    socket.write_text(f"""[Unit]
Description=Companion isolated workspace
[Socket]
ListenStream=/run/dsh-sandbox.sock
SocketMode=0600
SocketUser={uid}
Accept=yes
MaxConnections=2
RemoveOnStop=yes
[Install]
WantedBy=sockets.target
""")
    service.write_text(f"""[Unit]
Description=Companion isolated task
After=docker.service
[Service]
ExecStart=/usr/bin/python3 -I /usr/local/lib/dsh-sandbox/worker.py
Environment=COMPANION_IMAGE={image_id}
Environment=COMPANION_DOCKER={docker}
RuntimeDirectory=dsh-sandbox-client-%i
RuntimeDirectoryMode=0700
Environment=DOCKER_CONFIG=/run/dsh-sandbox-client-%i
StandardInput=socket
StandardOutput=socket
StandardError=null
ProtectSystem=strict
PrivateTmp=yes
ProtectHome=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX
NoNewPrivileges=yes
CapabilityBoundingSet=
RuntimeMaxSec=34
MemoryMax=128M
TasksMax=32
UMask=0077
""")
    subprocess.run(['systemctl','daemon-reload'],check=True)
    subprocess.run(['systemctl','enable','--now',socket.name],check=True)
    print('Sandbox socket installed',flush=True)

if __name__=='__main__':
    here=Path(__file__).resolve().parent
    install(int(sys.argv[1]),Path(sys.argv[2]),(here/'runner.cjs').read_bytes(),(here/'worker.py').read_bytes())
