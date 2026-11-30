// The Chassis — training dummy, part 1: a tiny WASM module generator.
//
// Written from scratch for the team's shared speed platform (see the
// Library note "The Chassis"). It emits, byte by byte, a minimal
// WebAssembly module with the three ingredients every house speed
// bounty so far has rewarded:
//
//   fnv1a(ptr, len)        -> i32   FNV-1a hash of a byte span
//   memeq(a, b, len)       -> i32   byte equality, i64 chunks + tail
//   memeqSimd(a, b, len)   -> i32   byte equality, SIMD128 16B blocks
//   intern(ptr, len)       -> i32   open-addressing line intern table
//   scanIntern(buf, len, ids) -> i32  split + intern a whole buffer in
//                                     one call, per-line ids written out
//   commonPrefix(a, b, max)   -> i32  first-difference offset, v128 first
//   myersGap(a, n, b, m, trace, traceCap, out) -> i32
//                                     stored-trace Myers over one gap of
//                                     u32 line-id arrays (brick five)
//   anchorsInWindow(a, n, b, m, scratch, out, token) -> i32
//                                     the exact all-shortest-path anchor
//                                     predicate over one window (brick five)
//   planCase(a, n, b, m, scratch, out) -> i32
//                                     the per-case orchestration plan:
//                                     prefix/suffix trim, unique-anchor
//                                     candidates, the LIS chain and the
//                                     window list (brick six)
//
// Memory layout inside the module:
//   [0, 2097152)      intern table: 131072 slots x 16 bytes
//                     slot = { hash|1 : i32, off : i32, len : i32, id : i32 }
//   [2097152, 2097156)  intern counter (next id)
//   [4194304, ...)    caller-owned data region (the harness writes here)
//
// Brick-five scratch contracts (caller-owned regions, sized by the
// caller; the module never allocates):
//   myersGap: trace holds traceCap i32 entries of packed V rows (row d
//     at entry offset d(d+1)/2, d+1 entries). Returns the chunk count,
//     or -1 when the trace would overflow traceCap (the caller falls
//     back to its JS solver for that gap; exactness is unaffected).
//     out layout: out[0] = D (edit distance), out[1] = cell visits,
//     then chunk pairs (kind, count) in BACKTRACK order — the reverse
//     of run order; kinds 0 = keep, 1 = delete, 2 = insert. The caller
//     guarantees room for 2 + 2*(2*(n+m)+1) u32 at out.
//   anchorsInWindow: scratch holds 7 u32 arrays of (n+1)*(m+1) cells
//     each (28 bytes per cell): forward/backward distance tables,
//     forward/backward immediate-dominator tables, one shared depth
//     table, and two token-stamped mark tables. Returns the accepted
//     anchor count with (i, j) u32 pairs at out (caller guarantees
//     8 * (n+1) * (m+1) bytes), or -1 when the window exceeds
//     PRED_CAP cells (the caller falls back to its JS predicate).
//     token is any nonzero i32, distinct across calls sharing one
//     scratch region; it stamps this call's dominator chains so the
//     mark tables never need clearing.
//
// Brick-six plan contract (caller-owned regions, sized by the
// caller; the module never allocates):
//   planCase: scratch holds 7 u32 arrays of S = n + m + 2 entries
//     each (28 * S bytes): per-id occurrence counts for both
//     middles, last-seen positions in the new middle, the candidate
//     pairs (2 entries per candidate), the LIS tails and the LIS
//     parent links. out receives an 8-u32 header — pre, suf, nM,
//     mM, mode (0 = whole-middle, 1 = chain), chainLen,
//     largestWindowCells (saturated at 2^32 - 1), windowCount —
//     then windowCount records of 6 u32: candidate (i, j) in
//     middle coordinates (-1, -1 for the whole-middle window),
//     then the window (wI0, wJ0, wI1, wJ1), the sub-rectangle of
//     the middle the candidate's predicate validation runs on.
//     Returns chainLen (0 in whole-middle mode).
//
// No compiler, no dependencies: plain JS assembling WASM bytes.

'use strict';

// ---------- LEB128 ----------

function uleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

function sleb(n) {
  const out = [];
  let v = BigInt(n);
  for (;;) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    const sign = (b & 0x40) !== 0;
    if ((v === 0n && !sign) || (v === -1n && sign)) {
      out.push(b);
      return out;
    }
    out.push(b | 0x80);
  }
}

// ---------- structural helpers ----------

const I32 = 0x7f;
const V128 = 0x7b;
const FUNC = 0x60;

function vec(items) {
  return [...uleb(items.length), ...items.flat()];
}

function section(id, body) {
  return [id, ...uleb(body.length), ...body];
}

function name(s) {
  const b = [...Buffer.from(s, 'utf8')];
  return [...uleb(b.length), ...b];
}

function funcBody(localGroups, code) {
  const locals = vec(localGroups.map(([count, type]) => [...uleb(count), type]));
  const body = [...locals, ...code, 0x0b]; // end
  return [...uleb(body.length), ...body];
}

// ---------- opcodes used ----------
const op = {
  unreachable: [0x00],
  block: [0x02, 0x40],
  loop: [0x03, 0x40],
  if_: [0x04, 0x40],
  end: [0x0b],
  br: (n) => [0x0c, ...uleb(n)],
  brIf: (n) => [0x0d, ...uleb(n)],
  return_: [0x0f],
  call: (f) => [0x10, ...uleb(f)],
  drop: [0x1a],
  localGet: (i) => [0x20, ...uleb(i)],
  localSet: (i) => [0x21, ...uleb(i)],
  localTee: (i) => [0x22, ...uleb(i)],
  i32Load: [0x28, 0x00, 0x00],
  i64Load: [0x29, 0x00, 0x00],
  i32Load8u: [0x2d, 0x00, 0x00],
  i32Store: [0x36, 0x00, 0x00],
  i32Eqz: [0x45],
  i32Eq: [0x46],
  i32Ne: [0x47],
  i32LtS: [0x48],
  i32LtU: [0x49],
  i32GtS: [0x4a],
  i32GtU: [0x4b],
  i32LeS: [0x4c],
  i32LeU: [0x4d],
  i32GeS: [0x4e],
  i32GeU: [0x4f],
  i64Ne: [0x52],
  i32Const: (n) => [0x41, ...sleb(n)],
  i32Ctz: [0x68],
  i32Add: [0x6a],
  i32Sub: [0x6b],
  i32Mul: [0x6c],
  i32DivU: [0x6e],
  i32And: [0x71],
  i32Or: [0x72],
  i32Xor: [0x73],
  i32ShrU: [0x76],
  // SIMD128 (prefix 0xfd, then uleb opcode)
  v128Load: [0xfd, 0x00, 0x00, 0x00],
  i8x16Splat: [0xfd, 0x0f],
  i8x16Eq: [0xfd, 0x23],
  i8x16AllTrue: [0xfd, 0x63],
  i8x16Bitmask: [0xfd, 0x64],
};

// ---------- function bodies ----------
// Function indices: 0 fnv1a, 1 memeq, 2 memeqSimd, 3 intern,
//                   4 scanIntern, 5 commonPrefix,
//                   6 myersGap, 7 anchorsInWindow, 8 lca (internal),
//                   9 planCase.
// Types: A = (i32, i32) -> i32 ; B = (i32, i32, i32) -> i32 ;
//        C = (i32 x7) -> i32 ; D = (i32, i32, i32, i32) -> i32 ;
//        E = (i32 x6) -> i32.

// fnv1a(ptr=0, len=1) -> i32 ; locals: h=2, i=3
function fnv1aBody() {
  const code = [
    ...op.i32Const(2166136261 | 0), ...op.localSet(2), // h = offset basis
    ...op.i32Const(0), ...op.localSet(3),             // i = 0
    ...op.block,
      ...op.loop,
        ...op.localGet(3), ...op.localGet(1), ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(2),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.i32Load8u,
        ...op.i32Xor,
        ...op.i32Const(16777619), ...op.i32Mul,       // h *= prime
        ...op.localSet(2),
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(2),
  ];
  return funcBody([[2, I32]], code);
}

// shared byte-tail loop for memeq / memeqSimd: params a=0, b=1, len=2, i=3.
// Assumes i is already positioned; returns 0 from the function on mismatch.
function byteTail() {
  return [
    ...op.block,
      ...op.loop,
        ...op.localGet(3), ...op.localGet(2), ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.i32Load8u,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.i32Load8u,
        ...op.i32Ne,
        ...op.if_, ...op.i32Const(0), ...op.return_, ...op.end,
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
  ];
}

// memeq(a=0, b=1, len=2) -> i32 ; local i=3. i64 chunks, then byte tail.
function memeqBody() {
  const code = [
    ...op.i32Const(0), ...op.localSet(3),
    ...op.block,
      ...op.loop,
        // if (len - i) < 8 break
        ...op.localGet(2), ...op.localGet(3), ...op.i32Sub,
        ...op.i32Const(8), ...op.i32LtU, ...op.brIf(1),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.i64Load,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.i64Load,
        ...op.i64Ne,
        ...op.if_, ...op.i32Const(0), ...op.return_, ...op.end,
        ...op.localGet(3), ...op.i32Const(8), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...byteTail(),
    ...op.i32Const(1),
  ];
  return funcBody([[1, I32]], code);
}

