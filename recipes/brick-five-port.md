# Brick five — the production port: widened table, predicate + solver in WASM

Status: BUILT and gated on the bench, 2026-11-29 (sidE's session).
Nothing submitted; the counted diff-speed entry is untouched and its
code was never read. The test-drive adapter now runs its predicate
and its gap solver in WASM; JS keeps orchestration (chaining,
composition, rendering) and both JS implementations remain in
`test-drive-diff/lib.mjs` as the reference oracle and the fallback.

## 1. Final memory layout (module: 4,177 bytes, was 855)

- `[0, 2,097,152)` — intern table: **131,072 slots × 16 B** (was
  32,768). Slot format unchanged: `{ hash|1, off, len, id }`.
- `[2,097,152, 2,097,156)` — intern counter (was 524,288).
- `[4,194,304, ...)` — caller-owned data region (was 1,048,576).
- Memory minimum **128 pages (8 MiB)**, growable (was 64).
- New exports: `myersGap` (fn 6), `anchorsInWindow` (fn 7); `lca`
  (fn 8) is internal, not exported. All brick one/three exports keep
  their semantics; the intern mask widened to 131,071 in both
  `intern` and `scanIntern`.

Caller scratch contracts (documented in the wasm-gen.js header):

- `myersGap(aOff, n, bOff, m, traceOff, traceCap, outOff)`: packed
  V-row trace exactly per the brick-two recipe (row d at entry
  d(d+1)/2), deletion wins ties, parent choices recomputed on the
  backtrack walk exactly as the JS solver does. Returns the chunk
  count, or −1 when (D+1)(D+2)/2 would exceed traceCap — the caller
  falls back to the JS solver for that gap. `out`: `out[0]` = D,
  `out[1]` = cell visits (same counting points as the JS counters),
  then (kind, count) chunk pairs **in backtrack order** (reverse of
  run order); kinds 0 keep / 1 delete / 2 insert. The adapter passes
  traceCap = 2,097,152 entries (8 MiB), so gaps with D ≤ 2,046 solve
  in WASM.
- `anchorsInWindow(aOff, n, bOff, m, scratchOff, outOff, token)`:
  scratch = 7 u32 arrays of (n+1)·(m+1) cells (**28 B/cell**):
  distF, distB, idomF, idomB, one shared depth table (reused by the
  reverse pass), and two mark tables stamped with the caller's
  per-call nonzero `token` (dominator chains are marked, never
  cleared). Returns the accepted-anchor count with (i, j) pairs at
  outOff, or −1 over the cap.
- **PRED_CAP = 1,048,576 cells** — a deliberate change from the JS
  build's ~4M, set by the 28 B/cell scratch (1M cells = 28 MiB).
  Disclosure: see §4 — on the entire gate corpus the change binds
  on **zero** cases.

Adapter per-case layout (from DATA_OFF): old text, old ids, new
text, new ids, predicate scratch (sized
min((aLen+1)·(bLen+1), PRED_CAP) cells), predicate out
(8 B/cell), solver trace (8 MiB), solver out
(8 + 8·(2·(aLen+bLen)+1) B); memory grown once, before any writes.
On the JS interning routes the ids are copied into the same layout,
so the ported stages read identical memory on every route.

## 2. The predicate route — dominators (route (a)), and why it is exact

The JS predicate accepts a diagonal cell (i, j) — A[i] = B[j] — iff
the number of shortest paths from the window's start to the window's
end that pass through the cell's edge equals the total number of
shortest paths, counted in BigInt because the counts explode
combinatorially. WASM has no BigInt, so the port counts nothing.

Route taken: **(a), the counting-free dominator formulation**, over
the window's shortest-path DAG (vertices = grid cells; edges =
deletion, insertion, and matching diagonals whose endpoints lie on
some shortest path, i.e. distF[v] + step + distB[w] = D):

A diagonal edge u→v is accepted iff

1. it lies on some shortest path: distF[u] + distB[v] = D (the
   snake condition, distF/distB are exact u32 edit distances), and
2. u **dominates** the end vertex (every start→end DAG path passes
   through u), and
