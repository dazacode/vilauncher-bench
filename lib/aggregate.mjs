// Builds the published aggregate from stored contributions. Deterministic: the same records,
// exclusions, tiers and date give byte-identical output.

import { gpuModel } from './gpu.mjs';
import { isExcluded } from './store.mjs';

export const THRESHOLD = { early: 2, accounts: 5, pcs: 3 };

const r1 = (x) => (x === null ? null : Math.round(x * 10) / 10);
const r2 = (x) => (x === null ? null : Math.round(x * 100) / 100);

/** Quantile with linear interpolation between closest ranks (R type 7, numpy's default). */
export function quantile(values, q) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}
const median = (values) => quantile(values, 0.5);
const share = (hits, total) => (total ? hits / total : null);
const allNull = (obj) => Object.values(obj).every((v) => v === null);

export const bucketCfg = (payload) => ({
  rt: payload.cfg.rt,
  up: payload.cfg.up,
  fg: payload.cfg.fg,
  run: payload.run,
  os: payload.os,
});

export function level(n, pcs) {
  if (n < THRESHOLD.early) return 'none';
  if (n >= THRESHOLD.accounts && pcs >= THRESHOLD.pcs) return 'full';
  return 'early';
}

function stats(records) {
  const payloads = records.map((r) => r.payload);
  const seconds = payloads.reduce((sum, p) => sum + p.len, 0);
  const hours = seconds / 3600;

  const withFps = payloads.filter((p) => p.fps);
  const meds = withFps.map((p) => p.fps.med);
  const fps = withFps.length
    ? {
        med: r1(median(meds)),
        iqr: [r1(quantile(meds, 0.25)), r1(quantile(meds, 0.75))],
        p1: r1(median(withFps.map((p) => p.fps.p1))),
        n: withFps.length,
      }
    : null;

  const crashes = payloads.filter((p) => p.exit === 'crash').length;

  const ram = payloads.map((p) => p.mem.ram).filter((v) => v !== null);
  const vram = payloads.map((p) => p.mem.vram).filter((v) => v !== null);
  const vlim = payloads.map((p) => p.mem.vlim).filter((v) => v !== null);
  const mem = {
    ram_med: r1(median(ram)),
    ram_p90: r1(quantile(ram, 0.9)),
    vram_med: r1(median(vram)),
    vram_p90: r1(quantile(vram, 0.9)),
    vram_limit_share: r2(share(vlim.filter(Boolean).length, vlim.length)),
  };

  const hitRates = payloads
    .filter((p) => p.tel.pmade !== null && p.tel.ploaded !== null && p.tel.pmade + p.tel.ploaded > 0)
    .map((p) => p.tel.ploaded / (p.tel.pmade + p.tel.ploaded));
  const refused = payloads.map((p) => p.tel.prefused).filter((v) => v !== null);
  const devrm = payloads.filter((p) => p.tel.devrm !== null);
  const devrmHours = devrm.reduce((sum, p) => sum + p.len, 0) / 3600;
  const dipsRates = payloads
    .filter((p) => p.tel.dips !== null && p.len > 0)
    .map((p) => p.tel.dips / (p.len / 3600));
  const tel = {
    ttff_med: r1(median(payloads.map((p) => p.tel.ttff).filter((v) => v !== null))),
    pcache_hit_med: r2(median(hitRates)),
    prefused_share: r2(share(refused.filter((v) => v > 0).length, refused.length)),
    devrm_per_hour: devrmHours > 0 ? r2(devrm.reduce((sum, p) => sum + p.tel.devrm, 0) / devrmHours) : null,
    dips_per_hour_med: r2(median(dipsRates)),
  };

  const kpCounts = new Map();
  for (const p of payloads) {
    for (const id of new Set(p.diag.kp)) kpCounts.set(id, (kpCounts.get(id) ?? 0) + 1);
  }
  const kp = Object.fromEntries([...kpCounts.keys()].sort().map((id) => [id, r2(kpCounts.get(id) / payloads.length)]));

  return {
    fps,
    hours: r1(hours),
    crashes_per_hour: hours > 0 ? r2(crashes / hours) : null,
    mem: allNull(mem) ? null : mem,
    tel: allNull(tel) ? null : tel,
    kp,
  };
}

