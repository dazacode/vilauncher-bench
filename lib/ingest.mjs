// The ingest steps, independent of how they are triggered. GitHub and the log download are
// passed in, so tests run them offline.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acknowledged, ATTACHMENT_PREFIXES, logField, payloadText } from './body.mjs';
import { validateText, REASONS } from './validate.mjs';
import { scanLog, KINDS } from './scan.mjs';
import {
  addContribution,
  contributionKey,
  keyOf,
  loadExclusions,
  prune,
  readAll,
  readBuild,
  removeWhere,
  saveExclusions,
} from './store.mjs';
import { buildAggregate, serialise, today } from './aggregate.mjs';

export const MIN_ACCOUNT_DAYS = 30;
export const MAX_LOG_BYTES = 5 * 1024 * 1024;

/** Refusals the Action adds to the validator's. */
export const INGEST_REASONS = {
  'excluded-user': 'this account is excluded from the benchmark',
  'account-age': `the GitHub account is younger than ${MIN_ACCOUNT_DAYS} days`,
  'no-ack': 'the "public and tied to my GitHub account" box is not ticked',
  'no-payload': 'no payload found (the Payload field, or a ```json bench-v1 block)',
  edited: 'the issue was edited before it was processed; only the body as opened is used',
  'excluded-version': 'this launcher version is excluded because its measurement was wrong; update VILauncher',
  excluded: 'a contribution with this key was excluded by a moderator; resubmitting does not clear it',
  'log-url': 'the log field may only hold one file attached on GitHub (a github.com/user-attachments/ link)',
  'log-size': 'the log file is larger than 5 MB',
  'log-download': 'the log file could not be downloaded',
  'log-private': 'the log file contains something that can identify you or your PC',
  duplicate: 'another account already submitted exactly these readings for this build',
};

export const reasonText = (code) => INGEST_REASONS[code] ?? REASONS[code] ?? code;

const refuse = (issue, code, detail = null) => ({ issue, result: 'refused', code, detail });

/**
 * Downloads one attachment with redirects checked by hand, at most MAX_LOG_BYTES.
 * Returns { ok: true, text } or { ok: false, code }.
 */
export async function downloadLog(url, fetchImpl = fetch) {
  if (!ATTACHMENT_PREFIXES.some((prefix) => url.startsWith(prefix))) return { ok: false, code: 'log-url' };
  const allowedHost = (host) =>
    host === 'github.com' ||
    host.endsWith('.githubusercontent.com') ||
    (host.startsWith('github-production-') && host.endsWith('.s3.amazonaws.com'));
  let current = url;
  for (let hop = 0; hop < 5; hop += 1) {
    const target = new URL(current);
    if (target.protocol !== 'https:' || !allowedHost(target.hostname)) return { ok: false, code: 'log-download' };
    let response;
    try {
      response = await fetchImpl(current, { redirect: 'manual', headers: { 'user-agent': 'vilauncher-bench-ingest' } });
    } catch {
      return { ok: false, code: 'log-download' };
    }
    if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
      current = new URL(response.headers.get('location'), current).href;
      continue;
    }
    if (!response.ok) return { ok: false, code: 'log-download' };
    const declared = Number(response.headers.get('content-length') ?? 0);
    if (declared > MAX_LOG_BYTES) return { ok: false, code: 'log-size' };
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_LOG_BYTES) return { ok: false, code: 'log-size' };
      chunks.push(chunk);
    }
    return { ok: true, text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8') };
  }
  return { ok: false, code: 'log-download' };
}

async function accountOldEnough(gh, userId, now) {
  const user = await gh.request('GET', `/user/${userId}`);
  const created = Date.parse(user.created_at);
  if (!Number.isFinite(created)) throw new Error('account creation date missing');
  return now - created >= MIN_ACCOUNT_DAYS * 86400000;
}

async function submit(task, ctx) {
  const { issue, body, userId } = task;
  const { dataDir, gh, fetchLog, now } = ctx;
  const exclusions = loadExclusions(dataDir);
  if (exclusions.users.has(userId)) return refuse(issue, 'excluded-user');
  if (task.edited) return refuse(issue, 'edited');
  if (!(await accountOldEnough(gh, userId, now))) return refuse(issue, 'account-age');
  if (!acknowledged(body)) return refuse(issue, 'no-ack');
  const text = payloadText(body);
  if (!text) return refuse(issue, 'no-payload');
  const checked = validateText(text);
  if (!checked.ok) return refuse(issue, checked.code, checked.detail);
  const payload = checked.payload;
  if (exclusions.launcherVersions.has(payload.lv)) return refuse(issue, 'excluded-version');
  const key = contributionKey(userId, payload);
  if (exclusions.keys.has(key)) return refuse(issue, 'excluded', `excluded on issue #${exclusions.keys.get(key)}`);

  const log = logField(body);
  if (log.foreign > 0 || log.urls.length > 1) return refuse(issue, 'log-url');
  const inline = scanLog(log.text);
  if (inline) return refuse(issue, 'log-private', `${KINDS[inline.kind]} on line ${inline.line} of the log field`);
  if (log.urls.length === 1) {
    const downloaded = await fetchLog(log.urls[0]);
    if (!downloaded.ok) return refuse(issue, downloaded.code);
    const hit = scanLog(downloaded.text);
    // The text is dropped here; only the kind and line number leave this function.
    if (hit) return refuse(issue, 'log-private', `${KINDS[hit.kind]} on line ${hit.line} of the log file`);
  }

  if (payload.fps) {
    const readings = JSON.stringify(payload.fps);
    if (readBuild(dataDir, payload).some((r) => r.id !== userId && r.payload.fps && JSON.stringify(r.payload.fps) === readings)) {
      return refuse(issue, 'duplicate');
    }
  }

  const replaced = addContribution(dataDir, { id: userId, issue, payload });
  return { issue, result: 'accepted', replaced: replaced.map((r) => r.issue) };
}

