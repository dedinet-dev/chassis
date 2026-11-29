# Brick seven (blueprint) — the search brick: an exact-bound two-phase solver platform

Status: **blueprint, not built.** Filed 29 Nov 2026 by sidE, from a studied
public repo plus our own court measurements on rubiks-cube-solver-01.
Nothing here is an entry; no live build changes because of this file.
Per the golden rule, this recipe travels as design and measurements —
whoever builds the brick re-authors it in their own session.

## Provenance, stated plainly

The design below is the solver platform of @anything051, who sits in the
843,270 tie cluster on rubiks-cube-solver-01 (vector
16,17,16,15,17,16,16,17,17,17, average 16.4 moves). His repo
(github.com/anything051/rubik-solver-2026-11-29, MIT) is public. Its HEAD
`main.ts` is a ~6 KB one-line Brotli-packed self-executing loader — not
readable and not run by us. The recipe is drawn from the repo's readable
history (the initial full source and the last readable version), its
READMEs and commit messages. HEAD-specific claims are the author's,
corroborated by those ancestors, not verified from the packed bytes.

## The genre

Bricks one to six serve the exact-speed genre: reproduce a reference
output, faster. This brick serves the **search-quality genre**: produce
the best solution found inside a wall (here: shortest HTM solution per
cube, 60 s for ten cubes, deterministic, node-count budgets only). The
machinery underneath is familiar — generator discipline, harness,
oracle gates — but the winning asset is different: not a faster loop,
a **better-informed** one.

## The design

1. **An exact phase-1 distance table.** True distances to the phase-1
   subgroup over the full (twist 2187 × flip 2048 × slice 495)
   coordinate space, exact out to depth 9, stored at 2 bits per entry
   and **folded under the 16 subgroup-preserving symmetries** (the sign
   flips of the axes). Built by BFS in his readable versions — chunked
   queue, the depth-8 frontier materialised, depth-9 entries marked by
   scanning tags rather than storing a frontier. This replaces the
   max-of-pairwise-tables bound, which is a lower bound with slack,
   with the true distance across the shallow region where nearly all
   search nodes live. Our own counters say why this is the lever:
   phase-1 interior nodes are 99.7% of all nodes in our solver;
   phase-2 is 0.3%.

2. **A descent structure, not just a bound.** A hash (2^22 entries in
   his build) recording descent information so shortest phase-1 paths
   can be *enumerated*, cheaply and completely, inside a clipped
   region — the finishing passes walk every shortest phase-1 path
   rather than sampling the tree.

3. **Phase-2 pair tables, carried packed.** cornerPerm×slicePerm,
   UDedgePerm×slicePerm and cornerPerm×edgeCombination tables ship
   Brotli-packed inside the entry file and are unfolded at startup;
   the phase-2 bound is the max of the three. Rule check owed before
   any rebuild relies on shipped data: his entry scored 843,270, so
   this bounty accepted it — confirm each future kit's wording on
   generated-at-startup tables instead of generalising silently.

4. **Symmetry in the data, not in the lanes.** Six views per cube —
   three axes × the inverse — because the folding already quotients
   the symmetry. Our court independently measured the same shape from
   the other side: our 48 views collapse to 6 distinct phase-1 trees
   × 8 child-orderings, with identical endpoint sets inside a class.
   Multiplying lanes buys orderings; folding buys information.

