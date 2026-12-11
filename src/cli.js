#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { generateAllScores, FIXTURE_DIR, buildScoreSpec } from './fixtures.js';
import { runAcceptance, formatAcceptanceSummary } from './acceptance.js';
import { runBench, formatBenchSummary } from './bench.js';
import { decodeWhole } from './window.js';
import { runSwapInterleaveScenario } from './scenarios.js';
import {
  generateLegacyBooks,
  LEGACY_FIXTURE_DIR,
  LEGACY_BOOK_COUNT,
  buildCurrentRoster,
} from './legacy-fixtures.js';
import { decodeLegacyBookWhole } from './legacy-format.js';
import { MigrationEngine, MigrationLedger, MIGRATION_STATUS } from './migration.js';
import { reviewTable, reviewRowViewModel, summarizeMigration } from './review-view.js';
import { runMigrationAcceptance, formatMigrationSummary } from './migration-acceptance.js';
import { runMigrationBench, formatMigrationBenchSummary } from './migration-bench.js';

const HELP = `etw — ensemble track window with mid-stream part renaming

Usage:
  node src/cli.js generate [--out DIR]     Generate the 16 deterministic scores + packet plans
  node src/cli.js acceptance [--dir DIR]   Breakpoint replay + swap interleave + dedup acceptance
  node src/cli.js bench                    300k old-name lookup and dual-core throughput lines
  node src/cli.js decode <file.ens> [--json]
                                           One-pass decode; prints rename schedule and seats
  node src/cli.js window <file.ens> [--pin N]
                                           ASCII track window with stable seats and name timeline
  node src/cli.js lookup <file.ens> <old-name>
                                           Resolve an old part name to its pre-rename segment
  node src/cli.js scenario <index>         Run the half-arrived swap scenario for score index 0..15
  node src/cli.js legacy-generate [--out DIR]
                                           Generate ${LEGACY_BOOK_COUNT} deterministic old part books + roster
  node src/cli.js legacy-review <file.lpb> [--json]
                                           Side-by-side admin review without issuing
  node src/cli.js legacy-migrate <file.lpb> [--json]
                                           Migrate one old book through the idempotent ledger
  node src/cli.js legacy-acceptance        90-book fragmentation, correctness and idempotency gate
  node src/cli.js legacy-bench             Dual-core 150k-handoff load hard line (< 2.4s)
  node src/cli.js all                      generate + acceptance + bench
`;

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next != null && !next.startsWith('--')) {
        args.flags[key] = next;
        i++;
      } else {
        args.flags[key] = true;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

function displayWidth(s) {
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

function padWidth(s, width) {
  return String(s) + ' '.repeat(Math.max(0, width - displayWidth(s)));
}

function printWindow(bytes, { pin } = {}) {
  const w = decodeWhole(bytes);
  const lines = [];
  lines.push(`合奏轨道窗口 ${w.scoreId}  totalBeats=${w.totalBeats} ppq=${w.ppq}`);
  lines.push(
    `  ${padWidth('轨号', 2)} ${padWidth('组别', 8)} ${padWidth('起止拍', 11)} ${padWidth('空声部', 4)} ${padWidth('当前显示名', 12)} 改名轨迹`,
  );
  for (const no of w.trackOrder) {
    const t = w.getTrack(no);
    const pinned = pin != null && Number(pin) === no ? '★' : ' ';
    const span = `${t.startBeat}-${t.endBeat}`;
    const timeline = t.bindings
      .map((b) => `${b.name}@${b.validFrom}${b.validTo == null ? '' : `→退于${b.validTo}`}`)
      .join('  ');
    lines.push(
      `${pinned} ${padWidth(String(no), 2)} ${padWidth(t.group, 8)} ${padWidth(span, 11)} ${padWidth(t.empty ? '是' : '否', 4)} ${padWidth(t.currentName(), 12)} ${timeline}`,
    );
  }
  lines.push('');
  lines.push('改名生效清单（整段一次解完）:');
  for (const e of w.schedule) {
    lines.push(
      `  #${String(e.seq).padStart(2)} renameId=${e.renameId} beat=${String(e.beat).padStart(4)} seat=${e.trackNo} name=${e.name}${e.swapId ? ` swap=${e.swapId} side=${e.side}` : ''}`,
    );
  }
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    switch (cmd) {
      case 'generate': {
        const dir = args.flags.out ? join(process.cwd(), args.flags.out) : FIXTURE_DIR;
        const result = generateAllScores(dir);
        console.log(`Generated ${result.manifest.length} scores in ${dir}`);
        for (const e of result.manifest) {
          console.log(
            `  ${e.id} ${e.file} ${e.bytes}B tracks=${e.tracks.length} empty=[${e.emptyTrackNos}] renames=${e.renameSchedule.length} breakpoints=${e.breakpoints.length} packets=${e.packetCount} backups=${e.backupCount}`,
          );
        }
        break;
      }
      case 'acceptance': {
        const dir = args.flags.dir ? join(process.cwd(), args.flags.dir) : FIXTURE_DIR;
        const report = await runAcceptance({ dir, regenerate: args.flags['no-generate'] !== true });
        console.log(formatAcceptanceSummary(report));
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case 'bench': {
        const report = await runBench();
        console.log(formatBenchSummary(report));
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case 'decode': {
        const file = args._[1];
        if (!file) throw new Error('decode requires <file.ens>');
        const bytes = readFileSync(join(process.cwd(), file));
        const w = decodeWhole(bytes);
        if (args.flags.json) {
          console.log(JSON.stringify(w.snapshot(), null, 2));
        } else {
          console.log(printWindow(bytes));
        }
        break;
      }
      case 'window': {
        const file = args._[1];
        if (!file) throw new Error('window requires <file.ens>');
        const bytes = readFileSync(join(process.cwd(), file));
        console.log(printWindow(bytes, { pin: args.flags.pin }));
        break;
      }
      case 'lookup': {
        const file = args._[1];
        const name = args._[2];
        if (!file || !name) throw new Error('lookup requires <file.ens> <old-name>');
        const bytes = readFileSync(join(process.cwd(), file));
        const w = decodeWhole(bytes);
        const hit = w.lookupOldName(name);
        console.log(JSON.stringify(hit ? {
          name,
          entry: hit.entry,
          segment: hit.segment && { ...hit.segment, audio: hit.segment.audio.toString('base64') },
        } : { name, hit: null }, null, 2));
        if (!hit) process.exitCode = 2;
        break;
      }
      case 'scenario': {
        const idx = Number(args._[1] ?? 0);
        const spec = buildScoreSpec(idx);
        const result = runSwapInterleaveScenario(spec);
        for (const c of result.checks) console.log(`${c.ok ? 'PASS' : 'FAIL'}  ${c.name}${c.ok ? '' : `  ${JSON.stringify(c.detail)}`}`);
        console.log(`\nScenario ${spec.id}: ${result.ok ? 'PASS' : 'FAIL'}`);
        if (!result.ok) process.exitCode = 1;
        break;
      }
      case 'legacy-generate': {
        const dir = args.flags.out ? join(process.cwd(), args.flags.out) : LEGACY_FIXTURE_DIR;
        const result = generateLegacyBooks(dir);
        console.log(`Generated ${result.manifest.count} legacy books in ${dir}`);
        let issued = 0;
        let pending = 0;
        let voids = 0;
        for (const e of result.manifest.books) {
          issued += e.expectedIssued;
          pending += e.expectedPending;
          voids += e.expectedVoid;
        }
        console.log(`  expected: issued=${issued} pending=${pending} void=${voids}`);
        break;
      }
      case 'legacy-review':
      case 'legacy-migrate': {
        const file = args._[1];
        if (!file) throw new Error(`${cmd} requires <file.lpb>`);
        const bytes = readFileSync(join(process.cwd(), file));
        const book = decodeLegacyBookWhole(bytes);
        const roster = buildCurrentRoster();
        const engine = new MigrationEngine(roster, { ledger: new MigrationLedger() });
        if (cmd === 'legacy-review') {
          const rows = engine.reviewBook(book);
          if (args.flags.json) {
            console.log(JSON.stringify({ bookId: book.bookId, rows: rows.map(reviewRowViewModel) }, null, 2));
          } else {
            console.log(`旧分谱册 ${book.bookId}（${book.seasonYear} 年）并排核对：有效小节 / 当年席号 / 现领谱人`);
            console.log(reviewTable(rows));
            const pendingCount = rows.filter((r) => r.migrationStatus === MIGRATION_STATUS.PENDING).length;
            console.log(`\n待核 ${pendingCount} 条，未发放；作废 ${rows.filter((r) => r.migrationStatus === 'void').length} 条。`);
          }
        } else {
          const result = engine.migrateBook(book);
          if (args.flags.json) {
            console.log(JSON.stringify({
              summary: summarizeMigration(result),
              rows: result.rows.map(reviewRowViewModel),
              ledger: result.ledger,
            }, null, 2));
          } else {
            console.log(reviewTable(result.rows));
            console.log(`\n${JSON.stringify(summarizeMigration(result), null, 2)}`);
          }
        }
        break;
      }
      case 'legacy-acceptance': {
        const dir = args.flags.dir ? join(process.cwd(), args.flags.dir) : LEGACY_FIXTURE_DIR;
        const report = runMigrationAcceptance({ dir, regenerate: args.flags['no-generate'] !== true });
        console.log(formatMigrationSummary(report));
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case 'legacy-bench': {
        const report = await runMigrationBench();
        console.log(formatMigrationBenchSummary(report));
        if (!report.ok) process.exitCode = 1;
        break;
      }
      case 'all': {
        const gen = generateAllScores(FIXTURE_DIR);
        console.log(`Generated ${gen.manifest.length} scores`);
        const acc = await runAcceptance({ regenerate: false });
        console.log(formatAcceptanceSummary(acc));
        const bench = await runBench();
        console.log(formatBenchSummary(bench));
        if (!acc.ok || !bench.ok) process.exitCode = 1;
        break;
      }
      case 'help':
      case '--help':
      case '-h':
      case undefined:
        console.log(HELP);
        break;
      default:
        console.error(`Unknown command: ${cmd}\n\n${HELP}`);
        process.exitCode = 2;
    }
  } catch (err) {
    console.error(`ERROR: ${err?.stack || err.message || err}`);
    process.exitCode = 1;
  }
}

main();
