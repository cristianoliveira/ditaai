// DitaAi-owned PDF reading view. Composition root only: claims the one-use
// request, extracts text locally with PDF.js, renders pages, and narrates with
// the same reader stack as HTML pages (installed Supertonic voice with
// browser-speech fallback; boundaries are relayed or native, so the
// spoken-word highlight works either way).
import { FakeBoundaryReader } from '../../content/fake-reader';
import { PdfPlayer } from '../../content/pdf-player';
import { SegmentSequencer } from '../../domain/audio/sequencer';
import { InstalledVoiceReader } from '../../infra/audio/installed-voice-reader';
import { SpeechSynthesisReader } from '../../infra/audio/speech-synthesis-reader';
import { SessionStoragePdfRequestStore } from '../../infra/chrome/pdf-request-store';
import { ChromePlaybackRateStore } from '../../infra/chrome/playback-rate-storage';
import { RuntimeInstalledVoiceReader } from '../../infra/chrome/runtime-installed-voice-reader';
import {
  type OpenedPdfDocument,
  PdfDocumentError,
  isHttpLikeUrl,
  openPdfDocument,
} from '../../infra/pdf/pdf-document';
import { logger } from '../../lib/logger';
import { DitaWidget } from '../../ui/widget';

const REQUEST_ID_PARAM = 'request';
const VOLUME_PREF = 'playbackVolume';

function testReaderRequested(): boolean {
  // Query param or the same `data-dita-test-reader` attribute the content
  // script contract uses — init scripts can set the attribute without touching
  // the action-generated viewer URL.
  if (new URLSearchParams(location.search).get('testReader') === 'fake') return true;
  return document.documentElement.getAttribute('data-dita-test-reader') === 'fake';
}

async function main(): Promise<void> {
  const root = document.getElementById('pdf-reader');
  const status = document.getElementById('pdf-status');
  const position = document.getElementById('pdf-page-position');
  const pages = document.getElementById('pdf-pages');
  if (!root || !status || !position || !pages) throw new Error('PDF reader DOM is missing');

  const store = new SessionStoragePdfRequestStore();
  const requestId = new URLSearchParams(location.search).get(REQUEST_ID_PARAM);
  const reader = testReaderRequested()
    ? new FakeBoundaryReader()
    : new InstalledVoiceReader(new RuntimeInstalledVoiceReader(), new SpeechSynthesisReader());
  const sequencer = new SegmentSequencer(reader);
  const rateStore = new ChromePlaybackRateStore();
  let opened: OpenedPdfDocument | null = null;
  let widget: DitaWidget | null = null;
  const player = new PdfPlayer(sequencer, {
    elements: { root, status, position, pages },
    saveRate: (rate) => rateStore.save(rate),
    onPositionChange: (index) => widget?.setCurrentParagraph(index),
    renderPage: (page, canvas, layer, width) =>
      opened?.renderPage(page, canvas, layer, width) ?? Promise.resolve(),
    cancelRender: (page) => opened?.cancelRender(page),
  });

  const unload = (): void => {
    sequencer.stop();
    widget?.unmount();
    void opened?.destroy();
    opened = null;
    if (requestId) void store.clear(requestId);
  };
  window.addEventListener('pagehide', unload, { once: true });

  if (!requestId) {
    player.fail('Open this reader from the DitaAi popup on a PDF page.');
    return;
  }

  const sourceUrl = await store.consume(requestId);
  // The one-use store entry only exists after an explicit popup action, so
  // the transport check is enough here; content-type + PDF magic are
  // validated by openPdfDocument with clear per-cause errors.
  if (!sourceUrl || !isHttpLikeUrl(sourceUrl)) {
    player.fail('This reading request expired. Open the PDF again from the DitaAi popup.');
    return;
  }

  try {
    const [rate, prefs] = await Promise.all([
      rateStore.load(),
      chrome.storage.local.get(VOLUME_PREF).catch(() => ({ [VOLUME_PREF]: 1 })),
    ]);
    const storedVolume = prefs[VOLUME_PREF];
    const volume = typeof storedVolume === 'number' ? Math.min(1, Math.max(0, storedVolume)) : 1;
    player.applyRate(rate);
    sequencer.setVolume(volume);
    opened = await openPdfDocument(sourceUrl, fetch, {
      standardFontDataUrl: chrome.runtime.getURL('pdfjs/standard_fonts/'),
    });
    widget = new DitaWidget(
      {
        onPlay: () => void player.play(player.selectedIndex() ?? 0),
        onPause: () => player.pause(),
        onResume: () => player.resume(),
        onStop: () => player.stop(),
        onJump: (direction) => player.jump(direction),
        onJumpToParagraph: (index) => player.jumpTo(index),
        onToggleHighlight: (enabled) => player.setHighlightEnabled(enabled),
        onChangeRate: (rate) => player.applyRate(rate),
        onCommitRate: () => void player.commitRate(),
        onChangeVolume: (volume) => {
          sequencer.setVolume(volume);
          void chrome.storage.local.set({ [VOLUME_PREF]: volume });
        },
        onSettings: () => {
          void chrome.runtime.sendMessage({
            dest: 'background',
            method: 'openVoicesPage',
            args: [],
          });
        },
      },
      { navigationUnit: 'page', rate: player.currentRate, rateStep: 0.05, volume },
    );
    widget.setParagraphs(
      opened.text.pages
        .filter((page) => page.text)
        .map((page, index) => ({ value: index, label: `Page ${page.pageNumber}` })),
    );
    sequencer.onStateChange = (state) => widget?.reflect(state);
    player.show(opened.text);
    widget.mount();
  } catch (error) {
    if (error instanceof PdfDocumentError) {
      player.fail(error.message);
      return;
    }
    logger.warn('[pdf-reader] unexpected load failure', error);
    player.fail('This PDF could not be opened.');
  }
}

void main();
