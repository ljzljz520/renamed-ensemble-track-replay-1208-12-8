import { createHash } from 'node:crypto';
import { HANDOFF_STATUS } from './legacy-format.js';

export const MIGRATION_STATUS = Object.freeze({
  ISSUED: 'issued',
  PENDING: 'pending',
  VOID: 'void',
});

export const PENDING_REASON = Object.freeze({
  AMBIGUOUS_ALIAS: 'ambiguous-alias',
  UNKNOWN_PART: 'unknown-part',
  PART_NAME_MISMATCH: 'part-name-mismatch',
  SEAT_EMPTY: 'seat-empty',
  MEASURE_OUT_OF_SPAN: 'measure-out-of-span',
});

export class LedgerConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'LedgerConflictError';
  }
}

// Deterministic identity of one handoff. A re-imported book (even fragmented
// differently) produces the same key, so double-clicking import can never
// issue a score twice.
export function handoffKey(bookId, handoffId) {
  return `${bookId}#h${handoffId}`;
}

function handoffFingerprint(h, { seatNo, partNameAtMeasure, targetSeatNo }) {
  const basis = [
    h.seatNo,
    seatNo,
    partNameAtMeasure,
    h.holderName,
    h.measure,
    h.firstMeasure,
    h.lastMeasure,
    h.firstPage,
    h.lastPage,
    h.status,
    h.scoreId ?? '',
    targetSeatNo ?? '',
  ];
  return createHash('sha256').update(basis.join('|'), 'utf8').digest('hex');
}

// Idempotent issue ledger. commit() with an existing key returns the stored
// grant and changes nothing; a stored key with different payload is a hard
// conflict rather than a silent re-issue.
export class MigrationLedger {
  constructor() {
    this.grants = new Map(); // key -> grant record
    this.issueCount = 0;
    this.duplicateCount = 0;
    this.conflictCount = 0;
  }

  has(key) {
    return this.grants.has(key);
  }

  get(key) {
    return this.grants.get(key) ?? null;
  }

  commit(entry) {
    const key = handoffKey(entry.bookId, entry.handoffId);
    const existing = this.grants.get(key);
    if (existing) {
      if (existing.fingerprint !== entry.fingerprint) {
        this.conflictCount++;
        throw new LedgerConflictError(
          `handoff ${key} re-imported with different content (fp ${existing.fingerprint.slice(0, 12)} vs ${entry.fingerprint.slice(0, 12)})`,
        );
      }
      this.duplicateCount++;
      return { granted: false, reason: 'duplicate', grant: existing };
    }
    const grant = {
      key,
      bookId: entry.bookId,
      seasonYear: entry.seasonYear,
      handoffId: entry.handoffId,
      oldSeatNo: entry.oldSeatNo,
      targetSeatNo: entry.targetSeatNo,
      historicalPartName: entry.historicalPartName,
      oldHolderName: entry.oldHolderName,
      currentHolderName: entry.currentHolderName,
      measure: entry.measure,
      firstMeasure: entry.firstMeasure,
      lastMeasure: entry.lastMeasure,
      firstPage: entry.firstPage,
      lastPage: entry.lastPage,
      scoreId: entry.scoreId,
      fingerprint: entry.fingerprint,
      issuedAt: new Date().toISOString(),
    };
    this.grants.set(key, grant);
    this.issueCount++;
    return { granted: true, reason: 'new', grant };
  }

  // Returns seatNo -> number of distinct issued score copies (hard ceiling).
  issuesBySeat() {
    const out = new Map();
    for (const g of this.grants.values()) {
      out.set(g.targetSeatNo, (out.get(g.targetSeatNo) ?? 0) + 1);
    }
    return out;
  }

  snapshot() {
    return {
      issueCount: this.issueCount,
      duplicateCount: this.duplicateCount,
      conflictCount: this.conflictCount,
      grants: [...this.grants.values()],
    };
  }
}

// Drives one old book over a current-season roster through the idempotent
// ledger. It consumes the book's rename/swap timeline indirectly: every
// handoff is checked against the part name active on its pinned seat at the
// handoff measure before the alias resolver is ever consulted.
export class MigrationEngine {
  constructor(roster, { ledger = new MigrationLedger() } = {}) {
    if (!roster) throw new Error('MigrationEngine requires a SeasonRoster');
    this.roster = roster;
    this.ledger = ledger;
  }

