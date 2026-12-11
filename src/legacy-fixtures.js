import { mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mulberry32 } from './rng.js';
import { sha256Hex } from './binary.js';
import {
  encodeLegacyBookBegin,
  encodeLegacySeatHeader,
  encodeLegacyRename,
  encodeLegacyHandoff,
  encodeLegacyBookEnd,
  HANDOFF_STATUS,
} from './legacy-format.js';
import { SeasonRoster } from './roster.js';
import { MIGRATION_STATUS } from './migration.js';

export const LEGACY_FIXTURE_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'fixtures',
  'legacy',
);
export const LEGACY_BOOK_COUNT = 90;
export const SEAT_COUNT = 14;
export const CURRENT_SEASON = 2026;

// Current-season seats: canonical names, section, and the player now holding
// each seat (本季乐手).
const SEAT_DEFS = [
  { seatNo: 1, group: '弦乐组', partName: '第一小提琴', holderName: '林一梅' },
  { seatNo: 2, group: '弦乐组', partName: '第二小提琴', holderName: '沈伯涛' },
  { seatNo: 3, group: '弦乐组', partName: '中提琴', holderName: '苏婉清' },
  { seatNo: 4, group: '弦乐组', partName: '大提琴', holderName: '高振宇' },
  { seatNo: 5, group: '木管组', partName: '长笛', holderName: '叶知秋' },
  { seatNo: 6, group: '木管组', partName: '双簧管', holderName: '程立行' },
  { seatNo: 7, group: '木管组', partName: '单簧管', holderName: '陆问渠' },
  { seatNo: 8, group: '木管组', partName: '巴松管', holderName: '罗见深' },
  { seatNo: 9, group: '铜管组', partName: '小号', holderName: '韩观澜' },
  { seatNo: 10, group: '铜管组', partName: '圆号', holderName: '冯听雨' },
  { seatNo: 11, group: '铜管组', partName: '长号', holderName: '蒋南风' },
  { seatNo: 12, group: '打击乐组', partName: '定音鼓', holderName: '曹令仪' },
  { seatNo: 13, group: '键盘组', partName: '钢琴', holderName: '谢云舟', empty: false },
  { seatNo: 14, group: '键盘组', partName: '竖琴', holderName: null, empty: true },
];

// Explicit alias table. Deliberately includes aliases shared by several seats
// so ambiguous rows exist in the generated books.
const ALIASES = [
  ['一提', 1],
  ['一提琴', 1],
  ['二提', 2],
  ['中提', 3],
  ['大提', 4],
  ['提琴一组', 1],
  ['提琴一组', 2], // ambiguous: seats 1 and 2
  ['提琴', 1],
  ['提琴', 2],
  ['提琴', 3],
  ['提琴', 4], // ambiguous across the whole string section
  ['横笛', 5],
  ['oboe', 6],
  ['黑管', 7],
  ['巴松', 8],
  ['铜管小号', 9],
  ['法国号', 10],
  ['拉管', 11],
  ['timpani', 12],
  ['管乐', 5],
  ['管乐', 6],
  ['管乐', 7],
  ['管乐', 8],
  ['管乐', 9], // ambiguous across winds
];

// Cross-season renames: a name retired before this season, pointing at exactly
// one current seat.
const CROSS_SEASON_RENAMES = [
  ['洋号', 9],
  ['低音长号', 11],
  ['小军鼓', 12],
  ['钢片琴', 13],
  ['短笛', 5],
  ['英国管', 6],
  ['低音单簧管', 7],
  ['低音巴松管', 8],
  ['弱音圆号', 10],
];

// Historical holder name pool (CJK, multibyte so split-byte cuts matter).
const HOLDER_POOL = [
  '赵明诚', '钱若水', '孙无咎', '李长吉', '周邦彦', '吴文英', '郑思肖', '王半山',
  '冯延巳', '陈龙川', '褚遂良', '卫叔宝', '蒋竹山', '沈约', '韩退之', '杨盈川',
  '朱淑真', '秦少游', '许浑', '何景明', '吕本中', '施闰章', '张先', '孔尚任',
];

const AMBIGUOUS_NAMES = ['提琴', '提琴一组', '管乐'];
const UNKNOWN_NAME = '奚琴';

