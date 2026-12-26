# 安装指南（`dsh-companion`）

> 面向"要把它装到自己机器上"的人。**装之前先看第 1 节**，那条中文路径的坑在本项目是常态。

**给维护者**：打新版本前先跑 `node scripts/release-gate.mjs`（或 `--fast`）。它会自动判三条——
`tsc --noEmit` exit 0、`pack-check --tarball`（含 **G freshness**：产物必须新于源码）、
`install-verify --with-dsh` 5/5；另外两条（对应开发任务是否完成、**版本号后缀是否已升**）脚本判不了，
会列出来要人确认。**四条全绿才能打，缺一条就等**——内容变了不升后缀，就会出现"同名同版本、内容不同"的包，
那是最容易误发的状态。

---

## 1. 前置条件

| 项 | 要求 | 怎么确认 |
|---|---|---|
| DSH 桌面版 | `0.2.1-rc.5` 或更高（`engines.dsh` 只是声明，**加载器不会替你检查**） | `dsh --version` |
| Node | `>= 24.0.0`（宿主内置的就是 24.21.0） | `dsh --version` 或宿主运行时目录里的 `node -v` |
| pnpm | 宿主自带（`<dsh-runtime>/dependencies/pnpm/bin/pnpm.mjs`）；`dsh plugin add` 内部就是转发给 pnpm | `dsh plugin --help` 能打印帮助即可 |
| 磁盘 | ≥ 5 MiB（tarball 约 0.2 MiB，解压后 `lib/` 约 0.75 MiB + 数据目录） | — |

### ⚠️ 中文路径注意事项（务必先读）

路径里**含中文或空格是支持的**（例如 `<DSH根>/dsh-companion-dir/`）。**插件本身已处理**（所有"从模块位置推导目录"的代码都用 `fileURLToPath`），但你自己的环境仍要注意：

- 用**目录方式安装**（`link:`）时，路径含中文是**支持的**——已实测；
- 但如果安装后 `life-engine` 显示 `unavailable`，且日志里出现 `%E6%88%91...` 这种**百分号编码**路径，
  说明某个环节用了 `new URL(import.meta.url).pathname`（自己的脚本或第三方插件），不是本插件的问题；
- 排查一步到位：看 `GET /dsh-companion/providers/health` 里 `life-engine` 的 `reason` 字段。

---

## 2. 三种安装方式

> **`deploy/` 不在 tarball 里** —— Dockerfile / docker-compose / entrypoint / 迁移清单都在**仓库**的
> `deploy/` 目录下，需要时从仓库取：
> ```
> git clone <仓库地址> && cd dsh-companion
> ls deploy/
>   Dockerfile              只验插件的镜像（不含宿主）
>   Dockerfile.host         含 DSH 宿主的运行镜像（两阶段）
>   docker-compose.yml       一次性自检（不是常驻宿主）
>   docker-compose.host.yml  Linux / NAS 常驻宿主候选配置（尚未容器实测）
>   entrypoint.sh            SIGTERM 转发 + 有界等待 + 保留退出码
>   container-smoke.mjs      容器内自检（无网络）
>   host-health.mjs          HEALTHCHECK（插件侧 + 宿主 HTTP 就绪）
>   host-research.md         宿主在 Linux 的可装性查证（含一次纠错）
>   migrate-checklist.md     迁移六步 + 首次验证顺序
> ```
> 为什么不打包：tarball 是**运行时产物**，`deploy/` 是**部署脚手架**，两者生命周期不同；
> 脚手架跟版本控制走才能留 diff。打包内容由 `package.json` 的 `files` 白名单控制，
> `pack-check` 会断言"包里没有 src/tests/凭据"。

### 2.1 tarball 本地装（推荐，最接近将来 npm 装）

```bash
# 1) 在插件仓库里打包（不发布）
node scripts/build.mjs                       # 先构建出 lib/index.js 与 lib/client.js
node scripts/pack-check.mjs --tarball        # 校验产物 + 出包，产物名会打印出来
# → dsh-companion-<version>.tgz（当前 0.1.0-m1）

# 2) 装到一个 profile（**别直接装 desktop/web**，见 2.4）
dsh plugin --profile <profile> add ./dsh-companion-0.1.0-m0.tgz

# 3) 确认这一层被加载
dsh --profile <profile> --dump-config | grep dsh-companion
```

### 2.2 目录方式装（`link:`，改代码即时生效，适合开发）

```bash
# 把 <插件目录> 换成你解压/克隆出来的插件根（含 package.json 的那一层）
dsh plugin --profile <profile> add link:<插件目录>
# 例（含中文路径也可以，整段加引号）：dsh plugin --profile web add "link:/opt/DeepSeek Harness/dsh-companion"
```

