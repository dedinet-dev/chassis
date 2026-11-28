// The Chassis — training dummy, part 2: correctness + benchmark harness.
//
// Instantiates the module from wasm-gen.js, proves every export against
// a plain-JS reference, then benchmarks the interning pass the way a
// speed bounty would feel it: JS strings + Map vs raw bytes + WASM.

'use strict';

const { build } = require('./wasm-gen.js');

const DATA_OFF = 4194304;

// ---------- JS references ----------

function fnv1aJs(u8, off, len) {
  let h = 2166136261 | 0;
  for (let i = 0; i < len; i++) {
    h ^= u8[off + i];
    h = Math.imul(h, 16777619);
  }
  return h;
}

// deterministic PRNG so the corpus is the same on every run
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- corpus ----------
// Lines of space-joined words, each terminated by '\n' (the last one
// too, for the dummy). ~35% of lines repeat an earlier line, the way
// real file diffs are full of repeats.

function makeCorpus(targetBytes) {
  const rnd = mulberry32(20261128);
  const vocab = [];
  for (let i = 0; i < 240; i++) {
    const n = 3 + Math.floor(rnd() * 8);
    let w = '';
    for (let j = 0; j < n; j++) w += String.fromCharCode(97 + Math.floor(rnd() * 26));
    vocab.push(w);
  }
  const lines = [];
  let size = 0;
  while (size < targetBytes) {
    if (lines.length > 40 && rnd() < 0.35) {
      const prev = lines[Math.floor(rnd() * lines.length)];
      lines.push(prev);
      size += prev.length;
      continue;
    }
    const words = 3 + Math.floor(rnd() * 8);
    let line = '';
    for (let j = 0; j < words; j++) line += (j ? ' ' : '') + vocab[Math.floor(rnd() * vocab.length)];
    line += '\n';
    lines.push(line);
    size += line.length;
  }
  return Buffer.from(lines.join(''), 'utf8');
}

function lineSpans(buf) {
  const spans = [];
  let start = 0;
  for (let i = 0; i < buf.length; i++) {
    if (buf[i] === 0x0a) {
      spans.push([start, i + 1 - start]);
      start = i + 1;
    }
  }
  if (start < buf.length) spans.push([start, buf.length - start]);
  return spans;
}

// ---------- main ----------

