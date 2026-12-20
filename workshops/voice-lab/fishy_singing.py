"""Local paired-timbre regression for dry vocals, using WORLD on CPU.
Only generated practice sentences or explicit training pairs enter the fit.
No training audio, prompts from chats or user data are kept by this module.
"""
import argparse
from pathlib import Path
import os
import tempfile
import wave

for var in ("OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS", "OMP_NUM_THREADS"):
    os.environ[var] = "1"

import numpy as np
import pyworld as pw

RATE = 24000
HOP = 10.0
BANDS = 40
MODEL = "fishy-v1.npz"
PRACTICE = (
    "清晨的阳光照进窗户，茶杯里还有一点暖意。",
    "海面上吹来一阵风，把纸船轻轻推向远处。",
    "夏天到了，屋外的蝉声和雨声连成一片。",
    "你说今天要到公园看花，我已经准备好了。",
    "河边的树叶轻轻摇，桥上走过两个朋友。",
    "夜空中有一颗很亮的星星，你找到了吗？",
    "听，远处有列车开过，声音越来越近。",
    "我想把这一幅画送给你，放在小小的书桌旁。",
    "白云飘过山坡，青草在风中跳舞。",
    "橘子、葡萄和西瓜都是我喜欢的水果。",
    "从春天到秋天，我们一起走过很长的路。",
    "等我唱完这首歌，再讲一个好听的故事。",
    "啊，蓝色的月亮，慢慢升起在海上。",
    "暖暖的灯火映着雨后的街道，晚安。",
    "风吹起我的头发，小鱼游过透明的湖水。",
    "一二三四五六七，今天的练习就到这里。",
)


def analyse(audio):
    x = np.ascontiguousarray(audio, dtype=np.float64)
    raw, times = pw.dio(x, RATE, f0_floor=65, f0_ceil=1050, frame_period=HOP)
    f0 = pw.stonemask(x, raw, times, RATE)
    sp = pw.cheaptrick(x, f0, times, RATE)
    # Log spectral shape on a perceptual frequency grid, independent of gain.
    freq = np.linspace(0, RATE / 2, sp.shape[1])
    mel = 700 * np.expm1(np.linspace(0, np.log1p(10500 / 700), BANDS))
    idx = np.searchsorted(freq, mel).clip(0, len(freq) - 1)
    feat = np.log(np.maximum(sp[:, idx], 1e-13))
    feat -= feat.mean(axis=1, keepdims=True)
    return f0, times, sp, feat, idx


def align(a, b):
    # Banded dynamic time warping. Each voice has its own speaking rate.
    a = a - a.mean(axis=0)
    b = b - b.mean(axis=0)
    cost = (a*a).sum(1)[:, None] + (b*b).sum(1)[None, :] - 2*a@b.T
    m, n = cost.shape
    d = np.full((m+1, n+1), np.inf)
    d[0, 0] = 0
    for i in range(1, m+1):
        j0 = round(i*n/m)
        radius = max(8, int(n*.19))
        for j in range(max(1, j0-radius), min(n, j0+radius)+1):
            d[i, j] = cost[i-1, j-1] + min(d[i-1, j-1], d[i-1, j]+15, d[i, j-1]+15)
    i, j, path = m, n, []
    while i and j:
        path.append((i-1, j-1))
        move = np.argmin((d[i-1, j-1], d[i-1, j]+15, d[i, j-1]+15))
        i -= int(move != 2)
        j -= int(move != 1)
    return np.array(path[::-1]).T


def examples(src, dst):
    sf, _, _, x, _ = analyse(src)
    tf, _, _, y, _ = analyse(dst)
    a, b = align(x, y)
    voiced = (sf[a] > 0) & (tf[b] > 0)
    return x[a[voiced]], y[b[voiced]]


def features(x, mu, scale, proj):
    z = np.clip((x-mu)/scale, -3, 3)
    return np.column_stack((np.ones(len(z)), z, np.tanh(z@proj)))


