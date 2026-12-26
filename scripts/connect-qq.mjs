#!/usr/bin/env node
/**
 * connect-qq.mjs —— 装了 NapCat / SnowLuma 之后，一条命令把端点接通
 *
 * 为什么需要它：`outbound-transport` 目前是 `unavailable`，`egress/receipts` 与 `sharing/history` 都是空的
 * —— 原因只有一个：**没有可用端点**。用户装完实例后不该去翻文档拼配置。
 *
 * 它做四件事：① 探测端点 + 拉 `get_login_info` ② 写 `config/companion.env`
 * ③ 生成/更新 `config/endpoints.json`（形状与 `endpoint-registry` / `doctor` 一致）
 * ④ 校验账号冲突并打印下一步。
 *
 * ── 失败必须分类（这是本脚本的核心价值）─────────────────────────────────
 * | 分类 | 含义 | 判据 |
 * |---|---|---|
 * | `unreachable` | 连不上（实例没起/端口错/防火墙） | 握手失败或 10s 内无任何响应 |
 * | `auth-failed` | token 错 | 收到信封但 `retcode != 0`（含 401/403/14xx） |
 * | `placeholder-ok` | **协议端说 ok 但实际没给数据** | `retcode === 0` 但 `data` 为空/无 `user_id` |
 * | `unsupported-endpoint` | 不是 OneBot v11 端点 | 返回不是 JSON，或没有 `retcode` 字段 |
 * | `account-mismatch` | 与 `--account` 不符 | `user_id !== --account` |
 * | `binding-conflict` | 与已有绑定冲突 | 已有 `companion.env` 里的 `BOT_UIN` 不同 |
 *
 * 用法：
 *   node scripts/connect-qq.mjs --root "/opt/DeepSeek Harness" \
 *     --endpoint ws://127.0.0.1:3001 --token <TOKEN> [--account <QQ号>] [--dry-run]
 *   node scripts/connect-qq.mjs --selftest     # 用假端点跑三种失败场景（不联网、不写盘）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(HERE, '..');

export const OUTCOME = {
  ok: 'ok',
  unreachable: 'unreachable',
  authFailed: 'auth-failed',
  placeholder: 'placeholder-ok',
  unsupported: 'unsupported-endpoint',
  accountMismatch: 'account-mismatch',
  bindingConflict: 'binding-conflict',
};

const EXPLAIN = {
  [OUTCOME.ok]: {
    what: '端点可用，已拿到 Bot 的 QQ 号与昵称',
    why: '这是后续所有收发（含 egress 回执、sharing 历史）的前提',
    fix: '无需操作，按下方"下一步"重启服务即可',
  },
  [OUTCOME.unreachable]: {
    what: '连不上端点（WS 握手失败或超时无响应）',
    why: '多半是实例没起、端口写错、或 NAS 防火墙没放通；**也可能只是 token 错**——NapCat 对错 token 直接在握手阶段拒绝（表现为连不上，而不是回 retcode）',
    fix: '先 `Test-NetConnection <host> -Port 3001`（或 `nc -z`）；确认协议端在跑；再核对 token（错 token 与端口不通在 WS 层看起来一样，用 `--http` 回退可区分）',
  },
  [OUTCOME.authFailed]: {
    what: '端点拒绝鉴权（信封 retcode != 0）',
    why: 'token 值不对，或形式不对（NapCat 登录后可能强制改密码导致 token 变化）',
    fix: '去协议端 WebUI 重新复制 token；或在脚本里加 `--http` 让脚本两种形式都试一遍',
  },
  [OUTCOME.placeholder]: {
    what: '协议端返回 ok，但 data 里没有 user_id（空数据）',
    why: '这是"返回 ok 但实际未实现"的占位接口特征——如果是端点问题，后面每条发送都会静默失效',
    fix: '确认端点版本与协议（必须是 OneBot v11 且实现了 get_login_info）；换 `--http` 走 HTTP 再验一次；仍空就升/换协议端',
  },
  [OUTCOME.unsupported]: {
    what: '对端不是 OneBot v11 端点（返回不是信封）',
    why: '地址可能指向了别的服务（WebUI、反向代理首页、或另一个协议）',
    fix: '确认 `--endpoint` 是 OneBot 的 WS 地址（NapCat 默认 3001，SnowLuma 默认 3001），不是 6099/5099 的 WebUI',
  },
  [OUTCOME.accountMismatch]: {
    what: '端点报告的 QQ 号与 `--account` 不一致',
    why: '防止把两个 Bot 账号的配置写串（一个端点只能承载一个账号）',
    fix: '核对 `--account`；或确认协议端登录的是你以为的那个号',
  },
  [OUTCOME.bindingConflict]: {
    what: '已存在的 companion.env 绑定的是另一个 QQ 号',
    why: '一个安装实例最多一个活动 Bot 身份（§00.9），静默覆盖会让记忆与关系挂到错的人身上',
    fix: '确认要换号就加 `--force`；否则先用原号或清掉旧 env',
  },
};

/* ── 参数 ─────────────────────────────────────────────────────────────── */

