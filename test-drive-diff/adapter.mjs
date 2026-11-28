// The converged adapter: brick three (scanIntern / raw encode) feeds
// brick four (unique-anchor candidates, exact-predicate acceptance)
// over a stored-trace Myers gap solver, rendered byte-exactly.
//
// Brick five wiring: the predicate and the gap solver run in WASM
// (anchorsInWindow / myersGap in the chassis module). The JS
// implementations in lib.mjs remain as the reference oracle and as
// the fallback for the two documented over-cap cases (predicate
// window over PRED_CAP cells — unreachable through the branching
// below, which caps every window at PRED_CAP — and solver trace
// overflow); every fallback is counted in the stats, never silent.
//
// Interning routes: the chassis WASM table is shared by both texts of
// a case so ids compare across them. Two documented fallbacks keep
// the driver total where the chassis contract does not reach:
//   - lone surrogates in either text (UTF-8 byte equality is not
//     code-unit equality there) -> JS Map interning;
//   - more than CAPACITY_SAFE distinct lines in the case (the
//     widened 131,072-slot table's proven load) -> JS Map interning.
// On the JS routes the ids are copied into WASM memory afterwards,
// so the ported stages read the same layout on every route. Ids only
// need within-case consistency; the adapter downstream of interning
// is identical on every route.
//
// Brick six wiring: the module instance is PERSISTENT — built once
// per process, its memory grown only to the high-water mark across
// cases (the brick-five scratch regression was per-case growth of
// ~45 MB of freshly zeroed pages; the pages are now zeroed once,
// ever). Two consequences are handled explicitly:
//   - the intern table + counter are reset per case (a 2 MiB fill),
//     so ids stay case-local exactly as with a fresh instance;
//   - the predicate's token stamps live in shared scratch now, so
//     tokens come from a process-monotonic counter — a per-case
//     token restart could collide with a previous case's marks.
// The per-case plan (trim, unique-anchor candidates, LIS chain,
// window list) is computed in WASM by planCase; planJs below is the
// JS reference implementation and the switchable fallback path,
// exactly as lib.mjs's JS predicate/solver served brick five.

import { createRequire } from 'node:module';
import { tokenize, myersRuns, acceptedAnchors, renderPatch, appendRun, KEEP } from './lib.mjs';

const require = createRequire(import.meta.url);
const {
  build,
  COUNT_ADDR,
  DATA_OFF,
  PRED_CAP,
  PRED_SCRATCH_PER_CELL,
  TRACE_CAP_ENTRIES,
  PLAN_SCRATCH_PER_PAIR,
  PLAN_HEADER_U32,
  PLAN_RECORD_U32,
} = require('../wasm-gen.js');

/** The one persistent module instance for this process. */
let SHARED = null;
function sharedInstance() {
  if (SHARED === null) {
    const inst = new WebAssembly.Instance(new WebAssembly.Module(build()), {});
    SHARED = { ex: inst.exports, mem: inst.exports.mem };
  }
  return SHARED;
}

/** Process-monotonic predicate token source (see header note). */
let nextPredToken = 1;
function takePredToken() {
  const t = nextPredToken;
  nextPredToken = nextPredToken >= 0x7ffffffe ? 1 : nextPredToken + 1;
  return t;
}

/** Distinct-line guard for the widened table: the chassis harness
 *  proves 100,000 distinct lines (76% of 131,072 slots) correct
 *  through scanIntern; beyond that the adapter takes the JS route. */
const CAPACITY_SAFE = 100_000;
/** Cell cap for the exact predicate: (n+1)*(m+1) of a window. This
 *  is the WASM predicate's cap (brick five), down from the JS
 *  build's 4M: the port's scratch is 28 bytes per cell, and 1M cells
 *  bounds it at 28 MiB. Windows the old flow predicated whole (a
 *  middle of 1M–4M cells) now take the chain path instead — every
 *  accepted anchor is still exact-predicate-approved, so the
 *  composition theorem keeps the output byte-identical; only the
 *  decomposition granularity changes. */
export const PREDICATE_CAP = PRED_CAP;

const hasLoneSurrogate = (s) =>
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

function internJS(aLines, bLines) {
  const map = new Map();
  const ids = (lines) => {
    const out = new Uint32Array(lines.length);
    for (let i = 0; i < lines.length; i++) {
      let id = map.get(lines[i]);
      if (id === undefined) { id = map.size; map.set(lines[i], id); }
      out[i] = id;
    }
    return out;
  };
  return { aIds: ids(aLines), bIds: ids(bLines) };
}

