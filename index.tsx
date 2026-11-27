import React, { useEffect, useState } from 'react';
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

type ResolvedLyrics = {
  synced: LrcLine[];
  plain: string[];
  source: string;
};

type OverlayMode = 'bar' | 'card';
type DockPosition = 'bottom' | 'top';

type PluginConfig = {
  enabled: boolean;
  mode: OverlayMode;
  position: DockPosition;
  fontSize: number;
  opacity: number;
  showControls: boolean;
  showNextLine: boolean;
  useLrclibFallback: boolean;
};

const SETTING_IDS = {
  ENABLED: 'enabled',
  MODE: 'mode',
  POSITION: 'position',
  FONT_SIZE: 'fontSize',
  OPACITY: 'opacity',
  SHOW_CONTROLS: 'showControls',
  SHOW_NEXT_LINE: 'showNextLine',
  USE_LRCLIB: 'useLrclibFallback',
  QUICK_CONTROLS: 'quickControls',
} as const;

const WIDGET_ID = 'mini-lyrics-settings-widget';
const VIEW_ID = 'mini-lyrics';
const OVERLAY_ROOT_ID = 'nuclear-mini-lyrics-overlay-root';
const STYLE_EL_ID = 'nuclear-mini-lyrics-styles';
const MAX_CACHE_ENTRIES = 40;

const DEFAULT_CONFIG: PluginConfig = {
  enabled: true,
  mode: 'bar',
  position: 'bottom',
  fontSize: 15,
  opacity: 92,
  showControls: true,
  showNextLine: true,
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
  requireSynced: boolean,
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
    if (requireSynced && !candidate.syncedLyrics) {
      continue;
    }
    if (!requireSynced && !candidate.plainLyrics) {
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

const lyricsCache = new Map<string, ResolvedLyrics>();
let lrclibCooldownUntil = 0;
let lrclibFailures = 0;

const getTrackCacheKey = (track: Track): string => {
  const artist = normalizeMatchText(
    track.artists?.map((a) => a.name).join(' ') ?? '',
  );
  const title = normalizeMatchText(track.title ?? '');
  return `${artist}::${title}`;
};

const putCache = (key: string, value: ResolvedLyrics) => {
  if (lyricsCache.has(key)) {
    lyricsCache.delete(key);
  }
  lyricsCache.set(key, value);
  if (lyricsCache.size > MAX_CACHE_ENTRIES) {
    const oldest = lyricsCache.keys().next().value;
    if (oldest !== undefined) {
      lyricsCache.delete(oldest);
    }
  }
};

type StateSnapshot = {
  config: PluginConfig;
  track: Track | null;
  itemId: string | null;
  playback: PlaybackState;
  lyrics: ResolvedLyrics | null;
  loading: boolean;
  offsetSec: number;
  dragPos: { x: number; y: number } | null;
};

const runtime: StateSnapshot = {
  config: { ...DEFAULT_CONFIG },
  track: null,
  itemId: null,
  playback: { status: 'stopped', seek: 0, duration: 0 },
  lyrics: null,
  loading: false,
  offsetSec: 0,
  dragPos: null,
};

let lastPlaybackUpdateAt = Date.now();
let fetchSeq = 0;
let activeApi: NuclearPluginAPI | null = null;
let interpolationTimer: ReturnType<typeof setInterval> | null = null;
let unsubscribers: Array<() => void> = [];
const stateListeners = new Set<() => void>();

const notifyListeners = () => {
  for (const listener of stateListeners) {
    try {
      listener();
    } catch {
      // Ignore listener failure
    }
  }
};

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

const fetchLrclibFallback = async (
  api: NuclearPluginAPI,
  track: Track,
): Promise<ResolvedLyrics | null> => {
  if (Date.now() < lrclibCooldownUntil) {
    return null;
  }

  const artist = (track.artists?.[0]?.name ?? '').trim();
  const rawTitle = (track.title ?? '').trim();
  const cleanedTitle = cleanSearchTitle(rawTitle) || rawTitle;
  if (!cleanedTitle) {
    return null;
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
        return null;
      }
      if (!res.ok) {
        continue;
      }
      lrclibFailures = 0;
      const bodyText = await res.text();
      const results = JSON.parse(bodyText) as LrcLibResult[];
      if (!Array.isArray(results) || results.length === 0) {
        continue;
      }

      const bestSynced = pickBestLrcCandidate(results, track, true);
      if (bestSynced?.syncedLyrics) {
        const parsed = parseLrc(bestSynced.syncedLyrics);
        if (parsed.length > 0) {
          return { synced: parsed, plain: [], source: 'LRCLIB' };
        }
      }

      const bestPlain = pickBestLrcCandidate(results, track, false);
      if (bestPlain?.plainLyrics) {
        const plain = bestPlain.plainLyrics
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean);
        if (plain.length > 0) {
          return { synced: [], plain, source: 'LRCLIB (unsynced)' };
        }
      }
    } catch {
      // Try next query
    }
  }

  return null;
};