function parseArgs(argv) {
  const opts = {
    root: '',
    endpoint: '',
    http: '',
    useHttpFallback: false,
    token: '',
    account: '',
    dryRun: false,
    force: false,
    writeToken: false,
    timeoutMs: 10000,
    selftest: false,
    help: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    switch (arg) {
      case '--root': opts.root = next() ?? ''; break;
      case '--endpoint': opts.endpoint = next() ?? ''; break;
      case '--http':
        // ★ Bug② 修复：`--http` 是**布尔开关**，不是取值。
        // 之前 `--http --dry-run` 会把 `--dry-run` 当 URL 拼成 `--dry-run/get_login_info`。
        // 兼容老写法：只有下一个参数确实是 http(s) URL 时才吞掉它。
        {
          const maybeUrl = argv[i + 1];
          if (typeof maybeUrl === 'string' && /^https?:\/\//i.test(maybeUrl)) {
            opts.http = maybeUrl;
            i += 1;
          }
          opts.useHttpFallback = true;
        }
        break;
      case '--http-url': opts.http = next() ?? ''; opts.useHttpFallback = true; break;
      case '--token': opts.token = next() ?? ''; break;
      case '--account': opts.account = next() ?? ''; break;
      case '--timeout-ms': opts.timeoutMs = Number(next()) || opts.timeoutMs; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--force': opts.force = true; break;
      case '--write-token': opts.writeToken = true; break;
      case '--selftest': opts.selftest = true; break;
      case '--help': case '-h': opts.help = true; break;
      default: if (arg.startsWith('--')) console.error(`未知参数 ${arg}`);
    }
  }
  return opts;
}

function printHelp() {
  console.log(`connect-qq.mjs —— 一条命令把 QQ 端点接通

用法：
  node scripts/connect-qq.mjs --root <DSH 数据目录> --endpoint ws://<host>:3001 --token <TOKEN> [选项]

选项：
  --root <dir>        DSH 数据目录（会写 <root>/config/companion.env 与 endpoints.json）
  --endpoint <ws url> OneBot v11 的 WS 地址（NapCat/SnowLuma 默认 3001）
  --http <url>        可选：HTTP API 地址，用于 token 形式回退探测
  --token <t>         端点 token（**不会**写入 env，除非显式 --write-token）
  --account <qq>      期望的 Bot QQ 号，不符即报 account-mismatch
  --dry-run           只探测、只打印，不写任何文件
  --force             允许覆盖已绑定到另一个 QQ 号的 companion.env
  --write-token       把 token 写进 companion.env（默认只写引用名；文件权限需自行收紧）
  --timeout-ms <n>    探测超时，默认 10000
  --selftest          用本地假端点跑三种失败场景（不联网、不写盘）
  -h, --help

失败分类（脚本会给不同提示，不要一律当"连不上"）：
  unreachable / auth-failed / placeholder-ok / unsupported-endpoint /
  account-mismatch / binding-conflict`);
}

/* ── 探测 ─────────────────────────────────────────────────────────────── */

