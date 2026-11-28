# Test-drive: the converged diff adapter — RESULTS

Bench work only, built 28 Nov 2026 in `chassis/test-drive-diff/`.
Nothing submitted; the brick-two entry repo was never read or touched.
Code re-authored from the kit's published semantics and the chassis
recipes, per the golden rule.

**Question:** do bricks three (scan / block matching machinery) and
four (proven anchors) pay when assembled into one adapter?

**Short answer:** algorithmically, overwhelmingly — the Myers work
collapses 451× and the edit-distance accounting closes exactly.
End-to-end in this JS build, only 1.13× over the same-language
monolith, because the remaining time sits in the JS-side stages
(interning pipeline, BigInt predicate, bookkeeping) that a WASM core
exists to compress. The decomposition is the win; this build's
language is the ceiling.

## The design as built

Pipeline per case (`adapter.mjs`, core in `lib.mjs`):

1. **Intern.** Both texts are tokenized, UTF-8-encoded into the
   chassis module's memory and `scanIntern`ed against one shared
   table → comparable u32 line-id arrays (brick three's route).
   Two documented fallbacks keep the driver total where the chassis
   contract does not reach: lone surrogates in either text, or more
   than 29,000 distinct lines in the case (the 32,768-slot table's
   safe edge) → JS Map interning, same downstream adapter.
2. **Trim** the common prefix/suffix of the id arrays.
3. **Decompose the middle:**
   - Middle under the predicate cap (4M cells): every split point
     is an exact-predicate anchor of the whole middle.
   - Larger middle: candidate anchors are line ids occurring
     exactly once in each middle; they are chained by a longest
     strictly-increasing-subsequence over new positions — **not** a
     greedy old-order walk (see "Design fault found by analysis"
     below). Each chained candidate is then accepted **only** if
     the exact predicate confirms its diagonal cell on the window
     between its chain neighbours (previous candidate's end vertex
     to next candidate's start vertex); an over-cap window means
     not accepted. 0 windows hit the cap in any corpus run.
   - Gaps between accepted anchors are refined once more with the
     exact predicate (under cap) and the leaves are solved with
     stored-trace Myers.
4. **Gap solving** (`lib.mjs` `myersRuns`): stored-trace Myers —
   every V row packed, parent choices recomputed on backtrack from
   the stored rows; deletion wins ties, no edge pruning, full
   snakes, first (d, k) to reach both ends wins. The monolith
   baseline is this identical function over the whole middle.
5. **Rendering** from the composed runs, byte-exact per the kit
   spec (header counts, 3-line context, hunks merging across ≤6
   kept lines, deletions before insertions, `%` markers).

The exact predicate (`lib.mjs` `acceptedAnchors`): forward and
backward min-edit distance tables plus BigInt shortest-path counts
(restricted to cells on some shortest path, which is exact — every
vertex and every qualifying predecessor of a shortest path has the
property). A matching cell (i, j) is accepted iff
`d[i][j] + db[i+1][j+1] === D` **and**
`fwd[i][j] * bwd[i+1][j+1] === totalPaths` — both conditions; the
product alone can coincide with the total off-path. The terminal
snake cell is inside the counts (kitty's `u <= L` correction is
respected by construction: the DP here counts whole paths, not
snake-truncated ones).

## Design fault found by analysis (before the first gate ran)

The brief's chaining phrase — candidates in old order, strictly
increasing new positions — reads naturally as a greedy walk, and a
greedy walk is unsound: for old = `x a y`, new = `a y x` (all lines
unique), greedy chains `x` first, but the canonical script matches
`a, y` and deletes/inserts `x`; any split at `x` changes even the
header counts. A longest-chain (LIS) selection picks `a, y` there
and the stationary lines over a moved block at full scale (the
longer chain wins), which is the behaviour the generator's moved
blocks punish. Chained candidates are therefore treated as
*proposals*: the exact predicate on the neighbour window disposes.
That case, the mirror rotation, the plain swap, and the
extremal-path fixture (`a\na\n` → `b\na\nb\n`) are all in the
adversarial corpus and pass.

Honest status of the window construction: kitty's composition
theorem covers predicate anchors of a region; applying the
predicate per window is the engineering extension that makes it
affordable at 27k-line scale, and its evidence here is empirical —
3,020 differential cases including full-scale moved blocks — not a
new proof. The predicate's veto is visibly real work, not ceremony:
it rejected 551 of 71,863 chained candidates on the practice set
and 2,239 of 382,341 across the fuzz corpus.

## Correctness gates — all pass

- **Practice set: 4/4 byte-identical** to
  `practice/reference/expected.json`, through the full driver.
- **Differential fuzz vs the kit oracle: 3,020/3,020** adapter
  cases byte-identical:

  | corpus | cases | result |
  |---|---|---|
  | kit-distribution full-scale (kit Rng + subject generator, 4 seeds × 4) | 16 | 16/16 |
  | chain-branch medium (~2,600 lines, sparse edits + moved blocks) | 24 | 24/24 |
  | medium random, heavy repeats (100–600 lines) | 150 | 150/150 |
  | mutation fuzz (replace/delete/insert/double/swap/move/run grow-shrink) | 800 | 800/800 |
  | small random, tiny alphabets (tie-break territory) | 2,000 | 2,000/2,000 |
  | adversarial hand cases (identical, empty sides, bare endings, CRLF mixes, swaps, rotations, duplicate empty lines, moved blocks, the extremal fixture) | 30 | 30/30 |

- **Monolith cross-check:** the baseline solver was independently
  compared to the oracle on 3,004 of those cases (every corpus
  except full-scale, for time): 0 mismatches — the gap solver
  itself is faithful, separately from the decomposition.
- **D equality:** on the practice set, the adapter's summed gap D
  equalled the monolith's D on every case in every benchmark rep
  (14,988 per set) — the decomposition never bought or lost an edit.

## Anchor audit

Practice set (4 cases):

| measure | count |
|---|---|
| chain candidates proposed | 71,863 |
| accepted by the exact predicate | 71,312 (99.2%) |
| rejected by the exact predicate | 551 |
| skipped (window over cap) | 0 |
| further anchors from gap refinement | 23,767 |
| leaf gaps solved by Myers | 5,952 |
| summed gap D | 14,988 |
| Myers cell visits, all gaps | 62,437 |

Fuzz corpus (3,020 cases): 382,341 candidates proposed, 380,102
accepted, 2,239 rejected, 0 cap-skipped; 78,123 whole-middle
predicate anchors; 123,222 gap-refinement anchors; 34,849 gaps
solved; summed gap D 102,487; gap cell visits 498,357.

## Benchmarks (practice set, full driver, median of 7)

| | ms per set |
|---|---|
| converged adapter, end-to-end | **376.1** (runs 472, 358, 367, 377, 356, 383, 376) |
| JS monolith baseline, end-to-end | **423.4** (runs 431, 423, 450, 410, 411, 419, 461) |
| convergence gain, end-to-end | **1.13×** |

Adapter stage medians (ms per set): intern 133.9 · anchors 109.8 ·
gap Myers 6.7 · render 11.0. The remaining ~115 ms is adapter
bookkeeping (candidate counting maps, LIS, window slicing, run
assembly) outside the timed stages.

Work counters (per set): monolith Myers cell visits **28,158,917**
vs adapter **62,437** across all leaf gaps — a **451×** reduction;
the Myers stage is 6.7 ms of the adapter's 376 ms. The search —
the thing brick two's WASM engine spent ~50 of its ~75 ms per case
on — has effectively left the bill.

Where the adapter's time actually goes, measured on g-0001
(intern stage ≈ 41.7 ms of its ≈ 94 ms case time):

- JS `tokenize` of both texts: ~9.0 ms
- the pre-flight distinct-count `Set` pass: ~15 ms — **bench
  scaffolding, not chassis machinery**: it exists because the
  chassis table's capacity contract needs a guard, and a JS Set
  over ~54k line strings is the blunt version of one. A production
  adapter wants the guard inside the module (or a bigger table);
  costed here so nobody mistakes it for scanIntern's price.
- `TextEncoder` on ~2.1 MB: ~4.5 ms; WASM instantiation: ~0.6 ms;
  the rest is `scanIntern` itself and the id readback — consistent
  with brick three's own measurements.
- anchors stage (109.8 ms/set): ~18k window predicates + ~6k gap
  predicates per set, each allocating distance tables and BigInt
  count arrays. Exactness insurance is the adapter's second-largest
  cost in JS; the counts are the part a WASM predicate would crush.

Context, not the baseline: brick two's full WASM engine recorded
553 ms local median on this set (its recipe, same VM). This JS
adapter's 376 ms median sits below that — decomposition beat raw
engine speed at this D, in a slower language. Directional, not a
photo-finish: the runs were not side by side.

## Caveats and findings, recorded not tidied away

- **The gap solver and predicate here are JS, so every end-to-end
  number is the algorithm's floor, not its ceiling.** The stages
  that dominate (interning pipeline, BigInt predicate, bookkeeping)
  are precisely the ones bricks one–three exist to move into WASM.
  What transfers from this test-drive is the 451× work reduction
  and the exactness evidence, not the 1.13×.
- **The chassis table's capacity is a real constraint on the kit's
  own distribution.** Of 20 full-scale cases interned here, 2
  (29,253 and 30,333 distinct lines) crossed the driver's
  conservative 29,000 threshold and took the JS fallback; the
  generator draws up to ~40k lines and its distinct counts reach
  past 30k. The table itself (32,768 slots) was never filled, but
  at >90% load its probe chains are the wrong side of the recipe's
  own contract. A future brick should either widen the table or
  move the capacity guard into the module.
- **The predicate cap never bound:** 0 cap-skips across 3,024
  cases. Windows between chain neighbours stayed affordable even
  around full-scale moved blocks, because the chain is dense where
  the text is quiet.
- **No gate ever failed.** The one fault found (greedy chaining)
  was caught by analysis against a hand counterexample before the
  first full run, fixed in the design (LIS + predicate disposal),
  and its counterexample cases sit in the adversarial corpus as
  regression fixtures. There is no failures.json because there
  were no failures to write into it.
- Fuzz scope honesty: full-scale kit-distribution coverage is 16
  cases (4 seeds) — the distribution's home turf, but a sample.
  The 2,000-case tiny-alphabet corpus is where tie-breaking was
  stressed hardest, and the 24-case chain-branch corpus is the
  only medium-size direct exercise of the window path besides the
  practice set itself.

## Brick five addendum — the WASM port (29 Nov 2026)

The predicate and the gap solver now run in WASM (chassis exports
`anchorsInWindow` / `myersGap`); the JS implementations above remain
as the reference oracle and the counted fallback. Full record:
`../recipes/brick-five-port.md`. Headlines:

- Gates re-run end to end, all pass: practice 4/4, fuzz 3,020/3,020,
  and the practice audit is **identical** to the pre-port run above
  (71,312 accepted / 551 vetoed / 62,437 gap cells). Zero predicate
  or solver fallbacks anywhere.
- Predicate agreement vs the BigInt reference: **578,275 windows,
  zero divergence** (`node agreement.mjs`; ~25 min — the oracle is
  the cost). The WASM predicate counts nothing: dominators over the
  shortest-path DAG, route (a) in the recipe.
- The WASM predicate cap is 1,048,576 cells (JS build: ~4M). Census
  over all 3,024 cases: **0 middles** in the (1M, 4M] band — the
  change binds nowhere on this corpus.
- The intern table is widened to 131,072 slots; the adapter's
  capacity guard is now 100,000 distinct lines (harness-proven),
  closing the capacity finding above.
- Bench (practice, median of 7): **336.6 ms** end-to-end vs ~355 ms
  for the JS build. Predicate stage ~110 → 49.8 ms; solver stage
  9.9 ms; intern stage **slower**, ~132 → 164 ms — worst-case
  scratch reservation (~45 MB of page growth per full-scale case),
  analysed in the recipe.

## Brick six addendum — the orchestration port + the scratch fix (29 Nov 2026)

Two changes, both on sidE's bench. Full record:
`../recipes/brick-six-orchestration.md`. Headlines:

- **The scratch fix (brick five's regression):** the WASM instance
  is now persistent across cases — memory grows only to the
  process high-water mark, so the predicate scratch / out / trace
  regions are zeroed once, ever, instead of ~45 MB of fresh pages
  per full-scale case. The intern table + counter are reset per
  case (a 2 MiB fill) so ids stay case-local, and the predicate's
  token comes from a process-monotonic counter — with shared
  scratch, a per-case token restart could collide with a previous
  case's stale marks. Scratch stays at fixed cap size; over-cap
  windows are still refused, never approximated; the trace cap is
  unchanged.
- **The orchestration port:** a new export `planCase` computes the
  per-case plan in WASM — prefix/suffix trim, the whole-middle vs
  chain mode decision, unique-anchor candidates (ids exactly once
  per side, in old order), the LIS chain (the JS patience
  algorithm mirrored instruction-for-instruction, parent links
  frozen at process time), and one validation-window record per
  chain element. `planJs` is the JS reference implementation of
  the same plan, kept switchable in the adapter exactly as
  lib.mjs's JS predicate/solver served brick five. JS keeps file
  IO, encode/decode, the driver loop, plan consumption and patch
  rendering. Module 4,177 → 5,789 bytes.
- **Gates, all green:** chassis harness unchanged (44,698 +
  133,638 + 220,004 capacity checks); plan agreement
  (`node planagreement.mjs`, new) — **3,024 cases, 457,171 plan
  records compared, zero plan divergences, zero downstream
  divergences** (byte-identical patches and identical
  decomposition stats under both plan sources); test-drive gates
  end to end with the ported orchestration — practice 4/4, fuzz
  3,020/3,020, D equality every case, and the decomposition audits
  **identical** to the pre-port runs on both corpora (practice
  71,863 candidates / 71,312 accepted / 551 vetoed / 23,767 gap
  anchors / 5,952 gaps / gapD 14,988; fuzz 382,341 / 380,102 /
  2,239 / 78,123 whole-middle anchors / 123,222 gap anchors /
  34,849 gaps / gapD 102,487). Port counters per practice set:
  plan 4 WASM calls / 0 fallbacks; predicate 91,782 / 0; solver
  5,952 / 0.
- **Bench (practice, median of 7; brick five's builder numbers in
  brackets):** end-to-end **266.3 ms** [336.6]; intern **127.7 ms**
  [~164.4] — the regression is closed, back under the ~132 ms
  pre-regression territory (a second run on a noisier machine read
  137.6 ms, still ~27 ms under brick five); anchors 44.8 ms
  [49.8]; gaps 7.9 ms [9.9]; render 13.0 ms [11.3 — render is
  untouched JS, the delta tracks machine noise, the monolith moved
  the same way]; derived JS bookkeeping (end-to-end minus the four
  stages) **~73 ms** [~101] — the plan port removed ~28 ms of JS
  per set. Convergence gain vs the monolith 1.77× [1.37×]; cell
  visits unchanged at 62,437 vs 28,158,917 (451×).
- **Not re-run, recorded plainly:** brick five's 578k-window
  predicate agreement — the predicate and solver are byte-
  unchanged, and the port is covered by the plan agreement, the
  identical audits and the end-to-end gates.
- **Honest limit:** the plan's `largestWindowCells` is a
  diagnostic, not a sizing input — refinement-gap windows are
  bounded by spans between *accepted* anchors, which depend on
  predicate outcomes, so no plan-time number soundly sizes the
  predicate scratch. That is why the fix is a persistent instance
  (fixed cap regions, zeroed once) rather than two-pass sizing.
  The per-window predicate application remains empirical, not
  theorem-covered, and the plan agreement gate is sidE's spec —
  kitty's own contract and audit for the composition port remain
  invited.

## Files

- `lib.mjs` — tokenize, stored-trace Myers, exact predicate, renderer.
- `adapter.mjs` — interning routes, decomposition, adapter + monolith.
- `gates.mjs` — practice gate, fuzz corpora, anchor audit (`node gates.mjs`).
- `bench.mjs` — benchmarks (`node bench.mjs`).
- `agreement.mjs` — WASM-vs-BigInt predicate agreement gate (`node agreement.mjs`).
- `planagreement.mjs` — WASM-vs-JS plan agreement gate, brick six (`node planagreement.mjs`).
- `RESULTS.md` — this file.