const resolveLyricsForCurrentTrack = async (
  api: NuclearPluginAPI,
  track: Track | null,
) => {
  const seq = ++fetchSeq;
  if (!track) {
    runtime.lyrics = null;
    runtime.loading = false;
    syncOverlayStructure();
    notifyListeners();
    return;
  }

  const cacheKey = getTrackCacheKey(track);
  const cached = lyricsCache.get(cacheKey);
  if (cached) {
    runtime.lyrics = cached;
    runtime.loading = false;
    syncOverlayStructure();
    notifyListeners();
    return;
  }

  runtime.lyrics = null;
  runtime.loading = true;
  syncOverlayStructure();
  notifyListeners();

  let resolved: ResolvedLyrics | null = null;

  try {
    const attributed = await api.Lyrics.getLyricsForTrack(track);
    if (seq !== fetchSeq) {
      return;
    }

    let plainFallback: ResolvedLyrics | null = null;
    let isInstrumental = false;

    for (const entry of attributed) {
      const lyr = entry.lyrics;
      const source = entry.providerName || 'Nuclear Lyrics';

      if (lyr.type === 'lineSynced' || lyr.type === 'wordSynced') {
        const parsed: LrcLine[] = lyr.sections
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
          resolved = { synced: parsed, plain: [], source };
          break;
        }
      } else if (lyr.type === 'plain') {
        if (!plainFallback) {
          const plain = lyr.sections
            .flatMap((section) => section.lines)
            .map((line) =>
              line.segments
                .map((seg) => seg.text)
                .join('')
                .trim(),
            )
            .filter(Boolean);
          if (plain.length > 0) {
            plainFallback = { synced: [], plain, source };
          }
        }
      } else if (lyr.type === 'instrumental') {
        isInstrumental = true;
        if (!plainFallback) {
          plainFallback = { synced: [], plain: ['Instrumental'], source };
        }
      }
    }

    if (!resolved && !isInstrumental && runtime.config.useLrclibFallback) {
      resolved = await fetchLrclibFallback(api, track);
    }

    if (!resolved) {
      resolved = plainFallback;
    }
  } catch (err) {
    api.Logger.warn(
      `Mini Lyrics lookup error: ${err instanceof Error ? err.message : String(err)}`,
    );
    if (runtime.config.useLrclibFallback) {
      resolved = await fetchLrclibFallback(api, track);
    }
  }

  if (seq !== fetchSeq) {
    return;
  }

  runtime.loading = false;
  if (resolved) {
    putCache(cacheKey, resolved);
    runtime.lyrics = resolved;
  } else {
    runtime.lyrics = null;
  }
  syncOverlayStructure();
  notifyListeners();
};

type OverlayRefs = {
  mode: OverlayMode;
  trackKey: string;
  lyricsRef: ResolvedLyrics | null;
  loading: boolean;
  showControls: boolean;
  showNextLine: boolean;
  fontSize: number;
  playPauseBtn: HTMLButtonElement | null;
  lastStatus: PlaybackState['status'] | null;
  lastActiveIdx: number;
  mainSpan: HTMLSpanElement | null;
  nextSpan: HTMLSpanElement | null;
  progressWrap: HTMLDivElement | null;
  progressFill: HTMLDivElement | null;
  lastPctStr: string;
  lineButtons: HTMLButtonElement[];
  offsetLabelBtn: HTMLButtonElement | null;
  lastOffsetSec: number;
};

let overlayEl: HTMLDivElement | null = null;
let overlayRefs: OverlayRefs | null = null;
let dragCleanup: (() => void) | null = null;
let lastNotifiedActiveIdx = -2;
let lastNotifiedStatus: PlaybackState['status'] | null = null;

const getCurrentActiveIdx = (): number => {
  const synced = runtime.lyrics?.synced ?? [];
  if (synced.length === 0) {
    return -1;
  }
  return getActiveLyricIndex(synced, getEffectiveSeekSec() + runtime.offsetSec);
};

const notifyIfChanged = () => {
  const activeIdx = getCurrentActiveIdx();
  const status = runtime.playback.status;
  if (activeIdx === lastNotifiedActiveIdx && status === lastNotifiedStatus) {
    return;
  }
  lastNotifiedActiveIdx = activeIdx;
  lastNotifiedStatus = status;
  notifyListeners();
};

const ensureStyles = () => {
  if (typeof document === 'undefined') {
    return;
  }
  if (document.getElementById(STYLE_EL_ID)) {
    return;
  }
  const style = document.createElement('style');
  style.id = STYLE_EL_ID;
  style.textContent = `
    #${OVERLAY_ROOT_ID} {
      position: fixed;
      z-index: 9998;
      font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      color: var(--foreground, #f4f4f5);
      user-select: none;
      box-sizing: border-box;
    }
    #${OVERLAY_ROOT_ID} * {
      box-sizing: border-box;
    }
    .nml-surface {
      background: var(--background, #14161b);
      border: 1px solid var(--border, rgba(255, 255, 255, 0.14));
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
    }
    .nml-btn {
      background: transparent;
      border: 1px solid transparent;
      color: inherit;
      cursor: pointer;
      border-radius: 6px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      padding: 3px 6px;
      font-size: 12px;
      line-height: 1;
      opacity: 0.78;
      transition: background 0.15s ease, opacity 0.15s ease;
    }
    .nml-btn:hover {
      background: rgba(255, 255, 255, 0.1);
      opacity: 1;
    }
    .nml-line-btn {
      width: 100%;
      text-align: left;
      background: transparent;
      border: none;
      color: inherit;
      cursor: pointer;
      padding: 6px 10px;
      border-radius: 6px;
      transition: background 0.15s ease, opacity 0.15s ease;
      line-height: 1.4;
      display: block;
    }
    .nml-line-btn:hover {
      background: rgba(255, 255, 255, 0.08);
    }
    .nml-line-active {
      background: rgba(255, 255, 255, 0.1);
      color: var(--primary, #22c55e);
      font-weight: 700;
    }
  `;
  document.head.appendChild(style);
};

const makeBtn = (
  label: string,
  title: string,
  onClick: (e: MouseEvent) => void,
): HTMLButtonElement => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'nml-btn';
  btn.textContent = label;
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick(e);
  });
  return btn;
};

