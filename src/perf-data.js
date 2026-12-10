import {
  encodeScoreBegin,
  encodeTrackHeader,
  encodeRename,
  encodeSegment,
  encodeScoreEnd,
} from './protocol.js';
import { encodePacketsToWire } from './fixtures.js';

// 300k-segment history with four name-swap pairs (name reuse after renames)
// plus two stable seats. Used by the old-name lookup hard-line benchmark.
export function buildHistoryDataset({ recordCount = 300000 } = {}) {
  const seats = [
    { trackNo: 1, group: '弦乐组', initial: '第一小提琴', swapped: '第二小提琴', swapBeat: 10000 },
    { trackNo: 2, group: '弦乐组', initial: '第二小提琴', swapped: '第一小提琴', swapBeat: 10000 },
    { trackNo: 3, group: '弦乐组', initial: '中提琴', swapped: '大提琴', swapBeat: 20000 },
    { trackNo: 4, group: '弦乐组', initial: '大提琴', swapped: '中提琴', swapBeat: 20000 },
    { trackNo: 5, group: '木管组', initial: '长笛', swapped: '双簧管', swapBeat: 5000 },
    { trackNo: 6, group: '木管组', initial: '双簧管', swapped: '长笛', swapBeat: 5000 },
    { trackNo: 7, group: '铜管组', initial: '小号', swapped: '圆号', swapBeat: 15000 },
    { trackNo: 8, group: '铜管组', initial: '圆号', swapped: '小号', swapBeat: 15000 },
    { trackNo: 9, group: '木管组', initial: '单簧管', swapped: null, swapBeat: null },
    { trackNo: 10, group: '木管组', initial: '巴松管', swapped: null, swapBeat: null },
  ];
  const perSeat = Math.floor(recordCount / seats.length);
  const totalBeats = perSeat;
  const scoreId = 'HIST300K';

  const records = [];
  records.push(encodeScoreBegin({ scoreId, totalBeats, ppq: 480 }));
  for (const s of seats) {
    records.push(encodeTrackHeader({
      trackNo: s.trackNo,
      group: s.group,
      startBeat: 0,
      endBeat: totalBeats,
      name: s.initial,
      empty: false,
    }));
  }

  let renameId = 0;
  const swapCommands = [];
  for (const s of seats) {
    if (s.swapped == null) continue;
    const cmd = { renameId: ++renameId, beat: s.swapBeat, trackNo: s.trackNo, name: s.swapped, swapId: `SW-${s.swapBeat}`, side: s.trackNo % 2 };
    swapCommands.push(cmd);
  }

  let segmentId = 0;
  for (let beat = 0; beat < perSeat; beat++) {
    for (const cmd of swapCommands) {
      if (cmd.beat === beat) records.push(encodeRename(cmd));
    }
    for (const s of seats) {
      const audio = Buffer.alloc(16);
      audio.writeUInt32BE((segmentId * 2654435761) >>> 0, 0);
      audio.writeUInt32BE(s.trackNo, 4);
      audio.writeUInt32BE(beat, 8);
      audio[12] = (segmentId >>> 8) & 0xff;
      audio[13] = segmentId & 0xff;
      audio[14] = (s.trackNo * 37 + beat) & 0xff;
      audio[15] = (beat * 13) & 0xff;
      records.push(encodeSegment({
        id: ++segmentId,
        trackNo: s.trackNo,
        startBeat: beat,
        endBeat: beat + 1,
        confirmed: true,
        kind: s.group === '弦乐组' ? 0 : 1,
        pitch: 60 + (beat % 24),
        audio,
      }));
    }
  }
  records.push(encodeScoreEnd({ recordCount: records.length }));
  const bytes = Buffer.concat(records);

  const expectedOldName = new Map([
    ['第一小提琴', { trackNo: 1, renameBeat: 10000, segmentStart: 9999 }],
    ['第二小提琴', { trackNo: 2, renameBeat: 10000, segmentStart: 9999 }],
    ['中提琴', { trackNo: 3, renameBeat: 20000, segmentStart: 19999 }],
    ['大提琴', { trackNo: 4, renameBeat: 20000, segmentStart: 19999 }],
    ['长笛', { trackNo: 5, renameBeat: 5000, segmentStart: 4999 }],
    ['双簧管', { trackNo: 6, renameBeat: 5000, segmentStart: 4999 }],
    ['小号', { trackNo: 7, renameBeat: 15000, segmentStart: 14999 }],
    ['圆号', { trackNo: 8, renameBeat: 15000, segmentStart: 14999 }],
  ]);

  return { bytes, seats, perSeat, segmentCount: segmentId, expectedOldName, scoreId };
}

// One large packetized data stream for throughput measurement.
export function buildThroughputStream({ streamId = 1, scoreId = 'BIG', seats = 8, segmentsPerSeat = 8000, audioLen = 512, packetPayload = 4096, seed = 7 } = {}) {
  const seatDefs = Array.from({ length: seats }, (_, i) => ({
    trackNo: i + 1,
    group: i < 4 ? '弦乐组' : '木管组',
    name: `声部${i + 1}`,
  }));
  const records = [encodeScoreBegin({ scoreId: `${scoreId}-${streamId}`, totalBeats: segmentsPerSeat, ppq: 480 })];
  for (const t of seatDefs) {
    records.push(encodeTrackHeader({ trackNo: t.trackNo, group: t.group, startBeat: 0, endBeat: segmentsPerSeat, name: t.name, empty: false }));
  }
  let segId = 0;
  for (let b = 0; b < segmentsPerSeat; b++) {
    for (const t of seatDefs) {
      const audio = Buffer.allocUnsafe(audioLen);
      for (let i = 0; i < audioLen; i++) audio[i] = ((seed + segId * 31 + i * 7) & 0xff);
      records.push(encodeSegment({
        id: ++segId,
        trackNo: t.trackNo,
        startBeat: b,
        endBeat: b + 1,
        confirmed: true,
        kind: 1,
        pitch: 60 + (b % 12),
        audio,
      }));
    }
  }
  records.push(encodeScoreEnd({ recordCount: records.length }));
  const logical = Buffer.concat(records);

  // Packetize the logical stream into fixed-size payload chunks with unique shards.
  const packets = [];
  let shardId = 1;
  for (let off = 0, seq = 0; off < logical.length; off += packetPayload, seq++, shardId++) {
    packets.push({ seq, streamId, shardId, flags: 0, payload: Buffer.from(logical.subarray(off, Math.min(off + packetPayload, logical.length))) });
  }
  const wire = encodePacketsToWire(packets);
  return { wire, logicalBytes: logical.length, wireBytes: wire.length, packetCount: packets.length, segmentCount: segId, trackCount: seats };
}
