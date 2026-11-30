#!/usr/bin/env node
// Rebuilds data/aggregate.json from data/contributions, data/exclusions.json and
// data/gpu-tiers.json. Run from the repo root.
//
//   node scripts/aggregate.mjs            rebuild (dated today, UTC; the old date is kept when
//                                         nothing else changed)
//   node scripts/aggregate.mjs --check    exit 1 if data/aggregate.json is out of date
//                                         (ignores the "generated" date; changes nothing)
//   node scripts/aggregate.mjs --site     rebuild, then copy it to site/aggregate.json

import { copyFileSync, existsSync, readFileSync } from 'node:fs';
import { buildAggregate, serialise, today } from '../lib/aggregate.mjs';
import { loadTiers, rebuild } from '../lib/ingest.mjs';
import { keyOf, loadExclusions, readAll } from '../lib/store.mjs';

const DATA = 'data';
const args = new Set(process.argv.slice(2));

if (args.has('--check')) {
  const path = `${DATA}/aggregate.json`;
  const committed = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const exclusions = loadExclusions(DATA);
  // What prune would delete must not be in the data either.
  const records = readAll(DATA);
  const prunable = records.filter((r) => exclusions.users.has(r.id) || exclusions.keys.has(keyOf(r)));
  const fresh = buildAggregate(records, exclusions, loadTiers(DATA), committed ? JSON.parse(committed).generated : today());
  if (committed === null || serialise(fresh.aggregate) !== committed || prunable.length) {
    console.error('data/aggregate.json is out of date: run node scripts/aggregate.mjs and commit data/');
    process.exit(1);
  }
  console.log('data/aggregate.json is up to date');
} else {
  const { aggregate } = rebuild(DATA);
  if (args.has('--site')) copyFileSync(`${DATA}/aggregate.json`, 'site/aggregate.json');
  console.log(`data/aggregate.json: ${Object.keys(aggregate.projects).length} project(s)`);
}
