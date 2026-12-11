import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SeasonRoster } from '../src/roster.js';
import {
  MigrationEngine,
  MigrationLedger,
  MigrationLedger as Ledger,
  MIGRATION_STATUS,
  PENDING_REASON,
  LedgerConflictError,
  handoffKey,
} from '../src/migration.js';
import {
  encodeLegacyBookBegin,
  encodeLegacySeatHeader,
  encodeLegacyRename,
  encodeLegacyHandoff,
  encodeLegacyBookEnd,
  decodeLegacyBookWhole,
  decodeLegacyChunks,
  HANDOFF_STATUS,
} from '../src/legacy-format.js';

function roster() {
  const r = new SeasonRoster({ seasonLabel: '2026季' });
  r.addSeat({ seatNo: 1, group: '弦乐组', partName: '第一小提琴', holderName: '林一梅' });
  r.addSeat({ seatNo: 2, group: '弦乐组', partName: '第二小提琴', holderName: '沈伯涛' });
  r.addSeat({ seatNo: 5, group: '木管组', partName: '长笛', holderName: '叶知秋' });
  r.addSeat({ seatNo: 14, group: '键盘组', partName: '竖琴', holderName: null, empty: true });
  r.addAlias('一提', 1);
  r.addAlias('提琴', 1);
  r.addAlias('提琴', 2); // ambiguous across seats 1 and 2
  r.addCrossSeasonRename('短笛', 5);
  return r;
}

function handoff(over = {}) {
  return {
    handoffId: 1,
    seatNo: 1,
    partName: '第一小提琴',
    holderName: '赵明诚',
    measure: 10,
    firstMeasure: 8,
    lastMeasure: 12,
    firstPage: 1,
    lastPage: 2,
    status: HANDOFF_STATUS.ACTIVE,
    scoreId: 'P1',
    ...over,
  };
}

function bookWith(handoffs, { renames = [], headers = null } = {}) {
  const hdrs = headers ?? [
    { seatNo: 1, group: '弦乐组', partName: '第一小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false },
    { seatNo: 2, group: '弦乐组', partName: '第二小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false },
    { seatNo: 5, group: '木管组', partName: '长笛', validFromMeasure: 0, validToMeasure: 100, empty: false },
    { seatNo: 14, group: '键盘组', partName: '竖琴', validFromMeasure: 0, validToMeasure: 100, empty: true },
  ];
  const records = [encodeLegacyBookBegin({ bookId: 'LB', seasonYear: 2001, seatCount: hdrs.length })];
  for (const h of hdrs) records.push(encodeLegacySeatHeader(h));
  for (const c of renames) records.push(encodeLegacyRename(c));
  for (const h of handoffs) records.push(encodeLegacyHandoff(h));
  records.push(encodeLegacyBookEnd({ recordCount: records.length + 1 }));
  return decodeLegacyBookWhole(Buffer.concat(records));
}

describe('season roster alias resolution', () => {
  test('unique canonical, alias and cross-season names resolve to one seat', () => {
    const r = roster();
    assert.equal(r.resolveName('第一小提琴').status, 'unique');
    assert.equal(r.resolveName('第一小提琴').seatNo, 1);
    assert.equal(r.resolveName('一提').seatNo, 1);
    assert.equal(r.resolveName('短笛').seatNo, 5);
    assert.equal(r.resolveName('短笛').evidence[0].source, 'cross-season-rename');
  });

  test('a name shared by two seats is ambiguous', () => {
    const r = roster();
    const res = r.resolveName('提琴');
    assert.equal(res.status, 'ambiguous');
    assert.deepEqual(res.candidates, [1, 2]);
  });

  test('an unmapped name is unknown', () => {
    assert.equal(roster().resolveName('奚琴').status, 'unknown');
  });
});

describe('migration review and issue decisions', () => {
  test('a clean active handoff issues to the resolved current seat and holder', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    const book = bookWith([handoff()]);
    const row = engine.reviewHandoff(book, book.handoffs[0]);
    assert.equal(row.migrationStatus, MIGRATION_STATUS.ISSUED);
    assert.equal(row.targetSeatNo, 1);
    assert.equal(row.currentHolderName, '林一梅');
    assert.equal(row.timelinePartName, '第一小提琴');
  });

  test('a cross-season old name still reaches the right seat', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    const book = bookWith([
      handoff({ handoffId: 2, seatNo: 5, partName: '短笛', holderName: '钱若水', measure: 20 }),
    ], {
      headers: [
        { seatNo: 1, group: '弦乐组', partName: '第一小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false },
        { seatNo: 5, group: '木管组', partName: '短笛', validFromMeasure: 0, validToMeasure: 100, empty: false },
      ],
    });
    const row = engine.reviewHandoff(book, book.handoffs[0]);
    assert.equal(row.targetSeatNo, 5);
    assert.equal(row.currentHolderName, '叶知秋');
  });

  test('ambiguous alias is parked, never auto-issued', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    const book = bookWith([handoff({ handoffId: 3, seatNo: 2, partName: '提琴', measure: 10 })], {
      headers: [
        { seatNo: 1, group: '弦乐组', partName: '第一小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false },
        { seatNo: 2, group: '弦乐组', partName: '提琴', validFromMeasure: 0, validToMeasure: 100, empty: false },
      ],
    });
    const row = engine.reviewHandoff(book, book.handoffs[0]);
    assert.equal(row.migrationStatus, MIGRATION_STATUS.PENDING);
    assert.equal(row.pendingReason, PENDING_REASON.AMBIGUOUS_ALIAS);
    assert.deepEqual(row.candidates, [1, 2]);
    assert.equal(row.targetSeatNo, null);
  });

  test('unknown part name is parked', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    const book = bookWith([handoff({ handoffId: 4, seatNo: 1, partName: '奚琴' })], {
      headers: [
        { seatNo: 1, group: '弦乐组', partName: '奚琴', validFromMeasure: 0, validToMeasure: 100, empty: false },
      ],
    });
    const row = engine.reviewHandoff(book, book.handoffs[0]);
    assert.equal(row.pendingReason, PENDING_REASON.UNKNOWN_PART);
    assert.equal(row.migrationStatus, MIGRATION_STATUS.PENDING);
  });

  test('recorded part name disagreeing with the rename timeline is parked', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    // Seat 1 renamed to 第二小提琴 at beat 16; a handoff at measure 20 still
    // records the retired name, contradicting the consumed rename stream.
    const book = bookWith([handoff({ handoffId: 5, partName: '第一小提琴', measure: 20 })], {
      renames: [{ renameId: 1, measure: 16, seatNo: 1, name: '第二小提琴', swapId: null, side: 0 }],
    });
    const row = engine.reviewHandoff(book, book.handoffs[0]);
    assert.equal(row.pendingReason, PENDING_REASON.PART_NAME_MISMATCH);
    assert.equal(row.timelinePartName, '第二小提琴');
  });

  test('a handoff to an empty current-season seat is parked', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    const book = bookWith([
      handoff({ handoffId: 6, seatNo: 14, partName: '竖琴', measure: 10 }),
    ]);
    const row = engine.reviewHandoff(book, book.handoffs[0]);
    assert.equal(row.pendingReason, PENDING_REASON.SEAT_EMPTY);
    assert.equal(row.targetSeatNo, 14);
  });

  test('void handoffs are never issued', () => {
    const r = roster();
    const engine = new MigrationEngine(r);
    const book = bookWith([handoff({ handoffId: 7, status: HANDOFF_STATUS.VOID })]);
    const result = engine.migrateBook(book);
    assert.equal(result.issued.length, 0);
    assert.equal(result.rows[0].migrationStatus, MIGRATION_STATUS.VOID);
  });
});

