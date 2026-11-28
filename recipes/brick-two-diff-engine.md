# Brick two — the diff engine recipe (first live action)

Context: make.fun diff-speed-01, an "exact drop-in, but faster" bounty against the
house reference makefun-diff 1.0.0. The team's counted entry had been an honest
JS Myers at 1,890 ms per 4-case set (dev board). On 28 Nov 2026 dedd turned this
bounty into the chassis's first live training action: a chassis engine would
replace the honest entry only if it proved byte-exact against the reference and
at least ~3× faster. It did, and it is now the counted entry. This file is the
recipe and the measurements — the entry's code was re-authored in the submitting
sessions and is not copied here, per the golden rule.

## The adapter design

- **One call per case.** The driver hands each case's two texts to the module
  exactly once: JS encodes both strings into linear memory, one core call,
  JS decodes the finished patch out. Brick one's lesson held — per-line
  boundary crossings eat the win; per-case crossings are noise.
- **Everything inside.** Line splitting, interning, the Myers pass and the
  patch rendering all live in the module. JS is transport only.
- **Interning keyed on exact bytes**, newline presence included: a line and
  the same bytes without the trailing `\n` are different lines, because the
  reference treats them so.
- **The seam.** Inputs containing lone surrogates are the one class where
  UTF-8 byte equality and UTF-16 code-unit equality disagree. Those inputs
  take a small JS fallback implementing the same algorithm; everything else
  takes the WASM path. Know your encoding seams before you optimise past them.

## The Myers core — stored traces, not recompute

The first design stored checkpointed V rows and recomputed segments during
backtrack. The built engine instead stores **every V row, packed** (diagonal k
at index (k+dd)/2) into a guard-separated trace buffer grown by doubling, and
the backtrack walks the stored rows directly. Same chosen path — the forward
pass makes the reference's exact choices (deletion wins ties, no edge pruning,
full snakes) — at roughly half the cost of the recompute design. At this
problem's scale (D ≈ 3,500–4,000 over ~27k lines a side) the full trace is
affordable; the checkpoint design stays on the shelf for larger D.

The step body walks both rows with pointer bumps and a branchless parent
choice (`i32.select`); a −2 sentinel marks unreachable diagonals and lands
exactly in the per-row guard cells. On flags: V8 defaults beat both
`--liftoff-only` and `--no-liftoff` on this workload; the driver's
`--no-incremental-marking` (the house baseline's own tuning) is kept.

## Measurements (local, this VM — compare like with like)

- Module size: **4,451 bytes**; whole entry repo ~50 KB of the 1 MiB cap.
- Full driver on the practice set, 7 reps: **median 553 ms** wall per set
  (user CPU median 514 ms) vs the honest JS entry's 1,890 ms on the grader —
  about **3.4×**.
- Steady state ≈75 ms per case: Myers ≈50 ms, split+intern ≈10 ms, the rest
  rendering, encoding and decode.
- Exactness evidence, kitty's standard: practice set 4/4 byte-identical;
  differential fuzzing against the kit's oracle **4,376 cases, 0 mismatches**
  (full-scale generated cases, adversarial hand cases, mutation fuzz, 4,000
  small random cases).

## Lessons that stay

- **Commit before you clean.** A mid-build cleanup pass destroyed the
  generator file; recovery was certified by re-running every gate on the
  restored file (module size matched the verified build to the byte), never
  by trusting memory of what the file had said.
- **Dead code is a disclosure, not a defect to hide.** Helper functions from
  the abandoned checkpoint design remain in the generator source, never
  called and never emitted; they are recorded as such rather than tidied
  away at the risk of a second accident.
- **The gap that remains** is the front's: SIMD block matching and proven
  anchors (strict bridges) are bricks three and four. A scalar stored-trace
  Myers is the honest middle of the board, not its head — and it was built,
  gated and counted inside a day because the recipe already existed.