const attachDrag = (handle: HTMLElement, root: HTMLElement) => {
  const onPointerDown = (e: PointerEvent) => {
    if ((e.target as HTMLElement)?.closest('button')) {
      return;
    }
    const rect = root.getBoundingClientRect();
    const offsetX = e.clientX - rect.left;
    const offsetY = e.clientY - rect.top;

    const onMove = (moveEvt: PointerEvent) => {
      const maxX = Math.max(8, window.innerWidth - rect.width - 8);
      const maxY = Math.max(8, window.innerHeight - rect.height - 8);
      const nextX = Math.min(maxX, Math.max(8, moveEvt.clientX - offsetX));
      const nextY = Math.min(maxY, Math.max(8, moveEvt.clientY - offsetY));
      runtime.dragPos = { x: nextX, y: nextY };
      root.style.left = `${nextX}px`;
      root.style.top = `${nextY}px`;
      root.style.bottom = 'auto';
      root.style.right = 'auto';
      root.style.transform = 'none';
    };

    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  handle.addEventListener('pointerdown', onPointerDown);
  return () => {
    handle.removeEventListener('pointerdown', onPointerDown);
  };
};

const removeOverlayDom = () => {
  if (dragCleanup) {
    dragCleanup();
    dragCleanup = null;
  }
  overlayRefs = null;
  if (overlayEl) {
    overlayEl.remove();
    overlayEl = null;
  }
  if (typeof document !== 'undefined') {
    const existing = document.getElementById(OVERLAY_ROOT_ID);
    existing?.remove();
    const styleEl = document.getElementById(STYLE_EL_ID);
    styleEl?.remove();
  }
};

const applyOverlayPosition = (root: HTMLDivElement) => {
  root.style.opacity = String(
    Math.min(1, Math.max(0.5, runtime.config.opacity / 100)),
  );
  if (runtime.dragPos) {
    root.style.left = `${runtime.dragPos.x}px`;
    root.style.top = `${runtime.dragPos.y}px`;
    root.style.bottom = 'auto';
    root.style.right = 'auto';
    root.style.transform = 'none';
    return;
  }

  root.style.left = '50%';
  root.style.right = 'auto';
  root.style.transform = 'translateX(-50%)';
  if (runtime.config.position === 'top') {
    root.style.top = '56px';
    root.style.bottom = 'auto';
  } else {
    root.style.bottom = '88px';
    root.style.top = 'auto';
  }
};

const updateOverlayLive = () => {
  const refs = overlayRefs;
  if (!refs || !overlayEl || !runtime.config.enabled || !runtime.track) {
    return;
  }

  const status = runtime.playback.status;
  if (refs.playPauseBtn && status !== refs.lastStatus) {
    refs.lastStatus = status;
    const isPlaying = status === 'playing';
    refs.playPauseBtn.textContent = isPlaying ? '⏸' : '▶';
    refs.playPauseBtn.title = isPlaying ? 'Pause' : 'Play';
    refs.playPauseBtn.setAttribute('aria-label', isPlaying ? 'Pause' : 'Play');
  }

  const synced = runtime.lyrics?.synced ?? [];
  const plain = runtime.lyrics?.plain ?? [];
  const effectiveSeek = getEffectiveSeekSec() + runtime.offsetSec;
  const activeIdx = getActiveLyricIndex(synced, effectiveSeek);

  if (refs.mode === 'bar') {
    if (refs.progressWrap && refs.progressFill) {
      if (runtime.playback.duration > 0) {
        refs.progressWrap.style.display = 'block';
        const pct = Math.min(
          100,
          Math.max(
            0,
            (getEffectiveSeekSec() / runtime.playback.duration) * 100,
          ),
        );
        const pctStr = `${(Math.round(pct * 5) / 5).toFixed(1)}%`;
        if (pctStr !== refs.lastPctStr) {
          refs.lastPctStr = pctStr;
          refs.progressFill.style.width = pctStr;
        }
      } else if (refs.lastPctStr !== 'hidden') {
        refs.lastPctStr = 'hidden';
        refs.progressWrap.style.display = 'none';
      }
    }

    if (activeIdx !== refs.lastActiveIdx && !runtime.loading) {
      refs.lastActiveIdx = activeIdx;
      const currentLine = activeIdx >= 0 ? synced[activeIdx] : synced[0];
      const nextLine =
        activeIdx >= 0 && activeIdx + 1 < synced.length
          ? synced[activeIdx + 1]
          : undefined;

      if (refs.mainSpan) {
        if (currentLine) {
          refs.mainSpan.textContent = currentLine.text;
          refs.mainSpan.style.opacity = '1';
        } else if (plain.length > 0) {
          refs.mainSpan.textContent = plain[0];
          refs.mainSpan.style.opacity = '1';
        } else {
          refs.mainSpan.textContent = `${runtime.track.title} — No synced lyrics`;
          refs.mainSpan.style.opacity = '0.65';
        }
      }
      if (refs.nextSpan) {
        if (refs.showNextLine && nextLine?.text) {
          refs.nextSpan.textContent = `• ${nextLine.text}`;
          refs.nextSpan.style.display = 'inline';
        } else {
          refs.nextSpan.textContent = '';
          refs.nextSpan.style.display = 'none';
        }
      }
    }
    return;
  }

  if (refs.offsetLabelBtn && runtime.offsetSec !== refs.lastOffsetSec) {
    refs.lastOffsetSec = runtime.offsetSec;
    refs.offsetLabelBtn.textContent = `${runtime.offsetSec >= 0 ? '+' : ''}${runtime.offsetSec.toFixed(1)}s`;
  }

  if (activeIdx !== refs.lastActiveIdx && synced.length > 0) {
    const prevIdx = refs.lastActiveIdx;
    refs.lastActiveIdx = activeIdx;

    if (prevIdx >= 0 && prevIdx < refs.lineButtons.length) {
      const prevBtn = refs.lineButtons[prevIdx];
      prevBtn.className = 'nml-line-btn';
    }
    for (let i = 0; i < refs.lineButtons.length; i++) {
      const btn = refs.lineButtons[i];
      if (i === activeIdx) {
        btn.className = 'nml-line-btn nml-line-active';
        btn.style.opacity = '1';
      } else {
        btn.style.opacity = i < activeIdx ? '0.45' : '0.78';
      }
    }
    if (activeIdx >= 0 && activeIdx < refs.lineButtons.length) {
      refs.lineButtons[activeIdx].scrollIntoView({
        block: 'center',
        behavior: 'smooth',
      });
    }
  }
};

const syncOverlayStructure = () => {
  if (typeof document === 'undefined') {
    return;
  }
  if (!runtime.config.enabled || !runtime.track || !activeApi) {
    if (overlayEl) {
      overlayEl.style.display = 'none';
    }
    return;
  }

  ensureStyles();

  const isFirstMount = !overlayEl;
  if (!overlayEl) {
    overlayEl = document.createElement('div');
    overlayEl.id = OVERLAY_ROOT_ID;
    document.body.appendChild(overlayEl);
  }
  overlayEl.style.display = 'block';
  if (isFirstMount) {
    applyOverlayPosition(overlayEl);
  }

  const trackKey = `${runtime.itemId ?? ''}::${runtime.track.title ?? ''}`;
  const refs = overlayRefs;
  if (
    refs &&
    refs.mode === runtime.config.mode &&
    refs.trackKey === trackKey &&
    refs.lyricsRef === runtime.lyrics &&
    refs.loading === runtime.loading &&
    refs.showControls === runtime.config.showControls &&
    refs.showNextLine === runtime.config.showNextLine &&
    refs.fontSize === runtime.config.fontSize
  ) {
    updateOverlayLive();
    return;
  }

  if (dragCleanup) {
    dragCleanup();
    dragCleanup = null;
  }

  while (overlayEl.firstChild) {
    overlayEl.removeChild(overlayEl.firstChild);
  }

  const api = activeApi;
  const synced = runtime.lyrics?.synced ?? [];
  const plain = runtime.lyrics?.plain ?? [];

  const nextRefs: OverlayRefs = {
    mode: runtime.config.mode,
    trackKey,
    lyricsRef: runtime.lyrics,
    loading: runtime.loading,
    showControls: runtime.config.showControls,
    showNextLine: runtime.config.showNextLine,
    fontSize: runtime.config.fontSize,
    playPauseBtn: null,
    lastStatus: null,
    lastActiveIdx: -2,
    mainSpan: null,
    nextSpan: null,
    progressWrap: null,
    progressFill: null,
    lastPctStr: '',
    lineButtons: [],
    offsetLabelBtn: null,
    lastOffsetSec: Number.NaN,
  };

  if (runtime.config.mode === 'bar') {
    const bar = document.createElement('div');
    bar.className = 'nml-surface';
    bar.style.borderRadius = '999px';
    bar.style.padding = '6px 14px';
    bar.style.minWidth = '300px';
    bar.style.maxWidth = 'min(680px, calc(100vw - 24px))';
    bar.style.display = 'flex';
    bar.style.alignItems = 'center';
    bar.style.gap = '10px';
    bar.style.cursor = 'grab';
    bar.style.position = 'relative';
    bar.style.overflow = 'hidden';

    const mic = document.createElement('span');
    mic.textContent = '♪';
    mic.style.color = 'var(--primary, #22c55e)';
    mic.style.fontWeight = '800';
    mic.style.fontSize = `${runtime.config.fontSize}px`;
    bar.appendChild(mic);

    const textWrap = document.createElement('div');
    textWrap.style.flex = '1';
    textWrap.style.minWidth = '0';
    textWrap.style.display = 'flex';
    textWrap.style.alignItems = 'baseline';
    textWrap.style.gap = '8px';

    const mainSpan = document.createElement('span');
    mainSpan.style.fontSize = `${runtime.config.fontSize}px`;
    mainSpan.style.fontWeight = '600';
    mainSpan.style.whiteSpace = 'nowrap';
    mainSpan.style.overflow = 'hidden';
    mainSpan.style.textOverflow = 'ellipsis';
    if (runtime.loading) {
      mainSpan.textContent = `Loading lyrics for ${runtime.track.title}...`;
      mainSpan.style.opacity = '0.7';
    }
    textWrap.appendChild(mainSpan);
    nextRefs.mainSpan = mainSpan;

    if (runtime.config.showNextLine) {
      const nextSpan = document.createElement('span');
      nextSpan.style.fontSize = `${Math.max(11, runtime.config.fontSize - 2)}px`;
      nextSpan.style.opacity = '0.5';
      nextSpan.style.whiteSpace = 'nowrap';
      nextSpan.style.overflow = 'hidden';
      nextSpan.style.textOverflow = 'ellipsis';
      nextSpan.style.maxWidth = '200px';
      nextSpan.style.display = 'none';
      textWrap.appendChild(nextSpan);
      nextRefs.nextSpan = nextSpan;
    }

    bar.appendChild(textWrap);

    const actions = document.createElement('div');
    actions.style.display = 'flex';
    actions.style.alignItems = 'center';
    actions.style.gap = '2px';
    actions.style.flexShrink = '0';

    if (runtime.config.showControls) {
      actions.appendChild(
        makeBtn('⏮', 'Previous track', () => {
          void api.Queue.goToPrevious();
        }),
      );
      const playBtn = makeBtn('▶', 'Play', () => {
        void api.Playback.toggle();
      });
      nextRefs.playPauseBtn = playBtn;
      actions.appendChild(playBtn);
      actions.appendChild(
        makeBtn('⏭', 'Next track', () => {
          void api.Queue.goToNext();
        }),
      );
    }

    actions.appendChild(
      makeBtn('⤢', 'Expand Mini Lyrics Card', () => {
        runtime.config.mode = 'card';
        void api.Settings.set(SETTING_IDS.MODE, 'card');
        syncOverlayStructure();
        notifyListeners();
      }),
    );
    actions.appendChild(
      makeBtn('✕', 'Hide Mini Lyrics', () => {
        runtime.config.enabled = false;
        void api.Settings.set(SETTING_IDS.ENABLED, false);
        syncOverlayStructure();
        notifyListeners();
      }),
    );

    bar.appendChild(actions);

    const progress = document.createElement('div');
    progress.style.position = 'absolute';
    progress.style.left = '14px';
    progress.style.right = '14px';
    progress.style.bottom = '0';
    progress.style.height = '2px';
    progress.style.background = 'rgba(255,255,255,0.08)';
    progress.style.display = 'none';
    const fill = document.createElement('div');
    fill.style.height = '100%';
    fill.style.width = '0%';
    fill.style.background = 'var(--primary, #22c55e)';
    progress.appendChild(fill);
    bar.appendChild(progress);
    nextRefs.progressWrap = progress;
    nextRefs.progressFill = fill;

    overlayEl.appendChild(bar);
    dragCleanup = attachDrag(bar, overlayEl);
    overlayRefs = nextRefs;
    updateOverlayLive();
    return;
  }

  const card = document.createElement('div');
  card.className = 'nml-surface';
  card.style.width = 'min(340px, calc(100vw - 24px))';
  card.style.height = 'min(420px, calc(100vh - 100px))';
  card.style.borderRadius = '14px';
  card.style.display = 'flex';
  card.style.flexDirection = 'column';
  card.style.overflow = 'hidden';

  const header = document.createElement('div');
  header.style.display = 'flex';
  header.style.alignItems = 'center';
  header.style.justifyContent = 'space-between';
  header.style.gap = '8px';
  header.style.padding = '10px 12px';
  header.style.borderBottom =
    '1px solid var(--border, rgba(255, 255, 255, 0.12))';
  header.style.cursor = 'grab';

  const titleBox = document.createElement('div');
  titleBox.style.minWidth = '0';
  titleBox.style.flex = '1';

  const titleEl = document.createElement('div');
  titleEl.textContent = runtime.track.title;
  titleEl.style.fontWeight = '700';
  titleEl.style.fontSize = '13px';
  titleEl.style.whiteSpace = 'nowrap';
  titleEl.style.overflow = 'hidden';
  titleEl.style.textOverflow = 'ellipsis';

  const artistEl = document.createElement('div');
  artistEl.textContent =
    runtime.track.artists?.map((a) => a.name).join(', ') || 'Unknown Artist';
  artistEl.style.fontSize = '11px';
  artistEl.style.opacity = '0.68';
  artistEl.style.whiteSpace = 'nowrap';
  artistEl.style.overflow = 'hidden';
  artistEl.style.textOverflow = 'ellipsis';

  titleBox.appendChild(titleEl);
  titleBox.appendChild(artistEl);
  header.appendChild(titleBox);

  const headerBtns = document.createElement('div');
  headerBtns.style.display = 'flex';
  headerBtns.style.alignItems = 'center';
  headerBtns.style.gap = '2px';
  headerBtns.appendChild(
    makeBtn('⤡', 'Collapse to Lyric Bar', () => {
      runtime.config.mode = 'bar';
      void api.Settings.set(SETTING_IDS.MODE, 'bar');
      syncOverlayStructure();
      notifyListeners();
    }),
  );
  headerBtns.appendChild(
    makeBtn('✕', 'Hide Mini Lyrics', () => {
      runtime.config.enabled = false;
      void api.Settings.set(SETTING_IDS.ENABLED, false);
      syncOverlayStructure();
      notifyListeners();
    }),
  );
  header.appendChild(headerBtns);
  card.appendChild(header);

  const body = document.createElement('div');
  body.style.flex = '1';
  body.style.overflowY = 'auto';
  body.style.padding = '10px 8px';
  body.style.display = 'flex';
  body.style.flexDirection = 'column';
  body.style.gap = '2px';

  if (runtime.loading) {
    const loadingEl = document.createElement('div');
    loadingEl.textContent = 'Searching synced lyrics...';
    loadingEl.style.padding = '24px 12px';
    loadingEl.style.textAlign = 'center';
    loadingEl.style.fontSize = '13px';
    loadingEl.style.opacity = '0.68';
    body.appendChild(loadingEl);
  } else if (synced.length > 0) {
    synced.forEach((line) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'nml-line-btn';
      btn.style.fontSize = `${runtime.config.fontSize}px`;
      btn.style.opacity = '0.78';
      btn.textContent = line.text;
      btn.title = 'Click to seek to this line';
      btn.addEventListener('click', () => {
        void api.Playback.seekTo(Math.max(0, line.timeSec - runtime.offsetSec));
      });
      nextRefs.lineButtons.push(btn);
      body.appendChild(btn);
    });
  } else if (plain.length > 0) {
    for (const lineText of plain) {
      const p = document.createElement('div');
      p.textContent = lineText;
      p.style.padding = '4px 10px';
      p.style.fontSize = `${runtime.config.fontSize}px`;
      p.style.opacity = '0.85';
      body.appendChild(p);
    }
  } else {
    const emptyEl = document.createElement('div');
    emptyEl.textContent = 'No lyrics found for this track.';
    emptyEl.style.padding = '24px 12px';
    emptyEl.style.textAlign = 'center';
    emptyEl.style.fontSize = '13px';
    emptyEl.style.opacity = '0.68';
    body.appendChild(emptyEl);
  }

  card.appendChild(body);

  const footer = document.createElement('div');
  footer.style.display = 'flex';
  footer.style.alignItems = 'center';
  footer.style.justifyContent = 'space-between';
  footer.style.padding = '8px 10px';
  footer.style.borderTop =
    '1px solid var(--border, rgba(255, 255, 255, 0.12))';
  footer.style.fontSize = '11px';

  const offsetControls = document.createElement('div');
  offsetControls.style.display = 'flex';
  offsetControls.style.alignItems = 'center';
  offsetControls.style.gap = '4px';

  offsetControls.appendChild(
    makeBtn('−0.5s', 'Delay lyrics by 0.5s', () => {
      runtime.offsetSec = Number((runtime.offsetSec - 0.5).toFixed(1));
      updateOverlayLive();
      notifyListeners();
    }),
  );
  const offsetLabel = makeBtn('+0.0s', 'Reset timing offset', () => {
    runtime.offsetSec = 0;
    updateOverlayLive();
    notifyListeners();
  });
  nextRefs.offsetLabelBtn = offsetLabel;
  offsetControls.appendChild(offsetLabel);
  offsetControls.appendChild(
    makeBtn('+0.5s', 'Advance lyrics by 0.5s', () => {
      runtime.offsetSec = Number((runtime.offsetSec + 0.5).toFixed(1));
      updateOverlayLive();
      notifyListeners();
    }),
  );
  footer.appendChild(offsetControls);

  if (runtime.config.showControls) {
    const playbackControls = document.createElement('div');
    playbackControls.style.display = 'flex';
    playbackControls.style.alignItems = 'center';
    playbackControls.style.gap = '2px';
    playbackControls.appendChild(
      makeBtn('⏮', 'Previous track', () => {
        void api.Queue.goToPrevious();
      }),
    );
    const playBtn = makeBtn('▶', 'Play', () => {
      void api.Playback.toggle();
    });
    nextRefs.playPauseBtn = playBtn;
    playbackControls.appendChild(playBtn);
    playbackControls.appendChild(
      makeBtn('⏭', 'Next track', () => {
        void api.Queue.goToNext();
      }),
    );
    footer.appendChild(playbackControls);
  }

  card.appendChild(footer);
  overlayEl.appendChild(card);
  dragCleanup = attachDrag(header, overlayEl);
  overlayRefs = nextRefs;
  updateOverlayLive();
};

