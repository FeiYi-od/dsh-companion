# dsh-companion · AI 智能体部署与全功能操作手册（AGENT_GUIDE）

> **致 DeepSeek Harness（DSH）、Codex、Claude Code 等 AI 智能体**：
> 本文档专为 AI 智能体编写，作用与面板内面向人类的「使用说明」完全等价，包含**一键部署步骤、目录与数据契约、全功能页面与配置对照、掉线提醒配置、高频自动化操作与故障排查决策树**。阅读本文档后，你可直接代表用户完成安装、升级、体检、平台接入与日常配置。

---

## 0. 智能体执行铁律（必读）

1. **升级前先备份**：替换 `<PLUGIN_DIR>` 前必须将旧插件目录原子移动到备份目录（如 `<BASE_DIR>/deploy-backups/<old>-to-<new>-<timestamp>`），**严禁删除 `<DATA_DIR>`**（用户的聊天记忆、人设、账号绑定与掉线提醒配置均存放在数据目录中）。
2. **绝不泄露或回显密钥**：方糖 `SendKey`、PushPlus `Token`、Bark `Key`、Webhook 地址、Telegram `BotToken`、平台 Cookie、面板 CSRF Token 等严禁写入公开文档、日志或聊天明文；落盘文件权限保持 `0600`。
3. **验证后再收工**：部署或修改配置后，必须校验：① 宿主服务在线；② 插件 `package.json` 版本号与预期一致；③ 面板路由可响应（未登录时返回 `401` 即代表路由已正确挂载且受鉴权保护）。
4. **运行环境要求**：Node.js `>= 24.0.0`，DeepSeek Harness（DSH）`>= 0.2.1-alpha.4 < 0.4.0`，按 bundle 模式挂载。
5. **正式版版本号与更新时间规范**：
   - `0.1.0-mXXX` 仅为早期开发阶段版本号；自 `1.0.0` 起启用正式版版本号（面板统一显示为两位补零格式 `v1.0.00`、`v1.0.01`、`v1.1.00`、`v2.0.00`，并读取 `package.json` 中的 `releasedAt` 显示最近更新时间）。
   - 迭代选型规则：**小更新（Bug 修复/UI 细节/性能优化）** 升修订位（`1.0.0 → 1.0.1`，显示 `v1.0.01`）；**中等/新功能更新（新增独立模块/通道接入/机制升级）** 升次版本（`1.0.x → 1.1.0`，显示 `v1.1.00`）；**重大架构/里程碑迭代** 升主版本（`1.x.x → 2.0.0`，显示 `v2.0.00`）。每次发布同步更新 `package.json` 的 `releasedAt`。

---

## 1. 一键部署与升级标准流程

### 1.1 全新安装（便携 / 宿主目录）

1. 获取发布包 `dsh-companion-<version>.tgz`（来自 GitHub Releases 或用户本地交付目录）。
2. 解压安装包到临时目录，并将内部 `package/` 目录移动到 DSH 插件目录（如 `<DSH_HOME>/dsh-companion/plugin`）：
   ```bash
   mkdir -p "<STAGE_DIR>"
   tar -xzf "dsh-companion-<version>.tgz" -C "<STAGE_DIR>"
   mv "<STAGE_DIR>/package" "<PLUGIN_DIR>"
   ```
3. 便携环境可直接运行内置引导与体检脚本：
   ```bash
   node "<PLUGIN_DIR>/scripts/setup-portable.mjs"
   node "<PLUGIN_DIR>/scripts/portable-doctor.mjs"
   ```
4. 确认 `cordis.patch.yml` 已按 DSH bundle 规范挂载，重启 DSH Web 服务（例如 `systemctl restart dsh-web.service` 或重新启动 `dsh web`）。

### 1.2 无损原子升级（保留全部记忆、人设与配置）

```bash
# 1. 解压到同盘临时目录
tar -xzf "dsh-companion-<new_version>.tgz" -C "<STAGE_DIR>"
test -f "<STAGE_DIR>/package/package.json"

# 2. 原子备份旧版并切换新版（不触碰 data/ 目录）
mv "<PLUGIN_DIR>" "<BACKUP_DIR>/backup-$(date +%Y%m%d-%H%M%S)"
mv "<STAGE_DIR>/package" "<PLUGIN_DIR>"

# 3. 重启服务并验收
systemctl restart dsh-web.service
systemctl is-active dsh-web.service
```

