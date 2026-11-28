// Test-drive core: faithful stored-trace Myers, the exact
// all-shortest-paths anchor predicate, and the patch renderer.
// Re-authored from the kit's published semantics (RULES.txt and the
// reference's own header comment) — not copied from any entry.
//
// Run kinds, as the patch writes them:
export const KEEP = 0;
export const DEL = 1;
export const INS = 2;
const OPCHAR = ['=', '-', '+'];

/** A text's lines, each with its "\n" (the last without, when the text
 *  does not end in one). The empty text has no lines. */
export function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

export function appendRun(runs, kind, count) {
  if (count <= 0) return;
  const last = runs[runs.length - 1];
  if (last !== undefined && last.kind === kind) last.count += count;
  else runs.push({ kind, count });
}

// ------------------------------------------------------------------
// Stored-trace Myers over line-id arrays A (old) and B (new).
//
// Reproduces the reference's choices exactly: for d = 0, 1, 2, ... and
// each diagonal k = x - y (x, y = lines consumed), the furthest point
// on k comes from diagonal k-1 by a deletion or from k+1 by an
// insertion, whichever reaches further into the old text — the
// deletion on a tie — with a move past either text's end no candidate
// and no edge pruning; then the snake of equal lines is followed
// fully. The first (d, k) whose snake reaches both ends is the
// script. Every V row is stored packed (diagonal k at index (k+d)/2,
// -1 for unreachable); the backtrack recomputes each parent choice
// from the stored rows, which is the same function of the same rows
// the forward pass used.
//
// counters (optional): { cells } accumulates (d, k) steps processed,
// { D } receives the edit count the search terminated at.
export function myersRuns(A, B, counters) {
  const n = A.length;
  const m = B.length;
  const rows = [];
  // d = 0: the snake from the origin along k = 0.
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  rows.push(Int32Array.of(x));
  if (counters) counters.cells += 1;
  let endD = -1;
  let endK = 0;
  if (x === n && x === m) endD = 0;
  for (let d = 1; endD < 0; d++) {
    const prev = rows[d - 1];
    const cur = new Int32Array(d + 1).fill(-1);
    for (let k = -d; k <= d; k += 2) {
      const idx = (k + d) / 2;
      // Deletion parent: prev diagonal k-1, at prev index idx-1.
      // Valid iff the path exists and the step stays inside the old
      // text: parent x (a count) < n.
      let xDel = -1;
      if (idx - 1 >= 0) {
        const pv = prev[idx - 1];
        if (pv >= 0 && pv < n) xDel = pv + 1;
      }
      // Insertion parent: prev diagonal k+1, at prev index idx.
      // Valid iff the path exists and the step stays inside the new
      // text: parent x - k <= m.
      let xIns = -1;
      if (idx <= d - 1) {
        const pv = prev[idx];
        if (pv >= 0 && pv - k <= m) xIns = pv;
      }
      if (counters) counters.cells += 1;
      if (xDel < 0 && xIns < 0) continue; // unreachable, stays -1
      let x0 = xDel >= xIns ? xDel : xIns; // deletion wins ties
      let y0 = x0 - k;
      while (x0 < n && y0 < m && A[x0] === B[y0]) { x0++; y0++; }
      cur[idx] = x0;
      if (x0 === n && y0 === m) { endD = d; endK = k; break; }
    }
    rows.push(cur);
    if (d > n + m) throw new Error('myers: search passed n + m edits');
  }
  if (counters) counters.D = endD;

  // Backtrack from (endD, endK), recomputing each parent choice.
  const chunks = [];
  let d = endD;
  let k = endK;
  while (d > 0) {
    const prev = rows[d - 1];
    const idx = (k + d) / 2;
    const xEnd = rows[d][idx];
    let xDel = -1;
    if (idx - 1 >= 0) {
      const pv = prev[idx - 1];
      if (pv >= 0 && pv < n) xDel = pv + 1;
    }
    let xIns = -1;
    if (idx <= d - 1) {
      const pv = prev[idx];
      if (pv >= 0 && pv - k <= m) xIns = pv;
    }
    let xStep;
    let kind;
    let pk;
    if (xDel >= xIns) { xStep = xDel; kind = DEL; pk = k - 1; }
    else { xStep = xIns; kind = INS; pk = k + 1; }
    const snake = xEnd - xStep;
    if (snake > 0) chunks.push([KEEP, snake]);
    chunks.push([kind, 1]);
    k = pk;
    d--;
  }
  if (rows[0][0] > 0) chunks.push([KEEP, rows[0][0]]);
  chunks.reverse();
  const runs = [];
  for (const [kind, count] of chunks) appendRun(runs, kind, count);
  return runs;
}