/**
 * The WASM port: pred / solve over id-array views. A view's start
 * index inside its full array is its byteOffset / 4 (the full arrays
 * are single allocations with byteOffset 0, and every view the
 * adapter builds is a subarray of one of them).
 */
function makePort(ex, mem, L) {
  const u32 = () => new Uint32Array(mem.buffer);
  function pred(Aw, Bw, stats) {
    const t = performance.now();
    const cnt = ex.anchorsInWindow(
      L.aIdsOff + Aw.byteOffset, Aw.length,
      L.bIdsOff + Bw.byteOffset, Bw.length,
      L.scratchOff, L.predOutOff, takePredToken());
    let out;
    if (cnt < 0) {
      stats.predFallbacks++;
      out = acceptedAnchors(Aw, Bw);
    } else {
      stats.predWasmCalls++;
      const arr = u32();
      const base = L.predOutOff >> 2;
      out = new Array(cnt);
      for (let k = 0; k < cnt; k++) out[k] = [arr[base + 2 * k], arr[base + 2 * k + 1]];
    }
    stats.stageMs.anchors += performance.now() - t;
    stats.onWindow?.(Aw, Bw);
    return out;
  }
  function solve(Ag, Bg) {
    const cnt = ex.myersGap(
      L.aIdsOff + Ag.byteOffset, Ag.length,
      L.bIdsOff + Bg.byteOffset, Bg.length,
      L.traceOff, TRACE_CAP_ENTRIES, L.solverOutOff);
    if (cnt < 0) return null;
    const arr = u32();
    const base = L.solverOutOff >> 2;
    const chunks = new Array(cnt);
    for (let k = 0; k < cnt; k++) chunks[k] = [arr[base + 2 + 2 * k], arr[base + 3 + 2 * k]];
    chunks.reverse();
    const runs = [];
    for (const [kind, count] of chunks) appendRun(runs, kind, count);
    return { runs, D: arr[base], cells: arr[base + 1] };
  }
  return { pred, solve };
}

