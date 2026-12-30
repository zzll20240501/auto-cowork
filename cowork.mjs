#!/usr/bin/env node
/**
 * kimi engine（auto-cowork 技能自带）
 * 版本：2026-12-10-r35
 *
 * 相对 r1 的变更（向后兼容）：
 *   1. --strict-chars  输入超限直接失败（退出 2），而不是静默截断——审查包被截断等于审错对象。
 *   2. --out 改为原子写（先写临时文件再改名），失败时自动兜底到 <out>.fallback.txt 或 stdout，
 *      不让已经付费拿到的回答因为写盘失败而丢掉。
 *   3. 429/5xx/网络错误自动退避 2 秒重试一次（401/402/400 不重试）。
 *   4. 发请求前在 stderr 打一行预估值（字符数、估算输入 token、max_tokens），方便先看清成本。
 *   5. 调用前后各查一次账户余额（免费接口，不计 token），算出本次消耗；--no-balance 可关闭。
 *      余额查询失败只告警，绝不影响正式调用。
 *   6. 按 token 与价目表给出「估算消耗」（实时），余额差给出「实扣」（结算滞后，常显示 0）；
 *      --balance-only 可随时单独查余额来事后复核，价目可用 prices.json 覆盖。
 *   7. 默认流式接收（--no-stream 可关）：超时或撞顶时把已生成正文保住，标记为"部分产出·未完成"，退出码 4。
 *      撞顶（finish=length）也走这条路径，不再把截断的正文当成功交付。
 *   8. --effort low|high|max 透传 reasoning_effort：推理 token 占成本 95% 以上，这是最大的省钱旋钮。
 *   9. --timeout 默认 1200 秒；超时可能已计费，所以超时不自动重试。
 *
 * 其余参数、退出码语义与 r1 完全一致。
 *
 * 用法：
 *   node cowork.mjs --file <path> [--file <path> ...] --ask "<任务>"
 *
 * 选项：
 *   --base-url <url> 端点基址，默认 https://api.moonshot.cn/v1（也可用 KIMI_ENDPOINT 直接给完整 URL）
 *                    换别家：--base-url https://api.deepseek.com/v1 --model deepseek-chat，并在价目表补单价
 *   --model <id>     模型，默认 kimi-k3.2-flash（也可用 KIMI_MODEL 覆盖）
 *   --system <text>  系统提示词
 *   --max-tokens <n> 输出上限，默认 16000（天花板不是购买量，用不掉不收费；给低了只会撞顶全损）
 *   --timeout <sec>  单次请求超时秒数，默认 1200；超时可能已经计费，所以超时后不自动重试
 *   --effort <lvl>   推理强度 low|high|max（K3.1 Pro 官方字段 reasoning_effort）；省钱主要靠它
 *   --max-chars <n>  输入字符总上限，默认 120000
 *   --strict-chars   超限直接失败，不截断
 *   --dry-run        只组装并估算成本，不发请求（用来先看这次调用多贵）
 *   --out <path>     把回答以 UTF-8 写入该文件
 *   --stdin          任务正文从 stdin 读取
 *   --allow-secrets  不拒绝疑似凭据文件（默认拒绝）
 *
 * 退出码：0 成功 / 2 参数或输入错误 / 3 缺少密钥 / 4 API 或网络错误
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync, statSync, readdirSync, utimesSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url));
const ENGINE_VERSION = '2026-12-10-r35';

// 档位是唯一事实来源：文档只引用档位名，不自带数字，避免两处漂移。
// r31：review 档 effort 由 low 改为 high —— 复核要是"第二意见"，最低思考档位与这个定位冲突。
// r32（用户 2026-12-11 决定）：
//   ① 所有档位 effort 一律 high —— 省这点钱换低质量第二意见不划算；
//   ② max-tokens 全档翻倍。已实测 API 接受 48000/64000/96000/128000（均 HTTP 200）；
//      额度是天花板不是购买量，给足不会多花钱，给小只会"撞顶 + 空正文 + 照付"。
//   ③ 超时同步上调：high 档推理更久，沿用旧超时会把"慢"误判成"卡"。
// r33：档位补上**包体硬上限** maxChars —— 此前 SKILL.md 写着"轻审≤2000字符"，
//      但引擎只认全局 --max-chars，等于档位名不约束输入体积，与 PROTOCOL 规则 P3
//      （体积硬上限，超限拒绝发送而非截断）不符。现在超限直接拒绝；确需超限用
//      --allow-oversize 显式豁免（fail-closed：默认不给，要就得自己说）。
// r35（2026-12-30）：默认模型 K3.1 Pro → K3.2 Flash。
//   同日实测：/models 已列出 kimi-k3.2-flash；reasoning_effort=high 返回 200；
//   max_tokens 32k/64k/96k/128k 均 200。单价 ¥2 / ¥8 / 缓存命中 ¥0.04 每百万 token
//   （官方 2026-12-22 发布时公布）。思考强度不动：全档仍为 high（官方也推荐日常用 High）。
const TIERS = {
  light:  { effort: 'high', maxTokens: 32000,  timeout: 900,  maxChars: 2000 },
  normal: { effort: 'high', maxTokens: 64000,  timeout: 1200, maxChars: 6000 },
  heavy:  { effort: 'high', maxTokens: 96000,  timeout: 2400, maxChars: 12000 },
  review: { effort: 'high', maxTokens: 16000,  timeout: 1200, maxChars: 20000 },
};

// --- provider 无关：端点与模型都可以被换掉 ---------------------------------
// 优先级：命令行 > 环境变量 > 内置默认。内置默认只是"开箱即用"，不是绑定。
const DEFAULT_BASE_URL = 'https://api.moonshot.cn/v1';
const MODEL_FROM_ENV = (process.env.KIMI_MODEL || process.env.COWORK_MODEL || '').trim();
const DEFAULT_MODEL = MODEL_FROM_ENV || 'kimi-k3.2-flash';
let ENDPOINT = process.env.KIMI_ENDPOINT || (DEFAULT_BASE_URL + '/chat/completions');
let PROVIDER_HOST = (() => { try { return new URL(ENDPOINT).host; } catch { return ''; } })();
// 余额接口是 Moonshot 专有的；换到别家时自动跳过，而不是拿错端点去问
const BALANCE_URLS = { 'api.moonshot.cn': 'https://api.moonshot.cn/v1/users/me/balance' };

function setBaseUrl(base) {
  if (!base) return;
  if (!/^https?:\/\//i.test(base)) fail(2, '--base-url 必须以 http:// 或 https:// 开头：' + base);
  const trimmed = base.replace(/\/+$/, '');
  ENDPOINT = /\/chat\/completions$/.test(trimmed) ? trimmed : trimmed + '/chat/completions';
  try { PROVIDER_HOST = new URL(ENDPOINT).host; } catch { PROVIDER_HOST = ''; }
}
const SECRET_HINTS = /(\.secrets?[\\/]|credentials|id_rsa|id_ed25519|\.env(\.|$)|\.pem$|\.key$|\.pfx$)/i;
const RETRY_CODES = new Set([429, 500, 502, 503, 504]);

// 价目只从同目录 prices.json 读取（单位：元 / 1M tokens）。代码里不内置副本。
// 缓存写入（K3 系列按 TTL 单独计费）无法从 usage 里区分，估算里按普通输入价计。

function fail(code, msg) {
  process.stderr.write('[kimi] ' + msg + '\n');
  process.exit(code);
}

function log(msg) {
  process.stderr.write('[kimi] ' + msg + '\n');
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseArgs(argv) {
  const out = { files: [], model: DEFAULT_MODEL, maxChars: 120000, allowSecrets: false, stdin: false, strictChars: false, stream: true, kind: 'independent' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => { const v = argv[++i]; if (v === undefined) fail(2, a + ' 缺少取值'); return v; };
    switch (a) {
      case '--file': out.files.push(next()); break;
      case '--ask': out.ask = next(); break;
      case '--model': out.model = next(); out.modelExplicit = true; break;
      case '--base-url': out.baseUrl = next(); break;
      case '--provider': out.provider = next(); break;
      case '--allow-unverified': out.allowUnverified = true; break;
      case '--allow-unknown-cost': out.allowUnknownCost = true; break;
      case '--list-providers': out.listProviders = true; break;
      case '--system': out.system = next(); break;
      case '--max-tokens': out.maxTokens = Number(next()); break;
      case '--timeout': out.timeout = Number(next()); break;
      case '--tier': out.tier = next(); break;
      case '--cache-ttl': {
        const v = next();
        if (!['5m', '1h'].includes(v)) fail(2, '--cache-ttl 只能是 5m / 1h（省略则由服务端默认 5m）');
        out.cacheTtl = v;
        break;
      }
      case '--session': out.session = next(); break;
      case '--session-report': out.sessionReport = next(); break;
      case '--require-deliverables': out.requireDeliverables = true; break;
      case '--ack-stranded': out.ackStranded = true; break;
      case '--session-list': out.sessionList = next(); break;
      case '--allow-freeform': out.allowFreeform = true; break;
      case '--no-session': out.noSession = true; break;
      case '--draft-hash': out.draftHash = next(); break;
      case '--max-spend': {
        const v = Number(next());
        if (!Number.isFinite(v) || v <= 0) fail(2, '--max-spend 必须是正数（单位：元），收到的是非法值');
        out.maxSpend = v;
        break;
      }
      case '--kind': {
        const v = next();
        if (!['independent', 'review'].includes(v)) fail(2, '--kind 只能是 independent / review');
        out.kind = v;
        break;
      }
      case '--trigger': out.trigger = next(); break;
      case '--effort': {
        const v = next();
        if (!['low', 'high', 'max'].includes(v)) fail(2, '--effort 只能是 low / high / max');
        out.effort = v;
        break;
      }
      case '--max-chars': out.maxChars = Number(next()); break;
      case '--out': out.out = next(); break;
      case '--stdin': out.stdin = true; break;
      case '--strict-chars': out.strictChars = true; break;
      case '--stream': out.stream = true; break;
      case '--no-stream': out.stream = false; break;
      case '--dry-run': out.dryRun = true; break;
      case '--no-balance': out.noBalance = true; break;
      case '--balance-only': out.balanceOnly = true; break;
      case '--allow-secrets': out.allowSecrets = true; break;
      case '--allow-oversize': out.allowOversize = true; break;
      case '--version':
        out.version = true;
        break;
      case '-h': case '--help':
        process.stdout.write('node cowork.mjs --file <path> --ask "<task>" --session <state.json> [--tier light|normal|heavy|review]\n'
          + '             [--kind independent|review] [--trigger "<理由>"] [--draft-hash <sha256>] [--max-spend <元>]\n'
          + '             [--out path] [--strict-chars] [--dry-run] [--no-balance] [--no-stream] [--timeout sec]\n'
          + '             [--effort low|high|max] [--max-tokens n] [--max-chars n] [--allow-oversize]\n'
          + '             [--no-session]（仅一次性分析用；档位自带包体上限，超限默认拒绝）\n'
          + 'node cowork.mjs --version        # 版本与自身 SHA256\n'
          + 'node cowork.mjs --balance-only   # 只查当前余额\n');
        process.exit(0);
      default: fail(2, '未知参数 ' + a);
    }
  }
  // r34：不写 --tier 时按包体自动定档。档位现在主要就是"包多大"的分级，
  // 让调用方手算体积既容易估错，也会被"干脆不写档位"绕过包体闸门（fail-open）。
  // kind=review 固定走 review 档（它装的是首轮原文＋争议点，体积规则不同）。
  const noTierNeeded = out.version || out.help || out.balanceOnly || out.listProviders
    || out.sessionReport || out.sessionList;
  if (!out.tier && !noTierNeeded && out.files && out.files.length) {
    let total = 0;
    for (const f of out.files) {
      try { total += readFileSync(resolve(f), 'utf8').length; } catch { /* 读不到交给 buildUserMessage 报 */ }
    }
    if (out.kind === 'review') {
      out.tier = 'review';
      out.tierAuto = total;
    } else {
      const order = ['light', 'normal', 'heavy'];
      const pick = order.find((n) => total <= TIERS[n].maxChars);
      if (pick) {
        out.tier = pick;
        out.tierAuto = total;
      } else if (out.allowOversize) {
        out.tier = 'heavy';
        out.tierAuto = total;
      } else {
        fail(2, '输入共 ' + total + ' 字符，超过最大档位 heavy 的 ' + TIERS.heavy.maxChars
          + ' 字符上限。请压缩审查包，或显式加 --allow-oversize。');
      }
    }
  }
  if (out.tier) {
    const t = TIERS[out.tier];
    if (!t) fail(2, '--tier 只能是 ' + Object.keys(TIERS).join(' / '));
    if (out.maxTokens === undefined) out.maxTokens = t.maxTokens;
    if (out.timeout === undefined) out.timeout = t.timeout;
    if (out.effort === undefined) out.effort = t.effort;
  }
  if (out.maxTokens === undefined) out.maxTokens = 16000;
  if (out.timeout === undefined) out.timeout = 1200;
  if (out.noSession && !out.dryRun) {
    fail(2, '--no-session 只能和 --dry-run 一起用于离线预览；任何会发请求的调用都必须带 --session（否则次数、参数、花费三类闸门全部失效）');
  }
  return out;
}