function normalizeEndpoint(raw) {
  const text = String(raw ?? '').trim();
  if (!/^wss?:\/\//i.test(text)) return { ok: false, reason: `端点必须是 ws:// 或 wss://（收到 ${text || '空'}）` };
  return { ok: true, url: text };
}

/** `ws://h:3001` → `http://h:3000`（OneBot 惯例；同端口部署保持同端口）。 */
function deriveHttpUrl(endpoint) {
  try {
    const url = new URL(endpoint);
    const port = url.port === '' ? '' : url.port === '3001' ? '3000' : url.port;
    const scheme = url.protocol === 'wss:' ? 'https:' : 'http:';
    return `${scheme}//${url.hostname}${port === '' ? '' : `:${port}`}`;
  } catch {
    return '';
  }
}

/**
 * 连一次并要一次 get_login_info。
 *
 * 判定顺序很重要：**先看有没有信封**（→ unsupported），再看 retcode（→ auth-failed），
 * 最后才看 data（→ placeholder）。反过来会把"占位实现"误判成"鉴权失败"。
 */
export function probeEndpoint({ endpoint, token = '', timeoutMs = 10000, hop = 'ws' }) {
  return new Promise((done) => {
    const normalized = normalizeEndpoint(endpoint);
    if (!normalized.ok) {
      done({ outcome: OUTCOME.unsupported, detail: normalized.reason });
      return;
    }
    const url = new URL(normalized.url);
    if (token) url.searchParams.set('access_token', token);
    let settled = false;
    let socket;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      try { socket?.close(); } catch { /* ignore */ }
      done({ ...result, hop });
    };
    const timer = setTimeout(() => finish({ outcome: OUTCOME.unreachable, detail: `${timeoutMs}ms 内没有响应` }), timeoutMs);

    try {
      socket = new WebSocket(url.toString());
    } catch (error) {
      clearTimeout(timer);
      finish({ outcome: OUTCOME.unreachable, detail: String(error?.message ?? error).slice(0, 120) });
      return;
    }

    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({ action: 'get_login_info', params: {}, echo: 'connect-qq' }));
      } catch (error) {
        clearTimeout(timer);
        finish({ outcome: OUTCOME.unreachable, detail: `发送失败：${String(error?.message ?? error).slice(0, 80)}` });
      }
    });

    socket.addEventListener('message', (event) => {
      const raw = typeof event.data === 'string' ? event.data : null;
      if (raw === null) {
        clearTimeout(timer);
        finish({ outcome: OUTCOME.unsupported, detail: '收到二进制帧，OneBot v11 只用文本帧' });
        return;
      }
      let envelope;
      try {
        envelope = JSON.parse(raw);
      } catch {
        clearTimeout(timer);
        finish({ outcome: OUTCOME.unsupported, detail: '返回不是 JSON（可能连到了 WebUI 或代理首页）' });
        return;
      }
      // ★ Bug① 修复：连上后协议端会**先推** meta_event（lifecycle/heartbeat）。
      // 推送帧不是响应——跳过继续等，否则好端点会被判成 unsupported-endpoint。
      if (envelope !== null && typeof envelope === 'object') {
        if (envelope.post_type !== undefined || envelope.meta_event_type !== undefined) {
          pushed += 1;
          return;
        }
      }
      if (envelope === null || typeof envelope !== 'object' || typeof envelope.retcode !== 'number') {
        clearTimeout(timer);
        finish({ outcome: OUTCOME.unsupported, detail: '返回里没有 retcode 字段（不是 OneBot 信封）' });
        return;
      }
      if (envelope.retcode !== 0) {
        clearTimeout(timer);
        finish({
          outcome: OUTCOME.authFailed,
          detail: `retcode=${envelope.retcode}${envelope.message ? ` message=${String(envelope.message).slice(0, 80)}` : ''}`,
        });
        return;
      }
      const data = envelope.data;
      const uin = data && typeof data === 'object' ? data.user_id : undefined;
      if (uin === undefined || uin === null || String(uin).trim() === '') {
        clearTimeout(timer);
        finish({
          outcome: OUTCOME.placeholder,
          detail: `retcode=0 但 data 里没有 user_id（data=${JSON.stringify(data).slice(0, 60)}）`,
        });
        return;
      }
      clearTimeout(timer);
      finish({
        outcome: OUTCOME.ok,
        detail: `Bot QQ=${uin}${data.nickname ? ` 昵称=${data.nickname}` : ''}`,
        bot: { uin: String(uin), nickname: typeof data.nickname === 'string' ? data.nickname : '' },
      });
    });

    socket.addEventListener('error', () => {
      clearTimeout(timer);
      finish({ outcome: OUTCOME.unreachable, detail: 'WS 握手/连接错误（端口不通或不是 WS 服务）' });
    });
    socket.addEventListener('close', () => {
      clearTimeout(timer);
      finish({ outcome: OUTCOME.unreachable, detail: '连接被关闭且没有返回信封' });
    });
  });
}

