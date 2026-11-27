import type {
  NuclearPlugin,
  NuclearPluginAPI,
  PlaybackState,
  QueueItem,
  Track,
} from '@nuclearplayer/plugin-sdk';

type LrcLine = {
  timeSec: number;
  text: string;
};

type LrcLibResult = {
  trackName?: string;
  artistName?: string;
  duration?: number;
  syncedLyrics?: string;
  plainLyrics?: string;
};

type PluginConfig = {
  enabled: boolean;
  showNextLine: boolean;
  fontSize: number;
  useLrclibFallback: boolean;
};

const SETTING_IDS = {
  ENABLED: 'enabled',
  SHOW_NEXT_LINE: 'showNextLine',
  FONT_SIZE: 'fontSize',
  USE_LRCLIB: 'useLrclibFallback',
} as const;

const TICKER_ID = 'nuclear-live-lyric-ticker';
const TOGGLE_BTN_ID = 'nuclear-mini-lyrics-toggle';
const STYLE_EL_ID = 'nuclear-mini-lyrics-styles';
const SVG_NS = 'http://www.w3.org/2000/svg';
const MAX_CACHE_ENTRIES = 40;

const DEFAULT_CONFIG: PluginConfig = {
  enabled: true,
  showNextLine: true,
  fontSize: 12,
  useLrclibFallback: true,
};

const parseLrc = (lrc: string): LrcLine[] => {
  const lines: LrcLine[] = [];
  const rawLines = lrc.split(/\r?\n/);
  const tagRegex = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;

  for (const raw of rawLines) {
    const matches = [...raw.matchAll(tagRegex)];
    if (matches.length === 0) {
      continue;
    }
    const text = raw.replace(tagRegex, '').trim();
    if (!text) {
      continue;
    }
    for (const m of matches) {
      const mins = Number(m[1]);
      const secs = Number(m[2]);
      const fracRaw = m[3] ?? '0';
      const frac =
        fracRaw.length === 3
          ? Number(fracRaw) / 1000
          : fracRaw.length === 2
            ? Number(fracRaw) / 100
            : Number(fracRaw) / 10;
      const timeSec = mins * 60 + secs + frac;
      if (Number.isFinite(timeSec)) {
        lines.push({ timeSec, text });
      }
    }
  }

  return lines.sort((a, b) => a.timeSec - b.timeSec);
};

const getActiveLyricIndex = (lines: LrcLine[], timeSec: number): number => {
  if (lines.length === 0) {
    return -1;
  }
  let activeIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeSec <= timeSec + 0.15) {
      activeIdx = i;
    } else {
      break;
    }
  }
  return activeIdx;
};

const normalizeMatchText = (raw: string): string =>
  raw
    .toLowerCase()
    .replace(/[([{].*?[)\]}]/g, ' ')
    .replace(/feat\.?|ft\.?|featuring/gi, ' ')
    .replace(
      /[^a-z0-9\u0400-\u04ff\u0590-\u05ff\u3040-\u30ff\u4e00-\u9fff]+/g,
      ' ',
    )
    .replace(/\s+/g, ' ')
    .trim();

const cleanSearchTitle = (raw: string): string =>
  raw
    .replace(
      /\s*[([]\s*(?:feat\.?|ft\.?|featuring|official.*|lyrics.*|audio.*|video.*|sped\s*up|slowed.*|nightcore.*|radio\s*edit|club\s*mix|airplay\s*mix|remaster.*)\s*[)\]]/gi,
      '',
    )
    .replace(
      /\s*-\s*(?:sped\s*up|slowed.*|nightcore.*|radio\s*edit|club\s*mix|airplay\s*mix|original\s*mix|instrumental.*)$/gi,
      '',
    )
    .trim();