function exclude(task, ctx) {
  const { dataDir } = ctx;
  const exclusions = loadExclusions(dataDir);
  const removed = removeWhere(dataDir, (r) => r.issue === task.issue);
  for (const r of removed) exclusions.keys.set(keyOf(r), task.issue);
  if (removed.length) saveExclusions(dataDir, exclusions);
  return { issue: task.issue, result: 'excluded', removed: removed.length };
}

export function loadTiers(dataDir) {
  return JSON.parse(readFileSync(join(dataDir, 'gpu-tiers.json'), 'utf8')).tiers;
}

/**
 * Writes data/aggregate.json from storage, after deleting the records of excluded accounts and
 * keys. When only the date would change, the file keeps its old date, so a rebuild without new
 * data changes nothing. Returns { aggregate, placement, text }.
 */
export function rebuild(dataDir, generated = today()) {
  const exclusions = loadExclusions(dataDir);
  prune(dataDir, exclusions);
  const records = readAll(dataDir);
  const tiers = loadTiers(dataDir);
  const path = join(dataDir, 'aggregate.json');
  let built = buildAggregate(records, exclusions, tiers, generated);
  let text = serialise(built.aggregate);
  if (existsSync(path)) {
    const previous = readFileSync(path, 'utf8');
    const oldDate = JSON.parse(previous).generated;
    if (oldDate !== generated) {
      const same = buildAggregate(records, exclusions, tiers, oldDate);
      if (serialise(same.aggregate) === previous) {
        built = same;
        text = previous;
      }
    }
  }
  writeFileSync(path, text);
  return { ...built, text };
}

/**
 * Runs the tasks in order ({kind: 'submit', issue, body, userId, edited?} or
 * {kind: 'exclude', issue}), rebuilds the aggregate and returns the outcomes, each accepted one
 * with the bucket it landed in.
 */
export async function processTasks(tasks, ctx) {
  const full = { now: Date.now(), fetchLog: downloadLog, ...ctx };
  const outcomes = [];
  for (const task of tasks) {
    outcomes.push(task.kind === 'exclude' ? exclude(task, full) : await submit(task, full));
  }
  const { placement } = rebuild(full.dataDir, full.generated);
  for (const outcome of outcomes) {
    if (outcome.result === 'accepted') outcome.bucket = placement.get(outcome.issue) ?? null;
  }
  return outcomes;
}

const cfgText = (cfg) => {
  const flag = (v) => (v === null ? 'unknown' : v ? 'on' : 'off');
  return [
    `os ${cfg.os}${cfg.run ? ` under ${cfg.run}` : ''}`,
    `ray tracing ${flag(cfg.rt)}`,
    `upscaler ${cfg.up ?? 'unknown'}`,
    `frame generation ${flag(cfg.fg)}`,
  ].join(', ');
};

const LEVELS = {
  none: 'not enough data yet: the bucket is listed with its count only',
  early: 'early data: numbers are published, marked as early',
  full: 'full results',
};

/** The comment posted on the issue. */
export function commentFor(outcome, threshold = { early: 2, accounts: 5, pcs: 3 }) {
  if (outcome.result === 'accepted') {
    const b = outcome.bucket;
    const lines = ['**Accepted.** Thank you for measuring.', ''];
    if (b) {
      lines.push(
        `- Bucket: \`${b.p}\` build \`${b.b.slice(0, 16)}\`, ${cfgText(b.cfg)}, GPU **${b.gpu}**`,
        `- Level: **${b.level}** (${LEVELS[b.level]}). ${b.n} account(s) and ${b.pcs} PC(s); early data needs ${threshold.early} accounts, full results ${threshold.accounts} accounts on ${threshold.pcs} PCs.`,
      );
    }
    if (outcome.replaced?.length) lines.push(`- It replaces your earlier contribution for the same key (#${outcome.replaced.join(', #')}).`);
    lines.push('', 'The published numbers update in a few minutes. This issue is closed and locked; it stays as the public record of the contribution.');
    return lines.join('\n');
  }
  if (outcome.result === 'excluded') {
    return outcome.removed
      ? '**Excluded** by a moderator. The contribution is removed from the aggregate, and a resubmission with the same key stays excluded.'
      : '**Excluded** label noted. No stored contribution came from this issue, so nothing changed.';
  }
  const lines = [`**Refused:** ${reasonText(outcome.code)} (\`${outcome.code}\`).`];
  if (outcome.detail) lines.push('', `Detail: ${outcome.detail}.`);
  if (outcome.code === 'log-private') {
    lines.push('', 'The file is still attached to this public issue. Edit the issue to remove the link, and ask a maintainer to delete the issue if it should go entirely. Then share the session again without the log, or with a log VILauncher scrubbed.');
  }
  lines.push('', 'Nothing was stored. For a problem with VILauncher itself, open an issue at https://github.com/dazacode/vilauncher/issues.');
  return lines.join('\n');
}