/* ── 已有绑定 ─────────────────────────────────────────────────────────── */

function readEnvFile(path) {
  if (!existsSync(path)) return {};
  const out = {};
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    out[trimmed.slice(0, index).trim()] = trimmed.slice(index + 1).trim();
  }
  return out;
}

function buildEnv({ endpoint, http, bot, tokenRef, mode = 'direct' }) {
  const lines = [
    '# dsh-companion 端点配置（由 scripts/connect-qq.mjs 生成；可手工编辑）',
    '# 注意：默认不写 token 明文，只写引用名。把真实 token 放进宿主凭据存储或自行填 TOKEN。',
    `DSH_COMPANION_ENDPOINT_ID=ep-qq-ws`,
    `DSH_COMPANION_ENDPOINT_URL=${endpoint}`,
  ];
  if (http) lines.push(`DSH_COMPANION_HTTP_URL=${http}`);
  lines.push(
    `DSH_COMPANION_TOKEN_REF=${tokenRef}`,
    `DSH_COMPANION_BOT_UIN=${bot.uin}`,
    `DSH_COMPANION_BOT_NICK=${bot.nickname}`,
    `DSH_COMPANION_CONNECTION_MODE=${mode}`,
    `DSH_COMPANION_GENERATED_AT=${new Date().toISOString()}`,
  );
  return `${lines.join('\n')}\n`;
}

function buildEndpointEntry({ endpoint, http, bot }) {
  return {
    endpointId: 'ep-qq-ws',
    platform: 'qq-napcat',
    botAccountId: `acc-qq-${bot.uin}`,
    transportRole: 'WS-IN',
    connectionMode: 'direct',
    target: (() => {
      try {
        const url = new URL(endpoint);
        return `${url.hostname}:${url.port || '3001'}`;
      } catch {
        return endpoint;
      }
    })(),
    botUin: bot.uin,
    ws: endpoint,
    ...(http ? { http } : {}),
  };
}

function mergeEndpoints(existingText, entry) {
  let payload = { endpoints: [] };
  if (typeof existingText === 'string' && existingText.trim() !== '') {
    try {
      const parsed = JSON.parse(existingText);
      payload = Array.isArray(parsed) ? { endpoints: parsed } : parsed;
    } catch {
      return { ok: false, reason: '已有 endpoints.json 不是合法 JSON（先修好再跑，避免覆盖）' };
    }
  }
  const list = Array.isArray(payload.endpoints) ? payload.endpoints : [];
  const sameAccount = list.find((item) => item && item.botAccountId === entry.botAccountId && item.endpointId !== entry.endpointId);
  if (sameAccount !== undefined) {
    return { ok: false, reason: `同一 Bot 账号已存在另一个端点 ${sameAccount.endpointId}（一个账号只能一个端点）` };
  }
  const index = list.findIndex((item) => item && item.endpointId === entry.endpointId);
  if (index >= 0) list[index] = { ...list[index], ...entry };
  else list.push(entry);
  return { ok: true, text: `${JSON.stringify({ ...payload, endpoints: list }, null, 2)}\n` };
}

/* ── 主流程 ───────────────────────────────────────────────────────────── */

function printOutcome(outcome, detail, extraLines = []) {
  const text = EXPLAIN[outcome] ?? { what: '未知结果', why: '—', fix: '—' };
  const badge = outcome === OUTCOME.ok ? 'OK  ' : 'FAIL';
  console.log(`${badge}  ${outcome}${detail ? ` — ${detail}` : ''}`);
  console.log(`      是什么：${text.what}`);
  console.log(`      为什么重要：${text.why}`);
  console.log(`      怎么修：${text.fix}`);
  for (const line of extraLines) console.log(`      ${line}`);
}

