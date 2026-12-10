import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { runSwapInterleaveScenario } from '../src/scenarios.js';
import { buildScoreSpec, SCORE_COUNT } from '../src/fixtures.js';
import { IngestionPipeline } from '../src/pipeline.js';
import {
  encodeScoreBegin,
  encodeTrackHeader,
  encodeRename,
  encodeSegment,
  encodeScoreEnd,
  encodePacket,
  PACKET_FLAG,
} from '../src/protocol.js';
import { sha256Hex } from '../src/binary.js';

describe('simultaneous string swap with half-arrived command', () => {
  for (let i = 0; i < SCORE_COUNT; i++) {
    test(`S${String(i + 1).padStart(2, '0')} interleaved scenario passes all checks`, () => {
      const spec = buildScoreSpec(i);
      const result = runSwapInterleaveScenario(spec);
      const failed = result.checks.filter((c) => !c.ok);
      assert.equal(failed.length, 0, failed.map((c) => `${c.name}: ${JSON.stringify(c.detail)}`).join('\n'));
      assert.ok(result.pause, 'a half-arrival pause must be observed');
      assert.equal(result.pause.lookupTrackNo, spec.swaps[0].seatA);
      assert.equal(result.stats.duplicateShards, spec.backups.length);
    });
  }

  test('hand-built exact interleaving: old-name fetch while command B is half', () => {
    // Minimal score: two string seats swap at beat 16; command B is cut inside
    // its Chinese name and delivered in two packets; a backup of the header
    // shard arrives last.
    const records = [];
    records.push(encodeScoreBegin({ scoreId: 'HAND', totalBeats: 32 }));
    records.push(encodeTrackHeader({ trackNo: 1, group: '弦乐组', startBeat: 0, endBeat: 32, name: '第一小提琴' }));
    records.push(encodeTrackHeader({ trackNo: 2, group: '弦乐组', startBeat: 0, endBeat: 32, name: '第二小提琴' }));
    const preAudioA = Buffer.from([10, 11, 12, 13]);
    const preAudioB = Buffer.from([20, 21, 22, 23]);
    records.push(encodeSegment({ id: 1, trackNo: 1, startBeat: 0, endBeat: 4, confirmed: true, kind: 0, pitch: 67, audio: preAudioA }));
    records.push(encodeSegment({ id: 2, trackNo: 2, startBeat: 0, endBeat: 4, confirmed: true, kind: 0, pitch: 60, audio: preAudioB }));
    const cmdA = encodeRename({ renameId: 1, beat: 16, trackNo: 1, name: '第二小提琴', swapId: 'SW', side: 0 });
    const cmdB = encodeRename({ renameId: 2, beat: 16, trackNo: 2, name: '第一小提琴', swapId: 'SW', side: 1 });
    records.push(cmdA);
    const cmdBOffset = records.reduce((n, r) => n + r.length, 0);
    records.push(cmdB);
    records.push(encodeSegment({ id: 3, trackNo: 1, startBeat: 16, endBeat: 20, confirmed: true, kind: 0, pitch: 72, audio: Buffer.from([30]) }));
    records.push(encodeScoreEnd());
    const logical = Buffer.concat(records);

    // Cut command B at body name value + 1 (inside the first CJK char).
    // RENAME record: 5-byte TLV header + 12 bytes before name value.
    const cutInsideB = cmdBOffset + 5 + 12 + 1;
    const chunks = [
      logical.subarray(0, cutInsideB), // contains everything up to mid command B
      logical.subarray(cutInsideB),     // command B remainder + post records
    ];
    const wirePackets = chunks.map((payload, i) =>
      encodePacket({ streamId: 9, seq: i, shardId: 100 + i, flags: 0, payload }),
    );

    const pipe = new IngestionPipeline();
    pipe.feedEncodedPacket(wirePackets[0]);

    // State at the pause: command A applied, command B still incomplete.
    const ids = new Set(pipe.window.schedule.map((e) => e.renameId));
    assert.ok(ids.has(1));
    assert.ok(!ids.has(2));
    assert.equal(pipe.window.getTrack(1).currentName(), '第二小提琴');
    assert.equal(pipe.window.getTrack(2).currentName(), '第二小提琴'); // temporary collision

    // Old-name lookup + fetch confirmed tones must stay on original seat 1.
    const hit = pipe.window.lookupOldName('第一小提琴');
    assert.ok(hit);
    assert.equal(hit.entry.trackNo, 1);
    assert.equal(hit.segment.id, 1);
    assert.equal(hit.segment.confirmed, true);
    const pinnedA = pipe.window.pin(1);
    assert.deepEqual(pinnedA.exportAccompaniment(), preAudioA);
    assert.equal(pinnedA.displayName, '第二小提琴'); // title changes, pin does not
    const pinnedB = pipe.window.pin(2);
    assert.deepEqual(pinnedB.exportAccompaniment(), preAudioB);

    // Continue reception.
    pipe.feedEncodedPacket(wirePackets[1]);
    pipe.finish();
    assert.equal(pipe.window.getTrack(1).currentName(), '第二小提琴');
    assert.equal(pipe.window.getTrack(2).currentName(), '第一小提琴');
    assert.deepEqual(pipe.window.schedule.map((e) => e.renameId), [1, 2]);

    // Full exports map to the right seats with post-swap bytes included.
    assert.deepEqual(pipe.window.exportAccompaniment(1), Buffer.concat([preAudioA, Buffer.from([30])]));
    assert.deepEqual(pipe.window.exportAccompaniment(2), preAudioB);

    // Late backup shard duplicates the first packet (same shardId); no new seat.
    const backup = encodePacket({ streamId: 9, seq: 999, shardId: 100, flags: PACKET_FLAG.BACKUP, payload: chunks[0] });
    const before = pipe.window.tracksByNo.size;
    const r = pipe.feedEncodedPacket(backup);
    assert.equal(r.accepted, false);
    assert.equal(r.reason, 'duplicate-shard');
    assert.equal(pipe.window.tracksByNo.size, before);
    assert.equal(pipe.stats.duplicateShards, 1);

    // Even a duplicated TRACK_HEADER record at the record layer is idempotent.
    const pipe2 = new IngestionPipeline();
    pipe2.feedLogicalBytes(logical);
    pipe2.finish();
    const headerRec = encodeTrackHeader({ trackNo: 1, group: '弦乐组', startBeat: 0, endBeat: 32, name: '第一小提琴' });
    pipe2.window.handleRecord({ tag: 0x02, body: headerRec.subarray(5) });
    assert.equal(pipe2.window.tracksByNo.size, 2);
    assert.equal(pipe2.window.getTrack(1).duplicateHeaders, 1);
    assert.equal(sha256Hex(pipe2.window.exportAccompaniment(1)).length, 64);
  });
});
