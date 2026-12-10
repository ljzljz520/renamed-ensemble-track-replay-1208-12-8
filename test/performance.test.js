import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildThroughputStream } from '../src/perf-data.js';
import { runWireWorker } from '../src/worker-client.js';
import { IngestionPipeline } from '../src/pipeline.js';

const MIB = 1024 * 1024;
const MIN_RATE_MIB_PER_S = 5;

describe('throughput hard line (dual-core shaped)', () => {
  test('two workers each ingest a multi-MiB packet stream; aggregate >= 5 MiB/s', async () => {
    const a = buildThroughputStream({ streamId: 1, scoreId: 'T1', segmentsPerSeat: 1500, audioLen: 512, seed: 3 });
    const b = buildThroughputStream({ streamId: 2, scoreId: 'T2', segmentsPerSeat: 1500, audioLen: 512, seed: 4 });
    assert.ok(a.wireBytes > 4 * MIB);

    const wall0 = performance.now();
    const [ra, rb] = await Promise.all([
      runWireWorker(a.wire, { id: 1 }),
      runWireWorker(b.wire, { id: 2 }),
    ]);
    const wallMs = performance.now() - wall0;
    const aggregate = (ra.bytes + rb.bytes) / MIB / (wallMs / 1000);

    assert.equal(ra.tracks, 8);
    assert.equal(rb.tracks, 8);
    assert.ok(ra.records > 0 && rb.records > 0);
    assert.ok(aggregate >= MIN_RATE_MIB_PER_S, `aggregate ${aggregate.toFixed(1)} MiB/s < ${MIN_RATE_MIB_PER_S}`);
  });

  test('single-thread full data plane sustains well above 5 MiB/s', () => {
    const s = buildThroughputStream({ streamId: 3, scoreId: 'T3', segmentsPerSeat: 2000, audioLen: 256, seed: 5 });
    const pipe = new IngestionPipeline();
    const t0 = performance.now();
    pipe.feedWire(s.wire);
    pipe.finish();
    const ms = performance.now() - t0;
    const rate = s.wireBytes / MIB / (ms / 1000);
    assert.ok(rate >= MIN_RATE_MIB_PER_S, `single-thread ${rate.toFixed(1)} MiB/s`);
    assert.equal(pipe.window.trackOrder.length, 8);
  });
});
