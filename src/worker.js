import { parentPort } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { IngestionPipeline } from './pipeline.js';

// Stateless-ish data-plane worker: runs the real production pipeline over a
// transferred wire buffer (packet framing -> CRC -> dedup -> records -> window).
parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'process-wire') return;
  const wire = Buffer.from(msg.buffer);
  const pipe = new IngestionPipeline();
  const t0 = performance.now();
  pipe.feedWire(wire);
  pipe.finish();
  const ms = performance.now() - t0;
  parentPort.postMessage({
    type: 'result',
    id: msg.id,
    bytes: wire.length,
    ms,
    packets: pipe.stats.packets,
    records: pipe.stats.records,
    tracks: pipe.window.trackOrder.length,
    duplicates: pipe.stats.duplicateShards,
  });
});
