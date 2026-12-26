/** Throwaway check, never merged: a published, signed RigReady updates itself to another signed release from a feed on this PC. */
import { execFile, spawn } from 'node:child_process';
import { createReadStream, existsSync, promises as fs, statSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { _electron, expect, test } from '@playwright/test';
import { isolatedEnv } from '../e2e/harness';

const run = promisify(execFile);
const from = process.env['FROM_VERSION']!;
const to = process.env['TO_VERSION']!;
const fromDir = process.env['FROM_DIR']!;
const toDir = process.env['TO_DIR']!;
const UNINSTALL = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';

async function displayVersion(): Promise<string | undefined> {
  const { stdout } = await run('reg', ['query', UNINSTALL, '/s', '/f', 'RigReady', '/d']).catch(
    () => ({ stdout: '' })
  );
  const key = /(HKEY_CURRENT_USER\\[^\r\n]+)/.exec(stdout)?.[1];
  if (!key) return undefined;
  const v = await run('reg', ['query', key, '/v', 'DisplayVersion']).catch(() => ({ stdout: '' }));
  return /DisplayVersion\s+REG_SZ\s+(\S+)/.exec(v.stdout)?.[1];
}

test(`signed ${from} updates to signed ${to}`, async () => {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const name = path.basename(decodeURIComponent((req.url ?? '').split('?')[0]!));
    requests.push(name);
    const file = path.join(toDir, name);
    if (!name || !existsSync(file)) return void res.writeHead(404).end();
    res.writeHead(200, { 'content-length': statSync(file).size });
    createReadStream(file).pipe(res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const feed = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'rigready-path-'));
  const dir = path.join(work, 'app');
  const exe = path.join(dir, 'RigReady.exe');
  const code = await new Promise<number>((resolve, reject) => {
    const c = spawn(path.join(fromDir, `RigReady-Setup-${from}.exe`), ['/S', `/D=${dir}`], {
      windowsVerbatimArguments: true,
      stdio: 'ignore',
    });
    c.on('error', reject);
    c.on('exit', (x) => resolve(x ?? -1));
  });
  expect(code).toBe(0);
  await expect.poll(displayVersion, { timeout: 60_000 }).toBe(from);

  const start = async () => {
    const env = await isolatedEnv({ RIGREADY_UPDATE_FEED: feed });
    const app = await _electron.launch({ executablePath: exe, args: [], env: env.env });
    const page = await app.firstWindow();
    await page.waitForLoadState('domcontentloaded');
    return { app, page, env };
  };
  await fs.mkdir('artifacts/update-path', { recursive: true });
  {
    const { app, page, env } = await start();
    expect(await app.evaluate(({ app: e }) => e.getVersion())).toBe(from);
    // The notice a [security] release shows on every screen, seen on the start screen.
    await page.waitForTimeout(25_000);
    await page.screenshot({ path: 'artifacts/update-path/1-start-screen.png' });
    console.log('  notice:', (await page.locator('body').innerText()).match(/[^\n]*security[^\n]*/gi));
    await page.getByTestId('mode-configure').click();
    await page.getByTestId('nav-settings').click();
    await expect(page.getByTestId('updates-section')).toHaveAttribute('data-phase', 'ready', {
      timeout: 240_000,
    });
    console.log('  status:', await page.getByTestId('update-status').innerText());
    await page.screenshot({ path: 'artifacts/update-path/2-downloaded.png' });
    const closed = new Promise<void>((r) => app.once('close', () => r()));
    await app.evaluate(({ app: e }) => e.quit()).catch(() => undefined);
    await closed;
    await expect.poll(displayVersion, { timeout: 240_000, intervals: [1000] }).toBe(to);
    const log = await fs.readFile(path.join(env.dataRoot, 'logs', 'rigready.log'), 'utf8');
    console.log(log.split('\n').filter((l) => /updat|signature/i.test(l)).join('\n'));
    expect(log).not.toContain('ERR_UPDATER_INVALID_SIGNATURE');
  }
  await new Promise((r) => setTimeout(r, 15_000));
  {
    const { app, page } = await start();
    expect(await app.evaluate(({ app: e }) => e.getVersion())).toBe(to);
    const versions = await app.evaluate(() => ({ ...process.versions }));
    console.log('  running:', to, 'electron', versions['electron'], 'node', versions['node'], 'v8', versions['v8']);
    await page.waitForTimeout(3000);
    await page.screenshot({ path: 'artifacts/update-path/3-updated.png' });
    await app.evaluate(({ app: e }) => e.quit()).catch(() => undefined);
  }
  expect(requests).toContain('latest.yml');
  server.close();
});
