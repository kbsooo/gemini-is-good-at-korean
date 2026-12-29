// gemini-ko 공용 모듈: 설정, 한도 대기 상태, 코드 보호, Gemini 호출.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

export const STATE_DIR = process.env.GEMINI_KO_HOME || path.join(os.homedir(), '.claude', 'gemini-ko');
export const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
export const KEY_PATH = path.join(STATE_DIR, 'gemini_api_key');
export const BUF_DIR = path.join(STATE_DIR, 'buf');
export const COOL_DIR = path.join(STATE_DIR, 'cooldown');
export const LOG_PATH = path.join(STATE_DIR, 'log.txt');
const LOCAL_AGY = path.join(os.homedir(), '.local', 'bin', 'agy');

// 무료 등급에서 하루 한도가 넉넉하고(모델마다 하루 500회) 빠른 Flash-Lite 계열을 기본으로 쓴다.
// 앞 모델의 한도가 차거나 응답이 늦으면 다음 모델로 넘어간다.
// 마지막의 -latest 별칭은 위 모델들이 나중에 폐기되어도 계속 동작하게 하려는 것이다.
export const DEFAULT_MODELS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest'];

export const DEFAULTS = {
  enabled: true,
  // replace: 원문은 숨기고 Gemini가 다듬은 글만 보여준다.
  // append : 원문을 그대로 스트리밍하고, 끝에 다듬은 글을 덧붙인다.
  mode: 'replace',
  // auto: API 키가 있으면 Gemini API, 없거나 한도가 차면 Antigravity CLI(agy).
  backend: 'auto',
  apiModel: '', // 맨 먼저 시도할 모델. 비워 두면 apiModels 순서대로.
  apiModels: DEFAULT_MODELS,
  // replace 모드 + Gemini API일 때, 답변이 끝나기를 기다리지 않고 문단 묶음 단위로 다듬어 바로 보여준다.
  stream: true,
  blockChars: 400, // 한 번에 다듬는 문단 묶음의 최소 글자 수. 작을수록 빨리 보이지만 요청 수가 늘어난다.
  agyModel: 'gemini-3.8-flash-low',
  agyPath: fs.existsSync(LOCAL_AGY) ? LOCAL_AGY : 'agy',
  minChars: 80, // 이보다 짧은 글은 원문 그대로
  maxChars: 20000, // 이보다 긴 글은 원문 그대로
  // 답변 전체를 한 번에 다듬을 때의 시간 한도. hooks.json의 timeout(150초)보다 작아야 한다.
  timeoutSec: 90,
  showBadge: true,
  // claude -p / Agent SDK 같은 비대화형 실행은 출력을 파싱하는 스크립트가 많아서 기본적으로 건드리지 않는다.
  includeNonInteractive: false,
  // 클로드가 일을 필요 이상으로 키우는지 작업 중간에 agy로 점검한다 (watch.mjs).
  watch: false,
  watchModel: 'gemini-4-neon-medium',
};

const clamp = (v, lo, hi, dflt) => Math.min(Math.max(Number(v) || dflt, lo), hi);

export function loadConfig() {
  let cfg = { ...DEFAULTS };
  try {
    cfg = { ...cfg, ...JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) };
  } catch {}
  cfg.timeoutSec = clamp(cfg.timeoutSec, 10, 120, 90);
  cfg.blockChars = clamp(cfg.blockChars, 150, 5000, 400);
  return cfg;
}

export function modelChain(cfg) {
  const list = Array.isArray(cfg.apiModels) && cfg.apiModels.length ? cfg.apiModels : DEFAULT_MODELS;
  return [...new Set([cfg.apiModel, ...list].filter((m) => typeof m === 'string' && m.trim()).map((m) => m.trim()))];
}

export function ensureDirs() {
  for (const d of [STATE_DIR, BUF_DIR, COOL_DIR]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(d, 0o700);
    } catch {}
  }
}

