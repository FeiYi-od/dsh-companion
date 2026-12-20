"""交互启动本地声线工坊。只准备 CPU 运行环境，模型由插件按需安装。"""
import argparse
import ipaddress
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import stat
import subprocess
import sys


ROOT = Path(__file__).resolve().parent
VENV = ROOT / ".venv"
PYTHON = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
SHERPA = "1.13.8"
PYWORLD = "0.3.6.post1"
LOOPBACK = "127.0.0.1"
PORT = 8765
PRIVATE = tuple(map(ipaddress.IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def confirm(question):
    if input(question + " [y/N] ").strip().lower() not in ("y", "yes", "是"):
        raise SystemExit("已取消。")


def choose_host(host):
    if host is None:
        host = input("监听地址（回车仅本机，局域网请填这台电脑的私网 IPv4）: ").strip() or LOOPBACK
    try:
        address = ipaddress.IPv4Address(host)
    except ValueError:
        raise SystemExit("请输入 IPv4 地址，不要带 http、端口或路径。") from None
    if host != LOOPBACK:
        if not any(address in network for network in PRIVATE):
            raise SystemExit("只允许 127.0.0.1 或本机的 10.x、172.16～31.x、192.168.x 私网地址。")
        print("局域网 HTTP 会明文传输令牌、文字和音频。持有令牌的设备可使用服务和请求下载模型。")
        confirm(f"确认仅在可信内网监听 {host}:{PORT}，已限制防火墙只允许插件主机访问，且不开放公网？")
    # 只检查本机绑定，不向局域网发送探测请求。
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            if os.name != "nt":
                probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            probe.bind((host, PORT))
    except OSError:
        raise SystemExit(f"无法绑定 {host}:{PORT}。请确认地址属于本机且端口未被占用。") from None
    return host


def check_ffmpeg():
    program = shutil.which("ffmpeg")
    if not program or (os.name == "nt" and Path(program).suffix.lower() != ".exe"):
        raise SystemExit("请先安装 FFmpeg 并加入 PATH，重新打开终端后再试。")
    try:
        encoders = subprocess.check_output(
            [program, "-nostdin", "-hide_banner", "-encoders"], stdin=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL, timeout=10,
        )
    except (OSError, subprocess.SubprocessError):
        raise SystemExit("FFmpeg 无法运行，请检查安装及 PATH。") from None
    if b"libmp3lame" not in encoders:
        raise SystemExit("CPU 声音包需要 MP3 编码，请安装带 libmp3lame 的 FFmpeg。")


def ready(*, singing=False):
    if not PYTHON.is_file() or not (VENV / "pyvenv.cfg").is_file():
        return False
    check = ("import sys, numpy; from importlib.metadata import version; " +
             ("from pyworld import cheaptrick, d4c, dio, stonemask, synthesize; "
              f"sys.exit(version('pyworld-prebuilt') != '{PYWORLD}')" if singing else
              f"import sherpa_onnx; sys.exit(version('sherpa-onnx') != '{SHERPA}')"))
    try:
        return subprocess.run([PYTHON, "-I", "-B", "-c", check], cwd=ROOT, timeout=30,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def install_packages(*packages):
    subprocess.run([PYTHON, "-I", "-B", "-m", "pip", "--isolated", "--require-virtualenv",
                    "--disable-pip-version-check", "--no-input", "install", "--only-binary=:all:",
                    *packages], cwd=ROOT, check=True)


def prepare_environment():
    cpu_ready = ready()
    if cpu_ready and ready(singing=True):
        return
    if cpu_ready:
        if input(f"联网安装歌声换声依赖 pyworld-prebuilt=={PYWORLD}？跳过可继续使用 CPU 语音。 [y/N] ").strip().lower() not in ("y", "yes", "是"):
            return
    else:
        print(f"将在 .venv 中安装 sherpa-onnx=={SHERPA}、numpy 和歌声依赖 pyworld-prebuilt=={PYWORLD}。")
        confirm("允许创建或修复虚拟环境并联网安装二进制依赖包？本步骤不下载模型。")
        try:
            subprocess.run([sys.executable, "-I", "-B", "-m", "venv", VENV], cwd=ROOT, check=True)
            install_packages(f"sherpa-onnx=={SHERPA}", "numpy")
        except (OSError, subprocess.CalledProcessError):
            raise SystemExit("安装失败。请检查目录写权限、venv、网络和平台是否有对应的二进制包，建议用 Python 3.12。") from None
        if not ready():
            raise SystemExit("依赖未能正常加载，请检查 Python 版本和系统架构。")
    # A missing WORLD wheel must not prevent CPU speech or RVC from starting.
    try:
        install_packages(f"pyworld-prebuilt=={PYWORLD}")
    except (OSError, subprocess.CalledProcessError):
        print("歌声依赖安装失败，继续启动其他语音功能。")
        return
    if not ready(singing=True):
        print("歌声依赖未能正常加载，继续启动其他语音功能。")


def check_private(path, directory=False):
    info = path.lstat()
    correct_type = stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode)
    if not correct_type or (os.name == "nt" and info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise SystemExit("密钥位置不是普通目录或文件，请检查是否存在链接。")
    if os.name != "nt" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
        raise SystemExit("密钥目录和文件必须仅归当前用户访问。请检查所有者和权限（目录 700、文件 600）。")


def access_token(show_only=False):
    # 放在用户私有目录，避免随工坊目录打包、同步或提交。
    local = os.environ.get("LOCALAPPDATA") if os.name == "nt" else None
    home = Path(local) if local else Path.home()
    directory = home / ".dsh-voice-workshop"
    if directory.resolve().is_relative_to(ROOT):
        raise SystemExit("请将工坊解压到单独的程序目录，密钥不能保存在工坊内。")
    path = directory / "token"
    if not show_only:
        directory.mkdir(mode=0o700, exist_ok=True)
    try:
        check_private(directory, directory=True)
        check_private(path)
        token = path.read_text(encoding="ascii").strip()
    except FileNotFoundError:
        if show_only:
            raise SystemExit("还没有密钥，请先运行 python start.py。") from None
        token = secrets.token_urlsafe(32)
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="ascii") as file:
            file.write(token)
        print("已生成密钥并保存到当前用户的私有目录。")
        show_only = True
    if not re.fullmatch(r"[a-zA-Z0-9_-]{32,256}", token):
        raise SystemExit("已保存的密钥格式无效，请检查用户私有目录中的 .dsh-voice-workshop/token。")
    if show_only:
        print("请复制到插件的「访问密钥」，不要分享或截图。")
        print(token, flush=True)
    return token


def main():
    parser = argparse.ArgumentParser(description="本地声线工坊 · CPU 识别与合成")
    parser.add_argument("--host", help="本机私网 IPv4，默认 127.0.0.1")
    parser.add_argument("--show-token", action="store_true", help="仅在交互终端查看已有密钥并退出")
    args = parser.parse_args()
    if not (sys.stdin and sys.stdin.isatty() and sys.stdout and sys.stdout.isatty()):
        raise SystemExit("请在交互终端直接运行，不要使用管道或重定向。")
    if args.show_token:
        access_token(show_only=True)
        return 0
    if not (ROOT / "server.py").is_file():
        raise SystemExit("找不到 server.py，请先完整解压本地声线工坊。")
    os.environ.pop("VOICE_WORKSHOP_TOKEN", None)
    check_ffmpeg()
    host = choose_host(args.host)
    prepare_environment()
    token = access_token()
    print(f"在插件勾选「本机或局域网」，服务地址填 http://{host}:{PORT}/v1")
    print("查看已存密钥可另开终端运行 python start.py --show-token")
    print("保存地址和密钥后，进入「个人声线」或「歌声工坊」检测服务。只有在插件中确认下载才会安装模型。")
    print("请保持窗口打开，按 Ctrl+C 停止服务。", flush=True)
    command = [PYTHON, "-B", "server.py", "--host", host, "--port", str(PORT), "--install-dir", ROOT / "models"]
    with subprocess.Popen(command, cwd=ROOT, env={**os.environ, "VOICE_WORKSHOP_TOKEN": token}) as server:
        try:
            return server.wait()
        except KeyboardInterrupt:
            # 终端也会向前台服务发送 Ctrl+C，等待它清理当前任务。
            return server.wait()


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (EOFError, KeyboardInterrupt):
        sys.exit("已取消。")
    except (OSError, UnicodeError):
        sys.exit("无法读写用户密钥或启动服务，请检查目录权限和虚拟环境。")
