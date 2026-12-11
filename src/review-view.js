import { MIGRATION_STATUS, PENDING_REASON } from './migration.js';

const REASON_LABEL = Object.freeze({
  [PENDING_REASON.AMBIGUOUS_ALIAS]: '别名歧义',
  [PENDING_REASON.UNKNOWN_PART]: '声部名查无此席',
  [PENDING_REASON.PART_NAME_MISMATCH]: '登记声部名与更名时间线不符',
  [PENDING_REASON.SEAT_EMPTY]: '本季该席为空声部',
  [PENDING_REASON.MEASURE_OUT_OF_SPAN]: '交接小节超出席位有效期',
});

const STATUS_LABEL = Object.freeze({
  [MIGRATION_STATUS.ISSUED]: '发放',
  [MIGRATION_STATUS.PENDING]: '待核',
  [MIGRATION_STATUS.VOID]: '作废',
});

export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) {
    const cp = ch.codePointAt(0);
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0x303e) ||
      (cp >= 0x3041 && cp <= 0x33ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xa000 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      cp >= 0x20000;
    w += wide ? 2 : 1;
  }
  return w;
}

function pad(s, width) {
  return String(s) + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

function measureRange(row) {
  return `${row.firstMeasure}-${row.lastMeasure}（交接于${row.measure}）`;
}

function pageRange(row) {
  return `${row.firstPage}-${row.lastPage}页`;
}

// One JSON-safe row for an admin web page: old book facts on the left, the
// current-season resolution on the right, with an explicit hold for anything
// ambiguous.
export function reviewRowViewModel(row) {
  return {
    key: row.key,
    bookId: row.bookId,
    seasonYear: row.seasonYear,
    handoffId: row.handoffId,
    left: {
      oldSeatNo: row.oldSeatNo,
      oldGroup: row.oldGroup,
      recordedPartName: row.recordedPartName,
      timelinePartName: row.timelinePartName,
      oldHolderName: row.oldHolderName,
      validMeasures: measureRange(row),
      pages: pageRange(row),
      measure: row.measure,
      scoreId: row.scoreId,
    },
    right: {
      targetSeatNo: row.targetSeatNo,
      currentHolderName: row.currentHolderName,
      candidateSeatNos: row.candidates,
      evidence: row.evidence,
    },
    decision: {
      status: row.migrationStatus,
      statusLabel: STATUS_LABEL[row.migrationStatus],
      pendingReason: row.pendingReason,
      pendingReasonLabel: row.pendingReason ? REASON_LABEL[row.pendingReason] : null,
      alreadyIssued: row.alreadyIssued,
    },
  };
}

export function reviewTable(rows) {
  const lines = [];
  lines.push(
    [
      pad('状态', 4),
      pad('旧册/交接号', 14),
      pad('旧席号', 6),
      pad('有效小节', 22),
      pad('谱页', 10),
      pad('历史声部名', 14),
      pad('旧领谱人', 10),
      pad('本季席号', 8),
      pad('现领谱人', 10),
      '待核原因',
    ].join(' '),
  );
  for (const r of rows) {
    const reason = r.pendingReason ? REASON_LABEL[r.pendingReason] : (r.alreadyIssued ? '重复迁入已幂等跳过' : '');
    lines.push(
      [
        pad(STATUS_LABEL[r.migrationStatus], 4),
        pad(`${r.bookId}/#${r.handoffId}`, 14),
        pad(String(r.oldSeatNo), 6),
        pad(measureRange(r), 22),
        pad(pageRange(r), 10),
        pad(r.timelinePartName ?? '-', 14),
        pad(r.oldHolderName, 10),
        pad(r.targetSeatNo == null ? '-' : String(r.targetSeatNo), 8),
        pad(r.currentHolderName ?? '-', 10),
        reason,
      ].join(' '),
    );
  }
  return lines.join('\n');
}

export function summarizeMigration(result) {
  const byReason = new Map();
  for (const row of result.parked) {
    byReason.set(row.pendingReason, (byReason.get(row.pendingReason) ?? 0) + 1);
  }
  return {
    bookId: result.bookId,
    seasonYear: result.seasonYear,
    totalRows: result.rows.length,
    newlyIssued: result.issued.length,
    duplicateSkips: result.duplicates.length,
    parked: result.parked.length,
    parkedByReason: [...byReason.entries()].map(([reason, count]) => ({
      reason,
      reasonLabel: REASON_LABEL[reason],
      count,
    })),
    ledgerTotals: {
      issueCount: result.ledger.issueCount,
      duplicateCount: result.ledger.duplicateCount,
      conflictCount: result.ledger.conflictCount,
    },
  };
}
