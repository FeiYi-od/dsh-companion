# dsh-companion（DSH 陪伴底座）

> **AI 智能体（DeepSeek Harness / Codex / Claude Code 等）一键部署与操作手册**：请直接阅读根目录内置的 [AGENT_GUIDE.md](AGENT_GUIDE.md)（与面板内面向人类的图文使用说明完全对应）。

## m176 初次使用

新安装默认使用 DeepSeek 社区二创「大肥鱼」，带有搬入电脑小窝的背景设定、世界书与作息。用户记忆、联系人、账号和聊天记录从空白开始。升级时保留原有角色和数据。

- 在 **角色 → 表情包 → 人设自带** 查找 100 张动图。QQ 可选用原图。微信须先有已同步的原生表情。启用双端联动后，可以在单张动图详情确认导入到 QQ 和微信。只想添加到一个平台时，请用「另存 GIF」。表情独立授权，来源与使用限制见 [第三方说明](THIRD_PARTY_NOTICES.md) 和 [素材原始声明](assets/dafeiyu/NOTICE.txt)。
- 在 **设置 → 扩展** 安装并启用语音，打开 **语音 → 说明** 查看模型选择、设备检测、本机或局域网部署和 API 设置。下载的本地声线工坊不含模型权重。运行工坊后，保存服务地址与密钥，再点「检测设备和模型」。按提示安装轻量中文模型或选用已有服务。私聊与点歌需分别开启。
- 歌声工坊可处理有授权的录音和伴奏。私聊点歌只匹配当前角色已经保存的同名片段。

基于 DSH 原生插件机制的陪伴底座：统一角色、生活状态、记忆、通道与扩展能力。
首版交付**一个**可安装的 bundle，内部按模块划分，对外通过 `src/sdk/` 暴露稳定接口。

本包用于作者自用测试。安装和备份步骤见 [安装指南](docs/install-guide.md) 与 [便携部署](docs/portable-deploy.md)。现有平台的收发能力依赖各自通道与登录状态。m33 历史验收仅反映当时环境。

## 目录

```text
dsh-companion/
├── package.json                 # 单一 bundle：dsh.bundle.patch + dsh.client
├── cordis.patch.yml             # 只注册本插件一行（§02.10 唯一命名空间）
├── tsconfig.json
├── LICENSE                      # 许可决策记录（尚未定稿）
├── THIRD_PARTY_NOTICES.md        # 第三方来源与许可分项登记
├── src/
│   ├── index.ts                 # DSH 插件入口与宿主装配
│   └── contracts/               # 跨模块公共契约（唯一依赖源，只放类型与接口）
├── docs/
│   ├── baseline-and-sources.md  # 基线与来源锁定（先读这个）
│   └── architecture.md          # 分层与依赖方向
├── scripts/                     # 构建、安装和部署检查
└── client/ persona/ tests/      # 管理面板、角色资源与回归测试
```

## 装机与验证

本机 `node` / `npm` / `pnpm` 不在 PATH 上，用 DSH 内置运行时：

```powershell
$node = Join-Path $HOME '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
$pnpm = Join-Path $HOME '.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs'

# 安装依赖（peer 全部 optional，不会被连带拉一堆宿主包）
& $node $pnpm install

# 清单与 patch 自检 + 禁用命名扫描
& $node scripts/check-manifest.mjs

# 类型检查
& $node node_modules\typescript\bin\tsc --noEmit -p tsconfig.json
```

装进某个 profile（仅本地开发，`link:` 指向本仓库）：

```powershell
dsh plugin --profile <profile> add "link:<插件目录>"
```

### 打包与安装验证（交付形态，M4-D）

```powershell
# 0) 发布门禁：tsc + pack-check（含 G freshness）+ install-verify 三条自动检查 + 两条人确认
& $node scripts/release-gate.mjs               # 加 --fast 跳过 install-verify

# 1) 构建产物（lib/index.js + lib/client.js）
& $node scripts/build.mjs

# 2) 产物校验 + 出 tarball（只打包，不发布、不打 tag）
& $node scripts/pack-check.mjs --tarball

# 3) 一次性目录里真实装一遍：装 → 起 → 面板 200 → 卸 → 无残留
& $node scripts/install-verify.mjs            # 加 --with-dsh 会连 dsh plugin add/dump-config 一起验
```

**打新版的规矩**：门禁四条全绿才能打，缺一条就等；**内容变了就升版本后缀**（`0.1.0-m1` → `m2`），
否则会出现"同名同版本、内容不同"的包——那是最容易误发的状态。

面向使用者的完整说明见 [`docs/install-guide.md`](docs/install-guide.md)（前置条件、三种装法、
首次启动会发生什么、中文路径注意、卸载与数据清理）。

## 三条硬约束

1. **契约只定义类型与接口**，不写实现。`src/contracts/` 不允许 `import` 任何 DSH SDK 包；
   `src/core/**` 也不反向导入 DSH SDK（依赖方向见 `docs/architecture.md`）。
2. **版本必须钉死**。宿主实测为 DSH `0.2.1-rc.5` / Cordis `4.0.5` / Node `24.21.0`；
   registry 上这些包的 `latest` dist-tag 指向另一代版本，禁止 `latest`/`*` 解析。
   细节见 `docs/baseline-and-sources.md` 第 4 节。
3. **角色和素材单独核对来源**。新装只初始化公开设定，不从运行实例导出记忆或账号。默认人设为社区二创，许可边界见 [第三方说明](THIRD_PARTY_NOTICES.md)。

## 证据与 TODO 约定

任何"已核验"结论必须能在本机复现（`~\.dsh` 或 `app.asar` 有实物，命令见
`docs/baseline-and-sources.md` 第 7 节）。没读到实物的一律写 `TODO(待核验)`，
不写"应该""一般""通常"。文档与代码注释同此规则。
