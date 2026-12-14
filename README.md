# DSH 陪伴插件

DeepSeek Harness 插件。提供单一 Bot 身份、可配置的人设和世界观、生活日程、忙碌期间延后收件、日记、记忆图谱、知识库、创作、QQ/微信原生表情包双端联动、Emoji 克制与自定义下载/工作区 GB 配额管理。支持 QQ OneBot v11（NapCat / SnowLuma）以及其他可配置的渠道适配器。

## m141 更新

- 聊天工具与待看清单支持抖音单条公开视频、官方分享短链和旧分享关键词查找。使用隔离的未登录浏览器读取公开播放器，按时间抽取最多 12 帧，交给独立视频模型分析。
- 失败的抖音分享可以在待看清单点「重新分析」。只允许主人触发，分析中自动刷新，中断可重试。旧分享匹配到多条不同视频时会要求确认具体链接。
- 记录标明抽帧范围，不能据此声称已完整观看、听过音频或看完整个系列。未取得足够画面或有效模型结果时保留失败状态。不会改动平台登录、消息转发或写入平台观看历史。

## m140 更新

- 生活日程支持全部 5 个内容平台（B 站 / 知乎 / 抖音 / 小黑盒 / 贴吧），新增抖音与贴吧定时浏览执行器、时间轴浏览回执与「生成设置」开关/权重滑块。
- 自动感知当前已接入并登录的平台通道，在已接入平台池内随机安排每日娱乐内容（自动兼容旧版 3 键设置，未来接入新平台即自动加入随机池，未登录平台不空占时段）。
- 新增平台兴趣倾向追踪（`companion_platform_focus`）：主人聊天提及某平台作品或短剧、待看队列存在未看外链、或人设待办提及某平台时，自动提升该平台抽选倾向并适当延长单次时长；连载/短剧追完或外链看完后自动回落恢复均衡。

## m139 更新

