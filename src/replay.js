import { RecordStreamParser } from './record-parser.js';
import { EnsembleTrackWindow } from './window.js';

// Decode a logical score from an arbitrary sequence of byte chunks. This is the
// breakpoint-replay path: chunk boundaries may fall anywhere, including inside
// a TLV record or a 3-byte CJK character.
export function decodeChunks(chunks, options = {}) {
  const parser = new RecordStreamParser();
  const window = new EnsembleTrackWindow(options);
  for (const chunk of chunks) {
    const records = parser.feed(chunk);
    for (const r of records) window.handleRecord(r);
  }
  parser.flush();
  window.finish();
  return window;
}

// Split a byte buffer at sorted breakpoint offsets and replay every piece.
export function replayAtBreakpoints(bytes, breakpoints, options = {}) {
  const cuts = [...new Set(breakpoints.filter((b) => b > 0 && b < bytes.length))].sort((a, b) => a - b);
  const chunks = [];
  let start = 0;
  for (const b of cuts) {
    chunks.push(Buffer.from(bytes.subarray(start, b)));
    start = b;
  }
  chunks.push(Buffer.from(bytes.subarray(start)));
  return decodeChunks(chunks, options);
}

// Two-segment replay for a single cut point: [0,b) then [b,end).
export function replayAtSingleBreakpoint(bytes, breakpoint, options = {}) {
  return decodeChunks(
    [Buffer.from(bytes.subarray(0, breakpoint)), Buffer.from(bytes.subarray(breakpoint))],
    options,
  );
}

export function scheduleKey(schedule) {
  return schedule.map((e) => [e.seq, e.renameId, e.beat, e.trackNo, e.name, e.swapId ?? '', e.side ?? -1]);
}

export function sameSchedule(a, b) {
  const ka = scheduleKey(a);
  const kb = scheduleKey(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) {
    for (let j = 0; j < ka[i].length; j++) {
      if (ka[i][j] !== kb[i][j]) return false;
    }
  }
  return true;
}

// Recursively compare two JSON-safe model snapshots, ignoring generated binding
// ids (they are deterministic per seat in practice but kept out of the
// acceptance contract).
export function semanticEqual(a, b) {
  return JSON.stringify(stripIds(a)) === JSON.stringify(stripIds(b));
}

function stripIds(value) {
  if (Array.isArray(value)) return value.map(stripIds);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === 'id' && typeof v === 'string' && v.startsWith('B')) continue;
      out[k] = stripIds(v);
    }
    return out;
  }
  return value;
}
