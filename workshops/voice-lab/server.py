"""Local Voice Workshop m176. Start explicitly, stop with Ctrl+C."""
import argparse
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import ipaddress
import json
import os
from pathlib import Path
import re
import subprocess
import threading
import time

from audio_io import ASR_BYTES, MIB, Problem, REF_BYTES, SONG_BYTES, unpack
from engines import Engines

try:
    from model_setup import ModelSetup
except ModuleNotFoundError as exc:
    if exc.name != "model_setup":
        raise
    ModelSetup = None  # Keep local inference usable without the optional installer.

BASE = "/v1/audio/"
TOKEN_PATTERN = re.compile(r"[a-zA-Z0-9._~+/-]{32,256}={0,2}")
LIMITS = {"speech": 6 * MIB, "convert": 43 * MIB, "transcriptions": ASR_BYTES + 65536,
          "install": 1024, "cancel": 1024}


def encode(obj):
    return json.dumps(obj, ensure_ascii=False, allow_nan=False).encode("utf-8")


def field(value, limit):
    if (not isinstance(value, str) or not value.strip() or len(value) > limit
            or "\x00" in value or re.search(r"[\ud800-\udfff]", value)):
        raise Problem(400, "invalid_text_field")
    return value.strip()


def object_from(body, keys):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError
        return obj

    try:
        obj = json.loads(body.decode("utf-8"), object_pairs_hook=unique)
    except (ValueError, RecursionError):
        raise Problem(400, "invalid_json") from None
    if not isinstance(obj, dict) or obj.keys() - keys:
        raise Problem(400, "invalid_fields")
    return obj


def multipart(content_type, body):
    # Flat browser/OpenAI form, no MIME recursion, path handling or transfer decoding.
    match = re.fullmatch(r'multipart/form-data\s*;\s*boundary=("?)([a-zA-Z0-9_+./=-]{1,70})\1',
                         content_type, re.I)
    if not match:
        raise Problem(415, "multipart_required")
    boundary = b"--" + match[2].encode("ascii")
    parts = body.split(boundary, 9)
    invalid = Problem(400, "invalid_multipart")
    if parts[0] or parts[-1] not in (b"--", b"--\r\n") or not 3 <= len(parts) <= 9:
        raise invalid
    fields = {}
    for part in parts[1:-1]:
        head, sep, data = part.partition(b"\r\n\r\n")
        if (not sep or len(head) > 4096 or not head.startswith(b"\r\n")
                or not data.endswith(b"\r\n")):
            raise invalid
        disposition = [line for line in head.split(b"\r\n")
                       if line.lower().startswith(b"content-disposition:")]
        if len(disposition) != 1:
            raise invalid
        name = re.fullmatch(rb'Content-Disposition:\s*form-data;\s*name="(\w+)"'
                            rb'(?:;\s*filename="[^"\r\n]*")?', disposition[0], re.I)
        if not name or name[1] in fields:
            raise invalid
        data = data[:-2]
        if name[1] == b"file":
            if len(data) > ASR_BYTES:
                raise Problem(413, "audio_too_large")
            fields[b"file"] = data
        elif name[1] in (b"model", b"asr", b"language", b"response_format") and len(data) <= 256:
            try:
                fields[name[1]] = data.decode("utf-8")
            except UnicodeError:
                raise invalid from None
        else:
            raise invalid
    language = fields.get(b"language") or None
    fmt = fields.get(b"response_format", "json")
    if (not fields.get(b"file") or fmt not in ("json", "text")
            or language and not re.fullmatch("[a-z]{2,3}", language)):
        raise invalid
    selector = fields.get(b"asr") or fields.get(b"model")
    return fields[b"file"], language, fmt, selector