export function log(msg) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${msg}\n`, { mode: 0o600 });
  } catch {}
}

// 여러 훅 프로세스가 동시에 읽고 쓰므로, 읽는 쪽이 쓰다 만 파일을 보지 않게 한다.
export function atomicWrite(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 한도 대기 상태 ----------
// 한도가 찼거나 응답이 없는 모델은 일정 시간 건너뛴다. 매번 다시 두드려서 시간을 버리지 않기 위해서다.
export const KEY_SLOT = '__api_key__';
const coolFile = (model) => path.join(COOL_DIR, `${model.replace(/[^\w.-]/g, '_')}.json`);

export function cooldown(model) {
  try {
    const c = JSON.parse(fs.readFileSync(coolFile(model), 'utf8'));
    return c.until > Date.now() ? c : null;
  } catch {
    return null;
  }
}

export function setCooldown(model, ms, why) {
  try {
    fs.mkdirSync(COOL_DIR, { recursive: true, mode: 0o700 });
    atomicWrite(coolFile(model), JSON.stringify({ until: Date.now() + ms, why }));
  } catch {}
}

export function clearCooldowns() {
  try {
    for (const f of fs.readdirSync(COOL_DIR)) fs.unlinkSync(path.join(COOL_DIR, f));
  } catch {}
}

// Gemini API의 하루 한도는 태평양 시간 자정에 초기화된다.
export function msUntilPacificMidnight(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Los_Angeles',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(now);
  const get = (t) => Number(parts.find((x) => x.type === t).value) % 24;
  return (24 * 3600 - (get('hour') * 3600 + get('minute') * 60 + get('second'))) * 1000;
}

// ---------- 코드/URL 보호 ----------
// 코드 블록은 토큰으로 바꿔서 Gemini에게 아예 보여주지 않는다.
// 인라인 코드와 URL은 그대로 보여준다. 가리면 Gemini가 받침을 몰라서 뒤에 붙는 조사를 틀리기 때문이다
// (`notes.txt`을, `cat`를). 대신 돌아온 글에 원래 모습 그대로 남아 있는지 검사한다(checkSpans).
const INLINE_CODE = /`[^`\n]+`/g;
const URL_RE = /https?:\/\/[^\s)>\]⟦\u3131-\u318E\uAC00-\uD7A3]+/g;

export function protect(text) {
  const slots = [];
  const put = (m) => {
    slots.push(m);
    return `⟦C${slots.length - 1}⟧`;
  };
  const keepLead = (m, pre) => pre + put(m.slice(pre.length));
  // 닫힌 코드 펜스 (목록 안에서 들여쓴 펜스 포함)
  let t = text.replace(/(^|\n)[ \t]*(```+|~~~+)[^\n]*\n(?:[\s\S]*?\n)?[ \t]*\2[ \t]*(?=\n|$)/g, keepLead);
  // 닫히지 않은 펜스는 거기서부터 끝까지 통째로 보호
  t = t.replace(/(^|\n)[ \t]*(```|~~~)[\s\S]*$/, keepLead);
  return { text: t, slots };
}

export function restore(text, slots) {
  for (let i = 0; i < slots.length; i++) {
    if (!text.includes(`⟦C${i}⟧`)) return null; // 토큰이 사라지면 신뢰할 수 없음
  }
  return text.replace(/⟦C(\d+)⟧/g, (m, n) => (Number(n) < slots.length ? slots[Number(n)] : m));
}

// 인라인 코드와 URL이 바뀌지 않았는지 확인한다. 문제가 있으면 이유를, 없으면 null을 돌려준다.
export function checkSpans(before, after) {
  const codes = new Set(before.match(INLINE_CODE) || []);
  for (const c of codes) if (!after.includes(c)) return `코드 ${c} 가 바뀌거나 사라짐`;
  for (const c of after.match(INLINE_CODE) || []) if (!codes.has(c)) return `원문에 없는 코드 ${c} 가 생김`;
  for (const u of new Set(before.match(URL_RE) || [])) if (!after.includes(u)) return 'URL이 바뀌거나 사라짐';
  return null;
}