describe('idempotent migration ledger', () => {
  test('re-migrating the same book issues nothing twice', () => {
    const r = roster();
    const ledger = new MigrationLedger();
    const book = bookWith([handoff(), handoff({ handoffId: 2, seatNo: 2, partName: '第二小提琴', holderName: '钱若水' })]);
    const first = new MigrationEngine(r, { ledger }).migrateBook(book);
    assert.equal(first.issued.length, 2);
    const second = new MigrationEngine(r, { ledger }).migrateBook(book);
    assert.equal(second.issued.length, 0);
    assert.equal(second.duplicates.length, 2);
    assert.equal(ledger.issueCount, 2);
    assert.equal(ledger.duplicateCount, 2);
    // Seat issue counts are the hard ceiling: one distinct copy per handoff.
    assert.deepEqual([...ledger.issuesBySeat().entries()].sort(), [[1, 1], [2, 1]]);
  });

  test('the same key with different payload is a hard conflict, not a re-issue', () => {
    const ledger = new Ledger();
    const base = {
      bookId: 'LB', seasonYear: 2001, handoffId: 1, oldSeatNo: 1, targetSeatNo: 1,
      historicalPartName: '第一小提琴', oldHolderName: '赵明诚', currentHolderName: '林一梅',
      measure: 10, firstMeasure: 8, lastMeasure: 12, firstPage: 1, lastPage: 2, scoreId: 'P1', fingerprint: 'aaa',
    };
    ledger.commit(base);
    assert.throws(() => ledger.commit({ ...base, fingerprint: 'bbb' }), LedgerConflictError);
    assert.equal(ledger.issueCount, 1);
    assert.equal(ledger.conflictCount, 1);
  });

  test('handoffKey is stable across re-imports', () => {
    assert.equal(handoffKey('LB', 7), 'LB#h7');
  });

  test('fragmented re-import still dedupes against the whole-book import', () => {
    const r = roster();
    const ledger = new MigrationLedger();
    const bytes = Buffer.concat([
      encodeLegacyBookBegin({ bookId: 'LB', seasonYear: 2001, seatCount: 1 }),
      encodeLegacySeatHeader({ seatNo: 1, group: '弦乐组', partName: '第一小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false }),
      encodeLegacyHandoff(handoff()),
      encodeLegacyBookEnd(),
    ]);
    const whole = decodeLegacyBookWhole(bytes);
    new MigrationEngine(r, { ledger }).migrateBook(whole);
    // Re-feed the same bytes cut inside the multibyte holder name.
    const cut = bytes.indexOf(Buffer.from([0xe8, 0xb5, 0xb5])); // first byte of 赵
    assert.ok(cut > 0);
    const fragmented = decodeLegacyChunks([bytes.subarray(0, cut + 1), bytes.subarray(cut + 1)]);
    const again = new MigrationEngine(r, { ledger }).migrateBook(fragmented);
    assert.equal(again.issued.length, 0);
    assert.equal(again.duplicates.length, 1);
    assert.equal(fragmented.handoffs[0].holderName, '赵明诚');
  });
});
