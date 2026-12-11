import {
  encodeLegacyBookBegin,
  encodeLegacySeatHeader,
  encodeLegacyRename,
  encodeLegacyHandoff,
  encodeLegacyBookEnd,
  HANDOFF_STATUS,
} from './legacy-format.js';
import { buildCurrentRoster } from './legacy-fixtures.js';

// Perf-only historical names, one per seat. Registered as strict 1:1 aliases
// by buildPerfRoster so a correct migration always returns each handoff to its
// original seat.
export const PERF_NAMES = ['perf一提', 'perf二提', 'perf中提', 'perf大提', 'perf长笛', 'perf双簧', 'perf单簧', 'perf巴松', 'perf小号', 'perf圆号', 'perf长号', 'perf定音', 'perf钢琴', 'perf竖琴'];
export const PERF_RENAMED = ['perf一提新', 'perf二提新', 'perf中提新', 'perf大提新', 'perf长笛新', 'perf双簧新', 'perf单簧新', 'perf巴松新', 'perf小号新', 'perf圆号新', 'perf长号新', 'perf定音新', 'perf钢琴新', 'perf竖琴新'];

// Roster for the throughput hard line: current seats plus the perf aliases.
export function buildPerfRoster() {
  const roster = buildCurrentRoster();
  PERF_NAMES.forEach((name, i) => roster.addAlias(name, i + 1, '性能旧册声部名'));
  PERF_RENAMED.forEach((name, i) => roster.addAlias(name, i + 1, '性能旧册更名'));
  return roster;
}

// A large legacy book dominated by handoff records. Used for the migration
// load hard line: dual-core must finish 150k handoff records in under 2.4s.
// Holder names are multibyte CJK strings so the streaming reassembler carries
// real split-character payloads when packetized. Every seat is non-empty with
// a uniquely resolving name, so every active handoff must return to its
// original seat.
export function buildMigrationPerfBook({ handoffCount = 150000, seatCount = 14 } = {}) {
  const totalMeasures = handoffCount;
  const records = [encodeLegacyBookBegin({ bookId: 'BIG-LPB', seasonYear: 1999, seatCount })];
  const groups = ['弦乐组', '木管组', '铜管组', '打击乐组', '键盘组'];
  const names = PERF_NAMES;
  const renamed = PERF_RENAMED;
  const holders = ['赵明诚', '钱若水', '孙无咎', '李长吉', '周邦彦', '吴文英', '郑思肖', '王半山'];
  for (let seatNo = 1; seatNo <= seatCount; seatNo++) {
    records.push(
      encodeLegacySeatHeader({
        seatNo,
        group: groups[(seatNo - 1) % groups.length],
        partName: names[seatNo - 1],
        validFromMeasure: 0,
        validToMeasure: totalMeasures,
        empty: false,
      }),
    );
  }
  // A rename stream alongside the handoff stream (small but present). The new
  // names are distinct per-seat aliases that still resolve uniquely.
  for (let seatNo = 1; seatNo <= Math.min(seatCount, 8); seatNo++) {
    records.push(
      encodeLegacyRename({
        renameId: seatNo,
        measure: Math.floor(totalMeasures / 2),
        seatNo,
        name: renamed[seatNo - 1],
        swapId: seatNo <= 2 ? 'SW-BIG' : null,
        side: seatNo % 2,
      }),
    );
  }
  // Handoffs before the rename beat use the header name; after it use the
  // renamed name, so both halves of the timeline are exercised at 150k scale.
  const renameBeat = Math.floor(totalMeasures / 2);
  for (let id = 1; id <= handoffCount; id++) {
    const seatNo = (id % seatCount) + 1;
    const measure = id % totalMeasures;
    const partName = measure >= renameBeat && seatNo <= 8 ? renamed[seatNo - 1] : names[seatNo - 1];
    records.push(
      encodeLegacyHandoff({
        handoffId: id,
        seatNo,
        partName,
        holderName: holders[id % holders.length],
        measure,
        firstMeasure: measure,
        lastMeasure: measure + 4,
        firstPage: (id % 30) + 1,
        lastPage: (id % 30) + 2,
        status: HANDOFF_STATUS.ACTIVE,
        scoreId: `BIG-P${id}`,
      }),
    );
  }
  records.push(encodeLegacyBookEnd({ recordCount: records.length + 1 }));
  return { bytes: Buffer.concat(records), handoffCount, seatCount, totalMeasures };
}