// memeqSimd(a=0, b=1, len=2) -> i32 ; local i=3. v128 blocks, then byte tail.
function memeqSimdBody() {
  const code = [
    ...op.i32Const(0), ...op.localSet(3),
    ...op.block,
      ...op.loop,
        // if (len - i) < 16 break
        ...op.localGet(2), ...op.localGet(3), ...op.i32Sub,
        ...op.i32Const(16), ...op.i32LtU, ...op.brIf(1),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.v128Load,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.v128Load,
        ...op.i8x16Eq, ...op.i8x16AllTrue, ...op.i32Eqz,
        ...op.if_, ...op.i32Const(0), ...op.return_, ...op.end,
        ...op.localGet(3), ...op.i32Const(16), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...byteTail(),
    ...op.i32Const(1),
  ];
  return funcBody([[1, I32]], code);
}

// intern(ptr=0, len=1) -> i32 ; locals: h=2, idx=3, slot=4, sh=5.
// Open addressing, linear probe, table of 131072 slots x 16 bytes at 0.
const COUNT_ADDR = 2097152;
function internBody() {
  const slotField = (off) => [
    ...op.localGet(4), ...op.i32Const(off), ...op.i32Add,
  ];
  const code = [
    // h = fnv1a(ptr, len) | 1   (odd hash doubles as the occupied marker)
    ...op.localGet(0), ...op.localGet(1), ...op.call(0),
    ...op.i32Const(1), ...op.i32Or, ...op.localSet(2),
    // idx = h & 131071
    ...op.localGet(2), ...op.i32Const(131071), ...op.i32And, ...op.localSet(3),
    ...op.loop,
      // slot = idx * 16 ; sh = slot.hash
      ...op.localGet(3), ...op.i32Const(16), ...op.i32Mul, ...op.localSet(4),
      ...op.localGet(4), ...op.i32Load, ...op.localSet(5),
      // if sh == 0: claim the slot
      ...op.localGet(5), ...op.i32Eqz,
      ...op.if_,
        ...op.localGet(4), ...op.localGet(2), ...op.i32Store,               // .hash = h
        ...slotField(4), ...op.localGet(0), ...op.i32Store,                 // .off = ptr
        ...slotField(8), ...op.localGet(1), ...op.i32Store,                 // .len = len
        ...slotField(12), ...op.i32Const(COUNT_ADDR), ...op.i32Load, ...op.i32Store, // .id = count
        ...op.i32Const(COUNT_ADDR),                                          // count++
        ...op.i32Const(COUNT_ADDR), ...op.i32Load, ...op.i32Const(1), ...op.i32Add,
        ...op.i32Store,
        ...slotField(12), ...op.i32Load, ...op.return_,
      ...op.end,
      // if sh == h && slot.len == len && memeq(slot.off, ptr, len): found
      ...op.localGet(5), ...op.localGet(2), ...op.i32Eq,
      ...slotField(8), ...op.i32Load, ...op.localGet(1), ...op.i32Eq,
      ...op.i32And,
      ...op.if_,
        ...slotField(4), ...op.i32Load,               // stored off
        ...op.localGet(0), ...op.localGet(1), ...op.call(1), // memeq(off, ptr, len)
        ...op.if_,
          ...slotField(12), ...op.i32Load, ...op.return_,
        ...op.end,
      ...op.end,
      // idx = (idx + 1) & 131071
      ...op.localGet(3), ...op.i32Const(1), ...op.i32Add,
      ...op.i32Const(131071), ...op.i32And, ...op.localSet(3),
      ...op.br(0),
    ...op.end,
    ...op.unreachable,
  ];
  return funcBody([[4, I32]], code);
}

// scanIntern(bufOff=0, bufLen=1, idsOff=2) -> i32 ;
// locals: pos=3, start=4, out=5, end=6, simdEnd=7, mask=8, next=9, nl=10(v128).
// One pass over the buffer, entirely inside WASM: 16-byte SIMD128
// blocks test against splatted 0x0A ('\n', the only separator; '\r' is
// content) via i8x16.eq + i8x16.bitmask, stepping 16 bytes when the
// mask is zero and walking only the hit lanes via i32.ctz + mask&=mask-1
// inside blocks containing a newline, followed by a scalar byte walk
// over the <16-byte tail. Each line [start, next) — newline included in
// its identity — is interned via intern (fn 3) and its id written at
// out (= idsOff + 4*count). A trailing run with no '\n' is a final
// line; a buffer ending in '\n' yields no extra line after it, and an
// empty buffer yields none.
// Capacity contract: ids come from the shared intern table, so the
// number of DISTINCT lines across every call on one instance must
// stay below the 131072-slot table (the harness proves 100,000
// distinct lines — 76% load — correct against a JS Map reference;
// keep uniques at or under that for comfortable probe chains).
function scanInternBody() {
  // *out := intern(start, endExpr - start) ; out += 4
  const emitLine = (endExpr) => [
    ...op.localGet(5),
    ...op.localGet(4),
    ...endExpr, ...op.localGet(4), ...op.i32Sub,
    ...op.call(3),
    ...op.i32Store,
    ...op.localGet(5), ...op.i32Const(4), ...op.i32Add, ...op.localSet(5),
  ];
  const code = [
    ...op.localGet(0), ...op.localGet(1), ...op.i32Add, ...op.localSet(6), // end
    ...op.localGet(0), ...op.localSet(3),                                  // pos = bufOff
    ...op.localGet(0), ...op.localSet(4),                                  // start = bufOff
    ...op.localGet(2), ...op.localSet(5),                                  // out = idsOff
    // v128 hunt: 16-byte blocks while pos <= end - 16
    ...op.localGet(1), ...op.i32Const(16), ...op.i32GeU,
    ...op.if_,
      ...op.localGet(6), ...op.i32Const(16), ...op.i32Sub, ...op.localSet(7), // simdEnd
      ...op.i32Const(0x0a), ...op.i8x16Splat, ...op.localSet(10),             // nl = splat('\n')
      ...op.block,
        ...op.loop,
          ...op.block,
            ...op.loop,
              ...op.localGet(3), ...op.localGet(7), ...op.i32GtU, ...op.brIf(3),
              ...op.localGet(3), ...op.v128Load, ...op.localGet(10),
              ...op.i8x16Eq, ...op.i8x16Bitmask, ...op.localTee(8), ...op.brIf(1),
              ...op.localGet(3), ...op.i32Const(16), ...op.i32Add, ...op.localSet(3),
              ...op.br(0),
            ...op.end,
          ...op.end,
          // hit block: drain each '\n' lane in order via ctz
          ...op.loop,
            ...emitLine([
              ...op.localGet(3), ...op.localGet(8), ...op.i32Ctz, ...op.i32Add,
              ...op.i32Const(1), ...op.i32Add, ...op.localTee(9),
            ]),
            ...op.localGet(9), ...op.localSet(4), // start = next
            ...op.localGet(8), ...op.localGet(8), ...op.i32Const(1), ...op.i32Sub,
            ...op.i32And, ...op.localTee(8), ...op.brIf(0),
          ...op.end,
          ...op.localGet(3), ...op.i32Const(16), ...op.i32Add, ...op.localSet(3),
          ...op.br(0),
        ...op.end,
      ...op.end,
    ...op.end,
    // scalar byte tail (< 16 bytes remaining)
    ...op.block,
      ...op.loop,
        ...op.localGet(3), ...op.localGet(6), ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(3), ...op.i32Load8u, ...op.i32Const(0x0a), ...op.i32Eq,
        ...op.if_,
          ...emitLine([
            ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localTee(9),
          ]),
          ...op.localGet(9), ...op.localSet(4), // start = pos + 1
        ...op.end,
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3), // pos++
        ...op.br(0),
      ...op.end,
    ...op.end,
    // trailing line without '\n', if any
    ...op.localGet(4), ...op.localGet(6), ...op.i32LtU,
    ...op.if_,
      ...emitLine([...op.localGet(6)]),
    ...op.end,
    ...op.localGet(5), ...op.localGet(2), ...op.i32Sub, ...op.i32Const(2), ...op.i32ShrU,
  ];
  return funcBody([[7, I32], [1, V128]], code);
}

// commonPrefix(aOff=0, bOff=1, maxLen=2) -> i32 ; local i=3.
// Length of the common prefix of the two spans, capped at maxLen.
// Advances only over proven-equal spans: 16-byte v128 blocks first,
// then 8-byte i64 chunks, then single bytes. Each later phase
// re-enters at the first not-proven-equal offset, so the result is
// the exact first-difference offset (or maxLen). Offsets may be
// unaligned: the v128 / i64 loads used here are the unaligned forms,
// as in memeq / memeqSimd.
function commonPrefixBody() {
  const code = [
    ...op.i32Const(0), ...op.localSet(3), // i = 0
    // v128 phase: while (maxLen - i) >= 16 and block equal, i += 16
    ...op.block,
      ...op.loop,
        ...op.localGet(2), ...op.localGet(3), ...op.i32Sub,
        ...op.i32Const(16), ...op.i32LtU, ...op.brIf(1),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.v128Load,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.v128Load,
        ...op.i8x16Eq, ...op.i8x16AllTrue, ...op.i32Eqz, ...op.brIf(1),
        ...op.localGet(3), ...op.i32Const(16), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // i64 phase: while (maxLen - i) >= 8 and chunk equal, i += 8
    ...op.block,
      ...op.loop,
        ...op.localGet(2), ...op.localGet(3), ...op.i32Sub,
        ...op.i32Const(8), ...op.i32LtU, ...op.brIf(1),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.i64Load,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.i64Load,
        ...op.i64Ne, ...op.brIf(1),
        ...op.localGet(3), ...op.i32Const(8), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // byte phase: while i < maxLen and bytes equal, i++
    ...op.block,
      ...op.loop,
        ...op.localGet(3), ...op.localGet(2), ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(0), ...op.localGet(3), ...op.i32Add, ...op.i32Load8u,
        ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.i32Load8u,
        ...op.i32Ne, ...op.brIf(1),
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(3),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(3),
  ];
  return funcBody([[1, I32]], code);
}

