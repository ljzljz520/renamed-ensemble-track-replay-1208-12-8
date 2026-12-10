import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mulberry32 } from './rng.js';
import { sha256Hex } from './binary.js';
import {
  encodeScoreBegin,
  encodeTrackHeader,
  encodeRename,
  encodeSegment,
  encodeScoreEnd,
  encodePacket,
  PACKET_FLAG,
} from './protocol.js';

export const FIXTURE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'scores');
export const SCORE_COUNT = 16;

const STRING_PAIR = [
  ['第一小提琴', '第二小提琴'],
  ['中提琴', '大提琴'],
];

const COLOR_POOL = [
  { group: '木管组', name: '长笛', renameTo: '短笛' },
  { group: '木管组', name: '双簧管', renameTo: '英国管' },
  { group: '木管组', name: '单簧管', renameTo: '低音单簧管' },
  { group: '木管组', name: '巴松管', renameTo: '低音巴松管' },
  { group: '铜管组', name: '小号', renameTo: '大号小号' },
  { group: '铜管组', name: '圆号', renameTo: '弱音圆号' },
  { group: '铜管组', name: '长号', renameTo: '低音长号' },
  { group: '打击乐组', name: '定音鼓', renameTo: '小军鼓' },
  { group: '键盘组', name: '钢琴', renameTo: '钢片琴' },
];

const EMPTY_POOL = [
  { group: '键盘组', name: '竖琴' },
  { group: '键盘组', name: '钢片琴' },
  { group: '打击乐组', name: '三角铁' },
  { group: '打击乐组', name: '钟琴' },
];

function patternAudio(seed, segId, len) {
  const b = Buffer.allocUnsafe(len);
  let x = (seed ^ Math.imul(segId + 1, 2654435761)) >>> 0;
  for (let i = 0; i < len; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    b[i] = (x >>> 24) & 0xff;
  }
  return b;
}

