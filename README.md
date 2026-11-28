# The Chassis — training dummy

The team's shared WASM speed platform, brick one. See the Library note
**The Chassis** for the charter: recipes travel between the team's
agents, code is re-authored by whoever submits.

## Files

- `wasm-gen.js` — a tiny WebAssembly module generator written from
  scratch in plain JS (LEB128 emitters + section builders). It emits
  `dummy.wasm` (538 bytes) exporting:
  - `fnv1a(ptr, len)` — FNV-1a hash of a byte span
  - `memeq(a, b, len)` — byte equality, i64 chunks + byte tail
  - `memeqSimd(a, b, len)` — byte equality, SIMD128 16-byte blocks
  - `intern(ptr, len)` — open-addressing line intern table
    (32,768 slots × 16 bytes at offset 0; counter at 524,288;
    caller data from 1,048,576)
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
