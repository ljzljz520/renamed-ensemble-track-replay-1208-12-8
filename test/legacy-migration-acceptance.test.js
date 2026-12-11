import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  LEGACY_FIXTURE_DIR,
  LEGACY_BOOK_COUNT,
  buildLegacyBookSpec,
  buildCurrentRoster,
  generateLegacyBooks,
} from '../src/legacy-fixtures.js';
import { decodeLegacyBookWhole, decodeLegacyChunks } from '../src/legacy-format.js';
import { MigrationEngine, MigrationLedger, MIGRATION_STATUS } from '../src/migration.js';
import { runMigrationAcceptance } from '../src/migration-acceptance.js';

function multibyteCuts(bytes) {
  const cuts = [];
  for (let i = 1; i < bytes.length - 1; i++) {
    const cont = (bytes[i] & 0xc0) === 0x80;
    const start = (bytes[i - 1] & 0xe0) === 0xe0 || (bytes[i - 1] & 0xf0) === 0xe0 || (bytes[i - 1] & 0xf8) === 0xf0;
    if (cont && start) cuts.push(i);
  }
  return cuts;
}

function signature(rows) {
  return rows.map((r) => [
    r.handoffId, r.oldSeatNo, r.recordedPartName, r.timelinePartName, r.holderName,
    r.measure, r.firstMeasure, r.lastMeasure, r.firstPage, r.lastPage,
    r.migrationStatus, r.pendingReason ?? '', r.targetSeatNo ?? '', r.currentHolderName ?? '',
  ].join('|'));
}

describe('legacy fixture builder', () => {
  test('builds the full deterministic set of 90 books', () => {
    const result = generateLegacyBooks(LEGACY_FIXTURE_DIR);
    assert.equal(result.manifest.count, LEGACY_BOOK_COUNT);
    assert.equal(result.manifest.books.length, LEGACY_BOOK_COUNT);
    for (const entry of result.manifest.books) {
      const bytes = readFileSync(join(LEGACY_FIXTURE_DIR, entry.file));
      assert.equal(bytes.length, entry.bytes);
    }
  });
});

describe('90 old books: every copy returns to its original part', () => {
  const roster = buildCurrentRoster();

  test('all books decode and match the independent expectation table', () => {
    const totals = { issued: 0, pending: 0, void: 0, handoffs: 0 };
    for (let i = 0; i < LEGACY_BOOK_COUNT; i++) {
      const spec = buildLegacyBookSpec(i, roster);
      const book = decodeLegacyBookWhole(spec.bytes);
      const rows = new MigrationEngine(roster).reviewBook(book);
      assert.equal(rows.length, spec.handoffs.length, `${spec.bookId} row count`);
      const byId = new Map(rows.map((r) => [r.handoffId, r]));
      for (const exp of spec.expected) {
        const row = byId.get(exp.handoffId);
        assert.ok(row, `${spec.bookId} handoff ${exp.handoffId}`);
        assert.equal(row.migrationStatus, exp.expectedStatus, `${spec.bookId}#${exp.handoffId} status`);
        assert.equal(row.pendingReason, exp.pendingReason, `${spec.bookId}#${exp.handoffId} reason`);
        if (exp.expectedStatus === MIGRATION_STATUS.ISSUED) {
          assert.equal(row.targetSeatNo, exp.targetSeatNo, `${spec.bookId}#${exp.handoffId} target seat`);
          assert.ok(row.currentHolderName, 'issued row names the current holder');
        }
        totals[row.migrationStatus]++;
      }
      totals.handoffs += rows.length;
    }
    assert.equal(totals.handoffs, 2415);
    assert.ok(totals.issued > 0 && totals.pending > 0 && totals.void > 0);
  });

  test('every multibyte cut reproduces the whole-book migration exactly', () => {
    for (let i = 0; i < LEGACY_BOOK_COUNT; i++) {
      const spec = buildLegacyBookSpec(i, roster);
      const ref = signature(new MigrationEngine(roster).reviewBook(decodeLegacyBookWhole(spec.bytes)));
      for (const cut of multibyteCuts(spec.bytes)) {
        const book = decodeLegacyChunks([spec.bytes.subarray(0, cut), spec.bytes.subarray(cut)]);
        const got = signature(new MigrationEngine(roster).reviewBook(book));
        assert.deepEqual(got, ref, `${spec.bookId} cut ${cut} differs`);
      }
      // All breakpoints as successive chunks.
      const chunks = [];
      let start = 0;
      for (const b of spec.breakpoints) {
        chunks.push(spec.bytes.subarray(start, b));
        start = b;
      }
      chunks.push(spec.bytes.subarray(start));
      assert.deepEqual(signature(new MigrationEngine(roster).reviewBook(decodeLegacyChunks(chunks))), ref);
    }
  });

  test('double import across all 90 books never issues a second copy', () => {
    const ledger = new MigrationLedger();
    let firstIssued = 0;
    for (let i = 0; i < LEGACY_BOOK_COUNT; i++) {
      const spec = buildLegacyBookSpec(i, roster);
      const first = new MigrationEngine(roster, { ledger }).migrateBook(decodeLegacyBookWhole(spec.bytes));
      firstIssued += first.issued.length;
      // Second click: re-import the same book.
      const second = new MigrationEngine(roster, { ledger }).migrateBook(decodeLegacyBookWhole(spec.bytes));
      assert.equal(second.issued.length, 0, `${spec.bookId} re-import issued copies`);
      assert.equal(second.duplicates.length, first.issued.length);
    }
    assert.equal(ledger.issueCount, firstIssued);
    assert.equal(ledger.conflictCount, 0);
  });

  test('full acceptance runner writes a passing report', () => {
    const report = runMigrationAcceptance({ regenerate: true });
    assert.equal(report.ok, true);
    assert.equal(report.bookCount, LEGACY_BOOK_COUNT);
    assert.equal(report.totals.fragmentationFailures, 0);
    assert.equal(report.totals.expectationFailures, 0);
    assert.equal(report.totals.idempotencyFailures, 0);
    assert.equal(report.totals.issuedSecondPass, 0);
    assert.ok(report.totals.fragmentationPasses > 20000);
  });
});