export function internCase(oldText, newText) {
  const aLines = tokenize(oldText);
  const bLines = tokenize(newText);
  const enc = new TextEncoder();
  const oldBytes = enc.encode(oldText);
  const newBytes = enc.encode(newText);
  const { ex, mem } = sharedInstance();
  const align4 = (v) => (v + 3) & ~3;
  const oldOff = DATA_OFF;
  const oldIdsOff = align4(oldOff + oldBytes.length);
  const newOff = align4(oldIdsOff + 4 * aLines.length);
  const newIdsOff = align4(newOff + newBytes.length);
  // Brick six layout: after the ids come the plan regions, then the
  // predicate scratch and predicate out at their FIXED cap sizes,
  // the solver trace at its fixed cap, and the solver out (the only
  // case-sized region left). Memory grows only to the process
  // high-water mark; on every later case this is a no-op.
  const planScratchOff = align4(newIdsOff + 4 * bLines.length);
  const planOutOff = planScratchOff + PLAN_SCRATCH_PER_PAIR * (aLines.length + bLines.length + 2);
  const scratchOff = align4(planOutOff + 4 * (PLAN_HEADER_U32 + PLAN_RECORD_U32 * (Math.min(aLines.length, bLines.length) + 1)));
  const predOutOff = scratchOff + PRED_SCRATCH_PER_CELL * PREDICATE_CAP;
  const traceOff = predOutOff + 8 * PREDICATE_CAP;
  const solverOutOff = traceOff + 4 * TRACE_CAP_ENTRIES;
  const end = solverOutOff + 8 + 8 * (2 * (aLines.length + bLines.length) + 1);
  if (end > mem.buffer.byteLength) {
    mem.grow(Math.ceil((end - mem.buffer.byteLength) / 65536));
  }
  // Reset the intern table + counter for this case: ids must be
  // case-local, exactly as they were with a fresh instance per case.
  // (The scratch / trace / out regions need no clearing: every stage
  // fully writes what it later reads, and the predicate's marks are
  // token-stamped — see anchorsInWindow's contract.)
  new Uint8Array(mem.buffer).fill(0, 0, COUNT_ADDR + 4);
  const readIds = (off, count) =>
    new Uint32Array(new Uint8Array(mem.buffer, off, 4 * count).slice().buffer);
  let aIds;
  let bIds;
  let route;
  let distinct;
  if (hasLoneSurrogate(oldText) || hasLoneSurrogate(newText)) {
    ({ aIds, bIds } = internJS(aLines, bLines));
    route = 'js-surrogate';
  } else {
    // Pre-flight only (untimed in the adapter's own accounting of
    // the WASM stages, a safety gate — the capacity contract):
    // count distinct lines before trusting the table.
    distinct = new Set([...aLines, ...bLines]).size;
    if (distinct > CAPACITY_SAFE) {
      ({ aIds, bIds } = internJS(aLines, bLines));
      route = 'js-capacity';
    } else {
      const u8 = new Uint8Array(mem.buffer);
      u8.set(oldBytes, oldOff);
      const na = ex.scanIntern(oldOff, oldBytes.length, oldIdsOff);
      u8.set(newBytes, newOff);
      const nb = ex.scanIntern(newOff, newBytes.length, newIdsOff);
      if (na !== aLines.length || nb !== bLines.length) {
        throw new Error(`scanIntern line counts ${na}/${nb} != tokenize ${aLines.length}/${bLines.length}`);
      }
      aIds = readIds(oldIdsOff, na);
      bIds = readIds(newIdsOff, nb);
      route = 'wasm';
    }
  }
  if (route !== 'wasm') {
    const arr = new Uint32Array(mem.buffer);
    arr.set(aIds, oldIdsOff >> 2);
    arr.set(bIds, newIdsOff >> 2);
  }
  const port = makePort(ex, mem, {
    aIdsOff: oldIdsOff, bIdsOff: newIdsOff,
    scratchOff, predOutOff, traceOff, solverOutOff,
  });
  // The WASM plan for this case (brick six): planCase over the id
  // arrays in memory, parsed into the same shape planJs returns.
  // Returns null only if the module refuses (it has no refusal
  // path under the caller-sized scratch contract; the branch is
  // the counted-fallback symmetry with the other ports).
  const doPlan = () => {
    const cnt = ex.planCase(oldIdsOff, aLines.length, newIdsOff, bLines.length, planScratchOff, planOutOff);
    if (cnt < 0) return null;
    const arr = new Uint32Array(mem.buffer);
    const base = planOutOff >> 2;
    const [pre, suf, nM, mM, mode, chainLen, largest, windowCount] =
      arr.slice(base, base + PLAN_HEADER_U32);
    const records = [];
    for (let k = 0; k < windowCount; k++) {
      const r = base + PLAN_HEADER_U32 + PLAN_RECORD_U32 * k;
      records.push([arr[r] | 0, arr[r + 1] | 0, arr[r + 2], arr[r + 3], arr[r + 4], arr[r + 5]]);
    }
    return { pre, suf, nM, mM, mode, chainLen, largest, records };
  };
  return { aLines, bLines, aIds, bIds, route, distinct, port, doPlan };
}

export function newStats() {
  return {
    candidates: 0, chainAccepted: 0, chainRejected: 0, chainCapSkipped: 0,
    middleAnchors: 0, gapAnchors: 0,
    gapD: 0, gapCells: 0, gapsSolved: 0,
    monoD: 0, monoCells: 0,
    predWasmCalls: 0, predFallbacks: 0, solverWasmCalls: 0, solverFallbacks: 0,
    planWasmCalls: 0, planFallbacks: 0,
    stageMs: { intern: 0, anchors: 0, gaps: 0, render: 0 },
  };
}

/** Line ids occurring exactly once in A and once in B -> [{i, j}]. */
function uniqueCandidates(A, B) {
  const countA = new Map();
  const countB = new Map();
  const posB = new Map();
  for (let i = 0; i < A.length; i++) countA.set(A[i], (countA.get(A[i]) ?? 0) + 1);
  for (let j = 0; j < B.length; j++) {
    countB.set(B[j], (countB.get(B[j]) ?? 0) + 1);
    posB.set(B[j], j);
  }
  const out = [];
  for (let i = 0; i < A.length; i++) {
    if (countA.get(A[i]) === 1 && countB.get(A[i]) === 1) out.push({ i, j: posB.get(A[i]) });
  }
  return out;
}

/** A longest strictly-increasing-j chain of the candidates (old order). */
function lisChain(cand) {
  const tails = [];
  const parent = new Int32Array(cand.length).fill(-1);
  for (let x = 0; x < cand.length; x++) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cand[tails[mid]].j < cand[x].j) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) parent[x] = tails[lo - 1];
    if (lo === tails.length) tails.push(x);
    else tails[lo] = x;
  }
  const chain = [];
  for (let x = tails[tails.length - 1]; x !== undefined && x >= 0; x = parent[x]) chain.push(cand[x]);
  return chain.reverse();
}

