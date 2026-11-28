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
//
// Memory layout inside the module:
//   [0, 524288)       intern table: 32768 slots x 16 bytes
//                     slot = { hash|1 : i32, off : i32, len : i32, id : i32 }
//   [524288, 524292)  intern counter (next id)
//   [1048576, ...)    caller-owned data region (the harness writes here)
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
  i32Load: [0x28, 0x00, 0x00],
  i64Load: [0x29, 0x00, 0x00],
  i32Load8u: [0x2d, 0x00, 0x00],
  i32Store: [0x36, 0x00, 0x00],
  i32Eqz: [0x45],
  i32Eq: [0x46],
  i32Ne: [0x47],
  i32LtU: [0x49],
  i32GeU: [0x4f],
  i64Ne: [0x52],
  i32Const: (n) => [0x41, ...sleb(n)],
  i32Add: [0x6a],
  i32Sub: [0x6b],
  i32Mul: [0x6c],
  i32And: [0x71],
  i32Or: [0x72],
  i32Xor: [0x73],
  // SIMD128 (prefix 0xfd, then uleb opcode)
  v128Load: [0xfd, 0x00, 0x00, 0x00],
  i8x16Eq: [0xfd, 0x23],
  i8x16AllTrue: [0xfd, 0x63],
};

// ---------- function bodies ----------
// Function indices: 0 fnv1a, 1 memeq, 2 memeqSimd, 3 intern.
// Types: A = (i32, i32) -> i32 ; B = (i32, i32, i32) -> i32.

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
// Open addressing, linear probe, table of 32768 slots x 16 bytes at 0.
const COUNT_ADDR = 524288;
function internBody() {
  const slotField = (off) => [
    ...op.localGet(4), ...op.i32Const(off), ...op.i32Add,
  ];
  const code = [
    // h = fnv1a(ptr, len) | 1   (odd hash doubles as the occupied marker)
    ...op.localGet(0), ...op.localGet(1), ...op.call(0),
    ...op.i32Const(1), ...op.i32Or, ...op.localSet(2),
    // idx = h & 32767
    ...op.localGet(2), ...op.i32Const(32767), ...op.i32And, ...op.localSet(3),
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
      // idx = (idx + 1) & 32767
      ...op.localGet(3), ...op.i32Const(1), ...op.i32Add,
      ...op.i32Const(32767), ...op.i32And, ...op.localSet(3),
      ...op.br(0),
    ...op.end,
    ...op.unreachable,
  ];
  return funcBody([[4, I32]], code);
}

// ---------- module assembly ----------

function build() {
  const typeSec = section(1, vec([
    [FUNC, 0x02, I32, I32, 0x01, I32],       // A: (i32, i32) -> i32
    [FUNC, 0x03, I32, I32, I32, 0x01, I32],  // B: (i32, i32, i32) -> i32
  ]));
  const funcSec = section(3, vec([[0], [1], [1], [0]])); // fnv:A memeq:B simd:B intern:A
  const memSec = section(5, vec([[0x00, ...uleb(64)]])); // memory, min 64 pages (4 MiB)
  const exportSec = section(7, vec([
    [...name('mem'), 0x02, 0x00],
    [...name('fnv1a'), 0x00, 0x00],
    [...name('memeq'), 0x00, 0x01],
    [...name('memeqSimd'), 0x00, 0x02],
    [...name('intern'), 0x00, 0x03],
  ]));
  const codeSec = section(10, vec([
    [...fnv1aBody()], [...memeqBody()], [...memeqSimdBody()], [...internBody()],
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

module.exports = { build };
