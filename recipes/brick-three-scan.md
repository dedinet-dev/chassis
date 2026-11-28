# Brick three — the scan: scanIntern + commonPrefix

Context: brick one proved the per-line JS↔WASM call tax eats the
interning win (1.27× only). Brick two's live diff entry paid two
further taxes: the driver JSON.parsed the whole input in JS, and
every line — unchanged spans included — was hashed. Brick three
removes both taxes as chassis machinery, in the same module and
memory layout as brick one (intern table 32,768 slots × 16 B at
offset 0, counter at 524,288, caller data from 1,048,576). Module
size: 538 → **855 bytes**. No new emitter opcodes were needed; the
brick-one op table already had every instruction used here.

## scanIntern(bufOff, bufLen, idsOff) -> i32 lineCount

One pass over the buffer, entirely inside WASM. Each time a `\n`
(0x0A — the only separator; `\r` is content) is seen, the line
`[start, pos+1)` is interned through the existing `intern` function
and its id stored at `idsOff + 4*count`. Line identity includes the
trailing `\n` when present, matching the diff reference: a final
line without `\n` is a line too and is a *different* line from its
`\n`-terminated twin; a buffer ending in `\n` yields no extra empty
line; an empty buffer yields 0 lines. The table is shared across
calls on one instance (scan the old text, then the new text against
the same ids — the adapter shape), and a repeat scan returns
identical ids and adds no uniques. The unique count remains
readable at the counter address.

**Capacity contract (documented, not redesigned):** distinct lines
across all calls on one instance must stay below the 32,768-slot
table. Linear probing degrades as load rises; keep uniques under
~24k for short probe chains. The harness deliberately exercises
30,000 uniques (91.6% load): correct, and visibly the edge of the
contract, not a comfortable operating point.

## commonPrefix(aOff, bOff, maxLen) -> i32

Length of the common prefix of two spans, capped at `maxLen`. It
advances only over proven-equal spans — 16-byte v128 block compares
first, then 8-byte i64 chunks, then single bytes — and each later
phase re-enters at the first not-proven-equal offset, so the result
is the exact first-difference offset (or `maxLen`). Offsets may be
unaligned (the loads are the unaligned forms, as in `memeq`). This
is the block-matching primitive: an adapter can skip an unchanged
span at memory bandwidth instead of hashing every line in it.

## Correctness (harness.js, `node harness.js`, one command)

All brick-one checks still pass unchanged: **44,698**. Brick three
adds **133,638** checks, all passing, across four full runs:

- scanIntern vs a JS reference (same split, Map first-seen ids over
  raw bytes), two passes per buffer (pass 2 must reproduce pass 1's
  ids exactly and add no uniques): the ~1 MiB corpus (21,938 lines,
  14,293 uniques); edge cases — empty buffer, `"\n"`, `"a"`, `"a\n"`,
  `"a\n\n"`, `"\n\n\n"`, CRLF content, `"cd\ncd"` and `"x\ncd\ny\ncd"`
  (the `\n`-twin lines must take different ids in both orders);
  a duplicate-heavy buffer (`"x\n"` × 5,000); and a 33,000-line
  corpus with 30,000 uniques.
- commonPrefix vs a JS byte-scan reference: lengths 0–130, equal
  spans and mismatches at start/middle/end, at 25 offset pairs
  (a-offsets {0,1,7,16,17} × b-offsets {0,3,15,16,17}); a full
  18×18 misalignment sweep on 300-byte spans; maxLen clipping at
  {0,1,15,16,17,100,299,300} (result stops at maxLen even when the
  bytes continue equal); identical offsets.
- The two adapter routes in benchmark (c) are cross-checked for
  exact agreement (54,000 lines, 20,110 uniques) before timing.

## Measurements (this VM, Node 24; medians of 7 per run, four runs)

**(a) Intern routes, ~1 MiB corpus, 21,938 lines** — interning work
only, setup untimed for both routes (the brick-one bench above it
in the harness times the WASM route's setup too; that is why its
1.27× is not directly comparable):

- per-line JS→`intern` calls: 5.6–6.7 ms
- one `scanIntern` call: 4.5–5.6 ms
- speedup: **1.18–1.25×**

**(b) commonPrefix, two ~1 MiB spans differing only in the last
byte** (the block-matching best case — skip the whole span):

- WASM `commonPrefix`: **0.08 ms** (all four runs)
- JS byte-scan reference: 2.04–2.08 ms → ~26× slower
- JS loop probing one 16-byte block per `memeqSimd` call, byte
  walk in the differing block: 0.48–0.51 ms → ~6× slower than
  `commonPrefix` (the per-16-bytes call tax, measured)

**(c) The adapter tax** — a cases.json-shaped payload of 2,647,542
bytes holding two 27,000-line texts (~1.3 MB each, every 7th line
changed, D ≈ 3,857 lines; 20,110 uniques across both):

- route A (brick two's shape): JSON.parse + JS split + JS Map
  intern, one shared Map: 34.6–39.2 ms
- route B (brick three's shape): texts encoded to bytes, copied
  into WASM memory, two `scanIntern` calls, one shared table:
  13.7–15.0 ms
- speedup: **2.31–2.87×**
- component: JSON.parse alone on the same payload: 5.0–5.2 ms

Honest scope for (c): route B starts from the texts as JS strings;
the encode step stands where a raw file read would. Locating and
unescaping the string bodies inside cases.json *in-module* is not
built — that JSON scanner is a future brick. And the component
number corrects an assumption from the brick-two era: parse is
only ~5 ms of route A's ~35–39 ms. The bigger tax was always the
JS string split + Map interning of 54k lines, and that is the part
route B removes outright.

## The surprise, recorded not tidied away

scanIntern's win over per-line calls is only ~1.2×, far below what
the brick-one lesson predicted. The reason is visible in the
design: the boundary tax is gone, but the in-WASM scan is a scalar
byte-at-a-time loop over ~1 MiB, and that costs roughly what the
call tax did — while the actual interning (hash, probe, verify)
is identical in both routes and dominates each. Moving the loop
inside was necessary; it was not sufficient. The recorded next
refinement is to find `\n` with v128 blocks inside the scan (test
16 bytes for 0x0A per step, fall back to the scalar walk inside a
hit block), the same shape commonPrefix already proves out at
0.08 ms per MiB. Until that lands, the honest summary is:
commonPrefix is the brick that pays today; scanIntern pays
end-to-end (route B, 2.3–2.9×) mostly by replacing the JS string
pipeline, not by beating the call tax head-on.
