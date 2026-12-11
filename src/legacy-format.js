import { encodeRecord, ProtocolError } from './protocol.js';
import { ByteReader, ByteWriter } from './binary.js';
import { RecordStreamParser } from './record-parser.js';

// Legacy part-book (旧分谱册) logical record format.
//
// An old book is a self-contained TLV stream of one past season. It carries the
// two streams the migration consumes directly:
//   - the part-rename stream (PART_RENAME), including paired seat-swap commands
//     that share a swapId exactly like the live protocol;
//   - the handoff stream (HANDOFF), one record per score copy handed to a player.
export const LEGACY_TAG = Object.freeze({
  BOOK_BEGIN: 0x10,
  SEAT_HEADER: 0x11,
  PART_RENAME: 0x12,
  HANDOFF: 0x13,
  BOOK_END: 0x14,
});

export const LEGACY_SEAT_FLAG_EMPTY = 0x01;

export const HANDOFF_STATUS = Object.freeze({
  UNKNOWN: 0,
  ACTIVE: 1, // 有效交接
  VOID: 2, // 作废交接，不得发放
});

export class LegacyProtocolError extends ProtocolError {
  constructor(message) {
    super(message);
    this.name = 'LegacyProtocolError';
  }
}

export class LegacySeatConflictError extends LegacyProtocolError {
  constructor(message) {
    super(message);
    this.name = 'LegacySeatConflictError';
  }
}

// ---------- codecs ----------

export function encodeLegacyBookBegin({ bookId, seasonYear, seatCount }) {
  const w = new ByteWriter(32);
  w.str8(bookId).u16(seasonYear).u16(seatCount);
  return encodeRecord(LEGACY_TAG.BOOK_BEGIN, w.toBuffer());
}

export function decodeLegacyBookBegin(body) {
  const r = new ByteReader(body);
  return { bookId: r.str8(), seasonYear: r.u16(), seatCount: r.u16() };
}

export function encodeLegacySeatHeader(h) {
  const w = new ByteWriter(96);
  w.u16(h.seatNo)
    .str8(h.group)
    .str16(h.partName)
    .u32(h.validFromMeasure >>> 0)
    .u32(h.validToMeasure >>> 0)
    .u8(h.empty ? LEGACY_SEAT_FLAG_EMPTY : 0);
  return encodeRecord(LEGACY_TAG.SEAT_HEADER, w.toBuffer());
}

export function decodeLegacySeatHeader(body) {
  const r = new ByteReader(body);
  const seatNo = r.u16();
  const group = r.str8();
  const partName = r.str16();
  const validFromMeasure = r.u32();
  const validToMeasure = r.u32();
  const flags = r.u8();
  return {
    seatNo,
    group,
    partName,
    validFromMeasure,
    validToMeasure,
    empty: (flags & LEGACY_SEAT_FLAG_EMPTY) !== 0,
    flags,
  };
}

export function encodeLegacyRename(cmd) {
  const w = new ByteWriter(80);
  w.u32(cmd.renameId >>> 0)
    .u32(cmd.measure >>> 0)
    .u16(cmd.seatNo)
    .str16(cmd.name)
    .str8(cmd.swapId ?? '')
    .u8(cmd.side ?? 0);
  return encodeRecord(LEGACY_TAG.PART_RENAME, w.toBuffer());
}

export function decodeLegacyRename(body) {
  const r = new ByteReader(body);
  const renameId = r.u32();
  const measure = r.u32();
  const seatNo = r.u16();
  const name = r.str16();
  const swapId = r.str8();
  const side = r.u8();
  return { renameId, measure, seatNo, name, swapId: swapId || null, side };
}

export function encodeLegacyHandoff(h) {
  const w = new ByteWriter(128);
  w.u32(h.handoffId >>> 0)
    .u16(h.seatNo)
    .str16(h.partName)
    .str16(h.holderName)
    .u32(h.measure >>> 0)
    .u32(h.firstMeasure >>> 0)
    .u32(h.lastMeasure >>> 0)
    .u16(h.firstPage >>> 0)
    .u16(h.lastPage >>> 0)
    .u8(h.status ?? HANDOFF_STATUS.UNKNOWN)
    .str8(h.scoreId ?? '');
  return encodeRecord(LEGACY_TAG.HANDOFF, w.toBuffer());
}

