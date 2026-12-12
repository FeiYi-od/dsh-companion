# THIRD_PARTY_NOTICES —— 第三方来源与许可登记

本文件按《DSH陪伴底座-开发目录》§13.8 建立：**代码、角色名称、立绘、声音、模型和协议端
分别登记**。未确认许可的候选仅供接口研究，不得复制代码进本仓库。

状态说明：`已核验` = 读到实物 `package.json` 的 `license` 字段或等价声明；
`TODO(待核验)` = 尚未读到实物。

## 1. 运行时依赖（参与构建/运行）

| 包 | 版本 | 许可 | 状态 | 备注 |
|---|---|---|---|---|
| `@deepseek-ai/cordis` | 4.0.5 | MIT | 已核验 | 插件宿主运行时，随宿主提供（peer，optional） |
| `@deepseek-ai/schemastery` | 3.18.5 | MIT | 已核验 | 配置 schema（peer，optional） |
| `@deepseek-ai/dsh-tools` | 0.2.1-rc.5 | MIT | 已核验 | 工具注册表（peer，optional） |
| `@deepseek-ai/dsh-session` | 0.2.1-rc.5 | MIT | 已核验 | 会话与持久事件（peer，optional） |
| `@deepseek-ai/dsh-system-prompt` | 0.2.1-rc.5 | MIT | 已核验 | Prompt section（peer，optional） |
| `@deepseek-ai/dsh-scope` | 0.2.1-rc.5 | MIT | 已核验 | 作用域（peer，optional） |
| `@deepseek-ai/dsh-agent` | 0.2.1-rc.5 | MIT | 已核验 | Agent 句柄（peer，optional） |
| `@deepseek-ai/dsh-settings` | 0.2.1-rc.5 | MIT | 已核验 | 设置桥（peer，optional） |
| `@deepseek-ai/dsh-host-webserver` | 0.2.1-rc.5 | MIT | 已核验 | 宿主 HTTP 侧（peer，optional） |
| `unpdf` 与 Mozilla PDF.js | 2.2.3（unpdf） | MIT / Apache-2.0 | 已核验 | 离线文档文本提取，构建为独立 worker。完整许可证见 `licenses/unpdf-and-pdfjs.txt` |
| `react` / `react-dom` | ^18.3.1 | MIT | TODO(待核验) | 客户端半（peer，optional），仅在 `client/` 落地后需要 |
| `typescript` | ^5.9.0 | Apache-2.0 | TODO(待核验) | 仅开发期 |
| `@types/node` | ^24.0.0 | MIT | TODO(待核验) | 仅开发期 |
| `yaml` | ^2.9.1 | ISC | TODO(待核验) | 仅开发期；`scripts/check-manifest.mjs` 用它做真实 YAML 解析 |

宿主本体：`@deepseek-ai/dsh-desktop` / `dsh-desktop-runtime` 0.2.1-rc.5，`license: MIT`（已核验，
见 `app.asar/package.json`）。

## 2. 研究与参考来源（不参与构建）

逐条的 commit 与已读范围见 `docs/baseline-and-sources.md` 第 5.2 节。此处只登记许可状态。

### 2.1 已确认的三条边界（许可定稿前必须复核）

| 对象 | 许可 | 本项目与它的关系 | 边界结论 |
|---|---|---|---|
| qq-bridge（既有 QQ 桥接，见 §04.10 共存讨论） | PolyForm **非商业**（项目负责人战报 + 通道矩阵记录） | **共存**：同一生态里二选一负责收/发，不并存转发 | 不复用代码、不链接产物；文档写清"共存 ≠ 衍生" |
| SnowLuma 底座（S15） | 源码可见**非商业**许可（`docs/channel-capability-matrix.md` §3 已记录） | 只通过 OneBot v11 **网络协议**对接，不链接其代码 | 不分发其任何产物；文档写清"协议对接 ≠ 代码衍生" |
| 人设与立绘 | 本项目自撰自绘（§00.6 原创角色） | 自有资产 | 后续引入第三方素材/音色/模型权重时另起一行登记 |

| 编号 | 仓库 | 许可 | 状态 |
|---|---|---|---|
| S01–S03 | `deepseek-ai/deepseek-harness` | MIT | 已核验（本机同源包 `license` 字段） |
| S04 | `AstrBotDevs/AstrBot` | 未知 | TODO(待核验) |
| S05–S07 | `menglimi/astrbot_plugin_private_companion` | 未知 | TODO(待核验) |
| S08 | `aureth-labs/dsh-aurabot-qq` | 未知 | TODO(待核验) |
| S09 | `Funny1Potato/dsh-onebot-hub` | 未知 | TODO(待核验) |
| S10 | `dearbld/dsh-living-memory` | 未知 | TODO(待核验) |
| S11、S21 | `meyaomiao/dsh-graphmemory` | 未知 | TODO(待核验) |
| S12 | `mihomooo/dsh-persona-panel` | 未知 | TODO(待核验) |
| S13 | `john-walks-slow/dsh-proactive` | 未知 | TODO(待核验) |
| S14 | `NapNeko/NapCatQQ` | 未知 | TODO(待核验) |
| S15 | `SnowLuma/SnowLuma` | 未知 | TODO(待核验) |
| S16 | `Amakurai/dsh-liketavern` | 未知 | TODO(待核验) |
| S17 | `m-rui001/dsh-mate-companion` | 未知 | TODO(待核验) |
| S18–S19 | Apple HIG / Liquid Glass 文档 | 文档，不可复制 | 仅参考视觉层次与可访问性要求 |
| S20 | `NattoCB/dsh-plugin-wechat-bridge` | 未知 | TODO(待核验)，只读过 `weixin-ids.js` 的 ID 分层 |

## 3. 人设与素材资产

**当前为空。** 首版人设必须是原创角色（§00.6），且以下分项尚未产生：

| 资产类别 | 来源/作者 | 许可 | 状态 |
|---|---|---|---|
| 角色名称与人设文本 | 待定 | 待定 | TODO(待定)，M2 由人设负责人交付 |
| 立绘 / 形象素材 | 待定 | 待定 | TODO(待定) |
| 声音 / TTS 音色 | 待定 | 待定 | TODO(待定)，首版不做语音 |
| 模型权重（若引入本地模型） | 待定 | 待定 | TODO(待定) |

规则：外部角色卡导入必须走字段白名单与危险控制字段剥离（§07.6），不得导入工具授权或系统覆盖指令。

## 4. 协议端

| 协议端 | 用途 | 许可/条款 | 状态 |
|---|---|---|---|
| OneBot v11（NapCat / SnowLuma） | QQ 消息收发 | 协议规范为公开事实标准；实现端各自许可见 S14/S15 | TODO(待核验) |
| 微信桥接协议 | 微信接入 | 取决于选定的桥接实现 | TODO(待核验) |
| Bilibili 资料/内容接口 | 昵称识别与内容来源 | 取决于选定适配器 | TODO(待核验) |

本项目接入用户已有的 NapCat / SnowLuma 实例，不做自动安装、账号注入与进程托管（§04.12）。

## 5. UI 图标来源

- QQ、小红书矢量路径取自 [Simple Icons](https://github.com/simple-icons/simple-icons)（CC0-1.0）；平台标识本身的商标权属于各权利人。
- 贴吧和小黑盒图形为项目根据对应应用图标特征重新绘制的简化图形；参考图来自 [o-ocn/icons](https://github.com/o-ocn/icons)，仅用于识别对应服务。参考图未打入运行时包。
