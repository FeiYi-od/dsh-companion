# 本地声线工坊 m185

## 可选声线 · 鱼鱼酱（187）

在语音设置里选择本地 187 号，语速填 1.2 可加快朗读。该声线按原速合成后保留音调变速，常规语句的目标响度为 −15 LUFS，峰值目标为 −2 dBTP。短于半秒的语气词单独增益并限幅。处理仅作用于鱼鱼酱的合成语音，不调整系统音量、识别录音或歌声。

下载并配置中文 CPU 组合时，只有明确同意**仅供个人非商业使用**，才会附带获取鱼鱼酱。也可以只装 CPU，之后再补装声线。请阅读 [上游说明](https://github.com/bbfang2025-cyber/dsh-pet-voice-fishy) 和模型的 `MODEL_CARD.txt`。权重不随插件分发。

也可在工坊目录独立执行 `python install_fishy.py --personal-use`。完全离线时，把 [上游发布页](https://github.com/bbfang2025-cyber/dsh-pet-voice-fishy/releases/tag/v1.3.0) 的 `dsh-vits-yuyujiang-v2.tar.bz2` 放入本地目录，执行 `python install_fishy.py --personal-use --from-dir 目录`。指定目录后，缺包或校验失败都会直接报错，不联网。独立脚本将声线装在工坊的 `fishy/` 下，无需启动 HTTP 服务。

启用中文 VITS 后，在语音页重新检测本地服务，手动选择「187 鱼鱼酱」，保存后试听。建议语速 1.25×。原有 0 到 186 号保持不变。中文合成使用编号 `187`，歌声换声使用名称 `fishy`。

独立的前台 HTTP 服务。按需开启识别、参考音频克隆和歌声音色转换。默认只用本地模型，不安装依赖、不注册自启动。没有配置任何模型也可以启动并查询能力。

**授权与隐私**　只处理本人或已取得明确许可的声音、录音、歌曲和音色模型。先核对允许的用途、保存期限和发布范围，生成内容请标明为合成或转换。请勿冒充他人、绕过身份核验或上传无关人员的声音。服务无法代替你核验授权。持有令牌的人能使用所有已启用的音色，包括默认参考音频。

**网络风险**　默认只监听 `127.0.0.1`。HTTP 明文传输令牌、文本和音频。局域网使用时仅绑定受信网卡并限制来源设备，跨不可信链路请使用受保护的隧道或 HTTPS 反向代理，勿直接暴露公网。这里使用 [Python 标准库 HTTP 服务](https://docs.python.org/3/library/http.server.html)，适合个人自用。没有匿名接口、网页控制台或跨域放行。不要把令牌放进 URL、前端源码、命令行参数或日志。若泄漏，请更换令牌后重启。

## 快速开始

下载声线工坊后解压到可写目录，准备 Python 3.11 和提供 libmp3lame 的 FFmpeg。在解压目录里运行 `python start.py`，Linux 也可用 `python3 start.py`。按提示选择监听地址，确认后创建独立环境、安装 CPU 依赖并生成本机密钥。插件和服务在同一台设备可直接回车。NAS 调用另一台电脑时，填写那台电脑的局域网 IPv4，并将访问范围限制到 NAS。

保持窗口打开。在「语音 → 本机或局域网」填写终端给出的服务地址和访问密钥，保存后检测设备。若需要再查看密钥，在同一目录运行 `python start.py --show-token`，只在自己设备上查看。点击推荐模型的一键配置后再下载权重，完成后先试听，再用短录音检查识别。私聊和点歌开关单独管理。手工配置 GPU、API 和声线授权步骤也可从语音页顶部「说明」查看。

## 可选的一键安装

**下载授权**　仅在启动时明确传入 `--install-dir` 才允许通过服务下载。启用后，持有服务令牌的客户端可发起或取消固定的 CPU 组合及可选声线下载，将消耗服务机的网络流量及磁盘空间。请使用受信、可写、专用的目录。服务启动和查询状态均不会主动下载。安装请求体不接收下载来源、路径或令牌。

将配套的 `model_setup.py` 和服务放在同一目录。按下文预装 sherpa-onnx、NumPy 和支持 libmp3lame 的 FFmpeg，设置 `VOICE_WORKSHOP_TOKEN` 后运行以下命令。局域网使用时把监听地址改为实际内网地址。

```bash
python3 -B server.py --host 127.0.0.1 --port 8765 --install-dir /srv/voice/models
```

Windows 可使用 `python -B server.py --install-dir 'D:\Voice\models'`。一键安装不覆盖手动模型。若设置了 `--tts-dir`、`--reference-wav`、`--vits-dir` 或 `--paraformer-dir`，安装会被禁用。已有 faster-whisper 或 RVC 时仍可使用一键安装。未随服务提供安装模块时，安装相关接口返回 503，本地推理仍可用。

接口均须提供同一 Bearer 鉴权，下面列的是完整路径。POST 只收 `application/json`，请求体上限为 1024 字节。

| 方法和路径 | 用途 | 请求体 |
| --- | --- | --- |
| `GET /v1/audio/setup` | 查询服务机资源、安装条件及当前任务 | 无 |
| `POST /v1/audio/install` | 只装 CPU 组合，未同意时省略 fishy | `{"id":"cpu-zh"}` |
| `POST /v1/audio/install` | 仅在明确同意个人非商业使用后附带安装鱼鱼酱。CPU 已就绪时只补装声线 | `{"id":"cpu-zh","fishy":true}` |
| `POST /v1/audio/cancel` | 请求取消当前下载 | `{"id":"cpu-zh"}` |

三个接口成功时直接返回同一结构的 JSON 对象。以下是模拟示例，容量和进度均以字节计。

```json
{
  "cpu": "CPU", "cores": 4, "ram": 8589934592, "free": 4294967296,
  "gpu": "", "vram": 0, "vfree": 0, "disk": 10737418240,
  "canInstall": true, "ready": false,
  "job": {"id": "cpu-zh", "state": "downloading", "bytes": 1048576, "total": 209715200}
}
```

`canInstall` 表示服务允许安装，`ready` 只表示 VITS 与 Paraformer 已同时启用。提交后轮询 `setup`，以 `job.state` 判断任务是否完成。无任务时可省略 `job`。

- `downloading` 表示仍在处理，即使 `ready` 已为 `true` 也要继续轮询。
- `done` 表示本次请求的组件均已就绪。通过 `GET /v1/audio/capabilities` 检查 `fishy` 为数字 `1` 后，才可选用 `"voice":"187"`。`speakers` 是音色总数。
- `failed` 时查看 `job.reason`。若 `ready` 为 `true`，CPU 组合仍可用。修复声线包后，可再次提交含 `"fishy":true` 的请求，只补装鱼鱼酱。`cancelled` 表示已取消，已启用的模型保留。

安装完成后无需重启。重启时同一安装目录下已有以下两个完整子目录即可直接复用，缺件时不会只启用其中一个。

```text
cpu-zh/
  vits-zh-hf-fanchen-C/
  sherpa-onnx-paraformer-zh-small-2024-03-09/
```

离线安装时，把原版 `vits-zh-hf-fanchen-C.tar.bz2` 和 `sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2` 放在 `--install-dir` 指定的目录顶层。需要鱼鱼酱时，把 `dsh-vits-yuyujiang-v2.tar.bz2` 也放在同一层，仍需明确同意。优先使用本地包，缺哪份才下载哪份。大小或 SHA-256 校验失败会停止安装，保留原文件。声线独立安装在 `--install-dir` 下的 `fishy/dsh-vits-yuyujiang-v2/`，已有完整的独立脚本安装也可复用。不会覆盖已有的同名目录。

## 鱼鱼酱歌声换声

`fishy` 使用 WORLD 在 CPU 上做**轻量音色映射**，与 Applio 的 RVC 换声是两套独立的实现。它调整干声的频谱包络，尽量保留旋律和节奏。请先分离伴奏，转换完成后自行混回。只处理本人或已获授权的人声，鱼鱼酱仅供个人非商业使用。

1. `python start.py` 默认准备 `pyworld-prebuilt==0.3.6.post1`，已有 CPU 环境可选择补装。手动部署时请在服务使用的 Python 环境里安装该版本和 NumPy。缺少歌声依赖时仍可使用中文语音和已配置的 RVC。
2. 装好 CPU 组合和鱼鱼酱后，查询 `GET /v1/audio/capabilities`，可用时 `voices` 首项为 `fishy`。在歌声工坊选它，或向 `POST /v1/audio/convert` 提交 `{"voice":"fishy","audio":"data:audio/wav;base64,...","pitch":0}`。移调范围为 −12 到 12 个整数半音。
3. 首次转换若没有模型，离线子进程会用中文 VITS 的 6 号音色和鱼鱼酱合成 16 对固定练习句，调用 `fit` 后再转换。请预留额外时间，并确保声线目录可写。启动和查询能力不会触发拟合。用户上传的干声只用于当次转换，聊天内容不参与训练。

模型固定保存在当前鱼鱼酱目录的 `fishy-v1.npz`。一键安装默认路径为 `models/fishy/dsh-vits-yuyujiang-v2/fishy-v1.npz`，独立安装时去掉开头的 `models/`。自定义 `--install-dir` 时用实际目录替换 `models`。后续转换直接复用模型，遇到损坏的文件请先备份再移走，下一次转换即可重新拟合。

### 使用自己的配对录音

在 `source` 和 `target` 两个目录分别放源人声和目标人声，共 1 到 100 对。每对文件同名、同词，使用 24 kHz、单声道、PCM16 WAV，每段 0.2 到 15 秒。请准备足够的清晰有声片段。停止服务并备份已有模型，以下命令会在拟合成功后替换指定文件。示例使用 Windows 默认安装路径，在工坊目录执行。

```powershell
.\.venv\Scripts\python.exe -B fishy_singing.py pairs .\models\fishy\dsh-vits-yuyujiang-v2\fishy-v1.npz .\source .\target
```

重新启动服务后仍选择 `fishy`。自定义配对仅通过本地脚本提供，HTTP 接口不接受模型或录音目录路径。

## NAS 轻量 CPU 模式

在服务解释器的虚拟环境预装 sherpa-onnx 1.12.x 或 1.13.x 和 NumPy，准备本地 FFmpeg，合成需有 libmp3lame。无需 PyTorch。服务以 `-I` 隔离模式调用解释器，可用 `python3 -I -c "import sherpa_onnx, numpy"` 确认包可见。按下文设置 `VOICE_WORKSHOP_TOKEN` 后，在本目录执行以下命令，把地址和目录换成实际值。

```bash
python3 -B server.py --host 192.0.2.20 --port 8765 \
  --vits-dir /srv/voice/vits-zh-hf-fanchen-C \
  --paraformer-dir /srv/voice/sherpa-onnx-paraformer-zh-small-2024-03-09
```

- [VITS 中文 187 音色](https://k2-fsa.github.io/sherpa/onnx/tts/pretrained_models/vits.html#csukuangfj-vits-zh-hf-fanchen-c-chinese-187-speakers) 需要 `vits-zh-hf-fanchen-C.onnx`、`lexicon.txt`、`tokens.txt`。合成请求示例为 `{"model":"sherpa-vits","voice":"0","input":"你好","speed":1,"response_format":"mp3"}`，音色是字符串 `"0"` 到 `"186"`。按接口自动选择 [1.12 关键字调用](https://github.com/k2-fsa/sherpa-onnx/blob/v1.12.0/python-api-examples/offline-tts.py) 或 [1.13 GenerationConfig](https://github.com/k2-fsa/sherpa-onnx/blob/v1.13.0/python-api-examples/offline-tts.py)，由模型应用语速。
- 短编号直接传 `"voice":"6"` 或 `"voice":"16"`，也可用 `"sid":"6"` 代替 `voice`。两字段同时提供时必须一致。
- VITS 目录包含 `date.fst`、`number.fst` 和 `phone.fst` 三个普通文件时，按此顺序启用文本规则，帮助朗读“3点半”等表达。目录路径请避开英文逗号。VITS 将独立的 QQ、qq 或 Qq 读作“扣扣”，Paraformer 将识别到的独立 QQ 字母统一为 `qq`。标识符中的字母（如 AQQ、QQ2）保持原样。
- **克隆和 CPU 音色互斥。** `--vits-dir` 不可与 `--tts-dir` 或 `--reference-wav` 一起使用。VITS 请求只要包含 `reference_audio` 或 `reference_text` 就返回 400，即使字段为空。克隆不可用时返回 503，绝不自动切换为普通合成。
- [Paraformer 中文小模型](https://k2-fsa.github.io/sherpa/onnx/pretrained_models/offline-paraformer/paraformer-models.html#csukuangfj-sherpa-onnx-paraformer-zh-small-2024-03-09-chinese-english) 需要 `model.int8.onnx` 和 `tokens.txt`。转写表单传 `file` 和 `asr=paraformer`，也支持 `model=paraformer`，前者优先。省略两者时优先使用已配置的 faster-whisper，否则使用 Paraformer。显式指定 Paraformer 时缺件返回 503。长录音每 30 秒分段识别以节约内存，切点处可能出现断词。
- 两个目录均可单独配置。两项都可用且未启用换声时，能力示例为 `{"clone":false,"convert":false,"asr":true,"voices":[],"vits":true,"speakers":187,"paraformer":true}`。`asr` 表示任一识别后端可用。VITS 不可用时 `speakers` 为 0，`voices` 列出可用的歌声换声名称。
- 两条 sherpa 路线固定使用 CPU 和 2 个推理线程，忽略 `--device`，单任务串行，用完退出子进程释放模型。首次和后续请求均有加载开销。

## 准备本地环境

建议在独立虚拟环境使用 Python 3.12。HTTP 层只用标准库。所有音频能力共用本地 [FFmpeg](https://ffmpeg.org/documentation.html)，须能从 PATH 找到，也可传 `--ffmpeg` 指定可执行文件。克隆还需 `libmp3lame` 和 `atempo`。配置项均为管理员提供的本地路径，仅使用可信程序、依赖、权重和索引。不要向其他用户开放这些目录的写权限。

| 能力 | 已核对的接口和版本 | 本地准备 |
| --- | --- | --- |
| ASR | [faster-whisper 1.2.1](https://github.com/SYSTRAN/faster-whisper/blob/v1.2.1/faster_whisper/transcribe.py) | 服务环境预装 `faster-whisper==1.2.1` 及依赖。`--asr-dir` 指向完整的 [CTranslate2 模型目录](https://huggingface.co/Systran/faster-whisper-small/tree/main)，含 `model.bin`、`config.json`、`tokenizer.json` 和 `vocabulary.txt` 或 `vocabulary.json`。缺少分词器会停用识别。 |
| 克隆 | [qwen-tts 0.1.1](https://pypi.org/project/qwen-tts/0.1.1/) · [官方克隆接口](https://github.com/QwenLM/Qwen3-TTS#voice-clone) · [依赖](https://github.com/QwenLM/Qwen3-TTS/blob/main/pyproject.toml) | 服务环境预装 `qwen-tts==0.1.1`、匹配设备的 [PyTorch](https://pytorch.org/)、torchaudio 和上游依赖。`--tts-dir` 指向 [0.6B](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-0.6B-Base/tree/main) 或 [1.7B](https://huggingface.co/Qwen/Qwen3-TTS-12Hz-1.7B-Base/tree/main) 的完整 12Hz Base 目录，保留 `speech_tokenizer/` 子目录及两套 safetensors。`tts_model_type` 必须为 `base`。 |
| RVC | [Applio 3.7.2](https://github.com/IAHispano/Applio/releases/tag/3.7.2) · [core.py](https://github.com/IAHispano/Applio/blob/3.7.2/core.py) · [资源目录](https://github.com/IAHispano/Applio/blob/3.7.2/rvc/lib/tools/prerequisites_download.py) | `--applio-dir` 指向含 `core.py` 的上游根目录，`--applio-python` 指向其已装完整依赖的 Python 解释器。需有 `rvc/models/predictors/rmvpe.pt` 和 `rvc/models/embedders/contentvec/` 内的 `config.json`、`pytorch_model.bin`。`--voices-dir` 见下文。 |

推理进程使用 Python 隔离模式。请将包安装在对应解释器的虚拟环境中，避免依赖用户级安装或 `PYTHONPATH`。已有完整离线 wheel 目录时，可按需执行 `python -m pip install --no-index --find-links ./wheels faster-whisper==1.2.1 qwen-tts==0.1.1`，删去不用的包。Applio 保留自己的解释器。各上游代码许可、模型许可和声音使用授权分别核对，特别是 [Applio 使用条款](https://github.com/IAHispano/Applio/blob/3.7.2/TERMS_OF_USE.md)。

请使用已完整落盘的模型目录。克隆模型根目录的 `config.json`、Applio 的 `core.py` 和默认参考 WAV 必须是实际文件，符号链接会被拒绝。

RVC 目录仅扫描顶层。放入成对、非空、非符号链接的 `晴天.pth` 和 `晴天.index`，即可得到音色 ID `晴天`。名称限 1–64 个字母、数字、汉字等 Unicode 单词字符、下划线、内部空格或连字符，以单词字符开头。索引完整路径请避开小写 `trained`，因为 [上游会改写这个路径](https://github.com/IAHispano/Applio/blob/3.7.2/rvc/infer/infer.py#L203-L210)。推荐输入干净的单独人声，伴奏请自行分轨并在转换后混回。

## 启动与停止

在本目录运行。用密码管理器生成并保存独立的 32–256 位随机令牌，建议用字母、数字、`-` 和 `_`。在客户端填同一令牌。以下路径为示例，直接删掉不用的能力参数。只验证启动时可仅运行 `python -B server.py`，仍需设置令牌。

**Windows PowerShell**

```powershell
$secret = Read-Host '本地服务令牌' -AsSecureString
$env:VOICE_WORKSHOP_TOKEN = [System.Net.NetworkCredential]::new('', $secret).Password
try {
    python -B server.py --host 127.0.0.1 --port 8765 `
        --asr-dir 'D:\Voice\whisper' --tts-dir 'D:\Voice\Qwen-Base' `
        --reference-wav 'D:\Voice\authorized.wav' `
        --applio-dir 'D:\Applio' --applio-python 'D:\Applio\.venv\Scripts\python.exe' `
        --voices-dir 'D:\Voice\presets'
} finally {
    Remove-Item Env:VOICE_WORKSHOP_TOKEN -ErrorAction SilentlyContinue
    $secret.Dispose()
}
```

**Linux Bash**

```bash
(
  read -rsp '本地服务令牌 ' VOICE_WORKSHOP_TOKEN
  echo
  export VOICE_WORKSHOP_TOKEN
  python -B server.py --host 127.0.0.1 --port 8765 \
    --asr-dir /srv/voice/whisper --tts-dir /srv/voice/Qwen-Base \
    --reference-wav /srv/voice/authorized.wav \
    --applio-dir /opt/Applio --applio-python /opt/Applio/.venv/bin/python \
    --voices-dir /srv/voice/presets
)
```

- 本机 Base URL 为 `http://127.0.0.1:8765/v1`。局域网示例中，若服务机的实际内网地址是 `192.0.2.20`，改用 `--host 192.0.2.20`，客户端填 `http://192.0.2.20:8765/v1`。不要重复添加 `/v1`。
- 默认 `--device cpu`，ASR 使用 int8，克隆使用 float32。已安装匹配驱动和依赖时可传 `--device cuda`。Applio 由自己的环境选设备。
- 启动时检查模型文件、关键依赖和 FFmpeg，在隔离子进程中检查 sherpa-onnx 和 NumPy 的导入，不加载权重。手动新增模型或预设后重启。每次推理使用独立子进程，模型加载会带来延迟。按 Ctrl+C 停止接收请求，等待当前任务清理退出。

## 请求约定

全部请求带 `Authorization: Bearer <令牌>`。POST 需要明确的 `Content-Length`，拒绝分块和压缩请求体。下表路径接在 Base URL 后。

| 请求 | 输入和返回 |
| --- | --- |
| `GET /audio/capabilities` | 例如 `{"clone":false,"convert":true,"asr":true,"voices":["fishy","晴天"]}`。内置换声可用时排在 RVC 预设前，并优先使用 `fishy` 名称。某项为 `false` 时仍可使用其他项目。 |
| `POST /audio/speech` | JSON 示例 `{"model":"local","voice":"authorized","input":"早上好","speed":1,"response_format":"mp3"}`。返回二进制 `audio/mpeg`。这里使用了 `--reference-wav`，未配置时须加 `reference_audio`。 |
| `POST /audio/convert` | JSON 示例 `{"audio":"data:audio/wav;base64,...","voice":"晴天","pitch":0}`。`pitch` 是 −12 到 12 的整数半音，默认 0。返回 `audio/wav`，PCM16 小端、单声道、24 kHz。 |
| `POST /audio/transcriptions` | `multipart/form-data`，二进制文件字段 `file`，可选 `model`、小写语言代码 `language`（如 `zh`）、`response_format`。默认返回 `{"text":"识别结果"}`，`response_format=text` 返回 UTF-8 纯文本。 |

除上述 CPU 路线外，合成的 `model`、`voice` 和转写的 `model` 是兼容字段，无法指定路径或下载模型。克隆的 `reference_audio` 与转换的 `audio` 都使用完整 `data:audio/wav;base64,...`，将省略号替换为 WAV 文件字节的标准 Base64。请求中的参考音频优先于默认文件。`reference_text` 填该段准确原文，省略时使用仅说话人向量模式，相似度可能下降。`speed` 范围为 0.25–4，克隆由 [FFmpeg atempo](https://ffmpeg.org/ffmpeg-filters.html#atempo) 调整。Qwen 生成上限为 720 个新 token，长文请分句。

| 音频 | 原始文件上限 | 时长上限 | 格式 |
| --- | --- | --- | --- |
| 参考音频 | 4 MiB | 15 秒 | PCM16 WAV，1 或 2 声道，8–96 kHz |
| 歌声输入 | 32 MiB | 300 秒 | 同上 |
| 识别输入 | 12 MiB | 120 秒 | 同上，另支持本机 FFmpeg 可从管道解码的 WebM、Ogg、MP3 和 MP4/M4A 录音 |
| 合成输出 | 1 MiB | 调速前后各 60 秒 | MP3，96 kbps |
| 转换输出 | 约 13.74 MiB | 300 秒 | 单声道 PCM16 WAV，24 kHz |

合成正文和参考原文各限 600 字符。含编码和表单的请求体上限分别为合成 6 MiB、转换 43 MiB、转写 12 MiB 加 64 KiB。超限请缩短音频或分段。

## 排查与离线验收

- `401` 检查 Bearer 令牌。`400/411/413/415` 检查字段、长度和格式。`429` 表示当前已有推理，稍后再试。`503` 先看能力和本地依赖。`502` 检查模型完整性、版本、设备和显存。`504` 表示子进程超时，推理上限 600 秒，单次编解码上限 30 秒。错误体仅含固定错误码。
- 不记录请求头、正文、文件名和堆栈。上传文件名被忽略。音频暂存于单次任务的私有临时目录，正常和异常返回时清理。强制结束进程或断电可能残留文件，请使用用户专属的临时目录。上游进程的标准输出和错误输出丢弃。
- 推理使用本地目录、离线环境变量和 Python 网络审计钩子。Applio 只在其目录执行固定的 `core.py infer` 参数，不经过 shell。缺少 [ContentVec 文件](https://github.com/IAHispano/Applio/blob/3.7.2/rvc/lib/utils.py#L222-L234) 时禁用 RVC，避免进入上游补下载流程。子进程隔离无法防御恶意原生库或模型，请只使用可信安装，必要时在系统层禁止推理环境出站。
- 在本目录执行 `python -B -X utf8 -m unittest discover -v`。测试只需 Python、NumPy 和带 libopus、AAC、libmp3lame 的 FFmpeg。测试使用合成样本、假令牌、模拟推理包和临时 `core.py`，只短时绑定回环随机端口。微型测试压缩包覆盖同意校验、离线安装、取消、保留 CPU 后补装声线、进度和重启识别，屏蔽网络下载和硬件探测。m176 离线验收环境为 Windows、Python 3.14.4、NumPy 2.5.5、FFmpeg 9.0.2。未验证实际权重、音质、GPU 或 Linux 运行效果。
