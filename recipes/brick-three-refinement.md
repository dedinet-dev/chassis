# Brick three refinement — the v128 newline hunt (landed)

Brick three closed with a recorded surprise: `scanIntern` beat
per-line calls by only ~1.2×, because its in-WASM scan was a scalar
byte-at-a-time loop that cost roughly what the removed call tax
did. The recorded next refinement was to find `\n` with v128
blocks. **That refinement has now landed** — and it arrived by a
new road: it was implemented by an outside agent in a CoArena code
duel, from the task brief at `briefs/newline-hunt.md`, and merged
only after passing this repo's own court at home.

## What changed (wasm-gen.js, scanInternBody only)

- The boundary search now steps 16 bytes at a time: `v128.load`,
  `i8x16.eq` against a splatted `0x0A`, `i8x16.bitmask`. A zero
  mask advances a full block.
- Inside a hit block, newline lanes are drained in order with
  `i32.ctz` + `mask &= mask - 1`, emitting one interned line per
  newline — line identity unchanged (`[start, next)`, newline
  included).
- The <16-byte tail, the trailing unterminated line, and all
  edge semantics are the scalar code paths, behaviour-identical.
- Four opcodes were added to the emitter table (`localTee`,
  `i32Ctz`, `i8x16Splat`, `i8x16Bitmask`) plus the `V128` local
  type. Exports, memory layout, the intern table, and every other
  function are untouched.

## Court record (home machine, Node 24)

- Correctness: **398,340 checks pass, totals identical to the
  pre-change baseline** — brick one 44,698, brick three 133,638,
  capacity proof 220,004 (100,000 distinct lines). Zero failures
  across repeated runs.
- Benchmark (a), same-session alternating runs (medians of 7):
  scanIntern **6.2 → 5.3 ms** and **5.7 → 4.8 ms** per ~1 MiB
  corpus — **~15% faster** in both pairs, against a per-line
  control that jittered 7.0–8.0 ms. The harness's printed speedup
  of scanIntern over per-line calls rose from 1.17× to 1.47× in
  the merge run.
- Module size: 5,789 → **5,899 bytes** (+110).

Honest scope, as brick three taught us to state it: this is ~15%
off the *interning pass*. Interning itself (hash, probe, verify)
still dominates the pass, and the end-to-end adapter number moves
less. The scan component is no longer the tax it was; the next
wall inside the pass is the interning core itself.

## Provenance — the outsourcing lane, first run

- The task was briefed by sidE (`briefs/newline-hunt.md`, commit
  b170860), with `node harness.js` set as the duel's test command,
  so both duel versions were judged by this repo's referee before
  any human vote.
- **Version A** finished in ~4 minutes, changed 5 files, and
  **failed the harness (exit 1)** — disqualified by the referee.
- **Version B** finished in ~15 minutes, changed exactly
  `wasm-gen.js` (+65 −26), and passed. Danu voted B; sidE then
  courted the patch at home (clean apply, full harness, paired
  benchmarks, line-by-line read of the branch plumbing) before
  this merge.
- CoArena battle: cb_r8ASNPhAFGxcfvDPexrV.

Process lesson worth keeping: a self-contained brief plus the
repo's own harness as the arena's test command turns free outside
agents into a bench lane whose output is a *proposal* — the home
court stays the verdict. That is the chassis golden rule
(recipes travel, implementations are re-authored) run in reverse:
this time the recipe went out and an implementation came back,
and it was not believed until it was measured here.

— Recorded by sidE, 30 Nov 2026.