/**
 * The JS reference plan (brick six): the same plan planCase
 * computes, in the same shape — { pre, suf, nM, mM, mode, chainLen,
 * largest, records } where records are [candI, candJ, wI0, wJ0,
 * wI1, wJ1] in middle coordinates (candI = candJ = -1 for the
 * whole-middle window) and largest is the max window cell count
 * (wN + 1) * (wM + 1), saturated at 2^32 - 1. This is the
 * orchestration's reference implementation: solveMiddle consumes
 * either plan source interchangeably, and planagreement.mjs gates
 * the two against each other on the whole corpus.
 */
export function planJs(aIds, bIds) {
  const { pre, suf, A, B } = trimIds(aIds, bIds);
  const nM = A.length;
  const mM = B.length;
  const sat = (a, b) => {
    const p = a * b;
    return p > 0xffffffff ? 0xffffffff : p;
  };
  if ((nM + 1) * (mM + 1) <= PREDICATE_CAP) {
    if (nM === 0 && mM === 0) {
      return { pre, suf, nM, mM, mode: 0, chainLen: 0, largest: 0, records: [] };
    }
    return {
      pre, suf, nM, mM, mode: 0, chainLen: 0,
      largest: sat(nM + 1, mM + 1),
      records: [[-1, -1, 0, 0, nM, mM]],
    };
  }
  const chain = lisChain(uniqueCandidates(A, B));
  const records = chain.map((c, k) => [
    c.i, c.j,
    k > 0 ? chain[k - 1].i + 1 : 0,
    k > 0 ? chain[k - 1].j + 1 : 0,
    k + 1 < chain.length ? chain[k + 1].i : nM,
    k + 1 < chain.length ? chain[k + 1].j : mM,
  ]);
  let largest = 0;
  for (const r of records) {
    largest = Math.max(largest, sat(r[4] - r[2] + 1, r[5] - r[3] + 1));
  }
  return { pre, suf, nM, mM, mode: 1, chainLen: chain.length, largest, records };
}

/**
 * The edit runs of the middle (id arrays A, B after prefix/suffix
 * trim), by decomposition, driven by the brick-six plan (WASM
 * planCase, or the JS reference planJs — identical by gate):
 *  - plan mode whole-middle (middle under the predicate cap):
 *    every split point is an exact-predicate anchor of the whole
 *    middle;
 *  - plan mode chain: the plan's LIS-chained unique-id candidates,
 *    each accepted only if the exact predicate confirms it on the
 *    plan's window between its chain neighbours (over-cap window
 *    -> not accepted);
 *  - gaps between accepted anchors are refined with the predicate
 *    again (under cap) and the leaves are solved with stored-trace
 *    Myers.
 * Predicate and solver calls go through the WASM port; the JS
 * implementations are the fallback (counted, never silent).
 */
