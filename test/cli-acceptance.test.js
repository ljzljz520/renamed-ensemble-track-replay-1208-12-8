import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateAllScores, FIXTURE_DIR } from '../src/fixtures.js';
import { sha256Hex } from '../src/binary.js';

const ROOT = join(fileURLToPath(import.meta.url), '..', '..');
const CLI = join(ROOT, 'src', 'cli.js');

function runCli(args, { timeout = 180000 } = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: ROOT, encoding: 'utf8', timeout });
}

describe('CLI acceptance gate', () => {
  test('`node src/cli.js acceptance` exits 0 and writes a passing report', () => {
    const r = runCli(['acceptance']);
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const reportPath = join(ROOT, 'reports', 'acceptance-report.json');
    assert.ok(existsSync(reportPath));
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.scoreCount, 16);
    assert.equal(report.totals.breakpointFailures, 0);
    assert.equal(report.totals.scenarioFailures, 0);
    assert.equal(report.totals.packetFailures, 0);
    assert.equal(report.totals.exportFailures, 0);
    assert.ok(report.totals.breakpointPassed >= 6000);
  });

  test('`cli scenario 0` runs the half-swap scenario and passes', () => {
    const r = runCli(['scenario', '0']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /Scenario S01: PASS/);
    assert.match(r.stdout, /half-arrival pause reached/);
  });

  test('`cli lookup` resolves an old string name to the pre-rename seat segment', () => {
    const r = runCli(['lookup', 'fixtures/scores/score-01.ens', '第一小提琴']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const jsonStart = r.stdout.indexOf('{');
    const hit = JSON.parse(r.stdout.slice(jsonStart));
    assert.equal(hit.entry.trackNo, 1);
    assert.ok(hit.segment.startBeat < 48);
  });

  test('`cli window` prints stable seats and the rename timeline', () => {
    const r = runCli(['window', 'fixtures/scores/score-01.ens', '--pin', '1']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /合奏轨道窗口 S01/);
    assert.match(r.stdout, /★/);
    assert.match(r.stdout, /第一小提琴@0/);
    assert.match(r.stdout, /第二小提琴@48/);
  });

  test('generation is deterministic: temp regeneration matches committed fixtures', () => {
    const dir = mkdtempSync(join(tmpdir(), 'etw-gen-'));
    const result = generateAllScores(dir);
    assert.equal(result.manifest.length, 16);
    for (const entry of result.manifest) {
      const a = readFileSync(join(dir, entry.file));
      const b = readFileSync(join(FIXTURE_DIR, entry.file));
      assert.equal(sha256Hex(a), entry.sha256);
      assert.equal(sha256Hex(b), entry.sha256);
    }
    assert.ok(readdirSync(dir).includes('manifest.json'));
    assert.ok(readdirSync(dir).includes('packets.json'));
  });

  test('`cli legacy-acceptance` exits 0 and writes a passing report', () => {
    const r = runCli(['legacy-acceptance']);
    assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const reportPath = join(ROOT, 'reports', 'migration-acceptance-report.json');
    assert.ok(existsSync(reportPath));
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    assert.equal(report.ok, true);
    assert.equal(report.bookCount, 90);
    assert.equal(report.totals.issuedSecondPass, 0);
    assert.equal(report.totals.fragmentationFailures, 0);
    assert.equal(report.totals.idempotencyFailures, 0);
  });

  test('`cli legacy-review` shows the side-by-side table and holds ambiguous rows', () => {
    const r = runCli(['legacy-review', 'fixtures/legacy/legacy-001.lpb']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /旧分谱册 LB001/);
    assert.match(r.stdout, /现领谱人/);
    assert.match(r.stdout, /待核/);
  });

  test('`cli legacy-migrate --json` returns summary and ledger totals', () => {
    const r = runCli(['legacy-migrate', 'fixtures/legacy/legacy-002.lpb', '--json']);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    const parsed = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
    assert.ok(parsed.summary.totalRows > 0);
    assert.equal(parsed.ledger.issueCount, parsed.summary.newlyIssued);
  });

  test('`cli legacy-bench` meets the dual-core 150k deadline', () => {
    const r = runCli(['legacy-bench'], { timeout: 120000 });
    assert.equal(r.status, 0, r.stderr || r.stdout);
    assert.match(r.stdout, /Legacy migration bench: PASS/);
  });
});