const useRuntimeSnapshot = () => {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((t) => t + 1);
    stateListeners.add(listener);
    return () => {
      stateListeners.delete(listener);
    };
  }, []);
  return runtime;
};

const MiniLyricsSettingsWidget: React.FC<{ api: NuclearPluginAPI }> = ({
  api,
}) => {
  const snap = useRuntimeSnapshot();

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
      <button
        type="button"
        onClick={() => {
          const next = !snap.config.enabled;
          runtime.config.enabled = next;
          void api.Settings.set(SETTING_IDS.ENABLED, next);
          syncOverlayStructure();
          notifyListeners();
        }}
        style={{
          padding: '8px 12px',
          borderRadius: '8px',
          border: 'none',
          fontWeight: 700,
          fontSize: '12px',
          cursor: 'pointer',
          background: 'var(--primary, #22c55e)',
          color: 'var(--primary-foreground, #09090b)',
        }}
      >
        {snap.config.enabled ? 'Hide Overlay' : 'Show Overlay'}
      </button>

      <button
        type="button"
        onClick={() => {
          const next: OverlayMode =
            snap.config.mode === 'bar' ? 'card' : 'bar';
          runtime.config.mode = next;
          void api.Settings.set(SETTING_IDS.MODE, next);
          syncOverlayStructure();
          notifyListeners();
        }}
        style={{
          padding: '8px 12px',
          borderRadius: '8px',
          border: '1px solid var(--border, rgba(255,255,255,0.16))',
          background: 'transparent',
          color: 'inherit',
          fontWeight: 600,
          fontSize: '12px',
          cursor: 'pointer',
        }}
      >
        Mode: {snap.config.mode === 'bar' ? 'Compact Bar' : 'Expanded Card'}
      </button>

      <button
        type="button"
        onClick={() => {
          runtime.dragPos = null;
          if (overlayEl) {
            applyOverlayPosition(overlayEl);
          }
          notifyListeners();
        }}
        style={{
          padding: '8px 12px',
          borderRadius: '8px',
          border: '1px solid var(--border, rgba(255,255,255,0.16))',
          background: 'transparent',
          color: 'inherit',
          fontWeight: 600,
          fontSize: '12px',
          cursor: 'pointer',
        }}
      >
        Reset Position
      </button>
    </div>
  );
};

