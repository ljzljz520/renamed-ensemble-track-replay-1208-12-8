import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { HistoryIndex } from '../src/history-index.js';
import { buildHistoryDataset } from '../src/perf-data.js';
import { decodeWhole } from '../src/window.js';

describe('old-name history index', () => {
  test('name binding timeline resolves reused names to the right seat', () => {
    const idx = new HistoryIndex();
    const b0 = { id: 'a0', name: '第一小提琴', trackNo: 1, validFrom: 0, validTo: null };
    const b1 = { id: 'a1', name: '第二小提琴', trackNo: 1, validFrom: 64, validTo: null };
    const b2 = { id: 'b0', name: '第二小提琴', trackNo: 2, validFrom: 0, validTo: null };
    const b3 = { id: 'b3', name: '第一小提琴', trackNo: 2, validFrom: 64, validTo: null };
    for (const b of [b0, b1, b2, b3]) idx.addBinding(b);
    const segA = { id: 1, trackNo: 1, startBeat: 60 };
    const segB = { id: 2, trackNo: 2, startBeat: 60 };
    idx.addSegment(segA, 'a0');
    idx.addSegment(segB, 'b0');
    idx.closeBinding('a0', 64, 1);
    idx.closeBinding('b0', 64, 2);
    idx.addSegment({ id: 3, trackNo: 1, startBeat: 70 }, 'a1');
    idx.addSegment({ id: 4, trackNo: 2, startBeat: 70 }, 'b3');

    // Old name 第一小提琴: the terminated incarnation is seat 1, segment before 64.
    const old = idx.findPreRenameSegment('第一小提琴');
    assert.equal(old.entry.trackNo, 1);
    assert.equal(old.segment.id, 1);
    assert.equal(old.entry.renameBeat, 64);

    // At beat 80 the same name resolves to seat 2 (the swap reuse).
    const at80 = idx.resolveAt('第一小提琴', 80);
    assert.equal(at80.trackNo, 2);
    // At beat 30 it resolves to seat 1.
    const at30 = idx.resolveAt('第一小提琴', 30);
    assert.equal(at30.trackNo, 1);

    assert.deepEqual(idx.segmentsOfOldName('第二小提琴').map((s) => s.id), [2]);
  });

  test('300k records: old-name lookup locates the pre-rename segment under 100ms', () => {
    const ds = buildHistoryDataset({ recordCount: 300000 });
    const w = decodeWhole(ds.bytes, { scoreId: ds.scoreId });
    assert.equal(w.history.segmentCount, 300000);

    const names = [...ds.expectedOldName.keys()];
    const samples = [];
    for (let q = 0; q < 1000; q++) {
      const name = names[q % names.length];
      const t0 = performance.now();
      const hit = w.lookupOldName(name);
      samples.push(performance.now() - t0);
      const exp = ds.expectedOldName.get(name);
      assert.ok(hit, `missing old name ${name}`);
      assert.equal(hit.entry.trackNo, exp.trackNo, `${name} must stay on original seat`);
      assert.equal(hit.segment.startBeat, exp.segmentStart);
      assert.equal(hit.segment.confirmed, true);
    }
    const max = Math.max(...samples);
    const p99 = samples.slice().sort((a, b) => a - b)[Math.floor(samples.length * 0.99)];
    assert.ok(max < 100, `max lookup ${max}ms exceeds 100ms hard line`);
    assert.ok(p99 < 100, `p99 lookup ${p99}ms exceeds 100ms`);
  });
});
