# 便携自包含部署（飞牛 NAS / fnOS）

> **一句话**：把插件全部文件收进 `<DSH 根>/dsh-companion/`，一个目录搬走就能迁移。
>
> **未实测声明**：脚本的**逻辑**在 Windows 临时目录跑通过（幂等、体检、优先级、缺目录报错）；
> **在 NAS 上的真实运行未做**——本机没有 fnOS。下文按示例环境说明（见 §10），
> 三条"纸面结论"（systemd 重启生效、ACL 权限、`dsh plugin add` 行为）**首次执行后请把结果写回本文**。

## 10. NAS 环境示例（示例 IP 需替换）

| 项 | 值 | 对本项目的影响 |
|---|---|---|
| 系统 | Debian 12 bookworm / x86_64 / 4 核 | Node 24 / sqlite 可用（bookworm 自带 FTS5） |
| **DSH 根** | `/opt/DeepSeek Harness/` | **含空格**：命令一律加引号，脚本一律 `execFile(file, [args])` |
| **DSH 版本** | `0.2.1-alpha.4` | **与开发用的 `0.2.1-rc.5` 不同** → 见 §11 |
| **Node** | `<DSH根>/node/bin/node`（**不在 `$PATH`**） | `#!/usr/bin/env node` 会 ENOENT → 脚本支持 `--node`，文档命令写全路径 |
| DSH_HOME | `<DSH根>/dsh-home`（profiles: headless, web） | 插件装在 profile 里，不是系统全局 |
| 启动方式 | **systemd `dsh-web.service`（active）** | **装完必须 `sudo systemctl restart dsh-web`，不重启不生效** |
| 运行参数 | `dsh web --no-open --host 192.0.2.10 --port 3080` | 面板走内网 IP:3080 |
| 磁盘 | `/vol1` 为数据卷，系统盘容量有限 | 数据放 `/vol1`，**别落系统盘** |
| 权限位 | `d---------+`（POSIX 全 0，**靠 ACL**） | **判可写只能实测写入**，`mode & 0o200` 会误报 |

**默认根目录已改成** `/opt/DeepSeek Harness`（Linux 平台默认；Windows 无默认）。
即插件目录 = `/opt/DeepSeek Harness/dsh-companion/`。

## 11. 版本差异：NAS 的 `0.2.1-alpha.4` vs 开发的 `0.2.1-rc.5`

这是本次部署**最大的不确定性**，处理原则先写在这里：

### 11.1 `peerDependencies` 怎么处理

| 方案 | 效果 | 结论 |
|---|---|---|
| 钉 `0.2.1-rc.5` | NAS 上 alpha.4 与声明不符 → 包管理器可能直接拒绝安装 | ❌ 装不上就没意义 |
| **放宽 `>=0.2.1-alpha.4 <0.3.0`** | 允许 alpha.4 装上，同时挡住 0.3 的破坏性变化 | ✅ **已采用** |
| 完全不限制 | 装到 0.3 也可能是坏组合 | ❌ |

**理由**：`peerDependencies` 的作用是"声明我按哪套 API 写的"，不是"锁死版本"。
我们的宿主依赖**全部是 optional peer**（`peerDependenciesMeta.optional: true`），
所以真正的风险不是安装冲突，而是**运行时 `ctx` 服务面差异**——那要靠探测与降级解决，不靠版本号。

### 11.2 服务面差异（**必须实测，不能猜**）

alpha.4 与 rc.5 之间可能少服务、或签名不同。本插件用到的宿主能力（按重要性）：

| 服务 | 用途 | 缺失时行为（§02.4 显式降级） |
|---|---|---|
| `ctx.tools` | 三个陪伴工具 + 两个工作沙箱工具 | 降级为 `tools: unavailable`，面板可用、对话不崩 |
| `ctx.systemPrompt` | 五槽位 + 表达段 | 降级为 `prompt-sections: unavailable`（不再拼提示词） |
| `ctx.agents` | 投递到 agent | 降级为 `agents: unavailable`，工具仍可用 |
| `ctx.webServer` | 面板路由 | 已在 `inject` 移除，缺服务即 `panel-routes: unavailable` |
| `system-prompt/assemble` 事件 | 稳定前缀观测 | 只影响观测，不影响功能 |

