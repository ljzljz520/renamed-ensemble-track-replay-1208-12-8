import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { ShardRegistry, ShardConflictError } from '../src/shard-registry.js';
import { EnsembleTrackWindow, UnknownSeatError, SeatIdentityConflictError } from '../src/window.js';
import { IngestionPipeline } from '../src/pipeline.js';
import {
  encodePacket,
  encodeTrackHeader,
  encodeRename,
  ProtocolError,
} from '../src/protocol.js';

function pkt(over = {}) {
  return {
    flags: 0,
    streamId: 1,
    seq: 0,
    shardId: 1,
    payload: Buffer.from('x'),
    payloadCrc: 0,
    ...over,
  };
}

describe('shard dedup and stable seat identity', () => {
  test('same shardId + payload is duplicate; different payload is a conflict', () => {
    const reg = new ShardRegistry();
    const p1 = pkt({ payload: Buffer.from('abc'), payloadCrc: 0x123 });
    assert.equal(reg.consider(p1), 'new');
    const p2 = pkt({ seq: 9, payload: Buffer.from('abc'), payloadCrc: 0x123, flags: 1 });
    assert.equal(reg.consider(p2), 'duplicate');
    assert.equal(reg.newCount, 1);
    assert.equal(reg.duplicateCount, 1);
    assert.throws(
      () => reg.consider(pkt({ payload: Buffer.from('abd'), payloadCrc: 0x456 })),
      ShardConflictError,
    );
  });

  test('track identity is trackNo with whole-read group/span as reference', () => {
    const w = new EnsembleTrackWindow({ scoreId: 'X' });
    w.handleRecord({ tag: 0x01, body: require_begin('X') });
    w.handleRecord({ tag: 0x02, body: encodeTrackHeader({ trackNo: 3, group: '弦乐组', startBeat: 0, endBeat: 100, name: '大提琴' }).subarray(5) });
    assert.deepEqual(w.trackOrder, [3]);

    // Re-delivered identical header is idempotent.
    w.handleRecord({ tag: 0x02, body: encodeTrackHeader({ trackNo: 3, group: '弦乐组', startBeat: 0, endBeat: 100, name: '大提琴' }).subarray(5) });
    assert.equal(w.tracksByNo.size, 1);
    assert.equal(w.getTrack(3).duplicateHeaders, 1);

    // Conflicting reference tuple must fail loudly rather than spawn a seat.
    assert.throws(
      () => w.handleRecord({ tag: 0x02, body: encodeTrackHeader({ trackNo: 3, group: '铜管组', startBeat: 0, endBeat: 100, name: '大提琴' }).subarray(5) }),
      SeatIdentityConflictError,
    );
    assert.equal(w.tracksByNo.size, 1);
  });

  test('rename/segment against unknown trackNo is rejected', () => {
    const w = new EnsembleTrackWindow();
    assert.throws(
      () => w.handleRecord({ tag: 0x03, body: encodeRename({ renameId: 1, beat: 1, trackNo: 99, name: 'x' }).subarray(5) }),
      UnknownSeatError,
    );
  });

  test('duplicate renameId is applied once', () => {
    const w = new EnsembleTrackWindow({ scoreId: 'Y' });
    w.handleRecord({ tag: 0x01, body: require_begin('Y') });
    w.handleRecord({ tag: 0x02, body: encodeTrackHeader({ trackNo: 1, group: 'G', startBeat: 0, endBeat: 10, name: 'A' }).subarray(5) });
    const cmd = { renameId: 5, beat: 2, trackNo: 1, name: 'B', swapId: '', side: 0 };
    w.handleRecord({ tag: 0x03, body: encodeRename(cmd).subarray(5) });
    w.handleRecord({ tag: 0x03, body: encodeRename(cmd).subarray(5) });
    assert.equal(w.schedule.length, 1);
    assert.equal(w.getTrack(1).currentName(), 'B');
  });

  test('feedWire handles cuts inside packet headers and payloads', () => {
    const logical = Buffer.concat([
      encodeScoreBegin({ scoreId: 'WIRE', totalBeats: 16 }),
      encodeTrackHeader({ trackNo: 1, group: '弦乐组', startBeat: 0, endBeat: 16, name: '第一小提琴' }),
    ]);
    const packets = [
      encodePacket({ streamId: 7, seq: 0, shardId: 1, payload: logical.subarray(0, 37) }),
      encodePacket({ streamId: 7, seq: 1, shardId: 2, payload: logical.subarray(37) }),
    ];
    const wire = Buffer.concat(packets);
    const pipe = new IngestionPipeline();
    for (let i = 0; i < wire.length; i += 13) pipe.feedWire(wire.subarray(i, i + 13));
    pipe.finish();
    assert.equal(pipe.stats.packets, 2);
    assert.equal(pipe.stats.duplicateShards, 0);
    assert.equal(pipe.window.trackOrder.length, 1);
    assert.equal(pipe.window.getTrack(1).bindings[0].name, '第一小提琴');
  });

  test('corrupt wire CRC aborts the pipeline with a protocol error', () => {
    const wire = encodePacket({ streamId: 1, seq: 0, shardId: 1, payload: Buffer.from('data') });
    const bad = Buffer.from(wire);
    bad[25] ^= 0x01;
    const pipe = new IngestionPipeline();
    assert.throws(() => pipe.feedWire(bad), ProtocolError);
  });
});

import { encodeScoreBegin } from '../src/protocol.js';
function require_begin(scoreId) {
  return encodeScoreBegin({ scoreId, totalBeats: 10 }).subarray(5);
}
