/**
 * BATCH-04 — the responsive viewport matrix against the production bundle.
 *
 * Serves `build` output via `vite preview` (with the Firebase emulator suite
 * up and `PUBLIC_USE_FIREBASE_EMULATOR=true` so the browser drives the real
 * backend) and measures each viewport class of AUDIT_PROTOCOL §7.3 — 320,
 * 375, 430, 768, 1366, 1440, 1920 — plus intermediate widths around the
 * plan.md breakpoint rows (360, 390, 1024).
 *
 * Per viewport and route it asserts the facts only a browser can answer:
 * no horizontal overflow, the plan's navigation tier for the width (bottom
 * bar / 64px icon rail / 256px labelled sidebar), 44px touch targets, an
 * accessible name on every focusable control, an `h1`, and a clean console.
 * Once per run: favicon resolves, meta description and title are present.
 *
 * Playwright policy (BATCH-04): the Chromium headless shell under
 * /tmp/pw-browsers via an explicit `executablePath`, launched with
 * `--no-sandbox`. All artifacts land under /tmp; the browser tree is deleted
 * when the batch ends.
 *
 * Run with:  pnpm run audit:matrix
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const PROJECT_ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = 4181;
const BASE = `http://localhost:${PORT}`;
const ARTIFACTS = '/tmp/audit-scd';
const BROWSERS_ROOT = '/tmp/pw-browsers';

let passed = 0;
let failed = 0;
const results = [];

function check(viewport, label, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  PASS  ${label}`);
  } else {
    failed += 1;
    console.log(`  FAIL  ${label}${detail === '' ? '' : ` — ${detail}`}`);
  }
  results.push({ viewport, label, pass: condition, detail });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The headless shell Playwright downloaded under /tmp/pw-browsers. */
function resolveShell() {
  const fromEnv = process.env.PW_EXECUTABLE_PATH;
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const queue = [BROWSERS_ROOT];
  while (queue.length > 0) {
    const dir = queue.pop();
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stats = statSync(full);
      if (stats.isDirectory()) queue.push(full);
      else if (entry === 'chrome-headless-shell' || entry === 'headless_shell') return full;
    }
  }
  throw new Error(`No chrome-headless-shell found under ${BROWSERS_ROOT}`);
}

async function startPreview() {
  const viteBin = join(PROJECT_ROOT, 'node_modules', 'vite', 'bin', 'vite.js');
  const server = spawn(
    process.execPath,
    [viteBin, 'preview', '--port', String(PORT), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: PROJECT_ROOT,
      stdio: 'ignore',
      env: { ...process.env, PUBLIC_USE_FIREBASE_EMULATOR: 'true' }
    }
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
  throw new Error(`vite preview did not answer on ${BASE}`);
}

/** Everything visible that a pointer or a finger can hit. */
const TARGETS = 'button, a[href], input, select, [role="button"], [role="tab"]';

async function measure(page) {
  return page.evaluate((selector) => {
    const doc = document.documentElement;
    const overflowing = [];
    const undersized = [];

    for (const element of document.querySelectorAll('*')) {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      if (rect.right > doc.clientWidth + 1) {
        overflowing.push(`${element.tagName.toLowerCase()}.${element.className}`.slice(0, 90));
      }
    }

    for (const element of document.querySelectorAll(selector)) {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden') continue;
      const rect = element.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) continue;
      // Visually-hidden controls (skip link, shared file input) are 1x1 by
      // design; the touch-target rule has nothing to say about them.
      if (rect.width <= 1 && rect.height <= 1) continue;
      const isInlineTextLink =
        element.tagName === 'A' && style.display === 'inline' && rect.height < 30;
      if (isInlineTextLink) continue;
      if (rect.height < 44) {
        undersized.push(
          `${element.tagName.toLowerCase()}[${(element.textContent ?? '').trim().slice(0, 24)}] ${Math.round(rect.width)}x${Math.round(rect.height)}`
        );
      }
    }

    const aside = document.querySelector('aside[aria-label="Drive navigation"]');
    const asideStyle = aside === null ? null : getComputedStyle(aside);
    const nav = aside?.querySelector('nav') ?? null;
    const asideWidth =
      aside !== null && asideStyle !== null && asideStyle.display !== 'none'
        ? aside.getBoundingClientRect().width
        : 0;

    // The bottom bar is the only navigation pinned to the viewport bottom;
    // the layout wraps the nav in a fixed strip, so walk up to find it.
    const bottomBar = [...document.querySelectorAll('nav')].some((n) => {
      const rect = n.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return false;
      if (rect.bottom < doc.clientHeight - 1) return false;
      let node = n;
      while (node !== null) {
        if (getComputedStyle(node).position === 'fixed') return true;
        node = node.parentElement;
      }
      return false;
    });

    // A rail shows icons but not text labels: a visually hidden label or an
    // explicit aria-label is enough on its own.
    let railOnly = false;
    if (asideWidth > 0 && nav !== null) {
      const link = nav.querySelector('a[href]');
      if (link !== null && link !== aside) {
        const label = link.querySelector('span');
        const visuallyRendered = (node) => {
          if (node === null) return false;
          const rect = node.getBoundingClientRect();
          if (rect.width <= 1 && rect.height <= 1) return false;
          const style = getComputedStyle(node);
          return style.display !== 'none' && style.visibility !== 'hidden';
        };
        railOnly = !visuallyRendered(label) || link.getAttribute('aria-label') !== null;
      }
    }

    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      overflowing: overflowing.slice(0, 6),
      undersized: undersized.slice(0, 6),
      sidebarWidth: Math.round(asideWidth),
      bottomBar,
      railOnly,
      labelledSidebar: aside !== null && aside.getAttribute('aria-label') === 'Drive navigation',
      h1Count: document.querySelectorAll('h1').length
    };
  }, TARGETS);
}

