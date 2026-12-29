// 점검 결과를 화면에 보여 주기 위한 기록. watch.mjs가 쓰고, gemini-ko.mjs가 답변 밑에 한 줄로 보여 준다.
// 화면에만 나오고 클로드에게는 전달되지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { STATE_DIR } from './lib.mjs';

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const load = (dir) => read(path.join(dir, 'checks')).split('\n').filter(Boolean).map((l) => JSON.parse(l));
const seenCount = (dir) => Number(read(path.join(dir, 'seen'))) || 0;

// entry: { phase, sub?, kind?, note?, about?, fail? }
export const record = (dir, entry) => fs.appendFileSync(path.join(dir, 'checks'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });

// 새 요청이 오면 횟수를 처음부터 센다. 아직 보여 주지 못한 결과는 "지난 답변"의 것으로 남겨 둔다.
export function startRequest(dir) {
  const left = load(dir).slice(seenCount(dir)).map((e) => `${JSON.stringify({ ...e, prev: true })}\n`).join('');
  fs.writeFileSync(path.join(dir, 'checks'), left, { mode: 0o600 });
  fs.rmSync(path.join(dir, 'seen'), { force: true });
}

// 답변 밑에 붙일 글. always가 아니면 새로 나온 결과가 있을 때만 돌려준다.
export function watchBadge(sessionId, always) {
  try {
    const dir = path.join(STATE_DIR, 'watch', path.basename(String(sessionId)));
    const all = load(dir);
    const fresh = all.slice(seenCount(dir));
    const now = all.filter((e) => !e.prev);
    const ending = fs.existsSync(path.join(dir, 'check-end'));
    if (!fresh.length && !(always && (now.length || ending))) return '';
    fs.writeFileSync(path.join(dir, 'seen'), String(all.length), { mode: 0o600 });

    const rows = [];
    const old = fresh.filter((e) => e.prev);
    if (old.length && !old.some((e) => e.kind)) rows.push(`— Neon: 지난 답변 점검 ${old.some((e) => e.fail) ? '실패' : '문제없음'}`);
    if (now.length || ending) {
      const subs = now.filter((e) => e.sub).length;
      const said = now.filter((e) => e.kind).length;
      const failed = now.filter((e) => e.fail).length;
      const parts = [`Neon 점검 ${now.length}번${subs ? ` (서브에이전트 ${subs}번 포함)` : ''}`];
      if (said) parts.push(`의견 ${said}개`);
      else if (now.length > failed) parts.push('문제없음');
      if (failed) parts.push(`${failed}번은 점검 실패`);
      if (ending) parts.push(now.some((e) => e.phase === 'end') ? '끝 점검까지 마침' : '끝 점검 중');
      rows.push(`— ${parts.join(' · ')}`);
    }
    for (const e of fresh.filter((x) => x.kind)) {
      const about = [e.prev && '지난 답변', e.about && `서브에이전트 "${e.about}"`].filter(Boolean).join(', ');
      rows.push(`— Neon [${e.kind}]${about ? ` (${about})` : ''} ${e.note.length > 300 ? `${e.note.slice(0, 300)}…` : e.note}`);
    }
    return rows.map((r) => `\n\n${r}`).join('');
  } catch {
    return '';
  }
}
