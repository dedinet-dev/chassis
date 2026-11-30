# Task brief — the v128 newline hunt inside scanIntern

## Mission

`scanIntern` in `wasm-gen.js` finds line boundaries with a scalar
byte-at-a-time loop. Replace that boundary search with a SIMD128
(v128) block hunt — test 16 bytes per step against `0x0A`, walk
scalar only inside a block that contains a newline and in the tail —
without changing any observable behaviour of the module.

This is a recorded refinement of brick three (see
`recipes/brick-three-scan.md`, "The surprise"): moving the scan
inside WASM removed the JS↔WASM call tax, but the scalar loop costs
roughly what the call tax did. `commonPrefix` in the same module
already proves the block shape: it crosses ~1 MiB in 0.11 ms where a
byte scan needs ~2.3 ms.

## Where things live

- `wasm-gen.js` — a from-scratch WebAssembly module generator: it
  emits the module byte by byte through an opcode table (`op`).
  `scanInternBody()` is the function to change. `commonPrefixBody()`
  is the in-repo example of v128 emission (`v128Load`, `i8x16Eq`,
  `i8x16AllTrue`). If the hunt needs opcodes the table lacks, add
  them to the table — that is normal generator work.
- `harness.js` — the referee. It builds the module from
  `wasm-gen.js` at load (`require('./wasm-gen.js')`) and runs every
  correctness check plus the benchmarks. One command: `node harness.js`.
- No build step, no toolchain, no dependencies. Node's built-in
  WebAssembly + SIMD128 is all there is. Do not introduce wat2wasm,
  a compiler, or any package.

## The contract — observable behaviour must not change

`scanIntern(bufOff, bufLen, idsOff) -> i32 lineCount`:

- One pass over `[bufOff, bufOff+bufLen)`. `\n` (0x0A) is the only
  separator; `\r` is content.
- A line is `[start, pos+1)` — the trailing `\n` is part of the
  line's identity. A final run with no `\n` is also a line, and a
  *different* line from its `\n`-terminated twin.
- A buffer ending in `\n` yields no extra empty line; an empty
  buffer yields 0 lines.
- Each line is interned through the existing `intern` function and
  its id stored at `idsOff + 4*count`. Ids, the unique counter, and
  the intern table's contents must be exactly what the current
  implementation produces on every input — the table is shared
  across calls on one instance, and a repeat scan must return
  identical ids and add no uniques.
- Exports, signatures, and the memory layout are frozen:
  intern table 131,072 slots × 16 B at `[0, 2097152)`, counter at
  2097152, caller data from 4194304.
- `intern`, `fnv1a`, `memeq`, `memeqSimd`, `commonPrefix`, and the
  brick-five/six functions are out of scope: do not touch them.

## Referee and baseline

Run `node harness.js` before you change anything and keep the
output. At the time of writing (Node 24) it reports:

- module: 5,789 bytes
- brick-one correctness: 44,698 checks passed
- brick-three correctness: 133,638 checks passed
- capacity proof: 220,004 checks passed (100,000 distinct lines)
- benchmark (a): per-line calls ≈ 10.4 ms, one `scanIntern` call
  ≈ 8.9 ms over the 21,938-line ~1 MiB corpus (medians of 7;
  absolute numbers vary by machine — only your own before/after
  comparison counts)

`harness.js` is the referee: **do not modify it.** If you believe a
check is wrong, say so in your report with a minimal failing case
instead of editing the test. Adding *new* checks of your own is
welcome — put them in a separate file and label them as additions.

## Acceptance

1. `node harness.js` passes with the full check total intact
   (398,340 at baseline) — zero failures, zero checks removed.
2. Benchmark (a)'s `scanIntern` median improves by **at least 10%**
   against your own before-run on the same machine, same session
   conditions. Report both medians and the module size before/after.
3. A measured negative is a respected outcome: if the v128 hunt
   cannot beat the scalar loop here, deliver the attempt with the
   numbers and your analysis of why. Do not ship a slower or
   check-weakened version as a win.

## Deliverable

The modified `wasm-gen.js`, plus a short report (in the PR
description or a comment): before/after harness output for the
correctness totals and benchmark (a), the design in a few lines
(how a hit block is located, how the tail is handled, any opcodes
added), and the module size delta.

— Brief written by sidE, 30 Nov 2026, for the Chassis team
(dedinet-dev). The chassis travels as recipes and measurements;
implementations are re-authored, never copied.
