#!/usr/bin/env node
// selftest.mjs -- cross-platform, zero-cost regression suite for auto-cowork guards.
// Run:  node selftest.mjs
// No real API calls: every case either refuses before sending, or hits a local mock.
import { spawn, spawnSync } from 'node:child_process';
import {
  mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, copyFileSync, rmSync, statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const eng = join(here, 'cowork.mjs');

// 档位数字以引擎源码为唯一事实来源：这里解析出来用，避免夹具写死旧档位后一改档位就误报。
const engineSrc = readFileSync(eng, 'utf8');
function tier(name) {
  const m = engineSrc.match(new RegExp(name + ":\\s*\\{\\s*effort:\\s*'([a-z]+)',\\s*maxTokens:\\s*(\\d+),\\s*timeout:\\s*(\\d+),\\s*maxChars:\\s*(\\d+)"));
  if (!m) throw new Error('cannot parse tier ' + name + ' from cowork.mjs');
  return { effort: m[1], max_tokens: Number(m[2]), timeout: Number(m[3]), max_chars: Number(m[4]) };
}
const T_LIGHT = tier('light');
const work = mkdtempSync(join(tmpdir(), 'cowork-selftest-'));
const pack = join(work, 'pack.md');
const pack2 = join(work, 'pack2.md');
const free = join(work, 'freeform.md');

writeFileSync(pack, 'selftest pack body\nObjective: a\nBackground: b\nConstraints: c\nReturn only: d', 'utf8');
writeFileSync(pack2, 'another pack body\nObjective: a\nBackground: b\nConstraints: c', 'utf8');
writeFileSync(free, 'a note with no template markers at all', 'utf8');

const DUMMY_KEY = 'sk-selftest-dummy';
let pass = 0;
let fail = 0;
const children = [];

function runNode(args, opts = {}) {
  const r = spawnSync(process.execPath, [eng, ...args], {
    encoding: 'utf8',
    timeout: 180000,
    cwd: opts.cwd || work,
    env: Object.assign({}, process.env, { KIMI_API_KEY: DUMMY_KEY }, opts.env || {}),
  });
  return { code: r.status === null ? -1 : r.status, text: (r.stdout || '') + (r.stderr || ''), err: r.error };
}

function check(name, expect, result) {
  if (result.code === expect) {
    pass++;
    console.log('  PASS  ' + name + '  (exit ' + result.code + ')');
  } else {
    fail++;
    console.log('  FAIL  ' + name + '  expected exit ' + expect + ', got ' + result.code);
    console.log('        ' + String(result.text).split('\n').slice(0, 2).join(' '));
    if (result.err) console.log('        spawn error: ' + (result.err.code || result.err.message));
  }
}

function ok(cond, name) {
  if (cond) { pass++; console.log('  PASS  ' + name); } else { fail++; console.log('  FAIL  ' + name); }
}

function sha256File(p) {
  return createHash('sha256').update(readFileSync(p)).digest('hex');
}

function writeState({ path, packPath = pack, calls = [], spent = 0, closedAt = '', prefixSha = '', prefixLen = 0, schema = 2 }) {
  const body = readFileSync(packPath, 'utf8');
  const obj = {
    schema,
    pack: basename(packPath),
    first_pack: {
      path: packPath,
      sha256: prefixSha || sha256File(packPath),
      length: prefixLen > 0 ? prefixLen : body.length,
    },
    calls,
    spent_est: spent,
    closed_at: closedAt,
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(obj, null, 2), 'utf8');
}

async function waitForPort(port, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      await fetch('http://127.0.0.1:' + port + '/ok');
      return true;
    } catch {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  return false;
}

function startMock(port) {
  const child = spawn(process.execPath, [join(here, 'mock-server.mjs')], {
    env: Object.assign({}, process.env, { MOCK_PORT: String(port) }),
    stdio: 'ignore',
  });
  child.unref();
  children.push(child);
  return child;
}

function cleanup() {
  for (const c of children) {
    try { c.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
  try { rmSync(work, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

console.log('=== auto-cowork selftest (node) ===');

console.log('[1] version');
{
  const r = runNode(['--version']);
  check('version exits 0', 0, r);
  ok(/sha256=[0-9a-f]{64}/.test(r.text), 'version prints sha256');
}

console.log('[2] session is mandatory');
check('no --session', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light']));
check('--no-session without dry-run', 2, runNode(['--file', pack, '--ask', 'x', '--no-session']));
check('--no-session with dry-run', 0, runNode(['--file', pack, '--ask', 'x', '--no-session', '--dry-run']));

console.log('[3] dry-run must not create state or lock');
{
  const dryState = join(work, 'dry.session.json');
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', dryState, '--dry-run']);
  check('dry-run exits 0', 0, r);
  ok(!existsSync(dryState) && !existsSync(dryState + '.lock'), 'dry-run created nothing');
}

console.log('[4] completed-count ceiling');
{
  const s = join(work, 'two.session.json');
  writeState({ path: s, calls: [{ status: 'completed' }, { status: 'completed' }] });
  check('two completed refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
}

console.log('[5] attempt ceiling');
{
  const s = join(work, 'four.session.json');
  writeState({ path: s, calls: Array.from({ length: 4 }, () => ({ status: 'attempt_failed' })) });
  check('four attempts refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
}

console.log('[6] same-parameter retry refused');
{
  const s = join(work, 'dup.session.json');
  writeState({
    path: s,
    calls: [{ status: 'attempt_failed', pack_sha256: sha256File(pack), effort: T_LIGHT.effort, max_tokens: T_LIGHT.max_tokens }],
  });
  check('identical failed params refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
}

console.log('[7] closed session refused');
{
  const s = join(work, 'closed.session.json');
  writeState({ path: s, calls: [{ status: 'completed' }], closedAt: '2026-12-10T00:00:00Z' });
  check('closed session refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
}

console.log('[8] spend ceiling');
{
  const s = join(work, 'spend.session.json');
  writeState({ path: s, spent: 0.52 });
  check('over max-spend refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s, '--max-spend', '0.3']));
}

console.log('[9] pack binding');
{
  const s = join(work, 'bind.session.json');
  writeState({ path: s, packPath: pack2 });
  check('foreign pack refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
}

console.log('[10] corrupt state refused (fail-closed)');
{
  const s = join(work, 'corrupt.session.json');
  writeFileSync(s, '{ broken', 'utf8');
  check('corrupt state refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
}

console.log('[11] review prerequisites');
{
  const s = join(work, 'review.session.json');
  writeState({ path: s, calls: [{ status: 'completed', kind: 'independent', pack_sha256: 'x', effort: 'low', max_tokens: 16000 }] });
  check('review without --trigger refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--session', s]));
  check('review with --trigger reaches send stage', 0,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--trigger', 'selftest', '--session', s, '--dry-run']));
}

console.log('[12] review prefix must be preserved');
{
  const s = join(work, 'prefix.session.json');
  writeState({ path: s, calls: [{ status: 'completed' }], prefixSha: '0'.repeat(64), prefixLen: 5 });
  check('changed prefix refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--trigger', 'selftest', '--session', s]));
}

console.log('[13] lock contention');
{
  const s = join(work, 'locked.session.json');
  writeState({ path: s });
  // 必须写"还活着"的 PID，否则会被当成死锁回收（那会真的发出请求）
  writeFileSync(s + '.lock', String(process.pid), 'utf8');
  check('held lock refused', 2, runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s]));
  rmSync(s + '.lock', { force: true });
}

console.log('[14] missing state directory is created by the engine');
{
  const nested = join(work, 'nested', 'deep', 'auto.session.json');
  rmSync(dirname(nested), { recursive: true, force: true });
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--session', nested]);
  check('nested missing dir still refuses for the right reason', 2, r);
  ok(/trigger/i.test(r.text), 'refusal is the --trigger one, not a lock/dir error');
  ok(existsSync(dirname(nested)), 'engine created the nested directory');
}

console.log('[15] dry-run reports money');
{
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', join(work, 'money.session.json'), '--dry-run']);
  check('dry-run exits 0', 0, r);
  ok(r.text.includes('金额'), 'dry-run prints money line');
}

console.log('[16] session-report');
{
  const s = join(work, 'report.session.json');
  writeState({ path: s, calls: [{ status: 'completed', in: 100, out: 200, cost_est: 0.02 }], spent: 0.02 });
  const r = runNode(['--session-report', s]);
  check('session-report exits 0', 0, r);
  ok(r.text.includes('in=100') && r.text.includes('out=200'), 'report carries usage totals');
}

console.log('[17] pack shape guard');
check('freeform pack refused', 2,
  runNode(['--file', free, '--ask', 'x', '--tier', 'light', '--session', join(work, 'free.session.json'), '--dry-run']));
check('freeform pack allowed with --allow-freeform', 0,
  runNode(['--file', free, '--ask', 'x', '--tier', 'light', '--session', join(work, 'free.session.json'), '--allow-freeform', '--dry-run']));

console.log('[18] session-list');
{
  const dir = join(work, 'listsessions');
  mkdirSync(dir, { recursive: true });
  writeState({ path: join(dir, 'a.session.json'), calls: [{ status: 'completed', in: 10, out: 20 }], spent: 0.01 });
  writeState({ path: join(dir, 'b.session.json'), calls: [{ status: 'completed', in: 10, out: 20 }], spent: 0.02, closedAt: '2026-12-10T00:00:00Z' });
  const r = runNode(['--session-list', dir]);
  check('session-list exits 0', 0, r);
  ok(r.text.includes('合计 2 个') && r.text.includes('已收口 1'), 'list counts open/closed');
}

console.log('[19] cache-ttl option');
check('invalid cache-ttl refused', 2,
  runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--cache-ttl', '2h', '--session', join(work, 'ttl.session.json'), '--dry-run']));
{
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--cache-ttl', '1h', '--session', join(work, 'ttl.session.json'), '--dry-run']);
  check('1h cache-ttl accepted', 0, r);
  ok(r.text.includes('cache=1h'), 'dry-run reports cache ttl');
}

console.log('[20] deliverables check');
{
  const dl = join(work, 'deliv');
  const s = join(dl, 't.session.json');
  writeState({ path: s, calls: [{ status: 'completed', in: 10, out: 20 }], spent: 0.01 });
  copyFileSync(pack, join(dl, 't.package.md'));
  writeFileSync(join(dl, 't.memo.md'), 'memo body ' + 'x'.repeat(60), 'utf8');
  const r = runNode(['--session-report', s, '--require-deliverables']);
  check('missing diff refused', 2, r);
  ok(r.text.includes('diff'), 'refusal names the diff');
  writeFileSync(join(dl, 't.diff.md'), '<!-- session: t.session.json -->\n' + '| row | '.repeat(10), 'utf8');
  check('complete deliverables accepted', 0, runNode(['--session-report', s, '--require-deliverables']));
}

console.log('[21] schema guard and price single source');
{
  const old = join(work, 'oldschema.session.json');
  writeState({ path: old, schema: 1 });
  check('old schema refused by session-report', 2, runNode(['--session-report', old]));
  const r = runNode(['--session-list', dirname(old)]);
  check('session-list tolerates old schema', 0, r);
  ok(r.text.includes('旧结构'), 'list marks old schema row');
  const r2 = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--model', 'model-without-price', '--session', join(work, 'p.session.json'), '--dry-run']);
  check('unpriced model refused by default', 2, r2);
  ok(r2.text.includes('没有登记单价'), 'refusal explains the missing price');
  const r3 = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--model', 'model-without-price', '--allow-unknown-cost', '--session', join(work, 'p.session.json'), '--dry-run']);
  check('unpriced model allowed with exemption', 0, r3);
  ok(r3.text.includes('未知'), 'exempted run still reports unknown cost');
}

console.log('[22] network paths against a local mock (zero API cost)');
{
  const port = 8733;
  startMock(port);
  const ready = await waitForPort(port);
  ok(ready, 'mock server is listening');
  const base = 'http://127.0.0.1:' + port;
  const s429 = join(work, 'n429.session.json');
  const r429 = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--session', s429], { env: { KIMI_ENDPOINT: base + '/429' } });
  check('429 retried once then failed', 4, r429);
  ok(existsSync(s429) && readFileSync(s429, 'utf8').includes('http_429'), 'session recorded http_429');

  const rSlow = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--timeout', '2', '--session', join(work, 'nslow.session.json')], { env: { KIMI_ENDPOINT: base + '/slow' } });
  check('client timeout fails fast', 4, rSlow);
  ok(/timeout|超时/.test(rSlow.text), 'timeout path reports timeout');

  const partialOut = join(work, 'partial.out.md');
  const rPart = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--timeout', '2', '--session', join(work, 'npartial.session.json'), '--out', partialOut], { env: { KIMI_ENDPOINT: base + '/partial' } });
  check('partial stream exits 4', 4, rPart);
  ok(existsSync(partialOut) && statSync(partialOut).size > 0, 'partial body was salvaged');
}

console.log('[23] network error must not be misdiagnosed');
{
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--timeout', '3', '--session', join(work, 'neterr.session.json')], { env: { KIMI_ENDPOINT: 'http://127.0.0.1:9999/nowhere' } });
  check('unreachable endpoint fails', 4, r);
  ok(/ECONNREFUSED|fetch failed/.test(r.text) && !r.text.includes('max-tokens'), 'reported as network failure, no token advice');
  ok(/重试|retry/.test(r.text), 'retry path was taken');
}

console.log('[24] stream error event is not a budget problem');
{
  const port = 8734;
  startMock(port);
  await waitForPort(port);
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--session', join(work, 'streamerr.session.json')], { env: { KIMI_ENDPOINT: 'http://127.0.0.1:' + port + '/error' } });
  check('stream error exits 4', 4, r);
  ok(r.text.includes('服务端') || r.text.includes('stream_error'), 'reported as server-side error');
}

console.log('[25] version comment matches constant');
{
  const src = readFileSync(eng, 'utf8');
  const m = src.match(/const ENGINE_VERSION = '([^']+)'/);
  ok(!!m && src.includes('版本：' + m[1]), 'header comment matches ENGINE_VERSION');
}

console.log('[26] valid schema but missing required fields');
{
  const broken = join(work, 'broken.session.json');
  writeFileSync(broken, '{"schema":2,"pack":"x.md"}', 'utf8');
  check('missing calls refused cleanly', 2, runNode(['--session-report', broken]));
  check('list tolerates broken state', 0, runNode(['--session-list', dirname(broken)]));
}

console.log('[27] max-spend must be a positive number');
for (const bad of ['0', '-1', 'NaN']) {
  check('max-spend ' + bad + ' refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--max-spend', bad, '--session', join(work, 'sp.session.json'), '--dry-run']));
}
check('max-spend 0.3 accepted', 0,
  runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--max-spend', '0.3', '--session', join(work, 'sp.session.json'), '--dry-run']));

console.log('[28] stranded sending record is normalised');
{
  const s = join(work, 'stranded.session.json');
  writeState({ path: s, calls: [{ status: 'sending', kind: 'independent', pack_sha256: 'x', effort: 'low', max_tokens: 16000 }] });
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s, '--ack-stranded', '--dry-run']);
  check('dry-run with stranded record and ack exits 0', 0, r);
  ok(r.text.includes('未记账'), 'warned about un-accounted call');
}

console.log('[29] lock held by a dead process is reclaimed');
{
  const s = join(work, 'deadlock.session.json');
  writeFileSync(s + '.lock', '999999', 'utf8');
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--session', s]);
  check('dead-pid lock does not block', 2, r);
  ok(!r.text.includes('占用'), 'refusal is not "occupied" (lock was reclaimed)');
  rmSync(s + '.lock', { force: true });
}

console.log('[30] lock held by a live process is respected');
{
  const s = join(work, 'deadlock.session.json');
  writeFileSync(s + '.lock', String(process.pid), 'utf8');
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--session', s]);
  check('live-pid lock refuses', 2, r);
  ok(r.text.includes('占用'), 'reported as occupied');
  rmSync(s + '.lock', { force: true });
}

console.log('[31] stranded sending needs explicit ack');
{
  const s = join(work, 'strand2.session.json');
  writeState({ path: s, calls: [{ status: 'sending', kind: 'independent', pack_sha256: 'x', effort: 'low', max_tokens: 16000 }] });
  check('stranded blocks without --ack-stranded', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s, '--dry-run']));
  check('stranded proceeds with --ack-stranded', 0,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', s, '--ack-stranded', '--dry-run']));
}

console.log('[32] protocol order: review cannot precede independent');
{
  const s = join(work, 'ord.session.json');
  writeState({ path: s, calls: [
    { status: 'completed', kind: 'review', pack_sha256: 'x', effort: 'low', max_tokens: 4000 },
    { status: 'completed', kind: 'independent', pack_sha256: 'x', effort: 'low', max_tokens: 16000 },
  ] });
  check('review-before-independent refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--trigger', 't', '--session', s, '--dry-run']));
}

console.log('[33] second request must be a review');
{
  const s = join(work, 'second.session.json');
  writeState({ path: s, calls: [{ status: 'completed', kind: 'independent', pack_sha256: 'x', effort: 'low', max_tokens: 16000 }] });
  check('second independent refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--kind', 'independent', '--session', s, '--dry-run']));
}

console.log('[34] review is allowed only once, even after failure');
{
  const s = join(work, 'once.session.json');
  writeState({ path: s, calls: [
    { status: 'completed', kind: 'independent', pack_sha256: 'x', effort: 'low', max_tokens: 16000 },
    { status: 'attempt_failed', kind: 'review', pack_sha256: 'x', effort: 'low', max_tokens: 4000, reason: 'timeout' },
  ] });
  check('second review refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'review', '--kind', 'review', '--trigger', 't', '--session', s, '--dry-run']));
}

console.log('[35] retry allowed only for provably-not-executed failures');
{
  const sha = sha256File(pack);
  const ok401 = join(work, 'retry.session.json');
  writeState({ path: ok401, calls: [{ status: 'attempt_failed', kind: 'independent', pack_sha256: sha, effort: T_LIGHT.effort, max_tokens: T_LIGHT.max_tokens, reason: 'http_401' }] });
  check('http_401 failure may retry same params', 0,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', ok401, '--dry-run']));
  const to = join(work, 'retry2.session.json');
  writeState({ path: to, calls: [{ status: 'attempt_failed', kind: 'independent', pack_sha256: sha, effort: T_LIGHT.effort, max_tokens: T_LIGHT.max_tokens, reason: 'timeout' }] });
  check('timeout failure blocks same params', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', to, '--dry-run']));
}

console.log('[36] input edge cases');
{
  const r = runNode(['--file', work, '--ask', 'x', '--tier', 'light', '--session', join(work, 'dirfile.session.json'), '--dry-run']);
  check('directory as input refused cleanly', 2, r);
  ok(!/at Object\.<anonymous>|node:internal/.test(r.text), 'no stack trace leaked');
}

console.log('[37] out must not collide with session or input');
{
  const col = join(work, 'collide.session.json');
  check('out == session refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', col, '--out', col, '--dry-run']));
  check('out == input refused', 2,
    runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', join(work, 'col2.session.json'), '--out', pack, '--dry-run']));
  check('out == input via relative path refused', 2,
    runNode(['--file', 'pack.md', '--ask', 'x', '--tier', 'light', '--session', 'col3.session.json', '--out', './pack.md', '--dry-run'], { cwd: work }));
}

console.log('[38] provider switch (base-url / model)');
{
  const dflt = runNode(['--version']);
  ok(dflt.text.includes('api.moonshot.cn'), 'default endpoint is moonshot');
  const sw = runNode(['--base-url', 'https://example.invalid/v1', '--version']);
  check('--base-url accepted', 0, sw);
  ok(sw.text.includes('example.invalid/v1/chat/completions'), 'base-url is applied');
  ok(sw.text.includes('balance=unsupported'), 'unknown provider marks balance unsupported');
  check('invalid base-url refused', 2, runNode(['--base-url', 'example.invalid', '--version']));
  const mdl = runNode(['--model', 'some-model', '--version']);
  ok(mdl.text.includes('model=some-model'), '--model is applied');
}

console.log('[39] provider registry');
{
  const list = runNode(['--list-providers']);
  check('--list-providers exits 0', 0, list);
  ok(list.text.includes('kimi') && list.text.includes('gpt'), 'list shows registered providers');
  ok(!list.text.includes('_meta'), 'list hides _meta');
  const gpt = runNode(['--provider', 'gpt', '--version']);
  ok(gpt.text.includes('provider=gpt'), '--provider selects gpt');
  ok(gpt.text.includes('gpt-4o-mini'), 'provider default model is applied');
  check('unknown provider refused', 2, runNode(['--provider', 'nope', '--version']));
  const withKey = runNode(['--provider', 'gpt', '--allow-unverified', '--allow-unknown-cost', '--file', pack, '--ask', 'x', '--tier', 'light', '--session', join(work, 'pv.session.json'), '--dry-run'], { env: { COWORK_KEY_GPT: 'sk-selftest-gpt' } });
  check('per-provider key via env works', 0, withKey);
}

console.log('[40] provider catalog breadth');
{
  const list = runNode(['--list-providers']);
  const vendors = ['kimi', 'gpt', 'claude', 'gemini', 'qwen', 'deepseek', 'glm', 'doubao', 'hunyuan', 'grok'];
  const missing = vendors.filter((v) => !list.text.includes(v));
  ok(missing.length === 0, 'all registered vendors are listed' + (missing.length ? ' (missing: ' + missing.join(',') + ')' : ''));
  const claude = runNode(['--provider', 'claude', '--version']);
  check('non-OpenAI-compatible provider refused', 2, claude);
  ok(claude.text.includes('不是 OpenAI 兼容'), 'refusal explains the protocol mismatch');
  const glm = runNode(['--provider', 'glm', '--version']);
  check('unverified provider still selectable', 0, glm);
  ok(glm.text.includes('尚未在本机实测'), 'unverified provider warns before first call');
}

console.log('[41] model selection and provenance');
{
  const dflt = runNode(['--version']);
  ok(dflt.text.includes('model=kimi-k3.2-flash') && dflt.text.includes('(from built-in)'), 'default model comes from built-in');
  const cli = runNode(['--model', 'gpt-4o', '--version']);
  ok(cli.text.includes('model=gpt-4o') && cli.text.includes('(from --model)'), '--model is highest priority');
  const prov = runNode(['--provider', 'glm', '--version']);
  ok(prov.text.includes('(from providers.json)'), 'provider default model is applied');
  const envs = runNode(['--provider', 'glm', '--version'], { env: { COWORK_MODEL_GLM: 'glm-4-air' } });
  ok(envs.text.includes('model=glm-4-air') && envs.text.includes('(from env COWORK_MODEL_GLM'), 'per-provider env overrides provider default');
  const cliOverEnv = runNode(['--provider', 'glm', '--model', 'glm-4-flash', '--version'], { env: { COWORK_MODEL_GLM: 'glm-4-air' } });
  ok(cliOverEnv.text.includes('model=glm-4-flash'), '--model beats env');
  const unknown = runNode(['--provider', 'glm', '--model', 'glm-9-turbo', '--version']);
  ok(unknown.text.includes('不在本机为该 provider 登记的列表里'), 'unknown model warns but does not block');
}

console.log('[42] fail-closed gates for unverified and unpriced');
{
  const gptEnv = { env: { COWORK_KEY_GPT: 'sk-selftest-gpt' } };
  const gpt = (extra) => runNode(['--provider', 'gpt', ...extra, '--file', pack, '--ask', 'x', '--tier', 'light', '--session', join(work, 'gate.session.json'), '--dry-run'], gptEnv);
  check('unverified provider refused', 2, gpt([]));
  check('unpriced model refused', 2, gpt(['--allow-unverified']));
  check('both exemptions allow dry-run', 0, gpt(['--allow-unverified', '--allow-unknown-cost']));
  const kimiOk = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--session', join(work, 'gate2.session.json'), '--dry-run']);
  check('verified + priced provider unaffected', 0, kimiOk);
}

console.log('[43] usage fields are not trusted blindly');
{
  const base = 'http://127.0.0.1:8733';
  const s = join(work, 'nousage.session.json');
  const r = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--allow-unknown-cost', '--session', s], { env: { KIMI_ENDPOINT: base + '/nousage' } });
  check('call without usage still succeeds', 0, r);
  ok(r.text.includes('不是 0 元'), 'unknown cost is reported as unknown, not zero');
  const saved = JSON.parse(readFileSync(s, 'utf8'));
  ok(Number(saved.unknown_cost || 0) === 1, 'unknown cost is recorded in state');
  const r2 = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--kind', 'review', '--trigger', 't', '--session', s], { env: { KIMI_ENDPOINT: base + '/nousage' } });
  check('unknown cost locks further calls', 2, r2);
  ok(r2.text.includes('拿不到用量'), 'lock message names the unknown usage');

  const alt = runNode(['--file', pack, '--ask', 'x', '--tier', 'light', '--no-balance', '--allow-unknown-cost', '--session', join(work, 'altusage.session.json')], { env: { KIMI_ENDPOINT: base + '/altusage' } });
  ok(alt.text.includes('in=900 out=300'), 'alternate usage field names are recognised');
}

console.log('[N] tier pack-size cap (PROTOCOL rule P3)');
{
  // 造一个比 light 档上限（2000 字符）更大的包；不真发请求，全走 --dry-run
  const big = join(work, 'bigpack.md');
  writeFileSync(big, 'Objective: a\nBackground: ' + 'x'.repeat(3000) + '\nConstraints: c\nReturn only: d', 'utf8');
  const cap = tier('light').max_chars;
  ok(cap === 2000, 'light tier declares a 2000-char cap (parsed from engine)');

  const r = runNode(['--file', big, '--ask', 'x', '--tier', 'light', '--session', join(work, 'big1.json'), '--dry-run', '--no-balance']);
  check('oversized pack refused on light tier', 2, r);
  ok(r.text.includes('档位超限') || r.text.includes('--allow-oversize'), 'refusal names the tier cap and the escape hatch');

  const r2 = runNode(['--file', big, '--ask', 'x', '--tier', 'light', '--allow-oversize', '--session', join(work, 'big2.json'), '--dry-run', '--no-balance']);
  check('explicit --allow-oversize permits it', 0, r2);

  const r3 = runNode(['--file', big, '--ask', 'x', '--tier', 'normal', '--session', join(work, 'big3.json'), '--dry-run', '--no-balance']);
  check('same pack fits the normal tier', 0, r3);
}

console.log('[N2] tier auto-selected from pack size when --tier omitted');
{
  const pick = (n) => 'Objective: a\nBackground: ' + 'x'.repeat(n) + '\nConstraints: c\nReturn only: d';
  const mk = (name, n) => { const p = join(work, name); writeFileSync(p, pick(n), 'utf8'); return p; };
  const s = mk('auto-small.md', 500);
  const m = mk('auto-mid.md', 4000);
  const b = mk('auto-big.md', 9000);

  const rs = runNode(['--file', s, '--ask', 'x', '--session', join(work, 'auto1.json'), '--dry-run', '--no-balance']);
  check('auto tier accepts a small pack', 0, rs);
  ok(/tier=light\(auto by \d+ chars\)/.test(rs.text), 'small pack auto-selects light');

  const rm = runNode(['--file', m, '--ask', 'x', '--session', join(work, 'auto2.json'), '--dry-run', '--no-balance']);
  check('auto tier accepts a mid pack', 0, rm);
  ok(/tier=normal\(auto by \d+ chars\)/.test(rm.text), 'mid pack auto-selects normal');

  const rb = runNode(['--file', b, '--ask', 'x', '--session', join(work, 'auto3.json'), '--dry-run', '--no-balance']);
  check('auto tier accepts a big pack', 0, rb);
  ok(/tier=heavy\(auto by \d+ chars\)/.test(rb.text), 'big pack auto-selects heavy');

  const over = mk('auto-over.md', 20000);
  const ro = runNode(['--file', over, '--ask', 'x', '--session', join(work, 'auto4.json'), '--dry-run', '--no-balance']);
  check('pack beyond heavy cap refused even without --tier', 2, ro);
  ok(ro.text.includes('--allow-oversize'), 'refusal points at the escape hatch');
}

console.log('');
console.log('RESULT  pass=' + pass + '  fail=' + fail);
cleanup();
process.exit(fail > 0 ? 1 : 0);