def dispatch(engines, route, content_type, body):
    if route == "transcriptions":
        recording, language, fmt, selector = multipart(content_type, body)
        text = engines.transcribe(recording, language, selector)
        if fmt == "text":
            return "text/plain; charset=utf-8", text.encode("utf-8")
        return "application/json", encode({"text": text})

    if content_type.partition(";")[0].strip().lower() != "application/json":
        raise Problem(415, "json_required")
    if route == "convert":
        obj = object_from(body, {"audio", "voice", "pitch"})
        pitch = obj.get("pitch", 0)
        if type(pitch) is not int or not -12 <= pitch <= 12:
            raise Problem(400, "invalid_pitch")
        voice = field(obj.get("voice"), 64)
        return "audio/wav", engines.convert(unpack(obj.get("audio"), SONG_BYTES), voice, pitch)

    obj = object_from(body, {"model", "voice", "sid", "input", "speed", "response_format",
                             "reference_audio", "reference_text"})
    model = field(obj.get("model"), 256)
    if "sid" in obj and (model != "sherpa-vits" or obj.get("voice", obj["sid"]) != obj["sid"]):
        raise Problem(400, "invalid_speaker")
    voice = field(obj.get("voice", obj.get("sid")), 128)
    text = field(obj.get("input"), 600)
    speed = obj.get("speed", 1)
    if type(speed) not in (int, float) or not 0.25 <= speed <= 4:
        raise Problem(400, "invalid_speed")
    if obj.get("response_format", "mp3") != "mp3":
        raise Problem(400, "mp3_required")
    if model == "sherpa-vits":
        if "reference_audio" in obj or "reference_text" in obj:
            raise Problem(400, "vits_reference_forbidden")
        if not re.fullmatch(r"[0-9]{1,2}|1[0-9]{2}", voice):
            raise Problem(400, "invalid_speaker")
        return "audio/mpeg", engines.vits(text, speed, int(voice))
    ref = unpack(obj["reference_audio"], REF_BYTES) if "reference_audio" in obj else None
    transcript = obj.get("reference_text")
    if transcript == "":
        transcript = None
    if transcript is not None:
        transcript = field(transcript, 600)
    return "audio/mpeg", engines.speech(text, speed, ref, transcript)


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 20

    def log_message(self, *args):
        pass

    def send_error(self, code, message=None, explain=None):
        # Do not reflect request lines, unsupported methods, or raw parser errors.
        self.fail(code, "invalid_request")

    def reply(self, status, content_type, data):
        self.close_connection = True
        self.send_response_only(status)
        self.send_header("Connection", "close")
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        if status == 401:
            self.send_header("WWW-Authenticate", "Bearer")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def fail(self, status, code):
        self.reply(status, "application/json", encode({"error": {"code": code, "message": code}}))

    def authorized(self):
        values = self.headers.get_all("Authorization", [])
        if len(values) != 1:
            return False
        scheme, _, value = values[0].partition(" ")
        return (scheme.lower() == "bearer" and value.isascii()
                and hmac.compare_digest(value, self.server.token))

    def handle_expect_100(self):
        if not self.authorized():
            self.fail(401, "unauthorized")
            return False
        return super().handle_expect_100()

    def parse_request(self):
        if not super().parse_request():
            return False
        if not self.authorized():
            self.fail(401, "unauthorized")
            return False
        return True

    def do_GET(self):
        if self.path == BASE + "setup":
            if "Transfer-Encoding" in self.headers or self.headers.get_all("Content-Length", []) not in ([], ["0"]):
                return self.fail(400, "unexpected_body")
            return self.setup_action("setup", {})
        if self.path != BASE + "capabilities":
            return self.fail(404, "unknown_endpoint")
        self.reply(200, "application/json", encode(self.server.engines.capabilities()))

    def setup_action(self, action, payload):
        if self.server.model_setup is None:
            return self.fail(503, "setup_unavailable")
        try:
            report = self.server.model_setup.handle(action, payload)
            data = encode(report)
        except ValueError:
            return self.fail(400, "setup_rejected")
        except Exception:
            return self.fail(503, "setup_unavailable")
        self.reply(200, "application/json", data)

    def read_body(self, size):
        # Limit wall time too, so a slow sender cannot indefinitely occupy inference.
        deadline = time.monotonic() + 60
        data = bytearray()
        while len(data) < size:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Problem(408, "request_timeout")
            self.connection.settimeout(min(self.timeout, remaining))
            block = self.rfile.read1(min(size - len(data), 128 * 1024))
            if not block:
                raise Problem(400, "incomplete_request")
            data.extend(block)
        self.connection.settimeout(self.timeout)
        return bytes(data)

    def do_POST(self):
        route = self.path.removeprefix(BASE)
        if not self.path.startswith(BASE) or route not in LIMITS:
            return self.fail(404, "unknown_endpoint")
        if "Transfer-Encoding" in self.headers or "Content-Encoding" in self.headers:
            return self.fail(400, "unsupported_encoding")
        lengths = self.headers.get_all("Content-Length", [])
        if len(lengths) != 1 or not re.fullmatch("[0-9]{1,12}", lengths[0]):
            return self.fail(411, "content_length_required")
        size = int(lengths[0])
        if size > LIMITS[route]:
            return self.fail(413, "request_too_large")
        if len(self.headers.get_all("Content-Type", [])) != 1:
            return self.fail(415, "content_type_required")
        control = route in ("install", "cancel")
        if not control and not self.server.inference.acquire(blocking=False):
            return self.fail(429, "busy")
        try:
            body = self.read_body(size)
            if control:
                if self.headers.get_content_type() != "application/json":
                    raise Problem(415, "json_required")
                payload = object_from(body, {"id", "fishy"} if route == "install" else {"id"})
                if payload.get("id") != "cpu-zh" or ("fishy" in payload and payload["fishy"] is not True):
                    raise Problem(400, "invalid_bundle")
                return self.setup_action(route, payload)
            mime, data = dispatch(self.server.engines, route, self.headers["Content-Type"], body)
        except Problem as exc:
            return self.fail(exc.status, exc.code)
        except subprocess.TimeoutExpired:
            return self.fail(504, "inference_timeout")
        except TimeoutError:
            return self.fail(408, "request_timeout")
        except Exception:
            return self.fail(502, "inference_failed")
        finally:
            if not control:
                self.server.inference.release()
        self.reply(200, mime, data)


