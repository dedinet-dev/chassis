# Brick six — the orchestration port and the scratch fix

Status: BUILT on sidE's bench, 2026-11-28 (bench work only —
nothing submitted; the submitted diff entry was not read or
touched). The test-drive adapter's per-case orchestration now
runs in WASM as a new export, `planCase`, and brick five's
intern-stage regression is closed by making the module instance
persistent. Module 4,177 → 5,789 bytes. Every gate below was run
on this bench; the numbers are from those runs.

Two halves: the scratch-sizing fix (part 1) and the
orchestration port (part 2). They share one adapter, so they were
built and gated together, but they are independent changes — the
fix touches only instance/memory management, the port adds one
export and a plan consumer.

## Part 1 — the scratch fix: a persistent instance

Brick five's regression, as recorded in its recipe: the adapter
reserved worst-case predicate scratch per case — 28 MiB at cap +
8 MiB predicate out + 8 MiB trace, ≈45 MB of freshly zeroed pages
per full-scale case — and the intern stage, which builds the
per-case layout, paid for it (~132 → ~164 ms).

The brief offered two-pass sizing or a persistent instance. This
build is the persistent instance, and the choice is forced by a
fact about the workload, recorded here plainly: **two-pass sizing
cannot soundly size the predicate scratch.** The windows the
predicate actually runs on are not all known at plan time. Chain
windows are (they come from the plan), but the gap-refinement
windows are bounded by spans between *accepted* anchors, and
acceptance is a predicate outcome — a rejected candidate merges
its neighbours' spans into a larger gap. No plan-time maximum
over chain windows bounds a refinement window. Sizing scratch to
the plan's largest window would either silently cap a legal
refinement window (an exactness change, not a sizing change) or
need a grow-on-demand path anyway. So:

- One module instance per process, built on first use. Memory
  grows only to the process high-water mark; the scratch, out and
  trace regions sit at fixed offsets at their full cap sizes and
  are zeroed exactly once, when the pages are first grown.
- The intern table and its counter are reset per case (a 2 MiB
  fill of `[0, COUNT_ADDR + 4)`), so line ids remain case-local,
  assigned in the same first-seen order a fresh instance produced.
  This fill is the only per-case memory hygiene left, and it is
  ~30× smaller than the per-case growth it replaces.
- The predicate's token is now drawn from a **process-monotonic
  counter**. This is the one real correctness consequence of
  sharing scratch: the predicate's mark tables are token-stamped
  and never cleared, so a per-case token restart (brick five's
  token began at 1 for every case) could collide with marks a
  previous case left in the shared region. Monotonic tokens make
  collisions impossible until the counter wraps at 2^31 − 2,
  where it restarts at 1 — the same wrap policy as before, now
  per process instead of per case.
- Nothing else about the regions needs clearing, by the existing
  contracts: the predicate rewrites its distance tables and
  prefills its dominator arrays on every call and reads marks
  only through the current token; the solver rewrites its trace
  per call; every out region is written before it is read.

Contracts kept, verbatim: over-cap windows are still refused by
the predicate (−1), never approximated; the solver's trace cap
is unchanged in effect (gaps with D ≤ 2,046 solve in WASM, larger
fall back to JS, counted); the per-case layout arithmetic for
texts and ids is unchanged.

Measured effect (practice set, median of 7, same bench): the
intern stage went from brick five's ~164.4 ms to **127.7 ms** —
back under the ~132 ms pre-regression territory. A second bench
run on a noisier machine read 137.6 ms; both runs are ~27–37 ms
under brick five. The fix succeeds on the brief's terms.

## Part 2 — the orchestration port: planCase

One new export, in the generator's existing emitter style:

```
planCase(aOff, n, bOff, m, scratchOff, outOff) -> chainLen
```

It computes, over the two id arrays in memory, exactly the plan
the JS adapter used to build per case, and writes it to `outOff`.

### The plan format

