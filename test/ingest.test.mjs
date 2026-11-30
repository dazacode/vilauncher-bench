// The whole pipeline offline: submissions in order -> stored contributions -> aggregate, compared
// with the checked-in test/expected-aggregate.json. Run with UPDATE_EXPECTED=1 to rewrite it
// after an intended change, then review the diff.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { processTasks, commentFor } from '../lib/ingest.mjs';
import { readAll, loadExclusions } from '../lib/store.mjs';
import { serialise } from '../lib/aggregate.mjs';
import { base, fakeGh, formBody, NOW, readJson, ROOT, tmpData } from './helpers.mjs';

const B2 = 'git:00000000000000000000000000000000000000b2';
const CPU = { a: 'AMD Ryzen 7 5800X3D 8-Core Processor', b: 'Intel(R) Core(TM) i7-13700K', c: 'AMD Ryzen 5 7600' };

function pay({ gpu = 'NVIDIA GeForce RTX 4070', cpu = CPU.a, med = 48, ...rest } = {}) {
  const p = base();
  p.gpu = gpu;
  p.cpu = cpu;
  p.fps.med = med;
  p.fps.avg = Math.round((med - 0.8) * 10) / 10;
  if (rest.fg) {
    p.cfg.fg = true;
    p.fps.bands = [96, 4, 0, 0, 0, 0];
    p.fps.p5 = 61;
    p.fps.p1 = 52;
  }
  if (rest.vlim) p.mem.vlim = true;
  if (rest.exit) p.exit = rest.exit;
  if (rest.kp) p.diag.kp = rest.kp;
  if (rest.lv) p.lv = rest.lv;
  if (rest.edit) rest.edit(p);
  return p;
}

const mac = (gpu, med = 29) => {
  const p = readJson('fixtures/valid/macos-crossover-apple.json');
  p.b = B2;
  p.fps.med = med;
  p.gpu = gpu;
  p.cpu = gpu;
  return p;
};

const LOG_OK = 'https://github.com/user-attachments/files/1/clean.log';
const LOG_PRIVATE = 'https://github.com/user-attachments/files/2/private.log';
const logs = {
  [LOG_OK]: 'Playing\nvictory_gpu::host: 48.0 fps, 20.8 ms/frame\nworkspace <private>\\repos\\victory\n',
  [LOG_PRIVATE]: 'Playing\nloading C:\\Users\\alice\\AppData\\Local\\x\n',
};
const fetchLog = async (url) => (url in logs ? { ok: true, text: logs[url] } : { ok: false, code: 'log-download' });

const sub = (issue, userId, payload, options) => ({ kind: 'submit', issue, userId, body: formBody(payload, options) });

const twin = pay({ cpu: CPU.b, med: 50, vlim: true });

const STEPS = [
  [sub(1, 101, pay({ med: 40 }))],
  [sub(2, 102, twin)],
  [sub(3, 103, pay({ cpu: CPU.c, med: 46, exit: 'crash' }))],
  [sub(4, 104, pay({ med: 60 }))],
  [sub(5, 105, pay({ med: 44, kp: ['victory-nvidia-commit-pipeline-workers'] }))],
  [sub(6, 106, pay({ cpu: CPU.b, med: 52 }))],
  // Same key as #1: replaces it.
  [sub(7, 101, pay({ med: 48 }))],
  // A moderator excludes #4; the same key resubmitted stays out.
  [{ kind: 'exclude', issue: 4 }],
  [sub(9, 104, pay({ med: 61 }))],
  [sub(10, 201, pay({ gpu: 'NVIDIA GeForce RTX 4060', med: 33 }))],
  [sub(11, 202, pay({ gpu: 'NVIDIA GeForce RTX 4060', cpu: CPU.b, med: 35 }))],
  // One account each: both roll up to their shared tier.
  [sub(12, 301, pay({ gpu: 'NVIDIA GeForce RTX 3060 Ti', med: 41 }))],
  [sub(13, 302, pay({ gpu: 'NVIDIA GeForce RTX 4060 Ti', cpu: CPU.c, med: 43 }))],
  // No tier: stays a model class with level none.
  [sub(14, 303, pay({ gpu: 'Microsoft Basic Render Driver', med: 36 }))],
  // Frame generation on: its own row.
  [sub(15, 101, pay({ med: 88, fg: true }))],
  [sub(16, 102, pay({ cpu: CPU.b, med: 92, fg: true }))],
  [sub(17, 401, pay())],
  [sub(18, 107, pay({ lv: '1.2.9' }))],
  [sub(19, 501, twin)],
  [sub(20, 601, pay())],
  [sub(21, 108, pay(), { ack: false })],
  [sub(22, 109, pay({ edit: (p) => { p.fps.p1 = 40; } }))],
  [sub(23, 110, pay(), { log: `[private.log](${LOG_PRIVATE})` })],
  [sub(24, 111, mac('Apple M2 Pro'), { log: `[clean.log](${LOG_OK})` })],
  [sub(25, 112, pay(), { log: 'see https://example.com/my.log' })],
  [{ kind: 'submit', issue: 26, userId: 113, body: `Pasted by hand:\n\n\`\`\`json bench-v1\n${JSON.stringify(mac('Apple M2 Pro', 30))}\n\`\`\`\n\n### Public submission\n\n- [x] I understand` }],
  [{ kind: 'submit', issue: 27, userId: 114, body: '### Payload\n\n_No response_\n\n### Public submission\n\n- [X] I understand' }],
  [sub(28, 115, pay(), { log: `[a.log](${LOG_OK}) [b.log](https://github.com/user-attachments/files/3/b.log)` })],
];

