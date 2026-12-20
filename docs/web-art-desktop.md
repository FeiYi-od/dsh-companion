# 电脑端网页生图与 AI 拜访

解压整个 ZIP，保留 `node_modules/playwright-core`。Windows 电脑需有 Node.js 22 或更高版本，以及常规安装的 Edge 或 Chrome。包内不含 Node、浏览器或模型，启动不会安装依赖。

两个启动器独立运行，各自使用电脑的网络、随机端口和凭据。只需启动要用的那个。无需在 NAS 安装服务、开放端口或配置转发。电脑离线时无法访问官网。

## 在 Windows 上使用 AI 拜访

1. 双击 **启动AI拜访.cmd**，也可在解压目录运行 `node .\visit-desktop.mjs`。保持交互终端打开。输入、输出被重定向时程序拒绝启动。
2. 在**这台电脑**的浏览器打开自己信任的拜访页面，核对地址，再将终端的整行配对串粘贴到配对框。配对串由端口、英文句点和 64 个小写十六进制字符组成。请勿发到聊天框、放入网址、截图或分享。浏览器若询问本地网络访问权限，核对页面来源后再决定是否允许。
3. 首次成功配对会绑定页面来源。探测只返回支持的应用及其可用性信息。选择打开时，核对终端中的来源和目标，在 60 秒内输入本次四位确认码并回车。拒绝时直接回车。仅打开成功的应用获得发送资格。如官网需要登录，请在专用浏览器窗口自行完成。
4. 每条消息最多 400 字。发送前请在终端核对来源、对象和完整预览，换行等字符会转义显示。每条都要重新输入当次确认码。确认后消息会发给目标官网，回答会返回配对页面。请勿发送密码、密钥等敏感信息。超时或断开后先核对官网，避免重复发送。
5. 可以撤销单个应用的发送资格。全部撤销、在终端按 **Ctrl+C** 或空闲 30 分钟都会关闭服务，使本次配对串失效。撤销无法收回已经交给官网的消息。更换页面来源或怀疑凭据泄漏时，请退出并重新启动。

拜访只通过固定的普通聊天网页操作。检测到 Codex 或 Antigravity 不代表可以调用其代理或工具，可分别另选 ChatGPT 或 Gemini 并重新授权。程序不提供远程工具、命令执行、任意网址或历史会话接口。终端仅预览本次待发送的内容，不打印回答、登录态或应用异常详情，桥接服务不写会话日志。专用浏览器资料按站点放在用户主目录的 `.dsh-visit-desktop` 下，退出不会删除这些资料。

## 在 Windows 上使用网页生图

1. 双击 **启动网页生图.cmd**，保持终端打开。系统默认浏览器会打开本地面板。若未自动打开，请在同一台电脑的浏览器中粘贴终端显示的完整链接，保留 `#` 和后面的内容。
2. 在面板中选择站点并打开官网，宿主此时才启动单独的 Edge 或 Chrome 窗口。登录和官网操作在这个专用窗口中进行。需要发送时请自行核对官网上的草稿与附件。
3. 用完在终端按 **Ctrl+C**。退出会关闭监听并调用服务的 `dispose()`。只关面板不会立即停止进程。默认连续 30 分钟没有操作也会退出，后台 `poll` 不续期。托管会话另有自己的超时。

每次启动使用新的随机端口和凭据。首页只能领取一次，刷新、误关或看到“链接已使用”时，先关闭原进程再重新启动。链接可控制本次会话，请勿分享、截图或录屏。程序只在交互终端显示完整链接，不向重定向文件或管道输出凭据，也不记录请求、正文、返回图片、授权头或异常详情。

专用浏览器资料保存在当前用户主目录的 `.dsh-art-desktop` 下，按站点隔离。关闭进程不会删除登录资料。需要清除时请先关闭托管窗口，再使用面板中的清除功能。分发目录不包含这些资料。

也可在成品目录的 PowerShell 中手动运行。`--no-open` 需有可显示链接的交互终端，省略时会自动打开面板。`--idle-seconds` 接受 1 至 86400 的整数秒。

```powershell
node .\web-art-desktop.mjs --no-open --idle-seconds 1800
```

## 独立打包

在工作区根目录执行以下命令。依赖需已在 `dsh-companion/node_modules` 就位。脚本使用本地 esbuild，无需执行插件构建。脚本生成一个含两个启动器的目录，最后将该目录的全部内容一起压入同一个 ZIP。

