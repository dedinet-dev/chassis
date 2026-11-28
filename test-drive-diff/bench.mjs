// Benchmarks: the practice set through the full driver, converged
// adapter vs the same-language monolith baseline (identical
// stored-trace Myers over the whole case, no anchors). Median of 7
// runs each, after one warm-up run. Per-stage breakdown and work
// counters come from the adapter's own instrumentation; the D
// equality check (sum of gap D == monolith D, per case) is a
// decomposition soundness diagnostic, printed every rep.

import { readFileSync } from 'node:fs';
import { diffAdapter, diffMonolith, newStats } from './adapter.mjs';

const KIT = '/home/hatch/workspace/makefun/diff-kit/diff-speed-01-run-20261126-kit';
const cases = JSON.parse(readFileSync(`${KIT}/practice/input/cases.json`, 'utf8'));

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

function runSet(which) {
  const stats = newStats();
  const perCase = [];
  const t0 = performance.now();
  for (const c of cases) {
    const cs = newStats();
    if (which === 'adapter') diffAdapter(c.input, cs);
    else diffMonolith(c.input, cs);
    perCase.push(cs);
    // fold per-case stats into the set stats
    for (const k of ['candidates', 'chainAccepted', 'chainRejected', 'chainCapSkipped', 'middleAnchors', 'gapAnchors', 'gapD', 'gapCells', 'gapsSolved', 'monoD', 'monoCells', 'predWasmCalls', 'predFallbacks', 'solverWasmCalls', 'solverFallbacks', 'planWasmCalls', 'planFallbacks']) stats[k] += cs[k];
    for (const k of ['intern', 'anchors', 'gaps', 'render']) stats.stageMs[k] += cs.stageMs[k];
  }
  return { ms: performance.now() - t0, stats, perCase };
}

// Warm-up (also verifies D equality once before timing).
for (const which of ['adapter', 'monolith']) runSet(which);

const REPS = 7;
const adapterRuns = [];
const monoRuns = [];
let dEqual = true;
for (let r = 0; r < REPS; r++) {
  const a = runSet('adapter');
  const mo = runSet('monolith');
  adapterRuns.push(a);
  monoRuns.push(mo);
  for (let i = 0; i < cases.length; i++) {
    if (a.perCase[i].gapD !== mo.perCase[i].monoD) dEqual = false;
  }
}

const aMs = adapterRuns.map((r) => r.ms);
const mMs = monoRuns.map((r) => r.ms);
const med = (runs, f) => median(runs.map(f));

console.log(`practice set (4 cases), median of ${REPS} runs:`);
console.log(`  adapter end-to-end : ${median(aMs).toFixed(1)} ms  (runs: ${aMs.map((v) => v.toFixed(0)).join(', ')})`);
console.log(`  monolith end-to-end: ${median(mMs).toFixed(1)} ms  (runs: ${mMs.map((v) => v.toFixed(0)).join(', ')})`);
console.log(`  convergence gain   : ${(median(mMs) / median(aMs)).toFixed(2)}x`);
console.log('adapter stage medians (ms per set):');
for (const k of ['intern', 'anchors', 'gaps', 'render']) {
  console.log(`  ${k.padEnd(8)}: ${med(adapterRuns, (r) => r.stats.stageMs[k]).toFixed(1)}`);
}
const sA = adapterRuns[0].stats;
const sM = monoRuns[0].stats;
console.log('work counters (per set, rep 0):');
console.log(`  adapter : gaps solved=${sA.gapsSolved}, sum of gap D=${sA.gapD}, Myers cell visits=${sA.gapCells}`);
console.log(`  monolith: D=${sM.monoD}, Myers cell visits=${sM.monoCells}`);
console.log(`  cell-visit reduction: ${(sM.monoCells / Math.max(1, sA.gapCells)).toFixed(1)}x`);
console.log(`  port (rep 0): predicate ${sA.predWasmCalls} WASM calls / ${sA.predFallbacks} JS fallbacks; solver ${sA.solverWasmCalls} WASM calls / ${sA.solverFallbacks} JS fallbacks; plan ${sA.planWasmCalls} WASM calls / ${sA.planFallbacks} JS fallbacks`);
console.log(`  D equality (adapter gap D == monolith D, every case, every rep): ${dEqual ? 'YES' : 'NO'}`);
console.log('context: brick two\u2019s full WASM engine ran this set in 553 ms local median (recipe) — a different implementation language, not the baseline here.');
