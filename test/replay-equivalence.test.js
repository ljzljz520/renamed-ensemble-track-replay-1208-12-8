import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import {
  buildScoreSpec,
  SCORE_COUNT,
  FIXTURE_DIR,
  loadFixtureDir,
} from '../src/fixtures.js';
import { decodeWhole } from '../src/window.js';
import {
  replayAtSingleBreakpoint,
  replayAtBreakpoints,
  decodeChunks,
  sameSchedule,
  semanticEqual,
} from '../src/replay.js';
import { mulberry32 } from '../src/rng.js';

describe('breakpoint replay equivalence (16 scores)', () => {
  for (let i = 0; i < SCORE_COUNT; i++) {
    test(`S${String(i + 1).padStart(2, '0')}: every manifest breakpoint reproduces the whole-pass list`, () => {
      const spec = buildScoreSpec(i);
      const ref = decodeWhole(spec.bytes, { scoreId: spec.id });
      assert.ok(spec.breakpoints.length > 50);
      for (const b of spec.breakpoints) {
        const w = replayAtSingleBreakpoint(spec.bytes, b, { scoreId: spec.id });
        assert.ok(
          sameSchedule(w.schedule, ref.schedule),
          `breakpoint ${b} changed rename schedule for ${spec.id}`,
        );
        // The effective beat per command identity must be exactly identical.
        const refByid = new Map(ref.schedule.map((e) => [e.renameId, e]));
        for (const e of w.schedule) {
          assert.equal(e.beat, refByid.get(e.renameId).beat);
          assert.equal(e.trackNo, refByid.get(e.renameId).trackNo);
          assert.equal(e.name, refByid.get(e.renameId).name);
        }
      }
    });

    test(`S${String(i + 1).padStart(2, '0')}: all breakpoints as chunk boundaries + random cuts`, () => {
      const spec = buildScoreSpec(i);
      const ref = decodeWhole(spec.bytes, { scoreId: spec.id });

      const multi = replayAtBreakpoints(spec.bytes, spec.breakpoints, { scoreId: spec.id });
      assert.ok(sameSchedule(multi.schedule, ref.schedule));
      assert.ok(semanticEqual(multi.snapshot(), ref.snapshot()));

      const rnd = mulberry32(0xbadc0de + i);
      for (let round = 0; round < 24; round++) {
        const cuts = [];
        const nCuts = 1 + Math.floor(rnd() * 12);
        for (let k = 0; k < nCuts; k++) cuts.push(1 + Math.floor(rnd() * (spec.bytes.length - 2)));
        const w = replayAtBreakpoints(spec.bytes, cuts, { scoreId: spec.id });
        assert.ok(sameSchedule(w.schedule, ref.schedule), `random cut round ${round}`);
        assert.ok(semanticEqual(w.snapshot(), ref.snapshot()), `random model round ${round}`);
      }
    });
  }

  test('on-disk generated fixtures and manifest agree with in-memory specs', () => {
    assert.ok(existsSync(FIXTURE_DIR), 'run `npm run generate` first');
    const { manifest } = loadFixtureDir(FIXTURE_DIR);
    assert.equal(manifest.scores.length, 16);
    for (const entry of manifest.scores) {
      const bytes = readFileSync(`${FIXTURE_DIR}/${entry.file}`);
      assert.equal(bytes.length, entry.bytes);
      const w = decodeWhole(bytes, { scoreId: entry.id });
      assert.ok(sameSchedule(w.schedule, entry.renameSchedule));
      assert.ok(entry.emptyTrackNos.length >= 1, `${entry.id} must contain an empty part`);
      for (const no of entry.emptyTrackNos) assert.equal(w.getTrack(no).empty, true);
    }
  });

  test('chunking into 3-byte pieces also converges', () => {
    const spec = buildScoreSpec(7);
    const ref = decodeWhole(spec.bytes, { scoreId: spec.id });
    const chunks = [];
    for (let i = 0; i < spec.bytes.length; i += 3) chunks.push(spec.bytes.subarray(i, i + 3));
    const w = decodeChunks(chunks, { scoreId: spec.id });
    assert.ok(sameSchedule(w.schedule, ref.schedule));
    assert.ok(semanticEqual(w.snapshot(), ref.snapshot()));
  });
});
