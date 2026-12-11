import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SeasonRoster } from '../src/roster.js';
import { MigrationEngine, MigrationLedger, MIGRATION_STATUS } from '../src/migration.js';
import {
  encodeLegacyBookBegin,
  encodeLegacySeatHeader,
  encodeLegacyHandoff,
  encodeLegacyBookEnd,
  decodeLegacyBookWhole,
  HANDOFF_STATUS,
} from '../src/legacy-format.js';
import { reviewTable, reviewRowViewModel, summarizeMigration } from '../src/review-view.js';

function build() {
  const roster = new SeasonRoster();
  roster.addSeat({ seatNo: 1, group: '弦乐组', partName: '第一小提琴', holderName: '林一梅' });
  roster.addSeat({ seatNo: 2, group: '弦乐组', partName: '第二小提琴', holderName: '沈伯涛' });
  roster.addAlias('提琴', 1);
  roster.addAlias('提琴', 2);
  const bytes = Buffer.concat([
    encodeLegacyBookBegin({ bookId: 'LB', seasonYear: 2001, seatCount: 2 }),
    encodeLegacySeatHeader({ seatNo: 1, group: '弦乐组', partName: '第一小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false }),
    encodeLegacySeatHeader({ seatNo: 2, group: '弦乐组', partName: '提琴', validFromMeasure: 0, validToMeasure: 100, empty: false }),
    encodeLegacyHandoff({ handoffId: 1, seatNo: 1, partName: '第一小提琴', holderName: '赵明诚', measure: 10, firstMeasure: 8, lastMeasure: 12, firstPage: 1, lastPage: 2, status: HANDOFF_STATUS.ACTIVE, scoreId: 'A' }),
    encodeLegacyHandoff({ handoffId: 2, seatNo: 2, partName: '提琴', holderName: '钱若水', measure: 12, firstMeasure: 10, lastMeasure: 16, firstPage: 3, lastPage: 4, status: HANDOFF_STATUS.ACTIVE, scoreId: 'B' }),
    encodeLegacyHandoff({ handoffId: 3, seatNo: 1, partName: '第一小提琴', holderName: '孙无咎', measure: 20, firstMeasure: 18, lastMeasure: 22, firstPage: 5, lastPage: 6, status: HANDOFF_STATUS.VOID, scoreId: 'C' }),
    encodeLegacyBookEnd(),
  ]);
  return { roster, book: decodeLegacyBookWhole(bytes) };
}

describe('admin side-by-side review view', () => {
  test('view model splits old-book facts and current-season resolution', () => {
    const { roster, book } = build();
    const rows = new MigrationEngine(roster).reviewBook(book);
    const vm = reviewRowViewModel(rows[0]);
    assert.equal(vm.left.oldSeatNo, 1);
    assert.equal(vm.left.oldHolderName, '赵明诚');
    assert.match(vm.left.validMeasures, /8-12/);
    assert.equal(vm.left.pages, '1-2页');
    assert.equal(vm.right.targetSeatNo, 1);
    assert.equal(vm.right.currentHolderName, '林一梅');
    assert.equal(vm.decision.status, MIGRATION_STATUS.ISSUED);

    const ambiguous = reviewRowViewModel(rows[1]);
    assert.equal(ambiguous.decision.status, MIGRATION_STATUS.PENDING);
    assert.equal(ambiguous.decision.pendingReason, 'ambiguous-alias');
    assert.deepEqual(ambiguous.right.candidateSeatNos, [1, 2]);
  });

  test('ASCII table renders and summary counts each decision bucket', () => {
    const { roster, book } = build();
    const result = new MigrationEngine(roster, { ledger: new MigrationLedger() }).migrateBook(book);
    const table = reviewTable(result.rows);
    assert.match(table, /现领谱人/);
    assert.match(table, /待核/);
    assert.match(table, /作废/);
    const summary = summarizeMigration(result);
    // The shared 提琴 alias makes both handoffs carrying that name ambiguous;
    // only the canonical 第一小提琴 copy is issued.
    assert.equal(summary.newlyIssued, 1);
    assert.equal(summary.parked, 2);
    assert.equal(summary.ledgerTotals.issueCount, 1);
    assert.ok(summary.parkedByReason.some((x) => x.reason === 'ambiguous-alias'));
  });
});
