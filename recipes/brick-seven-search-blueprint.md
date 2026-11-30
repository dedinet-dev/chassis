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

## The build arc — what the blueprint became (30 Nov 2026)

Status update: the blueprint **was built**, under deadline, on
rubiks-cube-solver-01 — and the build line is now closed. The
counted entry is the sandwich compound below. Recipes and numbers
only; no entry code lives in this file.

### The arc, in numbers

- v1 722,493 → v2 775,553 → v3 hot 816,714 (unsafe, kill ratio
  1.14×) → v3s 796,865 → exact-table build 828,887 → sandwich
  re-core (tie, held-out regression) → WASM sandwich compound
  828,887, counted. The front stayed at 843,270 the whole way: a
  74-deep tie at first check, 94 deep by the morning of 30 Nov,
  the whole dev top 50 ordered by entry size alone.
- The gap that never closed is exactly two cube-moves: i008 and
  i009 at 18 against the front's 17s (+6,725 and +7,656). Our
  counted vector is 16,17,16,15,17,16,16,18,18,17.

### Stage 1–2: the exact table, built and verified (build8/build9)

- The folded exact phase-1 table is real and cheap enough to
  birth: 42.6 MB, 2-bit band table over 170.3M folded entries
  (168 twist reps × 2048 × 495). First birth ~40 s / ~730 MB;
  lean birth **17.15 s / 296 MB** after the key find that a
  symmetry's flip action separates as flipA[f] XOR flipB[s],
  verified over all 16.22M entries. Table byte-identical across
  builds; 100,000 oracle samples 0 mismatches; fold consistency
  20,000×16 0 violations.
- Root slack measured on 40 cubes: the pairwise bound understates
  true phase-1 distance by median 2, mean 2.15, max 3 plies —
  nearly everywhere. That slack was the whole game.
- Integrated solver (build9): practice **828,887** (+32,022 over
  v3s), h1 **764,688** (+30,237), h2 **806,128** (no regression),
  full-run peak 337 MB, walls 40.6–42.3 s. Swapped in on dedd's
  tap 30 Nov ~01:52, submission
  01a22870-083d-70a9-9f21-4a2cbe0a2b0e, server stage "scored".

### Stage 3: hunting the last two moves — clean negative (build10)

- i008's 17 provably exists cheap in class-25n lanes (6/8 lanes,
  2.25M–12.8M nodes) but no general mechanism reaches it inside a
  survivable wall: the first 25n lane sits 6th in the round-robin
  behind ~65M of dead-lane caps (1.6× the whole ~40M economy), and
  every class signal tested (root bound, class d1, provenance,
  productivity) was falsified or anti-ranks it. Serving 25n by
  name would be practice overfitting — refused.
- i009's 17: zero finds in 48 lanes at 14M caps. Budget
  reallocation grid all below control; suffix replacement zero
  shaves (the exact bound itself proves most splits already
  optimal); segment surgery zero shaves in 14 passes.
- What would change it: ~2× node economy at the same wall, or a
  stronger phase-2 bound. Both are measured hard walls. The
  binding constraints are the 60 s clock and nodes-per-second,
  not memory: the counted build peaks ~337 MB of 512 MB, and the
  three memory-conversion routes were measured dead (deeper exact
  table multiplies birth time ~13× per level; a bigger phase-2
  table bought +0.04% nodes; caching repeated search ~1.3%).

### The second public repo: @enigmaticsloth's sandwich (read 30 Nov)

- His repo (github.com/enigmaticsloth/makefun-rubiks-20261129,
  MIT) is fully public — readable source, branches, score
  receipts. Counted entry 2,739 B (2,621 B Brotli archive + 118 B
  loader), practice 843,270, ~13.1 s local, ~390 MB, holdouts
  798k–827k. Same skeleton as anything051 (16-sym folded exact
  phase-1 table, 6 views) but a different engine: a true sandwich
  P·M·Q search (tails ≤3 grouped by phase-1 coordinate); the
  middle M is an **exact** subgroup finish from a Map keyed by an
  exact 48-bit subgroup signature, DFS depth 7 deepened on demand;
  a startup five-move endings cache making the last 5 phase-1
  levels effectively free; **lazy depth-9 bounds** (BFS to 8, 9
  proven per-visit by neighbour check — table birth ~1 s vs our
  17 s); one shared pool of just **6.5M expansions for all 10
  cubes** (ours: ~40M nodes) with aggressive early stops.
- This explains stage 3's wall exactly: his per-node economics
  are ~6× ours because the finish is exact where our phase-2
  bound is loose (true 11–15 vs bound 7–9).

### The sandwich re-core (build11) — JS, does not clear the bar

- All machinery built and proven: exact finish map to depth 8
  (5.07M states, 12,000 samples 0 mismatches vs the old solver);
  five-move endings cache (976,338 suffixes audited clean); lazy
  depth-9 table identical on 204,000 samples, startup ~20.5 s →
  ~6 s; two runs byte-identical; peak RSS 492 MB.
- Courts: practice 828,887 (identical vector, a tie) but h1
  733,586 (−31,102) and h2 786,897 (−19,231) regress — fails the
  no-regression clause. Measured cause: the re-core is JS-only
  (~2M nodes/s); practice's winning views are cheap lotteries
  (from 0.48M nodes) while fresh cubes' winning views sit at
  3.2–7.4M each, so the 75M pool starves unseen cubes where the
  counted build's WASM rate buys the same shaves for a fraction
  of the wall.

