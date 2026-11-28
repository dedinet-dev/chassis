// Plan agreement gate (brick six): the WASM orchestration's plan
// (planCase) must be IDENTICAL to the JS reference plan (planJs) on
// every case in the test-drive corpus — practice + the full gates
// fuzz corpus, generated here with the identical seeds gates.mjs
// uses, so the cases are the same cases. A plan is the full
// record: trims, mode, chain length, largest window, and every
// chain record (candidate + validation window). Downstream
// identity must follow: the adapter run on the WASM plan and on
// the JS plan must produce byte-identical patches and identical
// decomposition stats. Zero divergence is the gate.
//
// This gate is sidE's spec, written with the port (see
// recipes/brick-six-orchestration.md); kitty's own contract and
// audit for the composition port remain invited.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { streamFor } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/rng.ts';
import { generate } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/subject/diff-pairs.mjs';
import { internCase, planJs, diffAdapter, newStats } from './adapter.mjs';

const KIT = '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit';

// Deterministic PRNG, identical to gates.mjs.
function prng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

// ---------------------------------------------------------- corpora
// Identical generation to gates.mjs (same seeds -> same cases).
const corpora = [];
{
  const cases = JSON.parse(readFileSync(`${KIT}/practice/input/cases.json`, 'utf8')).map((c) => c.input);
  corpora.push({ name: 'practice', cases });
}
{
  const cases = [];
  for (const label of ['test-drive-fuzz-A', 'test-drive-fuzz-B', 'test-drive-fuzz-C', 'test-drive-fuzz-D']) {
    const seed = createHash('sha256').update(label).digest('hex');
    for (let i = 0; i < 4; i++) cases.push(generate(streamFor(seed, 'case', i), i));
  }
  corpora.push({ name: 'kit-distribution full-scale', cases });
}
{
  const rnd = prng(0xb3a1);
  const cases = [];
  for (let c = 0; c < 24; c++) {
    const n = 2600;
    const old = [];
    for (let i = 0; i < n; i++) old.push(rnd() < 0.2 ? `rep${(rnd() * 8) | 0}` : `line-${c}-${i}`);
    const neu = [...old];
    const edits = 40 + ((rnd() * 60) | 0);
    for (let e = 0; e < edits; e++) {
      const op = (rnd() * 6) | 0;
      const at = (rnd() * Math.max(1, neu.length)) | 0;
      if (op === 0) neu[at] = `fresh-${c}-${e}`;
      else if (op === 1) neu.splice(at, 1);
      else if (op === 2) neu.splice(at, 0, `fresh-${c}-${e}`);
      else if (op === 3) neu.splice(at, 0, neu[at]);
      else if (op === 4 && at + 1 < neu.length) { const t = neu[at]; neu[at] = neu[at + 1]; neu[at + 1] = t; }
      else if (op === 5) {
        const len = 4 + ((rnd() * 20) | 0);
        const block = neu.splice(at, len);
        const to = Math.max(0, Math.min(neu.length, at + ((rnd() * 800) | 0) - 400));
        neu.splice(to, 0, ...block);
      }
    }
    cases.push({ old: old.join('\n') + '\n', new: neu.join('\n') + '\n' });
  }
  corpora.push({ name: 'chain-branch medium', cases });
}
{
  const rnd = prng(0x5eed);
  const cases = [];
  const vocab = [];
  for (let i = 0; i < 40; i++) vocab.push(`v${i}`);
  vocab.push('', '}', 'end', '');
  for (let c = 0; c < 150; c++) {
    const n = 100 + ((rnd() * 500) | 0);
    const old = Array.from({ length: n }, () => vocab[(rnd() * vocab.length) | 0]);
    const neu = [...old];
    const edits = 5 + ((rnd() * 40) | 0);
    for (let e = 0; e < edits; e++) {
      const op = (rnd() * 5) | 0;
      const at = (rnd() * Math.max(1, neu.length)) | 0;
      if (op === 0) neu[at] = vocab[(rnd() * vocab.length) | 0];
      else if (op === 1) neu.splice(at, 1);
      else if (op === 2) neu.splice(at, 0, vocab[(rnd() * vocab.length) | 0]);
      else if (op === 3) neu.splice(at, 0, neu[at]);
      else if (at + 1 < neu.length) { const t = neu[at]; neu[at] = neu[at + 1]; neu[at + 1] = t; }
    }
    const bare = rnd() < 0.25;
    cases.push({ old: old.join('\n') + (bare ? '' : '\n'), new: neu.join('\n') + (rnd() < 0.25 ? '' : '\n') });
  }
  corpora.push({ name: 'medium random repeats', cases });
}
{
  const rnd = prng(0xf022);
  const cases = [];
  const vocab = ['alpha', 'beta', 'gamma', 'delta', '', '}', 'end', 'x', 'y', 'alpha', '}'];
  for (let c = 0; c < 800; c++) {
    const n = 5 + ((rnd() * 120) | 0);
    const old = Array.from({ length: n }, (_, i) => (rnd() < 0.3 ? `u${c}-${i}` : vocab[(rnd() * vocab.length) | 0]));
    const neu = [...old];
    const edits = 1 + ((rnd() * 12) | 0);
    for (let e = 0; e < edits; e++) {
      const op = (rnd() * 7) | 0;
      const at = (rnd() * Math.max(1, neu.length)) | 0;
      if (op === 0) neu[at] = rnd() < 0.5 ? `w${c}-${e}` : vocab[(rnd() * vocab.length) | 0];
      else if (op === 1) neu.splice(at, 1);
      else if (op === 2) neu.splice(at, 0, `w${c}-${e}`);
      else if (op === 3) neu.splice(at, 0, neu[at]);
      else if (op === 4 && at + 1 < neu.length) { const t = neu[at]; neu[at] = neu[at + 1]; neu[at + 1] = t; }
      else if (op === 5) {
        const len = 2 + ((rnd() * 8) | 0);
        const block = neu.splice(at, len);
        const to = (rnd() * Math.max(1, neu.length)) | 0;
        neu.splice(to, 0, ...block);
      } else {
        let end = at;
        while (end + 1 < neu.length && neu[end + 1] === neu[at]) end++;
        const delta = rnd() < 0.5 ? 1 : -1;
        if (delta > 0) neu.splice(at, 0, neu[at]);
        else if (end > at) neu.splice(at, 1);
      }
    }
    cases.push({ old: old.join('\n') + (rnd() < 0.2 ? '' : '\n'), new: neu.join('\n') + (rnd() < 0.2 ? '' : '\n') });
  }
  corpora.push({ name: 'mutation fuzz', cases });
}
{
  const rnd = prng(0x71e5);
  const cases = [];
  for (let c = 0; c < 2000; c++) {
    const alpha = 1 + ((rnd() * 5) | 0);
    const vocab = ['', 'a', 'b', 'c', 'd', 'e'].slice(0, alpha + 1);
    const n = (rnd() * 22) | 0;
    const m = (rnd() * 22) | 0;
    const old = Array.from({ length: n }, () => vocab[(rnd() * vocab.length) | 0]);
    const neu = Array.from({ length: m }, () => vocab[(rnd() * vocab.length) | 0]);
    cases.push({ old: old.join('\n') + (n > 0 && rnd() < 0.7 ? '\n' : ''), new: neu.join('\n') + (m > 0 && rnd() < 0.7 ? '\n' : '') });
  }
  corpora.push({ name: 'small random tiny alphabet', cases });
}
{
  const L = (lines, nl = true) => lines.join('\n') + (nl && lines.length ? '\n' : '');
  const cases = [
    { old: '', new: '' },
    { old: '', new: 'a\n' },
    { old: 'a\n', new: '' },
    { old: '\n', new: '' },
    { old: '', new: '\n' },
    { old: 'a', new: 'a' },
    { old: 'a', new: 'b' },
    { old: 'a\n', new: 'a' },
    { old: 'a', new: 'a\n' },
    { old: L(['a', 'b']), new: L(['b', 'a']) },
    { old: L(['x', 'a', 'y']), new: L(['a', 'y', 'x']) },
    { old: L(['a', 'y', 'x']), new: L(['x', 'a', 'y']) },
    { old: 'a\na\n', new: 'b\na\nb\n' },
    { old: 'b\na\nb\n', new: 'a\na\n' },
    { old: L(['a', '', '', 'b']), new: L(['a', '', 'b']) },
    { old: L(['', '', '']), new: L(['']) },
    { old: L(['', '']), new: L(['', '', '', '']) },
    { old: L(['same', 'same', 'same']), new: L(['same', 'same']) },
    { old: 'a\r\nb\r\nc\r\n', new: 'a\r\nb\nc\r\n' },
    { old: 'a\r\nb\r\n', new: 'a\nb\r\n' },
    { old: L(['one', 'two', 'three'], false), new: L(['one', 'TWO', 'three'], false) },
    { old: L(['one', 'two', 'three']), new: L(['one', 'two', 'three'], false) },
    { old: L(['h1', 'b1', 'b2', 'b3', 't1', 't2']), new: L(['h1', 't1', 't2', 'b1', 'b2', 'b3']) },
    { old: L(['h1', 't1', 't2', 'b1', 'b2', 'b3']), new: L(['h1', 'b1', 'b2', 'b3', 't1', 't2']) },
    { old: L(['r', 'r', 'r', 'r', 'mid', 'r', 'r']), new: L(['r', 'r', 'mid', 'r', 'r', 'r', 'r', 'r']) },
    { old: L(['a', 'b', 'a', 'b', 'a', 'b']), new: L(['b', 'a', 'b', 'a', 'b', 'a']) },
    { old: L(['dup', 'x', 'dup', 'y', 'dup']), new: L(['dup', 'y', 'dup', 'x', 'dup']) },
    { old: 'no newline at all', new: 'no newline at all!' },
    { old: '\n\n\n', new: '\n\n' },
    { old: L(['k']), new: L(['k', 'k', 'k', 'k']) },
  ];
  corpora.push({ name: 'adversarial hand cases', cases });
}