export function solveMiddle(A, B, stats, port, plan) {
  const n = A.length;
  const m = B.length;
  const runs = [];
  if (n === 0 && m === 0) return runs;
  const pred = (X, Y) => port.pred(X, Y, stats);
  const solveLeaf = (Ag, Bg) => {
    if (Ag.length === 0 && Bg.length === 0) return;
    const t = performance.now();
    let solved = port.solve(Ag, Bg);
    let cells;
    let D;
    if (solved === null) {
      stats.solverFallbacks++;
      const c = { cells: 0, D: 0 };
      solved = { runs: myersRuns(Ag, Bg, c) };
      cells = c.cells;
      D = c.D;
    } else {
      stats.solverWasmCalls++;
      cells = solved.cells;
      D = solved.D;
    }
    stats.stageMs.gaps += performance.now() - t;
    stats.gapCells += cells;
    stats.gapD += D;
    stats.gapsSolved++;
    for (const run of solved.runs) appendRun(runs, run.kind, run.count);
  };

  let anchors = [];
  let wholeMiddlePredicated = false;
  if (plan.mode === 0) {
    anchors = pred(A, B);
    stats.middleAnchors += anchors.length;
    wholeMiddlePredicated = true;
  } else {
    stats.candidates += plan.chainLen;
    for (const [ci, cj, wI0, wJ0, wI1, wJ1] of plan.records) {
      const Aw = A.subarray(wI0, wI1);
      const Bw = B.subarray(wJ0, wJ1);
      if ((Aw.length + 1) * (Bw.length + 1) > PREDICATE_CAP) {
        stats.chainCapSkipped++;
        continue;
      }
      const acc = pred(Aw, Bw);
      if (acc.some(([ai, aj]) => wI0 + ai === ci && wJ0 + aj === cj)) {
        anchors.push([ci, cj]);
        stats.chainAccepted++;
      } else {
        stats.chainRejected++;
      }
    }
  }

  let prevI = 0;
  let prevJ = 0;
  const solveGap = (gi, gj) => {
    const Ag = A.subarray(prevI, gi);
    const Bg = B.subarray(prevJ, gj);
    if (Ag.length === 0 && Bg.length === 0) return;
    if (!wholeMiddlePredicated && Ag.length > 0 && Bg.length > 0 &&
        (Ag.length + 1) * (Bg.length + 1) <= PREDICATE_CAP) {
      const sub = pred(Ag, Bg);
      if (sub.length > 0) {
        stats.gapAnchors += sub.length;
        let pi = 0;
        let pj = 0;
        for (const [si, sj] of sub) {
          solveLeaf(Ag.subarray(pi, si), Bg.subarray(pj, sj));
          appendRun(runs, KEEP, 1);
          pi = si + 1;
          pj = sj + 1;
        }
        solveLeaf(Ag.subarray(pi), Bg.subarray(pj));
        return;
      }
    }
    solveLeaf(Ag, Bg);
  };
  for (const [ai, aj] of anchors) {
    solveGap(ai, aj);
    appendRun(runs, KEEP, 1);
    prevI = ai + 1;
    prevJ = aj + 1;
  }
  solveGap(n, m);
  return runs;
}

function trimIds(aIds, bIds) {
  const n = aIds.length;
  const m = bIds.length;
  let pre = 0;
  while (pre < n && pre < m && aIds[pre] === bIds[pre]) pre++;
  let suf = 0;
  while (suf < n - pre && suf < m - pre && aIds[n - 1 - suf] === bIds[m - 1 - suf]) suf++;
  return { pre, suf, A: aIds.subarray(pre, n - suf), B: bIds.subarray(pre, m - suf) };
}

/** The converged adapter: input {old, new} -> the patch string.
 *  opts.plan selects the orchestration plan source: 'wasm'
 *  (default, planCase) or 'js' (the planJs reference). The two are
 *  gated identical by planagreement.mjs. */
export function diffAdapter(input, stats = newStats(), opts = {}) {
  const t0 = performance.now();
  const { aLines, bLines, aIds, bIds, port, doPlan } = internCase(input.old, input.new);
  stats.stageMs.intern += performance.now() - t0;
  let plan;
  if (opts.plan === 'js') {
    plan = planJs(aIds, bIds);
  } else {
    plan = doPlan();
    if (plan === null) {
      stats.planFallbacks++;
      plan = planJs(aIds, bIds);
    } else {
      stats.planWasmCalls++;
    }
  }
  const A = aIds.subarray(plan.pre, aIds.length - plan.suf);
  const B = bIds.subarray(plan.pre, bIds.length - plan.suf);
  const runs = [];
  if (plan.pre > 0) appendRun(runs, KEEP, plan.pre);
  for (const r of solveMiddle(A, B, stats, port, plan)) appendRun(runs, r.kind, r.count);
  if (plan.suf > 0) appendRun(runs, KEEP, plan.suf);
  const t1 = performance.now();
  const out = renderPatch(aLines, bLines, runs);
  stats.stageMs.render += performance.now() - t1;
  return out;
}

/** The same-language baseline: the identical stored-trace Myers run
 *  monolithically over the whole (trimmed) case, no anchors. Uses
 *  JS-Map interning — an independent id route, so a byte-agreement
 *  with the adapter also cross-checks interning consistency. */
export function diffMonolith(input, stats = newStats()) {
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const { aIds, bIds } = internJS(aLines, bLines);
  const { pre, suf, A, B } = trimIds(aIds, bIds);
  const runs = [];
  if (pre > 0) appendRun(runs, KEEP, pre);
  const c = { cells: 0, D: 0 };
  for (const r of myersRuns(A, B, c)) appendRun(runs, r.kind, r.count);
  stats.monoCells += c.cells;
  stats.monoD += c.D;
  if (suf > 0) appendRun(runs, KEEP, suf);
  return renderPatch(aLines, bLines, runs);
}
