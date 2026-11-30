// Contribution storage: data/contributions/<project-safe>/<build>.jsonl, one JSON object per
// line: {"id": <numeric GitHub account id>, "issue": <issue number>, "payload": {...}}.
// No logins, names or times. One line per contribution key; a newer one replaces the older.

import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gpuModel } from './gpu.mjs';

/** "owner/name" -> "owner__name", "h:0123..." -> "h_0123...". */
export const projectSafe = (p) => p.replace('/', '__').replace(':', '_');
/** "git:<hash>" -> "git-<hash>.jsonl". */
export const buildFile = (b) => `${b.replace(':', '-')}.jsonl`;

const CFG_ORDER = ['rt', 'up', 'fg', 'preset', 'scale', 'ss', 'msav'];

/** One contribution per (account, project, build, GPU model, launch configuration, OS, runner). */
export function contributionKey(id, payload) {
  const cfg = JSON.stringify(CFG_ORDER.map((k) => payload.cfg[k]));
  return [id, payload.p, payload.b, gpuModel(payload.gpu), payload.os, payload.run ?? '', cfg].join('|');
}

export const keyOf = (record) => contributionKey(record.id, record.payload);

const shardPath = (dataDir, payload) =>
  join(dataDir, 'contributions', projectSafe(payload.p), buildFile(payload.b));

function readShard(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line));
}

function writeShard(path, records) {
  if (!records.length) {
    if (existsSync(path)) rmSync(path);
    return;
  }
  records.sort((a, b) => a.issue - b.issue);
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, `${records.map((r) => JSON.stringify({ id: r.id, issue: r.issue, payload: r.payload })).join('\n')}\n`);
}

function shardPaths(dataDir) {
  const root = join(dataDir, 'contributions');
  if (!existsSync(root)) return [];
  const out = [];
  for (const project of readdirSync(root, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    for (const file of readdirSync(join(root, project.name)).sort()) {
      if (file.endsWith('.jsonl')) out.push(join(root, project.name, file));
    }
  }
  return out.sort();
}

export function readAll(dataDir) {
  return shardPaths(dataDir).flatMap(readShard);
}

/** The records of the same build as `payload` (for the duplicate check). */
export const readBuild = (dataDir, payload) => readShard(shardPath(dataDir, payload));

/** Stores a record, replacing the account's older one with the same key. Returns the replaced records. */
export function addContribution(dataDir, record) {
  const path = shardPath(dataDir, record.payload);
  const key = keyOf(record);
  const records = readShard(path);
  const replaced = records.filter((r) => keyOf(r) === key);
  writeShard(path, [...records.filter((r) => keyOf(r) !== key), record]);
  return replaced;
}

/** Removes every record that `drop(record)` selects. Returns the removed records. */
export function removeWhere(dataDir, drop) {
  const removed = [];
  for (const path of shardPaths(dataDir)) {
    const records = readShard(path);
    const keep = records.filter((r) => !drop(r));
    if (keep.length !== records.length) {
      removed.push(...records.filter((r) => drop(r)));
      writeShard(path, keep);
    }
  }
  // Drop project folders left empty.
  const root = join(dataDir, 'contributions');
  if (existsSync(root)) {
    for (const project of readdirSync(root, { withFileTypes: true })) {
      if (project.isDirectory() && !readdirSync(join(root, project.name)).length) {
        rmSync(join(root, project.name), { recursive: true });
      }
    }
  }
  return removed;
}

const EXCLUSIONS_ABOUT =
  'Reviewed exclusions. users: numeric GitHub account ids whose contributions are deleted and new ones refused (also used for deletion requests). launcher_versions: launcher versions whose measurement was wrong; their contributions are kept but left out of the aggregate, and new ones are refused. contributions: written by the Action when an issue gets the exclude label; a resubmission with the same key stays out. Edit users and launcher_versions by pull request.';

export function loadExclusions(dataDir) {
  const path = join(dataDir, 'exclusions.json');
  const raw = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  return {
    users: new Set((raw.users ?? []).map((u) => Number(typeof u === 'object' ? u.id : u))),
    launcherVersions: new Set(raw.launcher_versions ?? []),
    keys: new Map((raw.contributions ?? []).map((c) => [c.key, c.issue])),
    raw,
  };
}

export function saveExclusions(dataDir, exclusions) {
  const contributions = [...exclusions.keys.entries()]
    .map(([key, issue]) => ({ key, issue }))
    .sort((a, b) => a.issue - b.issue || (a.key < b.key ? -1 : 1));
  const out = {
    _about: EXCLUSIONS_ABOUT,
    users: exclusions.raw.users ?? [],
    launcher_versions: exclusions.raw.launcher_versions ?? [],
    contributions,
  };
  writeFileSync(join(dataDir, 'exclusions.json'), `${JSON.stringify(out, null, 2)}\n`);
}

/** Whether a stored record is left out of the aggregate. */
export const isExcluded = (exclusions, record) =>
  exclusions.users.has(record.id) ||
  exclusions.launcherVersions.has(record.payload.lv) ||
  exclusions.keys.has(keyOf(record));

/** Deletes the records of excluded accounts and excluded keys (launcher versions stay stored). */
export const prune = (dataDir, exclusions) =>
  removeWhere(dataDir, (r) => exclusions.users.has(r.id) || exclusions.keys.has(keyOf(r)));
