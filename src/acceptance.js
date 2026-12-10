import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  FIXTURE_DIR,
  generateAllScores,
  loadFixtureDir,
  buildScoreSpec,
  deserializePacket,
} from './fixtures.js';
import { decodeWhole } from './window.js';
import { decodeChunks, replayAtSingleBreakpoint, replayAtBreakpoints, sameSchedule } from './replay.js';
import { replayPackets } from './pipeline.js';
import { runSwapInterleaveScenario } from './scenarios.js';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

const REPORT_DIR = join(import.meta.dirname, '..', 'reports');

function readScoreBytes(dir, file) {
  return readFileSync(join(dir, file));
}

export function runAcceptance({ dir = FIXTURE_DIR, regenerate = true, writeReport = true } = {}) {
  const startedAt = new Date();
  const t0 = performance.now();
  if (regenerate) generateAllScores(dir);
  const { manifest, packetsDoc } = loadFixtureDir(dir);

  const report = {
    format: 'etw-acceptance-v1',
    startedAt: startedAt.toISOString(),
    durationMs: 0,
    node: process.version,
    platform: `${process.platform}/${process.arch}`,
    scoreCount: manifest.scores.length,
    totals: {
      breakpoints: 0,
      breakpointPassed: 0,
      breakpointFailures: 0,
      byteAtATimeScores: 0,
      byteAtATimeFailures: 0,
      packetScores: 0,
      packetFailures: 0,
      scenarioScores: 0,
      scenarioFailures: 0,
      exportChecks: 0,
      exportFailures: 0,
    },
    scores: [],
    ok: false,
  };

  for (const entry of manifest.scores) {
    const bytes = readScoreBytes(dir, entry.file);
    const ref = decodeWhole(bytes, { scoreId: entry.id });
    const scoreReport = {
      id: entry.id,
      index: entry.index,
      file: entry.file,
      bytes: entry.bytes,
      tracks: entry.tracks.length,
      emptyTrackNos: entry.emptyTrackNos,
      renameCount: entry.renameSchedule.length,
      swapCount: entry.swaps.length,
      breakpoints: { total: entry.breakpoints.length, passed: 0, failures: [] },
      multiCut: { ok: false },
      byteAtATime: { ok: false },
      packetReplay: { ok: false, duplicates: 0, duplicateExpected: entry.backupCount, trackCount: 0 },
      exportChecks: [],
      swapScenario: null,
      scheduleMatchManifest: false,
    };

    // Reference list from the single whole-score decode must equal the
    // builder's manifest list (codec round-trip contract).
    scoreReport.scheduleMatchManifest = sameSchedule(ref.schedule, entry.renameSchedule);

    // 1) Each breakpoint, cut into two pieces and replayed independently.
    for (const b of entry.breakpoints) {
      const w = replayAtSingleBreakpoint(bytes, b, { scoreId: entry.id });
      report.totals.breakpoints++;
      if (sameSchedule(w.schedule, ref.schedule)) {
        scoreReport.breakpoints.passed++;
        report.totals.breakpointPassed++;
      } else {
        report.totals.breakpointFailures++;
        scoreReport.breakpoints.failures.push({
          breakpoint: b,
          expected: ref.schedule.map((e) => e.beat),
          actual: w.schedule.map((e) => e.beat),
        });
      }
    }

    // 2) Replay with ALL breakpoints as successive chunk boundaries.
    const multi = replayAtBreakpoints(bytes, entry.breakpoints, { scoreId: entry.id });
    scoreReport.multiCut.ok = sameSchedule(multi.schedule, ref.schedule);

    // 3) Ultimate fragmentation: one byte per feed.
    const byteW = decodeChunks((function* () {
      for (let i = 0; i < bytes.length; i++) yield bytes.subarray(i, i + 1);
    })(), { scoreId: entry.id });
    scoreReport.byteAtATime.ok = sameSchedule(byteW.schedule, ref.schedule);
    report.totals.byteAtATimeScores++;
    if (!scoreReport.byteAtATime.ok) report.totals.byteAtATimeFailures++;

    // 4) Packetized replay with adversarial packet boundaries + late backups.
    const pd = packetsDoc.scores[entry.id];
    const packets = [...pd.originals, ...pd.backups].map(deserializePacket);
    const pipe = replayPackets(packets, { scoreId: entry.id });
    const packetScheduleOk = sameSchedule(pipe.window.schedule, ref.schedule);
    const packetModelOk = JSON.stringify(pipe.window.snapshot().tracks.map(canonicalTrack)) ===
      JSON.stringify(ref.snapshot().tracks.map(canonicalTrack));
    scoreReport.packetReplay = {
      ok: packetScheduleOk && packetModelOk,
      scheduleOk: packetScheduleOk,
      modelOk: packetModelOk,
      duplicates: pipe.stats.duplicateShards,
      duplicateExpected: entry.backupCount,
      trackCount: pipe.window.trackOrder.length,
      records: pipe.stats.records,
    };
    report.totals.packetScores++;
    if (!scoreReport.packetReplay.ok || pipe.stats.duplicateShards !== entry.backupCount) {
      report.totals.packetFailures++;
    }

    // 5) Per-seat exported raw accompaniment vs independent reference hashes.
    const exports = pipe.window.exportAllAccompaniment();
    for (const [trackNoStr, expectedSha] of Object.entries(entry.expectedExportSha)) {
      const trackNo = Number(trackNoStr);
      const buf = exports.get(trackNo) ?? Buffer.alloc(0);
      const actualSha = sha256(buf);
      const ok = actualSha === expectedSha;
      report.totals.exportChecks++;
      if (!ok) report.totals.exportFailures++;
      scoreReport.exportChecks.push({ trackNo, ok, sha256: actualSha });
    }

    // 6) The half-arrived simultaneous swap scenario for this score.
    const spec = buildScoreSpec(entry.index);
    const scenario = runSwapInterleaveScenario(spec);
    scoreReport.swapScenario = {
      ok: scenario.ok,
      checks: scenario.checks.map((c) => ({ name: c.name, ok: c.ok, detail: c.detail })),
    };
    report.totals.scenarioScores++;
    if (!scenario.ok) report.totals.scenarioFailures++;

    report.scores.push(scoreReport);
  }

  report.durationMs = Math.round(performance.now() - t0);
  report.ok =
    report.totals.breakpointFailures === 0 &&
    report.totals.byteAtATimeFailures === 0 &&
    report.totals.packetFailures === 0 &&
    report.totals.scenarioFailures === 0 &&
    report.totals.exportFailures === 0 &&
    report.scores.every((s) => s.multiCut.ok && s.byteAtATime.ok && s.scheduleMatchManifest);

  if (writeReport) {
    mkdirSync(REPORT_DIR, { recursive: true });
    writeFileSync(join(REPORT_DIR, 'acceptance-report.json'), JSON.stringify(report, null, 2));
  }
  return report;
}