def fit(pairs, path):
    xs, ys = zip(*(examples(src, dst) for src, dst in pairs))
    x, y = np.concatenate(xs), np.concatenate(ys)
    if len(x) < 240:
        raise ValueError("有效有声帧过少")
    mu, scale = x.mean(0), x.std(0).clip(0.3)
    proj = np.random.default_rng(185).normal(0, .14, (BANDS, 128))
    design = features(x, mu, scale, proj)
    penalty = np.eye(design.shape[1])*max(20, len(x)*.025)
    penalty[0, 0] = 0
    weights = np.linalg.solve(design.T@design+penalty, design.T@(y-x))
    if not np.isfinite(weights).all():
        raise ValueError("训练失败")
    path.parent.mkdir(exist_ok=True, parents=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        out = Path(temp) / MODEL
        np.savez(out, mu=mu, scale=scale, proj=proj, weights=weights)
        os.replace(out, path)
    print("训练完成，有声配对帧数", len(x), "模型字节", path.stat().st_size)


def load(path):
    if path.is_symlink() or path.stat().st_size > 512000:
        raise ValueError("模型文件无效")
    with np.load(path, allow_pickle=False) as data:
        return tuple(data[k] for k in ("mu", "scale", "proj", "weights"))


def render(audio, model, pitch):
    x = np.ascontiguousarray(audio, dtype=np.float64)
    if np.max(np.abs(x)) < 1e-5:
        return x
    f0, t, sp, feat, idx = analyse(x)
    ap = pw.d4c(x, f0, t, RATE)
    delta = features(feat, *model[:3]) @ model[3]
    # Retain consonants, melody, timing and loudness. Smooth the learned filter
    # in both frequency and time to avoid frame-to-frame discontinuities.
    delta *= (f0 > 0)[:, None]
    for axis in (0, 0, 1):
        padded = np.pad(delta, ((1, 1), (0, 0)) if axis == 0 else ((0, 0), (1, 1)), mode="edge")
        delta = (padded[:-2]+2*delta+padded[2:])/4 if axis == 0 else (padded[:, :-2]+2*delta+padded[:, 2:])/4
    grid = np.arange(sp.shape[1])
    gain = np.stack([np.interp(grid, idx, row) for row in np.clip(delta, -2.8, 2.8)])
    target = sp*np.exp(gain)
    target *= (sp.sum(1)/target.sum(1).clip(1e-15))[:, None]
    y = pw.synthesize(np.minimum(1100, f0*2**(pitch/12)), target, ap, RATE, frame_period=HOP)
    return np.pad(y[:len(x)], (0, max(0, len(x)-len(y))))


def read_pcm(path, seconds):
    with wave.open(str(path), "rb") as wav:
        if (wav.getframerate(), wav.getsampwidth(), wav.getnchannels()) != (RATE, 2, 1):
            raise ValueError("训练录音需要 24 kHz 单声道 PCM16 WAV")
        n = wav.getnframes()
        if n < RATE//5 or n > RATE*seconds:
            raise ValueError("音频长度不适用")
        raw = wav.readframes(n)
        if len(raw) != 2*n:
            raise ValueError("音频截断")
        return np.frombuffer(raw, "<i2").astype(np.float64)/32768


def convert(src, dest, path, pitch):
    if abs(pitch) > 12:
        raise ValueError("移调幅度过大")
    model = load(path)
    x = read_pcm(src, 300)
    out = np.zeros_like(x)
    step, cross = RATE*8, RATE//10
    for start in range(0, len(x), step):
        left, right = max(0, start-cross), min(len(x), start+step+cross)
        if len(x)-right < cross:
            right = len(x)
        part = render(x[left:right], model, pitch)
        if left:
            ramp = np.linspace(0, 1, cross*2)
            part[:len(ramp)] = part[:len(ramp)]*ramp + out[left:left+len(ramp)]*(1-ramp)
        out[left:right] = part
        if right == len(x):
            break
    peak = np.max(np.abs(out))
    if not np.isfinite(peak) or peak < 1e-5:
        raise ValueError("未检出可转换的人声")
    with wave.open(str(dest), "wb") as wav:
        wav.setparams((1, 2, RATE, 0, "NONE", ""))
        wav.writeframes((out*min(1, .96/peak)*32767).astype("<i2").tobytes())


def practice(base, fish):
    import sherpa_onnx as sh

    def generate(root, file, sid):
        cfg = sh.OfflineTtsConfig(model=sh.OfflineTtsModelConfig(
            vits=sh.OfflineTtsVitsModelConfig(model=str(root/file), tokens=str(root/"tokens.txt"),
                                             lexicon=str(root/"lexicon.txt")),
            provider="cpu", num_threads=2))
        service = sh.OfflineTts(cfg)
        items = []
        for text in PRACTICE:
            if hasattr(sh, "GenerationConfig"):
                options = sh.GenerationConfig()
                options.sid = sid
                result = service.generate(text, options)
            else:
                result = service.generate(text, sid=sid)
            audio = np.array(result.samples)
            count = int(len(audio)*RATE/result.sample_rate)
            items.append(np.interp(np.arange(count)*result.sample_rate/RATE, np.arange(len(audio)), audio))
        return items
    a = generate(base, "vits-zh-hf-fanchen-C.onnx", 6)
    b = generate(fish, "model.onnx", 0)
    return zip(a, b)


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description="轻量歌声换声，只处理个人非商用或已获授权录音")
    cli.add_argument("action", choices=["train", "pairs", "convert"])
    cli.add_argument("model", type=Path)
    cli.add_argument("source", type=Path)
    cli.add_argument("target", type=Path)
    cli.add_argument("--pitch", type=int, default=0)
    args = cli.parse_args()
    if args.action == "convert":
        convert(args.source, args.target, args.model, args.pitch)
    elif args.action == "pairs":
        files = sorted(args.source.glob("*.wav"))
        if not 1 <= len(files) <= 100:
            cli.error("请提供 1 到 100 对相同台词的同名 WAV")
        fit(((read_pcm(p, 15), read_pcm(args.target/p.name, 15)) for p in files), args.model)
    else:
        fit(practice(args.source, args.target), args.model)