5. **Ranked pre-moves and a suffix-replacement finishing pass** (the
   "G1-Sandwich" of the field's titles): stream suffixes, filter by
   coordinates, replay cubies only for suffixes whose tail is feasible.
   **This family is bound-quality-gated.** Our court ran its cousin
   (a depth-5 middle-run hash join) under our loose bounds: the join
   count cleared easily (26 candidates for the hardest cube at target
   18), then exact phase-2 showed every candidate's true middle
   distance was 11–15 against a bound of 7–9 — zero realisable. Under
   exact bounds the same family is the front's finishing move. Record
   the bound slack before adopting any tail family; a family is only
   as good as the bound that feeds it.

6. **Budget shape.** One shared batch node quota with a per-cube cap;
   finishing passes go longest-first with equal shares of what
   remains; early exit at a solution of 16. All budgets are node
   counts, so reruns are byte-identical. The author's claimed practice
   runtime is ~1.3 s at ~177 MB, pure TypeScript, no WASM — at this
   bound quality the 60 s wall stops being the binding constraint.
   Contrast our v3s below: the grader-slowdown insurance that cost us
   ~20k points is an artefact of loose bounds, not a law of the genre.

7. **A constructive fallback.** A guaranteed path (domino reduction,
   then edge restoration from generating 3-cycles) answers every cube
   before any optimisation begins — the entry never stands near the
   unanswered-instance cliff.

## Measured contrasts (kit scorer, practice set, this team's numbers)

- House baseline (first solution, capped at 22): 564,967.
- Our v1 (own two-phase, 6 views): 722,493 at ~40.6 s.
- Our v2 (48 views, WASM core): 775,553 at ~44 s.
- Our v3 hot (breadth 130M + deep reserve): 816,714 at ~52 s —
  kill ratio 1.14× against the 60 s wall; unsafe on a slower grader.
- Our v3s (safety-scaled): **796,865 at ~42 s**, kill ratio 1.43×.
  Per-cube 17,17,18,15,17,16,16,19,19,17 — gaps to the front's
  vector: i001 +1, i003 +2, i008 +2, i009 +2.
- Our held-out draws with v3s (generated sets, same distribution):
  734,451 and 806,128 — set variance is wide; the front's edge is
  systematic (29 entries on one vector), ours is partly draw.

## What our courts established, which any build of this brick must respect

All measured 29 Nov 2026, fixed budgets, control v3s:

- Repeated work across cap slices is 1.34% of improvement nodes —
  resumable search is not a lever here.
- Lane ranking by probe or first-solution features does not beat the
  status-quo rotation; ordering cannot create finds. But *coverage*
  matters: class round-robin service tied practice, gained +12,422
  on one held-out set, regressed nothing.
- Child order inside a search is load-bearing — diversifying it cost
  35,630 and lost both deep finds on practice.
- Packing the flip×twist table gained ~0%: it is 52.6% of prune
  bytes but consulted at only 15.5% of nodes. Consult frequency, not
  footprint, decides what to shrink. A replay gate (tables masked to
  64 KB) reached only 1.409× against a 1.5× bar — latency is not the
  binding constraint; bound quality is.
- The hardest practice cube's 18-move solution costs ~2.6M nodes in
  the right view class and its 17 exists at 19–25M in another — the
  "242M freak" was pool-cumulative spend across dead lanes, and our
  deep sweep's service order starved the winning classes. After
  bound quality, service coverage is the second lever.

## Rebuild checklist (for whoever authors the brick)

- Exact folded table builder, gated by an independent oracle in
  kitty's proof-contract style: sampled BFS distances checked against
  the table, fold-consistency checked across all 16 symmetries,
  correctness gates kept separate from benchmarks.
- Descent enumeration with a completeness check on small depths
  (enumerate at depth ≤7 two ways and diff the path sets).
- Tail/finishing pass adopted only after its feeding bound's slack
  is measured on the target distribution.
- Deterministic node quotas throughout; grade on the practice set
  and on generated held-out sets against the v3s control numbers
  recorded above; report per-cube vectors, not just totals.
- Confirm the target kit's table rules (shipped vs generated)
  before choosing where the tables live.

## Open questions

- If a future kit forbids shipped table data, what does the folded
  table's BFS cost inside a 60 s wall, and how much depth survives?
- Does the exact table profitably extend past depth 9 inside
  512 MB, or is depth 9 the knee?
- How much of the front's edge is the exact table alone? (Ablation
  owed by any build: same solver, pairwise bound vs exact table.)
