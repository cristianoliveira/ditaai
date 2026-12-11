import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { launchExtensionContext, testHarnessUrl } from '../../helpers/extension';
import { type FixtureServer, startFixtureServer } from '../../helpers/fixture-server';
import { ServiceWorkerRequester } from '../../requesters/service-worker';

/**
 * Extensionless PDF URL acceptance (continuation deliverable 6): a valid
 * `application/pdf` served from `/download?id=…` — no `.pdf` in the path —
 * must be dictatable through the popup's explicit "Read this link as PDF…"
 * action, while same-shape HTML must never be silently handed to the reader.
 *
 * Privacy: no request may leave the fixture host, and the source URL (with
 * its query) must never appear in the reader URL.
 */

/** Track any request that leaves the fixture host (privacy guard). */
function trackExternalRequests(context: BrowserContext, fixtureHost: string): Set<string> {
  const external = new Set<string>();
  context.on('request', (request) => {
    const { host } = new URL(request.url());
    if (host.includes('.') && host !== fixtureHost) external.add(request.url());
  });
  return external;
}

/** Enable the viewer's deterministic fake reader via the shared
 * `data-dita-test-reader` attribute (safe on every page: the native PDF tab
 * has no accessible documentElement and extension pages ignore it). */
async function enableFakeReader(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const doc = (
      globalThis as unknown as {
        document: {
          documentElement: { setAttribute(name: string, value: string): void } | null;
        };
      }
    ).document;
    doc.documentElement?.setAttribute('data-dita-test-reader', 'fake');
  });
}