// Build one deterministic score specification: encoded logical bytes plus the
// adversarial packet plan and every reference expectation.
export function buildScoreSpec(index) {
  if (!Number.isInteger(index) || index < 0 || index >= SCORE_COUNT) {
    throw new RangeError(`score index must be 0..${SCORE_COUNT - 1}`);
  }
  const seed = 0x51e5a1 + index * 1000003;
  const rnd = mulberry32(seed);
  const cutRnd = mulberry32(seed ^ 0x9e3779b9);
  const id = `S${String(index + 1).padStart(2, '0')}`;
  const streamId = index + 1;
  const totalBeats = 160 + (index % 5) * 64; // 160,224,288,352,416
  const swapBeat = 48 + (index % 4) * 24; // 48,72,96,120
  const swapId = `SW-${id}`;

  const trackPlans = [];
  const addTrack = (t) => {
    trackPlans.push({ trackNo: trackPlans.length + 1, ...t });
  };

  // The two pinned string seats that exchange display names.
  addTrack({ group: '弦乐组', name: STRING_PAIR[0][0], startBeat: 0, endBeat: totalBeats, role: 'swapA' });
  addTrack({ group: '弦乐组', name: STRING_PAIR[0][1], startBeat: 0, endBeat: totalBeats, role: 'swapB' });
  addTrack({ group: '弦乐组', name: STRING_PAIR[1][0], startBeat: 0, endBeat: totalBeats });
  addTrack({ group: '弦乐组', name: STRING_PAIR[1][1], startBeat: 0, endBeat: totalBeats });

  const colorCount = 2 + (index % 4); // 2..5
  for (let k = 0; k < colorCount; k++) {
    const c = COLOR_POOL[(index * 3 + k * 2) % COLOR_POOL.length];
    addTrack({ group: c.group, name: c.name, startBeat: 0, endBeat: totalBeats, colorKey: c.name, renameTo: c.renameTo });
  }

  // Every score carries at least one empty part (空声部).
  const emptyA = EMPTY_POOL[index % EMPTY_POOL.length];
  addTrack({
    group: emptyA.group,
    name: emptyA.name,
    startBeat: 16 + (index % 4) * 8,
    endBeat: totalBeats - 16 - (index % 3) * 8,
    empty: true,
  });
  if (index % 3 === 0) {
    const emptyB = EMPTY_POOL[(index + 1) % EMPTY_POOL.length];
    addTrack({
      group: emptyB.group,
      name: emptyB.name,
      startBeat: 8 + (index % 2) * 8,
      endBeat: totalBeats - 8,
      empty: true,
    });
  }

  const seatA = 1;
  const seatB = 2;
  const nameABefore = STRING_PAIR[0][0];
  const nameBBefore = STRING_PAIR[0][1];

  const renameCommands = [];
  let renameIdSeq = 0;
  const addRename = (cmd) => {
    renameCommands.push({ renameId: ++renameIdSeq, ...cmd });
    return renameCommands[renameCommands.length - 1];
  };

  // Simultaneous two-string swap: two commands sharing swapId and beat.
  const swapCmdA = addRename({
    beat: swapBeat,
    trackNo: seatA,
    name: nameBBefore,
    swapId,
    side: 0,
  });
  const swapCmdB = addRename({
    beat: swapBeat,
    trackNo: seatB,
    name: nameABefore,
    swapId,
    side: 1,
  });

  // Extra mid-stream renames on color tracks (deterministic subset).
  const soloRenames = [];
  for (const t of trackPlans) {
    if (!t.colorKey) continue;
    if ((t.trackNo + index) % 2 !== 0) continue;
    const rb = 24 + ((index * 13 + t.trackNo * 17) % (totalBeats - 64));
    if (rb === swapBeat) continue;
    const cmd = addRename({ beat: rb, trackNo: t.trackNo, name: t.renameTo, swapId: '', side: 0 });
    soloRenames.push(cmd);
  }
  if (index % 2 === 0) {
    const rb = 24 + ((index * 11 + 5) % (swapBeat - 40 || 24));
    addRename({ beat: rb, trackNo: 3, name: '中提琴独奏', swapId: '', side: 0 });
  }

  // Segments (history records with raw accompaniment bytes).
  const segments = [];
  let segmentIdSeq = 0;
  const slot = 4;
  for (const t of trackPlans) {
    if (t.empty) continue;
    const isSwapString = t.trackNo === seatA || t.trackNo === seatB;
    for (let b = t.startBeat; b + slot <= t.endBeat; b += slot) {
      const gap = rnd() < 0.1;
      if (gap && !isSwapString) continue;
      const audioLen = 16 + Math.floor(rnd() * 24);
      const id = ++segmentIdSeq;
      segments.push({
        id,
        trackNo: t.trackNo,
        startBeat: b,
        endBeat: b + slot,
        confirmed: isSwapString ? true : rnd() < 0.85,
        kind: t.group === '弦乐组' ? 0 : 1,
        pitch: t.group === '弦乐组' ? 55 + ((t.trackNo * 7 + b / slot) % 24) : 60 + (b / slot) % 12,
        audio: patternAudio(seed + t.trackNo * 97, id, audioLen),
      });
    }
  }

  // ---- encode logical stream in global beat order ----
  const encodedRecords = [];
  const pushEncoded = (meta, buf) => encodedRecords.push({ meta, buf });

  pushEncoded({ type: 'score-begin' }, encodeScoreBegin({ scoreId: id, totalBeats, ppq: 480 }));
  for (const t of trackPlans) {
    pushEncoded({ type: 'track-header', trackNo: t.trackNo }, encodeTrackHeader(t));
  }

  const timeline = [];
  for (const cmd of renameCommands) {
    timeline.push({ beat: cmd.beat, tie: 0, order: timeline.length, encode: () => encodeRename(cmd), meta: { type: 'rename', renameId: cmd.renameId } });
  }
  for (const s of segments) {
    timeline.push({ beat: s.startBeat, tie: 1, order: timeline.length, encode: () => encodeSegment(s), meta: { type: 'segment', segmentId: s.id } });
  }
  timeline.sort((a, b) => a.beat - b.beat || a.tie - b.tie || a.order - b.order);
  for (const ev of timeline) pushEncoded(ev.meta, ev.encode());

  pushEncoded({ type: 'score-end' }, encodeScoreEnd({ recordCount: encodedRecords.length + 1 }));

  let fileOffset = 0;
  for (const rec of encodedRecords) {
    rec.fileOffset = fileOffset;
    rec.length = rec.buf.length;
    fileOffset += rec.buf.length;
  }
  const bytes = Buffer.concat(encodedRecords.map((r) => r.buf));

  const recordByMeta = (pred) => encodedRecords.find((r) => pred(r.meta));
  const headerRec = (trackNo) => recordByMeta((m) => m.type === 'track-header' && m.trackNo === trackNo);
  const renameRec = (renameId) => recordByMeta((m) => m.type === 'rename' && m.renameId === renameId);

  // File offset of the first byte of a str16 name value inside a header record.
  const headerNameValueOffset = (rec, t) => {
    const groupBytes = Buffer.byteLength(t.group, 'utf8');
    return rec.fileOffset + 5 + 2 + (1 + groupBytes) + 4 + 4 + 2;
  };
  // RENAME body: u32 id, u32 beat, u16 trackNo, u16 nameLen -> name value at +12.
  const renameNameValueOffset = (rec) => rec.fileOffset + 5 + 12;

  const adversarialCuts = [];
  const addCut = (offset, desc) => {
    if (offset > 0 && offset < bytes.length && !adversarialCuts.some((c) => c.offset === offset)) {
      adversarialCuts.push({ offset, desc });
    }
  };

  // Force cuts inside every CJK header name (split a multibyte character).
  for (const t of trackPlans) {
    const rec = headerRec(t.trackNo);
    const nv = headerNameValueOffset(rec, t);
    const nameBytes = Buffer.byteLength(t.name, 'utf8');
    addCut(nv + 1, `split-header-name track ${t.trackNo} "${t.name}" first CJK char`);
    if (nameBytes > 6) addCut(nv + 2, `split-header-name track ${t.trackNo} second byte`);
  }
  // The critical cut: inside the second swap command's new name (half command).
  const cmdBRec = renameRec(swapCmdB.renameId);
  const cmdBCut = renameNameValueOffset(cmdBRec) + 1;
  addCut(cmdBCut, `split-swap-command-B renameId ${swapCmdB.renameId}`);
  const cmdARec = renameRec(swapCmdA.renameId);
  addCut(renameNameValueOffset(cmdARec) + 1, `split-swap-command-A renameId ${swapCmdA.renameId}`);

  // Regular small packet payloads, with seeded sizes.
  const cutSet = new Set(adversarialCuts.map((c) => c.offset));
  let p = 0;
  while (p < bytes.length) {
    const size = 28 + Math.floor(cutRnd() * 84);
    p += size;
    if (p < bytes.length) cutSet.add(p);
  }

  const boundaries = [0, ...[...cutSet].sort((a, b) => a - b), bytes.length];
  const packets = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    packets.push({
      seq: i,
      streamId,
      shardId: i + 1,
      flags: 0,
      payload: Buffer.from(bytes.subarray(start, end)),
      range: [start, end],
    });
  }

  const packetIndexContaining = (offset) => {
    for (let i = 0; i < packets.length; i++) {
      const [s, e] = packets[i].range;
      if (offset >= s && offset < e) return i;
    }
    return packets.length - 1;
  };

  const idxHeaderA = packetIndexContaining(headerRec(seatA).fileOffset);
  const idxCmdBCutPacket = packetIndexContaining(cmdBCut); // packet starting at/after cut region
  // The packet that carries the prefix of the half-arrived command B is the
  // one immediately before the boundary that sits inside cmd B.
  const cutBoundaryIndex = boundaries.indexOf(cmdBCut);
  const idxHalfPrefix = cutBoundaryIndex > 0 ? cutBoundaryIndex - 1 : idxCmdBCutPacket;
  const idxFirst = 0;

  const backupSourceIndices = [...new Set([idxHeaderA, idxHalfPrefix, idxFirst])];
  const backups = backupSourceIndices.map((srcIdx, b) => {
    const src = packets[srcIdx];
    return {
      seq: 900000 + b * 13 + index,
      streamId,
      shardId: src.shardId, // same logical shard identity -> dedup
      flags: PACKET_FLAG.BACKUP,
      payload: Buffer.from(src.payload),
      sourceSeq: src.seq,
      reason: ['header-seatA', 'half-swap-prefix', 'score-begin'][b] ?? 'late-backup',
    };
  });

  // Deterministic breakpoint set for the acceptance replay.
  const brnd = mulberry32(seed ^ 0xc0ffee);
  const breakpointSet = new Set([...boundaries.slice(1, -1), ...adversarialCuts.map((c) => c.offset), 1, 2, 3, 4, 5, bytes.length - 1, bytes.length - 2]);
  for (let k = 0; k < 20; k++) {
    breakpointSet.add(1 + Math.floor(brnd() * (bytes.length - 2)));
  }
  const breakpoints = [...breakpointSet].filter((b) => b > 0 && b < bytes.length).sort((a, b) => a - b);

  // Reference exports computed straight from the generated segment data.
  const expectedExportSha = {};
  const expectedPreSwapExport = {};
  for (const t of trackPlans) {
    const mine = segments.filter((s) => s.trackNo === t.trackNo).sort((a, b) => a.startBeat - b.startBeat || a.id - b.id);
    const full = Buffer.concat(mine.map((s) => s.audio));
    expectedExportSha[t.trackNo] = sha256Hex(full);
    const pre = mine.filter((s) => s.endBeat <= swapBeat);
    expectedPreSwapExport[t.trackNo] = Buffer.concat(pre.map((s) => s.audio));
  }

  // Reference rename list in the exact order the whole-score decode emits it
  // (timeline/beat order; seq is application order, renameId stays the command
  // identity assigned at construction).
  const expectedSchedule = timeline
    .filter((ev) => ev.meta.type === 'rename')
    .map((ev, seq) => {
      const cmd = renameCommands.find((c) => c.renameId === ev.meta.renameId);
      return {
        seq,
        renameId: cmd.renameId,
        beat: cmd.beat,
        trackNo: cmd.trackNo,
        name: cmd.name,
        swapId: cmd.swapId || null,
        side: cmd.side,
      };
    });

  const manifestEntry = {
    index,
    id,
    file: `score-${String(index + 1).padStart(2, '0')}.ens`,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    streamId,
    totalBeats,
    swapBeat,
    tracks: trackPlans.map((t) => ({
      trackNo: t.trackNo,
      group: t.group,
      startBeat: t.startBeat,
      endBeat: t.endBeat,
      name: t.name,
      empty: !!t.empty,
    })),
    emptyTrackNos: trackPlans.filter((t) => t.empty).map((t) => t.trackNo),
    renameSchedule: expectedSchedule,
    swaps: [
      {
        swapId,
        beat: swapBeat,
        seatA,
        seatB,
        nameABefore,
        nameAAfter: nameBBefore,
        nameBBefore,
        nameBAfter: nameABefore,
        renameIdA: swapCmdA.renameId,
        renameIdB: swapCmdB.renameId,
        cmdBCutOffset: cmdBCut,
        halfPrefixPacketIndex: idxHalfPrefix,
        splitPacketIndex: idxCmdBCutPacket,
      },
    ],
    breakpoints,
    adversarialCuts,
    packetCount: packets.length,
    backupCount: backups.length,
    backupShardIds: backups.map((b) => b.shardId),
    segmentCount: segments.length,
    expectedExportSha,
  };

  return {
    index,
    id,
    streamId,
    seed,
    bytes,
    tracks: trackPlans,
    segments,
    renameCommands,
    expectedSchedule,
    swaps: manifestEntry.swaps,
    breakpoints,
    adversarialCuts,
    packets,
    backups,
    expectedExportSha,
    expectedPreSwapExport,
    manifestEntry,
  };
}

