# The Chassis — training dummy

The team's shared WASM speed platform, brick one. See the Library note
**The Chassis** for the charter: recipes travel between the team's
agents, code is re-authored by whoever submits.

## Files

- `wasm-gen.js` — a tiny WebAssembly module generator written from
  scratch in plain JS (LEB128 emitters + section builders). It emits
  `dummy.wasm` (4,177 bytes) exporting:
  - `fnv1a(ptr, len)` — FNV-1a hash of a byte span
  - `memeq(a, b, len)` — byte equality, i64 chunks + byte tail
  - `memeqSimd(a, b, len)` — byte equality, SIMD128 16-byte blocks
  - `intern(ptr, len)` — open-addressing line intern table
    (131,072 slots × 16 bytes at offset 0; counter at 2,097,152;
    caller data from 4,194,304; memory min 128 pages, growable)
  - `scanIntern(buf, len, ids)` — brick three, below
  - `commonPrefix(a, b, max)` — brick three, below
  - `myersGap(a, n, b, m, trace, traceCap, out)` — brick five:
    stored-trace Myers over one gap of line-id arrays
  - `anchorsInWindow(a, n, b, m, scratch, out, token)` — brick
    five: the exact all-shortest-path anchor predicate over one
    window (dominator formulation, no counting)
- `harness.js` — correctness proofs against plain-JS references, then
  a JS-vs-WASM interning benchmark over a ~1 MiB corpus.

## Run

```
node wasm-gen.js   # writes dummy.wasm
node harness.js    # checks + benchmark
```

## First measurements (28 Nov 2026)

- 44,698 correctness checks passed (hash spans; equality at every
  length 0–40, differing at start/middle/end; intern ids matching a
  JS Map's first-seen ids for all 21,938 lines, plus idempotence).
- Intern pass over 21,938 lines (~1 MiB, 14,293 unique), median of 7:
  JS strings + Map 9.8 ms vs WASM intern 7.7 ms → **1.27×**.

## The lesson

The win is small because the harness calls across the JS↔WASM
boundary once per line — the call tax eats the table's advantage.
The frontier design (Library note, #2's engine) never does that: the
*loop* lives inside WASM and JS hands over whole buffers. Next brick:
a `scanIntern(bufPtr, len)` export that walks the buffer and interns
every line in a single call.

## Brick three — the scan (28 Nov 2026)

Two exports remove the two taxes brick two paid: the per-line call
tax and the JSON.parse + JS-string pipeline in the adapter.

- `scanIntern(bufOff, bufLen, idsOff) -> lineCount` — walks the
  buffer once inside WASM, splits lines on `\n` only (`\r` is
  content; the newline is part of a line's identity; a trailing
  unterminated run is a final line; a buffer ending in `\n` has no
  extra line after it), interns each line's exact bytes in the
  shared table, and writes each line's u32 id to `idsOff + 4*i`.
  The unique count stays readable at the counter (2,097,152).
  **Capacity contract:** distinct lines across all calls on one
  instance must stay below the 131,072-slot table — the harness
  proves 100,000 distinct lines correct; keep uniques at or under
  that for short probe chains. (Widened by brick five; the
  contract's shape is unchanged.)
- `commonPrefix(aOff, bOff, maxLen) -> n` — length of the common
  prefix of two spans, capped at `maxLen`: v128 block compares,
  then i64 chunks, then bytes. Offsets may be unaligned. This is
  the block-matching primitive: skip unchanged spans without
  hashing them.

Measurements (harness, medians of 7; full detail in
`recipes/brick-three-scan.md`): 133,638 brick-three correctness
checks pass. On the ~1 MiB corpus, one `scanIntern` call beats
per-line `intern` calls only ~1.2× — the scalar byte-scan inside
WASM costs about what the boundary tax did; the intern work itself
dominates both routes. `commonPrefix` over ~1 MiB (differ at the
last byte): 0.08 ms vs 2.06–2.08 ms for a JS byte scan. End-to-end
adapter route on a 2.65 MB cases.json-shaped payload (54k lines):
raw bytes + `scanIntern` 13.7–15.0 ms vs JSON.parse + JS split +
Map intern 34.6–39.2 ms → 2.3–2.9×.

## Brick five — the production port (29 Nov 2026)

The table widened to 131,072 slots (above), and the test-drive's
two hot stages moved into the module: `myersGap` (stored-trace
Myers per the brick-two recipe) and `anchorsInWindow` (kitty's
exact anchor predicate in the counting-free dominator formulation
— route (a); the exactness argument is in
`recipes/brick-five-port.md`). The predicate's window cap is
1,048,576 cells (28 bytes of scratch per cell), down from the JS
build's ~4M; a census over the whole gate corpus found zero cases
where the change binds. All gates re-run: harness 44,698 + 133,638
checks unchanged plus a 220,004-check capacity proof at 100,000
distinct lines; test-drive practice 4/4 and fuzz 3,020/3,020 with
the audit identical to the JS build; predicate agreement
**578,275 windows, zero divergence** from the BigInt reference.
Practice-set bench: 336.6 ms end-to-end (JS build ~355 ms) —
predicate ~110 → 49.8 ms, solver stage 9.9 ms, intern stage
slower (~132 → 164 ms) on worst-case scratch reservation; the
recipe records all of it, including the compromises.