const EXPECTED_OUTCOMES = {
  1: 'accepted', 2: 'accepted', 3: 'accepted', 4: 'accepted', 5: 'accepted', 6: 'accepted', 7: 'accepted',
  9: 'excluded', 10: 'accepted', 11: 'accepted', 12: 'accepted', 13: 'accepted', 14: 'accepted', 15: 'accepted',
  16: 'accepted', 17: 'excluded-user', 18: 'excluded-version', 19: 'duplicate', 20: 'account-age', 21: 'no-ack',
  22: 'lows-order', 23: 'log-private', 24: 'accepted', 25: 'log-url', 26: 'accepted', 27: 'no-payload', 28: 'log-url',
};

test('submissions in order give the checked-in aggregate', async () => {
  const dataDir = tmpData({ users: [401], launcher_versions: ['1.2.9'] });
  const ctx = { dataDir, gh: fakeGh([601]), fetchLog, now: NOW, generated: '2026-11-29' };
  const outcomes = [];
  for (const tasks of STEPS) outcomes.push(...(await processTasks(tasks, ctx)));

  const got = Object.fromEntries(outcomes.filter((o) => o.result !== 'excluded').map((o) => [o.issue, o.result === 'accepted' ? 'accepted' : o.code]));
  assert.deepEqual(got, EXPECTED_OUTCOMES);

  const exclusion = outcomes.find((o) => o.result === 'excluded');
  assert.deepEqual(exclusion, { issue: 4, result: 'excluded', removed: 1 });
  assert.deepEqual(outcomes.find((o) => o.issue === 7).replaced, [1]);

  // Storage: no #1 (replaced), no #4 (excluded), numeric ids only.
  const stored = readAll(dataDir).map((r) => r.issue).sort((a, b) => a - b);
  assert.deepEqual(stored, [2, 3, 5, 6, 7, 10, 11, 12, 13, 14, 15, 16, 24, 26]);
  for (const r of readAll(dataDir)) assert.deepEqual(Object.keys(r), ['id', 'issue', 'payload']);
  assert.equal(loadExclusions(dataDir).keys.size, 1);

  // Accepted comments name the bucket and level.
  const full = outcomes.find((o) => o.issue === 7);
  assert.equal(full.bucket.level, 'full');
  assert.equal(full.bucket.gpu, 'RTX 4070 class');
  assert.match(commentFor(full), /Level: \*\*full\*\*/);
  assert.equal(outcomes.find((o) => o.issue === 13).bucket.gpu, 'RTX 4060 Ti / 3070 tier');
  assert.match(commentFor(outcomes.find((o) => o.issue === 22)), /Refused/);

  const text = readFileSync(join(dataDir, 'aggregate.json'), 'utf8');
  const expectedPath = join(ROOT, 'test', 'expected-aggregate.json');
  if (process.env.UPDATE_EXPECTED) writeFileSync(expectedPath, text);
  assert.equal(text, readFileSync(expectedPath, 'utf8'));

  const agg = JSON.parse(text);
  const json = JSON.stringify(agg);
  for (const id of [101, 102, 103, 105, 106]) assert.ok(!json.includes(String(id)), `account id ${id} leaked`);
  assert.ok(!/issue|login|"id"/.test(json));
});

test('a rebuild with nothing new keeps the file byte for byte, date included', async () => {
  const dataDir = tmpData();
  const ctx = { dataDir, gh: fakeGh(), fetchLog, now: NOW, generated: '2026-11-29' };
  await processTasks([sub(1, 101, pay())], ctx);
  const first = readFileSync(join(dataDir, 'aggregate.json'), 'utf8');
  await processTasks([], { ...ctx, generated: '2026-12-05' });
  assert.equal(readFileSync(join(dataDir, 'aggregate.json'), 'utf8'), first);
});

test('excluding the only contribution leaves an empty aggregate', async () => {
  const dataDir = tmpData();
  const ctx = { dataDir, gh: fakeGh(), fetchLog, now: NOW, generated: '2026-11-29' };
  await processTasks([sub(1, 101, pay())], ctx);
  await processTasks([{ kind: 'exclude', issue: 1 }], ctx);
  const agg = JSON.parse(readFileSync(join(dataDir, 'aggregate.json'), 'utf8'));
  assert.deepEqual(agg.projects, {});
  assert.deepEqual(readAll(dataDir), []);
  assert.equal(serialise(agg), readFileSync(join(dataDir, 'aggregate.json'), 'utf8'));
});

test('an account added to exclusions.json is deleted on the next rebuild', async () => {
  const dataDir = tmpData();
  const ctx = { dataDir, gh: fakeGh(), fetchLog, now: NOW, generated: '2026-11-29' };
  await processTasks([sub(1, 101, pay()), sub(2, 102, pay({ cpu: CPU.b, med: 47 }))], ctx);
  writeFileSync(join(dataDir, 'exclusions.json'), JSON.stringify({ users: [{ id: 101, note: 'asked for deletion' }], launcher_versions: [], contributions: [] }));
  await processTasks([], ctx);
  assert.deepEqual(readAll(dataDir).map((r) => r.id), [102]);
});