const MiniLyricsSidebarView: React.FC<{
  params: Record<string, string>;
  api: NuclearPluginAPI;
}> = ({ api }) => {
  const snap = useRuntimeSnapshot();
  const effectiveSeek = getEffectiveSeekSec() + snap.offsetSec;
  const synced = snap.lyrics?.synced ?? [];
  const plain = snap.lyrics?.plain ?? [];
  const activeIdx = getActiveLyricIndex(synced, effectiveSeek);

  return (
    <div
      style={{
        maxWidth: '720px',
        margin: '0 auto',
        padding: '24px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: '16px',
        color: 'var(--foreground, inherit)',
      }}
    >
      <div
        style={{
          border: '1px solid var(--border, rgba(255,255,255,0.14))',
          borderRadius: '12px',
          padding: '16px',
          background: 'var(--card, rgba(255,255,255,0.03))',
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '12px',
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: '18px', fontWeight: 800 }}>
            Mini Lyrics Player
          </h2>
          <p style={{ margin: '4px 0 0', fontSize: '12px', opacity: 0.7 }}>
            {snap.track
              ? `${snap.track.title} — ${snap.track.artists?.map((a) => a.name).join(', ') || 'Unknown Artist'}`
              : 'Play any track to view live synced lyrics'}
          </p>
        </div>

        <MiniLyricsSettingsWidget api={api} />
      </div>

      <div
        style={{
          border: '1px solid var(--border, rgba(255,255,255,0.14))',
          borderRadius: '12px',
          padding: '14px',
          background: 'var(--card, rgba(255,255,255,0.03))',
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: '8px',
            fontSize: '12px',
            opacity: 0.75,
          }}
        >
          <span>
            {snap.lyrics?.source ? `Source: ${snap.lyrics.source}` : 'Lyrics'}
          </span>
          <div style={{ display: 'flex', gap: '6px', alignItems: 'center' }}>
            <button
              type="button"
              className="nml-btn"
              onClick={() => {
                runtime.offsetSec = Number((runtime.offsetSec - 0.5).toFixed(1));
                updateOverlayLive();
                notifyListeners();
              }}
            >
              −0.5s
            </button>
            <span>
              Offset: {snap.offsetSec >= 0 ? '+' : ''}
              {snap.offsetSec.toFixed(1)}s
            </span>
            <button
              type="button"
              className="nml-btn"
              onClick={() => {
                runtime.offsetSec = Number((runtime.offsetSec + 0.5).toFixed(1));
                updateOverlayLive();
                notifyListeners();
              }}
            >
              +0.5s
            </button>
          </div>
        </div>

        {snap.loading && (
          <div style={{ padding: '20px', textAlign: 'center', opacity: 0.7 }}>
            Searching synced lyrics...
          </div>
        )}

        {!snap.loading && synced.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {synced.map((line, idx) => (
              <button
                key={`${line.timeSec}-${idx}`}
                type="button"
                onClick={() =>
                  void api.Playback.seekTo(
                    Math.max(0, line.timeSec - snap.offsetSec),
                  )
                }
                style={{
                  textAlign: 'left',
                  padding: '8px 10px',
                  borderRadius: '8px',
                  border: 'none',
                  cursor: 'pointer',
                  background:
                    idx === activeIdx
                      ? 'rgba(255,255,255,0.1)'
                      : 'transparent',
                  color:
                    idx === activeIdx
                      ? 'var(--primary, #22c55e)'
                      : 'inherit',
                  fontWeight: idx === activeIdx ? 700 : 400,
                  opacity:
                    idx === activeIdx ? 1 : idx < activeIdx ? 0.5 : 0.8,
                  fontSize: `${snap.config.fontSize}px`,
                }}
              >
                {line.text}
              </button>
            ))}
          </div>
        )}

        {!snap.loading && synced.length === 0 && plain.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
            {plain.map((text, idx) => (
              <div
                key={idx}
                style={{
                  padding: '4px 8px',
                  fontSize: `${snap.config.fontSize}px`,
                  opacity: 0.85,
                }}
              >
                {text}
              </div>
            ))}
          </div>
        )}

        {!snap.loading && synced.length === 0 && plain.length === 0 && (
          <div style={{ padding: '20px', textAlign: 'center', opacity: 0.65 }}>
            {snap.track
              ? 'No lyrics found for the current track.'
              : 'No track currently playing.'}
          </div>
        )}
      </div>
    </div>
  );
};