// ------------------------------------------------------------------
// The exact anchor predicate for one gap (id arrays A, B).
//
// A matching cell (i, j) — the diagonal step consuming A[i] and B[j]
// — is an accepted anchor iff it lies on ALL shortest paths of the
// gap's edit graph: with d = forward min-edit distances, db =
// backward min-edit distances, D = d at the far corner, fwd/bwd =
// BigInt counts of shortest paths, the cell qualifies iff
//   d[i][j] + db[i+1][j+1] === D
//   and fwd[i][j] * bwd[i+1][j+1] === totalPaths.
// Both conditions are needed: the product alone can coincide with
// the total for a cell off every shortest path.
//
// Counts are only materialised for cells on some shortest path
// (d + db === D); a shortest path's every vertex has that property,
// and a qualifying predecessor of such a vertex does too, so the
// restriction is exact.
export function acceptedAnchors(A, B) {
  const n = A.length;
  const m = B.length;
  if (n === 0 || m === 0) return [];
  const W = m + 1;
  const size = (n + 1) * W;
  const d = new Int32Array(size);
  const db = new Int32Array(size);
  for (let y = 0; y <= m; y++) d[y] = y;
  for (let x = 1; x <= n; x++) {
    d[x * W] = x;
    const row = x * W;
    const up = (x - 1) * W;
    for (let y = 1; y <= m; y++) {
      let best = d[up + y] + 1; // deletion of A[x-1]
      const ins = d[row + y - 1] + 1; // insertion of B[y-1]
      if (ins < best) best = ins;
      if (A[x - 1] === B[y - 1] && d[up + y - 1] < best) best = d[up + y - 1];
      d[row + y] = best;
    }
  }
  for (let x = 0; x <= n; x++) db[x * W + m] = n - x;
  for (let y = 0; y <= m; y++) db[n * W + y] = m - y;
  for (let x = n - 1; x >= 0; x--) {
    const row = x * W;
    const dn = (x + 1) * W;
    for (let y = m - 1; y >= 0; y--) {
      let best = db[dn + y] + 1;
      const ins = db[row + y + 1] + 1;
      if (ins < best) best = ins;
      if (A[x] === B[y] && db[dn + y + 1] < best) best = db[dn + y + 1];
      db[row + y] = best;
    }
  }
  const D = d[n * W + m];
  const onPath = (x, y) => d[x * W + y] + db[x * W + y] === D;
  const fwd = new Array(size).fill(0n);
  const bwd = new Array(size).fill(0n);
  fwd[0] = 1n;
  for (let x = 0; x <= n; x++) {
    const row = x * W;
    const up = (x - 1) * W;
    for (let y = 0; y <= m; y++) {
      if ((x === 0 && y === 0) || !onPath(x, y)) continue;
      let sum = 0n;
      if (x > 0 && d[up + y] + 1 === d[row + y]) sum += fwd[up + y];
      if (y > 0 && d[row + y - 1] + 1 === d[row + y]) sum += fwd[row + y - 1];
      if (x > 0 && y > 0 && A[x - 1] === B[y - 1] && d[up + y - 1] === d[row + y]) sum += fwd[up + y - 1];
      fwd[row + y] = sum;
    }
  }
  bwd[n * W + m] = 1n;
  for (let x = n; x >= 0; x--) {
    const row = x * W;
    const dn = (x + 1) * W;
    for (let y = m; y >= 0; y--) {
      if ((x === n && y === m) || !onPath(x, y)) continue;
      let sum = 0n;
      if (x < n && db[dn + y] + 1 === db[row + y]) sum += bwd[dn + y];
      if (y < m && db[row + y + 1] + 1 === db[row + y]) sum += bwd[row + y + 1];
      if (x < n && y < m && A[x] === B[y] && db[dn + y + 1] === db[row + y]) sum += bwd[dn + y + 1];
      bwd[row + y] = sum;
    }
  }
  const total = fwd[n * W + m];
  const out = [];
  for (let i = 0; i < n; i++) {
    const row = i * W;
    const dn = (i + 1) * W;
    for (let j = 0; j < m; j++) {
      if (A[i] !== B[j]) continue;
      if (d[row + j] + db[dn + j + 1] !== D) continue;
      if (fwd[row + j] * bwd[dn + j + 1] === total) out.push([i, j]);
    }
  }
  return out;
}

// ------------------------------------------------------------------
// The renderer: runs over line arrays a (old) and b (new) -> the
// patch string, per the published format. CONTEXT = 3 kept lines
// around each change run; runs at most 6 kept lines apart share a
// hunk; a change run lists deletions before insertions; a line
// ending its text without "\n" is written with one and followed by
// a "%" line.
const CONTEXT = 3;

function written(op, line) {
  return line.endsWith('\n') ? op + line : `${op}${line}\n%\n`;
}

export function renderPatch(a, b, runs) {
  const n = a.length;
  const m = b.length;
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const r of runs) {
    if (r.kind === KEEP) { o += r.count; p += r.count; continue; }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (r.kind === DEL) { c.dels += r.count; o += r.count; deleted += r.count; }
    else { c.ins += r.count; p += r.count; inserted += r.count; }
  }
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) out.push(written(OPCHAR[KEEP], a[at]));
      for (let i = 0; i < c.dels; i++) out.push(written(OPCHAR[DEL], a[c.o + i]));
      for (let i = 0; i < c.ins; i++) out.push(written(OPCHAR[INS], b[c.p + i]));
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) out.push(written(OPCHAR[KEEP], a[at]));
  }
  return out.join('');
}