### 1.3 失败一键回滚

```bash
mv "<PLUGIN_DIR>" "<PLUGIN_DIR>.failed"
mv "<BACKUP_DIR>/<previous_backup>" "<PLUGIN_DIR>"
systemctl restart dsh-web.service
```

---

## 2. 核心目录与数据文件速查

| 路径（相对于 `<DATA_DIR>`） | 用途 | 智能体注意事项 |
| --- | --- | --- |
| `companion.db` | SQLite 主库（核心记忆表 `memory`、生活账本、分享记录等） | 升级时严禁删除；记忆表名为单数 `memory`，主键为 `id` |
| 长期私聊归档 | 1.2.2 起在主库内增量建立每日梗概和检索索引 | 监测磁盘余量。降级到旧版前先停写并完整备份数据库。旧版可能清理超过 30 天或 1,500 条的摘录。 |
| 个人待办与承诺 | 1.2.3 起按人设持久化任务、执行依据和反馈状态 | 在陪伴成长页核对。回执不明时先查原会话，避免重复发送。手动确认仅代表主人已处理。 |
| 算力与用量 | 1.3.1 起按功能统计已计量的用量与估价 | 模型用量页显示运行队列和资源档位。不要把缺失的价格或计量当成零费用。 |
| 未完对话 | 1.3.5 | 仅对已验证主人私聊启用。聊天模型在对话间隙按原话证据分别记录双方未聊完的事，答复时优先本轮来信。自主发起受主动开关、安静时段和回执约束。不可从话题直接创建任务或给他人发消息。 |
| 主动陪伴 | 1.3.4 | 在「自适应分享」试算五类候选，试算不发送。问候不计未回应。陪伴与生活小事依据近期私聊和真实日程调节。当天真实见闻优先参考主人兴趣，没有匹配也可以选一条。明确拒绝、忙碌、休息和安静时段仍优先。话题由通用未完对话机制处理。 |
| 抖音日程浏览 | 1.3.3 | 核对日程平台开关、公开浏览及网页读取权限。检查日志中的作品链接数、已见数、读取依据。搜索可选，遇到平台限制时暂停。关键帧和文案仅表示部分阅读，不计为看完或自动追集。 |
| 个人微信 | 1.3.2 配合微信通道 0.1.7 | 在「连接 → 接入插件商店」升级通道。管理页的「读取汇总」只读取已存数据。同步联系人或表情需主人单独操作。账号受限或已停用时保持暂停，不自动扫码或启动后端。 |
| 连接守护 | 1.3.0 起记录各功能的独立状态、重试与恢复证据 | 在「连接 → 掉线提醒」核对。不要依据登录状态推断收发成功。遇到验证或授权问题请主人处理，不自动更换凭据。 |
| `connection-alert.json` | 掉线提醒配置（双开关 + 5 大外部推送渠道密钥） | 权限 `0600`，外部推送通道可自由组合 |
| `connection-alert-state.json` | 已监控平台基线（`everConnected`、掉线状态、未完话头记忆 ID、事件日志） | 仅记录连上过的平台；从未接入的平台不会触发提醒 |
| `appearance.json` | 面板外观设置（6 套精选主题、明暗模式、玻璃强度、字体字号） | 支持热更新；历史旧主题 ID 会自动平滑回退 |
| `persona/` | 当前激活角色的人设、世界书、关系网与周日程 | 升级安装包不会覆盖已有用户角色数据 |
| `persona-avatars/` | 角色头像缓存 | 保持原目录不动 |

---

## 3. 全功能板块与面板导航对照（与人类说明等价）

面板分为 6 大常驻主栏（外加 4 个可选扩展主栏），所有页面均内置面向人类的图文保姆级「说明」按钮：

### 3.1 总览（`overview`）
- **作用**：查看当前活动、心情、精力、系统资源占用、记忆星图入口与快捷操作。
- **互动元素**：背景带有 DeepSeek 风格半色调点阵游动鲸鱼（低耗自适应主题色），前景可与水晶玻璃鲸鱼互动。

