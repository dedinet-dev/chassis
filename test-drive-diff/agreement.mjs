// Predicate agreement gate (brick five): the WASM predicate's
// accepted-anchor sets must EXACTLY equal the JS BigInt predicate's
// on every window the ported adapter predicates across the practice
// set and the full gates fuzz corpus, plus a synthetic sweep of
// boundary shapes (cap-edge rectangles, skinny windows, degenerate
// contents). Zero divergence is the gate. Also censuses trimmed
// middle sizes to disclose where the WASM cap (1M cells, down from
// the JS build's 4M) changes the decomposition path.

import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { streamFor } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/rng.ts';
import { generate } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/subject/diff-pairs.mjs';
import { tokenize, acceptedAnchors } from './lib.mjs';
import { diffAdapter, newStats, PREDICATE_CAP } from './adapter.mjs';

const require = createRequire(import.meta.url);
const { build, DATA_OFF, PRED_SCRATCH_PER_CELL } = require('../wasm-gen.js');

const KIT = '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit';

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

// ------------------------------------------------- standalone WASM pred
const inst = new WebAssembly.Instance(new WebAssembly.Module(build()), {});
const ex = inst.exports;
const mem = ex.mem;
const A_OFF = DATA_OFF;
const B_OFF = DATA_OFF + 4_194_304;
const SCR_OFF = B_OFF + 4_194_304;
const OUT_OFF = SCR_OFF + PRED_SCRATCH_PER_CELL * PREDICATE_CAP;
const NEED = OUT_OFF + 8 * PREDICATE_CAP;
if (NEED > mem.buffer.byteLength) mem.grow(Math.ceil((NEED - mem.buffer.byteLength) / 65536));
let token = 1;
function wasmAnchors(A, B) {
  const arr = new Uint32Array(mem.buffer);
  arr.set(A, A_OFF >> 2);
  arr.set(B, B_OFF >> 2);
  const cnt = ex.anchorsInWindow(A_OFF, A.length, B_OFF, B.length, SCR_OFF, OUT_OFF, token);
  token = token >= 0x7ffffffe ? 1 : token + 1;
  if (cnt < 0) return null;
  const out = new Array(cnt);
  for (let k = 0; k < cnt; k++) out[k] = [arr[(OUT_OFF >> 2) + 2 * k], arr[(OUT_OFF >> 2) + 2 * k + 1]];
  return out;
}

const sameSet = (a, b) =>
  a.length === b.length && a.every((p, k) => p[0] === b[k][0] && p[1] === b[k][1]);

let compared = 0;
let anchorsTotal = 0;
let divergences = 0;
const divLog = [];
function compare(A, B, where) {
  const js = acceptedAnchors(A, B);
  const wa = wasmAnchors(A, B);
  compared++;
  anchorsTotal += js.length;
  if (wa === null || !sameSet(js, wa)) {
    divergences++;
    if (divLog.length < 5) {
      divLog.push({ where, n: A.length, m: B.length, js: js.slice(0, 8), wasm: wa === null ? 'OVER-CAP' : wa.slice(0, 8) });
    }
  }
}

// --------------------------------------- windows the adapter predicates
let windows = 0;
for (const corpus of corpora) {
  let corpusWindows = 0;
  for (const input of corpus.cases) {
    const stats = newStats();
    const seen = [];
    stats.onWindow = (Aw, Bw) => seen.push([new Uint32Array(Aw), new Uint32Array(Bw)]);
    diffAdapter(input, stats);
    for (const [Aw, Bw] of seen) {
      compare(Aw, Bw, corpus.name);
      corpusWindows++;
    }
  }
  windows += corpusWindows;
  console.log(`agreement ${corpus.name}: ${corpusWindows} windows compared`);
}
console.log(`adapter windows: ${windows} compared, ${anchorsTotal} anchors, divergences: ${divergences}`);