- 模型选择新增独立的「视频理解」项。字幕、视频文案、关键帧和封面共用这一配置，可以指定备用模型。留空沿用原有流程，普通网页和聊天图片继续按各自设置处理。
- 模型用量显示当前的图片识别和精细识图配置。即使本期没有请求，也能看到模型和参考单价。宿主目录没有声明图片输入时会提示识图跳过，刷新用量不会发起推理。
- 同一服务商和模型共用一行，按实际调用归属统计。已调用但服务商没有返回用量的请求单独提示。
- 参考价按美元每百万 Token 展示，支持 [OpenCode Go](https://models.opencode.ai/providers/opencode-go/) 的 Qwen3.8 Flash、Hy4 Preview、Hy4、Hy4 Flash、MiMo-V2.6-Flash 和 DeepSeek V4.1 Flash，以及 [DeepSeek 官方](https://api-docs.deepseek.com/quick_start/pricing/) 的 deepseek-flash。日汇总无法还原峰谷时段，两个 DeepSeek Flash 使用峰时参考价。自定义价目仍优先，套餐实际扣费请查渠道账单。

## m138 更新

- 抖音和知乎新增统一的管理视图，提供消息开关、近期收发、评论、已读内容和本地点赞收藏。可在浏览器中临时查看按示例整理的 JSON 记录。标记不会操作平台账号。
- 设置中的「连续消息合并回复」默认开启。阅读、思考时合并同一会话中同一人的连续来信，开始打字后收到的消息另起一轮。
- 知乎区分账号限制与单个接口异常，显示暂停功能、HTTP 状态和恢复时间。明确限制不会因重启清除。
- 主插件升级后请同步更新接入商店中的抖音 0.1.6 和知乎 0.1.3。

## m137 更新

- 陪伴插件在已验证的主人私聊中共享记忆和各通道连接状态。切换平台时可接续最近 6 条其他平台的对话片段，最多保留 6 小时，保存在内存中。群聊和其他账号隔离。
- 修正知乎、抖音、小黑盒和贴吧会话的回复目标。各平台适配器负责认证、收发和状态，陪伴插件统一生成对话。
- 抖音扫码要求绑定手机号验证时，面板支持手动获取及提交验证码。知乎在原扫码会话验证本人资料，避免必须跳离登录页或从 Cookie 猜测用户标识。
- 升级主插件后，请在接入插件商店更新抖音 0.1.5 及知乎 0.1.2。请只在自己的可信面板中输入短信验证码。

## m136 更新

- 在「连接 → 平台」直接选择抖音、微信、知乎或小黑盒的「扫码登录」。弹窗会跟踪扫码状态，过期后可重新获取。
- 抖音通道收到上线事件后才显示已连接。可在「管理」中单独开启本次连接的私信和群聊提及回复，默认关闭。
- 小黑盒从社区登录窗口提取二维码，避免显示整个登录页。
- 更新主插件后，请在接入插件商店升级抖音至 0.1.3、小黑盒至 0.1.2。小黑盒扫码需要 Playwright 和 Chromium。账号验证由本人在对应平台完成。

## m135 更新

- 自主创作支持单文件脚本/小游戏最高 16K 单次输出与截断自动无缝续写，修复离线 JS/HTML 校验对业务属性、正则字面量、多行模板字符串、字典下标与解构的误判，同时保持严格离线沙箱拦截。
- 分享记录新增「外链待看队列」，支持直接拖拽或粘贴 B 站、抖音、知乎及公开网页链接；入队后按日程空档自动前往观看、归档知识库并反馈至主动分享。
- 主动分享改写结合角色语气、世界观与知识库关联自然展开；日记写作增加去内部状态遥测护栏与二次重写，杜绝数值化自述泄露。
- 生活日程改为清晨仅生成轻量骨架，到点后结合实时状态与突发事件（主人聊天、外链观看、临时打断、突发奇想）实时推演与动态重规划，跨日避免重复安排。

## m134 接入插件自动安装

「连接 → 平台 → 接入插件商店」提供一键安装、升级和修复接入。安装在运行 DSH 的宿主上完成。浏览器显示进度，宿主会短暂重启。面板会自动重连并检查通道是否启动。平台账号仍由本人登录。未启用安装服务时按钮不可用。

- 支持[官方目录](https://github.com/FeiYi-od/dsh-channel-plugins)中的 B 站、微信、知乎、小黑盒、抖音和百度贴吧。自定义源可查看清单。安装仅限已验证的主人，必须通过同源及 CSRF 校验。
- 安装服务核对官方清单、版本、SHA-256、包名、入口和文件清单。复用已校验的缓存，不运行压缩包内的安装脚本。检测到创作或投递任务时将中止本次安装。通道未通过启动检查时恢复旧插件和宿主清单。
- 只安装通道本身及必要依赖。贴吧使用独立 Python 环境，抖音安装 douyin-im。微信协议后端、可选浏览器组件及平台账号另行准备。

### Linux 宿主首次配置

此安装服务适用于由 systemd 管理的 DSH web profile。示例使用 /srv/dsh 作为根目录、dsh-web.service 作为宿主服务、1000 和 1001 作为服务账号的数字 UID 和 GID。按实际配置替换。要求 Node.js 24 与 npm 位于根目录下的 node 目录，Python 3.11+ 可用，安装贴吧还需 venv 和支持 --python 的 pip。服务账号应可写入根目录、dsh-home/profiles/web、其 node_modules 及 dsh-companion/data。请先备份配置，避免多实例同时写入同一 profile。

1. 将本仓库 scripts/channel-install.py 安装到 /usr/local/lib/dsh-channel-install.py，脚本和父目录均需 root 持有且普通用户不可写。创建 /srv/dsh/dsh-companion/data/channel-installs，属主为宿主服务账号，权限 0700。
2. 为 dsh-web.service 添加环境变量 `DSH_COMPANION_INSTALL_HOME=/srv/dsh/dsh-companion`。该目录必须包含 plugin 和 data 子目录。本服务独立于主程序版本更新服务。
3. 在 /etc/systemd/system 下分别创建以下两个单元。路径含空格时在 ExecStart 中用引号包住整个路径参数。

`dsh-channel-install.path`

```ini
[Unit]
After=local-fs.target
[Path]
PathExists=/srv/dsh/dsh-companion/data/channel-installs/request.json
[Install]
WantedBy=multi-user.target
```

`dsh-channel-install.service`

```ini
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -S /usr/local/lib/dsh-channel-install.py "/srv/dsh/dsh-companion" dsh-web.service 1000 1001
UMask=0077
TimeoutStartSec=460
NoNewPrivileges=yes
PrivateTmp=yes
```

4. 执行 `systemctl daemon-reload` 和 `systemctl enable --now dsh-channel-install.path`，再重启宿主加载环境变量。每次成功安装前的清单和原插件保存在 dsh-companion/deploy-backups/channel-任务编号。若安装服务异常，请先核对备份、服务日志和请求状态，避免重复操作。

## m133 更新

- 总览右上角可检查 GitHub 正式版、查看进度和一键更新。外观只保留完整玻璃和半透明，旧实色设置迁移到半透明。系统减少动态效果和降低透明度偏好仍然生效。
- 水晶鲸会抬头迎接指针。按住拖动可引导游向，松手后回游。长按或按方向键 ↑ 喷水，点击巡游，巡游中再次点击可翻滚。
- 「连接 → 平台 → 贴吧 → 管理」支持按吧名、帖子编号和原帖链接阅读。请从[通道插件目录](https://github.com/FeiYi-od/dsh-channel-plugins)安装配套贴吧通道，按随包说明安装 Python 依赖。仅主人可操作面板。登录请用可信 HTTPS 或本机访问，凭据保存在通道私有目录。
- 账号默认只读，手动公开回复需要预览确认。明确勾选同意并保存后，角色才能在原主题公开回复新的 @ 提及。首次同步只显示历史通知，关闭接收后停止自动回复。暂不支持私信、楼中楼和发布新主题。

## m132 更新

- 总览的水晶鲸使用 WebGL 立体网格。点击可游出、转向、回游，后台暂停。开启减少动画时保留静态图。
- 打开面板后自动检查 GitHub 正式版，总览右上角可手动重查。发现新版时自动下载并核对大小和 SHA-256。只有经验证的主人点击「一键更新」才会申请安装和重启。

### 可选的 Linux 更新服务

默认只检查和下载。需要 Python 3.11+、systemd、独立的普通用户和同一文件系统上的 plugin、data 两个目录。先备份数据库与配置。将仓库的 scripts/companion-update.py 安装到 /usr/local/lib/dsh-companion-update.py，文件和父目录均须由 root 持有且普通用户不可写。以下路径、主服务名、数字 UID 和 GID 均为示例，按实际部署替换。

在宿主服务的 [Service] 中添加 Environment=DSH_COMPANION_UPDATE_HOME=/srv/companion，重启宿主以读取变量。新增 /etc/systemd/system/dsh-companion-update.path

```ini
[Path]
PathExists=/srv/companion/data/updates/request.json

[Install]
WantedBy=multi-user.target
```

新增 /etc/systemd/system/dsh-companion-update.service

```ini
[Service]
Type=oneshot
ExecStart=/usr/bin/python3 -I -S /usr/local/lib/dsh-companion-update.py /srv/companion dsh-web.service 1001 1001
TimeoutStartSec=270
```

执行 systemctl daemon-reload 和 systemctl enable --now dsh-companion-update.path。更新服务以普通用户再次核对 GitHub 的正式版及安装包，校验依赖与文件清单，仅更新 lib 内三个运行文件及本地版本号。原插件存入 deploy-backups。启动检查失败时尝试恢复旧插件并重启，数据库不自动回滚。更新涉及依赖、配置、持久化格式或安装器变更时需按发布说明手动升级。

## m131 更新

- 设置 → 通用能力增加「语言自我学习」，默认开启。面板按来源显示 0–100 的相对影响指数、口语和写作习惯数量及近期变化。可调节来源、强度和淡出速度，也可减少使用、禁用或清除记录。关闭时停止采样和应用，隐藏面板并暂停计时。
- 本地统计经验证的平台交流、已读章节、明确归属的稿件、标注的漫画气泡和确认观看的分 P 字幕。不会回扫聊天历史或单独请求模型。角色性格、接触时间、重复证据和关系会影响采用倾向。正常间隔保持，确认结束或超出间隔后淡出。
- 学习表保存短语候选、抽象特征和去重标识。请将数据库与备份保留在私有环境。私聊和群聊用语按交流范围隔离，写作只使用抽象偏好。没有可用对白或字幕时无法学习相应口头禅。静态人设与模型参数保持原样。

## m130 更新

- 忙碌期间的待收消息迁移至 SQLite。平台页显示等待时长、排期、重试与最近出站结果。回放时进程中断或发送结果未知的消息保留在待核对列表，避免盲目重发。
- 记忆召回按人设、世界和会话归属过滤。群聊使用本群记忆。只有微信协议编号的候选不会授予主人权限。
- 修复非周一起始日程和兴趣频率解析。创作页只轮询任务状态，任务结束后刷新作品。代码类稿件遵守单次预算、路由输出限制和产物校验。

## 安装与验证

使用 Node.js 24 和兼容的 DSH 宿主依赖。此分支提供源码及结构定义。运行前请自行配置人设、通道和模型，勿将私有配置提交至仓库。

```bash
pnpm install
npm run gate
npm run test:session
npm run test:creative-ui
```

创作页测试需要 Playwright Chromium。升级前先停服备份配置、数据库和待收目录。首次启动会将旧版 JSON 队列导入 `deferred-inbox/messages.db`，导入成功后清空旧文件。回退前请核对新队列中的未处理消息。投递阶段的 `review` 记录应先核对平台历史，避免重复发送。
