import { HistoryIndex } from './history-index.js';
import { RecordStreamParser } from './record-parser.js';
import {
  TAG,
  decodeRecord,
  ProtocolError,
} from './protocol.js';

export class UnknownSeatError extends ProtocolError {
  constructor(message) {
    super(message);
    this.name = 'UnknownSeatError';
  }
}

export class SeatIdentityConflictError extends ProtocolError {
  constructor(message) {
    super(message);
    this.name = 'SeatIdentityConflictError';
  }
}

function bindingIdFor(scoreId, trackNo, ordinal) {
  return `bind:${scoreId ?? 'stream'}:t${trackNo}:${ordinal}`;
}

// A pinned track window. The pin is the stable seat (trackNo plus the whole
// read reference tuple group/start/end); the displayed name is a mutable
// label that follows the rename timeline. Renaming the seat never moves the
// pin or the audio/segments attached to it.
export class TrackView {
  constructor(window, trackNo) {
    this._window = window;
    this.trackNo = trackNo;
  }

  get seat() {
    return this._window.tracksByNo.get(this.trackNo);
  }

  get group() {
    return this.seat.group;
  }

  get startBeat() {
    return this.seat.startBeat;
  }

  get endBeat() {
    return this.seat.endBeat;
  }

  get empty() {
    return this.seat.empty;
  }

  // Current display name at the window's latest known beat position.
  get displayName() {
    return this.seat.currentName();
  }

  get nameHistory() {
    return this.seat.bindings.map((b) => ({ ...b }));
  }

  segments() {
    return this.seat.segments.slice();
  }

  confirmedSegments() {
    return this.seat.segments.filter((s) => s.confirmed);
  }

  // Raw accompaniment bytes exported for THIS pinned seat, beat order.
  exportAccompaniment() {
    return this._window.exportAccompaniment(this.trackNo);
  }

  toJSON() {
    const s = this.seat;
    return {
      trackNo: s.trackNo,
      group: s.group,
      startBeat: s.startBeat,
      endBeat: s.endBeat,
      empty: s.empty,
      displayName: s.currentName(),
      nameHistory: s.bindings.map((b) => ({
        name: b.name,
        beat: b.validFrom,
        validTo: b.validTo,
        renameId: b.renameId,
        swapId: b.swapId,
      })),
      segmentCount: s.segments.length,
    };
  }
}

class TrackSeat {
  constructor(header) {
    this.trackNo = header.trackNo;
    this.group = header.group;
    this.startBeat = header.startBeat;
    this.endBeat = header.endBeat;
    this.empty = header.empty;
    this.headerFlags = header.flags;
    this.bindings = [];
    this.segments = [];
    this.duplicateHeaders = 0;
  }

  addBinding(binding) {
    this.bindings.push(binding);
  }

  currentName(atBeat = Number.MAX_SAFE_INTEGER) {
    let name = null;
    for (const b of this.bindings) {
      if (b.validFrom <= atBeat) name = b.name;
      else break;
    }
    return name ?? this.bindings[0]?.name ?? null;
  }

  bindingAt(beat) {
    let active = null;
    for (const b of this.bindings) {
      if (b.validFrom <= beat) active = b;
      else break;
    }
    if (active && (active.validTo == null || beat < active.validTo)) return active;
    // Beat may fall exactly on a closing boundary handled by the new binding.
    return this.bindings.find((b) => b.validFrom === beat) ?? active;
  }
}

export class EnsembleTrackWindow {
  constructor({ scoreId = null } = {}) {
    this.scoreId = scoreId;
    this.totalBeats = 0;
    this.ppq = 480;
    this.ended = false;
    this.tracksByNo = new Map();
    this.trackOrder = [];
    this.schedule = []; // rename commands in stream/application order
    this.history = new HistoryIndex();
    this.renameIds = new Set();
    this.stats = {
      records: 0,
      headers: 0,
      duplicateHeaders: 0,
      renames: 0,
      segments: 0,
      confirmedSegments: 0,
    };
  }

