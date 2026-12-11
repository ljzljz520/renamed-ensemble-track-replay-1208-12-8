import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  LEGACY_FIXTURE_DIR,
  LEGACY_BOOK_COUNT,
  generateLegacyBooks,
  buildLegacyBookSpec,
  buildCurrentRoster,
  loadLegacyManifest,
} from './legacy-fixtures.js';
import { decodeLegacyBookWhole, decodeLegacyChunks, HANDOFF_STATUS } from './legacy-format.js';
import { MigrationEngine, MigrationLedger, MIGRATION_STATUS } from './migration.js';
import { summarizeMigration } from './review-view.js';

const REPORT_DIR = join(import.meta.dirname, '..', 'reports');

// All single cut points inside multibyte CJK sequences: replaying the book as
// exactly two chunks across each one must produce an identical migration.
function multibyteCuts(bytes) {
  const cuts = [];
  for (let i = 1; i < bytes.length - 1; i++) {
    const isContinuation = (bytes[i] & 0xc0) === 0x80;
    const startsMultibyte =
      (bytes[i - 1] & 0xe0) === 0xc0 || (bytes[i - 1] & 0xf0) === 0xe0 || (bytes[i - 1] & 0xf8) === 0xf0;
    if (isContinuation && startsMultibyte) cuts.push(i);
  }
  return cuts;
}

function canonicalRow(row) {
  return [
    row.key,
    row.oldSeatNo,
    row.recordedPartName,
    row.timelinePartName,
    row.oldHolderName,
    row.measure,
    row.firstMeasure,
    row.lastMeasure,
    row.firstPage,
    row.lastPage,
    row.migrationStatus,
    row.pendingReason ?? '',
    row.targetSeatNo ?? '',
    row.currentHolderName ?? '',
    row.scoreId,
  ];
}

function sameRows(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = canonicalRow(a[i]);
    const y = canonicalRow(b[i]);
    if (x.length !== y.length) return false;
    for (let j = 0; j < x.length; j++) if (x[j] !== y[j]) return false;
  }
  return true;
}

// Migrate one book through every fragmentation shape and verify byte-identical
// semantics against the whole-book one-pass reference.
function fragmentationChecks(spec, roster) {
  const ref = decodeLegacyBookWhole(spec.bytes);
  const refEngine = new MigrationEngine(roster);
  const refRows = refEngine.reviewBook(ref);

  const failures = [];
  let passes = 0;

  const cuts = multibyteCuts(spec.bytes);
  for (const cut of cuts) {
    const book = decodeLegacyChunks([spec.bytes.subarray(0, cut), spec.bytes.subarray(cut)]);
    const rows = new MigrationEngine(roster).reviewBook(book);
    if (!sameRows(rows, refRows)) failures.push({ kind: 'single-multibyte-cut', cut });
    else passes++;
  }

  // All manifest breakpoints as successive chunk boundaries.
  const multiChunks = [];
  let start = 0;
  for (const b of spec.breakpoints) {
    multiChunks.push(spec.bytes.subarray(start, b));
    start = b;
  }
  multiChunks.push(spec.bytes.subarray(start));
  const multiRows = new MigrationEngine(roster).reviewBook(decodeLegacyChunks(multiChunks));
  if (!sameRows(multiRows, refRows)) failures.push({ kind: 'all-breakpoints' });
  else passes++;

  // Byte-at-a-time: every multibyte name is fully torn across feeds.
  const oneByOne = [];
  for (let i = 0; i < spec.bytes.length; i++) oneByOne.push(spec.bytes.subarray(i, i + 1));
  const byteRows = new MigrationEngine(roster).reviewBook(decodeLegacyChunks(oneByOne));
  if (!sameRows(byteRows, refRows)) failures.push({ kind: 'byte-at-a-time' });
  else passes++;

  return { passes, failures, multibyteCutCount: cuts.length, referenceRows: refRows };
}

function expectMatch(spec, rows) {
  const failures = [];
  const byId = new Map(rows.map((r) => [r.handoffId, r]));
  for (const exp of spec.expected) {
    const row = byId.get(exp.handoffId);
    if (!row) {
      failures.push({ handoffId: exp.handoffId, reason: 'missing-row' });
      continue;
    }
    if (row.migrationStatus !== exp.expectedStatus) {
      failures.push({ handoffId: exp.handoffId, field: 'status', expected: exp.expectedStatus, actual: row.migrationStatus });
    }
    if (exp.pendingReason !== null && row.pendingReason !== exp.pendingReason) {
      failures.push({ handoffId: exp.handoffId, field: 'pendingReason', expected: exp.pendingReason, actual: row.pendingReason });
    }
    if (exp.expectedStatus === MIGRATION_STATUS.ISSUED && row.targetSeatNo !== exp.targetSeatNo) {
      failures.push({ handoffId: exp.handoffId, field: 'targetSeatNo', expected: exp.targetSeatNo, actual: row.targetSeatNo });
    }
    if (row.timelinePartName !== exp.timelinePartName) {
      failures.push({ handoffId: exp.handoffId, field: 'timelinePartName', expected: exp.timelinePartName, actual: row.timelinePartName });
    }
  }
  return failures;
}