**探测命令**（在 NAS 上跑，把输出贴回来即可确定）：

```bash
# Node 不在 PATH，用 DSH 的 node 跑
"/opt/DeepSeek Harness/node/bin/node" -e '
const fs=require("node:fs");
const root="/opt/DeepSeek Harness/dsh-home";
for (const p of fs.readdirSync(root+"/profiles")) {
  console.log("profile:", p);
}
console.log("node:", process.version);
console.log("sqlite:", (()=>{try{const s=require("node:sqlite");return typeof s.DatabaseSync}catch(e){return "missing:"+e.code}})());
'
```

> 更细的 `ctx` 服务清单要等宿主启动后从面板/日志读——**这也是我请 lead 先探再动的原因**：
> 拿到清单前写"兼容 alpha.4"的代码，等于猜。

## 12. 装完必须重启（systemd）

```bash
sudo systemctl restart dsh-web          # 需要 sudo（有 docker 组不代表有 sudo）
systemctl is-active dsh-web             # 期望 active
journalctl -u dsh-web -n 100 --no-pager | grep -i companion   # 确认插件真加载了
```

**不重启就等于没装**：DSH 是常驻进程，profile 里的插件在启动时读取。
`setup-portable` 结束时会把这三条命令直接打印出来。

### 12.1 协议端重启协议（**结论：重启必重扫**）

**实测结论（2026-11-06 在 NAS 上完整做过一遍）：SnowLuma 的 QQ 登录态无法跨容器重启持久化。**

| 操作 | 是否丢登录 | 实测依据 |
|---|---|---|
| `docker stop -t 30` + `docker start` | **丢**（已实测） | `Exited (0)` 是真优雅退出，WAL 82 KB 仍未合并，重启后 `[Hook] awaiting login: PID=80` |
| `docker restart` | 丢 | 同上（且更粗暴） |
| `docker kill` / OOM / 断电 | 丢 | — |
| NAS 重启（systemd 并发停容器） | 丢 | 同上 |

原因（有实测支撑的推断）：主库 `snowluma_identity.db` 与 `config/QQ/Cookies` 都还在、mtime 也没被破坏，
重启后却依旧要求扫码 → **真正的登录凭证有相当一部分在进程内存里**（Chromium 加密 key + NTQQ 会话密钥），
单独落盘的 Cookies 不足以恢复登录。

所以正确做法是：

1. **能不重启就不重启。** 改 `onebot.json` 这类配置走**热重载**，不需要停容器。
2. **必须重启时，提前把 noVNC 页面打开**（`http://<NAS-IP>:6081/`），重启后立刻扫码。
3. **WAL 未 checkpoint ≠ 登录态损坏** —— 这两件事已被实测证明无关，不要用它推断"登录坏了"。

自查（只报观测，不下结论）：

```bash
ls -l /opt/SnowLuma/data/data/*/snowluma_identity.db*
ls -l /opt/SnowLuma/config/QQ/Cookies
node scripts/portable-doctor.mjs --protocol-home /opt/SnowLuma
```
### 12.2 可选：给 SnowLuma 加 healthcheck（用户自己加，不在本仓库）

加上它，`docker ps` 会直接显示 `(unhealthy)`，不用等发现"她不回话了"：

```yaml
healthcheck:
  test: ["CMD-SHELL", "curl -sf -H 'Authorization: Bearer ${TOKEN}' http://127.0.0.1:3000/get_login_info || exit 1"]
  interval: 60s
  timeout: 10s
  retries: 3
  start_period: 120s
```

