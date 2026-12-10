import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { Utf8StreamDecoder, byteSplitPoints } from '../src/utf8-stream.js';
import { RecordStreamParser } from '../src/record-parser.js';
import { EnsembleTrackWindow, decodeWhole } from '../src/window.js';
import { buildScoreSpec, SCORE_COUNT } from '../src/fixtures.js';
import { sameSchedule } from '../src/replay.js';

describe('split CJK characters across packets', () => {
  test('incremental UTF-8 decoder reassembles Chinese fed one byte at a time', () => {
    const text = '第一小提琴第二小提琴中提琴大提琴';
    const bytes = Buffer.from(text, 'utf8');
    const dec = new Utf8StreamDecoder();
    for (const b of bytes) dec.push(Buffer.from([b]));
    assert.equal(dec.finish(), text);
  });

  test('byteSplitPoints locates cuts inside multibyte chars', () => {
    const points = byteSplitPoints('第一');
    const bytes = Buffer.from('第一', 'utf8'); // 6 bytes
    assert.ok(points.length >= 2);
    for (const p of points) {
      assert.equal((bytes[p] & 0xc0) === 0x80, true);
    }
  });

  test('a header record cut inside the CJK name stays pending then completes', () => {
    const spec = buildScoreSpec(0);
    const cut = spec.adversarialCuts.find((c) => c.desc.startsWith('split-header-name track 1'));
    assert.ok(cut, 'fixture S01 has a forced cut inside track 1 name');

    const parser = new RecordStreamParser();
    const first = parser.feed(spec.bytes.subarray(0, cut.offset));
    // The SCORE_BEGIN record before the cut is complete and emitted; the
    // cut TRACK_HEADER record (with the split CJK name) stays pending.
    assert.equal(first.length, 1);
    assert.equal(first[0].tag, 0x01);
    assert.ok(parser.pendingBytes > 0);
    const second = parser.feed(spec.bytes.subarray(cut.offset));
    parser.flush();
    assert.ok(second.length >= 1);
    assert.ok(second.some((r) => r.tag === 0x02));

    const w = decodeWhole(spec.bytes);
    assert.equal(w.getTrack(1).bindings[0].name, '第一小提琴');
    assert.equal(w.getTrack(2).bindings[0].name, '第二小提琴');
  });

  test('every score survives byte-at-a-time feeding with an identical schedule', () => {
    for (let i = 0; i < SCORE_COUNT; i++) {
      const spec = buildScoreSpec(i);
      const ref = decodeWhole(spec.bytes, { scoreId: spec.id });
      const parser = new RecordStreamParser();
      const win = new EnsembleTrackWindow({ scoreId: spec.id });
      for (let k = 0; k < spec.bytes.length; k++) {
        for (const rec of parser.feed(spec.bytes.subarray(k, k + 1))) win.handleRecord(rec);
      }
      parser.flush();
      win.finish();
      assert.ok(
        sameSchedule(win.schedule, ref.schedule),
        `S${String(i + 1).padStart(2, '0')} byte-at-a-time schedule differs`,
      );
    }
  });
});