export function runMigrationAcceptance({ dir = LEGACY_FIXTURE_DIR, regenerate = true, writeReport = true } = {}) {
  const startedAt = new Date();
  const t0 = performance.now();
  if (regenerate) generateLegacyBooks(dir);
  const manifest = loadLegacyManifest(dir);
  const roster = buildCurrentRoster();

  const report = {
    format: 'legacy-migration-acceptance-v1',
    startedAt: startedAt.toISOString(),
    durationMs: 0,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    bookCount: 0,
    totals: {
      handoffs: 0,
      activeHandoffs: 0,
      voidHandoffs: 0,
      fragmentationPasses: 0,
      fragmentationFailures: 0,
      expectationFailures: 0,
      idempotencyFailures: 0,
      issuedFirstPass: 0,
      issuedSecondPass: 0,
      duplicateSkips: 0,
    },
    books: [],
    ok: false,
  };

  // Shared ledger across all books: the double-click guard under test.
  const ledger = new MigrationLedger();
  const firstIssueKeysByBook = new Map();

  for (let i = 0; i < LEGACY_BOOK_COUNT; i++) {
    const spec = buildLegacyBookSpec(i, roster);
    const onDisk = readFileSync(join(dir, spec.manifestEntry.file));
    const book = decodeLegacyBookWhole(onDisk);
    const engine = new MigrationEngine(roster, { ledger });

    const fragmentation = fragmentationChecks(spec, roster);
    report.totals.fragmentationPasses += fragmentation.passes;
    report.totals.fragmentationFailures += fragmentation.failures.length;

    const expectation = expectMatch(spec, fragmentation.referenceRows);
    report.totals.expectationFailures += expectation.length;

    const first = engine.migrateBook(book);
    firstIssueKeysByBook.set(spec.bookId, first.issued.map((x) => x.grant.key));
    report.totals.issuedFirstPass += first.issued.length;
    report.totals.duplicateSkips += first.duplicates.length;

    // Re-import the exact same book (the accidental double-click). No new
    // grants may be created.
    const secondBook = decodeLegacyBookWhole(onDisk);
    const second = new MigrationEngine(roster, { ledger }).migrateBook(secondBook);
    report.totals.issuedSecondPass += second.issued.length;
    report.totals.duplicateSkips += second.duplicates.length;
    const idempotencyFailures = [];
    if (second.issued.length !== 0) idempotencyFailures.push({ reason: 'second-pass-issued', count: second.issued.length });
    const secondKeys = new Set(second.rows.filter((r) => r.alreadyIssued).map((r) => r.key));
    for (const key of firstIssueKeysByBook.get(spec.bookId)) {
      if (!secondKeys.has(key)) idempotencyFailures.push({ reason: 'first-pass-grant-not-recognized', key });
    }
    report.totals.idempotencyFailures += idempotencyFailures.length;

    const active = book.handoffs.filter((h) => h.status === HANDOFF_STATUS.ACTIVE).length;
    report.totals.handoffs += book.handoffs.length;
    report.totals.activeHandoffs += active;
    report.totals.voidHandoffs += book.stats.voidHandoffs;

    report.books.push({
      bookId: spec.bookId,
      file: spec.manifestEntry.file,
      handoffCount: book.handoffs.length,
      active,
      void: book.stats.voidHandoffs,
      renameCount: book.stats.renames,
      fragmentation: {
        passes: fragmentation.passes,
        multibyteCuts: fragmentation.multibyteCutCount,
        failures: fragmentation.failures,
      },
      expectationFailures: expectation,
      idempotencyFailures,
      summary: summarizeMigration(first),
    });
  }

  report.durationMs = Math.round(performance.now() - t0);
  report.bookCount = manifest.books.length;
  report.ok =
    report.bookCount === LEGACY_BOOK_COUNT &&
    report.totals.fragmentationFailures === 0 &&
    report.totals.expectationFailures === 0 &&
    report.totals.idempotencyFailures === 0 &&
    report.totals.issuedSecondPass === 0 &&
    ledger.issueCount === report.totals.issuedFirstPass;

  if (writeReport) {
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(join(REPORT_DIR, 'migration-acceptance-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

export function formatMigrationSummary(report) {
  const t = report.totals;
  const lines = [
    `Legacy migration: ${report.bookCount} books in ${report.durationMs} ms -> ${report.ok ? 'PASS' : 'FAIL'}`,
    `  handoffs ${t.handoffs} (active ${t.activeHandoffs}, void ${t.voidHandoffs})`,
    `  fragmentation replays: ${t.fragmentationPasses} passed${t.fragmentationFailures ? `, ${t.fragmentationFailures} FAILED` : ''}`,
    `  expectation mismatches: ${t.expectationFailures}`,
    `  first pass issued ${t.issuedFirstPass}; re-import newly issued ${t.issuedSecondPass} (must be 0); duplicate skips ${t.duplicateSkips}`,
    `  idempotency failures: ${t.idempotencyFailures}`,
  ];
  for (const b of report.books) {
    const s = b.summary;
    const flag =
      b.fragmentation.failures.length === 0 && b.expectationFailures.length === 0 && b.idempotencyFailures.length === 0
        ? 'ok'
        : 'FAIL';
    lines.push(
      `  ${b.bookId} [${flag}] handoffs=${b.handoffCount} renames=${b.renameCount} cuts=${b.fragmentation.multibyteCuts} ` +
        `issued=${s.newlyIssued} parked=${s.parked} void=${b.void} dupSkip=${s.duplicateSkips}`,
    );
  }
  return lines.join('\n');
}
