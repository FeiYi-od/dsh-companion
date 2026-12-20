"""Bounded inputs and codec operations. FFmpeg never receives a client path."""
import base64
import binascii
import io
import math
import struct
import subprocess
import wave

MIB = 1024 * 1024
REF_BYTES, REF_SECONDS = 4 * MIB, 15
ASR_BYTES, ASR_SECONDS = 12 * MIB, 120
SONG_BYTES, SONG_SECONDS = 32 * MIB, 300
SPEECH_SECONDS = 60
PREFIX = "data:audio/wav;base64,"


class Problem(Exception):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__(code)


def unpack(value, limit):
    if not isinstance(value, str) or not value.startswith(PREFIX):
        raise Problem(400, "wav_data_url_required")
    if len(value) - len(PREFIX) > 4 * ((limit + 2) // 3):
        raise Problem(413, "audio_too_large")
    try:
        data = base64.b64decode(value[len(PREFIX):], validate=True)
    except (ValueError, binascii.Error):
        raise Problem(400, "invalid_base64") from None
    if len(data) > limit:
        raise Problem(413, "audio_too_large")
    return data


def pcm_wav(pcm, rate=24000):
    out = io.BytesIO()
    with wave.open(out, "wb") as wav:
        wav.setparams((1, 2, rate, 0, "NONE", ""))
        wav.writeframes(pcm)
    return out.getvalue()


def read_wav(data, seconds):
    # Validate RIFF length and all frames. Discard metadata before decoding.
    invalid = Problem(400, "invalid_pcm16_wav")
    if (len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE"
            or struct.unpack_from("<I", data, 4)[0] + 8 != len(data)):
        raise invalid
    pos = 12
    fmt = pcm = None
    for _ in range(64):
        if pos == len(data):
            break
        if pos + 8 > len(data):
            raise invalid
        kind, size = struct.unpack_from("<4sI", data, pos)
        pos += 8
        if pos + size > len(data):
            raise invalid
        if kind == b"fmt ":
            if fmt or size < 16:
                raise invalid
            fmt = struct.unpack_from("<HHIIHH", data, pos)
        elif kind == b"data":
            if pcm is not None:
                raise invalid
            pcm = data[pos:pos + size]
        pos += size + (size % 2)
    if pos != len(data) or not fmt or not pcm:
        raise invalid
    codec, channels, rate, bps, align, bits = fmt
    if (codec != 1 or channels not in (1, 2) or not 8000 <= rate <= 96000
            or bits != 16 or align != channels * 2 or bps != align * rate
            or len(pcm) % align):
        raise invalid
    if len(pcm) > seconds * bps:
        raise Problem(413, "audio_too_long")
    return pcm, channels, rate


def raw_args(rate, channels=1):
    return ["-f", "s16le", "-ar", str(rate), "-ac", str(channels)]


class Codec:
    def __init__(self, program, env):
        self.program, self.env = program, env

    def _run(self, data, source, dest, max_bytes, filters="anull"):
        args = [self.program, "-nostdin", "-hide_banner", "-loglevel", "error",
                "-xerror", "-max_alloc", str(64 * MIB), "-threads", "1", "-filter_threads", "1",
                "-protocol_whitelist", "pipe", *source, "-i", "pipe:0",
                "-map", "0:a:0", "-map_metadata", "-1", "-vn", "-sn", "-dn",
                "-af", "asetpts=N/SR/TB," + filters,
                "-fs", str(max_bytes + 4096), *dest, "pipe:1"]
        try:
            result = subprocess.run(args, shell=False, env=self.env, input=data,
                                    stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                    timeout=30, check=True)
        except subprocess.CalledProcessError:
            raise Problem(400, "invalid_audio") from None
        if not result.stdout:
            raise Problem(400, "empty_audio")
        if len(result.stdout) > max_bytes:
            raise Problem(413, "audio_too_long")
        return result.stdout

    def normalize(self, data, seconds, rate=24000, *, recording=False, speed=1.0):
        if data.startswith(b"RIFF"):
            data, channels, hz = read_wav(data, seconds)
            source = raw_args(hz, channels)
            if hz == rate and channels == 1 and speed == 1:
                return data
        elif recording and data.startswith(b"\x1aE\xdf\xa3"):
            source = ["-f", "matroska"]
        elif recording and data.startswith(b"OggS"):
            source = ["-f", "ogg"]
        elif recording and data[4:8] == b"ftyp":
            source = ["-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"]
        elif recording and (data.startswith(b"ID3") or data[:2] in (b"\xff\xfb", b"\xff\xf3")):
            source = ["-f", "mp3"]
        else:
            raise Problem(415, "unsupported_audio")
        # Two atempo stages keep each factor within 0.5..2 without changing pitch.
        factor = math.sqrt(speed)
        filters = f"atempo={factor},atempo={factor}" if speed != 1 else "anull"
        return self._run(data, source, raw_args(rate), rate * 2 * seconds, filters)

    def mp3(self, wav, speed, *, level_speech=False):
        pcm = self.normalize(wav, SPEECH_SECONDS, speed=speed)
        filters = "anull"
        if level_speech:
            # Apply after tempo adjustment, before the only lossy encoding.
            # Sub-400 ms clips have no complete loudness measurement block.
            filters = ("loudnorm=I=-15:TP=-2:LRA=7,aresample=24000" if len(pcm) >= 24000
                       else "volume=7dB,alimiter=limit=0.8:level=0:latency=1")
        return self._run(pcm, raw_args(24000),
                         ["-ar", "24000", "-c:a", "libmp3lame", "-b:a", "96k", "-f", "mp3"], MIB, filters)
