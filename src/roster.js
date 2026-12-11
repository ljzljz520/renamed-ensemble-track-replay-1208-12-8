// Current-season roster and historical alias resolution.
//
// A current-season seat is the migration target. It may be reachable under
// several historical part names:
//   1. its current canonical part name;
//   2. explicit aliases recorded by the section (别名表);
//   3. names retired by a cross-season part rename (跨季更名表).
// A name that maps to more than one seat is ambiguous and must never be
// auto-issued: the migration row is parked as pending-review.

export class SeasonRoster {
  constructor({ seasonLabel = '本季' } = {}) {
    this.seasonLabel = seasonLabel;
    this.seatsByNo = new Map();
    this.seatOrder = [];
    this.canonicalNames = new Map(); // name -> seatNo
    this.aliasIndex = new Map(); // alias -> Set<seatNo>
    this.aliasEvidence = new Map(); // alias -> seatNo -> { source, detail }
  }

  addSeat({ seatNo, group, partName, holderName, empty = false }) {
    if (this.seatsByNo.has(seatNo)) throw new Error(`duplicate roster seat ${seatNo}`);
    const seat = { seatNo, group, partName, holderName, empty };
    this.seatsByNo.set(seatNo, seat);
    this.seatOrder.push(seatNo);
    this.seatOrder.sort((a, b) => a - b);
    this._indexName(partName, seatNo, { source: 'canonical', detail: '本季声部名' });
    return seat;
  }

  // Explicit hand-curated alias (别名表). One alias may point at several seats.
  addAlias(alias, seatNo, detail = '声部别名表') {
    if (!this.seatsByNo.has(seatNo)) throw new Error(`alias for unknown seat ${seatNo}`);
    this._indexName(alias, seatNo, { source: 'alias', detail });
  }

  // A part name retired by a cross-season rename (跨季更名流).
  addCrossSeasonRename(oldName, seatNo, detail = '跨季更名') {
    if (!this.seatsByNo.has(seatNo)) throw new Error(`rename target unknown seat ${seatNo}`);
    this._indexName(oldName, seatNo, { source: 'cross-season-rename', detail });
  }

  _indexName(name, seatNo, evidence) {
    if (!this.aliasIndex.has(name)) this.aliasIndex.set(name, new Set());
    this.aliasIndex.get(name).add(seatNo);
    if (!this.aliasEvidence.has(name)) this.aliasEvidence.set(name, new Map());
    this.aliasEvidence.get(name).set(seatNo, evidence);
    if (evidence.source === 'canonical') this.canonicalNames.set(name, seatNo);
  }

  getSeat(seatNo) {
    return this.seatsByNo.get(seatNo) ?? null;
  }

  // Returns { status: 'unique'|'ambiguous'|'unknown', seatNo, candidates, evidence }.
  resolveName(name) {
    const seats = this.aliasIndex.get(name);
    if (!seats || seats.size === 0) {
      return { status: 'unknown', name, seatNo: null, candidates: [], evidence: [] };
    }
    const candidates = [...seats].sort((a, b) => a - b);
    const evidenceMap = this.aliasEvidence.get(name);
    const evidence = candidates.map((seatNo) => ({ seatNo, ...evidenceMap.get(seatNo) }));
    if (candidates.length === 1) {
      return { status: 'unique', name, seatNo: candidates[0], candidates, evidence };
    }
    return { status: 'ambiguous', name, seatNo: null, candidates, evidence };
  }

  snapshot() {
    return {
      seasonLabel: this.seasonLabel,
      seats: this.seatOrder.map((no) => ({ ...this.seatsByNo.get(no) })),
      aliases: [...this.aliasIndex.entries()].map(([name, seats]) => ({
        name,
        seatNos: [...seats].sort((a, b) => a - b),
      })),
    };
  }
}