/**
 * Navigate and wait for the app shell. `networkidle` never settles —
 * Firestore holds a stream open — so the readiness signal is the chrome.
 */
async function open(page, route) {
  try {
    await page.goto(`${BASE}${route}`, { waitUntil: 'domcontentloaded' });
  } catch {
    throw new Error(`Could not reach ${BASE}${route} — is vite preview serving?`);
  }
  await page
    .waitForFunction(
      () => document.querySelector('aside[aria-label="Drive navigation"]') !== null,
      undefined,
      { timeout: 25_000 }
    )
    .catch(async () => {
      // Mobile has no aside; any rendered nav is the equivalent signal.
      await page.waitForFunction(() => document.querySelector('nav') !== null, undefined, {
        timeout: 25_000
      });
    });
  await page.waitForTimeout(400);
}

/** Small-mobile .. wide-desktop: the seven AUDIT_PROTOCOL §7.3 classes, plus
 *  intermediate widths around the plan.md breakpoint rows (360/390/1024). */
const VIEWPORTS = [
  { width: 320, height: 720, tier: 'mobile', note: '§7.3 small-mobile' },
  { width: 360, height: 780, tier: 'mobile', note: 'plan.md row (supplemental)' },
  { width: 375, height: 812, tier: 'mobile', note: '§7.3 standard-mobile' },
  { width: 390, height: 844, tier: 'mobile', note: 'plan.md row (supplemental)' },
  { width: 430, height: 932, tier: 'mobile', note: '§7.3 large-mobile' },
  { width: 768, height: 1024, tier: 'tablet', note: '§7.3 tablet-portrait' },
  { width: 1024, height: 768, tier: 'desktop', note: 'plan.md row (supplemental)' },
  { width: 1366, height: 768, tier: 'desktop', note: '§7.3 laptop' },
  { width: 1440, height: 900, tier: 'desktop', note: '§7.3 desktop' },
  { width: 1920, height: 1080, tier: 'desktop', note: '§7.3 wide-desktop' }
];

const server = await startPreview();
mkdirSync(ARTIFACTS, { recursive: true });

const executablePath = resolveShell();
console.log(`Browser: ${executablePath}`);
const browser = await chromium.launch({
  executablePath,
  headless: true,
  args: ['--no-sandbox', '--disable-dev-shm-usage']
});