3. v **post-dominates** the start vertex (every start→end DAG path
   passes through v).

Exactness argument. If every shortest path passes through u and
every shortest path passes through v, then every shortest path
passes through both; any shortest path through u and v must use
the edge u→v itself, because a u⇝v detour inside the DAG costs at
least one deletion/insertion step more than the diagonal's 0, and
splicing the diagonal in would produce a start→end walk shorter
than D — impossible. So "through the edge" ⟺ "through u and
through v", and conditions 2+3 are exactly kitty's product
condition (paths-through = total) restated without counting. The
terminal cell is included naturally: the final snake's head IS the
end vertex, which post-dominates trivially — the corrected
`u <= L` cell accounting carries over unchanged. Dominators in a
DAG are computed in one topological pass per direction (the
dataflow meet — LCA of the on-DAG predecessors under the partial
idom assignment — is already final in topological order); the port
walks cells in increasing, resp. decreasing, (x+y) with an LCA
helper over the idom/depth tables. Distances are bounded by
n + m ≤ 2·PRED_CAP, far inside u32; idom entries are cell indices
< 2^31 under the cap. No overflow is possible anywhere in the
port; nothing is probabilistic.

The empirical gate for the equivalence is §3's agreement run:
578,275 windows, zero divergence from the BigInt predicate.

## 3. Gates — all re-run end to end, all pass

- **Chassis harness** (`node harness.js`): brick one **44,698**
  checks (unchanged), brick three **133,638** checks (unchanged),
  **capacity proof 220,004 checks**: 100,000 distinct lines (plus
  10,000 repeats) interned via scanIntern on the widened table, ids
  matching a JS Map reference, two passes; the previous 30k-unique
  corpus still runs inside brick three's count.
- **Test-drive gates** (`node test-drive-diff/gates.mjs`, WASM
  stages wired in): practice **4/4** byte-identical; fuzz **3,020/
  3,020** vs the kit oracle (16 full-scale + 24 chain-branch + 150
  medium + 800 mutation + 2,000 tiny-alphabet + 30 adversarial).
  The practice audit is **identical to the pre-port JS run**:
  71,863 chain candidates, 71,312 accepted, 551 vetoed, 0
  cap-skipped, 23,767 gap-refinement anchors, 5,952 gaps solved,
  gapD 14,988, gapCells **62,437** (monolith 28,158,917 — the 451×
  cell-visit reduction preserved exactly). In the practice bench:
  **91,782 predicate calls and 5,952 solver calls, 100% WASM, zero
  fallbacks.**
- **Predicate agreement** (`node test-drive-diff/agreement.mjs`):
  every window the ported adapter predicates across practice + the
  full fuzz corpus was replayed through both predicates:
  **578,275 windows compared** (577,953 adapter windows + 322
  synthetic), **970,476 anchors, zero divergence**. The synthetic
  sweep covers tiny randoms, all-same / all-distinct / reversed
  shapes, a 512×512, and cap-edge rectangles — 1023×1023 (exactly
  1,048,576 cells), skinny 1×524,287 and 524,287×1. Over-cap
  contract verified: 1024×1023 and 2000×2000 windows are refused
  (−1 → JS fallback), never answered approximately. The agreement
  run took ~25 minutes of wall time on this throttled VM — the
  BigInt reference over 578k windows is the cost; it is a gate,
  not a runtime path.

## 4. Where the cap change binds — census

Trimmed-middle cell counts over all 3,024 gate cases: **0 middles**
fall in the (1M, 4M] band where the JS build predicated whole and
the port now takes the chain path instead; 44 middles exceed even
the old 4M cap (chain path in both builds); the largest middle is
~1.59 billion cells. So the PRED_CAP reduction is disclosed but,
on this corpus, behaviourally inert — and the practice audit's
identity with the pre-port run (§3) confirms it. The solver's
trace cap (D ≤ 2,046 in WASM) likewise never bound: zero solver
fallbacks across all gates and benchmarks.

## 5. Benchmarks (practice set, median of 7, this VM)