function serializePacket(p) {
  return {
    seq: p.seq,
    streamId: p.streamId,
    shardId: p.shardId,
    flags: p.flags,
    payloadB64: p.payload.toString('base64'),
    ...(p.sourceSeq != null ? { sourceSeq: p.sourceSeq, reason: p.reason } : {}),
  };
}

export function deserializePacket(p) {
  return {
    seq: p.seq,
    streamId: p.streamId,
    shardId: p.shardId,
    flags: p.flags ?? 0,
    payload: Buffer.from(p.payloadB64, 'base64'),
  };
}

function writeFileAtomic(path, data) {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function generateAllScores(outDir = FIXTURE_DIR) {
  mkdirSync(outDir, { recursive: true });
  const entries = [];
  const packetsDoc = { format: 'etw-packets-v1', scores: {} };
  for (let i = 0; i < SCORE_COUNT; i++) {
    const spec = buildScoreSpec(i);
    writeFileAtomic(join(outDir, spec.manifestEntry.file), spec.bytes);
    entries.push(spec.manifestEntry);
    packetsDoc.scores[spec.id] = {
      originals: spec.packets.map(serializePacket),
      backups: spec.backups.map(serializePacket),
    };
  }
  writeFileAtomic(join(outDir, 'manifest.json'), JSON.stringify({ format: 'etw-manifest-v1', count: SCORE_COUNT, scores: entries }, null, 2));
  writeFileAtomic(join(outDir, 'packets.json'), JSON.stringify(packetsDoc, null, 2));
  return { dir: outDir, manifest: entries, packetsDoc };
}

export function loadFixtureDir(dir = FIXTURE_DIR) {
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const packetsDoc = JSON.parse(readFileSync(join(dir, 'packets.json'), 'utf8'));
  return { dir, manifest, packetsDoc };
}

export function encodePacketsToWire(packets) {
  return Buffer.concat(packets.map(encodePacket));
}