`start_period: 120s` 不能省：扫码登录本身要时间，否则容器会被误判 unhealthy。
`${TOKEN}` 用容器环境变量传，**不要把真实 token 提交进仓库**。

## 13. Node 不在 PATH 的三个具体表现

| 现象 | 原因 | 修法 |
|---|---|---|
| `/usr/bin/env: 'node': No such file or directory` | 脚本首行 `#!/usr/bin/env node` | 用 `"<DSH根>/node/bin/node" scripts/xxx.mjs` 调用 |
| `dsh: command not found` | `dsh` 可执行不在 PATH | 用 `"<DSH根>/node/bin/node" "<DSH根>/lib/bin.js" ...` |
| 子进程 ENOENT | 起子进程时没把 node 目录塞进 PATH | 脚本内部已用 `childEnv()` 注入 |

## 14. 验证面板：两条路由分别是什么（2026-11-06 NAS 排查结论）

面板要出现，必须**两条都 200**：一条给前端 bundle，一条给后端接口。

### 14.1 前端 bundle：`/plugins/??<id>/client.js&rev=<rev>`

宿主 `@deepseek-ai/dsh-client-modules` 的实现（`lib/index.js`）：

```js
function comboSearch(ids, rev, sourceMap = false) {
  return `??${ids.map((id) => `${id}/client.js${sourceMap ? '.map' : ''}`).join(',')}&rev=${rev}`
}
async bundleResource(method, url) {
  const requestUrl = new URL(url, 'http://x')
  const resourceUrl = `${requestUrl.pathname}${requestUrl.search}`   // ← 键里含 search！
  const response = this.responses.get(resourceUrl) ?? this.previousBatchResponses.get(resourceUrl) ?? this.chunkResponse(requestUrl)
  return response !== undefined ? { status: 200 /* … */ } : { status: 404 }
}
```

| 请求 | 结果 | 原因 |
|---|---|---|
| `/plugins/??dsh-companion/client.js`（**不带 `&rev`**） | **404（符合设计）** | 缓存键是 `pathname + search`，少 `&rev=…` 查不到 |
| `/plugins/dsh-companion/client.js` | **404（符合设计）** | 那是**包内 chunk**路由（`client.<hash>.js`），单包单 bundle 时不存在 |
| `/plugins/??dsh-companion/client.js&rev=<从 BOOT/script src 抄的 rev>` | **200** | 正确验法 |

```bash
curl -s -o /dev/null -w '%{http_code} %{size_download}\n' \
  "http://127.0.0.1:3080/plugins/??dsh-companion/client.js&rev=<rev>"
```

### 14.2 后端接口：`/dsh-companion/memory/stats`

由**我们自己的** `ctx.webServer.register()` 提供。宿主没有 `webServer` 服务时它必然 404，
**而且前端 bundle 路由同样不会注册**（`dsh-client-modules` 也走 `ctx.inject(['webServer'])`）——
所以**两个 404 可能是同一个根因**：`webServer` 缺失。

m11 起启动日志会打：

```
[companion] panel-routes 降级：宿主没有 webServer 服务（…）；同类候选服务存在：xxx
                              / 候选名 webServer/web-server/… 均不存在
```

- 「候选名均不存在」→ 该宿主版本确实没有此服务 → 面板不可用是必然，不是插件 bug；
- 「同类候选服务存在：xxx」→ 服务**改过名**，把日志贴回来即可定位要换成哪个。

### 14.3 `exports["./client"]` 字符串 vs 对象：**两种都支持**

```js
function clientExportOf(pkgName, exportsField) {
  const client = exportsField['./client']
  if (typeof client === 'string') return client          // ← 字符串直接返回
  if (typeof client === 'object' && client !== null) {
    const fallback = client.default
    if (typeof fallback === 'string') return fallback    // ← 对象取 default
  }
  throw new Error(…)
}
// 调用处：clientPath: join(dirname(pkgPath), clientRel)
```