| | JS adapter (test-drive) | WASM-ported adapter |
|---|---|---|
| end-to-end | ~355 ms | **336.6 ms** (runs 422, 367, 337, 359, 327, 335, 329) |
| intern stage | ~131–134 ms | 164.4 ms |
| anchors (predicate) stage | ~110 ms (BigInt) | **49.8 ms** |
| gaps (solver) stage | inside ~115 ms bookkeeping | 9.9 ms |
| render stage | — | 11.3 ms |

Context: monolith baseline 461.5 ms (same run); brick two's full
WASM engine 553 ms (different implementation, historical). D
equality adapter-vs-monolith held on every case, every rep.

Stage movement, honestly:

- **Predicate: ~2.2× faster** (110 → 49.8 ms) — the port's main
  win; 91,782 calls per set now cost ~0.5 µs each.
- **Solver stage: 9.9 ms** for 5,952 gaps — the WASM stored-trace
  solver plus cheaper chunk hand-off; the JS build's leaf solving
  was folded into its ~115 ms of per-case bookkeeping, so no exact
  like-for-like exists, but the direction is unambiguous.
- **Intern stage got SLOWER: ~132 → 164 ms.** Cause, identified:
  the adapter now reserves the worst-case predicate scratch per
  case (28 MiB at the cap, plus 8 MiB predicate-out and 8 MiB
  trace) and grows module memory to fit — for a full-scale case
  that is ~45 MB of freshly zeroed pages per case, booked to the
  intern stage because the layout is built inside internCase. The
  reservation is worst-case (scratch sized by the untrimmed grid
  bound); most windows are far smaller. A future refinement —
  two-pass sizing by the largest window actually predicated, or a
  persistent instance with shared scratch across cases — should
  reclaim most of the ~30 ms. Recorded, not fixed: it does not
  affect any gate, and the net is still positive.
- Unattributed bookkeeping (chaining, unique-candidate Maps, LIS,
  trim, orchestration) is ~101 ms of the 336.6 — comparable to the
  JS build's ~115 ms; the remaining end-to-end gain (~5%) is what
  survives of the predicate/solver wins after the intern
  regression. Absolute numbers on this shared, throttled VM move
  between runs (the harness's brick-one intern route read 0.95×
  today against its recorded 1.27×; scanIntern 1.40× against
  1.25×); the stage directions above were consistent across reps.

## 6. Adapter changes that came with the port

- `CAPACITY_SAFE` raised 29,000 → **100,000** distinct lines: the
  harness now proves 100,000 distinct lines correct through
  scanIntern on the widened table (76% of 131,072 slots); beyond
  that the JS interning route still applies. (The kit distribution
  reaches ~30,333 distinct lines, which the old threshold was
  already uncomfortably close to at full scale.)
- `PREDICATE_CAP` is now the WASM cap, 1,048,576 cells, imported
  from wasm-gen.js so the two can never drift apart.
- Stats gained `predWasmCalls / predFallbacks / solverWasmCalls /
  solverFallbacks`, folded by bench.mjs and printed per run; the
  predicate wrapper carries an `onWindow` hook that agreement.mjs
  uses to harvest windows.
- The solver's chunk hand-off (backtrack-order pairs, reversed and
  merged by the adapter through the same appendRun the JS solver's
  output passes through) reproduces the JS runs exactly — verified
  per-gap in smoke tests (runs, D and cell counts identical) and
  end-to-end by the gates.

## 7. Surprises and compromises, plainly

- The dominator port needed **no counting at all** — but the
  equivalence rests on the splice argument in §2 plus the
  agreement gate; the per-window application remains, as kitty
  labelled it at promotion, an engineering extension whose
  evidence is the corpus, now 578k windows deep.
- The intern-stage regression (§5) is the port's one real cost;
  it is a reservation-policy cost, not a WASM cost.
- The agreement gate's 25-minute runtime is the BigInt oracle's
  price at corpus scale; future agreement runs on new corpora
  should budget for it or sample windows deliberately (sampling
  was NOT used here — every window was compared).
- No compromise was taken on exactness: both ports refuse (−1)
  rather than approximate, both refusals are counted in stats,
  and neither refusal fired anywhere in the gates or benchmarks.