  pin(trackNo) {
    if (!this.tracksByNo.has(trackNo)) throw new UnknownSeatError(`cannot pin unknown trackNo ${trackNo}`);
    return new TrackView(this, trackNo);
  }

  trackViews() {
    return this.trackOrder.map((no) => new TrackView(this, no));
  }

  getTrack(trackNo) {
    return this.tracksByNo.get(trackNo) ?? null;
  }

  // Feed one fully reassembled logical record (from RecordStreamParser).
  handleRecord({ tag, body }) {
    this.stats.records++;
    const decoded = decodeRecord(tag, body);
    switch (decoded.kind) {
      case 'score-begin':
        this._onScoreBegin(decoded.data);
        break;
      case 'track-header':
        this._onTrackHeader(decoded.data);
        break;
      case 'rename':
        this._onRename(decoded.data);
        break;
      case 'segment':
        this._onSegment(decoded.data);
        break;
      case 'score-end':
        this.ended = true;
        this.endRecordCount = decoded.data.recordCount;
        break;
      default:
        throw new ProtocolError(`unhandled record kind ${decoded.kind}`);
    }
    return decoded;
  }

  _onScoreBegin(data) {
    if (this.scoreId && this.scoreId !== data.scoreId) {
      throw new ProtocolError(`scoreId mismatch: ${this.scoreId} vs ${data.scoreId}`);
    }
    this.scoreId = data.scoreId;
    this.totalBeats = data.totalBeats;
    this.ppq = data.ppq;
  }

  _onTrackHeader(h) {
    const existing = this.tracksByNo.get(h.trackNo);
    if (existing) {
      // Idempotent re-delivery (e.g. a backup shard that bypassed shard dedup):
      // the whole-read reference tuple must agree, and no second seat is born.
      const ref = `${existing.group}|${existing.startBeat}|${existing.endBeat}`;
      const incoming = `${h.group}|${h.startBeat}|${h.endBeat}`;
      if (ref !== incoming) {
        throw new SeatIdentityConflictError(
          `trackNo ${h.trackNo} identity conflict: reference ${ref} vs header ${incoming}`,
        );
      }
      if (existing.empty !== h.empty) {
        throw new SeatIdentityConflictError(`trackNo ${h.trackNo} empty flag conflict`);
      }
      existing.duplicateHeaders++;
      this.stats.duplicateHeaders++;
      return existing;
    }
    const seat = new TrackSeat(h);
    this.tracksByNo.set(h.trackNo, seat);
    this.trackOrder.push(h.trackNo);
    this.trackOrder.sort((a, b) => a - b);
    this.stats.headers++;
    const binding = {
      id: bindingIdFor(this.scoreId, h.trackNo, 0),
      name: h.name,
      trackNo: h.trackNo,
      validFrom: h.startBeat,
      validTo: null,
      renameId: null,
      swapId: null,
      side: null,
    };
    seat.addBinding(binding);
    this.history.addBinding(binding);
    return seat;
  }

  _onRename(cmd) {
    const seat = this.tracksByNo.get(cmd.trackNo);
    if (!seat) {
      throw new UnknownSeatError(
        `rename ${cmd.renameId} targets unknown trackNo ${cmd.trackNo} (beat ${cmd.beat})`,
      );
    }
    if (this.renameIds.has(cmd.renameId)) {
      // Idempotent replay of the same command must not append a second schedule
      // entry or a second name binding.
      return null;
    }
    this.renameIds.add(cmd.renameId);

    const current = seat.bindings[seat.bindings.length - 1];
    if (current && current.validTo == null) {
      current.validTo = cmd.beat;
      this.history.closeBinding(current.id, cmd.beat, cmd.renameId);
    }
    const binding = {
      id: bindingIdFor(this.scoreId, cmd.trackNo, seat.bindings.length),
      name: cmd.name,
      trackNo: cmd.trackNo,
      validFrom: cmd.beat,
      validTo: null,
      renameId: cmd.renameId,
      swapId: cmd.swapId,
      side: cmd.side,
    };
    seat.addBinding(binding);
    this.history.addBinding(binding);

    this.schedule.push({
      seq: this.schedule.length,
      renameId: cmd.renameId,
      beat: cmd.beat,
      trackNo: cmd.trackNo,
      name: cmd.name,
      swapId: cmd.swapId,
      side: cmd.side,
    });
    this.stats.renames++;
    return binding;
  }