function canonicalTrack(t) {
  return {
    trackNo: t.trackNo,
    group: t.group,
    startBeat: t.startBeat,
    endBeat: t.endBeat,
    empty: t.empty,
    currentName: t.currentName,
    bindings: t.bindings.map((b) => [b.name, b.validFrom, b.validTo, b.renameId, b.swapId]),
    segments: t.segments.map((s) => [s.id, s.trackNo, s.startBeat, s.endBeat, s.confirmed, s.bindingId, s.nameAtRecording, s.audioB64]),
  };
}

export function formatAcceptanceSummary(report) {
  const lines = [];
  lines.push(`Acceptance: ${report.scoreCount} scores in ${report.durationMs} ms -> ${report.ok ? 'PASS' : 'FAIL'}`);
  const t = report.totals;
  lines.push(
    `  breakpoints: ${t.breakpointPassed}/${t.breakpoints} replay schedules match whole decode` +
      (t.breakpointFailures ? ` (${t.breakpointFailures} failures)` : ''),
  );
  lines.push(`  byte-at-a-time: ${t.byteAtATimeScores - t.byteAtATimeFailures}/${t.byteAtATimeScores}`);
  lines.push(`  packet replay + late backup dedup: ${t.packetScores - t.packetFailures}/${t.packetScores}`);
  lines.push(`  swap half-arrival scenarios: ${t.scenarioScores - t.scenarioFailures}/${t.scenarioScores}`);
  lines.push(`  seat export hashes: ${t.exportChecks - t.exportFailures}/${t.exportChecks}`);
  for (const s of report.scores) {
    const flag = s.breakpoints.failures.length === 0 && s.packetReplay.ok && s.swapScenario?.ok ? 'ok' : 'FAIL';
    lines.push(
      `  ${s.id} [${flag}] tracks=${s.tracks} empty=[${s.emptyTrackNos.join(',')}] renames=${s.renameCount} ` +
        `breaks=${s.breakpoints.passed}/${s.breakpoints.total} backupsDedup=${s.packetReplay.duplicates}/${s.packetReplay.duplicateExpected}`,
    );
    if (s.breakpoints.failures.length) {
      for (const f of s.breakpoints.failures.slice(0, 3)) lines.push(`      breakpoint ${f.breakpoint}: ${JSON.stringify(f.actual)} != ${JSON.stringify(f.expected)}`);
    }
    if (s.swapScenario && !s.swapScenario.ok) {
      for (const c of s.swapScenario.checks.filter((c) => !c.ok)) lines.push(`      scenario FAIL: ${c.name} ${JSON.stringify(c.detail)}`);
    }
  }
  return lines.join('\n');
}
