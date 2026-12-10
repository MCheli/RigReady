import { promises as fs } from 'node:fs';
import path from 'node:path';
import * as yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { SIGNING_NAMES, SIGNING_SECRETS, SIGNING_VARIABLES } from '../../scripts/lib/signing';
import { repoRoot } from '../helpers';

/** How RigReady is built, checked and released: the workflows, the build scripts, the checklist. */

interface Step {
  name?: string;
  run?: string;
  uses?: string;
  if?: string;
  shell?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'continue-on-error'?: boolean;
}
interface Job {
  name?: string;
  'runs-on'?: string;
  needs?: string | string[];
  if?: string;
  /** A job that runs another workflow (the Release workflow runs CI's). */
  uses?: string;
  strategy?: { matrix?: Record<string, unknown[]> };
  steps?: Step[];
  'continue-on-error'?: boolean;
}
interface Workflow {
  on: Record<string, unknown>;
  jobs: Record<string, Job>;
}

const read = (...parts: string[]): Promise<string> =>
  fs.readFile(path.join(repoRoot, ...parts), 'utf8');
const workflow = async (name: string): Promise<Workflow> =>
  yaml.load(await read('.github', 'workflows', name)) as Workflow;
const runs = (steps: Step[] = []): string[] =>
  steps.flatMap((step) => (step.run ? [step.run] : []));
const needs = (job: Job): string[] =>
  job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs];

describe('continuous integration', () => {
  it('runs the checks, the scenario end-to-end tests and the packaged smoke on Windows, side by side, and none of them may fail quietly', async () => {
    const ci = await workflow('ci.yml');
    const commands = new Map<string, string[]>();
    for (const [name, job] of Object.entries(ci.jobs)) {
      // Everything that runs the code runs on Windows: the app, its native bindings and half
      // of its tests are Windows-only. (A job that only sums other jobs up runs anywhere.)
      if (runs(job.steps).some((command) => /\bpnpm\b/.test(command))) {
        expect(job['runs-on'], name).toBe('windows-latest');
      }
      expect(job['continue-on-error'], name).toBeUndefined();
      for (const step of job.steps ?? []) expect(step['continue-on-error'], name).toBeUndefined();
      commands.set(name, runs(job.steps));
    }
    const all = [...commands.values()].flat();
    // `pnpm run check` runs as its parts, the unit tests on several runners (gates.test.ts
    // holds CI to every part of the command, and to the coverage limits).
    for (const part of ['typecheck', 'lint', 'format:check', 'ledger:check']) {
      expect(all, part).toContain(`pnpm run ${part}`);
    }
    expect(all.some((command) => command.startsWith('pnpm run test:coverage:shard '))).toBe(true);
    expect(all).toContain('pnpm run test:coverage:merge');
    expect(all).toContain('pnpm run test:e2e');
    // The packaged smoke needs the sidecar's runtime first, and is a job of its own: when it fails, CI fails.
    const packaged = commands.get('packaged')!;
    expect(packaged.indexOf('pnpm run setup:python')).toBeGreaterThanOrEqual(0);
    expect(packaged.indexOf('pnpm run smoke:packaged')).toBeGreaterThan(
      packaged.indexOf('pnpm run setup:python')
    );
    // Nothing waits for the check: the jobs take the time of the longest, not the sum (the
    // check job, then the end-to-end suite after it, was 25 to 33 minutes). Only the check's
    // own jobs wait for one another: the coverage limits for the unit test shards, and the
    // job that sums them up for all of them.
    const own = ['check', ...needs(ci.jobs['check']!)];
    for (const [name, job] of Object.entries(ci.jobs)) {
      if (own.includes(name)) continue;
      for (const id of own) expect(needs(job), name).not.toContain(id);
    }
  });

  it('the scenario suite runs as shards on separate runners, and one check named "Scenario end-to-end" sums them up for the ruleset', async () => {
    const ci = await workflow('ci.yml');
    const [shardId, shards] = Object.entries(ci.jobs).find(([, job]) =>
      runs(job.steps).includes('pnpm run test:e2e')
    )!;
    // Shards: 238 flows on one runner took 16 to 18 minutes. As three jobs they took seven to
    // ten each, which made them the longest thing in a run once the unit tests were on several
    // runners too, so there are four. The Playwright config reads which part from E2E_SHARD;
    // the command is unchanged.
    const total = shards.strategy?.matrix?.['shard']?.length ?? 0;
    expect(total).toBeGreaterThanOrEqual(2);
    const run = shards.steps!.find((step) => step.run === 'pnpm run test:e2e')!;
    expect(run.env?.['E2E_SHARD']).toBe(`\${{ matrix.shard }}/${total}`);
    expect(shards.name).toContain('${{ matrix.shard }}');
    // The branch ruleset requires a check with exactly this name; it must report whatever
    // became of the shards (a cancelled shard is a failure, not a check that never came).
    const sum = Object.values(ci.jobs).find((job) => job.name === 'Scenario end-to-end')!;
    expect(sum, 'a job named "Scenario end-to-end"').toBeDefined();
    expect(needs(sum)).toEqual([shardId]);
    expect(sum.if).toBe('always()');
    const check = (sum.steps ?? [])
      .flatMap((step) => [step.run ?? '', ...Object.values(step.env ?? {})])
      .join('\n');
    expect(check).toContain(`needs.${shardId}.result`);
    expect(check).toMatch(/= success/);
  });

  it('`pnpm run check` is what the ledger says it is, and the packaged smoke builds what it tests', async () => {
    const pkg = JSON.parse(await read('package.json')) as { scripts: Record<string, string> };
    for (const part of ['typecheck', 'lint', 'format:check', 'test:coverage', 'ledger:check']) {
      expect(pkg.scripts['check']).toContain(`pnpm run ${part}`);
    }
    expect(pkg.scripts['smoke:packaged']).toMatch(/^pnpm run pack && playwright test/);
    expect(pkg.scripts['test:e2e']).toMatch(/^pnpm run build && playwright test/);
    // The installer smoke runs real installers: it is never part of the everyday check.
    expect(pkg.scripts['check']).not.toContain('installer');
    expect(pkg.scripts['smoke:installer']).toContain('scripts/build-test-installer.mjs');
  });
});

