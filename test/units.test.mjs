import { test } from 'node:test';
import assert from 'node:assert/strict';
import { acknowledged, logField, payloadText, sections, LABELS } from '../lib/body.mjs';
import { scanLog, scanLine } from '../lib/scan.mjs';
import { quantile, level } from '../lib/aggregate.mjs';
import { downloadLog, processTasks } from '../lib/ingest.mjs';
import { contributionKey, projectSafe, buildFile } from '../lib/store.mjs';
import { base, fakeGh, formBody, NOW, read, tmpData } from './helpers.mjs';

test('the payload comes from the form field, unfenced', () => {
  const body = formBody({ v: 1 });
  assert.equal(payloadText(body), '{"v":1}');
  assert.ok(acknowledged(body));
  assert.ok(!acknowledged(formBody({ v: 1 }, { ack: false })));
});

test('the payload can be a json bench-v1 block anywhere when the field is empty', () => {
  const body = 'hello\r\n\r\n```json bench-v1\r\n{"v":1}\r\n```\r\nbye';
  assert.equal(payloadText(body), '{"v":1}');
  assert.equal(payloadText('nothing here'), null);
  assert.equal(payloadText('```json\n{"v":1}\n```'), null, 'a plain json block outside the field is not a payload');
});

test('a raw unfenced payload in the field is read too', () => {
  const body = `### ${LABELS.payload}\n\n{"v":1}\n\n### ${LABELS.ack}\n\n- [X] ok`;
  assert.equal(payloadText(body), '{"v":1}');
  assert.equal(sections(body).size, 2);
});

test('the log field keeps attachment links and counts other links', () => {
  const body = formBody({}, { log: '[a.log](https://github.com/user-attachments/files/9/a.log) and http://evil.example/x' });
  const log = logField(body);
  assert.deepEqual(log.urls, ['https://github.com/user-attachments/files/9/a.log']);
  assert.equal(log.foreign, 1);
  assert.deepEqual(logField(formBody({})), { text: '', urls: [], foreign: 0 });
});

test('the scanner finds private data and leaves placeholders and ordinary log lines alone', () => {
  const hits = {
    'C:\\Users\\alice\\AppData\\Local': 'home-path',
    'D:/Users/Bob Smith/game': 'home-path',
    '/home/alice/.local/share/VILauncher': 'home-path',
    '/Users/alice/Library/Application Support': 'home-path',
    'USERNAME=alice': 'user-name',
    'user name: alice': 'user-name',
    'contact alice@example.org': 'email',
    'adapter mac 3c:22:fb:12:34:56': 'mac-address',
    'MAC 3C-22-FB-12-34-56': 'mac-address',
    'connected to 81.2.69.160:443': 'ip-address',
    'peer 2001:db8:85a3::8a2e:370:7334': 'ip-address',
    'fe80::1c2b:3d4e:5f60:7182 link': 'ip-address',
    'install id 3f2504e0-4f89-11d3-9a0c-0305e82c3301': 'guid',
    'Serial Number: 0025_3881_9150_1234': 'serial',
    'serial: ABCD1234EF': 'serial',
    'hwid=PCI-1234-5678': 'serial',
  };
  for (const [line, kind] of Object.entries(hits)) assert.equal(scanLine(line), kind, line);
  const clean = [
    'workspace <private>\\repos\\victory',
    'C:\\Users\\<private>\\AppData',
    '/home/<user>/x',
    'C:\\Users\\Public\\Documents',
    '/Users/Shared/game',
    '%USERPROFILE%\\AppData',
    'victory_gpu::host: 48.0 fps, 20.8 ms/frame',
    'wgpu_hal::dx12::adapter: Device removed',
    'listening on 127.0.0.1:8080 and 192.168.1.20',
    'driver 32.0.15.6094, version 1.2.0.0',
    'Windows 10.0.26100.2314',
    'commit 3f9c2e1a7b4d5c6e8f9a0b1c2d3e4f5a6b7c8d9e',
    'remote git@github.com:owner/repo.git',
    'device id: 0x2786',
    '12:34:56 started, 2026-11-29T12:34:56Z',
    'loopback ::1',
    'GUID 00000000-0000-0000-0000-000000000000',
    'deviceUUID = 0x10de',
  ];
  for (const line of clean) assert.equal(scanLine(line), null, line);
  assert.deepEqual(scanLog('ok\nok\nC:\\Users\\carol\\x'), { kind: 'home-path', line: 3 });
  assert.equal(scanLog('ok\n'), null);
});

