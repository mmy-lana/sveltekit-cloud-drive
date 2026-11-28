/**
 * BATCH-02 browser battery — the surfaces that only a real DOM can prove.
 *
 * Complements `verify-battery.ts` (the logic battery) with four checks that
 * need Chromium:
 *
 *   1. Demo Mode engages on a cold boot with no backend (BUG-001 stays fixed).
 *   2. An XSS filename is inert DATA: stored verbatim, rendered as text, and
 *      never parsed as markup.
 *   3. A path-traversal name is refused at the UI write surface.
 *   4. Folder deep links carry unguessable ids (/folder/[A-Za-z0-9_-]{20}).
 *   5. Demo Mode persistence survives a reload (real IndexedDB).
 *
 * Playwright policy: system Chrome at an explicit `executablePath`, launched
 * with `--no-sandbox`. Everything this script creates lives under /tmp and is
 * deleted before it exits — no downloads, no files outside /tmp.
 *
 * Run with:  pnpm run verify:browser
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Page } from 'playwright-core';

const CHROME_EXECUTABLE = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PORT = 4319;
const BASE = `http://127.0.0.1:${PORT}`;
const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ARTIFACTS = mkdtempSync(join(tmpdir(), 'scd-battery-'));

let passed = 0;
let failed = 0;

function check(label: string, condition: boolean, detail = ''): void {
  if (condition) {
    passed += 1;
    console.log(`  PASS ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startDevServer(): Promise<ChildProcess> {
  const viteBin = join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const server = spawn(
    process.execPath,
    [viteBin, 'dev', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'],
    { cwd: PROJECT_ROOT, stdio: 'ignore' }
  );

  for (let attempt = 0; attempt < 150; attempt += 1) {
    try {
      const response = await fetch(BASE);
      if (response.ok) return server;
    } catch {
      // Not up yet.
    }
    await sleep(200);
  }
  server.kill('SIGTERM');
  throw new Error(`vite dev did not answer on ${BASE}`);
}

async function createFolder(page: Page, name: string): Promise<void> {
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const input = page.getByPlaceholder('Untitled folder');
  await input.waitFor();
  await input.fill(name);
  await page.getByRole('button', { name: 'Create', exact: true }).click();
}

async function run(context: BrowserContext): Promise<void> {
  const page = await context.newPage();

  // Canary for script execution: any script that runs through a filename will
  // trip this before it can do anything else.
  await page.addInitScript(() => {
    (window as unknown as { __xss: number }).__xss = 0;
    window.alert = () => {
      (window as unknown as { __xss: number }).__xss = 1;
    };
  });

  await page.goto(BASE);

  // -- 1. Demo Mode engages without a backend (BUG-001 regression) ----------
  await page.getByText('Demo Mode').first().waitFor({ timeout: 25_000 });
  check('BOOT demo mode engages on a cold start without a backend', true);
  await page.getByText('Welcome to Cloud Drive', { exact: true }).first().waitFor({ timeout: 15_000 });
  check('BOOT seeded demo drive is listed', true);

  // -- 2. XSS filename is inert --------------------------------------------
  const xssName = '<IMG src=x onerror=window.__xss=1>.PNG';
  await createFolder(page, xssName);
  await page.getByText(xssName, { exact: true }).first().waitFor({ timeout: 10_000 });
  check('XSS filename is accepted and listed verbatim', true);

  const xssState = await page.evaluate(() => ({
    fired: (window as unknown as { __xss: number }).__xss,
    injectedElement: document.querySelector('img[src="x"]') !== null,
    presentAsText: document.body.textContent?.includes('<IMG src=x onerror=window.__xss=1>.PNG') ?? false
  }));
  check('XSS filename never executed (canary intact)', xssState.fired === 0, `canary=${xssState.fired}`);
  check('XSS filename injected no element', !xssState.injectedElement);
  check('XSS filename is rendered as plain text', xssState.presentAsText);

  // -- 3. Path-traversal name is refused ------------------------------------
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  const input = page.getByPlaceholder('Untitled folder');
  await input.waitFor();
  await input.fill('../../escape');
  await page.getByText('Names cannot contain').first().waitFor({ timeout: 5_000 });
  check('TRAVERSAL name is refused with the path-separator message', true);
  const createDisabled = await page.getByRole('button', { name: 'Create', exact: true }).isDisabled();
  check('TRAVERSAL submit stays disabled', createDisabled);
  await page.keyboard.press('Escape');
  const escapeRows = await page.getByText('../../escape', { exact: true }).count();
  check('TRAVERSAL no item was created', escapeRows === 0, `rows=${escapeRows}`);

  // -- 4. Share-token id shape ----------------------------------------------
  await page.getByText('Welcome to Cloud Drive', { exact: true }).first().dblclick();
  await page.waitForURL(/\/folder\/[A-Za-z0-9_-]{20}(?:\?.*)?$/, { timeout: 10_000 });
  const folderUrl = page.url();
  check('SHARE folder deep link matches the 20-char id contract', /\/folder\/[A-Za-z0-9_-]{20}$/.test(folderUrl), folderUrl);
  await page.getByText('Read me first.md', { exact: true }).first().waitFor({ timeout: 10_000 });
  check('SHARE deep link opens the folder contents', true);

  const shared = await context.newPage();
  await shared.goto(folderUrl);
  await shared.getByText('Read me first.md', { exact: true }).first().waitFor({ timeout: 15_000 });
  check('SHARE link opened in a fresh page renders the same folder', true);
  await shared.close();

  // -- 5. Persistence across a reload (real IndexedDB) ----------------------
  await page.goto(BASE);
  const canaryName = `persist-canary-${Date.now().toString(36)}`;
  await createFolder(page, canaryName);
  await page.getByText(canaryName, { exact: true }).first().waitFor({ timeout: 10_000 });

  await page.reload();
  await page.getByText('Demo Mode').first().waitFor({ timeout: 25_000 });
  await page.getByText(canaryName, { exact: true }).first().waitFor({ timeout: 15_000 });
  check('PERSIST user-created folder survives a reload (IndexedDB)', true);

  await page.close();
}

async function main(): Promise<void> {
  console.log(`Artifacts: ${ARTIFACTS} (deleted on exit)`);
  let server: ChildProcess | null = null;
  let context: BrowserContext | null = null;
  try {
    server = await startDevServer();
    check('SERVER vite dev answered', true);

    context = await chromium.launchPersistentContext(join(ARTIFACTS, 'profile'), {
      executablePath: CHROME_EXECUTABLE,
      headless: true,
      args: ['--no-sandbox', '--disable-dev-shm-usage']
    });
    check('BROWSER Chrome launched at explicit executablePath with --no-sandbox', true);

    await run(context);
  } finally {
    await context?.close().catch(() => undefined);
    server?.kill('SIGTERM');
    rmSync(ARTIFACTS, { recursive: true, force: true });
  }

  console.log(`\nBROWSER BATTERY RESULT: ${passed} passed, ${failed} failed`);
  if (failed > 0) {
    throw new Error(`browser battery failed: ${failed} check(s) red`);
  }
}

await main();
