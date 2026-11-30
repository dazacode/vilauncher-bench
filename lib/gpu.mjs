// GPU model normalisation, shared with the launcher through fixtures/gpu-normalise.json.
//
// Steps, in order (README "GPU classes" repeats them for other implementations):
//  1. Remove the marks (R), (TM), (C) in any case, and the characters ® ™ ©.
//  2. Cut at the first "/" (OpenGL renderer strings such as "RTX 3060/PCIe/SSE2").
//  3. Remove every parenthesised group, e.g. "(RADV NAVI22)", "(DG2)".
//  4. Split on whitespace. Drop the tokens (case-insensitive) NVIDIA, GeForce, AMD, ATI, Radeon,
//     Intel, Apple, Mesa, GPU, Graphics, Series, with, Design, and any token that is a memory size
//     (digits followed by GB, e.g. 12GB).
//  5. Replace the tokens Max-Q and Mobile (case-insensitive) with Laptop; keep only the first
//     Laptop and move it to the end.
//  6. Give these tokens a fixed case: RTX GTX GT RX XT XTX GRE Ti Super Laptop Arc Pro Max Ultra.
//  7. Join with single spaces. If nothing is left, use the result of steps 1-3 with spaces
//     collapsed instead. The class shown in the aggregate is the model + " class".

const DROP = new Set(['nvidia', 'geforce', 'amd', 'ati', 'radeon', 'intel', 'apple', 'mesa', 'gpu', 'graphics', 'series', 'with', 'design']);
const LAPTOP = new Set(['max-q', 'mobile', 'laptop']);
const CASE = Object.fromEntries(
  ['RTX', 'GTX', 'GT', 'RX', 'XT', 'XTX', 'GRE', 'Ti', 'Super', 'Laptop', 'Arc', 'Pro', 'Max', 'Ultra'].map((t) => [t.toLowerCase(), t]),
);

export function gpuModel(name) {
  let s = String(name)
    .replace(/\((r|tm|c)\)/gi, '')
    .replace(/[®™©]/g, '');
  const slash = s.indexOf('/');
  if (slash >= 0) s = s.slice(0, slash);
  s = s.replace(/\([^()]*\)/g, ' ');
  const cleaned = s.split(/\s+/).filter(Boolean);
  let laptop = false;
  const out = [];
  for (const token of cleaned) {
    const lower = token.toLowerCase();
    if (DROP.has(lower) || /^\d+gb$/i.test(token)) continue;
    if (LAPTOP.has(lower)) {
      laptop = true;
      continue;
    }
    out.push(CASE[lower] ?? token);
  }
  if (laptop && out.length) out.push('Laptop');
  return out.length ? out.join(' ') : cleaned.join(' ');
}

export const gpuClass = (name) => `${gpuModel(name)} class`;