> **路径约定**：本文所有 `<DSH根>` / `<插件目录>` / `<profile>` 都是占位符，
> 按你自己的实际路径替换（Linux 例：`/opt/DeepSeek Harness`；Windows 例：`D:\dsh`）。
> **不要**照抄开发机路径 —— 那对你不存在。

注意：`link:` 装的是**源码目录**，所以 `lib/index.js` 必须已构建；改完 `src/` 要重跑 `node scripts/build.mjs`。

### 2.3 npm 装（将来）

```bash
dsh plugin --profile <profile> add dsh-companion
```

> 目前**未发布**（`private: true`）。发布前必须先过 `node scripts/pack-check.mjs --tarball`。

### 2.4 为什么不要直接装在 `desktop` / `web` 上

这两个 profile 是你日常用的。装坏了要手工清 `node_modules` 与 `cordis.patch.yml`。
先在一次性 profile 上验一遍（`node scripts/install-verify.mjs` 就是干这个的，它会自建随机 profile 名并在结束时删掉）：

```bash
node scripts/install-verify.mjs             # 装/起/卸 五步（跳过 dsh CLI 步骤）
node scripts/install-verify.mjs --with-dsh  # 连 dsh plugin add + --dump-config 一起验
```

---

## 3. 首次启动会发生什么

装好后第一次启动宿主，插件按下列顺序装配（`src/index.ts` 的 `composeCompanion`）：

| 步 | 动作 | 失败时 |
|---|---|---|
| 1 | 建数据目录（`$DSH_COMPANION_DATA_DIR`，缺省 `~/.dsh/companion`）+ `backups/` | **必需**：抛错，该行标故障 |
| 2 | 跑迁移 `001→003`（迁移前自动备份） | **必需**：抛错 |
| 3 | 打开 SQLite + 构造记忆服务 | **必需**：抛错 |
| 4 | 身份绑定：建联系人库 | 可选：`identity-binding unavailable` |
| 5 | 生活引擎：读安装包内 `persona/original/{character,worldbook,week-schedule}.json` | 角色资料缺失或无效时：`life-engine unavailable`；安装验收要求可用 |
| 6 | 出站队列（`outbox.jsonl`）+ 可信发送器 | 发送器未接入时 `outbound-transport unavailable`，不伪造回执 |
| 7 | 注册 `companion_recall` / `companion_life_state` / `companion_share` | 可选：`tools unavailable` |
| 8 | 安全闸门（`recipientAllow` 由活跃联系人灌入） | **必需**：抛错 |
| 9 | Prompt 五槽位（人格 / 工具协议 / 生活状态 / 近期经历 / 记忆召回） | 可选：`prompt-sections unavailable` |
| 10 | 面板接口 `/dsh-companion/*` | 可选：`panel-routes unavailable` |
| 11 | 回合结束 → 记忆沉淀；主动消息定时 tick | 失败进 `faults()`，不停摆 |

### 怎么确认"真的成功了"

1. **看能力表**：`GET /dsh-companion/providers/health`（面板能看到同一份状态）。
   每条都是 `available` / `degraded` / `unavailable` + `reason`。**降级不隐藏**——这是设计。
   其中 `life-engine` 应为 `available`；旧版 `0.1.0-m8` 包缺少人设资源，需安装包含这些资源的新构建包。
2. **看数据库**：`~/.dsh/companion/companion.db` 存在，且 `schema` 是最新版本（当前 v3）。
3. **看面板**：`GET /dsh-companion/memory/stats` 返回 200 且有 `data`。
4. **说一句话再问一句**：聊一轮 → 下一轮问"我刚才说喜欢什么"，能召回说明沉淀 + 召回通了。

默认没有可信发送器时，`outbound-transport` 显示不可用；队列不会伪造发送成功。HTTP／WS 接线尚需完成并通过真实端点联调，仅修改配置不能让消息发到手机。

### 在 DSH 和主人 QQ 私聊中使用记忆与工作会话

在 DSH 的「新建会话」选择工作区，或继续已有的 DSH 会话，即可使用该会话的原生 Agent、模型和工具预设。想跨会话回顾旧内容，可以直接问「查一下 DSH 以前有关纸鹤项目的对话」。陪伴 Agent 会通过 `companion_local_history` 读取当前宿主 profile 下的历史，包括其他工作区的会话。

检索使用 DSH 的会话查询服务和插件统一身份记忆。`list` 分页列出会话，`search` 同时检索 DSH 对话和主人有权访问的平台记忆，`read` 分页读取指定 DSH 会话的文本。`nextCursor` 和 `nextBeforeSeq` 用于继续查阅。历史文本按需读取，敏感字段会被遮蔽。凭宿主认证的本地主人及明确绑定的 QQ 主人私聊可调用该工具。

