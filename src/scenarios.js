import { createHash } from 'node:crypto';
import { IngestionPipeline } from './pipeline.js';

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// Drives the exact hazard from the acceptance brief:
//  - two string seats swap names at one beat via two linked commands;
//  - the second command is still half inside the reassembly carry when an
//    old-name lookup fetches confirmed string tones;
//  - reception continues, late backup shards arrive;
//  - seats, history lookup and exported accompaniment must stay correct and
//    no duplicate track may appear.
export function runSwapInterleaveScenario(spec) {
  const checks = [];
  const check = (name, ok, detail = null) => checks.push({ name, ok: !!ok, detail });

  const swap = spec.swaps[0];
  const pipe = new IngestionPipeline({ window: { scoreId: spec.id } });

  let pause = null;
  for (let i = 0; i < spec.packets.length; i++) {
    pipe.feedPacket(spec.packets[i]);
    const ids = new Set(pipe.window.schedule.map((e) => e.renameId));
    if (!pause && ids.has(swap.renameIdA) && !ids.has(swap.renameIdB)) {
      const lookup = pipe.window.lookupOldName(swap.nameABefore);
      const viewA = pipe.window.pin(swap.seatA);
      const viewB = pipe.window.pin(swap.seatB);
      const confirmed = viewA.confirmedSegments();
      const exportA = viewA.exportAccompaniment();
      pause = {
        packetIndex: i,
        lookup,
        lookupSegmentId: lookup?.segment?.id ?? null,
        lookupTrackNo: lookup?.entry?.trackNo ?? null,
        lookupRenameBeat: lookup?.entry?.renameBeat ?? null,
        segmentStartBeat: lookup?.segment?.startBeat ?? null,
        segmentEndBeat: lookup?.segment?.endBeat ?? null,
        segmentConfirmed: lookup?.segment?.confirmed ?? false,
        confirmedCount: confirmed.length,
        exportASha: sha256(exportA),
        exportABytes: exportA.length,
        nameAtA: viewA.displayName,
        nameAtB: viewB.displayName,
        scheduleIds: [...ids],
        pendingRecordBytes: pipe.parser.pendingBytes,
      };
      break;
    }
  }

  check('half-arrival pause reached after command A before command B', pause !== null, {
    packetIndex: pause?.packetIndex,
    scheduleIds: pause?.scheduleIds,
    pendingRecordBytes: pause?.pendingRecordBytes,
  });

  if (pause) {
    check(
      'old-name lookup at the half state pins the original seat A',
      pause.lookupTrackNo === swap.seatA,
      { expected: swap.seatA, actual: pause.lookupTrackNo },
    );
    check(
      'located segment is the confirmed pre-rename string segment',
      pause.segmentConfirmed === true &&
        pause.segmentEndBeat <= swap.beat &&
        pause.segmentStartBeat < swap.beat,
      { startBeat: pause.segmentStartBeat, endBeat: pause.segmentEndBeat, beat: swap.beat },
    );
    check('seat A already carries the post-swap display name from command A', pause.nameAtA === swap.nameAAfter, {
      actual: pause.nameAtA,
      expected: swap.nameAAfter,
    });
    check('seat B still carries its original name while command B is half', pause.nameAtB === swap.nameBBefore, {
      actual: pause.nameAtB,
      expected: swap.nameBBefore,
    });
    const expectedPre = spec.expectedPreSwapExport[swap.seatA];
    check(
      'confirmed tones fetched at the pause belong to seat A pre-swap bytes',
      pause.exportASha === sha256(expectedPre) && pause.exportABytes === expectedPre.length,
      { actualSha: pause.exportASha, expectedSha: sha256(expectedPre) },
    );
    check('seat A has confirmed string segments available at the pause', pause.confirmedCount > 0, {
      count: pause.confirmedCount,
    });

    // Continue reception from the next packet (command B remainder and all
    // later timeline records).
    for (let j = pause.packetIndex + 1; j < spec.packets.length; j++) {
      pipe.feedPacket(spec.packets[j]);
    }
  } else {
    // Still feed everything so later checks can run.
    for (let i = 0; i < spec.packets.length; i++) pipe.feedPacket(spec.packets[i]);
  }

  let duplicateBackups = 0;
  for (const backup of spec.backups) {
    const result = pipe.feedPacket(backup);
    if (!result.accepted) duplicateBackups++;
  }
  pipe.finish();

  const w = pipe.window;
  check(
    'every late backup shard is deduped',
    duplicateBackups === spec.backups.length && pipe.stats.duplicateShards === spec.backups.length,
    { fed: spec.backups.length, rejected: duplicateBackups, registryDuplicates: pipe.stats.duplicateShards },
  );
  check('late backup shards did not create an extra track', w.tracksByNo.size === spec.tracks.length, {
    tracks: w.tracksByNo.size,
    expected: spec.tracks.length,
    order: w.trackOrder,
  });
  check(
    'independent track indices match the whole-read reference table',
    JSON.stringify(w.trackOrder) === JSON.stringify(spec.tracks.map((t) => t.trackNo)),
    { order: w.trackOrder },
  );

  const seatA = w.getTrack(swap.seatA);
  const seatB = w.getTrack(swap.seatB);
  check('after continuation seat A shows the swapped name', seatA?.currentName() === swap.nameAAfter, {
    actual: seatA?.currentName(),
    expected: swap.nameAAfter,
  });
  check('after continuation seat B shows the swapped name', seatB?.currentName() === swap.nameBAfter, {
    actual: seatB?.currentName(),
    expected: swap.nameBAfter,
  });

  check(
    'rename schedule is identical to the whole-piece manifest list',
    JSON.stringify(w.schedule) === JSON.stringify(spec.expectedSchedule),
    { actual: w.schedule, expected: spec.expectedSchedule },
  );

  const exports = w.exportAllAccompaniment();
  const exportResults = [];
  let exportsOk = true;
  for (const t of spec.tracks) {
    const buf = exports.get(t.trackNo) ?? Buffer.alloc(0);
    const hash = sha256(buf);
    const ok = hash === spec.expectedExportSha[t.trackNo];
    if (!ok) exportsOk = false;
    exportResults.push({ trackNo: t.trackNo, ok, bytes: buf.length, sha256: hash });
  }
  check('exported raw accompaniment maps to the correct seats', exportsOk, exportResults);

  const afterLookup = w.lookupOldName(swap.nameABefore);
  check(
    'post-swap old-name lookup still returns the original seat A segment',
    afterLookup?.entry?.trackNo === swap.seatA &&
      afterLookup?.segment?.id === pause?.lookupSegmentId,
    {
      trackNo: afterLookup?.entry?.trackNo,
      segmentId: afterLookup?.segment?.id,
      pauseSegmentId: pause?.lookupSegmentId,
    },
  );
  const otherOld = w.lookupOldName(swap.nameBBefore);
  check(
    'the other old name resolves to seat B history',
    otherOld?.entry?.trackNo === swap.seatB,
    { actual: otherOld?.entry?.trackNo, expected: swap.seatB },
  );

  return {
    ok: checks.every((c) => c.ok),
    checks,
    pause,
    stats: pipe.stats,
    exportResults,
  };
}