### 3.2 角色（`persona` / `worldview` / `novel` / `relation` / `growth` / `stickers` / `storage`）
- **人设（`persona`）**：编辑角色名字、自称、对主人称呼、性格、说话风格、头像；支持导出与切换人设。
- **世界观（`worldview`）**：配置角色所在世界的法则、地域、天气绑定与身边熟人（默认含 AI 娘好友互动网）。
- **设定提炼（`novel`）**：粘贴小说或设定长文，自动分段提炼并一键写入人设。
- **亲密关系（`relation`）**：查看并管理按亲密关系分组的联系人。
- **陪伴成长（`growth`）**：查看角色长期成长阶段与里程碑。
- **表情包（`stickers`）**：管理角色自带 100 张透明动图与双端（QQ / 微信）联动发送。
- **文件存储（`storage`）**：浏览与管理工作区素材、日记、创作归档及磁盘配额。

### 3.3 生活（`life-calendar` / `life-projects` / `diary` / `sharing-history`）
- **生活日程（`life-calendar`）**：每天按实时状态动态推演当日日程；支持主人话语或突发事件临时改期并在时间轴直观展示。
- **生活项目（`life-projects`）**：跟踪角色长期坚持的有意义目标与推进进度。
- **日记（`diary`）**：每日按真实经历生成的拟真日记（按年月日归档为 `.txt`）。
- **分享记录（`sharing-history`）**：查看角色主动分享与外部链接（B站/抖音/知乎等）的接收、观看与回忆记录。
- 在「设置 → 通用能力」查看分享意愿、最近变化与话题，或关闭主动分享。试算只读。角色可以现在分享、等聊到再说、暂存或放弃。只有已确认送达的轮次参与反馈，普通来信不会给无关话题增加偏好。连续未回应会暂时降低主动性，心情自行恢复。历史统计不会追溯扣减心情。
- 形象档案支持多版本和主人纠错。引用原图或在刚发单图后明确说明角色，遇到多张图时请引用其中的单图或重新发送。陌生角色的检索结果先作为候选，主人可确认或撤销。
- 备份数据时一并保留 `data/identity/` 下的私有参考图。升级时检查三张图的摘要，不要把参考图复制进发布包或公开源码。

### 3.4 记忆（`memory-list` / `memory-timeline` / `memory-graph` / `knowledge`）
- **记忆列表 / 时间线 / 图谱**：支持按公共记忆与联系人私密层筛选、全文检索、审核、置顶与 3D 星空图谱浏览。
- **知识库（`knowledge`）**：管理角色自主学习笔记、视频观看总结、网页阅读与追更沉淀，支持向量检索与网页搜索配置。

### 3.5 连接（`platforms` / `identities` / `integrations` / `connection-alerts`）
- **平台（`platforms`）**：查看并扫码登录 QQ、微信、B站、知乎、抖音、贴吧、小黑盒等通道；底部内置「接入插件商店」，默认从公开源 `FeiYi-od/dsh-channel-plugins` 一键安装/升级通道插件。
- **平台身份（`identities`）**：将主人在不同平台的账号（QQ 号、微信号、B站 UID 等）绑定为同一「主人」身份，实现跨平台共享记忆。
- 主人私聊可以按时间、来源和说话人追问。遇到多个话题时逐项检索和回应，分别核对主人原话、已送达的回复与主动分享。记录不足或候选冲突时询问有区分度的细节。群聊和未验证的私聊不得使用主人私聊片段。
- **外部服务（`integrations`）**：只读排查宿主注册的 Provider 状态与命名空间冲突。
- **掉线提醒（`connection-alerts`）**：独立掉线守护与通知中心：
  - **固有能力（始终启用，无开关）**：任何曾成功连接过的平台一旦掉线且自动重连未恢复，Agent 会自动通过其他在线平台用自然口吻联系主人，并写入 `active` 未完话头记忆；平台重连恢复后自动归档收口。
  - **双核心开关**：
    1. `enabled`（掉线提醒）：控制是否同步发送外部第三方推送。
    2. `autoReconnectFirst`（自动重连）：独立开关，发现掉线优先由 Agent 尝试自动重连（最多 2 次），成功则静默自愈。
  - **零冷却即时提醒**：发现掉线即刻处理，同一轮持续掉线仅发一次不刷屏，恢复在线后重置。
  - **直观标题**：外部通知标题直接标明平台（如 `【掉线提醒】QQ 已掉线`），正文含平台、时间、原因、重连结果与当前在线平台。
  - **5 大外部通道**：方糖（Server酱）、PushPlus（推送加）、Bark（iOS）、群机器人 Webhook（自动识别钉钉 / 企业微信 / 飞书 / 通用 HTTPS）、Telegram Bot；均支持粘贴完整 URL 自动提取 Key/Token。