describe('releasing', () => {
  it('nothing publishes by itself: every build passes --publish never and the workflow only makes a draft', async () => {
    const pkg = JSON.parse(await read('package.json')) as {
      scripts: Record<string, string>;
      build: { publish: { provider: string; owner: string; repo: string }[] };
      repository: { url: string };
    };
    for (const [name, script] of Object.entries(pkg.scripts)) {
      if (script.includes('electron-builder')) expect(script, name).toContain('--publish never');
    }
    // The two scripts that run electron-builder themselves pass it as an argument.
    expect(pkg.scripts['dist']).toBe(
      'pnpm run build && node scripts/check-sidecar.mjs && tsx scripts/dist.ts'
    );
    for (const file of ['dist.ts', 'build-test-installer.mjs']) {
      expect(await read('scripts', file), file).toContain("'--publish', 'never'");
    }
    // The feed the installed app reads is this repository's releases.
    expect(pkg.build.publish).toHaveLength(1);
    const feed = pkg.build.publish[0]!;
    expect(feed.provider).toBe('github');
    expect(pkg.repository.url).toContain(`github.com/${feed.owner}/${feed.repo}`);
    const packagedFeed = yaml.load(await read('build', 'app-update.yml')) as Record<string, string>;
    expect(packagedFeed).toMatchObject({ provider: 'github', owner: feed.owner, repo: feed.repo });

    const release = await workflow('release.yml');
    // Checked, end-to-end tested and started as a package before the installer is built:
    // the tests are CI's own workflow, run as a job the build waits for, so a release is
    // tested by exactly what tests every pull request, and the jobs run side by side (the
    // one job that ran them one after the other took about 45 minutes).
    const tests = Object.entries(release.jobs).find(([, job]) => job.uses !== undefined)!;
    expect(tests[1].uses).toBe('./.github/workflows/ci.yml');
    expect((await workflow('ci.yml')).on).toHaveProperty('workflow_call');
    const build = release.jobs['release']!;
    expect(needs(build)).toContain(tests[0]);
    const steps = build.steps!;
    const commands = runs(steps);
    expect(commands.indexOf('pnpm run setup:python')).toBeGreaterThanOrEqual(0);
    expect(commands.indexOf('pnpm run setup:python')).toBeLessThan(
      commands.indexOf('pnpm run dist')
    );
    const upload = steps.find((step) => step.uses?.startsWith('softprops/action-gh-release'))!;
    expect(upload.with?.['draft']).toBe(true);
    // The installer, its block map and the update feed file: without latest.yml the updater
    // sees no release (electron-builder writes latest.yml for every version when the publish
    // provider is GitHub, betas included), and a file that is not there fails the step.
    const files = String(upload.with?.['files']);
    for (const file of ['release/*.exe', 'release/latest.yml', 'blockmap']) {
      expect(files).toContain(file);
    }
    expect(files).not.toContain('beta.yml');
    expect(upload.with?.['fail_on_unmatched_files']).toBe(true);
    // A beta tag (x.y.z-beta.n) is a GitHub pre-release; the stable channel never sees it.
    expect(upload.with?.['prerelease']).toBe("${{ contains(github.ref_name, '-') }}");
    // The description is the version's section of CHANGELOG.md, not GitHub's list of pull
    // requests. It is made in a job of its own that the tests wait for, with the tag check,
    // so that an undated changelog or a wrong tag fails in seconds and not after the tests;
    // and again in the build job, for the draft (a file does not travel between jobs).
    expect(upload.with?.['generate_release_notes']).toBeUndefined();
    expect(upload.with?.['body_path']).toBe('artifacts/release-notes.md');
    const isNotes = (command: string): boolean => command.includes('scripts/release-notes.mjs');
    const notes = commands.findIndex(isNotes);
    expect(notes).toBeGreaterThanOrEqual(0);
    expect(notes).toBeLessThan(steps.indexOf(upload));
    const prepare = Object.entries(release.jobs).find(([, job]) => runs(job.steps).some(isNotes))!;
    expect(prepare[0]).not.toBe('release');
    expect(needs(prepare[1])).toEqual([]);
    expect(needs(tests[1])).toEqual([prepare[0]]);
    expect(needs(build)).toContain(prepare[0]);
    const first = runs(prepare[1].steps);
    expect(first.some((command) => command.includes('does not match package.json version'))).toBe(
      true
    );
    expect(first.some((command) => /\bp?npm\b/.test(command))).toBe(false);
  });

  it('the release checklist records a smoke run on Windows 10 22H2 and Windows 11, and names every automated check', async () => {
    const doc = await read('docs', 'RELEASING.md');
    expect(doc).toMatch(/\| 11 \| +\|/);
    expect(doc).toMatch(/\| 10 22H2 \| +\|/);
    expect(doc).toContain(
      'Windows 10 22H2 (a second PC or a virtual machine; a standard user account'
    );
    for (const command of [
      'pnpm run check',
      'pnpm run test:e2e',
      'pnpm run rig:smoke',
      'pnpm run smoke:packaged',
      'pnpm run smoke:installer',
    ]) {
      expect(doc, command).toContain(command);
    }
    expect(doc).toContain('no UAC prompt');
  });
});