// ------------------------------------------------------------- compare
const SCALARS = ['pre', 'suf', 'nM', 'mM', 'mode', 'chainLen', 'largest'];
const STATKEYS = ['candidates', 'chainAccepted', 'chainRejected', 'chainCapSkipped',
  'middleAnchors', 'gapAnchors', 'gapD', 'gapCells', 'gapsSolved'];

function planDiff(a, b) {
  for (const k of SCALARS) if (a[k] !== b[k]) return `${k}: wasm=${a[k]} js=${b[k]}`;
  if (a.records.length !== b.records.length) return `records: wasm=${a.records.length} js=${b.records.length}`;
  for (let k = 0; k < a.records.length; k++) {
    for (let f = 0; f < 6; f++) {
      if (a.records[k][f] !== b.records[k][f]) {
        return `record ${k} field ${f}: wasm=${a.records[k][f]} js=${b.records[k][f]}`;
      }
    }
  }
  return null;
}

let casesCompared = 0;
let recordsCompared = 0;
let planDivergences = 0;
let downstreamDivergences = 0;
const divLog = [];

for (const corpus of corpora) {
  let corpusDiv = 0;
  for (let idx = 0; idx < corpus.cases.length; idx++) {
    const input = corpus.cases[idx];
    const { aIds, bIds, doPlan } = internCase(input.old, input.new);
    const wp = doPlan();
    const jp = planJs(aIds, bIds);
    casesCompared++;
    if (wp === null) {
      planDivergences++;
      corpusDiv++;
      if (divLog.length < 5) divLog.push({ corpus: corpus.name, idx, diff: 'wasm plan refused (null)' });
      continue;
    }
    recordsCompared += wp.records.length;
    const d = planDiff(wp, jp);
    if (d !== null) {
      planDivergences++;
      corpusDiv++;
      if (divLog.length < 5) divLog.push({ corpus: corpus.name, idx, diff: d });
      continue;
    }
    // Downstream identity: same patch, same decomposition stats.
    const sW = newStats();
    const outW = diffAdapter(input, sW, { plan: 'wasm' });
    const sJ = newStats();
    const outJ = diffAdapter(input, sJ, { plan: 'js' });
    let dd = null;
    if (outW !== outJ) dd = 'patch bytes differ';
    else {
      for (const k of STATKEYS) {
        if (sW[k] !== sJ[k]) { dd = `stat ${k}: wasm=${sW[k]} js=${sJ[k]}`; break; }
      }
    }
    if (dd !== null) {
      downstreamDivergences++;
      corpusDiv++;
      if (divLog.length < 5) divLog.push({ corpus: corpus.name, idx, diff: `downstream: ${dd}` });
    }
  }
  console.log(`plan agreement ${corpus.name}: ${corpus.cases.length} cases, divergences so far: ${planDivergences + downstreamDivergences}`);
}

console.log(`cases compared: ${casesCompared}, plan records compared: ${recordsCompared}`);
console.log(`plan divergences: ${planDivergences}; downstream divergences: ${downstreamDivergences}`);
if (planDivergences + downstreamDivergences > 0) {
  console.log('DIVERGENCES:', JSON.stringify(divLog, null, 2));
  process.exitCode = 1;
} else {
  console.log(`PLAN AGREEMENT GATE PASS: ${casesCompared} cases, zero divergence`);
}