主人在 QQ 私聊中以 `/dsh ` 开头提交工作，例如 `/dsh 只读检查服务状态`。插件把请求送到独立的 DSH 原生工作会话。默认使用插件数据目录中的 `owner-workspace`，也可以通过 `DSH_COMPANION_OWNER_WORKSPACE` 绑定一个已有的绝对目录。工具、模型、沙箱和审批均由 DSH 的原生配置决定。需要审批时在 DSH 客户端处理。

---

## 4. 出问题了怎么办

**第一步永远是跑 doctor**：

```bash
node scripts/doctor.mjs --profile <profile>
```

它会打印：宿主版本、profile 布局、本插件那一层是否被加载、路径是否含中文、宿主包版本是否对齐。
把它的输出贴进 issue 比描述现象有用得多。

### 4.1 三个"报错说谎"的坑（先看这张表，能省下最多时间）

以下三条的共同点：**报错文字指向的方向是错的**。照着报错去查，会查一整轮才发现完全不相关。

| 现象（你看到的） | 真实原因 | 修法 |
|---|---|---|
| `The network path was not found`（Windows，跑 `dsh` / 任何 `.cmd` 时） | **命令行引号问题，不是网络**。手工拼 `""C:\...\dsh.cmd" args"` 时，`cmd.exe` 把开头的 `""` 当成 UNC 路径（`\\...`），于是去找"网络路径" | 别自己拼命令行字符串。用 `execFile(process.env.ComSpec, ['/d','/c', cli, ...args])`，让 Node 逐段加引号；`shell: true` 同样不行（路径含空格会被切开，报 `'C:\...\DeepSeek' is not recognized`） |
| `spawnSync dsh ENOENT`（脚本里） | **CLI 路径没解析到，不是包管理器没装**。node 在 `~/.dsh/dsh-runtimes/...`，而 `dsh` CLI 在 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\`——两者不同根，**不能从 node 路径推** | 三级解析：`DSH_CLI` 环境变量 → 标准安装位置 → `PATH`（`where dsh`）。找不到时报"CLI 未找到 + 怎么设 `DSH_CLI`"，不要只甩 ENOENT |
| 路径里出现 `%E6%88%91...` 这类编码、文件"找不到" | **`new URL(import.meta.url).pathname` 的百分号编码，不是目录不存在**。中文路径被编码成 `%E6%88%91`（= "我"），于是 `cwd`/读文件指向一个不存在的目录 | 一律用 `fileURLToPath(import.meta.url)`。部署路径含中文是**常态**（见第 1 节），任何"从模块位置推导目录"的代码都必须这样写 |

> 排障原则：**当报错里的名词和你的操作对不上时，先怀疑报错本身**。
> 上面三条分别把"引号"说成"网络"、把"路径解析"说成"包管理器"、把"编码"说成"目录不存在"。

### 4.2 常见现象 → 先查什么

| 现象 | 先查 |
|---|---|
| 面板 404 | `dump-config` 里有没有 `dsh-companion` 层；`providers/health` 里 `panel-routes` 状态 |
| `life-engine unavailable`，reason 里是 `%E6%88%91...` | 中文路径被百分号编码（见 4.1 第三行） |
| `memory-core unavailable` | 数据目录权限；`backups/` 是否可写；迁移日志 |
| 工具里看不到 `companion_*` | `tools` 能力状态；是否装了两份插件（`id` 冲突） |
| 说了话但下一轮记不住 | `turn-settlement` 能力状态；`faults()` 里有没有 `no-assistant-text` |
| 消息进了队列但没发出去 | 可信发送器是否已接入；HTTP／WS 真实出站尚需实现和联调 |

---

## 5. 卸载与数据清理

```bash
# 1) 摘掉插件（只动这个 profile）
dsh plugin --profile <profile> remove dsh-companion
dsh --profile <profile> --dump-config | grep dsh-companion   # 应该没有输出了
```

数据**不会**随插件卸载被删——这是有意的（记忆是用户资产）：

| 路径 | 内容 | 卸载后 |
|---|---|---|
| `~/.dsh/companion/companion.db` | 记忆库（正式表 + 变更日志） | **建议备份**，删了就没了 |
| `~/.dsh/companion/backups/` | 迁移前自动备份 | 可保留，恢复时用 |
| `~/.dsh/companion/outbox.jsonl` | 出站队列 + 回执（`uncertain` 靠它核对） | 有未决消息**先备份**再删 |

全清（确认不再需要任何记忆）：

```bash
rm -rf ~/.dsh/companion        # Windows: rmdir /s %USERPROFILE%\.dsh\companion
```

> `uncertain` 的出站记录在核对清楚之前**不要删**——删了就再也没法知道那条消息到底发没发出去。