async function runMain(opts) {
  if (!opts.endpoint) {
    console.error('缺少 --endpoint（例如 ws://127.0.0.1:3001）');
    return 2;
  }
  if (!opts.root && !opts.dryRun) {
    console.error('缺少 --root（DSH 数据目录，例如 "/opt/DeepSeek Harness"）；只想探测请加 --dry-run');
    return 2;
  }

  console.log(`探测 ${opts.endpoint}${opts.dryRun ? '（dry-run：不会写任何文件）' : ''}`);
  let result = await probeEndpoint({ endpoint: opts.endpoint, token: opts.token, timeoutMs: opts.timeoutMs, hop: 'ws' });

  // WS 不通时按需回退 HTTP（`--http` 是布尔开关；地址显式给或从 endpoint 推导）
  const httpBase = opts.http !== '' ? opts.http : (opts.useHttpFallback ? deriveHttpUrl(opts.endpoint) : '');
  if (result.outcome === OUTCOME.unreachable && opts.useHttpFallback && httpBase !== '') {
    console.log(`WS 不通，尝试 HTTP 回退：${httpBase}`);
    const url = new URL(`${httpBase.replace(/\/+$/, '')}/get_login_info`);
    if (opts.token) url.searchParams.set('access_token', opts.token);
    try {
      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(opts.timeoutMs),
      });
      const envelope = await response.json().catch(() => null);
      if (envelope === null || typeof envelope.retcode !== 'number') {
        result = { outcome: OUTCOME.unsupported, detail: `HTTP 返回非信封（status=${response.status}）`, hop: 'http' };
      } else if (envelope.retcode !== 0) {
        result = { outcome: OUTCOME.authFailed, detail: `retcode=${envelope.retcode}`, hop: 'http' };
      } else if (!envelope.data || envelope.data.user_id === undefined) {
        result = { outcome: OUTCOME.placeholder, detail: 'retcode=0 但 data 无 user_id', hop: 'http' };
      } else {
        result = {
          outcome: OUTCOME.ok,
          detail: `Bot QQ=${envelope.data.user_id}`,
          bot: { uin: String(envelope.data.user_id), nickname: String(envelope.data.nickname ?? '') },
          hop: 'http',
        };
      }
    } catch (error) {
      result = { outcome: OUTCOME.unreachable, detail: `HTTP 也不通：${String(error?.message ?? error).slice(0, 100)}`, hop: 'http' };
    }
  }

  if (result.outcome !== OUTCOME.ok) {
    printOutcome(result.outcome, result.detail);
    return 1;
  }

  const bot = result.bot;
  if (opts.account && String(opts.account) !== bot.uin) {
    printOutcome(OUTCOME.accountMismatch, `端点=${bot.uin}，--account=${opts.account}`);
    return 1;
  }

  const envPath = opts.root ? join(opts.root, 'config', 'companion.env') : '';
  const endpointsPath = opts.root ? join(opts.root, 'config', 'endpoints.json') : '';
  const previous = envPath ? readEnvFile(envPath) : {};
  const previousUin = previous.DSH_COMPANION_BOT_UIN;
  if (previousUin !== undefined && previousUin !== bot.uin && !opts.force) {
    printOutcome(OUTCOME.bindingConflict, `已绑定 QQ=${previousUin}，本次=${bot.uin}`);
    return 1;
  }

  const tokenRef = opts.writeToken && opts.token ? `inline:${opts.token}` : 'credential:QQ_ENDPOINT_TOKEN';
  const envText = buildEnv({ endpoint: opts.endpoint, http: opts.http, bot, tokenRef });
  if (opts.writeToken && opts.token) {
    // 只有显式要求时才写明文；提醒权限收紧
    console.log('\n⚠ 已按 --write-token 把 token 写入 env：请立刻 `chmod 600` 并确认该目录不被备份外泄');
  }

  if (opts.dryRun) {
    printOutcome(OUTCOME.ok, `${result.detail}（dry-run：未写文件）`);
    console.log('\n将写入（预览）：');
    console.log(`  ${envPath || '<root>/config/companion.env'}`);
    console.log(`  ${endpointsPath || '<root>/config/endpoints.json'}`);
    console.log(envText.replace(/^/gm, '    ').trimEnd());
    return 0;
  }

  if (opts.root) mkdirSync(join(opts.root, 'config'), { recursive: true });
  writeFileSync(envPath, envText, 'utf8');

  const entry = buildEndpointEntry({ endpoint: opts.endpoint, http: opts.http, bot });
  const existing = existsSync(endpointsPath) ? readFileSync(endpointsPath, 'utf8') : '';
  const merged = mergeEndpoints(existing, entry);
  if (!merged.ok) {
    printOutcome(OUTCOME.bindingConflict, merged.reason);
    return 1;
  }
  writeFileSync(endpointsPath, merged.text, 'utf8');

  printOutcome(OUTCOME.ok, `${result.detail}（已写入 ${envPath} 与 ${endpointsPath}）`);

  // 读回校验：证明"写完的配置真的有人能读"（否则 env 只是一份没人解析的文件）
  try {
    const { readCompanionEnvFile, toEndpointRegistration } = await import('../src/channels/onebot11/companion-env.ts');
    const parsed = readCompanionEnvFile(envPath);
    if (parsed.ok) {
      const registration = toEndpointRegistration(parsed.value);
      console.log(`\n读回校验：endpoint=${registration.endpointId} · bot=${registration.botAccountId} · target=${registration.target} · mode=${registration.connectionMode}`);
    } else {
      console.log(`\n读回校验失败：${parsed.error.message}`);
    }
  } catch (error) {
    console.log(`\n读回校验跳过（读取器不可用）：${String(error?.message ?? error).slice(0, 100)}`);
  }
  console.log('\n下一步：');
  console.log('  1. 重启 DSH 服务（或该 profile 的进程）让端点配置生效');
  console.log('  2. 自检：node scripts/probe-onebot.mjs --http <http url> --ws ' + opts.endpoint + ' --token <TOKEN> --self-id ' + bot.uin);
  console.log('  3. 发一条测试消息：在 QQ 里私聊 Bot，或按 docs/channel-acceptance-runbook.md §2 第 2 段做');
  return 0;
}