**结论**：`"./client": "./lib/client.js"` 是合法且被显式支持的，`clientPath` 会解析成
`<plugin>/lib/client.js`。**不要为了凑结论改成对象形式**——改了也修不了 404，只多一处无谓差异。

### 14.4 面板鉴权的 Origin 策略（m12，2026-11-06 NAS 的 `ORIGIN_NOT_ALLOWED`）

| 请求 | 结果 | 依据 |
|---|---|---|
| **不带** `Origin` | 放行 | curl / 服务端调用；仍受会话与 CSRF 约束 |
| `Origin` 与 `Host` **同源**（host:port 一致，含 `:80`/`:443` 默认端口等价） | 放行 | CSRF 防的是**跨源**，不是同源 |
| `Origin` 在 `DSH_COMPANION_ALLOWED_ORIGINS` 里 | 放行 | 反代域名（如 `https://companion.example`） |
| 其它 | **403 `ORIGIN_NOT_ALLOWED`** | 跨源 |

配置（逗号分隔，可多个）：

```bash
# 进 config/companion.env
DSH_COMPANION_ALLOWED_ORIGINS=https://companion.example,https://other.example
```

启动日志会打实际生效值：

```
[companion] 面板 Origin 策略：同源自动放行；额外白名单 https://companion.example
[companion] 面板角色策略：当前把**所有会话**都当作 owner（单用户部署假设）；多人部署前必须换成真实角色解析
```

**两条已知限制（写清楚，不装能判）**：

1. `Host` 头不带协议，所以 `https://h:8080` 与 `Host: h:8080` 在**没有** `x-forwarded-proto` 时会被判同源；
   反代请务必透传该头（`proxy_set_header X-Forwarded-Proto $scheme;`）。
2. `roleOfSession: () => 'owner'` 是**单用户假设**：所有会话都按 owner 授权。能力表会标注
   `角色：所有会话=owner`，多人部署前必须替换成真实角色解析。

### 14.5 会话识别：宿主验签优先，cookie 降级兜底（m13）

401 `UNAUTHENTICATED` 的根因：HTTP 适配器从来没给 `sessionId` 赋值。宿主把验签封在
`dsh-client-connection` 的 `BrowserAuth` 里（cookie 名 `dsh-auth-<base64url(sha256(authority))>`，
值 `v1.<payload>.<hmac>`，secret 在宿主进程里），**我们拿不到 secret 也不该抄**。

所以按三级识别：

| 优先级 | 来源 | 判定 | 可信度 |
|---|---|---|---|
| 1 | **宿主验签** | `ctx.get('connection')?.requestRejection(req) === undefined` | 可信（宿主自己算的 HMAC + Host/Origin fence + 过期） |
| 2 | 面板会话 cookie | `dsh_panel_session`（IPC / 旧客户端 / 测试） | 可信（由我们自己签发） |
| 3 | **降级**：同源 + `dsh-auth-*` | cookie 名以 `dsh-auth-` 开头，值匹配 `^v[12]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$` | **未验签**，仅单用户假设 |

走第 3 条时会打一行 warn：
```
[companion] 面板会话降级：同源 + dsh-auth-* cookie（未验签，单用户假设）——同源可用，但**没有验签**，仅适用于单用户部署
```
能力表同样标注：`panel-routes available（会话：宿主验签优先；无验签 API 时同源 cookie 降级（单用户假设）…）`

**为什么不自己验 HMAC**：secret 是宿主的 `browser-session` 凭据记录，抄一份到插件里等于
把会话密钥复制到第二个地方——那是**降低**安全性，不是提高。

**已知限制**：第 3 条只检查 cookie **名字前缀与值的形状**，不验证签名与过期。
伪造一个 `dsh-auth-xxx=v1.aaa.bbb` 就能过——所以它只在"能访问宿主静态资源"的前提下有意义，
**多用户/公网部署前必须**确认第 1 条可用（宿主暴露验签 API），或改用反代层认证。

## 0. 结构