### 3.6 可选扩展（`life-creative` / `life-map` / `life-selfie` / `life-voice`）
- 在 **设置 → 扩展** 按需开启：自主创作（小说/随笔/小程序/小游戏）、生活地图、自拍与穿搭、语音工作室（支持本地/局域网 TTS 与点歌）。

### 3.7 设置（`capabilities` / `extensions` / `models` / `vpn` / `token-usage` / `resource-monitor` / `appearance` / `security-diagnostics` / `runtime-logs`）
- **外观（`appearance`）**：精选 6 套与液态玻璃、点阵游动鲸鱼高匹配的场景风格：
  - `cobaltLace`（晴窗鲸蓝，默认）、`oceanGlass`（浅海微光）、`nightSky`（暮夜星河）、`sunlit`（晨光玻璃）、`dawn`（海雾晨岚）、`plain`（纯净极简）。
- **模型选择 / 模型用量 / 资源占用 / 安全诊断 / 运行日志**：一站式完成模型路由、Token 统计、CPU/内存/GPU 监控与消息链路排查。

---

## 4. 高频自动化配置模板（给 AI 直接使用）

### 4.1 配置方糖 / 多渠道掉线提醒（`<DATA_DIR>/connection-alert.json`）

```json
{
  "enabled": true,
  "autoReconnectFirst": true,
  "notifyViaServerChan": true,
  "serverChanKey": "<SERVERCHAN_SENDKEY>",
  "notifyViaPushPlus": false,
  "notifyViaBark": false,
  "notifyViaWebhook": false,
  "notifyViaTelegram": false
}
```
> 写入后执行 `chmod 600 "<DATA_DIR>/connection-alert.json"` 并重启服务，或直接通过面板 `POST /dsh-companion/platforms/alerts/save`（带 CSRF）保存，再调用 `POST /dsh-companion/platforms/alerts/test` 发送测试推送验证。

### 4.2 常用只读与写接口端点

| 路由 | 方法 | 说明 |
| --- | --- | --- |
| `/dsh-companion/platforms/status` | `GET` | 查询全部平台实时在线/掉线状态 |
| `/dsh-companion/platforms/alerts` | `GET` | 读取掉线提醒配置（密钥脱敏）、监控平台基线与最近自愈记录 |
| `/dsh-companion/platforms/alerts/save` | `POST` | 保存双开关与 5 大外部推送渠道配置（需鉴权 + CSRF） |
| `/dsh-companion/platforms/alerts/test` | `POST` | 指定 `channel` 发送一条直观的模拟掉线测试推送（需鉴权 + CSRF） |
| `/dsh-companion/system/resources` | `GET` | 读取插件及宿主 CPU / 内存 / GPU 资源占用 |
| `/dsh-companion/providers/health` | `GET` | 检查内部生活引擎、记忆与各 Provider 健康度 |

---

## 5. 故障排查决策树

1. **访问面板接口返回 `401 Unauthorized`**：
   - 正常现象，说明插件路由已挂载且鉴权保护生效。浏览器打开 DSH Web 面板完成登录即可自动携带会话与 `dsh_panel_csrf` Cookie。
2. **某平台显示「未接入」而不是「已连接」**：
   - 先到「连接 → 平台」底部「接入插件商店」确认对应通道插件已安装并处于「运行中」；再展开该平台面板扫码或填入凭证。
3. **掉线了但没有收到外部推送**：
   - 核对 `connection-alert-state.json` 中该平台 `everConnected` 是否为 `true`（从未连上过的平台绝不提醒）；
   - 核对 `connection-alert.json` 中 `enabled` 及对应通道开关是否为 `true`；
   - 在「连接 → 掉线提醒」点该通道的「测试」按钮，查看返回的具体 HTTP/接口错误原因。
4. **升级后页面还是旧界面**：
   - 确认服务已重启，并在浏览器强制刷新（`Ctrl + F5`）清除前端 `client.js` 缓存。