export function decodeLegacyHandoff(body) {
  const r = new ByteReader(body);
  const handoffId = r.u32();
  const seatNo = r.u16();
  const partName = r.str16();
  const holderName = r.str16();
  const measure = r.u32();
  const firstMeasure = r.u32();
  const lastMeasure = r.u32();
  const firstPage = r.u16();
  const lastPage = r.u16();
  const status = r.u8();
  const scoreId = r.str8();
  return {
    handoffId,
    seatNo,
    partName,
    holderName,
    measure,
    firstMeasure,
    lastMeasure,
    firstPage,
    lastPage,
    status,
    scoreId,
  };
}

export function encodeLegacyBookEnd({ recordCount = 0 } = {}) {
  const w = new ByteWriter(8);
  w.u32(recordCount >>> 0);
  return encodeRecord(LEGACY_TAG.BOOK_END, w.toBuffer());
}

export function decodeLegacyBookEnd(body) {
  return { recordCount: new ByteReader(body).u32() };
}

export function decodeLegacyRecord(tag, body) {
  switch (tag) {
    case LEGACY_TAG.BOOK_BEGIN:
      return { kind: 'book-begin', data: decodeLegacyBookBegin(body) };
    case LEGACY_TAG.SEAT_HEADER:
      return { kind: 'seat-header', data: decodeLegacySeatHeader(body) };
    case LEGACY_TAG.PART_RENAME:
      return { kind: 'rename', data: decodeLegacyRename(body) };
    case LEGACY_TAG.HANDOFF:
      return { kind: 'handoff', data: decodeLegacyHandoff(body) };
    case LEGACY_TAG.BOOK_END:
      return { kind: 'book-end', data: decodeLegacyBookEnd(body) };
    default:
      throw new LegacyProtocolError(`unknown legacy record tag 0x${tag.toString(16)}`);
  }
}

// ---------- model ----------

class LegacySeat {
  constructor(header) {
    this.seatNo = header.seatNo;
    this.group = header.group;
    this.validFromMeasure = header.validFromMeasure;
    this.validToMeasure = header.validToMeasure;
    this.empty = header.empty;
    this.flags = header.flags;
    this.bindings = [
      {
        name: header.partName,
        validFrom: header.validFromMeasure,
        validTo: null,
        renameId: null,
        swapId: null,
        side: null,
      },
    ];
    this.duplicateHeaders = 0;
  }

  nameAt(measure) {
    let active = this.bindings[0];
    for (const b of this.bindings) {
      if (b.validFrom <= measure) active = b;
      else break;
    }
    return active.name;
  }
}

// Parsed old book: pinned seats with their part-name timeline plus the handoff
// stream in arrival order. Seat numbers are the stable identity; names are not.
export class LegacyBook {
  constructor() {
    this.bookId = null;
    this.seasonYear = 0;
    this.declaredSeatCount = 0;
    this.seatsByNo = new Map();
    this.seatOrder = [];
    this.handoffs = [];
    this.renameSchedule = [];
    this.ended = false;
    this.endRecordCount = 0;
    this.renameIds = new Set();
    this.handoffIds = new Set();
    this.stats = { records: 0, headers: 0, duplicateHeaders: 0, renames: 0, handoffs: 0, activeHandoffs: 0, voidHandoffs: 0 };
  }

  getSeat(seatNo) {
    return this.seatsByNo.get(seatNo) ?? null;
  }

  seatNameAt(seatNo, measure) {
    const seat = this.seatsByNo.get(seatNo);
    if (!seat) throw new LegacyProtocolError(`unknown seat ${seatNo} in book ${this.bookId}`);
    return seat.nameAt(measure);
  }