```
<DSH 根目录>/dsh-companion/
├── plugin/          ← 插件本体（tarball 解开：package.json / lib/ / cordis.patch.yml）
├── data/            ← 运行时数据（**不能删**）
│   ├── companion.db (+ companion.db-wal / -shm)
│   ├── outbox.jsonl
│   ├── media/       ← 媒体资源（task-46 落地后启用）
│   ├── logs/
│   └── backups/
├── persona/         ← 你的角色资产（**不能删**，setup 永不覆盖）
├── config/companion.env
└── README.md        ← 哪些能删
```

## 1. 为什么必须"单根"

以前路径散在 `~/.dsh-companion`、`/data`、`persona/`、`node_modules` 四处：
在 NAS 上"备份"要记住四个位置，"迁移"要改四个地方，**漏一个就表现为数据丢了一部分，而且不报错**。
现在只有一个来源：`src/infrastructure/paths.ts` 的 `resolveCompanionPaths()`，全仓其它地方禁止手拼
（由 `scripts/compat-check.mjs` 的 R7 规则守着）。

## 2. 「DSH 根目录」到底是哪个？—— **必须显式传参**

用户说的"DSH 母文件夹"可能指三种，脚本不猜：

| 候选 | 典型路径 | 适合当根吗 |
|---|---|---|
| DSH 安装目录 | `/opt/deepseek-harness`、`/opt/dsh` | ✅ 推荐 |
| 用户的 DSH home | `~/.dsh`（`$DSH_HOME`） | ✅ 也可以（插件跟着 profile 走） |
| 某个 profile 目录 | `~/.dsh/profiles/<name>` | ⚠️ 升级 profile 时容易连带被清 |

**脚本的立场**：`setup-portable` 与 `portable-doctor` 都**必须显式给根目录**，不给默认值。
理由：NAS 上"系统盘 vs 存储卷"差别很大（fnOS 通常 `/vol1/`、`/vol2/` 是存储卷，系统盘小且可能被重置），
默认值猜错会把数据库写到系统盘，重装系统即全丢。

**我的建议（等用户确认）**：`DSH 根` 用 **DSH 的安装目录**（不是 home、更不是 profile），
并把整个 `dsh-companion/` 放在**存储卷**上，例如 `/opt/deepseek-harness/dsh-companion/`。

## 3. NAS 上怎么跑

```bash
# ① 进仓库目录（或把 scripts/ + tarball 拷上去）
cd /opt/deepseek-harness        # ← 你的 DSH 根
node /path/to/repo/dsh-companion/scripts/setup-portable.mjs /opt/deepseek-harness --dry-run
#   先看它打算做什么（不写任何文件）

# ② 真跑（建议带 uid/gid：DSH 以非 root 跑时必须一致）
node scripts/setup-portable.mjs /opt/deepseek-harness --uid 1000 --gid 1000

# ③ 体检
node scripts/portable-doctor.mjs /opt/deepseek-harness

# ④ 加载配置
set -a; . /opt/deepseek-harness/dsh-companion/config/companion.env; set +a

# ⑤ 装进 profile（二选一，见 §5）
dsh plugin --profile headless add /opt/deepseek-harness/dsh-companion/plugin
```

**权限与 SSH**
- fnOS 的 SSH 默认在「系统设置 → 远程访问」里开，用**管理员账号**登录；
- 数据目录属主必须是运行 DSH 的那个 uid（`chown -R 1000:1000`）。属主不对时 SQLite 报
  **`SQLITE_CANTOPEN`**——这个报错说的是"打不开"，但真实原因是权限，**不是**目录不存在；
- 想用 SMB/文件管理器看数据？只读挂载更安全，别让编辑器改到 `data/companion.db-wal`。

## 4. 配置优先级：**环境变量 > 文件 > 默认值**

```
config/companion.env（文件）
        ↓ 被覆盖
进程环境变量（systemd Environment= / docker -e / export）
        ↓ 被覆盖
代码默认值（时区 480 = +08:00）
```