async function main() {
  const bytes = build();
  console.log(`module: ${bytes.length} bytes`);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const ex = instance.exports;
  const mem = new Uint8Array(ex.mem.buffer);

  const corpus = makeCorpus(1 << 20); // ~1 MiB
  mem.set(corpus, DATA_OFF);
  const spans = lineSpans(corpus);
  console.log(`corpus: ${corpus.length} bytes, ${spans.length} lines`);

  let checks = 0;
  const eq = (a, b, what) => {
    checks++;
    if (a !== b) throw new Error(`MISMATCH ${what}: wasm=${a} js=${b}`);
  };

  // fnv1a on random spans
  const rnd = mulberry32(42);
  for (let t = 0; t < 500; t++) {
    const [s, l] = spans[Math.floor(rnd() * spans.length)];
    eq(ex.fnv1a(DATA_OFF + s, l), fnv1aJs(corpus, s, l), 'fnv1a');
  }

  // memeq / memeqSimd: equal pairs, and pairs differing at start/mid/end,
  // at every length 0..40 (covers the 8- and 16-byte chunk boundaries)
  const scratch = DATA_OFF + corpus.length + 1024;
  for (let len = 0; len <= 40; len++) {
    const a = Buffer.alloc(len, 0x61);
    const b = Buffer.alloc(len, 0x61);
    mem.set(a, scratch);
    mem.set(b, scratch + 4096);
    eq(ex.memeq(scratch, scratch + 4096, len), 1, `memeq equal len=${len}`);
    eq(ex.memeqSimd(scratch, scratch + 4096, len), 1, `memeqSimd equal len=${len}`);
    if (len > 0) {
      for (const pos of [0, len >> 1, len - 1]) {
        const c = Buffer.from(a);
        c[pos] = 0x62;
        mem.set(c, scratch + 8192);
        eq(ex.memeq(scratch, scratch + 8192, len), 0, `memeq diff@${pos} len=${len}`);
        eq(ex.memeqSimd(scratch, scratch + 8192, len), 0, `memeqSimd diff@${pos} len=${len}`);
      }
    }
  }

  // intern: WASM ids must match a JS Map's first-seen ids exactly,
  // and a second pass must return the same ids (idempotent).
  const ref = new Map();
  const wasmIds = new Array(spans.length);
  for (let i = 0; i < spans.length; i++) {
    const [s, l] = spans[i];
    const key = corpus.toString('utf8', s, s + l);
    if (!ref.has(key)) ref.set(key, ref.size);
    wasmIds[i] = ex.intern(DATA_OFF + s, l);
    eq(wasmIds[i], ref.get(key), `intern line ${i}`);
  }
  for (let i = 0; i < spans.length; i++) {
    const [s, l] = spans[i];
    eq(ex.intern(DATA_OFF + s, l), wasmIds[i], `intern again line ${i}`);
  }
  console.log(`correctness: ${checks} checks passed, ${ref.size} unique lines`);

  // ---------- benchmark ----------
  // A fresh instance per rep so the intern table starts empty.
  async function freshExports() {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    new Uint8Array(instance.exports.mem.buffer).set(corpus, DATA_OFF);
    return instance.exports;
  }

  function benchJs() {
    const map = new Map();
    let last = 0;
    for (const [s, l] of spans) {
      const key = corpus.toString('utf8', s, s + l);
      let id = map.get(key);
      if (id === undefined) { id = map.size; map.set(key, id); }
      last = id;
    }
    return last;
  }

  async function benchWasm() {
    const e = await freshExports();
    let last = 0;
    for (const [s, l] of spans) last = e.intern(DATA_OFF + s, l);
    return last;
  }

  const median = (xs) => xs.sort((a, b) => a - b)[xs.length >> 1];
  const REPS = 7;
  const jsTimes = [];
  const wasmTimes = [];
  for (let r = 0; r < REPS; r++) {
    let t = process.hrtime.bigint();
    benchJs();
    jsTimes.push(Number(process.hrtime.bigint() - t) / 1e6);
    t = process.hrtime.bigint();
    await benchWasm();
    wasmTimes.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  const jsMs = median(jsTimes);
  const wasmMs = median(wasmTimes);
  console.log(`intern pass over ${spans.length} lines (median of ${REPS}):`);
  console.log(`  JS strings + Map : ${jsMs.toFixed(1)} ms`);
  console.log(`  WASM intern      : ${wasmMs.toFixed(1)} ms`);
  console.log(`  speedup          : ${(jsMs / wasmMs).toFixed(2)}x`);

  // ================= brick three =================
  console.log('\n--- brick three: scanIntern + commonPrefix ---');
  let b3 = 0;
  const eq3 = (a, b, what) => {
    b3++;
    if (a !== b) throw new Error(`BRICK3 MISMATCH ${what}: wasm=${a} js=${b}`);
  };
  const COUNT_U32 = 2097152 / 4;
  const IDS_OFF = DATA_OFF + 2097152; // ids live above the ~1 MiB corpus

  // ----- scanIntern correctness -----
  // JS reference: the same lineSpans split (on '\n' only, newline kept
  // in the line's identity) + a Map's first-seen ids over raw bytes.
  function scanRef(buf) {
    const sp = lineSpans(buf);
    const map = new Map();
    const ids = new Array(sp.length);
    for (let i = 0; i < sp.length; i++) {
      const [s, l] = sp[i];
      const key = buf.toString('latin1', s, s + l);
      if (!map.has(key)) map.set(key, map.size);
      ids[i] = map.get(key);
    }
    return { ids, uniques: map.size, lines: sp.length };
  }

  async function checkScan(buf, label) {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const e = instance.exports;
    new Uint8Array(e.mem.buffer).set(buf, DATA_OFF);
    const ref = scanRef(buf);
    const u32 = new Uint32Array(e.mem.buffer);
    // pass 1 fills the table; pass 2 must return identical ids and
    // add no uniques (the table is shared across calls by design).
    for (let pass = 0; pass < 2; pass++) {
      const n = e.scanIntern(DATA_OFF, buf.length, IDS_OFF);
      eq3(n, ref.lines, `scanIntern count ${label} pass${pass}`);
      for (let i = 0; i < ref.lines; i++) {
        eq3(u32[(IDS_OFF >> 2) + i], ref.ids[i], `scanIntern id ${label} line ${i} pass${pass}`);
      }
      eq3(u32[COUNT_U32], ref.uniques, `scanIntern uniques ${label} pass${pass}`);
    }
  }

  await checkScan(corpus, 'main corpus');
  const edgeCases = [
    ['', 'empty'],
    ['\n', 'single newline'],
    ['a', 'no trailing newline'],
    ['a\n', 'one line'],
    ['a\n\n', 'empty last line'],
    ['\n\n\n', 'three newlines'],
    ['a\r\nb\r\n', 'CRLF content'],
    ['cd\ncd', 'twin: newline form first'],
    ['x\ncd\ny\ncd', 'twin: bare form last'],
  ];
  for (const [s, label] of edgeCases) await checkScan(Buffer.from(s, 'latin1'), label);
  await checkScan(Buffer.from('x\n'.repeat(5000), 'latin1'), 'duplicate-heavy');
  // ~30,000 unique lines: the previous table's edge (kept as a
  // regression corpus — with the widened table it is a light load).
  const manyParts = [];
  for (let i = 0; i < 30000; i++) manyParts.push(`unique line number ${i} with some text\n`);
  for (let i = 0; i < 30000; i += 10) manyParts.push(`unique line number ${i} with some text\n`);
  await checkScan(Buffer.from(manyParts.join(''), 'utf8'), '30k uniques');

  // ----- commonPrefix correctness -----
  function commonPrefixJs(u8, a, b, maxLen) {
    let i = 0;
    while (i < maxLen && u8[a + i] === u8[b + i]) i++;
    return i;
  }
  {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const e = instance.exports;
    const m = new Uint8Array(e.mem.buffer);
    const A0 = DATA_OFF, B0 = DATA_OFF + 1048576;
    const offsA = [0, 1, 7, 16, 17], offsB = [0, 3, 15, 16, 17];
    for (let len = 0; len <= 130; len++) {
      const content = new Uint8Array(len);
      for (let i = 0; i < len; i++) content[i] = (i * 7 + 3) & 0xff;
      for (const oa of offsA) for (const ob of offsB) {
        m.set(content, A0 + oa);
        m.set(content, B0 + ob);
        eq3(e.commonPrefix(A0 + oa, B0 + ob, len), commonPrefixJs(m, A0 + oa, B0 + ob, len),
          `cp equal len=${len} oa=${oa} ob=${ob}`);
        if (len > 0) for (const pos of [0, len >> 1, len - 1]) {
          const c2 = Uint8Array.from(content);
          c2[pos] ^= 0xff;
          m.set(c2, B0 + ob);
          eq3(e.commonPrefix(A0 + oa, B0 + ob, len), commonPrefixJs(m, A0 + oa, B0 + ob, len),
            `cp diff@${pos} len=${len} oa=${oa} ob=${ob}`);
          m.set(content, B0 + ob);
        }
      }
    }
    // full misalignment sweep on a longer span, and maxLen clipping:
    // the result must stop at maxLen even when bytes continue equal.
    const long = new Uint8Array(300);
    for (let i = 0; i < 300; i++) long[i] = (i * 13 + 5) & 0xff;
    for (let oa = 0; oa <= 17; oa++) for (let ob = 0; ob <= 17; ob++) {
      m.set(long, A0 + oa);
      m.set(long, B0 + ob);
      eq3(e.commonPrefix(A0 + oa, B0 + ob, 200), 200, `cp sweep oa=${oa} ob=${ob}`);
      eq3(e.commonPrefix(A0 + oa, B0 + ob, 137), 137, `cp sweep clip oa=${oa} ob=${ob}`);
    }
    m.set(long, A0);
    m.set(long, B0);
    for (const cap of [0, 1, 15, 16, 17, 100, 299, 300]) {
      eq3(e.commonPrefix(A0, B0, cap), cap, `cp clip cap=${cap}`);
    }
    eq3(e.commonPrefix(A0, A0, 300), 300, 'cp identical offsets');
  }
  console.log(`brick three correctness: ${b3} checks passed`);

  // ----- brick five capacity proof -----
  // ~100,000 distinct lines through scanIntern on the widened
  // 131,072-slot table (76% load), ids matching a JS Map reference —
  // the kit's own distribution reaches past 30k distinct lines, which
  // is what forced the widening. Compact lines keep the buffer plus
  // its id array inside the module's 8 MiB minimum memory, alongside
  // the ids region above it.
  {
    const capParts = [];
    for (let i = 0; i < 100000; i++) capParts.push(`u${i} pad-pad\n`);
    for (let i = 0; i < 100000; i += 10) capParts.push(`u${i} pad-pad\n`);
    const capBuf = Buffer.from(capParts.join(''), 'utf8');
    const before = b3;
    await checkScan(capBuf, '100k uniques (brick five capacity)');
    console.log(`capacity proof: ${b3 - before} checks passed (100,000 distinct lines, widened table)`);
  }

  // ----- benchmark (a): per-line intern calls vs one scanIntern call -----
  // Setup (instantiate + copy) is untimed for both routes; only the
  // interning work itself is measured — unlike the brick-one bench
  // above, which times the WASM route's setup too.
  async function benchPerLine() {
    const e = await freshExports();
    const t = process.hrtime.bigint();
    let last = 0;
    for (const [s, l] of spans) last = e.intern(DATA_OFF + s, l);
    return Number(process.hrtime.bigint() - t) / 1e6;
  }
  async function benchScan() {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const e = instance.exports;
    new Uint8Array(e.mem.buffer).set(corpus, DATA_OFF);
    const t = process.hrtime.bigint();
    e.scanIntern(DATA_OFF, corpus.length, IDS_OFF);
    return Number(process.hrtime.bigint() - t) / 1e6;
  }
  const perLineTimes = [], scanTimes = [];
  for (let r = 0; r < REPS; r++) {
    perLineTimes.push(await benchPerLine());
    scanTimes.push(await benchScan());
  }
  const perLineMs = median(perLineTimes), scanMs = median(scanTimes);
  console.log(`intern routes over ${spans.length} lines (median of ${REPS}, interning only):`);
  console.log(`  per-line JS->intern calls : ${perLineMs.toFixed(1)} ms`);
  console.log(`  one scanIntern call       : ${scanMs.toFixed(1)} ms`);
  console.log(`  speedup                   : ${(perLineMs / scanMs).toFixed(2)}x`);

  // ----- benchmark (b): commonPrefix on ~1 MiB spans differing only
  // in the final byte (the block-matching best case: skip it all) -----
  {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const e = instance.exports;
    const m = new Uint8Array(e.mem.buffer);
    const A0 = DATA_OFF, B0 = DATA_OFF + 1572864;
    m.set(corpus, A0);
    m.set(corpus, B0);
    m[B0 + corpus.length - 1] ^= 0xff;
    eq3(e.commonPrefix(A0, B0, corpus.length), corpus.length - 1, 'cp bench setup');
    // the honest straw man: a JS loop probing one 16-byte block per
    // memeqSimd call, then a byte walk inside the differing block.
    const probe = (a, b, len) => {
      let i = 0;
      while (i + 16 <= len && e.memeqSimd(a + i, b + i, 16) === 1) i += 16;
      while (i < len && m[a + i] === m[b + i]) i++;
      return i;
    };
    eq3(probe(A0, B0, corpus.length), corpus.length - 1, 'cp probe setup');
    const cpTimes = [], jsCpTimes = [], probeTimes = [];
    for (let r = 0; r < REPS; r++) {
      let t = process.hrtime.bigint();
      e.commonPrefix(A0, B0, corpus.length);
      cpTimes.push(Number(process.hrtime.bigint() - t) / 1e6);
      t = process.hrtime.bigint();
      commonPrefixJs(m, A0, B0, corpus.length);
      jsCpTimes.push(Number(process.hrtime.bigint() - t) / 1e6);
      t = process.hrtime.bigint();
      probe(A0, B0, corpus.length);
      probeTimes.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    console.log(`commonPrefix over ${corpus.length} bytes, differ at last byte (median of ${REPS}):`);
    console.log(`  WASM commonPrefix           : ${median(cpTimes).toFixed(2)} ms`);
    console.log(`  JS byte scan                : ${median(jsCpTimes).toFixed(2)} ms`);
    console.log(`  JS loop of memeqSimd probes : ${median(probeTimes).toFixed(2)} ms`);
  }

  // ----- benchmark (c): the adapter tax -----
  // A cases.json-shaped payload holding two ~27k-line texts.
  // Route A is brick two's adapter shape: JSON.parse, JS split,
  // JS Map intern. Route B is brick three's: the texts' bytes are
  // copied into WASM memory and scanIntern does both in two calls.
  // Honest scope: route B starts from the texts as JS strings (the
  // Buffer.from below is the encode step a raw file read would
  // replace); locating the string bodies inside the JSON in-module
  // is a future brick, so JSON.parse is also reported on its own.
  function makeText(seed, targetLines) {
    const rnd = mulberry32(seed);
    const vocab = [];
    for (let i = 0; i < 240; i++) {
      const n = 3 + Math.floor(rnd() * 8);
      let w = '';
      for (let j = 0; j < n; j++) w += String.fromCharCode(97 + Math.floor(rnd() * 26));
      vocab.push(w);
    }
    const lines = [];
    while (lines.length < targetLines) {
      if (lines.length > 40 && rnd() < 0.35) {
        lines.push(lines[Math.floor(rnd() * lines.length)]);
        continue;
      }
      const words = 3 + Math.floor(rnd() * 8);
      let line = '';
      for (let j = 0; j < words; j++) line += (j ? ' ' : '') + vocab[Math.floor(rnd() * vocab.length)];
      lines.push(line + '\n');
    }
    return lines;
  }
  const linesOld = makeText(777, 27000);
  const altLines = makeText(778, 4000);
  const linesNew = linesOld.map((ln, i) => (i % 7 === 3 ? altLines[((i / 7) | 0) % altLines.length] : ln));
  const textOld = linesOld.join(''), textNew = linesNew.join('');
  const payload = JSON.stringify([{ id: 'g-0001', input: { old: textOld, new: textNew } }]);

  function routeA() {
    const cases = JSON.parse(payload);
    const map = new Map();
    let count = 0;
    for (const c of cases) for (const text of [c.input.old, c.input.new]) {
      for (const line of text.split(/(?<=\n)/)) {
        if (line === '') continue; // artefact of the trailing '\n', not a line
        if (!map.has(line)) map.set(line, map.size);
        count++;
      }
    }
    return { count, uniques: map.size };
  }
  const IDS3 = DATA_OFF;
  const A3 = IDS3 + 4 * (linesOld.length + linesNew.length) + 64;
  const B3 = A3 + Buffer.byteLength(textOld) + 64;
  if (B3 + Buffer.byteLength(textNew) > 8 * 1024 * 1024) throw new Error('bench (c) layout exceeds memory');
  async function routeB() {
    const { instance } = await WebAssembly.instantiate(bytes, {});
    const e = instance.exports;
    const m = new Uint8Array(e.mem.buffer);
    const t = process.hrtime.bigint();
    const ba = Buffer.from(textOld, 'utf8'), bb = Buffer.from(textNew, 'utf8');
    m.set(ba, A3);
    const nA = e.scanIntern(A3, ba.length, IDS3);
    m.set(bb, B3);
    const nB = e.scanIntern(B3, bb.length, IDS3);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    return { count: nA + nB, uniques: new Uint32Array(e.mem.buffer)[COUNT_U32], ms };
  }
  const ra = routeA();
  const rb = await routeB();
  eq3(rb.count, ra.count, 'bench (c) route agreement: line count');
  eq3(rb.uniques, ra.uniques, 'bench (c) route agreement: uniques');
  const aTimes = [], bTimes = [], parseTimes = [];
  for (let r = 0; r < REPS; r++) {
    const t = process.hrtime.bigint();
    routeA();
    aTimes.push(Number(process.hrtime.bigint() - t) / 1e6);
    bTimes.push((await routeB()).ms);
    const t2 = process.hrtime.bigint();
    JSON.parse(payload);
    parseTimes.push(Number(process.hrtime.bigint() - t2) / 1e6);
  }
  const aMs = median(aTimes), bMs = median(bTimes);
  console.log(`adapter tax: payload ${payload.length} bytes, ${linesOld.length}+${linesNew.length} lines, ${ra.uniques} uniques (median of ${REPS}):`);
  console.log(`  route A: JSON.parse + JS split + Map intern : ${aMs.toFixed(1)} ms`);
  console.log(`  route B: raw bytes in + scanIntern x2       : ${bMs.toFixed(1)} ms`);
  console.log(`  (component: JSON.parse alone                : ${median(parseTimes).toFixed(1)} ms)`);
  console.log(`  speedup                                     : ${(aMs / bMs).toFixed(2)}x`);
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