class Server(ThreadingHTTPServer):
    daemon_threads = False  # Let active jobs clean up on Ctrl+C.
    allow_reuse_address = os.name != "nt"

    def __init__(self, address, token, engines):
        if not TOKEN_PATTERN.fullmatch(token):
            raise ValueError("invalid token")
        self.token, self.engines = token, engines
        self.model_setup = None
        if ModelSetup is not None:
            self.model_setup = ModelSetup(engines.config.install_dir, engines.activate,
                                          engines.ready, engines.install_available)
        self.slots = threading.BoundedSemaphore(8)
        self.inference = threading.Lock()
        super().__init__(address, Handler)

    def server_close(self):
        super().server_close()  # drain request threads before closing the owned worker
        gpu = getattr(self.engines, "gpu", None)
        if gpu is not None:
            gpu.close()

    def process_request(self, request, address):
        if self.slots.acquire(blocking=False):
            super().process_request(request, address)
        else:
            self.shutdown_request(request)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address):
        pass


def arguments(argv=None):
    parser = argparse.ArgumentParser(description="本地声线工坊 m176",
                                     epilog="仅限获授权的音频与音色。令牌从 VOICE_WORKSHOP_TOKEN 读取。")
    parser.add_argument("--host", default="127.0.0.1", type=ipaddress.IPv4Address)
    parser.add_argument("--port", default=8765, type=int)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    parser.add_argument("--gpu-idle-seconds", type=int, default=0,
                        help="0: exit after each job (default). 1-600: reuse one private CUDA ASR or clone worker until idle.")
    parser.add_argument("--install-dir", type=lambda value: Path(value).absolute(),
                        help="显式允许安装 cpu-zh 的本地目录，默认禁用下载")
    for option in ("asr-dir", "tts-dir", "reference-wav", "applio-dir", "applio-python",
                   "voices-dir", "ffmpeg", "vits-dir", "paraformer-dir"):
        parser.add_argument("--" + option, type=lambda value: Path(value).absolute())
    args = parser.parse_args(argv)
    if not 0 <= args.gpu_idle_seconds <= 600 or (args.gpu_idle_seconds and args.device != "cuda"):
        parser.error("--gpu-idle-seconds requires --device cuda and a value from 0 to 600")
    if args.vits_dir and (args.tts_dir or args.reference_wav):
        parser.error("--vits-dir 与 --tts-dir、--reference-wav 互斥")
    return args


def main():
    args = arguments()
    token = os.environ.pop("VOICE_WORKSHOP_TOKEN", "")
    if not TOKEN_PATTERN.fullmatch(token):
        raise SystemExit("请设置 VOICE_WORKSHOP_TOKEN，使用至少 32 位随机令牌。")
    if not 1 <= args.port <= 65535:
        raise SystemExit("端口必须在 1 至 65535 内。")
    try:
        engines = Engines(args)
        with Server((str(args.host), args.port), token, engines) as server:
            caps = engines.capabilities()
            print("m176 | asr={asr} clone={clone} convert={convert} vits={vits} "
                  "speakers={speakers} paraformer={paraformer} | Ctrl+C 停止".format(**caps), flush=True)
            print("仅限已获授权的音频、声线和作品。请明确标识合成内容。", flush=True)
            if not engines.ffmpeg:
                print("未检测到可用的本地 FFmpeg，请检查 --ffmpeg。", flush=True)
            if args.install_dir:
                if server.model_setup is None or not engines.install_available:
                    print("一键安装不可用，请检查安装模块、CPU 依赖及互斥参数。", flush=True)
                else:
                    print("已允许持有令牌的客户端发起 cpu-zh 下载和取消操作。", flush=True)
            if not args.host.is_loopback:
                print("警告：HTTP 明文传输令牌和音频。仅限受信局域网，勿开放公网。", flush=True)
            server.serve_forever()
    except KeyboardInterrupt:
        pass
    except OSError:
        raise SystemExit("服务启动失败，请检查端口、监听地址和临时目录。") from None


if __name__ == "__main__":
    main()