  // Build the admin side-by-side review row for one handoff without issuing.
  reviewHandoff(book, h) {
    const key = handoffKey(book.bookId, h.handoffId);
    const seat = book.getSeat(h.seatNo);
    const partNameAtMeasure = seat ? seat.nameAt(h.measure) : null;

    const base = {
      key,
      bookId: book.bookId,
      seasonYear: book.seasonYear,
      handoffId: h.handoffId,
      oldSeatNo: h.seatNo,
      oldGroup: seat?.group ?? null,
      recordedPartName: h.partName,
      timelinePartName: partNameAtMeasure,
      oldHolderName: h.holderName,
      measure: h.measure,
      firstMeasure: h.firstMeasure,
      lastMeasure: h.lastMeasure,
      firstPage: h.firstPage,
      lastPage: h.lastPage,
      scoreId: h.scoreId,
      status: h.status,
      alreadyIssued: this.ledger.has(key),
    };

    if (h.status === HANDOFF_STATUS.VOID) {
      return { ...base, migrationStatus: MIGRATION_STATUS.VOID, pendingReason: null, targetSeatNo: null, currentHolderName: null, candidates: [] };
    }

    if (!seat) {
      return pending(base, PENDING_REASON.UNKNOWN_PART, null, [], null);
    }
    if (h.partName !== partNameAtMeasure) {
      return pending(base, PENDING_REASON.PART_NAME_MISMATCH, null, [], null);
    }
    if (h.measure < seat.validFromMeasure || h.measure > seat.validToMeasure) {
      return pending(base, PENDING_REASON.MEASURE_OUT_OF_SPAN, null, [], null);
    }

    const resolution = this.roster.resolveName(partNameAtMeasure);
    if (resolution.status === 'unknown') {
      return pending(base, PENDING_REASON.UNKNOWN_PART, null, [], resolution.evidence);
    }
    if (resolution.status === 'ambiguous') {
      return pending(base, PENDING_REASON.AMBIGUOUS_ALIAS, null, resolution.candidates, resolution.evidence);
    }

    const targetSeat = this.roster.getSeat(resolution.seatNo);
    if (targetSeat.empty) {
      return pending(base, PENDING_REASON.SEAT_EMPTY, targetSeat.seatNo, [targetSeat.seatNo], resolution.evidence);
    }
    return {
      ...base,
      migrationStatus: MIGRATION_STATUS.ISSUED,
      pendingReason: null,
      targetSeatNo: targetSeat.seatNo,
      currentHolderName: targetSeat.holderName,
      candidates: [targetSeat.seatNo],
      evidence: resolution.evidence,
    };
  }

  reviewBook(book) {
    return book.handoffs.map((h) => this.reviewHandoff(book, h));
  }

  // Issue every clean row of one book. Ambiguous/void/mismatched rows are
  // parked untouched and returned for manual review.
  migrateBook(book) {
    const rows = [];
    const issued = [];
    const parked = [];
    const duplicates = [];
    for (const h of book.handoffs) {
      const row = this.reviewHandoff(book, h);
      rows.push(row);
      if (row.migrationStatus !== MIGRATION_STATUS.ISSUED) {
        parked.push(row);
        continue;
      }
      const fingerprint = handoffFingerprint(h, {
        seatNo: book.getSeat(h.seatNo)?.seatNo ?? h.seatNo,
        partNameAtMeasure: row.timelinePartName,
        targetSeatNo: row.targetSeatNo,
      });
      const result = this.ledger.commit({
        bookId: book.bookId,
        seasonYear: book.seasonYear,
        handoffId: h.handoffId,
        oldSeatNo: h.seatNo,
        targetSeatNo: row.targetSeatNo,
        historicalPartName: row.timelinePartName,
        oldHolderName: h.holderName,
        currentHolderName: row.currentHolderName,
        measure: h.measure,
        firstMeasure: h.firstMeasure,
        lastMeasure: h.lastMeasure,
        firstPage: h.firstPage,
        lastPage: h.lastPage,
        scoreId: h.scoreId,
        fingerprint,
      });
      if (result.granted) issued.push({ row, grant: result.grant });
      else duplicates.push({ row, grant: result.grant });
    }
    return {
      bookId: book.bookId,
      seasonYear: book.seasonYear,
      rows,
      issued,
      parked,
      duplicates,
      ledger: this.ledger.snapshot(),
    };
  }
}

function pending(base, reason, targetSeatNo, candidates, evidence) {
  return {
    ...base,
    migrationStatus: MIGRATION_STATUS.PENDING,
    pendingReason: reason,
    targetSeatNo,
    currentHolderName: null,
    candidates,
    evidence: evidence ?? [],
  };
}