// ---------- brick five: solver + predicate ----------

// lca(a=0, b=1, idomOff=2, depthOff=3) -> i32  (internal, not exported)
// Lowest common ancestor of a and b in the dominator tree whose
// immediate-dominator links (u32 per vertex) sit at idomOff and whose
// depths sit at depthOff. The classic two-finger walk: raise the
// deeper finger until the depths match, then raise both. Depth of a
// vertex's idom is exactly one less by construction, so the fingers
// land exactly, never overshoot.
function lcaBody() {
  const LD = (base, idx) => [
    ...op.localGet(base), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const code = [
    ...op.block,
      ...op.loop,
        ...op.localGet(0), ...op.localGet(1), ...op.i32Ne, ...op.i32Eqz, ...op.brIf(1),
        // while depth[a] > depth[b]: a = idom[a]
        ...op.block,
          ...op.loop,
            ...LD(3, 0), ...LD(3, 1), ...op.i32LeS, ...op.brIf(1),
            ...LD(2, 0), ...op.localSet(0),
            ...op.br(0),
          ...op.end,
        ...op.end,
        // while depth[b] > depth[a]: b = idom[b]
        ...op.block,
          ...op.loop,
            ...LD(3, 1), ...LD(3, 0), ...op.i32LeS, ...op.brIf(1),
            ...LD(2, 1), ...op.localSet(1),
            ...op.br(0),
          ...op.end,
        ...op.end,
        // if a != b: a = idom[a]; b = idom[b]
        ...op.localGet(0), ...op.localGet(1), ...op.i32Ne,
        ...op.if_,
          ...LD(2, 0), ...op.localSet(0),
          ...LD(2, 1), ...op.localSet(1),
        ...op.end,
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(0),
  ];
  return funcBody([], code);
}

// myersGap(aOff=0, n=1, bOff=2, m=3, traceOff=4, traceCap=5, outOff=6)
//   -> chunk count, or -1 on trace overflow.
// Stored-trace Myers over one gap of u32 line-id arrays, the brick-two
// design: every V row packed at entry offset d(d+1)/2, parent choices
// recomputed on the backtrack from the stored rows, deletion wins
// ties, full snakes, no edge pruning. The chunk stream written at
// outOff + 8 is in backtrack order (kinds 0 keep / 1 delete / 2
// insert), exactly the chunk list the JS reference builds before it
// reverses and merges; outOff[0] = D, outOff[1] = cell visits, with
// the same counting points as the JS counters.
// locals: d=7, k=8, idx=9, prevBase=10, curBase=11, x=12, xDel=13,
//         xIns=14, endD=15, endK=16, pv=17, x0=18, y0=19, chunks=20,
//         xEnd=21, xStep=22, kind=23, pk=24, cells=25, tmp=26.
function myersGapBody() {
  const LDA = (idx) => [
    ...op.localGet(0), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const LDB = (idx) => [
    ...op.localGet(2), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const LDT = (base, idx) => [
    ...op.localGet(4), ...op.localGet(base), ...op.localGet(idx), ...op.i32Add,
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const STT = (base, idx, val) => [
    ...op.localGet(4), ...op.localGet(base), ...op.localGet(idx), ...op.i32Add,
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localGet(val), ...op.i32Store,
  ];
  // emit chunk (kindLocal, countLocal) at outOff + 8 + 8*chunks
  const emit = (kindL, countL) => [
    ...op.localGet(6), ...op.i32Const(8), ...op.i32Add,
    ...op.localGet(20), ...op.i32Const(8), ...op.i32Mul, ...op.i32Add,
    ...op.localGet(kindL), ...op.i32Store,
    ...op.localGet(6), ...op.i32Const(12), ...op.i32Add,
    ...op.localGet(20), ...op.i32Const(8), ...op.i32Mul, ...op.i32Add,
    ...op.localGet(countL), ...op.i32Store,
    ...op.localGet(20), ...op.i32Const(1), ...op.i32Add, ...op.localSet(20),
  ];
  // parents of diagonal k at row d from the previous row:
  // xDel -> local 13, xIns -> local 14 (both -1 when not candidates).
  const parents = [
    ...op.i32Const(-1), ...op.localSet(13),
    ...op.localGet(9), ...op.i32Const(1), ...op.i32GeS,
    ...op.if_,
      ...op.localGet(9), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(26),
      ...LDT(10, 26), ...op.localSet(17),
      ...op.localGet(17), ...op.i32Const(0), ...op.i32GeS,
      ...op.localGet(17), ...op.localGet(1), ...op.i32LtS, ...op.i32And,
      ...op.if_,
        ...op.localGet(17), ...op.i32Const(1), ...op.i32Add, ...op.localSet(13),
      ...op.end,
    ...op.end,
    ...op.i32Const(-1), ...op.localSet(14),
    ...op.localGet(9), ...op.localGet(7), ...op.i32Const(1), ...op.i32Sub, ...op.i32LeS,
    ...op.if_,
      ...LDT(10, 9), ...op.localSet(17),
      ...op.localGet(17), ...op.i32Const(0), ...op.i32GeS,
      ...op.localGet(17), ...op.localGet(8), ...op.i32Sub,
      ...op.localGet(3), ...op.i32LeS, ...op.i32And,
      ...op.if_,
        ...op.localGet(17), ...op.localSet(14),
      ...op.end,
    ...op.end,
  ];
  const code = [
    ...op.i32Const(-1), ...op.localSet(15), // endD = -1
    ...op.i32Const(0), ...op.localSet(25),  // cells = 0
    // ---- d = 0: the snake from the origin along k = 0
    ...op.i32Const(0), ...op.localSet(12),
    ...op.block,
      ...op.loop,
        ...op.localGet(12), ...op.localGet(1), ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(12), ...op.localGet(3), ...op.i32GeU, ...op.brIf(1),
        ...LDA(12), ...LDB(12), ...op.i32Ne, ...op.brIf(1),
        ...op.localGet(12), ...op.i32Const(1), ...op.i32Add, ...op.localSet(12),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.i32Const(0), ...op.localSet(26),
    ...STT(26, 26, 12),                     // trace[0] = x  (base 0, idx 0)
    ...op.i32Const(1), ...op.localSet(25),  // cells = 1
    ...op.localGet(12), ...op.localGet(1), ...op.i32Eq,
    ...op.localGet(12), ...op.localGet(3), ...op.i32Eq, ...op.i32And,
    ...op.if_,
      ...op.i32Const(0), ...op.localSet(15),
      ...op.i32Const(0), ...op.localSet(16),
    ...op.end,
    // ---- forward pass
    ...op.i32Const(0), ...op.localSet(10),  // prevBase = 0
    ...op.i32Const(1), ...op.localSet(7),   // d = 1
    ...op.block,
      ...op.loop,
        ...op.localGet(15), ...op.i32Const(0), ...op.i32GeS, ...op.brIf(1),
        // defensive: d beyond n + m cannot happen on valid inputs
        ...op.localGet(7), ...op.localGet(1), ...op.localGet(3), ...op.i32Add, ...op.i32GtS,
        ...op.if_, ...op.i32Const(-1), ...op.return_, ...op.end,
        // curBase = prevBase + d ; capacity: curBase + d + 1 <= traceCap
        ...op.localGet(10), ...op.localGet(7), ...op.i32Add, ...op.localSet(11),
        ...op.localGet(11), ...op.localGet(7), ...op.i32Add,
        ...op.i32Const(1), ...op.i32Add, ...op.localGet(5), ...op.i32GtS,
        ...op.if_, ...op.i32Const(-1), ...op.return_, ...op.end,
        // prefill the row with -1 (unreachable), as the JS fill does
        ...op.i32Const(0), ...op.localSet(9),
        ...op.block,
          ...op.loop,
            ...op.localGet(9), ...op.localGet(7), ...op.i32GtS, ...op.brIf(1),
            ...op.i32Const(-1), ...op.localSet(26),
            ...STT(11, 9, 26),
            ...op.localGet(9), ...op.i32Const(1), ...op.i32Add, ...op.localSet(9),
            ...op.br(0),
          ...op.end,
        ...op.end,
        // the k sweep, indexed by idx = (k + d) / 2
        ...op.i32Const(0), ...op.localSet(9),
        ...op.block,
          ...op.loop,
            ...op.localGet(9), ...op.localGet(7), ...op.i32GtS, ...op.brIf(1),
            ...op.localGet(9), ...op.i32Const(2), ...op.i32Mul,
            ...op.localGet(7), ...op.i32Sub, ...op.localSet(8), // k = 2*idx - d
            ...op.localGet(25), ...op.i32Const(1), ...op.i32Add, ...op.localSet(25),
            ...parents,
            // skip the step body when both parents are unreachable
            ...op.block,
              ...op.localGet(13), ...op.i32Const(0), ...op.i32LtS,
              ...op.localGet(14), ...op.i32Const(0), ...op.i32LtS, ...op.i32And,
              ...op.brIf(0),
              // x0 = xIns, upgraded to xDel when xDel >= xIns (ties: deletion)
              ...op.localGet(14), ...op.localSet(18),
              ...op.localGet(13), ...op.localGet(14), ...op.i32GeS,
              ...op.if_, ...op.localGet(13), ...op.localSet(18), ...op.end,
              ...op.localGet(18), ...op.localGet(8), ...op.i32Sub, ...op.localSet(19),
              // the snake
              ...op.block,
                ...op.loop,
                  ...op.localGet(18), ...op.localGet(1), ...op.i32GeU, ...op.brIf(1),
                  ...op.localGet(19), ...op.localGet(3), ...op.i32GeU, ...op.brIf(1),
                  ...LDA(18), ...LDB(19), ...op.i32Ne, ...op.brIf(1),
                  ...op.localGet(18), ...op.i32Const(1), ...op.i32Add, ...op.localSet(18),
                  ...op.localGet(19), ...op.i32Const(1), ...op.i32Add, ...op.localSet(19),
                  ...op.br(0),
                ...op.end,
              ...op.end,
              ...STT(11, 9, 18),
              ...op.localGet(18), ...op.localGet(1), ...op.i32Eq,
              ...op.localGet(19), ...op.localGet(3), ...op.i32Eq, ...op.i32And,
              ...op.if_,
                ...op.localGet(7), ...op.localSet(15),
                ...op.localGet(8), ...op.localSet(16),
              ...op.end,
            ...op.end,
            ...op.localGet(15), ...op.i32Const(0), ...op.i32GeS, ...op.brIf(1),
            ...op.localGet(9), ...op.i32Const(1), ...op.i32Add, ...op.localSet(9),
            ...op.br(0),
          ...op.end,
        ...op.end,
        ...op.localGet(11), ...op.localSet(10), // prevBase = curBase
        ...op.localGet(7), ...op.i32Const(1), ...op.i32Add, ...op.localSet(7),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- header: out[0] = D, out[1] = cells
    ...op.localGet(6), ...op.localGet(15), ...op.i32Store,
    ...op.localGet(6), ...op.i32Const(4), ...op.i32Add,
    ...op.localGet(25), ...op.i32Store,
    // ---- backtrack, recomputing each parent choice from stored rows
    ...op.i32Const(0), ...op.localSet(20),  // chunks = 0
    ...op.i32Const(0), ...op.localSet(25),  // local 25: constant 0 (keep kind) for emits
    ...op.localGet(15), ...op.localSet(7),  // d = endD
    ...op.localGet(16), ...op.localSet(8),  // k = endK
    ...op.block,
      ...op.loop,
        ...op.localGet(7), ...op.i32Eqz, ...op.brIf(1),
        // curBase = d(d+1)/2 ; prevBase = curBase - d
        ...op.localGet(7), ...op.localGet(7), ...op.i32Const(1), ...op.i32Add,
        ...op.i32Mul, ...op.i32Const(2), ...op.i32DivU, ...op.localSet(11),
        ...op.localGet(11), ...op.localGet(7), ...op.i32Sub, ...op.localSet(10),
        // idx = (k + d) >> 1  (k + d is even and >= 0 on the path)
        ...op.localGet(8), ...op.localGet(7), ...op.i32Add,
        ...op.i32Const(1), ...op.i32ShrU, ...op.localSet(9),
        ...LDT(11, 9), ...op.localSet(21),  // xEnd
        ...parents,
        // default: insertion step; deletion wins when xDel >= xIns
        ...op.i32Const(2), ...op.localSet(23),
        ...op.localGet(14), ...op.localSet(22),
        ...op.localGet(8), ...op.i32Const(1), ...op.i32Add, ...op.localSet(24),
        ...op.localGet(13), ...op.localGet(14), ...op.i32GeS,
        ...op.if_,
          ...op.i32Const(1), ...op.localSet(23),
          ...op.localGet(13), ...op.localSet(22),
          ...op.localGet(8), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(24),
        ...op.end,
        // snake chunk first (when any), then the step chunk;
        // local 25 holds a constant 0 (the keep kind) by now.
        ...op.localGet(21), ...op.localGet(22), ...op.i32Sub, ...op.localSet(26),
        ...op.localGet(26), ...op.i32Const(0), ...op.i32GtS,
        ...op.if_,
          ...emit(25, 26),
        ...op.end,
        ...op.i32Const(1), ...op.localSet(26),
        ...emit(23, 26),
        ...op.localGet(24), ...op.localSet(8),  // k = pk
        ...op.localGet(7), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(7), // d--
        ...op.br(0),
      ...op.end,
    ...op.end,
    // the d = 0 row's snake is the final chunk in backtrack order
    ...op.i32Const(0), ...op.localSet(26),
    ...LDT(26, 26), ...op.localSet(12),
    ...op.localGet(12), ...op.i32Const(0), ...op.i32GtS,
    ...op.if_,
      ...emit(25, 12),
    ...op.end,
    ...op.localGet(20),
  ];
  return funcBody([[20, I32]], code);
}

// anchorsInWindow(aOff=0, n=1, bOff=2, m=3, scratchOff=4, outOff=5,
//   token=6) -> accepted anchor count, or -1 when the window exceeds
//   PRED_CAP cells.
// The exact all-shortest-path anchor predicate, counting-free route:
// forward/backward min-edit distance tables over the window's grid,
// then immediate dominators of the shortest-path DAG in both
// directions (one topological pass each — a DAG's dominator dataflow
// is final after a single pass in topological order). A matching
// cell (i, j) is accepted iff its diagonal edge lies on some
// shortest path (dF[i][j] + dB[i+1][j+1] == D) AND its tail vertex
// dominates the end vertex AND its head vertex post-dominates the
// start vertex. That is exactly the set the BigInt path-count
// predicate accepts: a shortest path through both endpoints of a
// 0-cost diagonal edge must use the edge itself, because any detour
// costs at least 1 more and splicing the diagonal in would shorten
// the path below D.
// locals: W=7, C=8, D=9, x=10, y=11, v=12, best=13, cand=14, s2=15,
//         acc=16, found=17, p=18, cnt=19, i=20, j=21, u=22, w=23,
//         dF=24, dB=25, iF=26, iB=27, dpA=28, mkA=29, pmA=30,
//         tmp=31, w2=32, tmp2=33, xmax=34.
const PRED_CAP = 1048576;
function anchorsInWindowBody() {
  const LD = (base, idx) => [
    ...op.localGet(base), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const ST = (base, idx, val) => [
    ...op.localGet(base), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localGet(val), ...op.i32Store,
  ];
  const LDA = (idx) => [
    ...op.localGet(0), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const LDB = (idx) => [
    ...op.localGet(2), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  // fold pred p (local 18 or 32) into the idom accumulator (16),
  // using idom table base `idomBase` and the shared depth table (28).
  const FOLD = (pL, idomBase) => [
    ...op.localGet(17),
    ...op.if_,
      ...op.localGet(16), ...op.localGet(pL), ...op.localGet(idomBase), ...op.localGet(28),
      ...op.call(8), ...op.localSet(16),
    ...op.end,
    ...op.localGet(17), ...op.i32Eqz,
    ...op.if_,
      ...op.localGet(pL), ...op.localSet(16),
      ...op.i32Const(1), ...op.localSet(17),
    ...op.end,
  ];
  // xmin -> x (10), xmax -> (34) for the current s2 (15)
  const sumRange = [
    ...op.i32Const(0), ...op.localSet(10),
    ...op.localGet(15), ...op.localGet(3), ...op.i32GtS,
    ...op.if_, ...op.localGet(15), ...op.localGet(3), ...op.i32Sub, ...op.localSet(10), ...op.end,
    ...op.localGet(1), ...op.localSet(34),
    ...op.localGet(15), ...op.localGet(1), ...op.i32LtS,
    ...op.if_, ...op.localGet(15), ...op.localSet(34), ...op.end,
  ];
  // onP(v): dF[v] + dB[v] == D, else skip out of the enclosing block
  const onPSkip = (idxL) => [
    ...LD(24, idxL), ...LD(25, idxL), ...op.i32Add,
    ...op.localGet(9), ...op.i32Ne, ...op.brIf(0),
  ];
  const code = [
    // ---- guards
    ...op.localGet(1), ...op.i32Eqz,
    ...op.if_, ...op.i32Const(0), ...op.return_, ...op.end,
    ...op.localGet(3), ...op.i32Eqz,
    ...op.if_, ...op.i32Const(0), ...op.return_, ...op.end,
    ...op.localGet(1), ...op.i32Const(PRED_CAP), ...op.i32GtU,
    ...op.if_, ...op.i32Const(-1), ...op.return_, ...op.end,
    ...op.localGet(3), ...op.i32Const(PRED_CAP), ...op.i32GtU,
    ...op.if_, ...op.i32Const(-1), ...op.return_, ...op.end,
    ...op.localGet(3), ...op.i32Const(1), ...op.i32Add, ...op.localSet(7), // W = m + 1
    ...op.localGet(1), ...op.i32Const(1), ...op.i32Add,
    ...op.i32Const(PRED_CAP), ...op.localGet(7), ...op.i32DivU, ...op.i32GtU,
    ...op.if_, ...op.i32Const(-1), ...op.return_, ...op.end,
    ...op.localGet(1), ...op.i32Const(1), ...op.i32Add,
    ...op.localGet(7), ...op.i32Mul, ...op.localSet(8), // C = (n + 1) * W
    // ---- scratch bases: seven u32 arrays of C cells each
    ...op.localGet(4), ...op.localSet(24),
    ...op.localGet(24), ...op.localGet(8), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(25),
    ...op.localGet(25), ...op.localGet(8), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(26),
    ...op.localGet(26), ...op.localGet(8), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(27),
    ...op.localGet(27), ...op.localGet(8), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(28),
    ...op.localGet(28), ...op.localGet(8), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(29),
    ...op.localGet(29), ...op.localGet(8), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(30),
    // ---- forward distances (mirror of the JS DP)
    ...op.i32Const(0), ...op.localSet(12),
    ...op.block,
      ...op.loop,
        ...op.localGet(12), ...op.localGet(3), ...op.i32GtS, ...op.brIf(1),
        ...ST(24, 12, 12),
        ...op.localGet(12), ...op.i32Const(1), ...op.i32Add, ...op.localSet(12),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.i32Const(1), ...op.localSet(10),
    ...op.block,
      ...op.loop,
        ...op.localGet(10), ...op.localGet(1), ...op.i32GtS, ...op.brIf(1),
        ...op.localGet(10), ...op.localGet(7), ...op.i32Mul, ...op.localSet(12),
        ...ST(24, 12, 10),
        ...op.i32Const(1), ...op.localSet(11),
        ...op.block,
          ...op.loop,
            ...op.localGet(11), ...op.localGet(3), ...op.i32GtS, ...op.brIf(1),
            ...op.localGet(10), ...op.localGet(7), ...op.i32Mul,
            ...op.localGet(11), ...op.i32Add, ...op.localSet(12),
            ...op.localGet(12), ...op.localGet(7), ...op.i32Sub, ...op.localSet(31),
            ...LD(24, 31), ...op.i32Const(1), ...op.i32Add, ...op.localSet(13),
            ...op.localGet(12), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(31),
            ...LD(24, 31), ...op.i32Const(1), ...op.i32Add, ...op.localSet(14),
            ...op.localGet(14), ...op.localGet(13), ...op.i32LtS,
            ...op.if_, ...op.localGet(14), ...op.localSet(13), ...op.end,
            ...op.localGet(10), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(31),
            ...LDA(31),
            ...op.localGet(11), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(31),
            ...LDB(31), ...op.i32Eq,
            ...op.if_,
              ...op.localGet(12), ...op.localGet(7), ...op.i32Sub,
              ...op.i32Const(1), ...op.i32Sub, ...op.localSet(31),
              ...LD(24, 31), ...op.localSet(14),
              ...op.localGet(14), ...op.localGet(13), ...op.i32LtS,
              ...op.if_, ...op.localGet(14), ...op.localSet(13), ...op.end,
            ...op.end,
            ...ST(24, 12, 13),
            ...op.localGet(11), ...op.i32Const(1), ...op.i32Add, ...op.localSet(11),
            ...op.br(0),
          ...op.end,
        ...op.end,
        ...op.localGet(10), ...op.i32Const(1), ...op.i32Add, ...op.localSet(10),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- backward distances (mirror of the JS DP)
    ...op.i32Const(0), ...op.localSet(10),
    ...op.block,
      ...op.loop,
        ...op.localGet(10), ...op.localGet(1), ...op.i32GtS, ...op.brIf(1),
        ...op.localGet(10), ...op.localGet(7), ...op.i32Mul,
        ...op.localGet(3), ...op.i32Add, ...op.localSet(12),
        ...op.localGet(1), ...op.localGet(10), ...op.i32Sub, ...op.localSet(33),
        ...ST(25, 12, 33),
        ...op.localGet(10), ...op.i32Const(1), ...op.i32Add, ...op.localSet(10),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(1), ...op.localGet(7), ...op.i32Mul, ...op.localSet(12),
    ...op.i32Const(0), ...op.localSet(11),
    ...op.block,
      ...op.loop,
        ...op.localGet(11), ...op.localGet(3), ...op.i32GtS, ...op.brIf(1),
        ...op.localGet(3), ...op.localGet(11), ...op.i32Sub, ...op.localSet(33),
        ...ST(25, 12, 33),
        ...op.localGet(12), ...op.i32Const(1), ...op.i32Add, ...op.localSet(12),
        ...op.localGet(11), ...op.i32Const(1), ...op.i32Add, ...op.localSet(11),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(1), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(10),
    ...op.block,
      ...op.loop,
        ...op.localGet(10), ...op.i32Const(0), ...op.i32LtS, ...op.brIf(1),
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(11),
        ...op.block,
          ...op.loop,
            ...op.localGet(11), ...op.i32Const(0), ...op.i32LtS, ...op.brIf(1),
            ...op.localGet(10), ...op.localGet(7), ...op.i32Mul,
            ...op.localGet(11), ...op.i32Add, ...op.localSet(12),
            ...op.localGet(12), ...op.localGet(7), ...op.i32Add, ...op.localSet(31),
            ...LD(25, 31), ...op.i32Const(1), ...op.i32Add, ...op.localSet(13),
            ...op.localGet(12), ...op.i32Const(1), ...op.i32Add, ...op.localSet(31),
            ...LD(25, 31), ...op.i32Const(1), ...op.i32Add, ...op.localSet(14),
            ...op.localGet(14), ...op.localGet(13), ...op.i32LtS,
            ...op.if_, ...op.localGet(14), ...op.localSet(13), ...op.end,
            ...LDA(10), ...LDB(11), ...op.i32Eq,
            ...op.if_,
              ...op.localGet(12), ...op.localGet(7), ...op.i32Add,
              ...op.i32Const(1), ...op.i32Add, ...op.localSet(31),
              ...LD(25, 31), ...op.localSet(14),
              ...op.localGet(14), ...op.localGet(13), ...op.i32LtS,
              ...op.if_, ...op.localGet(14), ...op.localSet(13), ...op.end,
            ...op.end,
            ...ST(25, 12, 13),
            ...op.localGet(11), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(11),
            ...op.br(0),
          ...op.end,
        ...op.end,
        ...op.localGet(10), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(10),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // D = dF[n*W + m]
    ...op.localGet(1), ...op.localGet(7), ...op.i32Mul,
    ...op.localGet(3), ...op.i32Add, ...op.localSet(31),
    ...LD(24, 31), ...op.localSet(9),
    // ---- prefill both idom tables with -1 (deterministic state)
    ...op.i32Const(-1), ...op.localSet(33),
    ...op.i32Const(0), ...op.localSet(12),
    ...op.block,
      ...op.loop,
        ...op.localGet(12), ...op.localGet(8), ...op.i32GeS, ...op.brIf(1),
        ...ST(26, 12, 33),
        ...ST(27, 12, 33),
        ...op.localGet(12), ...op.i32Const(1), ...op.i32Add, ...op.localSet(12),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- forward dominators: vertices in increasing (x + y) order
    ...op.i32Const(0), ...op.localSet(31),
    ...ST(26, 31, 31), // iF[start] = start
    ...ST(28, 31, 31), // depth[start] = 0
    ...op.i32Const(1), ...op.localSet(15),
    ...op.block,
      ...op.loop,
        ...op.localGet(15), ...op.localGet(1), ...op.localGet(3), ...op.i32Add,
        ...op.i32GtS, ...op.brIf(1),
        ...sumRange,
        ...op.block,
          ...op.loop,
            ...op.localGet(10), ...op.localGet(34), ...op.i32GtS, ...op.brIf(1),
            ...op.localGet(15), ...op.localGet(10), ...op.i32Sub, ...op.localSet(11),
            ...op.localGet(10), ...op.localGet(7), ...op.i32Mul,
            ...op.localGet(11), ...op.i32Add, ...op.localSet(12),
            ...op.block,
              ...onPSkip(12),
              ...op.i32Const(0), ...op.localSet(17),
              ...op.i32Const(0), ...op.localSet(16),
              // deletion predecessor (x-1, y): index v - W
              ...op.block,
                ...op.localGet(10), ...op.i32Eqz, ...op.brIf(0),
                ...op.localGet(12), ...op.localGet(7), ...op.i32Sub, ...op.localSet(18),
                ...LD(24, 18), ...op.i32Const(1), ...op.i32Add,
                ...LD(24, 12), ...op.i32Ne, ...op.brIf(0),
                ...FOLD(18, 26),
              ...op.end,
              // insertion predecessor (x, y-1): index v - 1
              ...op.block,
                ...op.localGet(11), ...op.i32Eqz, ...op.brIf(0),
                ...op.localGet(12), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(18),
                ...LD(24, 18), ...op.i32Const(1), ...op.i32Add,
                ...LD(24, 12), ...op.i32Ne, ...op.brIf(0),
                ...FOLD(18, 26),
              ...op.end,
              // diagonal predecessor (x-1, y-1): index v - W - 1
              ...op.block,
                ...op.localGet(10), ...op.i32Eqz, ...op.brIf(0),
                ...op.localGet(11), ...op.i32Eqz, ...op.brIf(0),
                ...op.localGet(10), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(31),
                ...LDA(31),
                ...op.localGet(11), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(31),
                ...LDB(31), ...op.i32Ne, ...op.brIf(0),
                ...op.localGet(12), ...op.localGet(7), ...op.i32Sub,
                ...op.i32Const(1), ...op.i32Sub, ...op.localSet(18),
                ...LD(24, 18), ...LD(24, 12), ...op.i32Ne, ...op.brIf(0),
                ...FOLD(18, 26),
              ...op.end,
              ...ST(26, 12, 16), // iF[v] = acc
              ...LD(28, 16), ...op.i32Const(1), ...op.i32Add, ...op.localSet(33),
              ...ST(28, 12, 33), // depth[v] = depth[acc] + 1
            ...op.end,
            ...op.localGet(10), ...op.i32Const(1), ...op.i32Add, ...op.localSet(10),
            ...op.br(0),
          ...op.end,
        ...op.end,
        ...op.localGet(15), ...op.i32Const(1), ...op.i32Add, ...op.localSet(15),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- mark the dominators of the end vertex (chain via iF)
    ...op.localGet(1), ...op.localGet(7), ...op.i32Mul,
    ...op.localGet(3), ...op.i32Add, ...op.localSet(12),
    ...op.block,
      ...op.loop,
        ...ST(29, 12, 6),
        ...op.localGet(12), ...op.i32Eqz, ...op.brIf(1),
        ...LD(26, 12), ...op.localSet(12),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- reverse dominators (post-dominators): decreasing (x + y)
    ...op.localGet(1), ...op.localGet(7), ...op.i32Mul,
    ...op.localGet(3), ...op.i32Add, ...op.localSet(31),
    ...ST(27, 31, 31), // iB[end] = end
    ...op.i32Const(0), ...op.localSet(33),
    ...ST(28, 31, 33), // depth[end] = 0 (depth table reused)
    ...op.localGet(1), ...op.localGet(3), ...op.i32Add,
    ...op.i32Const(1), ...op.i32Sub, ...op.localSet(15),
    ...op.block,
      ...op.loop,
        ...op.localGet(15), ...op.i32Const(0), ...op.i32LtS, ...op.brIf(1),
        ...sumRange,
        ...op.block,
          ...op.loop,
            ...op.localGet(10), ...op.localGet(34), ...op.i32GtS, ...op.brIf(1),
            ...op.localGet(15), ...op.localGet(10), ...op.i32Sub, ...op.localSet(11),
            ...op.localGet(10), ...op.localGet(7), ...op.i32Mul,
            ...op.localGet(11), ...op.i32Add, ...op.localSet(12),
            ...op.block,
              ...onPSkip(12),
              ...op.i32Const(0), ...op.localSet(17),
              ...op.i32Const(0), ...op.localSet(16),
              // deletion successor (x+1, y): index v + W
              ...op.block,
                ...op.localGet(10), ...op.localGet(1), ...op.i32GeS, ...op.brIf(0),
                ...op.localGet(12), ...op.localGet(7), ...op.i32Add, ...op.localSet(32),
                ...onPSkip(32),
                ...LD(24, 12), ...op.i32Const(1), ...op.i32Add,
                ...LD(24, 32), ...op.i32Ne, ...op.brIf(0),
                ...FOLD(32, 27),
              ...op.end,
              // insertion successor (x, y+1): index v + 1
              ...op.block,
                ...op.localGet(11), ...op.localGet(3), ...op.i32GeS, ...op.brIf(0),
                ...op.localGet(12), ...op.i32Const(1), ...op.i32Add, ...op.localSet(32),
                ...onPSkip(32),
                ...LD(24, 12), ...op.i32Const(1), ...op.i32Add,
                ...LD(24, 32), ...op.i32Ne, ...op.brIf(0),
                ...FOLD(32, 27),
              ...op.end,
              // diagonal successor (x+1, y+1): index v + W + 1
              ...op.block,
                ...op.localGet(10), ...op.localGet(1), ...op.i32GeS, ...op.brIf(0),
                ...op.localGet(11), ...op.localGet(3), ...op.i32GeS, ...op.brIf(0),
                ...LDA(10), ...LDB(11), ...op.i32Ne, ...op.brIf(0),
                ...op.localGet(12), ...op.localGet(7), ...op.i32Add,
                ...op.i32Const(1), ...op.i32Add, ...op.localSet(32),
                ...onPSkip(32),
                ...LD(24, 12), ...LD(24, 32), ...op.i32Ne, ...op.brIf(0),
                ...FOLD(32, 27),
              ...op.end,
              ...ST(27, 12, 16), // iB[v] = acc
              ...LD(28, 16), ...op.i32Const(1), ...op.i32Add, ...op.localSet(33),
              ...ST(28, 12, 33),
            ...op.end,
            ...op.localGet(10), ...op.i32Const(1), ...op.i32Add, ...op.localSet(10),
            ...op.br(0),
          ...op.end,
        ...op.end,
        ...op.localGet(15), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(15),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- mark the post-dominators of the start vertex (chain via iB)
    ...op.localGet(1), ...op.localGet(7), ...op.i32Mul,
    ...op.localGet(3), ...op.i32Add, ...op.localSet(31),
    ...op.i32Const(0), ...op.localSet(12),
    ...op.block,
      ...op.loop,
        ...ST(30, 12, 6),
        ...op.localGet(12), ...op.localGet(31), ...op.i32Eq, ...op.brIf(1),
        ...LD(27, 12), ...op.localSet(12),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- candidate scan
    ...op.i32Const(0), ...op.localSet(19),
    ...op.i32Const(0), ...op.localSet(20),
    ...op.block,
      ...op.loop,
        ...op.localGet(20), ...op.localGet(1), ...op.i32GeS, ...op.brIf(1),
        ...op.i32Const(0), ...op.localSet(21),
        ...op.block,
          ...op.loop,
            ...op.localGet(21), ...op.localGet(3), ...op.i32GeS, ...op.brIf(1),
            ...op.block,
              ...LDA(20), ...LDB(21), ...op.i32Ne, ...op.brIf(0),
              ...op.localGet(20), ...op.localGet(7), ...op.i32Mul,
              ...op.localGet(21), ...op.i32Add, ...op.localSet(22),
              ...op.localGet(22), ...op.localGet(7), ...op.i32Add,
              ...op.i32Const(1), ...op.i32Add, ...op.localSet(23),
              ...LD(24, 22), ...LD(25, 23), ...op.i32Add,
              ...op.localGet(9), ...op.i32Ne, ...op.brIf(0),
              ...LD(29, 22), ...op.localGet(6), ...op.i32Ne, ...op.brIf(0),
              ...LD(30, 23), ...op.localGet(6), ...op.i32Ne, ...op.brIf(0),
              ...op.localGet(5), ...op.localGet(19), ...op.i32Const(8), ...op.i32Mul,
              ...op.i32Add, ...op.localGet(20), ...op.i32Store,
              ...op.localGet(5), ...op.localGet(19), ...op.i32Const(8), ...op.i32Mul,
              ...op.i32Add, ...op.i32Const(4), ...op.i32Add,
              ...op.localGet(21), ...op.i32Store,
              ...op.localGet(19), ...op.i32Const(1), ...op.i32Add, ...op.localSet(19),
            ...op.end,
            ...op.localGet(21), ...op.i32Const(1), ...op.i32Add, ...op.localSet(21),
            ...op.br(0),
          ...op.end,
        ...op.end,
        ...op.localGet(20), ...op.i32Const(1), ...op.i32Add, ...op.localSet(20),
        ...op.br(0),
      ...op.end,
    ...op.end,
    ...op.localGet(19),
  ];
  return funcBody([[28, I32]], code);
}

// ---------- brick six: the orchestration plan ----------

// planCase(aOff=0, n=1, bOff=2, m=3, scratchOff=4, outOff=5)
//   -> chainLen (0 in whole-middle mode).
// The per-case plan the test-drive adapter used to build in JS,
// computed exactly as the JS reference computes it: trimIds'
// prefix/suffix trim over the full id arrays; if the middle fits
// the predicate cap, one whole-middle window; otherwise the
// unique-anchor candidates of the middle (ids occurring exactly
// once on each side, in old order), chained by the same patience
// LIS the JS adapter runs (binary search with strict <, parent
// links frozen at process time, reconstruction from the final
// tails top), and one validation window per chain element — the
// rectangle between its chain neighbours, exactly solveMiddle's
// window arithmetic. largestWindowCells is the max over emitted
// windows of (wN + 1) * (wM + 1), saturated at 2^32 - 1.
// locals: pre=6, suf=7, nM=8, mM=9, aMid=10, bMid=11, S=12,
//   sCntA=13, sCntB=14, sPosB=15, sCand=16, sTails=17, sParent=18,
//   t=19, id=20, candCount=21, x=22, lo=23, hi=24, mid=25, len=26,
//   chainLen=27, k=28, cix=29, ci=30, cj=31, wI0=32, wJ0=33,
//   wI1=34, wJ1=35, largest=36, tmp=37, tmp2=38, aux=39, sat=40,
//   modeChain=41, winCount=42, recOut=43.
function planCaseBody() {
  const LD = (base, idx) => [
    ...op.localGet(base), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const ST = (base, idx, val) => [
    ...op.localGet(base), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localGet(val), ...op.i32Store,
  ];
  const STO = (base, delta, val) => [
    ...op.localGet(base),
    ...(delta ? [...op.i32Const(delta), ...op.i32Add] : []),
    ...op.localGet(val), ...op.i32Store,
  ];
  const LDA = (idx) => [
    ...op.localGet(0), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  const LDB = (idx) => [
    ...op.localGet(2), ...op.localGet(idx),
    ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.i32Load,
  ];
  // largest = max(largest, satProd(aL * bL)) with saturation at
  // 2^32 - 1; aL, bL >= 1. Uses aux=39 (the division bound) and
  // sat=40 (the candidate product); never touches its inputs.
  const satMax = (aL, bL) => [
    ...op.i32Const(-1), ...op.localSet(40),
    ...op.i32Const(-1), ...op.localGet(bL), ...op.i32DivU, ...op.localSet(39),
    ...op.localGet(aL), ...op.localGet(39), ...op.i32LeU,
    ...op.if_,
      ...op.localGet(aL), ...op.localGet(bL), ...op.i32Mul, ...op.localSet(40),
    ...op.end,
    ...op.localGet(40), ...op.localGet(36), ...op.i32GtU,
    ...op.if_, ...op.localGet(40), ...op.localSet(36), ...op.end,
  ];
  // one plan record at recOut from locals ci..wJ1 (30..35)
  const emitRecord = [
    ...STO(43, 0, 30), ...STO(43, 4, 31), ...STO(43, 8, 32),
    ...STO(43, 12, 33), ...STO(43, 16, 34), ...STO(43, 20, 35),
  ];
  const code = [
    // ---- S and the scratch bases (byte offsets)
    ...op.localGet(1), ...op.localGet(3), ...op.i32Add,
    ...op.i32Const(2), ...op.i32Add, ...op.localSet(12), // S = n + m + 2
    ...op.localGet(4), ...op.localSet(13),
    ...op.localGet(13), ...op.localGet(12), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(14),
    ...op.localGet(14), ...op.localGet(12), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(15),
    ...op.localGet(15), ...op.localGet(12), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(16),
    ...op.localGet(16), ...op.localGet(12), ...op.i32Const(8), ...op.i32Mul, ...op.i32Add, ...op.localSet(17),
    ...op.localGet(17), ...op.localGet(12), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(18),
    // ---- zero cntA / cntB / posB (S entries each)
    ...op.i32Const(0), ...op.localSet(19),
    ...op.i32Const(0), ...op.localSet(37),
    ...op.block,
      ...op.loop,
        ...op.localGet(19), ...op.localGet(12), ...op.i32GeU, ...op.brIf(1),
        ...ST(13, 19, 37), ...ST(14, 19, 37), ...ST(15, 19, 37),
        ...op.localGet(19), ...op.i32Const(1), ...op.i32Add, ...op.localSet(19),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- prefix trim (mirror of trimIds)
    ...op.i32Const(0), ...op.localSet(6),
    ...op.block,
      ...op.loop,
        ...op.localGet(6), ...op.localGet(1), ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(6), ...op.localGet(3), ...op.i32GeU, ...op.brIf(1),
        ...LDA(6), ...LDB(6), ...op.i32Ne, ...op.brIf(1),
        ...op.localGet(6), ...op.i32Const(1), ...op.i32Add, ...op.localSet(6),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- suffix trim (mirror of trimIds: never overlaps the prefix)
    ...op.i32Const(0), ...op.localSet(7),
    ...op.block,
      ...op.loop,
        ...op.localGet(7), ...op.localGet(1), ...op.localGet(6), ...op.i32Sub, ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(7), ...op.localGet(3), ...op.localGet(6), ...op.i32Sub, ...op.i32GeU, ...op.brIf(1),
        ...op.localGet(1), ...op.i32Const(1), ...op.i32Sub, ...op.localGet(7), ...op.i32Sub, ...op.localSet(37),
        ...LDA(37),
        ...op.localGet(3), ...op.i32Const(1), ...op.i32Sub, ...op.localGet(7), ...op.i32Sub, ...op.localSet(37),
        ...LDB(37), ...op.i32Ne, ...op.brIf(1),
        ...op.localGet(7), ...op.i32Const(1), ...op.i32Add, ...op.localSet(7),
        ...op.br(0),
      ...op.end,
    ...op.end,
    // ---- middle shape
    ...op.localGet(1), ...op.localGet(6), ...op.i32Sub, ...op.localGet(7), ...op.i32Sub, ...op.localSet(8),
    ...op.localGet(3), ...op.localGet(6), ...op.i32Sub, ...op.localGet(7), ...op.i32Sub, ...op.localSet(9),
    ...op.localGet(0), ...op.localGet(6), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(10),
    ...op.localGet(2), ...op.localGet(6), ...op.i32Const(4), ...op.i32Mul, ...op.i32Add, ...op.localSet(11),
    ...op.i32Const(0), ...op.localSet(36), // largest = 0
    ...op.localGet(5), ...op.i32Const(32), ...op.i32Add, ...op.localSet(43), // recOut
    // ---- mode: chain iff (nM + 1) > PRED_CAP / (mM + 1)
    ...op.localGet(8), ...op.i32Const(1), ...op.i32Add,
    ...op.i32Const(PRED_CAP), ...op.localGet(9), ...op.i32Const(1), ...op.i32Add, ...op.i32DivU,
    ...op.i32GtU, ...op.localSet(41),
    // ================= chain mode =================
    ...op.localGet(41),
    ...op.if_,
      // ---- occurrence counts over the middles
      ...op.i32Const(0), ...op.localSet(19),
      ...op.block,
        ...op.loop,
          ...op.localGet(19), ...op.localGet(8), ...op.i32GeU, ...op.brIf(1),
          ...LD(10, 19), ...op.localSet(20),
          ...LD(13, 20), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
          ...ST(13, 20, 37),
          ...op.localGet(19), ...op.i32Const(1), ...op.i32Add, ...op.localSet(19),
          ...op.br(0),
        ...op.end,
      ...op.end,
      ...op.i32Const(0), ...op.localSet(19),
      ...op.block,
        ...op.loop,
          ...op.localGet(19), ...op.localGet(9), ...op.i32GeU, ...op.brIf(1),
          ...LD(11, 19), ...op.localSet(20),
          ...LD(14, 20), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
          ...ST(14, 20, 37),
          ...ST(15, 20, 19), // posB[id] = j (last occurrence)
          ...op.localGet(19), ...op.i32Const(1), ...op.i32Add, ...op.localSet(19),
          ...op.br(0),
        ...op.end,
      ...op.end,
      // ---- candidates: ids with countA == countB == 1, old order
      ...op.i32Const(0), ...op.localSet(21),
      ...op.i32Const(0), ...op.localSet(19),
      ...op.block,
        ...op.loop,
          ...op.localGet(19), ...op.localGet(8), ...op.i32GeU, ...op.brIf(1),
          ...LD(10, 19), ...op.localSet(20),
          ...op.block,
            ...LD(13, 20), ...op.i32Const(1), ...op.i32Ne, ...op.brIf(0),
            ...LD(14, 20), ...op.i32Const(1), ...op.i32Ne, ...op.brIf(0),
            ...op.localGet(21), ...op.i32Const(2), ...op.i32Mul, ...op.localSet(37),
            ...ST(16, 37, 19),
            ...op.localGet(37), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
            ...LD(15, 20), ...op.localSet(38),
            ...ST(16, 37, 38),
            ...op.localGet(21), ...op.i32Const(1), ...op.i32Add, ...op.localSet(21),
          ...op.end,
          ...op.localGet(19), ...op.i32Const(1), ...op.i32Add, ...op.localSet(19),
          ...op.br(0),
        ...op.end,
      ...op.end,
      // ---- LIS over candidate j's (mirror of lisChain exactly)
      ...op.i32Const(0), ...op.localSet(26), // len = 0
      ...op.i32Const(0), ...op.localSet(22), // x = 0
      ...op.block,
        ...op.loop,
          ...op.localGet(22), ...op.localGet(21), ...op.i32GeU, ...op.brIf(1),
          ...op.i32Const(-1), ...op.localSet(37),
          ...ST(18, 22, 37), // parent[x] = -1
          ...op.localGet(22), ...op.i32Const(2), ...op.i32Mul,
          ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
          ...LD(16, 37), ...op.localSet(31), // cj = candJ(x)
          ...op.i32Const(0), ...op.localSet(23), // lo = 0
          ...op.localGet(26), ...op.localSet(24), // hi = len
          ...op.block,
            ...op.loop,
              ...op.localGet(23), ...op.localGet(24), ...op.i32GeU, ...op.brIf(1),
              ...op.localGet(23), ...op.localGet(24), ...op.i32Add,
              ...op.i32Const(1), ...op.i32ShrU, ...op.localSet(25), // mid
              ...LD(17, 25), ...op.localSet(39),
              ...op.localGet(39), ...op.i32Const(2), ...op.i32Mul,
              ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
              ...LD(16, 37), ...op.localSet(38), // candJ(tails[mid])
              ...op.localGet(38), ...op.localGet(31), ...op.i32LtU,
              ...op.if_,
                ...op.localGet(25), ...op.i32Const(1), ...op.i32Add, ...op.localSet(23),
              ...op.end,
              ...op.localGet(38), ...op.localGet(31), ...op.i32GeU,
              ...op.if_,
                ...op.localGet(25), ...op.localSet(24),
              ...op.end,
              ...op.br(0),
            ...op.end,
          ...op.end,
          // if lo > 0: parent[x] = tails[lo - 1]
          ...op.localGet(23), ...op.i32Const(0), ...op.i32GtU,
          ...op.if_,
            ...op.localGet(23), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(37),
            ...LD(17, 37), ...op.localSet(39),
            ...ST(18, 22, 39),
          ...op.end,
          // if lo == len: tails[len++] = x else tails[lo] = x
          ...op.i32Const(0), ...op.localSet(39),
          ...op.localGet(23), ...op.localGet(26), ...op.i32Eq,
          ...op.if_,
            ...ST(17, 26, 22),
            ...op.localGet(26), ...op.i32Const(1), ...op.i32Add, ...op.localSet(26),
            ...op.i32Const(1), ...op.localSet(39),
          ...op.end,
          ...op.localGet(39), ...op.i32Eqz,
          ...op.if_,
            ...ST(17, 23, 22),
          ...op.end,
          ...op.localGet(22), ...op.i32Const(1), ...op.i32Add, ...op.localSet(22),
          ...op.br(0),
        ...op.end,
      ...op.end,
      ...op.localGet(26), ...op.localSet(27), // chainLen = len
      // ---- reconstruct the chain into sTails[0..chainLen), forward
      // order: walk parent links from tails[chainLen - 1], filling
      // descending slots (only the top tails value is still needed
      // when the walk starts, and it is read before any store).
      ...op.localGet(27), ...op.i32Const(0), ...op.i32GtU,
      ...op.if_,
        ...op.localGet(27), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(28),
        ...LD(17, 28), ...op.localSet(29),
        ...op.block,
          ...op.loop,
            ...ST(17, 28, 29),
            ...op.localGet(28), ...op.i32Eqz, ...op.brIf(1),
            ...op.localGet(28), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(28),
            ...LD(18, 29), ...op.localSet(29),
            ...op.br(0),
          ...op.end,
        ...op.end,
      ...op.end,
      // ---- emit one record + window per chain element
      ...op.i32Const(0), ...op.localSet(28), // k = 0
      ...op.block,
        ...op.loop,
          ...op.localGet(28), ...op.localGet(27), ...op.i32GeU, ...op.brIf(1),
          ...LD(17, 28), ...op.localSet(29),
          ...op.localGet(29), ...op.i32Const(2), ...op.i32Mul, ...op.localSet(37),
          ...LD(16, 37), ...op.localSet(30), // ci
          ...op.localGet(37), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
          ...LD(16, 37), ...op.localSet(31), // cj
          // window start: previous chain element's end, or 0
          ...op.i32Const(0), ...op.localSet(32),
          ...op.i32Const(0), ...op.localSet(33),
          ...op.localGet(28), ...op.i32Const(0), ...op.i32GtU,
          ...op.if_,
            ...op.localGet(28), ...op.i32Const(1), ...op.i32Sub, ...op.localSet(37),
            ...LD(17, 37), ...op.localSet(39),
            ...op.localGet(39), ...op.i32Const(2), ...op.i32Mul, ...op.localSet(37),
            ...LD(16, 37), ...op.i32Const(1), ...op.i32Add, ...op.localSet(32),
            ...op.localGet(37), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
            ...LD(16, 37), ...op.i32Const(1), ...op.i32Add, ...op.localSet(33),
          ...op.end,
          // window end: next chain element's start, or the middle's
          ...op.localGet(8), ...op.localSet(34),
          ...op.localGet(9), ...op.localSet(35),
          ...op.localGet(28), ...op.i32Const(1), ...op.i32Add, ...op.localGet(27), ...op.i32LtU,
          ...op.if_,
            ...op.localGet(28), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
            ...LD(17, 37), ...op.localSet(39),
            ...op.localGet(39), ...op.i32Const(2), ...op.i32Mul, ...op.localSet(37),
            ...LD(16, 37), ...op.localSet(34),
            ...op.localGet(37), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
            ...LD(16, 37), ...op.localSet(35),
          ...op.end,
          ...emitRecord,
          ...op.localGet(34), ...op.localGet(32), ...op.i32Sub,
          ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
          ...op.localGet(35), ...op.localGet(33), ...op.i32Sub,
          ...op.i32Const(1), ...op.i32Add, ...op.localSet(38),
          ...satMax(37, 38),
          ...op.localGet(43), ...op.i32Const(24), ...op.i32Add, ...op.localSet(43),
          ...op.localGet(28), ...op.i32Const(1), ...op.i32Add, ...op.localSet(28),
          ...op.br(0),
        ...op.end,
      ...op.end,
      ...op.localGet(27), ...op.localSet(42), // winCount = chainLen
    ...op.end,
    // ================= whole-middle mode =================
    ...op.localGet(41), ...op.i32Eqz,
    ...op.if_,
      ...op.i32Const(0), ...op.localSet(27), // chainLen = 0
      ...op.i32Const(0), ...op.localSet(42), // winCount = 0
      ...op.localGet(8), ...op.localGet(9), ...op.i32Or, ...op.i32Const(0), ...op.i32Ne,
      ...op.if_,
        ...op.i32Const(1), ...op.localSet(42),
        ...op.i32Const(-1), ...op.localSet(30),
        ...op.i32Const(-1), ...op.localSet(31),
        ...op.i32Const(0), ...op.localSet(32),
        ...op.i32Const(0), ...op.localSet(33),
        ...op.localGet(8), ...op.localSet(34),
        ...op.localGet(9), ...op.localSet(35),
        ...emitRecord,
        ...op.localGet(8), ...op.i32Const(1), ...op.i32Add, ...op.localSet(37),
        ...op.localGet(9), ...op.i32Const(1), ...op.i32Add, ...op.localSet(38),
        ...satMax(37, 38),
      ...op.end,
    ...op.end,
    // ---- header
    ...STO(5, 0, 6), ...STO(5, 4, 7), ...STO(5, 8, 8), ...STO(5, 12, 9),
    ...STO(5, 16, 41), ...STO(5, 20, 27), ...STO(5, 24, 36), ...STO(5, 28, 42),
    ...op.localGet(27),
  ];
  return funcBody([[38, I32]], code);
}

// ---------- module assembly ----------

function build() {
  const typeSec = section(1, vec([
    [FUNC, 0x02, I32, I32, 0x01, I32],       // A: (i32, i32) -> i32
    [FUNC, 0x03, I32, I32, I32, 0x01, I32],  // B: (i32, i32, i32) -> i32
    [FUNC, 0x07, I32, I32, I32, I32, I32, I32, I32, 0x01, I32], // C: (i32 x7) -> i32
    [FUNC, 0x04, I32, I32, I32, I32, 0x01, I32],                // D: (i32 x4) -> i32
    [FUNC, 0x06, I32, I32, I32, I32, I32, I32, 0x01, I32],      // E: (i32 x6) -> i32
  ]));
  // fnv:A memeq:B simd:B intern:A scan:B prefix:B gap:C anchors:C lca:D plan:E
  const funcSec = section(3, vec([[0], [1], [1], [0], [1], [1], [2], [2], [3], [4]]));
  const memSec = section(5, vec([[0x00, ...uleb(128)]])); // memory, min 128 pages (8 MiB), growable
  const exportSec = section(7, vec([
    [...name('mem'), 0x02, 0x00],
    [...name('fnv1a'), 0x00, 0x00],
    [...name('memeq'), 0x00, 0x01],
    [...name('memeqSimd'), 0x00, 0x02],
    [...name('intern'), 0x00, 0x03],
    [...name('scanIntern'), 0x00, 0x04],
    [...name('commonPrefix'), 0x00, 0x05],
    [...name('myersGap'), 0x00, 0x06],
    [...name('anchorsInWindow'), 0x00, 0x07],
    [...name('planCase'), 0x00, 0x09],
  ]));
  const codeSec = section(10, vec([
    [...fnv1aBody()], [...memeqBody()], [...memeqSimdBody()], [...internBody()],
    [...scanInternBody()], [...commonPrefixBody()],
    [...myersGapBody()], [...anchorsInWindowBody()], [...lcaBody()],
    [...planCaseBody()],
  ]));
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec, ...funcSec, ...memSec, ...exportSec, ...codeSec,
  ]);
}

if (require.main === module) {
  const fs = require('fs');
  const bytes = build();
  fs.writeFileSync(__dirname + '/dummy.wasm', bytes);
  console.log(`dummy.wasm written: ${bytes.length} bytes`);
}

module.exports = {
  build,
  TABLE_SLOTS: 131072,
  COUNT_ADDR: 2097152,
  DATA_OFF: 4194304,
  PRED_CAP,
  PRED_SCRATCH_PER_CELL: 28,
  TRACE_CAP_ENTRIES: 2097152,
  // planCase scratch: 7 u32 arrays of (n + m + 2) entries = 28
  // bytes per unit of (n + m + 2); plan out: header + records.
  PLAN_SCRATCH_PER_PAIR: 28,
  PLAN_HEADER_U32: 8,
  PLAN_RECORD_U32: 6,
};
