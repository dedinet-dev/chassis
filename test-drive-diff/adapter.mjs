// The converged adapter: brick three (scanIntern / raw encode) feeds
// brick four (unique-anchor candidates, exact-predicate acceptance)
// over a stored-trace Myers gap solver, rendered byte-exactly.
//
// Interning routes: the chassis WASM table is shared by both texts of
// a case so ids compare across them. Two documented fallbacks keep
// the driver total where the chassis contract does not reach:
//   - lone surrogates in either text (UTF-8 byte equality is not
//     code-unit equality there) -> JS Map interning;
//   - more than CAPACITY_SAFE distinct lines in the case (the
//     32,768-slot table's edge) -> JS Map interning.
// Ids only need within-case consistency; the adapter downstream of
// interning is identical on every route.

import { createRequire } from 'node:module';
import { tokenize, myersRuns, acceptedAnchors, renderPatch, appendRun, KEEP } from './lib.mjs';

const require = createRequire(import.meta.url);
const { build } = require('../wasm-gen.js');

const DATA_OFF = 1_048_576;
const CAPACITY_SAFE = 29_000;
/** Cell cap for the exact predicate: (n+1)*(m+1) of a gap. */
export const PREDICATE_CAP = 4_000_000;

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

export function internCase(oldText, newText) {
  const aLines = tokenize(oldText);
  const bLines = tokenize(newText);
  if (hasLoneSurrogate(oldText) || hasLoneSurrogate(newText)) {
    return { aLines, bLines, ...internJS(aLines, bLines), route: 'js-surrogate' };
  }
  // Pre-flight only (untimed, a safety gate — the recipe's capacity
  // contract): count distinct lines before trusting the table.
  const distinct = new Set([...aLines, ...bLines]).size;
  if (distinct > CAPACITY_SAFE) {
    return { aLines, bLines, ...internJS(aLines, bLines), route: 'js-capacity', distinct };
  }
  const enc = new TextEncoder();
  const oldBytes = enc.encode(oldText);
  const newBytes = enc.encode(newText);
  const inst = new WebAssembly.Instance(new WebAssembly.Module(build()), {});
  const ex = inst.exports;
  const mem = ex.mem;
  const align4 = (v) => (v + 3) & ~3;
  const oldOff = DATA_OFF;
  const oldIdsOff = align4(oldOff + oldBytes.length);
  const newOff = align4(oldIdsOff + 4 * aLines.length);
  const newIdsOff = align4(newOff + newBytes.length);
  const end = newIdsOff + 4 * bLines.length;
  if (end > mem.buffer.byteLength) {
    mem.grow(Math.ceil((end - mem.buffer.byteLength) / 65536));
  }
  const u8 = new Uint8Array(mem.buffer);
  u8.set(oldBytes, oldOff);
  const na = ex.scanIntern(oldOff, oldBytes.length, oldIdsOff);
  u8.set(newBytes, newOff);
  const nb = ex.scanIntern(newOff, newBytes.length, newIdsOff);
  if (na !== aLines.length || nb !== bLines.length) {
    throw new Error(`scanIntern line counts ${na}/${nb} != tokenize ${aLines.length}/${bLines.length}`);
  }
  const readIds = (off, count) =>
    new Uint32Array(new Uint8Array(mem.buffer, off, 4 * count).slice().buffer);
  return {
    aLines, bLines,
    aIds: readIds(oldIdsOff, na),
    bIds: readIds(newIdsOff, nb),
    route: 'wasm', distinct,
  };
}

export function newStats() {
  return {
    candidates: 0, chainAccepted: 0, chainRejected: 0, chainCapSkipped: 0,
    middleAnchors: 0, gapAnchors: 0,
    gapD: 0, gapCells: 0, gapsSolved: 0,
    monoD: 0, monoCells: 0,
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
 * The edit runs of the middle (id arrays A, B after prefix/suffix
 * trim), by decomposition:
 *  - middle under the predicate cap: every split point is an exact-
 *    predicate anchor of the whole middle;
 *  - larger middle: unique-id candidates, LIS-chained, each accepted
 *    only if the exact predicate confirms it on the window between
 *    its chain neighbours (over-cap window -> not accepted);
 *  - gaps between accepted anchors are refined with the predicate
 *    again (under cap) and the leaves are solved with stored-trace
 *    Myers.
 */
export function solveMiddle(A, B, stats) {
  const n = A.length;
  const m = B.length;
  const runs = [];
  if (n === 0 && m === 0) return runs;
  const pred = (X, Y) => {
    const t = performance.now();
    const r = acceptedAnchors(X, Y);
    stats.stageMs.anchors += performance.now() - t;
    return r;
  };
  const solveLeaf = (Ag, Bg) => {
    if (Ag.length === 0 && Bg.length === 0) return;
    const c = { cells: 0, D: 0 };
    const t = performance.now();
    const r = myersRuns(Ag, Bg, c);
    stats.stageMs.gaps += performance.now() - t;
    stats.gapCells += c.cells;
    stats.gapD += c.D;
    stats.gapsSolved++;
    for (const run of r) appendRun(runs, run.kind, run.count);
  };

  let anchors = [];
  let wholeMiddlePredicated = false;
  if ((n + 1) * (m + 1) <= PREDICATE_CAP) {
    anchors = pred(A, B);
    stats.middleAnchors += anchors.length;
    wholeMiddlePredicated = true;
  } else {
    const chain = lisChain(uniqueCandidates(A, B));
    stats.candidates += chain.length;
    for (let k = 0; k < chain.length; k++) {
      const c = chain[k];
      const pI = k > 0 ? chain[k - 1].i + 1 : 0;
      const pJ = k > 0 ? chain[k - 1].j + 1 : 0;
      const nI = k + 1 < chain.length ? chain[k + 1].i : n;
      const nJ = k + 1 < chain.length ? chain[k + 1].j : m;
      const Aw = A.subarray(pI, nI);
      const Bw = B.subarray(pJ, nJ);
      if ((Aw.length + 1) * (Bw.length + 1) > PREDICATE_CAP) {
        stats.chainCapSkipped++;
        continue;
      }
      const acc = pred(Aw, Bw);
      if (acc.some(([ai, aj]) => pI + ai === c.i && pJ + aj === c.j)) {
        anchors.push([c.i, c.j]);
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

/** The converged adapter: input {old, new} -> the patch string. */
export function diffAdapter(input, stats = newStats()) {
  const t0 = performance.now();
  const { aLines, bLines, aIds, bIds } = internCase(input.old, input.new);
  stats.stageMs.intern += performance.now() - t0;
  const { pre, suf, A, B } = trimIds(aIds, bIds);
  const runs = [];
  if (pre > 0) appendRun(runs, KEEP, pre);
  for (const r of solveMiddle(A, B, stats)) appendRun(runs, r.kind, r.count);
  if (suf > 0) appendRun(runs, KEEP, suf);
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