export function buildCurrentRoster() {
  const roster = new SeasonRoster({ seasonLabel: `${CURRENT_SEASON}季` });
  for (const s of SEAT_DEFS) {
    roster.addSeat({ seatNo: s.seatNo, group: s.group, partName: s.partName, holderName: s.holderName, empty: !!s.empty });
  }
  for (const [alias, seatNo] of ALIASES) roster.addAlias(alias, seatNo);
  for (const [oldName, seatNo] of CROSS_SEASON_RENAMES) roster.addCrossSeasonRename(oldName, seatNo);
  return roster;
}

// All names that resolve to exactly one current seat, with the seat they land
// on. Used to give old books a realistic spread of historical part names.
function uniqueNameTable(roster) {
  const out = [];
  for (const [name, seats] of roster.aliasIndex) {
    if (seats.size === 1) out.push({ name, seatNo: [...seats][0] });
  }
  return out;
}

// Build one deterministic old part-book plus the independent expectation table
// for its migration.
export function buildLegacyBookSpec(index, roster = buildCurrentRoster()) {
  if (!Number.isInteger(index) || index < 0 || index >= LEGACY_BOOK_COUNT) {
    throw new RangeError(`book index must be 0..${LEGACY_BOOK_COUNT - 1}`);
  }
  const seed = 0xb00c00 + index * 1000033;
  const rnd = mulberry32(seed);
  const bookId = `LB${String(index + 1).padStart(3, '0')}`;
  const seasonYear = 2000 + (index % 20);
  const totalMeasures = 120 + (index % 6) * 24;
  const uniqueNames = uniqueNameTable(roster);

  // Seat headers. Every book uses the same stable seat numbers as the current
  // season; names recorded are a mix of canonical and historical names. Two
  // deterministic seats carry names that reach the resolver as ambiguous or
  // unknown (timeline-consistent, so they are parked by alias resolution).
  const ambiguousName = AMBIGUOUS_NAMES[index % AMBIGUOUS_NAMES.length];
  const unknownName = UNKNOWN_NAME;
  const seatHeaders = [];
  const timelineAmbiguousSeats = new Set();
  const timelineUnknownSeats = new Set();
  for (const s of SEAT_DEFS) {
    if (s.empty && rnd() < 0.5) continue; // some old books never had the empty seat
    const historical = uniqueNames.filter((u) => u.seatNo === s.seatNo);
    const pick = historical[Math.floor(rnd() * historical.length)];
    let partName = pick.name;
    if (!s.empty && s.seatNo === 5 && index % 3 === 0) {
      partName = ambiguousName;
      timelineAmbiguousSeats.add(s.seatNo);
    } else if (!s.empty && s.seatNo === 7 && index % 4 === 0) {
      partName = unknownName;
      timelineUnknownSeats.add(s.seatNo);
    }
    seatHeaders.push({
      seatNo: s.seatNo,
      group: s.group,
      partName,
      validFromMeasure: 0,
      validToMeasure: totalMeasures,
      empty: !!s.empty,
    });
  }
  const presentSeats = new Set(seatHeaders.map((h) => h.seatNo));

  // Rename stream. Half the books carry a paired seat swap (1<->2) and the
  // rest carry single renames; every rename references a uniquely-resolving
  // historical name of that same seat.
  const renameCommands = [];
  let renameId = 0;
  const swapBeat = 32 + (index % 4) * 16;
  const hasSwap = index % 2 === 0 && presentSeats.has(1) && presentSeats.has(2);
  const swapId = `SW-${bookId}`;
  const namesOfSeat = (seatNo) => uniqueNames.filter((u) => u.seatNo === seatNo).map((u) => u.name);
  if (hasSwap) {
    const n1 = namesOfSeat(1);
    const n2 = namesOfSeat(2);
    renameCommands.push({
      renameId: ++renameId, measure: swapBeat, seatNo: 1,
      name: n2[Math.floor(rnd() * n2.length)], swapId, side: 0,
    });
    renameCommands.push({
      renameId: ++renameId, measure: swapBeat, seatNo: 2,
      name: n1[Math.floor(rnd() * n1.length)], swapId, side: 1,
    });
  }
  for (const h of seatHeaders) {
    if (h.empty) continue;
    if (hasSwap && (h.seatNo === 1 || h.seatNo === 2)) continue;
    if (timelineAmbiguousSeats.has(h.seatNo) || timelineUnknownSeats.has(h.seatNo)) continue;
    if (rnd() > 0.45) continue;
    const candidates = namesOfSeat(h.seatNo).filter((n) => n !== h.partName);
    if (!candidates.length) continue;
    const measure = 24 + Math.floor(rnd() * (totalMeasures - 48));
    if (hasSwap && measure === swapBeat) continue;
    renameCommands.push({
      renameId: ++renameId,
      measure,
      seatNo: h.seatNo,
      name: candidates[Math.floor(rnd() * candidates.length)],
      swapId: null,
      side: 0,
    });
  }

  // Handoff stream. Each present non-empty seat gets 1..3 handoffs whose
  // recorded part name matches the seat's rename timeline at that measure.
  const handoffs = [];
  const expected = [];
  let handoffId = 0;
  const nameAtMeasure = (header, measure) => {
    const cmds = renameCommands
      .filter((c) => c.seatNo === header.seatNo && c.measure <= measure)
      .sort((a, b) => a.measure - b.measure || a.renameId - b.renameId);
    return cmds.length ? cmds[cmds.length - 1].name : header.partName;
  };

  for (const header of seatHeaders) {
    const count = 1 + Math.floor(rnd() * 3);
    for (let k = 0; k < count; k++) {
      const measure = 8 + Math.floor(rnd() * (totalMeasures - 16));
      const span = 4 + Math.floor(rnd() * 12);
      const timelineName = nameAtMeasure(header, measure);
      const holderName = HOLDER_POOL[(index * 7 + header.seatNo * 13 + k * 5) % HOLDER_POOL.length];
      const firstPage = 1 + Math.floor(rnd() * 20);
      const handoff = {
        handoffId: ++handoffId,
        seatNo: header.seatNo,
        partName: timelineName,
        holderName,
        measure,
        firstMeasure: Math.max(1, measure - span),
        lastMeasure: Math.min(totalMeasures, measure + span),
        firstPage,
        lastPage: firstPage + Math.floor(rnd() * 8),
        status: HANDOFF_STATUS.ACTIVE,
        scoreId: `${bookId}-P${handoffId}`,
      };

      // Deterministic edge cases. For ambiguity/unknown-name injections the
      // timeline name is preserved in the expectation: the engine must reject
      // the recorded name against the rename timeline before alias lookup.
      const edge = (index + header.seatNo + k) % 29;
      let expectedStatus = MIGRATION_STATUS.ISSUED;
      let pendingReason = null;
      let targetSeatNo = null;
      let expectedTimelineName = timelineName;
      if (edge === 0 && !header.empty) {
        handoff.status = HANDOFF_STATUS.VOID;
        expectedStatus = MIGRATION_STATUS.VOID;
      } else if (edge === 1 && !header.empty) {
        handoff.partName = AMBIGUOUS_NAMES[index % AMBIGUOUS_NAMES.length];
        expectedStatus = MIGRATION_STATUS.PENDING;
        // If the injected alias happens to be this seat's timeline name the
        // record is internally consistent and reaches the resolver; otherwise
        // it fails the rename-timeline cross-check first.
        pendingReason =
          handoff.partName === timelineName ? 'ambiguous-alias' : 'part-name-mismatch';
      } else if (edge === 2 && !header.empty) {
        handoff.partName = UNKNOWN_NAME;
        expectedStatus = MIGRATION_STATUS.PENDING;
        pendingReason =
          handoff.partName === timelineName ? 'unknown-part' : 'part-name-mismatch';
      } else if (header.empty) {
        // The empty seat's own name still resolves uniquely, but the current
        // roster seat is empty -> hold instead of issuing.
        const resolution = roster.resolveName(timelineName);
        expectedStatus = MIGRATION_STATUS.PENDING;
        pendingReason = 'seat-empty';
        targetSeatNo = resolution.status === 'unique' ? resolution.seatNo : header.seatNo;
      } else if (timelineAmbiguousSeats.has(header.seatNo)) {
        expectedStatus = MIGRATION_STATUS.PENDING;
        pendingReason = 'ambiguous-alias';
      } else if (timelineUnknownSeats.has(header.seatNo)) {
        expectedStatus = MIGRATION_STATUS.PENDING;
        pendingReason = 'unknown-part';
      } else {
        const resolution = roster.resolveName(timelineName);
        if (resolution.status === 'unique') {
          targetSeatNo = resolution.seatNo;
          if (roster.getSeat(targetSeatNo).empty) {
            expectedStatus = MIGRATION_STATUS.PENDING;
            pendingReason = 'seat-empty';
          }
        } else {
          expectedStatus = MIGRATION_STATUS.PENDING;
          pendingReason = resolution.status === 'ambiguous' ? 'ambiguous-alias' : 'unknown-part';
        }
      }
      handoffs.push(handoff);
      expected.push({
        handoffId: handoff.handoffId,
        oldSeatNo: header.seatNo,
        timelinePartName: expectedTimelineName,
        recordedPartName: handoff.partName,
        measure: handoff.measure,
        firstMeasure: handoff.firstMeasure,
        lastMeasure: handoff.lastMeasure,
        firstPage: handoff.firstPage,
        lastPage: handoff.lastPage,
        holderName: handoff.holderName,
        expectedStatus,
        pendingReason,
        targetSeatNo,
        status: handoff.status,
      });
    }
  }

  // ---- encode ----
  const records = [encodeLegacyBookBegin({ bookId, seasonYear, seatCount: seatHeaders.length })];
  for (const h of seatHeaders) records.push(encodeLegacySeatHeader(h));
  const timeline = [
    ...renameCommands.map((c) => ({ measure: c.measure, tie: 0, encode: () => encodeLegacyRename(c) })),
    ...handoffs.map((h) => ({ measure: h.measure, tie: 1, encode: () => encodeLegacyHandoff(h) })),
  ];
  timeline.sort((a, b) => a.measure - b.measure || a.tie - b.tie);
  for (const ev of timeline) records.push(ev.encode());
  records.push(encodeLegacyBookEnd({ recordCount: records.length + 1 }));
  const bytes = Buffer.concat(records);

  // Breakpoints: every boundary inside a multibyte CJK sequence plus seeded
  // random cuts, so replay tests can force split-holder/part-name delivery.
  const cutSet = new Set();
  const raw = bytes;
  for (let i = 1; i < raw.length - 1; i++) {
    const isContinuation = (raw[i] & 0xc0) === 0x80;
    const startsMultibyte =
      (raw[i - 1] & 0xe0) === 0xc0 || (raw[i - 1] & 0xf0) === 0xe0 || (raw[i - 1] & 0xf8) === 0xf0;
    if (isContinuation && startsMultibyte) cutSet.add(i);
  }
  const brnd = mulberry32(seed ^ 0x77aa);
  for (let k = 0; k < 16; k++) cutSet.add(1 + Math.floor(brnd() * (raw.length - 2)));
  const breakpoints = [...cutSet].filter((b) => b > 0 && b < raw.length).sort((a, b) => a - b);

  const file = `legacy-${String(index + 1).padStart(3, '0')}.lpb`;
  const manifestEntry = {
    index,
    bookId,
    file,
    seasonYear,
    sha256: sha256Hex(bytes),
    bytes: bytes.length,
    totalMeasures,
    seatNos: seatHeaders.map((h) => h.seatNo),
    renameCount: renameCommands.length,
    swap: hasSwap ? { swapId, beat: swapBeat, seatA: 1, seatB: 2 } : null,
    handoffCount: handoffs.length,
    activeHandoffCount: handoffs.filter((h) => h.status === HANDOFF_STATUS.ACTIVE).length,
    voidHandoffCount: handoffs.filter((h) => h.status === HANDOFF_STATUS.VOID).length,
    expectedIssued: expected.filter((e) => e.expectedStatus === 'issued').length,
    expectedPending: expected.filter((e) => e.expectedStatus === 'pending').length,
    expectedVoid: expected.filter((e) => e.expectedStatus === 'void').length,
    breakpoints,
  };

  return { index, bookId, seasonYear, bytes, seatHeaders, renameCommands, handoffs, expected, breakpoints, manifestEntry };
}

function writeAtomic(path, data) {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, data);
  renameSync(tmp, path);
}

export function generateLegacyBooks(outDir = LEGACY_FIXTURE_DIR) {
  mkdirSync(outDir, { recursive: true });
  const roster = buildCurrentRoster();
  const entries = [];
  for (let i = 0; i < LEGACY_BOOK_COUNT; i++) {
    const spec = buildLegacyBookSpec(i, roster);
    writeAtomic(join(outDir, spec.manifestEntry.file), spec.bytes);
    entries.push(spec.manifestEntry);
  }
  const manifest = {
    format: 'legacy-partbook-v1',
    count: LEGACY_BOOK_COUNT,
    seasonLabel: `${CURRENT_SEASON}季`,
    roster: roster.snapshot(),
    books: entries,
  };
  writeAtomic(join(outDir, 'legacy-manifest.json'), JSON.stringify(manifest, null, 2));
  return { dir: outDir, manifest, roster };
}

export function loadLegacyManifest(dir = LEGACY_FIXTURE_DIR) {
  return JSON.parse(readFileSync(join(dir, 'legacy-manifest.json'), 'utf8'));
}