function canonicalPath(p) {
  const abs = resolve(p);
  try { return realpathSync.native ? realpathSync.native(abs) : realpathSync(abs); } catch { return abs; }
}

// --out 与 --file / --session 指向同一对象时，答案会覆盖输入或记账。
// 用 realpath 规范化（解符号链接、统一大小写），比字符串比较可靠；
// 已知不足：硬链接无法通过路径识别，属显式边界。
function checkPathConflicts(opts) {
  if (!opts.out) return;
  const outReal = canonicalPath(opts.out);
  const targets = [];
  for (const f of opts.files) targets.push(['--file', f]);
  if (opts.session) targets.push(['--session', opts.session]);
  for (const [label, p] of targets) {
    if (canonicalPath(p) === outReal) {
      fail(2, '--out 与 ' + label + ' 指向同一个文件：' + p
        + '。答案会覆盖任务包/状态文件，拒绝执行；换个输出路径');
    }
  }
  if (opts.session && canonicalPath(opts.session + '.lock') === outReal) {
    fail(2, '--out 指向锁文件：' + opts.out + '，拒绝执行');
  }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function selfSha256() {
  try { return createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'); }
  catch { return 'unavailable'; }
}

const SESSION_SCHEMA = 2;

function readSession(p, lenient = false) {
  if (!existsSync(p)) return null; // 全新激活
  let raw;
  try {
    raw = readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (lenient) return null;
    fail(2, '状态文件存在但读不出来，拒绝执行（避免计数器被静默重置）：' + p + ' / ' + e.message);
  }
  let s;
  try {
    s = JSON.parse(raw);
  } catch (e) {
    if (lenient) return null;
    fail(2, '状态文件损坏，拒绝执行（避免计数器被静默重置）：' + p + ' / ' + e.message
      + '。确认可丢弃后手动删除该文件，再重新开始');
  }
  if (s.schema !== SESSION_SCHEMA) {
    const msg = '状态文件结构版本不兼容（schema=' + (s.schema === undefined ? '缺失' : s.schema)
      + '，本引擎需要 ' + SESSION_SCHEMA + '）：' + p
      + '。旧结构无法安全解释，请删掉它重新开始，不要手工改版本号';
    if (lenient) return s;
    fail(2, msg);
  }
  // 版本对上不等于结构可信：必需字段缺失时同样拒绝，不允许崩栈后带着残缺状态继续跑
  const shapeProblems = [];
  if (!Array.isArray(s.calls)) shapeProblems.push('calls 不是数组');
  if (!s.first_pack || typeof s.first_pack.path !== 'string' || typeof s.first_pack.length !== 'number') {
    shapeProblems.push('first_pack 缺 path/length');
  }
  if (shapeProblems.length > 0) {
    const msg = '状态文件结构不完整（' + shapeProblems.join('；') + '）：' + p
      + '。它在写入时可能被截断，请删掉后重新开始';
    if (lenient) return null;
    fail(2, msg);
  }
  if (s.balance_before !== undefined && s.balance_before !== null && !Number.isFinite(s.balance_before)) {
    s.balance_before = null;
  }
  if (!Number.isFinite(Number(s.spent_est))) s.spent_est = 0;
  // 上次在"已发出请求、尚未记账"时崩掉：那条记录按失败尝试处理，避免重试把它当没发生过
  const stranded = s.calls.filter((c) => c.status === 'sending');
  if (stranded.length > 0 && !lenient) {
    for (const c of stranded) {
      c.status = 'attempt_failed';
      c.reason = 'crashed_while_sending';
      c.note = '上次运行在请求发出后、记账前退出，可能已经扣费、也可能已经在服务端执行';
    }
    s._stranded = stranded.length;
    log('发现 ' + stranded.length + ' 条"已发出未记账"的记录，已按失败尝试计入（可能已扣费）：' + p);
  }
  return s;
}

function writeSession(p, st) {
  const tmp = p + '.tmp-' + process.pid;
  try {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(tmp, JSON.stringify(st, null, 2), 'utf8');
    renameSync(tmp, p); // 原子替换：读方永远看不到半截 JSON
    return true;
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* 临时文件可能没写出来 */ }
    log('状态文件写入失败（降级为警告，不阻断本次调用）：' + e.message);
    return false;
  }
}

const LOCK_STALE_MS = 30 * 60 * 1000; // 配合心跳：持有者每 30 秒刷新 mtime
const LOCK_HEARTBEAT_MS = 30 * 1000;

function readLockPid(lp) {
  try { return Number(readFileSync(lp, 'utf8').trim()); } catch { return NaN; }
}

// 判活只作"可以回收死锁"的辅助证据，不作互斥证明：
// EPERM 说明进程存在只是没权限；PID 复用可能把死进程当活的（保守方向，只会多等）。
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function reclaimStaleLock(lp, why) {
  const tmp = lp + '.stale-' + process.pid;
  try {
    renameSync(lp, tmp); // 谁 rename 成功谁才有回收权，避免两个进程同时判定过期后双双持锁
  } catch {
    return false;
  }
  try { unlinkSync(tmp); } catch { /* 忽略 */ }
  log('回收陈旧锁（' + why + '）：' + lp);
  return true;
}

function acquireLock(sessionPath) {
  const lp = sessionPath + '.lock';
  try {
    mkdirSync(dirname(sessionPath), { recursive: true });
  } catch (e) {
    return { ok: false, msg: '状态文件所在目录无法创建：' + dirname(sessionPath) + ' / ' + e.message };
  }
  const take = () => {
    writeFileSync(lp, String(process.pid), { encoding: 'utf8', flag: 'wx' });
    const clear = () => { try { unlinkSync(lp); } catch { /* 已释放 */ } };
    const hb = setInterval(() => {
      try { const now = new Date(); utimesSync(lp, now, now); } catch { /* 已被清理 */ }
    }, LOCK_HEARTBEAT_MS);
    if (typeof hb.unref === 'function') hb.unref();
    process.on('exit', () => { clearInterval(hb); clear(); });
    // 可捕获的退出（Ctrl+C、服务停止）也清理，缩短下次阻塞时间；强杀/断电拦不住，靠上面的 pid/时效判定兜底
    process.once('SIGINT', () => { clearInterval(hb); clear(); log('收到 SIGINT，已释放锁'); process.exit(130); });
    process.once('SIGTERM', () => { clearInterval(hb); clear(); log('收到 SIGTERM，已释放锁'); process.exit(143); });
  };
  try {
    take();
    return { ok: true };
  } catch (e) {
    if (e.code !== 'EEXIST') {
      return { ok: false, msg: '锁文件创建失败：' + lp + ' / ' + e.message };
    }
    const holder = readLockPid(lp);
    if (Number.isInteger(holder) && holder > 0 && !pidAlive(holder)) {
      if (reclaimStaleLock(lp, '持有者进程 ' + holder + ' 已不存在') ) {
        try { take(); return { ok: true }; } catch { return { ok: false, msg: '回收后重新抢锁失败：' + lp }; }
      }
    }
    let age = 0;
    try { age = Date.now() - statSync(lp).mtimeMs; } catch { /* 锁刚消失 */ }
    if (age > LOCK_STALE_MS) {
      if (reclaimStaleLock(lp, '超过 ' + Math.round(LOCK_STALE_MS / 60000) + ' 分钟未续租')) {
        try { take(); return { ok: true }; } catch { return { ok: false, msg: '回收后重新抢锁失败：' + lp }; }
      }
    }
    return { ok: false, msg: '状态文件正被另一个进程占用（锁：' + lp + '，持有者 PID ' + (Number.isInteger(holder) ? holder : '未知') + '）。并发会互相覆盖计数，拒绝执行' };
  }
}

// --- provider 注册表：一份文件记多个服务商的端点/模型/密钥位置，不存密钥本身 -----
// 查找顺序：COWORK_KEY_<ALIAS> 环境变量 > 该 provider 的 keyFile > 默认 Kimi 密钥
let ACTIVE_PROVIDER = 'kimi';
let ACTIVE_PROFILE = null;
let UNVERIFIED_PROVIDER = null;
let MODEL_SOURCE = MODEL_FROM_ENV ? 'env KIMI_MODEL/COWORK_MODEL' : 'built-in';

function loadProviders() {
  const f = join(HERE, 'providers.json');
  try {
    if (!existsSync(f)) return {};
    const j = JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) {
    log('providers.json 解析失败，按"只有默认服务商"处理：' + e.message);
    return {};
  }
}

function applyProvider(alias, opts) {
  const providers = loadProviders();
  const name = String(alias || '').trim().toLowerCase();
  if (!name) return;
  const p = providers[name];
  if (!p) {
    const known = Object.keys(providers);
    fail(2, '未知 provider：' + alias + (known.length ? '（可用：' + known.join(', ') + '）' : '（providers.json 不存在或为空）'));
  }
  ACTIVE_PROVIDER = name;
  ACTIVE_PROFILE = p;
  const api = (p.api || 'openai').toLowerCase();
  if (api !== 'openai') {
    fail(2, 'provider ' + name + ' 不是 OpenAI 兼容协议（api=' + api + '），本引擎不能直连。'
      + (p.note ? '说明：' + p.note : '') + ' 需要先写适配层，或者换成该服务商的 OpenAI 兼容端点。');
  }
  if (p.verified === false) {
    UNVERIFIED_PROVIDER = name;
    log('注意：provider ' + name + ' 的端点与模型名尚未在本机实测；首次调用请先小额试（如 --max-spend 0.1 --max-tokens 2000）');
  }
  if (p.baseUrl) setBaseUrl(p.baseUrl);
  // 模型优先级：--model（命令行）> COWORK_MODEL_<别名> > providers.json 的 model > 内置默认
  const envModel = process.env['COWORK_MODEL_' + name.toUpperCase()];
  if (opts.modelExplicit) {
    MODEL_SOURCE = '--model';
  } else if (envModel && envModel.trim()) {
    opts.model = envModel.trim();
    MODEL_SOURCE = 'env COWORK_MODEL_' + name.toUpperCase();
  } else if (p.model) {
    opts.model = p.model;
    MODEL_SOURCE = 'providers.json';
  }
  const known = Array.isArray(p.models) ? p.models : null;
  if (known && known.length > 0 && !known.includes(opts.model)) {
    log('注意：模型 ' + opts.model + ' 不在本机为该 provider 登记的列表里（列表可能过期，也可能是新模型）：'
      + known.join(', ') + '。确认无误可继续，配错会得到 400/404');
  }
  if (p.maxTokens) opts.maxTokens = Math.min(opts.maxTokens, p.maxTokens);
}

function readKey() {
  const env = (process.env.KIMI_API_KEY || process.env.MOONSHOT_API_KEY || '').trim();
  const aliasEnv = process.env['COWORK_KEY_' + ACTIVE_PROVIDER.toUpperCase()];
  if (aliasEnv && aliasEnv.trim()) return aliasEnv.trim();
  const candidates = [];
  if (ACTIVE_PROFILE && ACTIVE_PROFILE.keyFile) {
    candidates.push(ACTIVE_PROFILE.keyFile.replace(/^~(?=[\\/]|$)/, homedir()));
  }
  if (ACTIVE_PROVIDER === 'kimi') {
    candidates.push(join(homedir(), '.dsh', 'secrets', 'kimi.key'));
    if (env) return env;
  }
  for (const p of candidates) {
    try {
      if (existsSync(p)) {
        const k = readFileSync(p, 'utf8').trim();
        if (k) return k;
      }
    } catch { /* 读不到就试下一个 */ }
  }
  return env;
}

function readStdin() {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

function buildUserMessage(opts) {
  const parts = [];
  let budget = opts.maxChars;
  let dropped = 0;
  // 档位硬上限（规则 P3）：超限拒绝发送，不截断。--allow-oversize 是唯一的显式豁免。
  let tierBudget = Infinity;
  if (opts.tier && TIERS[opts.tier] && TIERS[opts.tier].maxChars) {
    tierBudget = opts.allowOversize ? Infinity : TIERS[opts.tier].maxChars;
  }
  let tierUsed = 0;
  opts.files.forEach((f, idx) => {
    const abs = resolve(f);
    if (!existsSync(abs)) fail(2, '文件不存在：' + abs);
    if (!opts.allowSecrets && SECRET_HINTS.test(abs)) {
      fail(2, '拒绝发送疑似凭据文件：' + abs + '（确需发送请加 --allow-secrets，但要先想清楚）');
    }
    const raw = (() => {
      try { return readFileSync(abs); }
      catch (e) { fail(2, '无法读取输入文件：' + abs + ' / ' + e.message + '（目录、无权限或已被占用都会这样）'); }
    })();
    if (raw.includes(0)) fail(2, '不支持二进制文件：' + abs + '（先转成文本）');
    let text = raw.toString('utf8');
    tierUsed += text.length;
    if (tierUsed > tierBudget) {
      fail(2, '档位超限：--tier ' + opts.tier + ' 的包体上限是 ' + TIERS[opts.tier].maxChars
        + ' 字符，本次输入共 ' + tierUsed + ' 字符（' + abs + '）。'
        + '请改用更大的档位，或先把包压小；确需超限请显式加 --allow-oversize。');
    }
    if (text.length > budget) {
      if (opts.strictChars) {
        fail(2, '输入超限：' + abs + ' 有 ' + text.length + ' 字符，本轮剩余预算 ' + budget
          + ' 字符（--max-chars ' + opts.maxChars + '）。压小审查包，不要靠截断。');
      }
      dropped += text.length - budget;
      text = text.slice(0, Math.max(budget, 0));
    }
    budget = Math.max(budget - text.length, 0);
    parts.push('=== FILE ' + (idx + 1) + ': ' + abs + ' ===\n' + text + '\n=== END FILE ' + (idx + 1) + ' ===');
  });
  if (dropped > 0) {
    log('输入超限，已截断 ' + dropped + ' 字符（用 --max-chars 调整）');
  }
  if (opts.ask) parts.push('=== TASK ===\n' + opts.ask);
  return parts.join('\n\n');
}

function writeOut(target, content) {
  try { mkdirSync(dirname(target), { recursive: true }); } catch { /* 目录不可建时交给下面的写失败分支处理 */ }
  const tmp = target + '.tmp-' + process.pid;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, target);
    return { ok: true, path: target };
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* 临时文件可能根本没写出来 */ }
    const fallback = target + '.fallback.txt';
    try {
      writeFileSync(fallback, content, 'utf8');
      return { ok: false, path: fallback, err: e.message };
    } catch (e2) {
      return { ok: false, path: null, err: e.message + ' / ' + e2.message };
    }
  }
}