const pickBestLrcCandidate = (
  results: LrcLibResult[],
  track: Pick<Track, 'title' | 'artists' | 'durationMs'>,
): LrcLibResult | undefined => {
  const normTitle = normalizeMatchText(track.title ?? '');
  const titleWords = normTitle.split(' ').filter((w) => w.length > 1);
  const normArtists = (track.artists ?? [])
    .map((a) => normalizeMatchText(a.name ?? ''))
    .filter(Boolean);
  const targetSec =
    track.durationMs && track.durationMs > 0 ? track.durationMs / 1000 : null;

  let best: LrcLibResult | undefined;
  let bestScore = -Infinity;

  for (const candidate of results) {
    if (!candidate.syncedLyrics) {
      continue;
    }

    const candTitle = normalizeMatchText(candidate.trackName ?? '');
    const candArtist = normalizeMatchText(candidate.artistName ?? '');

    const exactTitle = Boolean(normTitle && candTitle === normTitle);
    const containsTitle = Boolean(
      normTitle &&
        candTitle &&
        (candTitle.includes(normTitle) || normTitle.includes(candTitle)),
    );
    const matchingWords = titleWords.filter((w) =>
      candTitle.includes(w),
    ).length;
    const wordRatio =
      titleWords.length > 0 ? matchingWords / titleWords.length : 0;

    if (!exactTitle && !containsTitle && wordRatio < 0.5) {
      continue;
    }

    let score = 0;
    if (exactTitle) {
      score += 50;
    } else if (containsTitle) {
      score += 30;
    } else {
      score += Math.round(wordRatio * 25);
    }

    const artistMatched = normArtists.some(
      (a) => candArtist.includes(a) || a.includes(candArtist),
    );
    if (artistMatched) {
      score += 40;
    } else if (normArtists.length > 0 && candArtist) {
      score -= 15;
    }

    if (
      targetSec !== null &&
      typeof candidate.duration === 'number' &&
      candidate.duration > 0
    ) {
      const diff = Math.abs(candidate.duration - targetSec);
      score += Math.max(-25, 25 - diff * 0.5);
    }

    if (score > bestScore) {
      bestScore = score;
      best = candidate;
    }
  }

  return best;
};

const syncedCache = new Map<string, LrcLine[]>();
let lrclibCooldownUntil = 0;
let lrclibFailures = 0;

const getTrackCacheKey = (track: Track): string => {
  const artist = normalizeMatchText(
    track.artists?.map((a) => a.name).join(' ') ?? '',
  );
  const title = normalizeMatchText(track.title ?? '');
  return `${artist}::${title}`;
};

const putCache = (key: string, lines: LrcLine[]) => {
  if (syncedCache.has(key)) {
    syncedCache.delete(key);
  }
  syncedCache.set(key, lines);
  if (syncedCache.size > MAX_CACHE_ENTRIES) {
    const oldest = syncedCache.keys().next().value;
    if (oldest !== undefined) {
      syncedCache.delete(oldest);
    }
  }
};

type RuntimeState = {
  config: PluginConfig;
  track: Track | null;
  itemId: string | null;
  playback: PlaybackState;
  synced: LrcLine[];
};

const runtime: RuntimeState = {
  config: { ...DEFAULT_CONFIG },
  track: null,
  itemId: null,
  playback: { status: 'stopped', seek: 0, duration: 0 },
  synced: [],
};

let lastPlaybackUpdateAt = Date.now();
let fetchSeq = 0;
let activeApi: NuclearPluginAPI | null = null;
let interpolationTimer: ReturnType<typeof setInterval> | null = null;
let mountObserver: MutationObserver | null = null;
let unsubscribers: Array<() => void> = [];

let tickerEl: HTMLDivElement | null = null;
let micIconEl: SVGSVGElement | null = null;
let currentSpanEl: HTMLSpanElement | null = null;
let nextSpanEl: HTMLSpanElement | null = null;
let toggleBtnEl: HTMLButtonElement | null = null;

let lastRenderedIdx = -2;
let lastRenderedTrackKey = '';
let lastRenderedPlaying: boolean | null = null;
let lastRenderedVisible: boolean | null = null;

const getEffectiveSeekSec = (): number => {
  if (runtime.playback.status !== 'playing') {
    return runtime.playback.seek;
  }
  const elapsedSec = Math.max(0, (Date.now() - lastPlaybackUpdateAt) / 1000);
  const next = runtime.playback.seek + elapsedSec;
  if (runtime.playback.duration > 0) {
    return Math.min(runtime.playback.duration, next);
  }
  return next;
};