// ------------------------------------------------------- synthetic sweep
{
  const rnd = prng(0xa62ee);
  let synth = 0;
  const before = compared;
  for (let t = 0; t < 300; t++) {
    const alpha = 1 + ((rnd() * 5) | 0);
    const n = (rnd() * 15) | 0;
    const m = (rnd() * 15) | 0;
    const A = new Uint32Array(Array.from({ length: n }, () => (rnd() * alpha) | 0));
    const B = new Uint32Array(Array.from({ length: m }, () => (rnd() * alpha) | 0));
    compare(A, B, 'synthetic tiny');
    synth++;
  }
  for (const [n, m] of [[1, 1], [2, 2], [5, 9], [17, 17], [100, 100], [300, 141]]) {
    compare(new Uint32Array(n).fill(7), new Uint32Array(m).fill(7), 'synthetic all-same');
    compare(
      new Uint32Array(Array.from({ length: n }, (_, i) => i)),
      new Uint32Array(Array.from({ length: m }, (_, i) => i + 100000)),
      'synthetic all-distinct');
    compare(
      new Uint32Array(Array.from({ length: n }, (_, i) => n - i)),
      new Uint32Array(Array.from({ length: m }, (_, i) => i)),
      'synthetic reversed');
    synth += 3;
  }
  // Boundary rectangles: cells exactly at the cap, and just over it.
  const capN = 1023; // (1023+1) * (1023+1) = 1,048,576 = PRED_CAP
  {
    const rndB = prng(0xca9);
    const A = new Uint32Array(Array.from({ length: capN }, () => (rndB() * 3) | 0));
    const B = new Uint32Array(Array.from({ length: capN }, () => (rndB() * 3) | 0));
    compare(A, B, 'synthetic cap-edge 1023x1023');
    synth++;
  }
  compare(
    new Uint32Array(Array.from({ length: 1 }, () => 5)),
    new Uint32Array(Array.from({ length: 524287 }, (_, i) => i % 3)),
    'synthetic cap-edge skinny 1x524287');
  compare(
    new Uint32Array(Array.from({ length: 524287 }, (_, i) => i % 3)),
    new Uint32Array(Array.from({ length: 1 }, () => 5)),
    'synthetic cap-edge skinny 524287x1');
  synth += 2;
  {
    const rndC = prng(0x91d);
    const A = new Uint32Array(Array.from({ length: 512 }, () => (rndC() * 4) | 0));
    const B = new Uint32Array(Array.from({ length: 512 }, () => (rndC() * 4) | 0));
    compare(A, B, 'synthetic 512x512');
    synth++;
  }
  console.log(`synthetic sweep: ${compared - before} windows compared (${synth} shapes)`);
  // Over-cap contract: the port must refuse (-1 -> JS fallback), never guess.
  const over = wasmAnchors(new Uint32Array(1024), new Uint32Array(1023));
  const over2 = wasmAnchors(new Uint32Array(2000), new Uint32Array(2000));
  console.log(`over-cap contract: 1024x1023 -> ${over === null ? '-1 (refused)' : 'ANSWERED?!'}, 2000x2000 -> ${over2 === null ? '-1 (refused)' : 'ANSWERED?!'}`);
  if (over !== null || over2 !== null) divergences++;
}

// ------------------------------------------------------------- census
// Where does the cap change bind? Middles (after trim) whose cell
// count falls in (PRED_CAP, 4M] were predicated whole by the JS
// build; the port takes the chain path for them instead.
function censusMiddle(input) {
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const map = new Map();
  const ids = (lines) => lines.map((s) => {
    let id = map.get(s);
    if (id === undefined) { id = map.size; map.set(s, id); }
    return id;
  });
  const a = ids(aLines);
  const b = ids(bLines);
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  return (a.length - pre - suf + 1) * (b.length - pre - suf + 1);
}
{
  let inBand = 0;
  let overOld = 0;
  let maxCells = 0;
  for (const corpus of corpora) {
    for (const input of corpus.cases) {
      const cells = censusMiddle(input);
      if (cells > maxCells) maxCells = cells;
      if (cells > PREDICATE_CAP && cells <= 4_000_000) inBand++;
      else if (cells > 4_000_000) overOld++;
    }
  }
  console.log(`census: middles in (1M, 4M] cells (path changed by the cap): ${inBand}; middles over the old 4M cap too: ${overOld}; largest middle: ${maxCells.toLocaleString()} cells`);
}

if (divergences > 0) {
  console.log('DIVERGENCES:', JSON.stringify(divLog, null, 2));
  process.exitCode = 1;
} else {
  console.log(`AGREEMENT GATE PASS: ${compared} windows, zero divergence`);
}
