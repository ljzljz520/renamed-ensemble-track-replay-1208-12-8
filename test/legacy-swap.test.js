import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { SeasonRoster } from '../src/roster.js';
import { MigrationEngine, MigrationLedger, MIGRATION_STATUS } from '../src/migration.js';
import {
  encodeLegacyBookBegin,
  encodeLegacySeatHeader,
  encodeLegacyRename,
  encodeLegacyHandoff,
  encodeLegacyBookEnd,
  decodeLegacyChunks,
  decodeLegacyBookWhole,
  HANDOFF_STATUS,
} from '../src/legacy-format.js';

// Two seats exchange part names at one measure via paired swapId commands.
// After the swap the same string name is bound to the other seat, so migration
// must follow the pinned seat number rather than the display name.
function buildSwapBook() {
  const records = [
    encodeLegacyBookBegin({ bookId: 'SWAP', seasonYear: 1999, seatCount: 2 }),
    encodeLegacySeatHeader({ seatNo: 1, group: '弦乐组', partName: '第一小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false }),
    encodeLegacySeatHeader({ seatNo: 2, group: '弦乐组', partName: '第二小提琴', validFromMeasure: 0, validToMeasure: 100, empty: false }),
    encodeLegacyRename({ renameId: 1, measure: 40, seatNo: 1, name: '第二小提琴', swapId: 'SW1', side: 0 }),
    encodeLegacyRename({ renameId: 2, measure: 40, seatNo: 2, name: '第一小提琴', swapId: 'SW1', side: 1 }),
    // Post-swap handoffs: the recorded name matches the swapped timeline.
    encodeLegacyHandoff({ handoffId: 1, seatNo: 1, partName: '第二小提琴', holderName: '赵明诚', measure: 50, firstMeasure: 48, lastMeasure: 56, firstPage: 1, lastPage: 2, status: HANDOFF_STATUS.ACTIVE, scoreId: 'A' }),
    encodeLegacyHandoff({ handoffId: 2, seatNo: 2, partName: '第一小提琴', holderName: '钱若水', measure: 52, firstMeasure: 50, lastMeasure: 58, firstPage: 3, lastPage: 4, status: HANDOFF_STATUS.ACTIVE, scoreId: 'B' }),
    encodeLegacyBookEnd(),
  ];
  return Buffer.concat(records);
}

function roster() {
  const r = new SeasonRoster();
  r.addSeat({ seatNo: 1, group: '弦乐组', partName: '第一小提琴', holderName: '林一梅' });
  r.addSeat({ seatNo: 2, group: '弦乐组', partName: '第二小提琴', holderName: '沈伯涛' });
  return r;
}

describe('seat-swap stream consumption in migration', () => {
  test('post-swap handoffs follow the rename timeline and resolve by historical name', () => {
    const bytes = buildSwapBook();
    const book = decodeLegacyBookWhole(bytes);
    // Seat 1 now displays seat 2's old name, but keeps its pin.
    assert.equal(book.seatNameAt(1, 50), '第二小提琴');
    assert.equal(book.seatNameAt(2, 50), '第一小提琴');

    const result = new MigrationEngine(roster(), { ledger: new MigrationLedger() }).migrateBook(book);
    assert.equal(result.issued.length, 2);
    const byHandoff = new Map(result.issued.map((x) => [x.grant.handoffId, x.grant]));
    // Migration keys off the historical part name consumed from the rename
    // stream: the copy on old seat 1 now carries 第二小提琴 and so is handed
    // to whoever currently holds that part (season seat 2).
    assert.equal(byHandoff.get(1).historicalPartName, '第二小提琴');
    assert.equal(byHandoff.get(1).targetSeatNo, 2);
    assert.equal(byHandoff.get(1).currentHolderName, '沈伯涛');
    assert.equal(byHandoff.get(2).historicalPartName, '第一小提琴');
    assert.equal(byHandoff.get(2).targetSeatNo, 1);
    assert.equal(byHandoff.get(2).currentHolderName, '林一梅');
  });

  test('a post-swap handoff contradicting the timeline is parked', () => {
    const bytes = buildSwapBook();
    const book = decodeLegacyBookWhole(bytes);
    // Tamper: a handoff on seat 1 at measure 50 still claims the pre-swap name.
    book.handoffs[0].partName = '第一小提琴';
    const rows = new MigrationEngine(roster()).reviewBook(book);
    assert.equal(rows[0].migrationStatus, MIGRATION_STATUS.PENDING);
    assert.equal(rows[0].pendingReason, 'part-name-mismatch');
  });

  test('swap book fragmented inside CJK names migrates identically to whole decode', () => {
    const bytes = buildSwapBook();
    const ref = new MigrationEngine(roster()).reviewBook(decodeLegacyBookWhole(bytes));
    for (let cut = 1; cut < bytes.length - 1; cut++) {
      const cont = (bytes[cut] & 0xc0) === 0x80;
      const start = (bytes[cut - 1] & 0xe0) === 0xe0 || (bytes[cut - 1] & 0xf0) === 0xe0;
      if (!cont || !start) continue;
      const rows = new MigrationEngine(roster()).reviewBook(
        decodeLegacyChunks([bytes.subarray(0, cut), bytes.subarray(cut)]),
      );
      assert.deepEqual(
        rows.map((r) => [r.handoffId, r.migrationStatus, r.targetSeatNo, r.timelinePartName]),
        ref.map((r) => [r.handoffId, r.migrationStatus, r.targetSeatNo, r.timelinePartName]),
        `cut ${cut}`,
      );
    }
  });
});
