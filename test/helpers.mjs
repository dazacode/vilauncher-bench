import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const read = (path) => readFileSync(join(ROOT, path), 'utf8');
export const readJson = (path) => JSON.parse(read(path));

/** A fresh data folder with the repo's tier table and no contributions or exclusions. */
export function tmpData(exclusions = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bench-'));
  copyFileSync(join(ROOT, 'data', 'gpu-tiers.json'), join(dir, 'gpu-tiers.json'));
  writeFileSync(join(dir, 'exclusions.json'), JSON.stringify({ users: [], launcher_versions: [], contributions: [], ...exclusions }));
  return dir;
}

/** An issue body as GitHub's issue form writes it. */
export function formBody(payload, { log = null, ack = true } = {}) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return [
    '### Payload',
    '',
    '```json',
    text,
    '```',
    '',
    '### Log file (optional)',
    '',
    log ?? '_No response_',
    '',
    '### Public submission',
    '',
    `- [${ack ? 'X' : ' '}] I understand this issue is public and tied to my GitHub account.`,
  ].join('\n');
}

/** A GitHub client that only answers the account lookup. `young` ids are 3 days old. */
export function fakeGh(young = []) {
  return {
    async request(method, path) {
      const m = /^\/user\/(\d+)$/.exec(path);
      if (method === 'GET' && m) {
        const created = young.includes(Number(m[1])) ? '2026-11-26T00:00:00Z' : '2020-01-01T00:00:00Z';
        return { id: Number(m[1]), created_at: created };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
}

export const NOW = Date.parse('2026-11-29T12:00:00Z');
export const base = () => readJson('fixtures/valid/windows-nvidia-full.json');