  _onSegment(s) {
    const seat = this.tracksByNo.get(s.trackNo);
    if (!seat) {
      throw new UnknownSeatError(`segment ${s.id} references unknown trackNo ${s.trackNo}`);
    }
    const binding = seat.bindingAt(s.startBeat) ?? seat.bindings[seat.bindings.length - 1];
    const segment = {
      id: s.id,
      trackNo: s.trackNo,
      startBeat: s.startBeat,
      endBeat: s.endBeat,
      confirmed: s.confirmed,
      kind: s.kind,
      pitch: s.pitch,
      audio: s.audio,
      bindingId: binding.id,
      nameAtRecording: binding.name,
    };
    seat.segments.push(segment);
    this.history.addSegment(segment, binding.id);
    this.stats.segments++;
    if (s.confirmed) this.stats.confirmedSegments++;
    return segment;
  }

  // Concatenate raw accompaniment bytes for a seat in beat/id order.
  exportAccompaniment(trackNo) {
    const seat = this.tracksByNo.get(trackNo);
    if (!seat) throw new UnknownSeatError(`cannot export unknown trackNo ${trackNo}`);
    const ordered = seat.segments
      .slice()
      .sort((a, b) => a.startBeat - b.startBeat || a.id - b.id);
    if (ordered.length === 0) return Buffer.alloc(0);
    return Buffer.concat(ordered.map((s) => s.audio));
  }

  exportAllAccompaniment() {
    const out = new Map();
    for (const no of this.trackOrder) out.set(no, this.exportAccompaniment(no));
    return out;
  }

  // Old-name lookup against the 300k-segment history index.
  lookupOldName(name) {
    return this.history.findPreRenameSegment(name);
  }

  resolveNameAt(name, beat) {
    const b = this.history.resolveAt(name, beat);
    return b ? { trackNo: b.trackNo, binding: b } : null;
  }

  finish() {
    this.ended = true;
    return this;
  }

  snapshot() {
    return {
      scoreId: this.scoreId,
      totalBeats: this.totalBeats,
      ppq: this.ppq,
      ended: this.ended,
      schedule: this.schedule.map((e) => ({ ...e })),
      tracks: this.trackOrder.map((no) => {
        const t = this.tracksByNo.get(no);
        return {
          trackNo: t.trackNo,
          group: t.group,
          startBeat: t.startBeat,
          endBeat: t.endBeat,
          empty: t.empty,
          currentName: t.currentName(),
          duplicateHeaders: t.duplicateHeaders,
          bindings: t.bindings.map((b) => ({
            id: b.id,
            name: b.name,
            validFrom: b.validFrom,
            validTo: b.validTo,
            renameId: b.renameId,
            swapId: b.swapId,
            side: b.side,
          })),
          segments: t.segments.map((s) => ({
            id: s.id,
            trackNo: s.trackNo,
            startBeat: s.startBeat,
            endBeat: s.endBeat,
            confirmed: s.confirmed,
            kind: s.kind,
            pitch: s.pitch,
            bindingId: s.bindingId,
            nameAtRecording: s.nameAtRecording,
            audioB64: s.audio.toString('base64'),
          })),
        };
      }),
      stats: { ...this.stats },
    };
  }
}

// Decode a complete logical score byte stream in one pass (the reference
// "整首曲子一次解完" path).
export function decodeWhole(bytes, options = {}) {
  const parser = new RecordStreamParser();
  const window = new EnsembleTrackWindow(options);
  const records = parser.feed(Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
  for (const r of records) window.handleRecord(r);
  parser.flush();
  window.finish();
  return window;
}

export { TAG };
