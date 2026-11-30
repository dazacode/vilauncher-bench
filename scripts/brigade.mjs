#!/usr/bin/env node
// Brigade simulation: how far can N coordinated accounts move a bucket's published median?
//
// For each bucket size H (honest accounts, medians drawn around 48 fps with a fixed seed) it adds
// N fake accounts that all report the same extreme median, runs the real aggregation, and prints
// the published median, its shift and the level. Medians move by at most a few honest ranks until
// the fakes are about half the bucket; the table shows where that happens.
//
//   node scripts/brigade.mjs            full table
//   node scripts/brigade.mjs --quick    small table, and exit 1 if the shift is ever non-monotonic
//   node scripts/brigade.mjs --json     machine-readable

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildAggregate } from '../lib/aggregate.mjs';

const args = new Set(process.argv.slice(2));
const quick = args.has('--quick');
const base = JSON.parse(readFileSync(fileURLToPath(new URL('../fixtures/valid/windows-nvidia-full.json', import.meta.url)), 'utf8'));

// Deterministic normal draws (mulberry32 + Box-Muller).
function rng(seed) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return (mean, sd) => mean + sd * Math.sqrt(-2 * Math.log(next() || 1e-12)) * Math.cos(2 * Math.PI * next());
}

const record = (id, med, cpu) => {
  const payload = structuredClone(base);
  payload.fps.med = Math.round(med * 10) / 10;
  payload.cpu = cpu;
  return { id, issue: id, payload };
};

const noExclusions = { users: new Set(), launcherVersions: new Set(), keys: new Map() };

function published(records) {
  const { aggregate } = buildAggregate(records, noExclusions, {}, '2000-01-01');
  const bucket = Object.values(Object.values(aggregate.projects)[0].builds)[0].buckets[0];
  return { med: bucket.fps?.med ?? null, level: bucket.level, n: bucket.n };
}

const sizes = quick ? [5, 20] : [5, 10, 20, 50];
const fakes = quick ? [0, 1, 2, 3, 5] : [0, 1, 2, 3, 4, 5, 7, 10, 15, 25];
const targets = quick ? [120] : [120, 5];
const rows = [];
let monotonic = true;

for (const target of targets) {
  for (const honest of sizes) {
    const draw = rng(honest * 7919 + target);
    const real = Array.from({ length: honest }, (_, i) => record(1000 + i, Math.max(1, draw(48, 6)), `cpu-${i % 4}`));
    const baseline = published(real).med;
    let last = 0;
    for (const n of fakes) {
      // Fakes claim the same PC, so they add accounts but not PCs.
      const fake = Array.from({ length: n }, (_, i) => record(9000 + i, target, 'cpu-fake'));
      const out = published([...real, ...fake]);
      const shift = Math.round((out.med - baseline) * 10) / 10;
      if (Math.abs(shift) < Math.abs(last)) monotonic = false;
      last = shift;
      rows.push({ target, honest, fakes: n, median: out.med, shift, level: out.level });
    }
  }
}

if (args.has('--json')) {
  console.log(JSON.stringify(rows, null, 2));
} else {
  console.log('fake median | honest | fakes | published median | shift | level');
  console.log('----------- | ------ | ----- | ---------------- | ----- | -----');
  for (const r of rows) {
    console.log(`${String(r.target).padStart(11)} | ${String(r.honest).padStart(6)} | ${String(r.fakes).padStart(5)} | ${String(r.median).padStart(16)} | ${String(r.shift).padStart(5)} | ${r.level}`);
  }
}
if (quick && !monotonic) {
  console.error('the shift is not monotonic in the number of fake accounts');
  process.exit(1);
}