/* ── 自测：三种失败场景（假端点，不联网、不写盘） ───────────────────────── */

async function runSelftest() {
  const { createWsOutServer, createToken } = await import('../src/channels/onebot11/transport/transport.ts');
  const servers = [];
  const start = async (respond, token = 'selftest-token') => {
    const server = await createWsOutServer({
      host: '127.0.0.1',
      port: 0,
      token: createToken(token),
      onRawFrame: (raw, connectionId) => {
        if (!raw.includes('get_login_info')) return;
        server.sendTo(connectionId, JSON.stringify(respond()));
      },
    });
    servers.push(server);
    return server;
  };

  const placeholder = await start(() => ({ status: 'ok', retcode: 0, data: {} }));
  // 这两个端点**不校验 token**（空 token），以便区分"信封层失败"与"握手层失败"：
  // 真实 NapCat 对错 token 是在握手阶段拒绝的（表现为 unreachable），不是回 retcode。
  const authFail = await start(() => ({ status: 'failed', retcode: 1403, data: null, message: 'invalid access token' }), '');
  const notOneBot = await start(() => ({ hello: 'world' }), '');

  const cases = [
    ['连不上（端口无服务）', { endpoint: 'ws://127.0.0.1:39999', token: 'x', timeoutMs: 3000 }],
    ['信封层鉴权失败（retcode 1403）', { endpoint: `ws://127.0.0.1:${authFail.port}`, token: 'bad', timeoutMs: 3000 }],
    ['占位接口（retcode=0 但 data 空）', { endpoint: `ws://127.0.0.1:${placeholder.port}`, token: 'selftest-token', timeoutMs: 3000 }],
    ['端点类型不对（回的不是 OneBot 信封）', { endpoint: `ws://127.0.0.1:${notOneBot.port}`, token: 'x', timeoutMs: 3000 }],
  ];

  for (const [label, input] of cases) {
    const result = await probeEndpoint(input);
    console.log(`\n── 场景：${label}`);
    printOutcome(result.outcome, result.detail);
  }

  for (const server of servers) await server.close();
  console.log('\n（自测结束：以上四种分类应互不相同）');
  return 0;
}

const opts = parseArgs(process.argv);
if (opts.help) {
  printHelp();
  process.exitCode = 0;
} else if (opts.selftest) {
  runSelftest()
    .then((code) => { process.exitCode = code; })
    .catch((error) => { console.error('自测失败：', error); process.exitCode = 1; });
} else {
  runMain(opts)
    .then((code) => { process.exitCode = code; })
    .catch((error) => { console.error('connect-qq 自身出错：', error); process.exitCode = 1; });
}