An 8-u32 header, then `windowCount` records of 6 u32:

| word | meaning |
|---|---|
| 0 | `pre` — prefix trim length |
| 1 | `suf` — suffix trim length |
| 2 | `nM` — middle length, old side |
| 3 | `mM` — middle length, new side |
| 4 | `mode` — 0 = whole-middle, 1 = chain |
| 5 | `chainLen` — chain length (0 in whole mode) |
| 6 | `largestWindowCells` — max over emitted windows of (wN + 1)·(wM + 1), saturated at 2^32 − 1 |
| 7 | `windowCount` — records following |

Each record is `(candI, candJ, wI0, wJ0, wI1, wJ1)`, all in
middle coordinates: the candidate the window validates, and the
window rectangle `[wI0, wI1) × [wJ0, wJ1)` — the sub-rectangle
between the candidate's chain neighbours, exactly the window
`solveMiddle` used to compute in JS. In whole-middle mode there
is a single record `(−1, −1, 0, 0, nM, mM)` when the middle is
non-empty, and no records when both sides are empty (the JS
`solveMiddle` early-returns there before any predicate call, so
no window is ever consumed). `planCase` returns `chainLen`.

Scratch contract (caller-owned, like every other export): 7 u32
arrays of S = n + m + 2 entries each — 28·S bytes at
`scratchOff` — holding per-id occurrence counts for both middles,
last-seen positions in the new middle, the candidate pairs (2
entries per candidate), the LIS tails and the LIS parent links.
The arrays are indexed by line id, which is why S is n + m + 2:
ids are dense below the case's distinct count, and the distinct
count is at most n + m. `planCase` zeroes the three count /
position arrays itself; the candidate, tails and parent regions
are written before they are read. The adapter sizes the out
region for the worst case — one record per candidate, and
candidates number at most min(n, m) — plus the header.

### What the plan computes, step by step

1. **Trim** — the prefix loop and the suffix loop of the JS
   `trimIds`, mirrored exactly, including the suffix loop's
   bounds (`suf < n − pre`, `suf < m − pre`), so the suffix can
   never overlap the prefix.
2. **Mode** — whole-middle iff the middle fits the predicate
   cap. The JS tests `(nM + 1) * (mM + 1) <= PRED_CAP` in
   doubles; the WASM tests the overflow-free equivalent
   `(nM + 1) > PRED_CAP div (mM + 1)` (unsigned division) for
   chain mode. The two are exactly equivalent whenever the
   product is below 2^53, which covers every input the adapter
   can hold in memory by orders of magnitude.
3. **Candidates** (chain mode) — occurrence counts per id over
   each middle; a candidate is an id with count exactly 1 on
   both sides, emitted as (oldPos, newPos) in old order. This is
   `uniqueCandidates` with flat arrays in place of its Maps; the
   last-seen-position table replaces the position Map (for a
   count-1 id, last seen is only seen).
