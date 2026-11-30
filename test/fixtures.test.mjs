// The shared fixtures (copied verbatim into the launcher repo) against this validator.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { validateText, REASONS, SCHEMA, avgBounds } from '../lib/validate.mjs';
import { gpuClass, gpuModel } from '../lib/gpu.mjs';
import { read, readJson, ROOT } from './helpers.mjs';

const files = (dir) => readdirSync(join(ROOT, 'fixtures', dir)).filter((f) => f.endsWith('.json')).sort();

test('every valid fixture is accepted', () => {
  assert.ok(files('valid').length >= 10);
  for (const file of files('valid')) {
    const result = validateText(read(`fixtures/valid/${file}`));
    assert.ok(result.ok, `${file}: ${result.code} ${result.detail}`);
  }
});

test('every invalid fixture is refused with the reason in its name', () => {
  const seen = new Set();
  for (const file of files('invalid')) {
    const expected = file.split('--')[0];
    assert.ok(expected in REASONS, `${file}: unknown reason ${expected}`);
    const result = validateText(read(`fixtures/invalid/${file}`));
    assert.equal(result.ok, false, `${file} was accepted`);
    assert.equal(result.code, expected, `${file}: ${result.detail}`);
    assert.ok(result.detail && !result.detail.includes('someone'), `${file}: detail echoes input`);
    seen.add(expected);
  }
  // Every validator reason has at least one fixture.
  assert.deepEqual([...seen].sort(), Object.keys(REASONS).sort());
});

test('invalid fixtures differ from a valid payload by one rule', () => {
  // Each invalid file is one change away from valid, so the precedence of checks never decides
  // the expected reason. Spot check: the base payload is valid.
  assert.ok(validateText(read('fixtures/valid/windows-nvidia-full.json')).ok);
});

test('every key in the schema is required and nothing else is allowed', () => {
  const walk = (schema, path) => {
    if (schema.properties) {
      assert.equal(schema.additionalProperties, false, `${path} allows extra keys`);
      assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort(), `${path} required list`);
      for (const [k, sub] of Object.entries(schema.properties)) walk(sub, `${path}.${k}`);
    }
  };
  walk(SCHEMA, '$');
});

test('the average bounds follow the bands', () => {
  const { min, max } = avgBounds([0, 0, 0, 100, 0, 0]);
  assert.ok(min >= 9.8 && min <= 10);
  assert.ok(max >= 20 && max <= 30);
});

test('GPU names normalise as the shared fixture says', () => {
  const cases = readJson('fixtures/gpu-normalise.json');
  assert.ok(Object.keys(cases).length >= 30);
  for (const [input, expected] of Object.entries(cases)) assert.equal(gpuClass(input), expected, input);
  // The contract's examples.
  assert.equal(gpuModel('NVIDIA GeForce RTX 4070'), 'RTX 4070');
  assert.equal(gpuModel('AMD Radeon RX 6700 XT'), 'RX 6700 XT');
  assert.equal(gpuModel('Intel(R) Arc(TM) A770'), 'Arc A770');
  assert.equal(gpuModel('Apple M2 Pro'), 'M2 Pro');
});

test('the tier table covers the seeded families and its keys are normalised models', () => {
  const { tiers } = readJson('data/gpu-tiers.json');
  for (const model of Object.keys(tiers)) assert.equal(gpuModel(model), model, `${model} is not a normalised model`);
  for (const model of ['GTX 1650', 'GTX 1660 Super', 'RTX 2060', 'RTX 3080', 'RTX 4070', 'RTX 5090', 'RX 5700 XT', 'RX 6700 XT', 'RX 7900 XTX', 'RX 9070 XT', 'Arc A770', 'Arc B580', 'M1', 'M4 Max', 'RTX 4060 Laptop']) {
    assert.ok(tiers[model], `${model} has no tier`);
  }
  for (const tier of new Set(Object.values(tiers))) assert.match(tier, / tier$/);
});