test.describe('extensionless PDF URLs', () => {
  let server: FixtureServer;

  test.beforeAll(async () => {
    server = await startFixtureServer();
  });
  test.afterAll(async () => {
    await server.close();
  });

  /**
   * Open the real popup page against the given download-shaped tab and click
   * the "Read this link as PDF…" action. popup.html runs as a background tab
   * (`tabs.create({active:false})`) so its own main() resolves the still-active
   * fixture tab, unhides the gated button, and Playwright clicks it — the
   * real gate, the real consent click, the real handoff.
   */
  async function consentAndOpenReader(
    context: BrowserContext,
    extensionId: string,
    pathAndQuery: string,
  ): Promise<Page> {
    const tab = await context.newPage();
    await tab.goto(`${server.base}/${pathAndQuery}`);

    const ext = await context.newPage();
    await ext.goto(testHarnessUrl(extensionId));
    // The fixture tab must be the ACTIVE tab before the popup loads: its
    // main() resolves the active tab exactly once at startup.
    await tab.bringToFront();
    const [popup] = await Promise.all([
      context.waitForEvent('page', { timeout: 15_000 }),
      ext.evaluate(async () => {
        await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: false });
      }),
    ]);
    // The action must be offered exactly when the page content is unusable.
    // On application/pdf URLs the content script answers from the native
    // viewer with an empty document; whether the popup still offers the
    // action there is part of what this suite pins down.
    await expect(popup.locator('#pdf-attempt')).toBeVisible({ timeout: 10_000 });
    // Registered only now: the reader tab is the next page created after
    // this point (the click's handoff).
    const next = context.waitForEvent('page', { timeout: 15_000 });
    const [reader] = await Promise.all([next, popup.locator('#pdf-attempt').click()]);
    await ext.close();
    await popup.close();
    return reader;
  }

  test('narrates an extensionless application/pdf URL', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);
      await enableFakeReader(context);

      const reader = await consentAndOpenReader(context, extensionId, 'download?id=pdf-text');
      await expect.poll(async () => reader.url(), { timeout: 15_000 }).toMatch(/pdf-reader\.html/);
      // The source URL (path + query) must never leak into the viewer URL.
      expect(reader.url()).not.toContain('download');
      expect(reader.url()).not.toContain('id=');

      await expect(reader.locator('#pdf-reader')).toHaveAttribute('data-pdf-state', 'ready', {
        timeout: 20_000,
      });
      await reader.getByRole('button', { name: 'Play page audio' }).click();
      await expect(reader.locator('.textLayer mark[data-active-word="true"]').first()).toBeVisible({
        timeout: 10_000,
      });
      await expect(reader.locator('#pdf-page-position')).toHaveText('Page 1 of 2');

      await reader.getByRole('button', { name: 'Stop page audio' }).click();
      expect(external.size, `unexpected external requests: ${[...external].join(', ')}`).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('plays and highlights a PDF served from an arXiv-style path', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      await enableFakeReader(context);

      const reader = await consentAndOpenReader(context, extensionId, 'pdf/2610.27251');
      await expect(reader.locator('#pdf-page-position')).toHaveText('Page 1 of 2');

      const controls = reader.getByRole('region', { name: 'DitaAi playback controls' });
      await expect(controls).toBeVisible();
      await expect(controls.getByRole('button', { name: 'Jump to page' })).toBeVisible();
      await expect(controls.getByRole('button', { name: 'Select what to read' })).toHaveCount(0);
      const viewport = reader.viewportSize();
      if (!viewport) throw new Error('Reader has no viewport');
      const bottomGap = async () => {
        const box = await controls.boundingBox();
        return box ? viewport.height - (box.y + box.height) : Number.POSITIVE_INFINITY;
      };
      expect(await bottomGap()).toBeLessThan(32);
      await reader.locator('section[data-page-number="2"]').scrollIntoViewIfNeeded();
      expect(await bottomGap()).toBeLessThan(32);

      const activeWord = reader.locator('.textLayer mark[data-active-word="true"]');
      await controls.getByRole('button', { name: 'Play page audio' }).click();
      await expect(controls.getByRole('button', { name: 'Pause page audio' })).toBeVisible();
      await expect(activeWord).toBeVisible();
      await expect(activeWord).toHaveCSS('color', 'rgba(0, 0, 0, 0)');
      await expect(activeWord).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
      await controls.getByRole('button', { name: 'Stop page audio' }).click();
      await expect(activeWord).toHaveCount(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('does not hand same-shape readable HTML to the PDF reader', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);

      const tab = await context.newPage();
      await tab.goto(`${server.base}/download?id=html`);

      // Open the real popup page against the HTML tab: the gated action is
      // offered, but nothing is handed off without the user's click.
      const ext = await context.newPage();
      await ext.goto(testHarnessUrl(extensionId));
      await tab.bringToFront();
      await ext.evaluate(async () => {
        await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: false });
      });
      const popup = await context.waitForEvent('page', { timeout: 15_000 });
      // Readable HTML: the action must stay hidden — normal playback already
      // reads the page, and a silent PDF handoff would be a regression.
      await expect(popup.locator('#pdf-attempt')).toBeHidden({ timeout: 10_000 });
      await popup.close();
      const harness2 = await context.newPage();
      await harness2.goto(testHarnessUrl(extensionId));
      await tab.bringToFront();
      const sw = new ServiceWorkerRequester(harness2);
      expect(await sw.playTab()).toEqual({ ok: true });
      await expect
        .poll(async () => (await sw.getPlaybackState()).state, { timeout: 5_000 })
        .toBe('PLAYING');
      await sw.stop();
      await harness2.close();

      expect(context.pages().some((page) => page.url().includes('pdf-reader'))).toBe(false);
      expect(external.size).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('shows a clear non-speaking state for unreadable HTML, without a reader tab', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);

      const tab = await context.newPage();
      await tab.goto(`${server.base}/download?id=blank-html`);

      const ext = await context.newPage();
      await ext.goto(testHarnessUrl(extensionId));
      await tab.bringToFront();
      await ext.evaluate(async () => {
        await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: false });
      });
      const popup = await context.waitForEvent('page', { timeout: 15_000 });
      // Unreadable HTML: messaging still succeeds (the content script answers
      // with an empty document), so no rescue action and no reader tab — HTML
      // shapes must never reach the PDF reader, even blank ones. Final product
      // UX decision (b44cde4, reaffirmed after the crossed async instructions).
      await expect(popup.locator('#pdf-attempt')).toBeHidden({ timeout: 10_000 });
      await popup.close();

      // The blank page has no readable text: playTab must refuse cleanly.
      const harness2 = await context.newPage();
      await harness2.goto(testHarnessUrl(extensionId));
      await tab.bringToFront();
      const sw = new ServiceWorkerRequester(harness2);
      const result = (await sw.playTab()) as { ok: boolean; error?: string };
      expect(result.ok).toBe(false);
      await harness2.close();

      expect(external.size).toBe(0);
      expect(errors).toEqual([]);

      expect(external.size).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('extensionless PDF with auth failure never reaches the reader via CTA; reader fetch path errors cleanly', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);

      // A 401 page renders readable text ("Unauthorized"): the content-derived
      // readable flag keeps the rescue CTA hidden — the popup must not offer a
      // doomed PDF handoff for a page the user can already read.
      const tab = await context.newPage();
      await tab.goto(`${server.base}/download?id=denied`);
      await tab.bringToFront();
      const ext = await context.newPage();
      await ext.goto(testHarnessUrl(extensionId));
      await ext.evaluate(async () => {
        await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: false });
      });
      await tab.bringToFront();
      const popup = await context.waitForEvent('page', { timeout: 15_000 });
      await expect(popup.locator('#pdf-attempt')).toBeHidden({ timeout: 10_000 });
      await popup.close();
      expect(context.pages().some((page) => page.url().includes('pdf-reader'))).toBe(false);

      // The reader's own fetch path still must fail cleanly on the same
      // download-shaped URL: seed the real one-use request store (same key/
      // shape as the popup handoff) and open the reader directly.
      const requestId = await ext.evaluate(async (sourceUrl) => {
        const store = globalThis as unknown as {
          crypto: { randomUUID(): string };
          chrome: {
            storage: {
              session: {
                set(items: Record<string, unknown>): Promise<void>;
              };
            };
          };
        };
        const id = store.crypto.randomUUID();
        await store.chrome.storage.session.set({
          pdfViewerRequest: { id, url: sourceUrl, expiresAt: Date.now() + 5 * 60 * 1000 },
        });
        return id;
      }, `${server.base}/download?id=denied`);
      await ext.close();

      const reader = await context.newPage();
      await reader.goto(
        `chrome-extension://${extensionId}/pdf-reader.html?request=${encodeURIComponent(requestId)}`,
      );
      await expect(reader.locator('#pdf-reader')).toHaveAttribute('data-pdf-state', 'error', {
        timeout: 20_000,
      });
      await expect(reader.locator('#pdf-status')).toBeVisible();
      await expect(reader.locator('#pdf-status')).toHaveAttribute('role', 'alert');
      await expect(reader.getByRole('region', { name: 'DitaAi playback controls' })).toHaveCount(0);
      await expect(reader.locator('mark')).toHaveCount(0);

      // The browser logs the 401 as a console error — that IS the scenario.
      const unexpected = errors.filter((line) => !line.includes('401'));
      expect(unexpected).toEqual([]);
      expect(external.size).toBe(0);
    } finally {
      await harness.close();
    }
  });

  test('extensionless PDF over the size cap shows the too-large error', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);

      const reader = await consentAndOpenReader(context, extensionId, 'download?id=oversize');
      await expect(reader.locator('#pdf-reader')).toHaveAttribute('data-pdf-state', 'error', {
        timeout: 20_000,
      });
      const status = await reader.locator('#pdf-status').textContent();
      expect(status?.toLowerCase()).toContain('large');
      await expect(reader.getByRole('region', { name: 'DitaAi playback controls' })).toHaveCount(0);
      await expect(reader.locator('mark')).toHaveCount(0);

      expect(external.size).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('extensionless PDF that never finishes streaming shows the timeout error', async () => {
    test.setTimeout(60_000);
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);

      const reader = await consentAndOpenReader(context, extensionId, 'download?id=timeout');
      // The reader aborts the stalled stream at its own 20s limit.
      await expect(reader.locator('#pdf-reader')).toHaveAttribute('data-pdf-state', 'error', {
        timeout: 30_000,
      });
      const status = await reader.locator('#pdf-status').textContent();
      expect(status?.toLowerCase()).toContain('timed out');
      await expect(reader.getByRole('region', { name: 'DitaAi playback controls' })).toHaveCount(0);
      await expect(reader.locator('mark')).toHaveCount(0);

      expect(external.size).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });

  test('ordinary article embedding a PDF stays readable with no rescue CTA', async () => {
    const harness = await launchExtensionContext();
    try {
      const { context, extensionId, errors } = harness;
      const external = trackExternalRequests(context, new URL(server.base).host);

      const tab = await context.newPage();
      await tab.goto(`${server.base}/article-with-pdf-embed.html`);
      await tab.bringToFront();

      const ext = await context.newPage();
      await ext.goto(testHarnessUrl(extensionId));
      await ext.evaluate(async () => {
        await chrome.tabs.create({ url: chrome.runtime.getURL('popup.html'), active: false });
      });
      await tab.bringToFront();
      const popup = await context.waitForEvent('page', { timeout: 15_000 });
      // A readable article that merely embeds a PDF must not be treated as a
      // native viewer page: no rescue CTA, normal playback unchanged.
      await expect(popup.locator('#pdf-attempt')).toBeHidden({ timeout: 10_000 });
      await popup.close();

      const harness2 = await context.newPage();
      await harness2.goto(testHarnessUrl(extensionId));
      await tab.bringToFront();
      const sw = new ServiceWorkerRequester(harness2);
      expect(await sw.playTab()).toEqual({ ok: true });
      await expect
        .poll(async () => (await sw.getPlaybackState()).state, { timeout: 5_000 })
        .toBe('PLAYING');
      await sw.stop();
      await harness2.close();

      expect(context.pages().some((page) => page.url().includes('pdf-reader'))).toBe(false);
      expect(external.size).toBe(0);
      expect(errors).toEqual([]);
    } finally {
      await harness.close();
    }
  });
});
