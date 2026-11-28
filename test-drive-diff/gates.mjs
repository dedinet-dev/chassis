// Correctness gates for the test-drive adapter:
//   1. practice set, byte-identical to practice/reference/expected.json
//   2. differential fuzz vs the kit oracle (makefun-diff 1.0.0)
//   3. anchor audit (accumulated over practice and over the fuzz corpus)
// The monolith baseline is cross-checked against the oracle on every
// corpus except the full-scale one (time), validating the gap solver
// itself independently of the decomposition.

import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { run as oracle } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/oracle.js';
import { streamFor } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/rng.ts';
import { generate } from '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit/program/generator/subject/diff-pairs.mjs';
import { diffAdapter, diffMonolith, newStats } from './adapter.mjs';

const KIT = '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit';

// Deterministic PRNG for my own corpora (mulberry32).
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

const failures = [];
function check(corpus, idx, input, stats, checkMonolith) {
  const want = oracle(input);
  const got = diffAdapter(input, stats);
  let ok = got === want;
  if (!ok) failures.push({ corpus, idx, input, want, got, who: 'adapter' });
  if (checkMonolith) {
    const mono = diffMonolith(input, newStats());
    if (mono !== want) {
      failures.push({ corpus, idx, input, want, got: mono, who: 'monolith' });
      ok = false;
    }
  }
  return ok;
}

function firstDiff(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return i;
  return n;
}

// ---------------------------------------------------------- practice
const practiceStats = newStats();
{
  const cases = JSON.parse(readFileSync(`${KIT}/practice/input/cases.json`, 'utf8'));
  const expected = JSON.parse(readFileSync(`${KIT}/practice/reference/expected.json`, 'utf8'));
  let pass = 0;
  for (let i = 0; i < cases.length; i++) {
    const got = diffAdapter(cases[i].input, practiceStats);
    if (got === expected.cases[i].output) pass++;
    else failures.push({ corpus: 'practice', idx: cases[i].id, input: cases[i].input, want: expected.cases[i].output, got, who: 'adapter' });
  }
  console.log(`practice gate: ${pass}/${cases.length} byte-identical`);
}

// ---------------------------------------------------------- corpora
const corpora = [];

// (a) Full-scale kit-distribution cases, kit Rng + subject generator,
//     several seeds — these exercise the chain/window branch.
{
  const cases = [];
  for (const label of ['test-drive-fuzz-A', 'test-drive-fuzz-B', 'test-drive-fuzz-C', 'test-drive-fuzz-D']) {
    const seed = createHash('sha256').update(label).digest('hex');
    for (let i = 0; i < 4; i++) cases.push(generate(streamFor(seed, 'case', i), i));
  }
  corpora.push({ name: 'kit-distribution full-scale', cases, monolith: false });
}

// (b) Chain-branch medium cases: ~2,600 lines, mostly-unique lines,
//     sparse edits including moved blocks. Middles exceed the
//     predicate cap, so the chain + window path is what runs.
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
  corpora.push({ name: 'chain-branch medium', cases, monolith: true });
}

// (c) Medium random with heavy repeats (whole-middle predicate branch).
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
  corpora.push({ name: 'medium random repeats', cases, monolith: true });
}

// (d) Mutation fuzz on small bases.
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
        // grow or shrink a run of equal lines
        let end = at;
        while (end + 1 < neu.length && neu[end + 1] === neu[at]) end++;
        const delta = rnd() < 0.5 ? 1 : -1;
        if (delta > 0) neu.splice(at, 0, neu[at]);
        else if (end > at) neu.splice(at, 1);
      }
    }
    cases.push({ old: old.join('\n') + (rnd() < 0.2 ? '' : '\n'), new: neu.join('\n') + (rnd() < 0.2 ? '' : '\n') });
  }
  corpora.push({ name: 'mutation fuzz', cases, monolith: true });
}

// (e) Small random over tiny alphabets — tie-break territory.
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
  corpora.push({ name: 'small random tiny alphabet', cases, monolith: true });
}