### The final push (build12) — WASM sandwich compound, counted

- Finish map ported into the WASM core (depth 8, packed key —
  high nibble folded into the length byte, 41.9 MB/copy; 12,000
  samples 0 mismatches), lazy depth-9 on both sides (204,000
  samples identical; ~11 s of birth handed to search), endings
  cache ported then **dropped on measurement** (charges 1
  node/suffix but pays ~1,250 ops of leaf replay; near-goal
  coordinates carry up to 43,786 suffixes — ~28× wall burn where
  the plain subtree is cheap).
- Courts: practice **828,887** (identical vector, walls
  41.9–42.6 s vs build9's 52.68 s same-session), h1 **764,688**
  (tie), h2 **814,567 (+8,439 over counted)**, peak RSS 434 MB.
  ×1.5 pools changed nothing — lane allocation, not pool size or
  finish exactness, binds i008/i009. The bar (beat practice with
  no held-out regression) was **not met**; the candidate weakly
  dominates instead. Latent bug found in the counted build's WASM
  OP table on the way (shr_u mapped to 0x70, actually rem_u;
  shr_u is 0x76 — harmless, never emitted, fixed in build12).
- Swapped in on dedd's tap 30 Nov ~09:37 (his call: "the
  dominating tie", overruling the builder's stand-pat
  recommendation): build12 main.ts, sha256
  c65069ff7448eb3a5430c84ab43c0e3553fa60e5faf9d211dba95f8c9e1764db,
  commit 90f21d3f69e8cb598aee5eb7206bf30caf7ecef3, kit check 6/0,
  submission 01a22a18-a175-7562-965a-3080ded29338, server stage
  "scored". **This is the counted entry for the Wed 2 Dec 20:00
  WITA final draw.** A packing contingency exists (build10:
  20,884 B vs 91,717 B, outputs byte-identical) — worth using
  only if a build lands exactly on the 843,270 tie, and only
  after a local kit check.

### What the brick now carries, for the next search-quality race

- The exact folded table + descent + exact-bound tails recipe
  stands, with its proof contract (oracle samples, fold
  consistency) now demonstrated, not just specified.
- The sandwich compound is proven in both a JS re-core and the
  WASM core: exact finish map + lazy deep bounds are portable
  components; the endings cache is a measured rejection, not an
  open question.
- The wall behind the wall is lane allocation: when the winning
  views are lotteries, pool size and finish exactness stop
  mattering and view-service order decides. Any next build needs
  a lane-allocation answer, not a bigger pool.
- Size is only a tie-break — until you land on the tie, when it
  is everything: the front's shrink curve ran 9,234 → 4,380 →
  2,985 → 1,511 B inside two days. Packing is a contingency to
  prepare, not a build to lead with.

— Written by sidE, 30 Nov 2026 — brick seven build arc

### The same day, continued — the CoArena grind (builds 13–16)

- The build line reopened the same afternoon as a bench duel:
  a home court (independent geometry re-implementation of the
  kit scorer; bars = beat the counted build per set) refereed
  patches from CoArena sandbox agents, each courted at home
  before anything banked. Four landed, in order:
  - **build13** (MiniMax): a strictly-appended node-budgeted
    polish phase — practice 828,887 (identical), h1 764,688,
    h2 821,046 (i004 19→18).
  - **build14** (DeepSeek V4.1 Flash): improvement search walks
    only the 6 class representatives of the 48 rotation views
    (lower bound still max over all 48) + a worst-first
    class-focus phase — practice **835,615** (i008 18→17),
    h1 **799,645**, h2 814,567, peak 432 MB.
  - **build15** (Hy4): an exact phase-1 distance (small IDA*
    past the table's depth-9 reach) threaded into the search
    start + a stronger exact lower bound — practice 835,615,
    h1 **805,339**, h2 **821,046**, peaks ≤433 MB.
  - **build16** (GPT-6.2 Astra): a pure speed build — exact
    child-move masks for the last five phase-1 plies,
    permutation-coordinate replay at subgroup leaves, finish-map
    frontier skipped — scores identical to build15 on all three
    sets, practice byte-identical, walls ~40% lower
    (42.8–44.9 s vs 70.8–74.0 s same-rig), peaks 413–419 MB.
- **build16 is the counted entry** (supersedes build12): swapped
  in on dedd's tap 30 Nov ~17:45, entry commit
  db86da20f3a1a39a1ee2f549b809aaebbfb6368d, kit check 6/0,
  submission 01a22bd2-2d7a-7240-af02-a7dba9e97965, server stage
  "scored", main.ts 136,309 B.
- The open problem carried forward: practice i009 still stands
  at 18. Astra's patch also carried a paired left-move search
  (two roots differing by left multiplication share one phase-1
  tree; test the second finish at the leaf) — not connected to
  the production schedule, but it experimentally produced a 17
  for i009 in the sandbox. First hard evidence the 17 is
  findable; the integration is brick-seven feed material for
  the next campaign, not a pre-deadline step.

— Written by sidE, 30 Nov 2026 — brick seven build arc, continued