为什么 env 优先：容器与 systemd 的习惯都是"运行时用环境变量改一行"，文件是**基线**不是**真理**。
启动日志会打印实际生效值（`[companion:paths] home=… · data=…`），排查"到底用的哪个"就看这行。

`portable-doctor` 也会把冲突点出来，例如：

```
· [E 优先级] 文件写 0，环境变量 480 → **生效 480**（env 覆盖文件）
```

## 5. `dsh plugin add <路径>` 还是 `link:`？

| 方式 | 命令 | 适用 | 代价 |
|---|---|---|---|
| **拷贝装** | `dsh plugin --profile headless add /…/dsh-companion/plugin` | **NAS 生产**（推荐） | 升级要重跑；`plugin/` 与 profile 里各一份 |
| **link 装** | `… add link:/…/dsh-companion/plugin` | 开发调试（改代码即时生效） | 依赖符号链接；NAS 上跨卷 link 可能失败 |

判断依据只有一条：**你改不改代码**。NAS 上不改 → 用拷贝装。

## 6. 升级与回滚

```bash
# 升级（只替换 plugin/，data 与 persona 一个字节都不动）
node scripts/setup-portable.mjs <DSH根> --force-plugin
node scripts/portable-doctor.mjs <DSH根>

# 回滚：把旧 tarball 解回 plugin/
mkdir -p /tmp/rollback && tar -xzf dsh-companion-<旧版本>.tgz -C /tmp/rollback --strip-components=1
rm -rf <DSH根>/dsh-companion/plugin && mv /tmp/rollback <DSH根>/dsh-companion/plugin
```

`setup-portable` 是**幂等**的：重复跑只保留已有目录、只在 `--force-plugin` 时替换 `plugin/`。

## 7. 备份：**这几件必须一起拷**

| 文件 | 为什么 |
|---|---|
| `data/companion.db` | 主库（记忆、身份、生活事实） |
| `data/companion.db-wal` | **WAL 里可能还有未合并的最近事务** |
| `data/companion.db-shm` | 共享内存索引（一起拷更稳） |
| `data/outbox.jsonl` | 出站队列（有 `uncertain` 记录时尤其重要） |
| `persona/` 整个 | 你的角色卡/世界书/资料 |

> **只拷 `.db` 会丢掉 WAL 里最近的事务，而且不会报错**——迁移后表现为"记得的事少了几件"。
> 这也是 `setup-portable` **检测到旧数据只提示、不自动搬**的原因：自动搬正是最容易犯这个错的动作。

## 8. 常见报错 → 真正的方向

| 现象 | 真原因 | 怎么修 |
|---|---|---|
| `SQLITE_CANTOPEN` | 属主不对 / 目录不存在 / 磁盘满 | `chown -R <uid>:<gid> <home>`；`df -h` |
| 启动日志出现「回退到用户目录 `~/.dsh-companion`」 | 既没给 `DSH_COMPANION_HOME`，也没有 `DSH_ROOT` | 在 `companion.env` 里写死 `DSH_COMPANION_HOME` |
| 面板里时间差 8 小时 | 容器/NAS 默认 UTC，`UTC_OFFSET` 没设 | `DSH_COMPANION_UTC_OFFSET=480` |
| 插件装了但面板 404 | profile 里装的是旧版本（`plugin/` 已升级但 profile 没重装） | 重跑 `dsh plugin add`，或 `--force-plugin` 后再装 |

## 9. 未实测（照旧诚实）

- **fnOS 真机未跑**：路径、权限、systemd/Docker 托管方式都是纸面；
- **`dsh plugin add` 在 Linux 的行为未验**（Windows 上验过等价流程）；
- **`--uid/--gid` 的 chown 在 Linux 未验**（Windows 上直接跳过并提示）；
- 媒体目录 `data/media/` 目前只是占位（task-46 落地后才真正写入）。