async function fetchBalance(key) {
  const url = BALANCE_URLS[PROVIDER_HOST];
  if (!url) return null; // 非 Moonshot 端点没有已知的余额接口，安静跳过，不猜
  try {
    const res = await fetch(url, {
      headers: { Authorization: 'Bearer ' + key },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) { log('余额查询 HTTP ' + res.status + '（不影响本次调用）'); return null; }
    const data = await res.json();
    const d = (data && data.data) || {};
    if (typeof d.available_balance !== 'number') { log('余额查询返回结构异常（不影响本次调用）'); return null; }
    return { available: d.available_balance, cash: d.cash_balance, voucher: d.voucher_balance };
  } catch (e) {
    log('余额查询失败（不影响本次调用）：' + e.message);
    return null;
  }
}

function balanceLine(tag, b) {
  return '余额·' + tag + ' 可用=' + b.available.toFixed(6)
    + ' 现金=' + Number(b.cash || 0).toFixed(6)
    + ' 赠金=' + Number(b.voucher || 0).toFixed(6)
    + (b.available < 0.5 ? '  ⚠ 余额不足 0.5 元' : '');
}

// 价目的唯一来源是同目录的 prices.json；代码里不再内置一份，避免两处漂移。
const PRICE_MAX_AGE_DAYS = 90;
let PRICE_CACHE = null;

function loadPrices() {
  if (PRICE_CACHE) return PRICE_CACHE;
  const candidates = [join(HERE, 'prices.json'), join(HERE, 'prices.json')];
  const f = candidates.find((c) => existsSync(c)) || candidates[0];
  try {
    if (existsSync(f)) {
      const j = JSON.parse(readFileSync(f, 'utf8').replace(/^\uFEFF/, ''));
      if (j && typeof j === 'object') {
        const checked = j._meta && j._meta.checked;
        if (checked) {
          const ageDays = (Date.now() - Date.parse(checked)) / 86400000;
          if (Number.isFinite(ageDays) && ageDays > PRICE_MAX_AGE_DAYS) {
            log('价目核对日期是 ' + checked + '，已过 ' + Math.round(ageDays) + ' 天（阈值 '
              + PRICE_MAX_AGE_DAYS + ' 天）：价格可能已变，估算仅供参照，请核对官方定价页');
          }
        }
        PRICE_CACHE = j;
        return PRICE_CACHE;
      }
    }
    log('价目文件缺失或为空，估算将显示"未知"：' + f);
  } catch (e) {
    log('价目文件读取失败，估算将显示"未知"：' + f + ' / ' + e.message);
  }
  PRICE_CACHE = {};
  return PRICE_CACHE;
}

// 用量字段不可信是常态：各家字段名不同、流式可能不带给、异常值可能冲减账本。
// 这里只做"能读出来且数值合理"的判断，读不出就返回 known=false，绝不默认成 0。
function readUsage(usage) {
  const u = usage && typeof usage === 'object' ? usage : {};
  const pick = (...names) => {
    for (const n of names) {
      const v = u[n];
      if (v === undefined || v === null) continue;
      return v;
    }
    return undefined;
  };
  const inRaw = pick('prompt_tokens', 'input_tokens', 'promptTokens');
  const outRaw = pick('completion_tokens', 'output_tokens', 'completionTokens');
  const cachedRaw = pick('cached_tokens', 'cache_hit_tokens', 'prompt_cache_hit_tokens')
    || (u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens)
    || 0;
  const bad = (v) => typeof v !== 'number' || !Number.isFinite(v) || v < 0 || !Number.isInteger(v);
  const problems = [];
  if (inRaw === undefined) problems.push('没有输入 token 字段（prompt_tokens / input_tokens 都没有）');
  else if (bad(inRaw)) problems.push('输入 token 非法值：' + JSON.stringify(inRaw));
  if (outRaw === undefined) problems.push('没有输出 token 字段（completion_tokens / output_tokens 都没有）');
  else if (bad(outRaw)) problems.push('输出 token 非法值：' + JSON.stringify(outRaw));
  if (problems.length > 0) return { known: false, problem: problems.join('；'), raw: u };
  const cached = bad(cachedRaw) ? 0 : Math.min(cachedRaw, inRaw);
  return { known: true, in: inRaw, out: outRaw, cached };
}

function estimateCost(model, usage) {
  const r = readUsage(usage);
  if (!r.known) return null; // 读不出用量 = 花费未知，不假装是 0
  const p = loadPrices()[model];
  if (!p) return null;
  const fresh = Math.max(r.in - r.cached, 0);
  const cost = (fresh * p.in + r.cached * p.cacheHit + r.out * p.out) / 1e6;
  return {
    cost,
    note: 'in ' + fresh + '×¥' + p.in + ' ＋ 缓存命中 ' + r.cached + '×¥' + p.cacheHit
      + ' ＋ out ' + r.out + '×¥' + p.out + '（每 MTok）',
  };
}

async function settle(key, before, noBalance) {
  if (noBalance) return;
  const after = await fetchBalance(key);
  if (!after) {
    if (before) log('余额·本次实扣=未知（调用后余额查询失败）');
    return;
  }
  log(balanceLine('后', after));
  if (!before) return;
  const spent = before.available - after.available;
  if (spent < 0) log('余额·本次实扣为净增 ' + Math.abs(spent).toFixed(6) + ' 元（期间可能有充值或退款）');
  else if (spent < 1e-6) log('余额·本次实扣=0.000000 元（结算延迟，以估算为准；稍后可用 --balance-only 复核）');
  else log('余额·本次实扣=' + spent.toFixed(6) + ' 元');
}

function isTimeout(e) {
  const parts = [e && e.message, e && e.cause && e.cause.message].filter(Boolean).join(' ');
  return /timeout|timed out|aborted/i.test(parts);
}

const STALE_DAYS = 7;

function listSessions(dir) {
  const abs = resolve(dir);
  if (!existsSync(abs)) fail(2, '目录不存在：' + abs);
  const files = readdirSync(abs).filter((f) => f.endsWith('.session.json')).sort();
  if (files.length === 0) {
    process.stdout.write('目录里没有 *.session.json：' + abs + '\n');
    return;
  }
  let open = 0;
  let closed = 0;
  let stale = 0;
  let bad = 0;
  const rows = [];
  for (const f of files) {
    const p = join(abs, f);
    let s = null;
    try {
      s = readSession(p, true);
    } catch {
      bad++;
      rows.push([f, '损坏', '—', '—', '—', '—']);
      continue;
    }
    if (!s) {
      bad++;
      rows.push([f, '空文件', '—', '—', '—', '—']);
      continue;
    }
    const done = (s.calls || []).filter((c) => c.status === 'completed').length;
    const attempts = (s.calls || []).length;
    const spent = Number(s.spent_est || 0).toFixed(4);
    const isClosed = !!s.closed_at;
    const isOldSchema = s.schema !== SESSION_SCHEMA;
    let mtime = '—';
    try { mtime = statSync(p).mtime.toISOString().slice(5, 16).replace('T', ' '); } catch { /* 忽略 */ }
    const days = (() => { try { return (Date.now() - statSync(p).mtimeMs) / 86400000; } catch { return 0; } })();
    const isStale = !isClosed && days > STALE_DAYS;
    if (isClosed) closed++; else open++;
    if (isStale) stale++;
    const statusText = isOldSchema
      ? '旧结构（schema=' + (s.schema === undefined ? '缺失' : s.schema) + '，需重建）'
      : (isClosed ? '已收口' : (isStale ? '陈旧未收口' : '未收口'));
    rows.push([f, done + '/' + attempts, spent + ' 元', statusText, mtime, s.pack || '—']);
  }
  process.stdout.write('状态文件清单：' + abs + '\n');
  process.stdout.write('  文件 | 完成/尝试 | 花费 | 状态 | 最后修改 | 任务包\n');
  for (const r of rows) process.stdout.write('  ' + r.join(' | ') + '\n');
  process.stdout.write('合计 ' + files.length + ' 个：未收口 ' + open + '，已收口 ' + closed
    + '，陈旧（>' + STALE_DAYS + ' 天未收口）' + stale + '，损坏 ' + bad + '\n');
  if (stale > 0) process.stdout.write('陈旧的可确认后删除；损坏的说明文件写坏了，删前先看 NOTES.md 里的 fail-closed 说明\n');
}

function floorCost(model, estInTokens) {
  const p = loadPrices()[model];
  if (!p || !(estInTokens > 0)) return null;
  return Number(((estInTokens * p.in) / 1e6).toFixed(6));
}

// 任务包模板的结构标记：中英各一套，命中 ≥3 个即视为"按模板写的"。
const PACK_MARKERS = [
  '任务目标', '已知背景', '限制条件', '请只返回', '需要重点检查的问题',
  'Objective', 'Background', 'Constraints', 'Return only', 'independent second analyst',
];
const PACK_MIN_MARKERS = 3;

function checkPackShape(text, allowFreeform) {
  const hits = PACK_MARKERS.filter((m) => text.includes(m));
  if (hits.length >= PACK_MIN_MARKERS) return { ok: true, hits };
  if (allowFreeform) {
    log('任务包只命中 ' + hits.length + ' 个模板标记，已按 --allow-freeform 放行');
    return { ok: true, hits };
  }
  fail(2, '任务包看起来不是模板结构（只命中 ' + hits.length + '/' + PACK_MIN_MARKERS + ' 个标记：'
    + (hits.join('、') || '无') + '）。逐字复制 SKILL.md 里的任务包模板；确实要自由格式请加 --allow-freeform');
}

function dryRunMoney(model, estInTokens, cap) {
  const p = loadPrices()[model];
  if (!p) return null;
  const inCost = (estInTokens * p.in) / 1e6;
  const lo = 600;
  const hi = Math.max(600, Math.min(cap, 4000));
  const loCost = (lo * p.out) / 1e6;
  const hiCost = (hi * p.out) / 1e6;
  return { inCost, loCost, hiCost, lo, hi };
}

async function postOnce(key, payload, timeoutMs) {
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  return { status: res.status, ok: res.ok, body };
}

/**
 * 流式请求：把 SSE 增量聚合成一个标准的 completions 响应体，供下游逻辑原样使用。
 * 超时/中断时保留已收到的正文，标 `_partial`，让调用方把"部分产出"落盘而不是整段丢弃。
 */
async function postStream(key, payload, timeoutMs) {
  const ac = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; ac.abort(new Error('timeout')); }, timeoutMs);
  let status = 0;
  let ok = false;
  let gotResponse = false;   // 是否已拿到 HTTP 响应（决定能否重试）
  let gotChunk = false;      // 是否已解析出任何 data 块
  let streamError = null;    // 200 里夹带的错误事件
  let text = '';
  let reasoning = '';
  let finish = null;
  let usage = null;
  let model = payload.model;
  let err = null;
  try {
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(Object.assign({}, payload, { stream: true, stream_options: { include_usage: true } })),
      signal: ac.signal,
    });
    status = res.status;
    ok = res.ok;
    gotResponse = true;
    if (ok) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line.startsWith('data:')) continue;
          const chunk = line.slice(5).trim();
          if (!chunk || chunk === '[DONE]') continue;
          let j;
          try { j = JSON.parse(chunk); } catch { continue; }
          gotChunk = true;
          if (j.error) {
            streamError = (j.error && (j.error.message || j.error.type)) || JSON.stringify(j.error);
            continue;
          }
          if (j.model) model = j.model;
          if (j.usage) usage = j.usage;
          const ch = j.choices && j.choices[0];
          if (!ch) continue;
          if (ch.finish_reason) finish = ch.finish_reason;
          const d = ch.delta || {};
          if (d.content) text += d.content;
          if (d.reasoning_content) reasoning += d.reasoning_content;
        }
      }
      try { await reader.cancel(); } catch { /* 已结束 */ }
    } else {
      return { status, ok: false, body: await res.text() };
    }
  } catch (e) {
    err = e;
  } finally {
    clearTimeout(timer);
  }

  // 判定顺序按"异常发生的阶段与类型"，而不是"有没有正文"：
  //  - 连响应都没拿到，且不是超时 → 网络层故障，抛出去交给主干重试
  //  - 自己超时 → 保留部分产出，不重试
  //  - 已建立响应后断流 / 服务端在流内报错 / 结束原因缺失 → 保留并如实说明
  if (!gotResponse && !timedOut) throw err || new Error('no response');
  if (streamError && !text.trim()) {
    const body = JSON.stringify({ _partial: true, _cause: 'stream_error', _err: streamError, choices: [{ message: { content: '' }, finish_reason: 'aborted' }], usage: usage || {} });
    return { status, ok: true, body };
  }
  const incomplete = finish === null;
  const cause = timedOut ? 'timeout' : (streamError ? 'stream_error' : (incomplete ? 'incomplete' : null));
  const partial = !!cause;
  const synthesized = {
    model,
    _partial: partial,
    _cause: cause,
    _gotChunk: gotChunk,
    _err: err ? String(err.message || err) : null,
    choices: [{ message: { content: text, reasoning_content: reasoning }, finish_reason: partial ? 'aborted' : finish }],
    usage: usage || {},
  };
  return { status: status || 200, ok: true, body: JSON.stringify(synthesized) };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.listProviders) {
    const providers = loadProviders();
    const names = Object.keys(providers).filter((n) => !n.startsWith('_'));
    if (names.length === 0) {
      process.stdout.write('providers.json 不存在或为空：当前只有内置默认（Moonshot）\n');
      return;
    }
    process.stdout.write('provider | 协议 | 已实测 | 端点 | 默认模型 | 密钥位置\n');
    for (const n of names) {
      const p = providers[n];
      process.stdout.write('  ' + n + ' | ' + (p.api || 'openai') + ' | ' + (p.verified === true ? 'yes' : 'no')
        + ' | ' + (p.baseUrl || '—') + ' | ' + (p.model || '—') + ' | ' + (p.keyFile || '—') + '\n');
      if (p.note) process.stdout.write('      └ ' + p.note + '\n');
    }
    return;
  }

  if (opts.provider) applyProvider(opts.provider, opts);
  if (!opts.provider && opts.modelExplicit) MODEL_SOURCE = '--model';
  if (opts.baseUrl) setBaseUrl(opts.baseUrl); // 显式 --base-url 覆盖 provider 的端点

  if (opts.version) {
    process.stdout.write('cowork.mjs ' + ENGINE_VERSION + ' sha256=' + selfSha256()
      + ' tiers=' + Object.keys(TIERS).join(',')
      + ' provider=' + ACTIVE_PROVIDER
      + ' model=' + opts.model
      + ' (from ' + MODEL_SOURCE + ')'
      + ' endpoint=' + ENDPOINT
      + (BALANCE_URLS[PROVIDER_HOST] ? '' : ' balance=unsupported') + '\n');
    return;
  }

  const key = readKey();
  if (!key) {
    fail(3, '没有可用密钥（provider=' + ACTIVE_PROVIDER + '）：设置 COWORK_KEY_'
      + ACTIVE_PROVIDER.toUpperCase() + ' 或 KIMI_API_KEY，'
      + '或把密钥写入 ' + ((ACTIVE_PROFILE && ACTIVE_PROFILE.keyFile) || join(homedir(), '.dsh', 'secrets', 'kimi.key')));
  }

  // 未实测的服务商只拦"真正要发请求"的路径；--version / --list-providers 这类自省不受影响
  if (UNVERIFIED_PROVIDER && !opts.allowUnverified) {
    fail(2, 'provider ' + UNVERIFIED_PROVIDER + ' 还没在本机实测过（providers.json 里 verified=false）：'
      + '先用 --allow-unverified 明确放行，或先跑一次小额实测再把 verified 改成 true');
  }

  // 没有单价的模型算不出花费，`--max-spend` 会静默失效（spent_est 恒 0）。
  // 宁可拒绝，也不留一个"看起来有保护"的洞；确有需要时用 --allow-unknown-cost 显式承担。
  if (!opts.allowUnknownCost && !opts.balanceOnly && !opts.sessionList && !opts.sessionReport
    && !loadPrices()[opts.model]) {
    fail(2, '模型 ' + opts.model + ' 没有登记单价（prices.json），算不出花费，预算闸门会失效：'
      + '先在 prices.json 补上该模型的单价，或加 --allow-unknown-cost 显式承担风险'
      + '（此时只剩"尝试次数上限 4"兜底）');
  }

  if (opts.sessionList) {
    listSessions(opts.sessionList);
    return;
  }

  if (opts.sessionReport) {
    const p = resolve(opts.sessionReport);
    const s = readSession(p);
    if (!s) fail(2, '状态文件不存在：' + p);
    const done = s.calls.filter((c) => c.status === 'completed');
    const inSum = s.calls.reduce((a, c) => a + (c.in || 0), 0);
    const outSum = s.calls.reduce((a, c) => a + (c.out || 0), 0);
    process.stdout.write('运行记录：请求 ' + s.calls.length + ' 次（完成 ' + done.length
      + '／失败 ' + (s.calls.length - done.length) + '），in=' + inSum + ' out=' + outSum
      + '，估算消耗=' + Number(s.spent_est || 0).toFixed(6) + ' 元'
      + '，起始余额=' + (s.balance_before === null || s.balance_before === undefined ? '未知' : s.balance_before)
      + '，草稿哈希=' + (s.draft_sha256 ? '已登记' : '未登记')
      + '，收口=' + (s.closed_at || '未收口') + '\n');

    // 交付物核对：package / memo / diff 必须与状态文件同名同目录
    const base = p.replace(/\.session\.json$/, '');
    const expect = [
      ['package', base + '.package.md'],
      ['memo', base + '.memo.md'],
      ['diff', base + '.diff.md'],
    ];
    const problems = [];
    for (const [label, path] of expect) {
      if (!existsSync(path)) { problems.push(label + ' 缺失：' + path); continue; }
      let size = 0;
      try { size = statSync(path).size; } catch { /* 忽略 */ }
      if (size < 50) problems.push(label + ' 过短（' + size + ' 字节）：' + path);
      if (label === 'diff') {
        const body = readFileSync(path, 'utf8');
        if (!body.includes('session: ' + basename(p)) && !body.includes(p)) {
          problems.push('diff 没有标注本次会话（首行应写 <!-- session: ' + basename(p) + ' -->）：' + path);
        }
      }
    }
    if (problems.length === 0) {
      process.stdout.write('交付物：package / memo / diff 齐全且非空，diff 已标注本次会话\n');
    } else {
      for (const m of problems) process.stdout.write('交付物问题：' + m + '\n');
      if (opts.requireDeliverables) {
        fail(2, '交付物不齐（' + problems.length + ' 项）。补齐后再交付；确实不需要 diff 时不要加 --require-deliverables');
      }
    }
    return;
  }

  if (opts.balanceOnly) {
    const b = await fetchBalance(key);
    if (!b) fail(4, '余额查询失败');
    process.stdout.write('balance available=' + b.available.toFixed(6)
      + ' cash=' + Number(b.cash || 0).toFixed(6)
      + ' voucher=' + Number(b.voucher || 0).toFixed(6) + '\n');
    return;
  }

  if (opts.stdin) opts.ask = readStdin().trim() || opts.ask;
  if (!opts.ask) fail(2, '缺少任务说明：用 --ask "..." 或 --stdin');
  if (opts.files.length === 0 && !opts.stdin) fail(2, '至少需要一个 --file');
  if (!(opts.maxTokens >= 1)) fail(2, '--max-tokens 必须是正整数');
  if (!(opts.timeout >= 1)) fail(2, '--timeout 必须是正整数（秒）');

  checkPathConflicts(opts);
  const user = buildUserMessage(opts);
  const messages = [];
  if (opts.system) messages.push({ role: 'system', content: opts.system });
  messages.push({ role: 'user', content: user });

  // ---- 激活状态机：把"最多两次请求""次轮逐字保留首包"从文字约束变成可审计的校验 ----
  let session = null;
  let sessionPath = null;
  let packSha = null;
  let recordCall = () => {};
  let beginCall = () => {};

  if (opts.session) {
    if (opts.files.length !== 1) fail(2, '--session 模式只允许一个 --file（任务包），当前 ' + opts.files.length + ' 个');
    const packAbs = resolve(opts.files[0]);
    const packName = basename(packAbs);
    const packText = readFileSync(packAbs, 'utf8');
    checkPackShape(packText, opts.allowFreeform);
    packSha = sha256(packText);
    sessionPath = resolve(opts.session);

    if (!opts.dryRun) {
      const lock = acquireLock(sessionPath);
      if (!lock.ok) fail(2, lock.msg);
    }

    session = readSession(sessionPath);
    if (session && session._stranded > 0 && !opts.ackStranded) {
      fail(2, '上次运行有 ' + session._stranded + ' 次"已发出但未记账"的调用（可能已扣费，也可能已在服务端执行）。'
        + '确认已人工核对余额与结果后，加 --ack-stranded 继续；不要盲目重试');
    }
    if (!session) {
      session = {
        schema: 2, pack: packName, created_at: new Date().toISOString(),
        first_pack: { path: packAbs, sha256: packSha, length: packText.length },
        calls: [], balance_before: null, spent_est: 0, closed_at: null,
      };
    }
    if (session.pack && session.pack !== packName) {
      fail(2, '状态文件属于任务包 ' + session.pack + '，与本次的 ' + packName + ' 不一致；换任务请另开状态文件');
    }
    if (!session.pack) session.pack = packName;
    if (opts.draftHash) session.draft_sha256 = opts.draftHash;
    if (session.closed_at) {
      fail(2, '该状态文件已于 ' + session.closed_at + ' 收口（本次激活已交付），要再分析请新建状态文件');
    }

    const fp = session.first_pack;
    const completed = session.calls.filter((c) => c.status === 'completed').length;
    const attempts = session.calls.length;
    // 语义校验按"事件类型 × 有序状态"，不能只看总数：
    // 规则里有"先独立后复核""复核每类限额""失败也占额度"，总数相同但顺序不同，判定必须不同。
    const doneIndependent = session.calls.filter((c) => c.status === 'completed' && c.kind === 'independent');
    const reviewCalls = session.calls.filter((c) => c.kind === 'review');
    const firstIndependentIdx = session.calls.findIndex((c) => c.status === 'completed' && c.kind === 'independent');
    const reviewBeforeIndependent = reviewCalls.some((c) => {
      const idx = session.calls.indexOf(c);
      return firstIndependentIdx < 0 || idx < firstIndependentIdx;
    });
    if (reviewBeforeIndependent) {
      fail(2, '状态非法：复核记录出现在独立分析完成之前（含"事后补独立分析"的情形）。这条序列不能继续，请新建状态文件重来');
    }

    if (opts.kind === 'review') {
      if (!opts.trigger || !opts.trigger.trim()) fail(2, '定向复核必须用 --trigger 写明命中了哪一条触发条件');
      if (doneIndependent.length < 1) fail(2, '本次激活还没有完成过一次独立分析，不能发定向复核');
      if (reviewCalls.length >= 1) {
        fail(2, '本次激活已经有过一次定向复核（无论成败），复核只能一次；确实需要再问，请新建状态文件并说明理由');
      }
      if (fp.path !== packAbs) fail(2, '定向复核必须沿用首轮的任务包路径：' + fp.path);
      if (packText.length < fp.length || sha256(packText.slice(0, fp.length)) !== fp.sha256) {
        fail(2, '任务包前 ' + fp.length + ' 字符与首轮不一致。定向复核只能"逐字保留首轮原文、仅在尾部追加"（这也保证前缀缓存命中）');
      }
    } else if (completed >= 1) {
      fail(2, '第二次请求必须是定向复核（--kind review），不能重复做独立分析');
    }
    if (completed >= 2) fail(2, '本次激活已完成 ' + completed + ' 次正式请求，达到上限 2 次');
    if (attempts >= 4) fail(2, '本次激活已发起 ' + attempts + ' 次请求（含失败），达到上限 4 次');
    if (opts.maxSpend !== undefined) {
      const spent = Number(session.spent_est || 0);
      if (spent >= opts.maxSpend) {
        fail(2, '本次激活已花约 ' + spent.toFixed(4) + ' 元，达到 --max-spend ' + opts.maxSpend + ' 元上限，拒绝再发');
      }
    }
    // 失败的调用并非都能安全重试：401/402/400/404 说明请求未被受理（未计费），可换参数重试；
    // 超时、5xx、断流则"可能已执行"，同参数重发可能重复付费，一律拦。
    const provablyNotRun = (reason) => /^http_(400|401|402|403|404)$/.test(String(reason || ''));
    const dup = session.calls.find((c) => c.status !== 'completed'
      && c.pack_sha256 === packSha && c.effort === (opts.effort || null) && c.max_tokens === opts.maxTokens
      && !provablyNotRun(c.reason));
    if (dup) {
      fail(2, '同一组参数（任务包/effort/max-tokens 完全相同）上次未能确认是否已执行（' + (dup.reason || '未知')
        + '），同参数重发可能重复付费：改任务包、降 --effort 或提高 --max-tokens 再发');
    }

    if (!opts.dryRun) writeSession(sessionPath, session);
    log('session=' + sessionPath + ' 已完成=' + completed + ' 已尝试=' + attempts
      + ' kind=' + opts.kind + ' 已花≈' + Number(session.spent_est || 0).toFixed(4) + ' 元'
      + (opts.maxSpend !== undefined ? '（上限 ' + opts.maxSpend + '）' : '')
      + (opts.dryRun ? '（预览：只读校验，不写状态、不加锁）' : ''));

    // 发请求前先落一条 sending 记录：万一进程在"已扣费、未记账"之间崩掉，
    // 下次启动能把这条按失败尝试计入，避免重试时把它当成没发生过。
    beginCall = () => {
      if (opts.dryRun) return;
      session.calls.push({
        n: session.calls.length + 1,
        at: new Date().toISOString(),
        kind: opts.kind,
        trigger: opts.kind === 'review' ? (opts.trigger || null) : null,
        status: 'sending',
        pack_sha256: packSha,
        effort: opts.effort || null,
        max_tokens: opts.maxTokens,
        timeout: opts.timeout,
      });
      writeSession(sessionPath, session);
    };

    recordCall = (status, extra) => {
      const entry = Object.assign({
        n: session.calls.length + 1,
        at: new Date().toISOString(),
        kind: opts.kind,
        trigger: opts.kind === 'review' ? (opts.trigger || null) : null,
        status,
        pack_sha256: packSha,
        effort: opts.effort || null,
        max_tokens: opts.maxTokens,
        timeout: opts.timeout,
      }, extra || {});
      // 有 sending 记录就就地更新，避免同一调用留下两条
      let idx = -1;
      for (let i = session.calls.length - 1; i >= 0; i--) {
        if (session.calls[i].status === 'sending') { idx = i; break; }
      }
      if (idx >= 0) Object.assign(session.calls[idx], entry, { n: session.calls[idx].n });
      else session.calls.push(entry);
      if (extra && typeof extra.cost_est === 'number') {
        session.spent_est = Number(session.spent_est || 0) + extra.cost_est;
      }
      const done = session.calls.filter((c) => c.status === 'completed').length;
      if (done >= 2) session.closed_at = new Date().toISOString();
      if (opts.dryRun) return; // 预览不落盘
      writeSession(sessionPath, session);
    };
  } else if (!opts.noSession) {
    fail(2, '缺少 --session <状态文件>。付费调用必须带状态文件（脚本据此做次数/参数/花费校验）；'
      + '确实只做一次性的单文件分析时，显式加 --no-session');
  }

  // 上一次调用拿不到用量 → 花费未知，闸门已失效；闭锁，要求显式豁免才继续
  if (session && Number(session.unknown_cost || 0) > 0 && !opts.allowUnknownCost) {
    fail(2, '本次激活已有 ' + session.unknown_cost + ' 次调用拿不到用量（花费未知，预算闸门失效）：'
      + '先人工核对账单，或加 --allow-unknown-cost 显式承担未知花费');
  }

  const estIn = Math.round(user.length / 1.2);
  log('req provider=' + ACTIVE_PROVIDER + ' model=' + opts.model + ' (' + MODEL_SOURCE + ') chars=' + user.length + ' est_in_tokens≈' + estIn + ' max_tokens=' + opts.maxTokens + ' timeout=' + opts.timeout + 's effort=' + (opts.effort || 'default') + ' tier=' + (opts.tier || '-') + (opts.tierAuto === undefined ? '' : '(auto by ' + opts.tierAuto + ' chars)') + ' cache=' + (opts.cacheTtl || '默认5m'));

  if (opts.dryRun) {
    process.stdout.write('dry-run model=' + opts.model + ' chars=' + user.length + ' est_in_tokens≈' + estIn
      + ' max_tokens=' + opts.maxTokens + ' files=' + opts.files.length
      + ' cache=' + (opts.cacheTtl || '默认5m') + '\n');
    const money = dryRunMoney(opts.model, estIn, opts.maxTokens);
    if (money) {
      process.stdout.write('dry-run 金额：输入≈¥' + money.inCost.toFixed(4)
        + ' ｜ 输出≈¥' + money.loCost.toFixed(4) + '–¥' + money.hiCost.toFixed(4)
        + '（按 ' + money.lo + '–' + money.hi + ' token 估）'
        + ' ｜ 合计≈¥' + (money.inCost + money.loCost).toFixed(4) + '–¥' + (money.inCost + money.hiCost).toFixed(4)
        + '（实扣以账单为准，缓存命中另省）\n');
    } else {
      process.stdout.write('dry-run 金额：未知（' + opts.model + ' 没有单价）\n');
    }
    return;
  }

  const payload = { model: opts.model, messages, max_tokens: opts.maxTokens };
  if (opts.effort) payload.reasoning_effort = opts.effort;
  if (opts.cacheTtl) payload.prompt_cache_options = { mode: 'implicit', ttl: opts.cacheTtl };

  let before = null;
  if (!opts.noBalance) {
    before = await fetchBalance(key);
    if (before) log(balanceLine('前', before));
    if (before && session && session.balance_before === null) {
      session.balance_before = before.available;
      writeSession(sessionPath, session);
    }
  }

  beginCall();

  let r = null;
  let netErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      r = opts.stream
        ? await postStream(key, payload, opts.timeout * 1000)
        : await postOnce(key, payload, opts.timeout * 1000);
    } catch (e) {
      netErr = e;
      if (isTimeout(e)) {
        log('请求超时（' + opts.timeout + ' 秒），不自动重试：超时的请求可能已经计费，重试等于再付一次');
        break;
      }
      if (attempt === 0) {
        log('请求异常，2 秒后重试一次：' + e.message + (e.cause && e.cause.message ? ' / ' + e.cause.message : ''));
        await sleep(2000);
        continue;
      }
      break;
    }
    if (r.ok) break;
    if (RETRY_CODES.has(r.status) && attempt === 0) {
      log('HTTP ' + r.status + '，2 秒后重试一次');
      await sleep(2000);
      r = null;
      continue;
    }
    break;
  }

  if (!r) {
    recordCall('attempt_failed', {
      reason: netErr && isTimeout(netErr) ? 'timeout' : 'no_response',
      cost_est: floorCost(opts.model, estIn),
      cost_kind: 'floor_input_only',
    });
    await settle(key, before, opts.noBalance);
    if (netErr && isTimeout(netErr)) {
      fail(4, '请求超时（' + opts.timeout + ' 秒）：任务包越大越慢，可用 --timeout 提高；注意超时请求可能已计费');
    }
    if (netErr) fail(4, '请求失败：' + netErr.message + (netErr.cause && netErr.cause.message ? ' / ' + netErr.cause.message : ''));
    fail(4, '重试后仍没有拿到响应');
  }
  if (!r.ok) {
    recordCall('attempt_failed', { reason: 'http_' + r.status });
    await settle(key, before, opts.noBalance);
    const hint = r.status === 401 ? '（密钥无效）' : r.status === 402 ? '（余额不足）' : r.status === 400 ? '（请求非法或超上下文）' : '';
    fail(4, 'HTTP ' + r.status + hint + '：' + r.body.replace(/\s+/g, ' ').slice(0, 400));
  }

  let data;
  try { data = JSON.parse(r.body); } catch { recordCall('attempt_failed', { reason: 'bad_json', cost_est: floorCost(opts.model, estIn), cost_kind: 'floor_input_only' }); await settle(key, before, opts.noBalance); fail(4, '响应不是 JSON：' + r.body.slice(0, 200)); }
  const choice = data.choices && data.choices[0];
  const content = (choice && choice.message && choice.message.content) || '';
  const usage = data.usage || {};
  const reasoningChars = (choice && choice.message && choice.message.reasoning_content || '').length;

  const usageInfo = readUsage(usage);
  log('model=' + data.model + ' finish=' + (choice && choice.finish_reason)
    + (usageInfo.known ? ' in=' + usageInfo.in + ' out=' + usageInfo.out : ' in=? out=?（用量字段不可用）')
    + ' reasoning_chars=' + reasoningChars);

  const outUsed = usageInfo.known ? usageInfo.out : 0;
  const ratio = opts.maxTokens > 0 ? outUsed / opts.maxTokens : 0;
  if (ratio > 0.8) {
    log('额度用量 ' + Math.round(ratio * 100) + '%（out=' + outUsed + '/cap=' + opts.maxTokens
      + '）：已贴近上限，下次建议提高 --max-tokens，撞顶会正文为空且照常计费');
  }

  const est = estimateCost(data.model, usage);
  if (est) {
    log('估算消耗=' + est.cost.toFixed(6) + ' 元（' + est.note + '）');
  } else if (!usageInfo.known) {
    log('估算消耗=未知（拿到回答，但用量字段不可用：' + usageInfo.problem + '）。这不是 0 元，是不知道花了多少');
    if (session) {
      session.unknown_cost = Number(session.unknown_cost || 0) + 1;
      if (!opts.dryRun) writeSession(sessionPath, session);
    }
  } else {
    log('估算消耗=未知（prices.json 里没有 ' + data.model + ' 的单价，可自行补）');
  }

  await settle(key, before, opts.noBalance);

  if (data._partial || (choice && choice.finish_reason === 'length')) {
    // 建议必须对准病因：撞顶调额度、超时调时间/缩包、流内错误看服务端、断流查网络。
    const cause = data._partial ? (data._cause || 'incomplete') : 'length';
    const why = {
      length: '撞上 --max-tokens 上限（finish=length），正文被截断',
      timeout: '客户端超时（' + opts.timeout + ' 秒）',
      stream_error: '服务端在流内返回错误（' + (data._err || 'unknown') + '）',
      incomplete: '流在结束原因到达前中断' + (data._err ? '（' + data._err + '）' : ''),
    }[cause] || ('流式中断' + (data._err ? '（' + data._err + '）' : ''));
    const advice = {
      length: '提高 --max-tokens 或降 --effort 再发',
      timeout: '提高 --timeout、缩小任务包或降 --effort 再发',
      stream_error: '这是服务端错误，不要调额度或时间；换个时间重试或查服务状态',
      incomplete: '先确认网络与端点可用，再决定是否重发',
    }[cause] || '查明原因后再决定';
    if (!content.trim()) {
      recordCall('attempt_failed', { reason: cause + '_empty', out: usage.completion_tokens || 0, cost_est: est ? Number(est.cost.toFixed(6)) : floorCost(opts.model, estIn) });
      fail(4, why + '；没有拿到任何正文。' + advice + '；不要用同一组参数立即重试');
    }
    recordCall('attempt_failed', { reason: cause, chars: content.length, out: usage.completion_tokens || 0, cost_est: est ? Number(est.cost.toFixed(6)) : floorCost(opts.model, estIn) });
    if (opts.out) {
      const w = writeOut(resolve(opts.out), content);
      if (w.ok) log('部分产出·未完成：' + why + '；已把 ' + content.length + ' 字写到 ' + w.path + '，不得当作完整备忘录');
      else { process.stdout.write(content + '\n'); log('部分产出·未完成：' + why + '；写盘失败，' + content.length + ' 字已打到 stdout'); }
    } else {
      process.stdout.write(content + '\n');
      log('部分产出·未完成：' + why + '；' + content.length + ' 字，不得当作完整备忘录');
    }
    process.exit(4);
  }

  if (!content.trim()) {
    recordCall('attempt_failed', { reason: 'empty_content', out: usage.completion_tokens || 0 });
    fail(4, '模型没有返回正文（finish=' + (choice && choice.finish_reason) + '），加大 --max-tokens 重试');
  }

  recordCall('completed', {
    chars: content.length,
    in: usage.prompt_tokens || 0,
    out: usage.completion_tokens || 0,
    cost_est: est ? Number(est.cost.toFixed(6)) : null,
    finish: (choice && choice.finish_reason) || null,
  });

  if (opts.out) {
    const target = resolve(opts.out);
    const res = writeOut(target, content);
    if (res.ok) {
      if (sessionPath) log('session 已记录：完成第 ' + session.calls.filter((c) => c.status === 'completed').length + ' 次正式请求');
      process.stdout.write('ok model=' + data.model + ' chars=' + content.length + ' out=' + res.path + '\n');
      return;
    }
    // 回答已经付费拿到：无论如何都不丢
    process.stdout.write(content + '\n');
    log('写入失败：' + target + ' / ' + res.err
      + (res.path ? '；答案已改写到 ' + res.path + '（未按指定路径交付，按失败处理）' : '；正文已打到 stdout（未按指定路径交付，按失败处理）'));
    process.exit(res.path ? 2 : 2);
  }
  process.stdout.write(content + '\n');
}

main();