const createMicSvg = (size: number): SVGSVGElement => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const path1 = document.createElementNS(SVG_NS, 'path');
  path1.setAttribute(
    'd',
    'm11 7.601-5.994 8.19a1 1 0 0 0 .1 1.298l.817.818a1 1 0 0 0 1.314.087L15.09 12',
  );
  const path2 = document.createElementNS(SVG_NS, 'path');
  path2.setAttribute(
    'd',
    'M16.5 21.174C15.5 20.5 14.372 20 13 20c-2.058 0-3.928 2.356-6 2-2.072-.356-2.775-3.369-1.5-4.5',
  );
  const circle = document.createElementNS(SVG_NS, 'circle');
  circle.setAttribute('cx', '16');
  circle.setAttribute('cy', '7');
  circle.setAttribute('r', '5');

  svg.appendChild(path1);
  svg.appendChild(path2);
  svg.appendChild(circle);
  return svg;
};

const createCloseSvg = (size: number): SVGSVGElement => {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');

  const line1 = document.createElementNS(SVG_NS, 'path');
  line1.setAttribute('d', 'M18 6 6 18');
  const line2 = document.createElementNS(SVG_NS, 'path');
  line2.setAttribute('d', 'm6 6 12 12');

  svg.appendChild(line1);
  svg.appendChild(line2);
  return svg;
};