// (f) Adversarial hand cases.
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
    { old: 'a\na\n', new: 'b\na\nb\n' }, // the extremal-path fixture
    { old: 'b\na\nb\n', new: 'a\na\n' },
    { old: L(['a', '', '', 'b']), new: L(['a', '', 'b']) },
    { old: L(['', '', '']), new: L(['']) },
    { old: L(['', '']), new: L(['', '', '', '']) },
    { old: L(['same', 'same', 'same']), new: L(['same', 'same']) },
    { old: 'a\r\nb\r\nc\r\n', new: 'a\r\nb\nc\r\n' },
    { old: 'a\r\nb\r\n', new: 'a\nb\r\n' },
    { old: L(['one', 'two', 'three'], false), new: L(['one', 'TWO', 'three'], false) },
    { old: L(['one', 'two', 'three']), new: L(['one', 'two', 'three'], false) },
    { old: L(['h1', 'b1', 'b2', 'b3', 't1', 't2']), new: L(['h1', 't1', 't2', 'b1', 'b2', 'b3']) }, // moved block
    { old: L(['h1', 't1', 't2', 'b1', 'b2', 'b3']), new: L(['h1', 'b1', 'b2', 'b3', 't1', 't2']) },
    { old: L(['r', 'r', 'r', 'r', 'mid', 'r', 'r']), new: L(['r', 'r', 'mid', 'r', 'r', 'r', 'r', 'r']) }, // run moved/grown
    { old: L(['a', 'b', 'a', 'b', 'a', 'b']), new: L(['b', 'a', 'b', 'a', 'b', 'a']) }, // alternating repeats
    { old: L(['dup', 'x', 'dup', 'y', 'dup']), new: L(['dup', 'y', 'dup', 'x', 'dup']) },
    { old: 'no newline at all', new: 'no newline at all!' },
    { old: '\n\n\n', new: '\n\n' },
    { old: L(['k']), new: L(['k', 'k', 'k', 'k']) },
  ];
  corpora.push({ name: 'adversarial hand cases', cases, monolith: true });
}

// ---------------------------------------------------------- run fuzz
const fuzzStats = newStats();
let total = 0;
let passed = 0;
for (const corpus of corpora) {
  let cpass = 0;
  for (let i = 0; i < corpus.cases.length; i++) {
    if (check(corpus.name, i, corpus.cases[i], fuzzStats, corpus.monolith)) cpass++;
  }
  total += corpus.cases.length;
  passed += cpass;
  console.log(`fuzz ${corpus.name}: ${cpass}/${corpus.cases.length}`);
}
console.log(`fuzz total: ${passed}/${total} adapter cases byte-identical to the oracle`);

// ---------------------------------------------------------- audit
const audit = (label, s) => {
  console.log(
    `${label}: chain candidates=${s.candidates} accepted=${s.chainAccepted} ` +
    `rejected=${s.chainRejected} cap-skipped=${s.chainCapSkipped} | ` +
    `whole-middle predicate anchors=${s.middleAnchors} | gap refinement anchors=${s.gapAnchors} | ` +
    `gaps solved=${s.gapsSolved} gapD=${s.gapD} gapCells=${s.gapCells}`,
  );
};
audit('audit practice', practiceStats);
audit('audit fuzz    ', fuzzStats);

if (failures.length > 0) {
  writeFileSync(new URL('./failures.json', import.meta.url), JSON.stringify(failures.map((f) => ({
    corpus: f.corpus, idx: f.idx, who: f.who,
    old: f.input.old, new: f.input.new,
    firstDiffAt: firstDiff(f.want, f.got),
    wantHead: f.want.slice(0, 200), gotHead: f.got.slice(0, 200),
  })), null, 2));
  console.log(`FAILURES: ${failures.length} — details in failures.json`);
  for (const f of failures.slice(0, 8)) {
    console.log(`  [${f.corpus} #${f.idx} ${f.who}] old=${f.input.old.length}B new=${f.input.new.length}B firstDiff@${firstDiff(f.want, f.got)}`);
  }
  process.exitCode = 1;
} else {
  console.log('ALL GATES PASS');
}
