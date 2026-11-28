// The Chassis — training dummy, part 2: correctness + benchmark harness.
//
// Instantiates the module from wasm-gen.js, proves every export against
// a plain-JS reference, then benchmarks the interning pass the way a
// speed bounty would feel it: JS strings + Map vs raw bytes + WASM.

'use strict';

const { build } = require('./wasm-gen.js');

const DATA_OFF = 1048576;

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
}

main().catch((e) => { console.error(e.message || e); process.exit(1); });