4. **The chain** — the LIS, below.
5. **Windows** — for chain element k, the rectangle from the
   previous element's end (or 0) to the next element's start (or
   the middle's end): `solveMiddle`'s window arithmetic,
   unchanged.

### The chain rule, as implemented

The chain is whatever the JS adapter's `lisChain` produces, and
the port mirrors that algorithm instruction-for-instruction
rather than implementing "an LIS" abstractly:

- candidates are processed in old order; for each candidate x,
  a binary search over the current tails finds the first slot
  whose candidate's newPos is **not strictly less** than x's
  newPos (`lo` = lower bound under strict `<`);
- `parent[x]` is set to the candidate at `tails[lo − 1]` **at
  the moment x is processed**, or −1 when lo = 0 — frozen, never
  revised when tails change later;
- x then replaces `tails[lo]`, or extends the tails when
  lo = length;
- the chain is reconstructed by walking parent links from the
  final `tails[length − 1]` and reversing.

Because candidates are unique on the new side, every candidate
newPos is distinct, so no two candidates ever tie on newPos and
the strict/non-strict choice in the search cannot be exercised
by real inputs — but the port keeps the JS comparison anyway, so
the rule is the JS rule by construction, not by argument. The
frozen-parent detail is the one that actually bites: it is what
makes the chain a specific chain among the possibly many
longest ones, and the agreement gate below compares chains
record-for-record, so any drift here would have shown.

Implementation note, recorded because it is the kind of thing
that breaks silently: the reconstruction writes the chain back
into the tails array itself, filling descending slots while
walking parent links. That is safe only because the walk reads
`tails[chainLen − 1]` before the first store and never reads the
tails array again — every later step follows parent links. The
emitter comments say so at the site.

### What stayed in JS, and why

- **File IO and TextEncoder/Decoder** — host facilities; the
  module has no imports by design.
- **Patch rendering** (~11–13 ms per set) — string assembly over
  line text; poor port value, and the renderer is shared with
  the monolith baseline the gates compare against.
- **The driver loop and plan consumption** — `solveMiddle` still
  runs in JS: it slices the window subarrays, calls the predicate
  and solver ports, does the acceptance membership test, refines
  gaps and assembles runs. What moved is the per-case
  *plan-building* (trim, counts, candidates, chain, windows);
  the per-window *decisions* were already WASM (predicate +
  solver, brick five) and the glue between them is thin.
- **The JS orchestration itself** — `planJs` in adapter.mjs is
  the reference implementation of the plan, and the adapter takes
  `opts.plan: 'wasm' | 'js'`. The WASM plan is the default; a
  null WASM plan (no refusal path exists under the caller-sized
  scratch contract, but the branch is kept for symmetry with the
  other ports) falls back to `planJs`, counted in
  `stats.planFallbacks`, never silent.

## Gates

All run on this bench, 2026-11-28:

- **Chassis harness** — every prior check unchanged: 44,698
  (brick one) + 133,638 (brick three) + 220,004 (capacity proof,
  100,000 distinct lines through the widened table). The harness
  needed no edits: the new export changes no layout assumption
  it makes.
- **Plan agreement** (new script, `test-drive-diff/
  planagreement.mjs`, modelled on agreement.mjs): for every case
  in the test-drive corpus — practice + the full fuzz corpus,
  regenerated with gates.mjs's identical seeds — the WASM plan
  and the JS plan must be identical (all header fields and every
  record), and downstream identity must follow (the adapter run
  under each plan source produces byte-identical patches and
  identical decomposition stats). Result: **3,024 cases
  compared, 457,171 plan records compared, zero plan
  divergences, zero downstream divergences.**
- **Test-drive gates end to end** with the ported orchestration:
  practice **4/4** byte-identical to the kit answers; fuzz
  **3,020/3,020** byte-identical to the kit oracle; D equality
  with the monolith on every case. The decomposition audits are
  **identical to the pre-port (brick five) run** on both corpora:
  practice 71,863 candidates / 71,312 accepted / 551 vetoed /
  0 cap-skipped / 23,767 gap-refinement anchors / 5,952 gaps /
  gapD 14,988 / gapCells 62,437; fuzz 382,341 / 380,102 / 2,239 /
  0 / 78,123 whole-middle anchors / 123,222 gap anchors /
  34,849 gaps / gapD 102,487 / gapCells 498,357.
- **Port counters** (practice set, per bench rep): plan 4 WASM
  calls / 0 fallbacks; predicate 91,782 / 0; solver 5,952 / 0.
- **Not re-run:** brick five's predicate agreement (578,275
  windows, ~25 min). The predicate and solver code are
  byte-unchanged by this brick; the port's correctness surface is
  the plan, and it is covered by the plan agreement, the
  identical audits and the end-to-end gates. Recorded here rather
  than left implied.

## Benchmarks