```powershell
& .\_toolchain\node-v24.22.1-win-x64\node.exe .\dsh-companion\scripts\web-art-pack.mjs
# 按需选择一个入口
& .\_scratch\m172\电脑端网页生图\启动网页生图.cmd
& .\_scratch\m172\电脑端网页生图\启动AI拜访.cmd
```

默认输出到 lib/电脑端网页生图/。用 --out-dir 指定空目录。启动器在 PATH 中查找 Node.js 22+。

## AI 拜访页面与本机桥接约定

浏览器前端直接向 `http://127.0.0.1:<端口>/visit` 发起跨源 POST。配对串只在页面内存中使用，不经 NAS 后端转发，不写到存储、日志或 URL。使用 `Content-Type: application/json`、`Authorization: Bearer <句点后的令牌>` 和 `credentials: 'omit'`。请求体为 UTF-8 JSON 对象，上限 8192 字节，仅接受下表字段。

| 请求体 | 成功结果 |
| --- | --- |
| `{"action":"detect"}` | `apps` 包含 `id`、`name`、`installed`，可附 `running`、`web`、`alternative`、`detectionFailed` |
| `{"action":"open","id":"gpt"}` | 本机确认并打开成功后将该 ID 加入 `allowed` |
| `{"action":"send","id":"gpt","text":"你好"}` | 已授权且本机逐条确认后返回字符串 `reply`。消息按 Unicode 码点计数，拒绝空白消息和终端控制序列 |
| `{"action":"revoke","id":"gpt"}` | 移除该 ID 的授权，取消该应用待确认的请求 |
| `{"action":"revoke"}` | 清空授权并关闭本次桥接 |

ID 范围为 `doubao`、`qwen`、`gemini`、`antigravity`、`codex`、`gpt`、`claude`、`grok`。成功响应包含 `ok: true` 和 `allowed: string[]`。失败响应包含 `ok: false` 和 `error`。请读取非 2xx 响应的 JSON。除撤销外，一次只处理一个操作，并发请求返回 409。确认限时 60 秒，应用调用另限 130 秒。达到桥接层的应用调用时限会关闭服务。

只监听 `127.0.0.1` 的系统分配端口。Host 必须精确匹配 `127.0.0.1:<端口>`，Origin 必须是规范的 HTTP 或 HTTPS 来源。CORS 只返回具体来源，支持 `OPTIONS /visit` 的 POST 和 PNA 预检。预检和失败请求不绑定来源。成功配对后，协议、主机和端口都须与原页面一致。不要配置代理或端口映射。

## 网页生图页面与宿主约定

- 仅监听 `127.0.0.1`，端口由系统分配。启动地址形如 `http://127.0.0.1:<端口>/#<随机值>`。URL 片段不会随首页请求发送。页面在启动时读取 `location.hash.slice(1)`，保存在内存中，立即用 `history.replaceState` 清除地址栏片段。
- `web-art-desktop.tsx` 挂载到 `<div id="root"></div>`。包内已合并加载 `web-art.css` 和 `web-art-viewport.css`，无 CDN 依赖。
- 以同源 `POST /action` 提交 UTF-8 JSON 对象，带 `Content-Type: application/json` 和 `Authorization: Bearer <随机值>`。浏览器自动提供 Host 与 Origin，必须与实际监听地址精确一致。不要换用 localhost、局域网 IP 或反向代理。不提供 CORS 或预检授权。
- 单次请求体上限 2 MiB（2,097,152 字节，含 JSON 和 Base64 开销）。成功时原样返回 `service.handle(q)` 的 JSON，包含服务自身返回的 `{reason: string}`。请求校验失败使用 4xx，服务抛异常使用 500，均返回 `{reason: string}`。前端应读取错误响应的 JSON。
- HTTP Bearer 只用于本机授权。请求体中的 `token` 由页面按网页会话协议另行生成。服务使用 `native: true`、`systemNetwork: true` 和固定身份 `desktop`。

## 随包文件和许可

`web-art-desktop.mjs` 包含生图宿主、服务、页面和样式。AI 拜访使用同目录的 `visit-desktop.mjs` 和 `visit-apps.mjs`。两者共用包内的 `node_modules/playwright-core`。请保留项目 `LICENSE`（当前仅作者自用，未授权再分发）、`licenses/` 下的 React、React DOM、Scheduler 许可，以及 `node_modules/playwright-core/` 下的 `LICENSE`、`NOTICE` 和 `ThirdPartyNotices.txt`。打包不会变更这些许可。
