import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { buildMigrationPerfBook, buildPerfRoster } from '../src/migration-perf-data.js';
import { decodeLegacyChunks } from '../src/legacy-format.js';
import { MigrationEngine, MigrationLedger } from '../src/migration.js';
import { runMigrationWorker } from '../src/migration-worker-client.js';
import { runMigrationBench, MIGRATION_RECORD_COUNT, MIGRATION_DEADLINE_MS } from '../src/migration-bench.js';

function fragmentedChunks(bytes, size) {
  const chunks = [];
  for (let off = 0; off < bytes.length; off += size) {
    chunks.push(Buffer.from(bytes.subarray(off, Math.min(off + size, bytes.length))));
  }
  return chunks;
}

describe('migration load hard line (dual-core)', () => {
  test('two workers read 150k handoff records each faster than 2.4s', async () => {
    const roster = buildPerfRoster();
    const bookA = buildMigrationPerfBook({ handoffCount: MIGRATION_RECORD_COUNT, seatCount: 13 });
    const bookB = buildMigrationPerfBook({ handoffCount: MIGRATION_RECORD_COUNT, seatCount: 12 });
    const chunksA = fragmentedChunks(bookA.bytes, 2048);
    const chunksB = fragmentedChunks(bookB.bytes, 2048);

    const wall0 = performance.now();
    const [rA, rB] = await Promise.all([
      runMigrationWorker(chunksA, roster.snapshot(), { id: 1 }),
      runMigrationWorker(chunksB, roster.snapshot(), { id: 2 }),
    ]);
    const wall = performance.now() - wall0;
    const parseWall = Math.max(rA.parsedMs, rB.parsedMs);

    assert.equal(rA.handoffs, MIGRATION_RECORD_COUNT);
    assert.equal(rB.handoffs, MIGRATION_RECORD_COUNT);
    assert.ok(parseWall < MIGRATION_DEADLINE_MS, `parse wall ${parseWall}ms >= ${MIGRATION_DEADLINE_MS}ms`);
    assert.ok(wall < MIGRATION_DEADLINE_MS * 2, `end-to-end wall ${wall}ms too slow`);
  });

  test('every one of 150k fragmented handoffs is issued back to its original seat', () => {
    const roster = buildPerfRoster();
    const book = buildMigrationPerfBook({ handoffCount: MIGRATION_RECORD_COUNT, seatCount: 13 });
    const parsed = decodeLegacyChunks(fragmentedChunks(book.bytes, 2048));
    const result = new MigrationEngine(roster, { ledger: new MigrationLedger() }).migrateBook(parsed);
    assert.equal(result.issued.length, MIGRATION_RECORD_COUNT);
    assert.equal(result.parked.length, 0);
    for (const { grant } of result.issued) {
      assert.equal(grant.targetSeatNo, grant.oldSeatNo, `handoff ${grant.handoffId} misrouted`);
    }
  });

  test('bench runner reports ok under the deadline', async () => {
    const report = await runMigrationBench({ writeReport: false });
    assert.equal(report.correctness, true);
    assert.ok(report.dualWorker.parseWallMs < MIGRATION_DEADLINE_MS);
    assert.equal(report.ok, true);
  });
});