test('quantiles interpolate between ranks and levels follow the thresholds', () => {
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5);
  assert.equal(quantile([10], 0.9), 10);
  assert.equal(quantile([1, 2, 3, 4, 5], 0.25), 2);
  assert.equal(quantile([], 0.5), null);
  assert.equal(level(1, 1), 'none');
  assert.equal(level(2, 1), 'early');
  assert.equal(level(5, 2), 'early');
  assert.equal(level(5, 3), 'full');
  assert.equal(level(9, 3), 'full');
});

test('storage names are safe on every OS and the key ignores the measured numbers', () => {
  assert.equal(projectSafe('owner/name'), 'owner__name');
  assert.equal(projectSafe('h:0123456789abcdef'), 'h_0123456789abcdef');
  assert.equal(buildFile('git:abc'), 'git-abc.jsonl');
  const a = base();
  const b = base();
  b.fps.med = 12;
  b.gpu = 'NVIDIA GeForce RTX 4070 (something)';
  assert.equal(contributionKey(1, a), contributionKey(1, b));
  b.cfg.preset = 'quality';
  assert.notEqual(contributionKey(1, a), contributionKey(1, b));
  assert.notEqual(contributionKey(1, a), contributionKey(2, a));
});

test('an issue edited before processing is refused', async () => {
  const dataDir = tmpData();
  const [outcome] = await processTasks(
    [{ kind: 'submit', issue: 1, userId: 5, body: formBody(base()), edited: true }],
    { dataDir, gh: fakeGh(), now: NOW, generated: '2026-11-29' },
  );
  assert.equal(outcome.code, 'edited');
});

const response = (status, { body = '', headers = {} } = {}) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Headers(headers),
  body: (async function* chunks() {
    yield new TextEncoder().encode(body);
  })(),
});

test('log download follows only GitHub redirects and stops at 5 MB', async () => {
  const start = 'https://github.com/user-attachments/files/1/a.log';
  const ok = await downloadLog(start, async (url) =>
    url === start
      ? response(302, { headers: { location: 'https://objects.githubusercontent.com/x' } })
      : response(200, { body: 'hello' }),
  );
  assert.deepEqual(ok, { ok: true, text: 'hello' });
  const away = await downloadLog(start, async () => response(302, { headers: { location: 'https://evil.example/x' } }));
  assert.deepEqual(away, { ok: false, code: 'log-download' });
  const big = await downloadLog(start, async () => response(200, { headers: { 'content-length': String(6 * 1024 * 1024) } }));
  assert.deepEqual(big, { ok: false, code: 'log-size' });
  const streamedBig = await downloadLog(start, async () => response(200, { body: 'x'.repeat(5 * 1024 * 1024 + 1) }));
  assert.deepEqual(streamedBig, { ok: false, code: 'log-size' });
  assert.deepEqual(await downloadLog('https://example.com/a.log'), { ok: false, code: 'log-url' });
  assert.deepEqual(await downloadLog(start, async () => response(404)), { ok: false, code: 'log-download' });
});

test('the issue form and the parser agree on labels and ids', () => {
  const form = read('.github/ISSUE_TEMPLATE/bench.yml');
  for (const label of Object.values(LABELS)) assert.ok(form.includes(`label: ${label}`), `form lacks label ${label}`);
  for (const id of ['payload', 'log']) assert.match(form, new RegExp(`id: ${id}\\b`));
  assert.match(form, /id: payload[\s\S]*?required: true/);
  assert.match(form, /^labels: \[bench\]/m);
  assert.match(read('.github/ISSUE_TEMPLATE/config.yml'), /blank_issues_enabled: false/);
});

test('workflows pin every action by full commit SHA and pass the body only through env', () => {
  for (const name of ['ingest.yml', 'pages.yml', 'ci.yml', 'deploy.yml']) {
    const text = read(`.github/workflows/${name}`);
    for (const m of text.matchAll(/uses:\s*([^\s#]+)/g)) {
      if (m[1].startsWith('./')) continue;
      assert.match(m[1], /@[0-9a-f]{40}$/, `${name}: ${m[1]} is not pinned`);
    }
    assert.match(text, /^permissions:\s*\n\s+contents: read/m, `${name}: default permissions`);
    // Event text is only ever referenced in env: lines.
    for (const line of text.split('\n')) {
      if (/github\.event\.(issue|comment)\.(body|title)/.test(line)) assert.match(line, /^\s+[A-Z_]+: \$\{\{/, `${name}: ${line.trim()}`);
    }
  }
});
