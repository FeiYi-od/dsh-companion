function GuideDetail({title,children}:{title:string;children:string}){
  return <div><dt>{title}</dt><dd>{children}</dd></div>
}

export function VoiceSetupGuide(){
  return <section className="dshc-voice-guide" aria-label="语音接入教程">
    <h3>语音接入与模型选择</h3>
    <svg className="dshc-guide-content__art" viewBox="0 0 360 148" role="img" focusable="false"
      aria-label="插件主机优先用本地服务。外部 API 每次授权后仅可用于普通识别和合成。"
      style={{margin: 'var(--dshc-s-4) auto'}} fontSize="13" textAnchor="middle" fill="var(--dshc-fg-1)">
      <rect x="9" y="45" width="95" height="58" rx="12" fill="var(--dshc-bg-raised)" stroke="var(--dshc-bd-1)"/>
      <text x="56" y="69">插件主机</text>
      <text x="56" y="88" fill="var(--dshc-fg-2)" fontSize="12">发起请求</text>
      <path d="M105 74H121V39H140m-6-5 6 5-6 5" fill="none" stroke="var(--dshc-fg-link)" strokeWidth="2"/>
      <path d="M121 74V109H140m-6-5 6 5-6 5" fill="none" stroke="var(--dshc-fg-2)" strokeWidth="1.6" strokeDasharray="4 3"/>
      <rect x="145" y="10" width="205" height="58" rx="12" fill="var(--dshc-bg-selected)" stroke="var(--dshc-fg-link)"/>
      <text x="247" y="33" fill="var(--dshc-fg-link)">本机或局域网 · 优先</text>
      <text x="247" y="53" fontSize="12">识别、合成、私聊、克隆、换声</text>
      <rect x="145" y="80" width="205" height="58" rx="12" fill="var(--dshc-bg-raised)" stroke="var(--dshc-bd-1)"/>
      <text x="247" y="103">外部 API · 逐次授权</text>
      <text x="247" y="123" fontSize="12" fill="var(--dshc-fg-2)">仅普通识别和合成</text>
    </svg>
    <details>
      <summary>选模型与设备</summary>
      <dl className="dshc-guide-details">
        <GuideDetail title="语音接入 · 先选一条路线">只想听一段文字，选系统音色点「本机试听」。只想裁剪人声、配伴奏，直接进「歌声工坊」。这两项都不用配模型。需要私聊语音、个人声线或歌声换声，按 A 接入本地服务。只偶尔转写或合成，已有兼容服务账号可直接看 B。接好后按 C 验证，出错看 D。</GuideDetail>
        <GuideDetail title="选模型 · 先分清输入和输出">语音识别（ASR）把录音转成文字。语音合成（TTS）把文字读成音频，需要合成模型和音色 ID。普通电脑做中文识别、朗读，先试 Paraformer 和 VITS。多语种识别可选匹配语言的 faster-whisper 模型。想用授权录音的音色朗读，选 Qwen3-TTS Base。已有演唱干声，想保留旋律换音色，选 RVC。</GuideDetail>
        <GuideDetail title="普通电脑、NAS 或独显主机">新版 CPU 中文组合选装鱼鱼酱后合计约 246 MiB。运行时建议留出 1 GiB 内存，安装时至少留 600 MiB 磁盘。若需要克隆，先在独显主机评估 Qwen3-TTS Base。6 GiB 和 12 GiB 显存可分别作为尝试 0.6B 和 1.7B 的起点，长文本、并发和其他程序会改变实际用量。</GuideDetail>
      </dl>
    </details>
    <details>
      <summary>A · 快速配置本机或局域网</summary>
      <dl className="dshc-guide-details">
        <GuideDetail title="首次准备">在「语音设备与模型」点「获取工坊助手」，将本地声线工坊.zip 解压到运行模型的设备。ZIP 不含模型。准备 Python 3.11 或 3.12 与支持 libmp3lame 的 FFmpeg，在解压目录运行 python start.py。确认后创建独立环境并安装依赖。按终端提示保管令牌，保持服务运行。</GuideDetail>
        <GuideDetail title="A4 · 从插件主机确定服务地址">请求从插件所在主机发出。工坊和插件在同一网络环境的同一台主机，填 http://127.0.0.1:8765/v1。插件在 NAS、工坊在另一台电脑时，把 --host 改为那台电脑的内网 IP，例如 192.0.2.20，服务地址填 http://192.0.2.20:8765/v1。容器内的 127.0.0.1 指容器自身。HTTP 会明文传输令牌和内容，仅限可信内网，防火墙只放行插件主机，勿暴露到公网。</GuideDetail>
        <GuideDetail title="关联设备">在「配置模型」勾选「本机或局域网」，填写上面的服务地址及工坊令牌，模型与音色先留空，保存。回到「语音设备与模型」点「检测设备和模型」。检测的是运行工坊的机器。</GuideDetail>
        <GuideDetail title="一键配置">鱼鱼酱（187）仅限个人非商用。勾选同意个人非商业使用，再点「下载并配置」，新版工坊会一并获取鱼鱼酱。未勾选时只安装中文 VITS 和 Paraformer，旧工坊也可用。安装完成后自动保存本地模型设置。检测本身不会下载或保存。下载期间若修改设置或退出，请重新检测并点「套用并保存」。</GuideDetail>
        <GuideDetail title="首选鱼鱼酱 · 免训练">无需录音或训练，可在 CPU 上离线合成中文。检测到鱼鱼酱时，首次配置默认用 187，已有选择会保留。想换音色，点「个人声线」和「检测声线服务」，在「本地音色」改选 187 或自带的 0～186，点「按检测结果补全模型设置」，核对后点「保存模型设置」。可用 1.25× 试听鱼鱼酱。</GuideDetail>
        <GuideDetail title="已有纯 CPU 组合">更新工坊并检测设备。勾选同意个人非商业使用后，点「安装个人声线」，原有 CPU 组合会保留。工坊未开放安装时，可在新版工坊目录运行 python install_fishy.py --personal-use。完成后重新检测，按上一步选择音色。</GuideDetail>
        <GuideDetail title="离线安装模型">先准备好运行依赖。在联网设备上下载下方 VITS 和 Paraformer 的原始 .tar.bz2 包。选装鱼鱼酱还需下载相应的原始包。保留文件名，不解压，复制到工坊的 models 目录或 --install-dir 指定目录，按上面的步骤安装。只补装鱼鱼酱时，把 dsh-vits-yuyujiang-v2.tar.bz2 放入 models，在工坊目录运行 python install_fishy.py --personal-use --from-dir models。</GuideDetail>
        <GuideDetail title="A6 · 核对 CPU 字段或手动填写">「合成模型」填 sherpa-vits，「合成音色」填检测到的编号，「识别模型」填 paraformer。只做识别可留空合成模型和音色，只做合成可留空识别模型。自训模型先部署到兼容服务，在「配置模型」填写服务提供的模型名和音色 ID。普通兼容服务可跳过工坊检测，直接保存并试听。</GuideDetail>
      </dl>
      <p>官方模型包　<a href="https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-zh-hf-fanchen-C.tar.bz2" target="_blank" rel="noopener noreferrer">VITS 中文音色</a> · <a href="https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-paraformer-zh-small-2024-03-09.tar.bz2" target="_blank" rel="noopener noreferrer">Paraformer 中文小型版</a> · <a href="https://github.com/bbfang2025-cyber/dsh-pet-voice-fishy/releases/download/v1.3.0/dsh-vits-yuyujiang-v2.tar.bz2" target="_blank" rel="noopener noreferrer">鱼鱼酱（仅限个人非商用）</a> · <a href="https://github.com/bbfang2025-cyber/dsh-pet-voice-fishy" target="_blank" rel="noopener noreferrer">声线使用限制</a></p>
    </details>
    <details>
      <summary>A · 手动部署与高级声线</summary>
      <dl className="dshc-guide-details">
        <GuideDetail title="A1 · 在运行模型的电脑上准备工坊">已有兼容语音服务可跳到 A4。点「获取工坊助手」，解压到运行模型的电脑。在 server.py 所在目录打开终端，按 README 建议使用独立的 Python 3.12 虚拟环境。先运行 ffmpeg -version 确认能找到 FFmpeg，或用 --ffmpeg 指向可执行文件。工坊不含模型，需自行准备可信且有权使用的模型文件。</GuideDetail>
        <GuideDetail title="A2 · 普通 CPU 运行中文识别和合成">激活虚拟环境后运行 python -m pip install sherpa-onnx numpy。将两个模型包解压到 server.py 旁。vits-zh-hf-fanchen-C 目录应直接包含 vits-zh-hf-fanchen-C.onnx、lexicon.txt 和 tokens.txt。sherpa-onnx-paraformer-zh-small-2024-03-09 目录应直接包含 model.int8.onnx 和 tokens.txt。合成还需要 FFmpeg 支持 libmp3lame。</GuideDetail>
        <GuideDetail title="A3 · 设置工坊令牌并启动">生成独立的 32～256 位随机令牌，使用字母、数字、短横线或下划线。照 README 的 PowerShell 或 Bash 示例安全输入 VOICE_WORKSHOP_TOKEN，保留令牌输入与清理步骤，把其中从 python -B 开始的整条启动命令换成下方命令。不要把令牌写进命令行、网址或截图。运行时保持终端打开，按 Ctrl+C 停止。新增模型后重启服务。</GuideDetail>
        <GuideDetail title="CPU 启动命令 · 两个模型目录与 server.py 同级">python -B server.py --host 127.0.0.1 --port 8765 --vits-dir vits-zh-hf-fanchen-C --paraformer-dir sherpa-onnx-paraformer-zh-small-2024-03-09</GuideDetail>
        <GuideDetail title="A5 · 先存地址与密钥，再检测并确认保存">点「配置模型」，勾选「本机或局域网」，填「服务地址」和「访问密钥」。工坊密钥填刚才的令牌，模型和音色可先留空。点「保存模型设置」。进「个人声线」或「歌声工坊」，点「检测声线服务」。显示 CPU 合成时可选「本地音色」。点「按检测结果补全模型设置」，回到设置核对各字段，再点一次「保存模型设置」。</GuideDetail>
        <GuideDetail title="A 选配 · 多语种识别与个人声线">按 README 安装对应依赖。识别用 --asr-dir 指向完整的 CTranslate2 模型目录，「识别模型」填 faster-whisper。克隆用 --tts-dir 指向 Qwen3-TTS 12Hz Base 的 0.6B 或 1.7B 完整目录，保留 speech_tokenizer 子目录。「合成模型」填 qwen3-tts，「合成音色」填 personal。启动时移除 --vits-dir，它与 --tts-dir、--reference-wav 互斥。</GuideDetail>
        <GuideDetail title="A 选配 · 给克隆模型提供参考音">保存模型设置后重新检测，确认有「音色克隆」。在「个人声线」选用 3～15 秒本人或已获明确授权的录音，试听并逐字填写参考文本，勾选授权，保存后点「启用声线」。录音和原文保存在插件所在主机的私有数据目录，启用后本地合成会把它们交给当前私有服务，不发往外部 API。更改配置后再次检查启用状态。未启用个人声线时，克隆服务需用 --reference-wav 提供默认参考音。</GuideDetail>
        <GuideDetail title="A 选配 · RVC 歌声转换">按 README 准备 Applio 环境、RMVPE 和 ContentVec。用 --applio-dir 指向含 core.py 的目录，--applio-python 指向该环境的 Python，--voices-dir 指向音色目录。将已授权的同名 .pth 与 .index 放在目录顶层。重启并检测到「歌声转换」后，在「歌声工坊」选歌声音色、导入干声，先取 1～50 秒、移调设为 0。确认授权后点「用本地歌声音色转换」，再混入伴奏。</GuideDetail>
      </dl>
    </details>
    <details>
      <summary>B · 外部 API 接入与授权</summary>
      <dl className="dshc-guide-details">
        <GuideDetail title="B1 · 确认外部服务支持所需的音频接口">在服务商控制台查 API 基础地址、可用模型、音色 ID 和计费方式。仅支持聊天的接口无法处理语音。识别需支持 POST /audio/transcriptions，接收含 file 和 model 的表单并返回带 text 的 JSON。合成需支持 POST /audio/speech，接收 model、voice、input 和 response_format 为 mp3 的 JSON，直接返回音频。只用其中一项，确认对应接口即可。</GuideDetail>
        <GuideDetail title="B2 · 填服务地址与访问密钥">点「配置模型」，勾选「外部 API」。服务地址填服务商提供的 HTTPS 基础地址，例如 https://api.example.com/v1，示例域名需要替换。只填域名时插件自动补 /v1，有专用路径时保留完整前缀。不要再拼 /audio/speech、/audio/transcriptions 或查询参数。访问密钥只粘贴密钥本身，插件会添加 Bearer。地址不变时留空保留已存密钥，换地址时请重新填写或勾选「清除原密钥」。</GuideDetail>
        <GuideDetail title="B3 · 对照服务商的模型列表填写">在「识别模型」填转写模型 ID。在「合成模型」填语音合成模型 ID，在「合成音色」填该模型支持的音色 ID，注意大小写。例如服务商列出 whisper-1、tts-1 和 alloy 时，可分别填入这三栏。模型语速可设 0.5～2×，先用 1× 测试。至少配好识别或合成中的一项，再点「保存模型设置」。</GuideDetail>
        <GuideDetail title="B4 · 核对每一次外发">普通识别或合成优先走已配置的本地模型。允许外发时请先核对显示的服务地址，再勾选「允许本次」，本地缺少对应模型或遇到部分连接失败、明确拒绝时可能转到外部服务，录音或文字将发给服务商并可能收费。每次任务后需重新授权。私聊语音、带个人参考音的合成和歌声换声只走本地。</GuideDetail>
      </dl>
    </details>
    <details>
      <summary>C · 试听、私聊与点歌验证</summary>
      <dl className="dshc-guide-details">
        <GuideDetail title="C1 · 分开验证识别和合成">先用「语音识别」录一句“今天下午三点见”，或选不超过 8 MiB 的音频，点「开始识别」核对文字。再点「填入合成文本」，或在「模型合成」手填同一句，点「合成语音」并试听。每步看「最近使用的渠道」。只测外部时先停用对应的本地路线并保存，再逐次授权。本机试听只验证系统音色。</GuideDetail>
        <GuideDetail title="C2 · 选择常用声线与私聊档位">试好后在对应路线填「声线别名」，点「加入常用」并保存。收起设置后，在「模型合成」点常用声线会直接保存该路线的模型、音色和语速。QQ 和微信在「聊天语音」里分别选档并保存。「仅识别」需本地识别模型，「语音回复」还需本地合成模型和音色。语音回复仅限已验证主人私聊。群聊和其他私聊不会触发语音回复，文字消息照常处理。</GuideDetail>
        <GuideDetail title="C3 · 先试听再开启私聊点歌">选择已授权干声和伴奏，生成并试听混音，再保存 1 至 50 秒的选段。用绑定主人账号在已开启的平台发送「给我唱一首《歌名》」。只有精确匹配曲库时才回发片段，不会自动搜索歌曲。</GuideDetail>
      </dl>
    </details>
    <details>
      <summary>D · 排查连接、下载和发音</summary>
      <dl className="dshc-guide-details">
        <GuideDetail title="D1 · 保存或检测按钮不可用">先等当前任务完成。检查路线是否勾选，合成模型是否配了音色，私聊档位是否有对应的本地模型。停用本地路线前先把两个私聊档位调到「关闭」。有未保存的更改时，先保存或放弃更改。检测工坊需要已保存的本地地址与密钥，普通外部 API 无需这一步。</GuideDetail>
        <GuideDetail title="D2 · 连不上或检测不到能力">依次检查工坊终端是否仍在运行、监听地址与端口、插件主机到服务机的网络和防火墙。401 先核对令牌，404 或 405 检查地址前缀和接口。能检测但缺少能力时，核对启动参数、模型解压层级、虚拟环境依赖和 FFmpeg，再重启并检测。检测只报告可用能力，仍需用短句验证推理。</GuideDetail>
        <GuideDetail title="D3 · 检测正常但任务失败">400 先核对模型、音色及参考音，413 或 415 换用更短的 WAV。工坊单次合成最多 600 字符，长文分句提交。429 等当前任务结束或检查服务商限额。503 检查对应模型是否启用。工坊返回 502 或 504 时检查模型完整性、设备和可用内存。超时或结果不明时先核对服务记录，避免重复提交和计费。</GuideDetail>
        <GuideDetail title="数字与外语">中文组合会优先使用模型包中的日期、数字和电话读法，QQ 按「扣扣」读。英文缩写、专有名词和混合语种仍可能漏读，可改成中文读音或换多语种模型。</GuideDetail>
      </dl>
    </details>
  </section>
}
