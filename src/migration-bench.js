import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { buildMigrationPerfBook, buildPerfRoster } from './migration-perf-data.js';
import { decodeLegacyChunks } from './legacy-format.js';
import { MigrationEngine, MigrationLedger } from './migration.js';
import { runMigrationWorker } from './migration-worker-client.js';

const REPORT_DIR = join(import.meta.dirname, '..', 'reports');
export const MIGRATION_RECORD_COUNT = 150000;
export const MIGRATION_DEADLINE_MS = 2400;

// Split a book so each chunk deliberately starts/ends inside a multibyte
// sequence where possible: adjacent 2048-byte pieces over CJK-heavy content.
function fragmentedChunks(bytes, size) {
  const chunks = [];
  for (let off = 0; off < bytes.length; off += size) {
    chunks.push(Buffer.from(bytes.subarray(off, Math.min(off + size, bytes.length))));
  }
  return chunks;
}

export async function runMigrationBench({ writeReport = true, recordCount = MIGRATION_RECORD_COUNT } = {}) {
  const startedAt = new Date();
  const roster = buildPerfRoster();
  // The current roster's seat 14 (竖琴) is an empty part; a correct migration
  // parks its handoffs. The throughput hard line exercises non-empty seats
  // only, so every handoff in a 13-seat book must be issued.
  const bookA = buildMigrationPerfBook({ handoffCount: recordCount, seatCount: 13 });
  const bookB = buildMigrationPerfBook({ handoffCount: recordCount, seatCount: 12 });
  const chunksA = fragmentedChunks(bookA.bytes, 2048);
  const chunksB = fragmentedChunks(bookB.bytes, 2048);

  // Single-thread baseline (incremental parse + migration).
  const t0 = performance.now();
  const solo = decodeLegacyChunks(chunksA.map((c) => Buffer.from(c)));
  const soloResult = new MigrationEngine(roster, { ledger: new MigrationLedger() }).migrateBook(solo);
  const singleThreadMs = performance.now() - t0;

  // Dual-core shaped run: exactly two workers, one fragmented book each.
  const wall0 = performance.now();
  const [rA, rB] = await Promise.all([
    runMigrationWorker(chunksA, roster.snapshot(), { id: 1 }),
    runMigrationWorker(chunksB, roster.snapshot(), { id: 2 }),
  ]);
  const wallMs = performance.now() - wall0;
  const parseWallMs = Math.max(rA.parsedMs, rB.parsedMs);

  // Correctness gate: every active handoff landed back on its original seat
  // (the perf book's names all resolve 1:1, so target seat must equal the old
  // seat), and none was parked.
  const misrouted = soloResult.issued.filter((x) => x.grant.oldSeatNo !== x.grant.targetSeatNo);
  const expectedIssuedA = bookA.handoffCount;
  const expectedIssuedB = bookB.handoffCount;
  const correctness =
    soloResult.issued.length === expectedIssuedA &&
    soloResult.parked.length === 0 &&
    misrouted.length === 0 &&
    rA.issued === expectedIssuedA &&
    rA.parked === 0 &&
    rB.issued === expectedIssuedB &&
    rB.parked === 0 &&
    rA.handoffs === recordCount &&
    rB.handoffs === recordCount;

  const report = {
    format: 'legacy-migration-bench-v1',
    startedAt: startedAt.toISOString(),
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    cpuCount: globalThis.navigator?.hardwareConcurrency ?? (await import('node:os')).cpus().length,
    recordCount,
    chunkBytes: 2048,
    singleThread: {
      ms: Math.round(singleThreadMs * 100) / 100,
      handoffs: solo.stats.handoffs,
      issued: soloResult.issued.length,
      parked: soloResult.parked.length,
      misrouted: misrouted.length,
    },
    dualWorker: {
      workerCount: 2,
      parseWallMs: Math.round(parseWallMs * 100) / 100,
      wallMs: Math.round(wallMs * 100) / 100,
      parseDeadlineMs: MIGRATION_DEADLINE_MS,
      recordsPerSecond: Math.round(((rA.handoffs + rB.handoffs) / wallMs) * 1000),
      parseRecordsPerSecond: Math.round((rA.handoffs / rA.parsedMs) * 1000),
      workerA: { parsedMs: rA.parsedMs, totalMs: rA.totalMs, handoffs: rA.handoffs, issued: rA.issued, parked: rA.parked },
      workerB: { parsedMs: rB.parsedMs, totalMs: rB.totalMs, handoffs: rB.handoffs, issued: rB.issued, parked: rB.parked },
    },
    correctness,
    ok: correctness && parseWallMs < MIGRATION_DEADLINE_MS,
  };
  if (writeReport) {
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(join(REPORT_DIR, 'migration-bench-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

export function formatMigrationBenchSummary(r) {
  const d = r.dualWorker;
  return [
    `Legacy migration bench: ${r.ok ? 'PASS' : 'FAIL'} (node ${r.node}, ${r.platform}, ${r.cpuCount} CPUs)`,
    `  records per book: ${r.recordCount}, chunk size: ${r.chunkBytes}B (CJK-splitting fragments)`,
    `  single-thread baseline: ${r.singleThread.ms} ms, issued ${r.singleThread.issued}, parked ${r.singleThread.parked}, misrouted ${r.singleThread.misrouted}`,
    `  dual-worker parse wall: ${d.parseWallMs} ms to read ${d.workerA.handoffs}+${d.workerB.handoffs} handoffs (hard line < ${d.parseDeadlineMs} ms); end-to-end wall ${d.wallMs} ms`,
    `  worker A parse=${Math.round(d.workerA.parsedMs)}ms total=${Math.round(d.workerA.totalMs)}ms; worker B parse=${Math.round(d.workerB.parsedMs)}ms total=${Math.round(d.workerB.totalMs)}ms`,
    `  parse rate ~${d.parseRecordsPerSecond} handoffs/s/worker; all copies back on original seats: ${r.correctness}`,
  ].join('\n');
}