  handleRecord({ tag, body }) {
    this.stats.records++;
    const decoded = decodeLegacyRecord(tag, body);
    switch (decoded.kind) {
      case 'book-begin': {
        if (this.bookId && this.bookId !== decoded.data.bookId) {
          throw new LegacyProtocolError(`bookId mismatch: ${this.bookId} vs ${decoded.data.bookId}`);
        }
        this.bookId = decoded.data.bookId;
        this.seasonYear = decoded.data.seasonYear;
        this.declaredSeatCount = decoded.data.seatCount;
        break;
      }
      case 'seat-header': {
        const h = decoded.data;
        const existing = this.seatsByNo.get(h.seatNo);
        if (existing) {
          const ref = `${existing.group}|${existing.validFromMeasure}|${existing.validToMeasure}`;
          const incoming = `${h.group}|${h.validFromMeasure}|${h.validToMeasure}`;
          if (ref !== incoming || existing.empty !== h.empty) {
            throw new LegacySeatConflictError(`seat ${h.seatNo} identity conflict: ${ref} vs ${incoming}`);
          }
          existing.duplicateHeaders++;
          this.stats.duplicateHeaders++;
          break;
        }
        const seat = new LegacySeat(h);
        this.seatsByNo.set(h.seatNo, seat);
        this.seatOrder.push(h.seatNo);
        this.seatOrder.sort((a, b) => a - b);
        this.stats.headers++;
        break;
      }
      case 'rename': {
        const cmd = decoded.data;
        const seat = this.seatsByNo.get(cmd.seatNo);
        if (!seat) {
          throw new LegacyProtocolError(
            `rename ${cmd.renameId} targets unknown seat ${cmd.seatNo} in book ${this.bookId}`,
          );
        }
        if (this.renameIds.has(cmd.renameId)) break; // idempotent replay
        this.renameIds.add(cmd.renameId);
        const current = seat.bindings[seat.bindings.length - 1];
        if (current && current.validTo == null) current.validTo = cmd.measure;
        seat.bindings.push({
          name: cmd.name,
          validFrom: cmd.measure,
          validTo: null,
          renameId: cmd.renameId,
          swapId: cmd.swapId,
          side: cmd.side,
        });
        this.renameSchedule.push({ seq: this.renameSchedule.length, ...cmd });
        this.stats.renames++;
        break;
      }
      case 'handoff': {
        const h = decoded.data;
        const seat = this.seatsByNo.get(h.seatNo);
        if (!seat) {
          throw new LegacyProtocolError(
            `handoff ${h.handoffId} references unknown seat ${h.seatNo} in book ${this.bookId}`,
          );
        }
        if (this.handoffIds.has(h.handoffId)) {
          throw new LegacyProtocolError(`duplicate handoffId ${h.handoffId} inside book ${this.bookId}`);
        }
        this.handoffIds.add(h.handoffId);
        this.handoffs.push(h);
        this.stats.handoffs++;
        if (h.status === HANDOFF_STATUS.ACTIVE) this.stats.activeHandoffs++;
        if (h.status === HANDOFF_STATUS.VOID) this.stats.voidHandoffs++;
        break;
      }
      case 'book-end': {
        this.ended = true;
        this.endRecordCount = decoded.data.recordCount;
        break;
      }
      default:
        throw new LegacyProtocolError(`unhandled legacy record kind ${decoded.kind}`);
    }
    return decoded;
  }

  finish() {
    this.ended = true;
    return this;
  }
}

// Incremental parser for a legacy book byte stream. The underlying TLV
// reassembler carries partial records (and therefore split multibyte CJK
// holder/part names) across arbitrary feed boundaries.
export class LegacyBookStream {
  constructor() {
    this.parser = new RecordStreamParser();
    this.book = new LegacyBook();
  }

  feed(chunk) {
    const records = this.parser.feed(chunk);
    const events = [];
    for (const r of records) events.push(this.book.handleRecord(r));
    return events;
  }

  get pendingBytes() {
    return this.parser.pendingBytes;
  }

  flush() {
    this.parser.flush();
    this.book.finish();
    return this.book;
  }
}

export function decodeLegacyBookWhole(bytes) {
  const stream = new LegacyBookStream();
  stream.feed(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  return stream.flush();
}

export function decodeLegacyChunks(chunks) {
  const stream = new LegacyBookStream();
  for (const chunk of chunks) stream.feed(chunk);
  return stream.flush();
}