try {
  // -- once per run: head facts (favicon, description, title) --------------
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await open(page, '/');
    const head = await page.evaluate(() => ({
      icon: document.querySelector('link[rel~="icon"]')?.getAttribute('href') ?? null,
      description: document.querySelector('meta[name="description"]')?.getAttribute('content') ?? '',
      title: document.title
    }));
    check('run', 'favicon link is present', head.icon !== null, String(head.icon));
    if (head.icon !== null) {
      const iconResponse = await fetch(new URL(head.icon, BASE)).catch(() => null);
      check('run', 'favicon resolves 200', iconResponse !== null && iconResponse.ok);
    }
    check('run', 'meta description is present', head.description.trim().length > 0);
    check('run', 'document title is present', head.title.trim().length > 0);
    await context.close();
  }

  for (const { width, height, tier, note } of VIEWPORTS) {
    const label = `${width}x${height}`;
    console.log(`\n${label} — ${tier} (${note})`);
    const context = await browser.newContext({ viewport: { width, height } });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('console', (message) => {
      if (message.type() === 'error') consoleErrors.push(message.text().slice(0, 160));
    });
    page.on('pageerror', (error) => consoleErrors.push(String(error).slice(0, 160)));

    for (const route of ['/', '/starred', '/trash']) {
      await open(page, route);
      const m = await measure(page);

      check(label, `${route} has no horizontal overflow`, m.scrollWidth <= m.clientWidth + 1,
        `scrollWidth ${m.scrollWidth} > ${m.clientWidth}: ${m.overflowing.join(' | ')}`);
      check(label, `${route} touch targets are at least 44px`, m.undersized.length === 0,
        m.undersized.join(' | '));

      if (route === '/') {
        check(label, 'exactly one h1 renders', m.h1Count === 1, `${m.h1Count} h1 elements`);
        if (tier === 'mobile') {
          check(label, 'mobile shows a bottom navigation bar', m.bottomBar);
          check(label, 'mobile has no persistent sidebar', m.sidebarWidth === 0, `${m.sidebarWidth}px`);
        } else {
          check(label, 'mobile-only bottom bar is absent', !m.bottomBar);
          check(label, 'a labelled navigation rail is present', m.labelledSidebar && m.sidebarWidth > 0);
          if (tier === 'tablet') {
            check(label, 'tablet rail is 64px and icon-only', m.sidebarWidth === 64 && m.railOnly,
              `${m.sidebarWidth}px`);
          } else {
            check(label, 'desktop sidebar is 256px', m.sidebarWidth === 256, `${m.sidebarWidth}px`);
            check(label, 'desktop sidebar shows text labels', !m.railOnly);
          }
        }
      }
    }

    await open(page, '/');
    const reachable = await page.evaluate(() => {
      const focusable = [
        ...document.querySelectorAll(
          'a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])'
        )
      ].filter((element) => {
        const style = getComputedStyle(element);
        if (style.display === 'none' || style.visibility === 'hidden') return false;
        if (element.closest('[aria-hidden="true"]') !== null) return false;
        return true;
      });
      const name = (element) =>
        (element.textContent ?? '').trim().length > 0 ||
        element.getAttribute('aria-label') !== null ||
        element.getAttribute('aria-labelledby') !== null ||
        element.getAttribute('title') !== null ||
        (element.labels !== undefined && element.labels !== null && element.labels.length > 0) ||
        (element.getAttribute('placeholder') ?? '').trim().length > 0;
      return {
        focusable: focusable.length,
        labelled: focusable.filter(name).length
      };
    });
    check(label, 'every focusable control has an accessible name',
      reachable.focusable === reachable.labelled, `${reachable.labelled}/${reachable.focusable} named`);

    // Which layer served the drive: the emulator suite or the local demo.
    const demoBadge = await page.evaluate(
      () => document.body.textContent?.includes('Demo Mode') ?? false
    );
    results.push({ viewport: label, label: 'drive mode', pass: true, detail: demoBadge ? 'demo' : 'emulator' });
    console.log(`  MODE  ${demoBadge ? 'demo (IndexedDB fallback)' : 'firebase emulator session'}`);

    check(label, 'no console errors', consoleErrors.length === 0, consoleErrors.join(' | '));
    await context.close();
  }
} finally {
  await browser.close();
  server.kill('SIGTERM');
}

writeFileSync(
  join(ARTIFACTS, 'matrix-results.json'),
  JSON.stringify({ passed, failed, results }, null, 2)
);

console.log(`\nMATRIX RESULT: ${passed} passed, ${failed} failed across ${VIEWPORTS.length} viewports`);
console.log(`Results written to ${ARTIFACTS}/matrix-results.json`);
if (failed > 0) process.exitCode = 1;