describe('code signing (PLAT-017)', () => {
  it('the repository builds unsigned: no Azure options, no publisher in the feed, and pack and the test installer never sign', async () => {
    const pkg = JSON.parse(await read('package.json')) as {
      scripts: Record<string, string>;
      build: Record<string, unknown> & {
        win: Record<string, unknown>;
        publish: Record<string, unknown>[];
      };
    };
    // What a PC, the packaged smoke and the installer smoke build and install is unsigned, so
    // the feed file they carry must name no publisher: with one, the installed app would
    // refuse every unsigned update (electron-updater, NsisUpdater.verifySignature).
    expect(pkg.build.win).not.toHaveProperty('azureSignOptions');
    expect(pkg.build).not.toHaveProperty('forceCodeSigning');
    expect(pkg.build.publish[0]).not.toHaveProperty('publisherName');
    const packagedFeed = yaml.load(await read('build', 'app-update.yml')) as Record<string, string>;
    expect(packagedFeed).not.toHaveProperty('publisherName');
    // Only the dist script reads the signing configuration; pack and the test installer spread
    // package.json's build as it is, whatever the environment holds.
    const dist = await read('scripts', 'dist.ts');
    expect(dist).toContain('signingFromEnv(process.env)');
    expect(dist).toContain('appUpdateProblem(');
    expect(pkg.scripts['pack']).toContain('electron-builder --dir --publish never');
    for (const text of [pkg.scripts['pack']!, await read('scripts', 'build-test-installer.mjs')]) {
      expect(text).not.toMatch(/RIGREADY_SIGN|AZURE_|azureSignOptions|signing/);
    }
  });

  it('the Release workflow hands the five variables and three secrets to the build step only, and verifies a signed build before the draft is made', async () => {
    const release = await workflow('release.yml');
    const steps = release.jobs['release']!.steps!;
    const build = steps.find((step) => step.name === 'Build installer')!;
    expect(build.run).toBe('pnpm run dist');
    const expectedEnv: Record<string, string> = {};
    for (const name of Object.values(SIGNING_VARIABLES)) expectedEnv[name] = `\${{ vars.${name} }}`;
    for (const name of SIGNING_SECRETS) expectedEnv[name] = `\${{ secrets.${name} }}`;
    expect(build.env).toEqual(expectedEnv);
    expect(Object.keys(expectedEnv)).toEqual([...SIGNING_NAMES]);
    for (const step of steps) {
      if (step === build) continue;
      for (const name of Object.keys(step.env ?? {})) expect(SIGNING_NAMES).not.toContain(name);
    }
    // Right after the build, only when a publisher is configured: electron-updater's own check
    // of an update, on the new installer with the publisher names the build put into the
    // package, which fails unless the full DN matches (scripts/lib/updateSignature.ts).
    const updateCheck = steps.find(
      (step) => step.name === 'Check the update signature as installed copies will'
    )!;
    expect(steps.indexOf(updateCheck)).toBe(steps.indexOf(build) + 1);
    expect(updateCheck.if).toBe(`vars.${SIGNING_VARIABLES.publisher} != ''`);
    expect(updateCheck.shell).toBe('pwsh');
    expect(updateCheck.env).toBeUndefined();
    expect(updateCheck.run).toContain(
      'pnpm exec tsx scripts/verify-update-signature.ts --installer "release/RigReady-Setup-$version.exe" --feed release/win-unpacked/resources/app-update.yml'
    );
    // Then verified by installing, only when a publisher is configured, and before the upload.
    const verify = steps.find((step) => step.name === 'Verify the signatures')!;
    expect(steps.indexOf(verify)).toBe(steps.indexOf(build) + 2);
    expect(verify.if).toBe(`vars.${SIGNING_VARIABLES.publisher} != ''`);
    expect(verify.shell).toBe('pwsh');
    expect(verify.env).toEqual({ PUBLISHER: `\${{ vars.${SIGNING_VARIABLES.publisher} }}` });
    expect(verify.run).toContain('./scripts/verify-signed-installer.ps1');
    expect(verify.run).toContain('-Publisher $env:PUBLISHER');
    const upload = steps.find((step) => step.uses?.startsWith('softprops/action-gh-release'))!;
    expect(steps.indexOf(upload)).toBeGreaterThan(steps.indexOf(verify));
    // The script checks what the installed app will check (a valid signature whose subject is
    // the publisher) on the installer, the installed program and the uninstaller, and runs the
    // same electron-updater check with the installed feed file; then it uninstalls.
    const script = await read('scripts', 'verify-signed-installer.ps1');
    for (const needed of [
      'verify /pa /v',
      'Get-AuthenticodeSignature',
      "-ne 'Valid'",
      "'RigReady.exe'",
      "'Uninstall RigReady.exe'",
      "'resources\\app-update.yml'",
      "$checkScript = Join-Path $PSScriptRoot 'verify-update-signature.ts'",
      '& pnpm exec tsx $checkScript --installer $installerPath --feed $feedFile',
      '-ArgumentList @(\'/S\', "/D=$installDir")',
      "-ArgumentList '/S'",
    ]) {
      expect(script, needed).toContain(needed);
    }
    // npm's npx.ps1 evaluated its arguments again from the line's text in its own scope, where
    // $PSScriptRoot is empty: an expression in an npx call's arguments broke the v2.0.0 release run.
    // A package manager's PowerShell shim can do the same, so pnpm gets plain values too.
    for (const line of script.split(/\r?\n/).filter((l) => /^\s*&?\s*(npx|pnpm)\b/.test(l))) {
      expect(line, 'pnpm exec gets plain values, not expressions').not.toMatch(/\(|\$PSScriptRoot/);
    }
  });
});