// 목록 항목, 제목, 표의 줄 수가 그대로인지 확인한다. 문단을 목록으로 바꾸는 식으로 글의 모양을 바꾸면 버린다.
export function checkShape(before, after) {
  const count = (t, re) => (t.match(re) || []).length;
  const kinds = [['목록', /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+\S/gm], ['제목', /^#{1,6}[ \t]+\S/gm], ['표', /^[ \t]*\|.*\|[ \t]*$/gm]];
  for (const [name, re] of kinds) {
    if (count(before, re) !== count(after, re)) return `${name} 구조가 바뀜`;
  }
  return null;
}

// 글 끝이 아직 닫히지 않은 코드 펜스 안인지 확인한다.
export function insideFence(text) {
  let open = null;
  for (const line of text.split('\n')) {
    const m = line.match(/^[ \t]*(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    if (!open) open = m[1][0];
    else if (m[1][0] === open && !m[2].trim()) open = null;
  }
  return open !== null;
}

// ---------- 다듬기 지침 ----------
// 지침 본문은 guide.md에 있다. 사용자가 ~/.claude/gemini-ko/guide-extra.md를 만들어 두면 그 내용을 뒤에 덧붙인다.
const GUIDE_FILE = new URL('../guide.md', import.meta.url);
const EXTRA_GUIDE_PATH = path.join(STATE_DIR, 'guide-extra.md');
export const SOURCE_MARK = '[원문]\n';

export function loadGuide() {
  let guide = fs.readFileSync(GUIDE_FILE, 'utf8').trim();
  try {
    const extra = fs.readFileSync(EXTRA_GUIDE_PATH, 'utf8').trim();
    if (extra) {
      guide += `\n\n## 사용자 추가 지침\n\n아래는 사용자가 덧붙인 지침입니다. 1부의 제약을 어기지 않는 범위에서 2부보다 우선합니다.\n\n${extra}`;
    }
  } catch {}
  return guide;
}

// ---------- Gemini API ----------
export function apiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY;
  try {
    return fs.readFileSync(KEY_PATH, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

// 방금 느렸거나 응답이 없던 모델은 완전히 빼지 않고 순서만 뒤로 미룬다.
// 무료 등급에서는 멀쩡한 모델도 가끔 요청 하나가 한참 멈추기 때문에, 그때마다 빼 버리면 쓸 모델이 남지 않는다.
export const SOFT = new Set(['slow', 'timeout', 'unavailable', 'network']);

// 모델을 쓰지 못한 이유를 사람이 읽는 말로.
export const WHY = {
  'quota-day': '오늘 한도 소진',
  'quota-minute': '분당 한도 초과',
  timeout: '응답 없음',
  slow: '응답이 늦음',
  unavailable: '서버 혼잡',
  'not-found': '쓸 수 없는 모델',
  'bad-request': '요청 거부됨',
  network: '연결 실패',
  auth: 'API 키 거부됨',
};

// 지금 시도할 모델 순서. 한도가 찼거나 쓸 수 없는 모델은 뺀다.
export function usableModels(cfg) {
  const fresh = [];
  const later = [];
  for (const m of modelChain(cfg)) {
    const c = cooldown(m);
    if (!c) fresh.push(m);
    else if (SOFT.has(c.why)) later.push(m);
  }
  return [...fresh, ...later];
}

// 지금 바로 쓸 수 있는 API 모델이 하나라도 있는지.
export function apiUsableNow(cfg) {
  if (cfg.backend === 'agy' || !apiKey() || cooldown(KEY_SLOT)) return false;
  return usableModels(cfg).length > 0;
}

// Flash-Lite는 생각 과정 없이 바로 답해서 빠르다(보통 1~3초).
// 그 밖의 모델은 답하기 전에 생각하는 시간이 있어서 훨씬 오래 걸리고(Gemini 4 Hydrogen은 6~18초), 시간대에 따라 편차도 크다.
// 사용자가 일부러 고른 모델이므로, 정말로 멈춘 경우가 아니면 끝까지 기다린다.
export const isLite = (model) => /flash-lite/i.test(model);
const tryMs = (model, len) => Math.min(isLite(model) ? 6000 + len * 8 : 40_000 + len * 25, 80_000); // 요청 하나의 시간 제한
const lateMs = (model, len) => (isLite(model) ? 2500 + len * 3 : 25_000 + len * 20); // 이만큼 지나면 "늦다"고 보고 다음 모델에도 요청

// 테스트나 프록시용으로 API 주소를 바꿀 수 있다.
const API_BASE = (process.env.GEMINI_KO_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/+$/, '');

class ApiError extends Error {
  constructor(message, extra = {}) {
    super(message);
    Object.assign(this, extra);
  }
}

// 실패한 응답을 보고, 그 모델을 얼마나 쉬게 할지 정한다.
export function classify(status, body) {
  const e = body?.error || {};
  const details = Array.isArray(e.details) ? e.details : [];
  if (status === 429) {
    // 응답의 RetryInfo가 "언제 다시 되는지"를 초 단위로 알려 준다 (분당 한도는 수십 초, 하루 한도는 초기화 시각까지).
    const ids = details.flatMap((d) => d.violations || []).map((v) => String(v.quotaId || ''));
    const retry = parseFloat(details.find((d) => d.retryDelay)?.retryDelay);
    const perDay = ids.some((q) => /PerDay/i.test(q));
    const fallback = perDay ? msUntilPacificMidnight() : 30_000;
    const coolMs = Math.min(Number.isFinite(retry) ? retry * 1000 : fallback, 26 * 3600_000) + 1000;
    return perDay
      ? { coolMs, why: 'quota-day', msg: '오늘 한도 소진' }
      : { coolMs, why: 'quota-minute', msg: '분당 한도 초과' };
  }
  const raw = JSON.stringify(e);
  if (status === 401 || status === 403 || /API_KEY_INVALID|API key not valid/i.test(raw)) {
    return { coolMs: 10 * 60_000, why: 'auth', msg: 'API 키가 거부됨', allModels: true };
  }
  if (status === 404) return { coolMs: 24 * 3600_000, why: 'not-found', msg: '쓸 수 없는 모델' };
  if (status === 400) return { coolMs: 3600_000, why: 'bad-request', msg: '요청이 거부됨' };
  if (status >= 500) return { coolMs: 120_000, why: 'unavailable', msg: '서버 혼잡' };
  return { coolMs: 120_000, why: 'error', msg: '오류' };
}

async function callModel(model, guide, source, key, ms, cancel) {
  const url = `${API_BASE}/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const send = async (lowThinking) => {
    const generationConfig = { temperature: 0.2 };
    if (lowThinking) generationConfig.thinkingConfig = { thinkingLevel: 'low' };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ms);
    const onCancel = () => ctl.abort();
    cancel?.addEventListener('abort', onCancel);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: guide }] },
          contents: [{ role: 'user', parts: [{ text: SOURCE_MARK + source }] }],
          generationConfig,
        }),
        signal: ctl.signal,
      });
      return { r, j: await r.json().catch(() => ({})) };
    } catch (e) {
      if (e.name === 'AbortError') throw new ApiError(`${model}: 시간 초과`, { coolMs: 120_000, why: 'timeout' });
      throw new ApiError(`${model}: 연결 실패`, { coolMs: 30_000, why: 'network' });
    } finally {
      clearTimeout(timer);
      cancel?.removeEventListener('abort', onCancel);
    }
  };
  // Flash-Lite는 기본이 최소 사고량이다. 그 밖의 모델은 사고량을 낮춰야 빨라진다.
  const lowThinking = !isLite(model);
  let { r, j } = await send(lowThinking);
  if (r.status === 400 && lowThinking && /thinking/i.test(JSON.stringify(j))) ({ r, j } = await send(false));
  if (!r.ok) {
    const c = classify(r.status, j);
    throw new ApiError(`${model}: ${c.msg} (${r.status})`, c);
  }
  const cand = j.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
  if (!text.trim()) throw new ApiError(`${model}: 응답이 비어 있음`);
  if (cand.finishReason && cand.finishReason !== 'STOP') throw new ApiError(`${model}: 응답이 중간에 끊김 (${cand.finishReason})`);
  return text;
}

// ---------- Antigravity CLI ----------
// agy는 도구를 가진 에이전트다. 다듬을 글 안에 섞인 지시문에 속아 로컬 파일을 읽거나
// 명령을 실행하지 못하도록, 이 호출에 한해서 파일/명령/MCP 도구를 모두 막는다.
const AGY_SETTINGS = JSON.stringify({
  toolPermission: 'strict',
  permissions: { deny: ['command(*)', 'read_file(*)', 'write_file(*)', 'mcp(*)'] },
});

export function viaAgy(prompt, cfg, ms) {
  return new Promise((resolve, reject) => {
    const work = path.join(STATE_DIR, 'agy-work');
    fs.mkdirSync(work, { recursive: true });
    const args = [
      '--disable-slash-commands',
      '--settings', AGY_SETTINGS,
      '--model', cfg.agyModel,
      '--output-format', 'json',
      `-p=${prompt}`,
    ];
    // detached: 시간 초과 때 agy가 띄운 하위 프로세스까지 한꺼번에 끝내기 위해 별도 프로세스 그룹으로 실행한다.
    const p = spawn(cfg.agyPath, args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let so = '';
    let se = '';
    p.stdout.on('data', (c) => (so += c));
    p.stderr.on('data', (c) => (se += c));
    const timer = setTimeout(() => {
      try {
        process.kill(-p.pid, 'SIGKILL');
      } catch {
        p.kill('SIGKILL');
      }
      reject(new Error('agy 시간 초과'));
    }, ms);
    p.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`agy 실행 실패: ${e.message}`));
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      let j;
      try {
        j = JSON.parse(so.trim().split('\n').filter((l) => l.startsWith('{')).pop());
      } catch {
        return reject(new Error(`agy 실패 (code ${code}): ${(se || so).trim().slice(0, 160)}`));
      }
      if (j.denied_actions?.length) return reject(new Error('agy가 도구를 쓰려 해서 결과를 버림'));
      if (j.status !== 'SUCCESS' || !j.response?.trim()) return reject(new Error(`agy 응답 없음 (${j.status})`));
      resolve(j.response);
    });
  });
}

// ---------- 다듬기 ----------
// 돌아온 글이 믿을 만한지 확인하고 코드 토큰을 되돌린다.
function finish(result, prot, slots) {
  const r = result.replace(/^\s*```(?:markdown|md)?\s*\n([\s\S]*?)\n```\s*$/, '$1').trim(); // 통째로 감싼 펜스 제거
  // 길이가 원문과 너무 다르면 요약했거나, 딴소리를 했거나, 거부 메시지가 돌아온 것이다.
  const ratio = r.length / Math.max(prot.trim().length, 1);
  if (ratio < 0.5 || ratio > 3) throw new Error(`결과 길이가 이상함 (원문의 ${ratio.toFixed(1)}배)`);
  const changed = checkSpans(prot, r) || checkShape(prot, r);
  if (changed) throw new Error(changed);
  const restored = restore(r, slots);
  if (restored === null) throw new Error('코드 토큰 손실');
  return restored;
}

// API 모델을 순서대로 시도한다. 무료 등급은 가끔 응답이 한참 늦는다. 그래서 평소보다 늦어지면
// 기다리는 동안 다음 모델에도 같은 요청을 보내고, 먼저 도착한 답을 쓴다.
async function viaApiChain(cfg, guide, key, prot, slots, deadline, errors) {
  const queue = usableModels(cfg);
  const first = modelChain(cfg)[0]; // 사용자가 맨 앞에 둔 모델
  const firstCool = cooldown(first);
  const failedWhy = new Map();
  const running = new Map();
  const order = []; // 요청을 보낸 순서
  const cancels = [];
  let won = false;

  const launch = (model) => {
    const ctl = new AbortController();
    cancels.push(ctl);
    order.push(model);
    const ms = Math.max(Math.min(tryMs(model, prot.length), deadline - Date.now()), 1000);
    running.set(model, callModel(model, guide, prot, key, ms, ctl.signal)
      .then((raw) => ({ model, text: finish(raw, prot, slots) }))
      .catch((e) => {
        if (!won) { // 다른 모델의 답을 이미 채택해서 취소한 요청은 실패로 치지 않는다
          errors.push(e.message);
          failedWhy.set(model, e.why || 'error');
          log(`api fail ${e.message}`);
          if (e.coolMs) setCooldown(e.allModels ? KEY_SLOT : model, e.coolMs, e.why);
          if (e.allModels) queue.length = 0;
        }
        return { model, failed: true };
      }));
  };

  for (;;) {
    if (!running.size) {
      if (!queue.length || deadline - Date.now() < 3000) return null;
      launch(queue.shift());
    }
    let timer;
    const waits = [...running.values()];
    const late = lateMs(order.at(-1), prot.length);
    if (queue.length && deadline - Date.now() > late + 3000) {
      waits.push(new Promise((r) => { timer = setTimeout(() => r({ late: true }), late); }));
    }
    const res = await Promise.race(waits);
    clearTimeout(timer);
    if (res.late) {
      launch(queue.shift());
      continue;
    }
    running.delete(res.model);
    if (!res.failed) {
      won = true;
      // 먼저 보냈는데 아직도 답이 없는 모델은 1분간 건너뛴다. 다음 글에서 또 기다리지 않기 위해서다.
      for (const slow of running.keys()) {
        if (order.indexOf(slow) < order.indexOf(res.model)) setCooldown(slow, 60_000, 'slow');
      }
      for (const c of cancels) c.abort();
      // 맨 앞 모델이 아닌 모델의 답을 썼다면 그 이유를 함께 돌려준다 (화면의 요약 줄에 표시)
      let note = '';
      if (res.model !== first) {
        const why = failedWhy.get(first) || (running.has(first) ? 'slow' : firstCool?.why) || 'slow';
        note = `${first}: ${WHY[why] || '사용 불가'}`;
      }
      return { text: res.text, used: res.model, note };
    }
  }
}

// 글 한 덩어리를 다듬는다. API 모델들을 먼저 시도하고, 다 안 되면 (허용된 경우) agy로 넘어간다.
export async function rewriteBlock(original, cfg, { deadline, allowAgy = true } = {}) {
  const { text: prot, slots } = protect(original);
  const guide = loadGuide();
  const left = () => deadline - Date.now();
  const errors = [];
  const key = cfg.backend === 'agy' ? null : apiKey();
  if (cfg.backend === 'api' && !key) throw new Error('backend=api 인데 API 키가 없음');

  if (key && !cooldown(KEY_SLOT)) {
    const got = await viaApiChain(cfg, guide, key, prot, slots, deadline, errors);
    if (got) return got;
  }

  if (allowAgy && cfg.backend !== 'api' && left() >= 8000) {
    try {
      const note = key ? `Gemini API: ${errors.at(-1) ? '실패' : '쓸 수 있는 모델 없음'}` : '';
      return { text: finish(await viaAgy(`${guide}\n\n${SOURCE_MARK}${prot}`, cfg, left()), prot, slots), used: `agy:${cfg.agyModel}`, note };
    } catch (e) {
      errors.push(e.message);
    }
  }
  throw new Error(errors.at(-1) || (key ? 'API 한도가 차서 잠시 쉬는 중' : '쓸 수 있는 Gemini 백엔드가 없음'));
}