const ensureStyles = () => {
  if (typeof document === 'undefined' || document.getElementById(STYLE_EL_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_EL_ID;
  style.textContent = `
    @keyframes nml-pulse {
      0%, 100% { opacity: 1; }
      50% { opacity: 0.45; }
    }
    #${TICKER_ID} {
      grid-column: 1 / -1;
      width: 100%;
      height: 28px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 0 12px;
      border-top: 1px solid color-mix(in srgb, var(--border, rgba(255,255,255,0.14)) 50%, transparent);
      background: linear-gradient(
        90deg,
        color-mix(in srgb, var(--primary, #22c55e) 13%, transparent),
        rgba(0, 0, 0, 0.35),
        color-mix(in srgb, var(--primary, #22c55e) 13%, transparent)
      );
      color: var(--foreground, inherit);
      box-sizing: border-box;
      user-select: none;
    }
    #${TICKER_ID} .nml-center-btn {
      flex: 1;
      min-width: 0;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      background: transparent;
      border: none;
      color: inherit;
      cursor: pointer;
      padding: 0;
      text-align: center;
    }
    #${TICKER_ID} .nml-mic {
      color: var(--primary, #22c55e);
      flex-shrink: 0;
      opacity: 0.7;
    }
    #${TICKER_ID} .nml-mic.nml-playing {
      opacity: 1;
      animation: nml-pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite;
    }
    #${TICKER_ID} .nml-line-current {
      font-weight: 600;
      letter-spacing: -0.01em;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    #${TICKER_ID} .nml-line-next {
      opacity: 0.45;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    @media (max-width: 1024px) {
      #${TICKER_ID} .nml-line-next {
        display: none !important;
      }
    }
    #${TICKER_ID} .nml-close-btn {
      width: 20px;
      height: 20px;
      flex-shrink: 0;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: none;
      border-radius: 4px;
      background: transparent;
      color: inherit;
      opacity: 0.55;
      cursor: pointer;
      padding: 0;
      transition: background 0.15s ease, opacity 0.15s ease;
    }
    #${TICKER_ID} .nml-close-btn:hover {
      background: rgba(255, 255, 255, 0.1);
      opacity: 1;
    }
    #${TOGGLE_BTN_ID} {
      width: 32px;
      height: 32px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: none;
      border-radius: 6px;
      background: transparent;
      color: inherit;
      cursor: pointer;
      padding: 0;
      transition: background 0.15s ease, opacity 0.15s ease, color 0.15s ease;
    }
    #${TOGGLE_BTN_ID}:hover {
      background: var(--muted, rgba(255, 255, 255, 0.08));
      opacity: 1;
    }
  `;
  document.head.appendChild(style);
};

const syncToggleAppearance = () => {
  if (!toggleBtnEl) {
    return;
  }
  const enabled = runtime.config.enabled;
  toggleBtnEl.style.color = enabled ? 'var(--primary, #22c55e)' : 'inherit';
  toggleBtnEl.style.opacity = enabled ? '1' : '0.78';
  toggleBtnEl.title = enabled
    ? 'Hide Live Floating Lyrics'
    : 'Show Live Floating Lyrics';
  toggleBtnEl.setAttribute('aria-label', 'Toggle live floating lyrics');
};

const syncTickerStyleFromConfig = () => {
  if (currentSpanEl) {
    currentSpanEl.style.fontSize = `${runtime.config.fontSize}px`;
  }
  if (nextSpanEl) {
    nextSpanEl.style.fontSize = `${Math.max(10, runtime.config.fontSize - 1)}px`;
  }
};

const updateTickerLive = () => {
  syncToggleAppearance();
  if (!tickerEl || !currentSpanEl || !nextSpanEl || !micIconEl) {
    return;
  }

  const synced = runtime.synced;
  const visible =
    runtime.config.enabled && runtime.track !== null && synced.length > 0;
  if (visible !== lastRenderedVisible) {
    lastRenderedVisible = visible;
    tickerEl.style.display = visible ? 'flex' : 'none';
  }
  if (!visible) {
    return;
  }

  const isPlaying = runtime.playback.status === 'playing';
  if (isPlaying !== lastRenderedPlaying) {
    lastRenderedPlaying = isPlaying;
    micIconEl.setAttribute(
      'class',
      isPlaying ? 'nml-mic nml-playing' : 'nml-mic',
    );
  }

  const trackKey = `${runtime.itemId ?? ''}::${runtime.track?.title ?? ''}::${synced.length}`;
  const activeIdx = getActiveLyricIndex(synced, getEffectiveSeekSec());
  if (activeIdx === lastRenderedIdx && trackKey === lastRenderedTrackKey) {
    return;
  }

  lastRenderedIdx = activeIdx;
  lastRenderedTrackKey = trackKey;

  const currentLine = activeIdx >= 0 ? synced[activeIdx] : synced[0];
  const nextLine =
    activeIdx >= 0 && activeIdx + 1 < synced.length
      ? synced[activeIdx + 1]
      : undefined;

  currentSpanEl.textContent = currentLine?.text ?? '';

  if (runtime.config.showNextLine && currentLine && nextLine?.text) {
    nextSpanEl.textContent = `• ${nextLine.text}`;
    nextSpanEl.style.display = 'inline';
  } else {
    nextSpanEl.textContent = '';
    nextSpanEl.style.display = 'none';
  }
};

const tryMountIntoPlayerShell = (): boolean => {
  if (typeof document === 'undefined' || !activeApi) {
    return false;
  }

  ensureStyles();

  const api = activeApi;
  const seekBarInner = document.querySelector('[data-testid="player-seek-bar"]');
  const seekBarWrapper = seekBarInner?.parentElement ?? null;
  const footerEl = document.querySelector('footer');

  if (!tickerEl && seekBarWrapper?.parentElement) {
    const existing = document.getElementById(TICKER_ID);
    existing?.remove();

    const bar = document.createElement('div');
    bar.id = TICKER_ID;
    bar.style.display = 'none';

    const centerBtn = document.createElement('button');
    centerBtn.type = 'button';
    centerBtn.className = 'nml-center-btn';
    centerBtn.title = 'Click to open Lyrics view';
    centerBtn.addEventListener('click', () => {
      void api.Navigation.navigate('/lyrics');
    });

    const mic = createMicSvg(13);
    mic.setAttribute('class', 'nml-mic');
    micIconEl = mic;

    const currSpan = document.createElement('span');
    currSpan.className = 'nml-line-current';
    currentSpanEl = currSpan;

    const nxtSpan = document.createElement('span');
    nxtSpan.className = 'nml-line-next';
    nxtSpan.style.display = 'none';
    nextSpanEl = nxtSpan;

    centerBtn.appendChild(mic);
    centerBtn.appendChild(currSpan);
    centerBtn.appendChild(nxtSpan);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'nml-close-btn';
    closeBtn.title = 'Hide live lyric bar';
    closeBtn.setAttribute('aria-label', 'Hide live lyric bar');
    closeBtn.appendChild(createCloseSvg(11));
    closeBtn.addEventListener('click', () => {
      runtime.config.enabled = false;
      void api.Settings.set(SETTING_IDS.ENABLED, false);
      updateTickerLive();
    });

    bar.appendChild(centerBtn);
    bar.appendChild(closeBtn);
    seekBarWrapper.parentElement.insertBefore(bar, seekBarWrapper);
    tickerEl = bar;
    lastRenderedVisible = null;
    lastRenderedIdx = -2;
    lastRenderedPlaying = null;
    syncTickerStyleFromConfig();
  }

  if (!toggleBtnEl && footerEl) {
    const existingBtn = document.getElementById(TOGGLE_BTN_ID);
    existingBtn?.remove();

    const gridRow = footerEl.firstElementChild;
    const rightSlot = gridRow?.lastElementChild;
    const controlsRow = rightSlot?.firstElementChild ?? rightSlot;
    if (controlsRow) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = TOGGLE_BTN_ID;
      btn.appendChild(createMicSvg(15));
      btn.addEventListener('click', () => {
        const next = !runtime.config.enabled;
        runtime.config.enabled = next;
        void api.Settings.set(SETTING_IDS.ENABLED, next);
        updateTickerLive();
      });
      controlsRow.insertBefore(btn, controlsRow.firstChild);
      toggleBtnEl = btn;
      syncToggleAppearance();
    }
  }

  updateTickerLive();
  return Boolean(tickerEl && toggleBtnEl);
};

const ensureDomMounted = () => {
  if (typeof document === 'undefined') {
    return;
  }
  if (tryMountIntoPlayerShell()) {
    return;
  }
  if (mountObserver) {
    return;
  }
  mountObserver = new MutationObserver(() => {
    if (tryMountIntoPlayerShell() && mountObserver) {
      mountObserver.disconnect();
      mountObserver = null;
    }
  });
  mountObserver.observe(document.body, { childList: true, subtree: true });
};

const unmountDom = () => {
  if (mountObserver) {
    mountObserver.disconnect();
    mountObserver = null;
  }
  if (tickerEl) {
    tickerEl.remove();
    tickerEl = null;
  }
  if (toggleBtnEl) {
    toggleBtnEl.remove();
    toggleBtnEl = null;
  }
  micIconEl = null;
  currentSpanEl = null;
  nextSpanEl = null;
  lastRenderedIdx = -2;
  lastRenderedTrackKey = '';
  lastRenderedPlaying = null;
  lastRenderedVisible = null;

  if (typeof document !== 'undefined') {
    document.getElementById(TICKER_ID)?.remove();
    document.getElementById(TOGGLE_BTN_ID)?.remove();
    document.getElementById(STYLE_EL_ID)?.remove();
  }
};

const fetchLrclibFallback = async (
  api: NuclearPluginAPI,
  track: Track,
): Promise<LrcLine[]> => {
  if (Date.now() < lrclibCooldownUntil) {
    return [];
  }

  const artist = (track.artists?.[0]?.name ?? '').trim();
  const rawTitle = (track.title ?? '').trim();
  const cleanedTitle = cleanSearchTitle(rawTitle) || rawTitle;
  if (!cleanedTitle) {
    return [];
  }

  const urls: string[] = [];
  if (artist) {
    urls.push(
      `https://lrclib.net/api/search?artist_name=${encodeURIComponent(artist)}&track_name=${encodeURIComponent(cleanedTitle)}`,
    );
  }
  const fullQ = artist ? `${artist} ${cleanedTitle}` : cleanedTitle;
  urls.push(`https://lrclib.net/api/search?q=${encodeURIComponent(fullQ)}`);

  for (const url of urls) {
    try {
      const res = await api.Http.fetch(url, {
        headers: {
          'User-Agent': 'NuclearMiniLyricsPlugin/1.0.0',
          Accept: 'application/json',
        },
      });
      if (res.status === 429 || res.status >= 500) {
        lrclibFailures++;
        const backoffMs = Math.min(
          10 * 60 * 1000,
          15_000 * Math.pow(2, lrclibFailures - 1),
        );
        lrclibCooldownUntil = Date.now() + backoffMs;
        return [];
      }
      if (!res.ok) {
        continue;
      }
      lrclibFailures = 0;
      const results = JSON.parse(await res.text()) as LrcLibResult[];
      if (!Array.isArray(results) || results.length === 0) {
        continue;
      }
      const best = pickBestLrcCandidate(results, track);
      if (best?.syncedLyrics) {
        const parsed = parseLrc(best.syncedLyrics);
        if (parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // Try next query variant
    }
  }

  return [];
};

const resolveLyricsForTrack = async (
  api: NuclearPluginAPI,
  track: Track | null,
) => {
  const seq = ++fetchSeq;
  if (!track) {
    runtime.synced = [];
    updateTickerLive();
    return;
  }

  const cacheKey = getTrackCacheKey(track);
  const cached = syncedCache.get(cacheKey);
  if (cached) {
    runtime.synced = cached;
    updateTickerLive();
    return;
  }

  runtime.synced = [];
  updateTickerLive();

  let synced: LrcLine[] = [];
  let isInstrumental = false;

  try {
    const attributed = await api.Lyrics.getLyricsForTrack(track);
    if (seq !== fetchSeq) {
      return;
    }

    for (const entry of attributed) {
      const lyr = entry.lyrics;
      if (lyr.type === 'lineSynced' || lyr.type === 'wordSynced') {
        const parsed = lyr.sections
          .flatMap((section) => section.lines)
          .map((line) => ({
            timeSec: line.startMs / 1000,
            text: line.segments
              .map((seg) => seg.text)
              .join('')
              .trim(),
          }))
          .filter((line) => Number.isFinite(line.timeSec) && line.text.length > 0)
          .sort((a, b) => a.timeSec - b.timeSec);
        if (parsed.length > 0) {
          synced = parsed;
          break;
        }
      } else if (lyr.type === 'instrumental') {
        isInstrumental = true;
      }
    }

    if (
      synced.length === 0 &&
      !isInstrumental &&
      runtime.config.useLrclibFallback
    ) {
      synced = await fetchLrclibFallback(api, track);
    }
  } catch (err) {
    api.Logger.warn(
      `Mini Lyrics lookup error: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (runtime.config.useLrclibFallback) {
      synced = await fetchLrclibFallback(api, track);
    }
  }

  if (seq !== fetchSeq) {
    return;
  }

  if (synced.length > 0) {
    putCache(cacheKey, synced);
  }
  runtime.synced = synced;
  updateTickerLive();
};

const registerSettings = async (api: NuclearPluginAPI) => {
  await api.Settings.register([
    {
      id: SETTING_IDS.ENABLED,
      title: 'Show live lyric bar above player bar',
      description: 'Displays the current synced lyric line above the seek bar',
      category: 'plugins',
      kind: 'boolean',
      default: DEFAULT_CONFIG.enabled,
      widget: { type: 'toggle' },
    },
    {
      id: SETTING_IDS.SHOW_NEXT_LINE,
      title: 'Show next lyric line preview',
      description: 'Displays a subtle preview of the upcoming lyric line',
      category: 'plugins',
      kind: 'boolean',
      default: DEFAULT_CONFIG.showNextLine,
      widget: { type: 'toggle' },
    },
    {
      id: SETTING_IDS.FONT_SIZE,
      title: 'Lyric bar text size',
      category: 'plugins',
      kind: 'number',
      default: DEFAULT_CONFIG.fontSize,
      min: 11,
      max: 18,
      step: 1,
      unit: 'px',
      widget: { type: 'slider', min: 11, max: 18, step: 1, unit: 'px' },
    },
    {
      id: SETTING_IDS.USE_LRCLIB,
      title: 'Use LRCLIB fallback for synced lyrics',
      description:
        'Query lrclib.net when installed lyrics providers have no synced lyrics',
      category: 'plugins',
      kind: 'boolean',
      default: DEFAULT_CONFIG.useLrclibFallback,
      widget: { type: 'toggle' },
    },
  ]);
};

const loadConfigFromSettings = async (api: NuclearPluginAPI) => {
  const [enabled, showNextLine, fontSize, useLrclibFallback] =
    await Promise.all([
      api.Settings.get<boolean>(SETTING_IDS.ENABLED),
      api.Settings.get<boolean>(SETTING_IDS.SHOW_NEXT_LINE),
      api.Settings.get<number>(SETTING_IDS.FONT_SIZE),
      api.Settings.get<boolean>(SETTING_IDS.USE_LRCLIB),
    ]);

  runtime.config = {
    enabled: enabled ?? DEFAULT_CONFIG.enabled,
    showNextLine: showNextLine ?? DEFAULT_CONFIG.showNextLine,
    fontSize:
      typeof fontSize === 'number' ? fontSize : DEFAULT_CONFIG.fontSize,
    useLrclibFallback: useLrclibFallback ?? DEFAULT_CONFIG.useLrclibFallback,
  };
};

const teardown = () => {
  if (interpolationTimer) {
    clearInterval(interpolationTimer);
    interpolationTimer = null;
  }
  for (const unsub of unsubscribers) {
    try {
      unsub();
    } catch {
      // Ignore cleanup errors
    }
  }
  unsubscribers = [];
  unmountDom();
  activeApi = null;
};

const miniLyricsPlugin: NuclearPlugin = {
  async onLoad(api: NuclearPluginAPI) {
    await registerSettings(api);
  },

  async onEnable(api: NuclearPluginAPI) {
    teardown();
    activeApi = api;
    await registerSettings(api);
    await loadConfigFromSettings(api);

    ensureDomMounted();

    const subscribeSetting = <T,>(
      id: string,
      apply: (val: T | undefined) => void,
    ) => {
      unsubscribers.push(
        api.Settings.subscribe(id, (v) => {
          apply(v as T | undefined);
          syncTickerStyleFromConfig();
          lastRenderedIdx = -2;
          updateTickerLive();
        }),
      );
    };

    subscribeSetting<boolean>(SETTING_IDS.ENABLED, (v) => {
      runtime.config.enabled = v ?? DEFAULT_CONFIG.enabled;
    });
    subscribeSetting<boolean>(SETTING_IDS.SHOW_NEXT_LINE, (v) => {
      runtime.config.showNextLine = v ?? DEFAULT_CONFIG.showNextLine;
    });
    subscribeSetting<number>(SETTING_IDS.FONT_SIZE, (v) => {
      if (typeof v === 'number') {
        runtime.config.fontSize = v;
      }
    });
    subscribeSetting<boolean>(SETTING_IDS.USE_LRCLIB, (v) => {
      runtime.config.useLrclibFallback = v ?? DEFAULT_CONFIG.useLrclibFallback;
    });

    const handleQueueItem = (item: QueueItem | undefined) => {
      const nextId = item?.id ?? null;
      const nextTrack = item?.track ?? null;
      if (
        nextId === runtime.itemId &&
        nextTrack?.title === runtime.track?.title
      ) {
        return;
      }
      runtime.itemId = nextId;
      runtime.track = nextTrack;
      void resolveLyricsForTrack(api, nextTrack);
    };

    unsubscribers.push(api.Queue.subscribeToCurrentItem(handleQueueItem));
    unsubscribers.push(
      api.Playback.subscribe((state) => {
        runtime.playback = state;
        lastPlaybackUpdateAt = Date.now();
        updateTickerLive();
      }),
    );

    const [currentItem, playbackState] = await Promise.all([
      api.Queue.getCurrentItem(),
      api.Playback.getState(),
    ]);
    runtime.playback = playbackState;
    lastPlaybackUpdateAt = Date.now();
    handleQueueItem(currentItem);
    updateTickerLive();

    interpolationTimer = setInterval(() => {
      if (
        !runtime.config.enabled ||
        runtime.playback.status !== 'playing' ||
        runtime.synced.length === 0
      ) {
        return;
      }
      updateTickerLive();
    }, 150);
  },

  onDisable() {
    teardown();
  },

  onUnload() {
    teardown();
  },
};

export default miniLyricsPlugin;