Practice set, median of 7, this bench. Brick five's numbers are
its builder's run, recorded in its recipe; this brick's are the
first of two runs (the second, on a noisier machine, is noted).

| stage (ms per set) | brick five | brick six | |
|---|---|---|---|
| end-to-end | 336.6 | **266.3** | 1.26× |
| intern | ~164.4 | **127.7** | regression closed |
| anchors (predicate) | 49.8 | **44.8** | |
| gaps (solver) | 9.9 | **7.9** | |
| render | 11.3 | 13.0 | untouched JS; noise |
| JS bookkeeping (derived) | ~101 | **~73** | plan port's saving |

- The intern stage is the scratch fix's receipt: 127.7 ms, under
  the ~132 ms pre-regression line. Second run: 137.6 ms — the
  machine was measurably noisier (the untouched monolith moved
  470.6 → 494.3 ms between the same two runs), and 137.6 still
  beats brick five by ~27 ms.
- Bookkeeping — end-to-end minus the four timed stages — fell
  from ~101 ms to ~73 ms. That ~28 ms is the plan port's direct
  saving: the Maps, the LIS and the window arithmetic the JS used
  to do per case. What remains is plan parsing (one pass over the
  header + records), window slicing, the acceptance tests, gap
  bookkeeping and the driver loop.
- Render reads 13.0 ms against brick five's 11.3 ms. The renderer
  is byte-unchanged JS; nothing in this brick touches it. The
  delta is recorded as machine noise, not explained away: the
  monolith's end-to-end moved by a similar margin between runs.
- Convergence gain vs the JS monolith: **1.77×** (brick five:
  1.37×). Myers cell visits unchanged: 62,437 vs the monolith's
  28,158,917 (451×) — the decomposition is the same
  decomposition; only who computes its plan changed.

## What surprised me / compromises

- **The sizing fix's honest shape.** The brief's option (a),
  two-pass sizing, reads like the principled fix and is not
  available: refinement windows are outcome-dependent (see part
  1), so "reserve for the largest actual window" is not a number
  the plan can produce. The plan does emit `largestWindowCells`
  over its own windows — kept as a diagnostic, deliberately not
  used for sizing. The persistent instance (option (b)) is the
  sound version of the same idea: the worst case is still
  reserved, but it is reserved once per process instead of once
  per case.
- **Sharing scratch has exactly one sharp edge** and it is the
  token. Everything else in the shared regions is
  write-before-read by contract; the predicate's token-stamped
  marks are the single place where one case's leftovers could
  speak to the next case. The monotonic counter removes it, but
  it is the kind of coupling a fresh-instance design never has,
  and it is recorded here so the next brick inherits the warning,
  not just the code.
- **The plan port's win is real but modest** (~28 ms of ~101 ms
  bookkeeping). The remaining bookkeeping is mostly per-window
  and per-gap JS glue around ~98k WASM calls per set; crushing
  it further means moving the consumption loop itself into the
  module, which would move the acceptance decisions and the gap
  refinement policy with it — a bigger contract change than this
  brick's brief, and the renderer's ~12 ms would then dominate
  the JS side anyway.
- **No gate failed during the build.** The smoke test (practice
  + adversarial fixtures) passed on the first run of the new
  export, and every full gate followed. The two places the
  emitter could plausibly have drifted — the frozen-parent LIS
  semantics and the suffix-trim bounds — are exactly what the
  457k-record agreement compares, so the confidence is in the
  gate, not in the first-run luck.

## The seam with kitty's work

Unchanged by this brick, and stated again so the record is
complete: the decomposition's exactness still rests on kitty's
brick-four predicate and composition work, and the per-window
application of the predicate remains an engineering extension —
empirical, not theorem-covered, in her words. This brick changed
*who computes the plan* and *how memory is managed*; it did not
change what is proven. The plan agreement gate above is sidE's
spec, written with the port; **kitty's own contract and audit
for the composition port remain invited** — nothing here
pre-empts or substitutes for them.