const registerSettings = async (api: NuclearPluginAPI) => {
  await api.Settings.register([
    {
      id: SETTING_IDS.ENABLED,
      title: 'Show floating Mini Lyrics overlay',
      description:
        'Display the live floating lyric bar or card above Nuclear',
      category: 'plugins',
      kind: 'boolean',
      default: DEFAULT_CONFIG.enabled,
      widget: { type: 'toggle' },
    },
    {
      id: SETTING_IDS.MODE,
      title: 'Display mode',
      description: 'Choose between a compact lyric bar or expandable card',
      category: 'plugins',
      kind: 'enum',
      options: [
        { value: 'bar', label: 'Compact Lyric Bar' },
        { value: 'card', label: 'Expanded Mini Card' },
      ],
      default: DEFAULT_CONFIG.mode,
      widget: { type: 'select' },
    },
    {
      id: SETTING_IDS.POSITION,
      title: 'Default dock position',
      description: 'Where the overlay appears before dragging',
      category: 'plugins',
      kind: 'enum',
      options: [
        { value: 'bottom', label: 'Bottom' },
        { value: 'top', label: 'Top' },
      ],
      default: DEFAULT_CONFIG.position,
      widget: { type: 'select' },
    },
    {
      id: SETTING_IDS.FONT_SIZE,
      title: 'Lyric text size',
      category: 'plugins',
      kind: 'number',
      default: DEFAULT_CONFIG.fontSize,
      min: 12,
      max: 28,
      step: 1,
      unit: 'px',
      widget: { type: 'slider', min: 12, max: 28, step: 1, unit: 'px' },
    },
    {
      id: SETTING_IDS.OPACITY,
      title: 'Overlay opacity',
      category: 'plugins',
      kind: 'number',
      default: DEFAULT_CONFIG.opacity,
      min: 50,
      max: 100,
      step: 2,
      unit: '%',
      widget: { type: 'slider', min: 50, max: 100, step: 2, unit: '%' },
    },
    {
      id: SETTING_IDS.SHOW_CONTROLS,
      title: 'Show mini playback controls',
      description: 'Show Previous, Play/Pause, and Next buttons on the overlay',
      category: 'plugins',
      kind: 'boolean',
      default: DEFAULT_CONFIG.showControls,
      widget: { type: 'toggle' },
    },
    {
      id: SETTING_IDS.SHOW_NEXT_LINE,
      title: 'Preview next lyric line in bar mode',
      category: 'plugins',
      kind: 'boolean',
      default: DEFAULT_CONFIG.showNextLine,
      widget: { type: 'toggle' },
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
    {
      id: SETTING_IDS.QUICK_CONTROLS,
      title: 'Quick Overlay Controls',
      category: 'plugins',
      kind: 'custom',
      widgetId: WIDGET_ID,
    },
  ]);

  api.Settings.registerWidget(WIDGET_ID, () => (
    <MiniLyricsSettingsWidget api={api} />
  ));
};

const loadConfigFromSettings = async (api: NuclearPluginAPI) => {
  const [
    enabled,
    mode,
    position,
    fontSize,
    opacity,
    showControls,
    showNextLine,
    useLrclibFallback,
  ] = await Promise.all([
    api.Settings.get<boolean>(SETTING_IDS.ENABLED),
    api.Settings.get<string>(SETTING_IDS.MODE),
    api.Settings.get<string>(SETTING_IDS.POSITION),
    api.Settings.get<number>(SETTING_IDS.FONT_SIZE),
    api.Settings.get<number>(SETTING_IDS.OPACITY),
    api.Settings.get<boolean>(SETTING_IDS.SHOW_CONTROLS),
    api.Settings.get<boolean>(SETTING_IDS.SHOW_NEXT_LINE),
    api.Settings.get<boolean>(SETTING_IDS.USE_LRCLIB),
  ]);

  runtime.config = {
    enabled: enabled ?? DEFAULT_CONFIG.enabled,
    mode: mode === 'card' ? 'card' : 'bar',
    position: position === 'top' ? 'top' : 'bottom',
    fontSize: typeof fontSize === 'number' ? fontSize : DEFAULT_CONFIG.fontSize,
    opacity: typeof opacity === 'number' ? opacity : DEFAULT_CONFIG.opacity,
    showControls: showControls ?? DEFAULT_CONFIG.showControls,
    showNextLine: showNextLine ?? DEFAULT_CONFIG.showNextLine,
    useLrclibFallback: useLrclibFallback ?? DEFAULT_CONFIG.useLrclibFallback,
  };
};

const teardown = (api: NuclearPluginAPI) => {
  if (interpolationTimer) {
    clearInterval(interpolationTimer);
    interpolationTimer = null;
  }
  for (const unsub of unsubscribers) {
    try {
      unsub();
    } catch {
      // Ignore cleanup error
    }
  }
  unsubscribers = [];
  removeOverlayDom();
  activeApi = null;

  try {
    api.Views?.unregister(VIEW_ID);
  } catch {
    // Ignore if not registered
  }
  try {
    api.Settings.unregisterWidget(WIDGET_ID);
  } catch {
    // Ignore if not registered
  }
};

const miniLyricsPlugin: NuclearPlugin = {
  async onLoad(api: NuclearPluginAPI) {
    await registerSettings(api);
  },

  async onEnable(api: NuclearPluginAPI) {
    teardown(api);
    activeApi = api;
    await registerSettings(api);
    await loadConfigFromSettings(api);

    try {
      api.Views?.register({
        id: VIEW_ID,
        title: 'Mini Lyrics',
        icon: 'MicVocal',
        routes: [{ path: '/', component: MiniLyricsSidebarView }],
      });
    } catch (err) {
      api.Logger.warn(
        `Could not register Mini Lyrics view: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const subscribeSetting = <T,>(
      id: string,
      apply: (val: T | undefined) => void,
      reposition = false,
    ) => {
      unsubscribers.push(
        api.Settings.subscribe(id, (v) => {
          apply(v as T | undefined);
          syncOverlayStructure();
          if (reposition && overlayEl) {
            applyOverlayPosition(overlayEl);
          }
          notifyListeners();
        }),
      );
    };

    subscribeSetting<boolean>(SETTING_IDS.ENABLED, (v) => {
      runtime.config.enabled = v ?? DEFAULT_CONFIG.enabled;
    });
    subscribeSetting<string>(SETTING_IDS.MODE, (v) => {
      runtime.config.mode = v === 'card' ? 'card' : 'bar';
    });
    subscribeSetting<string>(
      SETTING_IDS.POSITION,
      (v) => {
        runtime.config.position = v === 'top' ? 'top' : 'bottom';
      },
      true,
    );
    subscribeSetting<number>(SETTING_IDS.FONT_SIZE, (v) => {
      if (typeof v === 'number') {
        runtime.config.fontSize = v;
      }
    });
    subscribeSetting<number>(
      SETTING_IDS.OPACITY,
      (v) => {
        if (typeof v === 'number') {
          runtime.config.opacity = v;
        }
      },
      true,
    );
    subscribeSetting<boolean>(SETTING_IDS.SHOW_CONTROLS, (v) => {
      runtime.config.showControls = v ?? DEFAULT_CONFIG.showControls;
    });
    subscribeSetting<boolean>(SETTING_IDS.SHOW_NEXT_LINE, (v) => {
      runtime.config.showNextLine = v ?? DEFAULT_CONFIG.showNextLine;
    });
    subscribeSetting<boolean>(SETTING_IDS.USE_LRCLIB, (v) => {
      runtime.config.useLrclibFallback = v ?? DEFAULT_CONFIG.useLrclibFallback;
    });

    const handleQueueItem = (item: QueueItem | undefined) => {
      const nextId = item?.id ?? null;
      const nextTrack = item?.track ?? null;
      if (nextId === runtime.itemId && nextTrack?.title === runtime.track?.title) {
        return;
      }
      runtime.itemId = nextId;
      runtime.track = nextTrack;
      runtime.offsetSec = 0;
      lastNotifiedActiveIdx = -2;
      void resolveLyricsForCurrentTrack(api, nextTrack);
    };

    unsubscribers.push(api.Queue.subscribeToCurrentItem(handleQueueItem));
    unsubscribers.push(
      api.Playback.subscribe((state) => {
        runtime.playback = state;
        lastPlaybackUpdateAt = Date.now();
        updateOverlayLive();
        notifyIfChanged();
      }),
    );

    const [currentItem, playbackState] = await Promise.all([
      api.Queue.getCurrentItem(),
      api.Playback.getState(),
    ]);
    runtime.playback = playbackState;
    lastPlaybackUpdateAt = Date.now();
    handleQueueItem(currentItem);
    syncOverlayStructure();
    notifyIfChanged();

    interpolationTimer = setInterval(() => {
      if (!runtime.config.enabled || runtime.playback.status !== 'playing') {
        return;
      }
      if ((runtime.lyrics?.synced.length ?? 0) === 0) {
        return;
      }
      updateOverlayLive();
      notifyIfChanged();
    }, 150);
  },

  onDisable(api: NuclearPluginAPI) {
    teardown(api);
  },

  onUnload(api: NuclearPluginAPI) {
    teardown(api);
  },
};

export default miniLyricsPlugin;
