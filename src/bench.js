import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { decodeWhole } from './window.js';
import { IngestionPipeline } from './pipeline.js';
import { buildHistoryDataset, buildThroughputStream } from './perf-data.js';
import { runWireWorker } from './worker-client.js';

const REPORT_DIR = join(import.meta.dirname, '..', 'reports');
const MIB = 1024 * 1024;
const THROUGHPUT_MIN_MIB_PER_S = 5;
const LOOKUP_MAX_MS = 100;
const LOOKUP_QUERIES = 2000;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function benchHistory() {
  const ds = buildHistoryDataset({ recordCount: 300000 });
  const tBuild0 = performance.now();
  const w = decodeWhole(ds.bytes, { scoreId: ds.scoreId });
  const buildMs = performance.now() - tBuild0;

  const names = [...ds.expectedOldName.keys()];
  const durations = [];
  const correctness = [];
  for (let q = 0; q < LOOKUP_QUERIES; q++) {
    const name = names[q % names.length];
    const t0 = performance.now();
    const hit = w.lookupOldName(name);
    durations.push(performance.now() - t0);
    if (q < names.length) {
      const exp = ds.expectedOldName.get(name);
      correctness.push({
        name,
        ok: !!hit && hit.entry.trackNo === exp.trackNo && hit.segment.startBeat === exp.segmentStart && hit.segment.confirmed === true,
        actualTrackNo: hit?.entry?.trackNo ?? null,
        actualStartBeat: hit?.segment?.startBeat ?? null,
        expected: exp,
      });
    }
  }
  const sorted = durations.slice().sort((a, b) => a - b);
  const stats = {
    records: w.history.segmentCount,
    queries: LOOKUP_QUERIES,
    buildDecodeMs: Math.round(buildMs * 100) / 100,
    minMs: Math.round(sorted[0] * 1000) / 1000,
    avgMs: Math.round((durations.reduce((a, b) => a + b, 0) / durations.length) * 1000) / 1000,
    p95Ms: Math.round(percentile(sorted, 95) * 1000) / 1000,
    p99Ms: Math.round(percentile(sorted, 99) * 1000) / 1000,
    maxMs: Math.round(sorted[sorted.length - 1] * 1000) / 1000,
    limitMs: LOOKUP_MAX_MS,
    passed: sorted[sorted.length - 1] < LOOKUP_MAX_MS && correctness.every((c) => c.ok),
    correctness,
  };
  return stats;
}

async function benchThroughput() {
  const streamA = buildThroughputStream({ streamId: 1, scoreId: 'BIGA', seed: 11 });
  const streamB = buildThroughputStream({ streamId: 2, scoreId: 'BIGB', seed: 23 });

  // Single-thread full data plane (framer + CRC + dedup + reassembly + model).
  const single = new IngestionPipeline();
  const t0 = performance.now();
  single.feedWire(streamA.wire);
  single.finish();
  const singleMs = performance.now() - t0;
  const singleRate = (streamA.wireBytes / MIB) / (singleMs / 1000);

  // Dual-core shaped run: exactly two worker threads, one independent stream each.
  const wall0 = performance.now();
  const [rA, rB] = await Promise.all([
    runWireWorker(streamA.wire, { id: 1 }),
    runWireWorker(streamB.wire, { id: 2 }),
  ]);
  const wallMs = performance.now() - wall0;
  const totalBytes = rA.bytes + rB.bytes;
  const aggregateRate = totalBytes / MIB / (wallMs / 1000);
  const workerRateA = rA.bytes / MIB / (rA.ms / 1000);
  const workerRateB = rB.bytes / MIB / (rB.ms / 1000);

  const result = {
    streams: [
      { id: 'A', wireMiB: Math.round((streamA.wireBytes / MIB) * 100) / 100, logicalMiB: Math.round((streamA.logicalBytes / MIB) * 100) / 100, packets: streamA.packetCount, segments: streamA.segmentCount, workerMs: Math.round(rA.ms), workerMiBPerS: Math.round(workerRateA * 10) / 10 },
      { id: 'B', wireMiB: Math.round((streamB.wireBytes / MIB) * 100) / 100, logicalMiB: Math.round((streamB.logicalBytes / MIB) * 100) / 100, packets: streamB.packetCount, segments: streamB.segmentCount, workerMs: Math.round(rB.ms), workerMiBPerS: Math.round(workerRateB * 10) / 10 },
    ],
    singleThread: { wireMiB: Math.round((streamA.wireBytes / MIB) * 100) / 100, ms: Math.round(singleMs), miBPerS: Math.round(singleRate * 10) / 10, records: single.stats.records, tracks: single.window.trackOrder.length },
    dualWorker: {
      wallMs: Math.round(wallMs),
      totalWireMiB: Math.round((totalBytes / MIB) * 100) / 100,
      aggregateMiBPerS: Math.round(aggregateRate * 10) / 10,
      workerCount: 2,
      limitMiBPerS: THROUGHPUT_MIN_MIB_PER_S,
      passed: aggregateRate >= THROUGHPUT_MIN_MIB_PER_S && rA.tracks === 8 && rB.tracks === 8 && rA.records > 0 && rB.records > 0,
    },
  };
  return result;
}

export async function runBench({ writeReport = true } = {}) {
  const startedAt = new Date();
  const history = await benchHistory();
  const throughput = await benchThroughput();
  const report = {
    format: 'etw-bench-v1',
    startedAt: startedAt.toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpuCount: globalThis.navigator?.hardwareConcurrency ?? (await import('node:os')).cpus().length,
    historyLookup: history,
    throughput,
    ok: history.passed && throughput.dualWorker.passed,
  };
  if (writeReport) {
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(join(REPORT_DIR, 'bench-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

export function formatBenchSummary(r) {
  const h = r.historyLookup;
  const t = r.throughput.dualWorker;
  const lines = [
    `Bench: ${r.ok ? 'PASS' : 'FAIL'} (node ${r.node}, ${r.platform}, ${r.cpuCount} CPUs)`,
    `History lookup: ${h.records} segments, ${h.queries} queries`,
    `  latency ms min=${h.minMs} avg=${h.avgMs} p95=${h.p95Ms} p99=${h.p99Ms} max=${h.maxMs} (hard line < ${h.limitMs}) -> ${h.passed ? 'PASS' : 'FAIL'}`,
    `  old-name correctness: ${h.correctness.filter((c) => c.ok).length}/${h.correctness.length} names land on the pre-rename seat/segment`,
    `Throughput single-thread: ${r.throughput.singleThread.miBPerS} MiB/s over ${r.throughput.singleThread.wireMiB} MiB`,
    `Dual-worker aggregate: ${t.aggregateMiBPerS} MiB/s over ${t.totalWireMiB} MiB in ${t.wallMs} ms (2 workers, hard line >= ${t.limitMiBPerS}) -> ${t.passed ? 'PASS' : 'FAIL'}`,
    `  worker A ${r.throughput.streams[0].workerMiBPerS} MiB/s, worker B ${r.throughput.streams[1].workerMiBPerS} MiB/s`,
  ];
  return lines.join('\n');
}
