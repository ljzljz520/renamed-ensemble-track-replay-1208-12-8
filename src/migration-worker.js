import { parentPort } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { decodeLegacyChunks } from './legacy-format.js';
import { SeasonRoster } from './roster.js';
import { MigrationEngine, MigrationLedger } from './migration.js';

function rosterFromSnapshot(snapshot) {
  const roster = new SeasonRoster({ seasonLabel: snapshot.seasonLabel });
  for (const s of snapshot.seats) {
    roster.addSeat({ seatNo: s.seatNo, group: s.group, partName: s.partName, holderName: s.holderName, empty: s.empty });
  }
  // The compact alias snapshot stores every indexed name (canonical, explicit
  // alias and cross-season rename) with its seats; re-add non-canonical names
  // through the alias path so resolution is identical to the builder roster.
  const canonical = new Set(snapshot.seats.map((s) => s.partName));
  for (const a of snapshot.aliases) {
    if (canonical.has(a.name)) continue;
    for (const seatNo of a.seatNos) roster.addAlias(a.name, seatNo);
  }
  return roster;
}

// Migration data-plane worker: incremental legacy parse over transferred
// chunks then full idempotent migration. Chunk boundaries may split a CJK
// holder/part name; the TLV reassembler keeps them intact semantically.
parentPort.on('message', (msg) => {
  if (!msg || msg.type !== 'migrate-book') return;
  const chunks = msg.chunks.map((c) => Buffer.from(c));
  const roster = rosterFromSnapshot(msg.roster);
  const ledger = new MigrationLedger();
  const engine = new MigrationEngine(roster, { ledger });
  const t0 = performance.now();
  const book = decodeLegacyChunks(chunks);
  const parsedMs = performance.now() - t0;
  const result = engine.migrateBook(book);
  const totalMs = performance.now() - t0;
  parentPort.postMessage({
    type: 'result',
    id: msg.id,
    bookId: book.bookId,
    parsedMs,
    totalMs,
    handoffs: book.stats.handoffs,
    renames: book.stats.renames,
    seats: book.seatOrder.length,
    issued: result.issued.length,
    parked: result.parked.length,
    duplicates: result.duplicates.length,
    ledgerIssueCount: ledger.issueCount,
  });
});