const NONE_STATS = { fps: null, hours: null, crashes_per_hour: null, mem: null, tel: null, kp: null };

const byKey = (entries) => Object.fromEntries([...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));

/**
 * records: stored contributions; exclusions: from store.loadExclusions; tiers: model -> tier
 * name; generated: "YYYY-MM-DD". Returns { aggregate, placement } where placement maps an issue
 * number to the bucket its contribution counts in.
 */
export function buildAggregate(records, exclusions, tiers, generated) {
  const kept = records.filter((r) => !isExcluded(exclusions, r));
  const placement = new Map();

  // project -> build -> cfg json -> records
  const tree = new Map();
  for (const r of kept) {
    const { p, b } = r.payload;
    const cfgKey = JSON.stringify(bucketCfg(r.payload));
    if (!tree.has(p)) tree.set(p, new Map());
    const builds = tree.get(p);
    if (!builds.has(b)) builds.set(b, new Map());
    const cfgs = builds.get(b);
    if (!cfgs.has(cfgKey)) cfgs.set(cfgKey, []);
    cfgs.get(cfgKey).push(r);
  }

  const projects = [];
  for (const [p, builds] of tree) {
    const outBuilds = [];
    for (const [b, cfgs] of builds) {
      const buckets = [];
      for (const [cfgKey, group] of cfgs) {
        // Models with fewer than `early` accounts in this build and configuration roll up to their tier.
        const accountsPerModel = new Map();
        for (const r of group) {
          const model = gpuModel(r.payload.gpu);
          if (!accountsPerModel.has(model)) accountsPerModel.set(model, new Set());
          accountsPerModel.get(model).add(r.id);
        }
        const labelled = new Map();
        for (const r of group) {
          const model = gpuModel(r.payload.gpu);
          const label =
            accountsPerModel.get(model).size < THRESHOLD.early && tiers[model] ? tiers[model] : `${model} class`;
          if (!labelled.has(label)) labelled.set(label, []);
          labelled.get(label).push(r);
        }
        for (const [gpu, list] of labelled) {
          // Every account counts once: its most recent contribution in the bucket.
          const latest = new Map();
          for (const r of list) {
            if (!latest.has(r.id) || latest.get(r.id).issue < r.issue) latest.set(r.id, r);
          }
          const chosen = [...latest.values()].sort((a, b) => a.issue - b.issue);
          const n = chosen.length;
          const pcs = new Set(chosen.map((r) => `${gpuModel(r.payload.gpu)}|${r.payload.cpu}|${r.payload.ram}`)).size;
          const lvl = level(n, pcs);
          const cfg = JSON.parse(cfgKey);
          buckets.push({ cfg, gpu, n, pcs, level: lvl, ...(lvl === 'none' ? NONE_STATS : stats(chosen)) });
          for (const r of list) placement.set(r.issue, { p, b, cfg, gpu, n, pcs, level: lvl });
        }
      }
      buckets.sort((x, y) => {
        const a = JSON.stringify(x.cfg) + x.gpu;
        const c = JSON.stringify(y.cfg) + y.gpu;
        return a < c ? -1 : a > c ? 1 : 0;
      });
      outBuilds.push([b, { buckets }]);
    }
    projects.push([p, { builds: byKey(outBuilds) }]);
  }

  const aggregate = {
    v: 1,
    generated,
    threshold: { ...THRESHOLD },
    tiers: byKey(Object.entries(tiers)),
    projects: byKey(projects),
  };
  return { aggregate, placement };
}

export const today = () => new Date().toISOString().slice(0, 10);

/** The aggregate as written to disk and served. */
export const serialise = (aggregate) => `${JSON.stringify(aggregate, null, 2)}\n`;
