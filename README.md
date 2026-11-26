# Mini Lyrics Player

A floating live synced lyrics bar and expandable mini lyrics card for Nuclear, with click-to-seek, timing offset adjustment, playback controls, and automatic LRCLIB fallback.

## Features

- **Compact Lyric Bar (`bar`):** Sleek, draggable floating lyric pill showing the current active synced lyric line, optional next-line preview, progress bar, and optional Prev / Play-Pause / Next controls.
- **Expanded Mini Lyrics Card (`card`):** Draggable floating mini card (`340px × 420px`) displaying full scrollable synced lyrics with auto-scroll, **click any lyric line to seek**, timing offset (`-0.5s` / `0.0s` / `+0.5s`), and playback controls.
- **Dedicated Sidebar View:** Open **Mini Lyrics** from the sidebar for an inline synced lyrics view with click-to-seek and overlay controls.
- **Resilient Lyrics Resolution:** Uses your installed Nuclear lyrics providers first (`api.Lyrics.getLyricsForTrack`) and optionally falls back to LRCLIB (`https://lrclib.net`) with smart duration/title matching and HTTP 429/5xx cooldowns.

## Settings

Configure under **Settings → Plugins → Mini Lyrics Player**:
- **Show floating Mini Lyrics overlay** (`enabled`)
- **Display mode** (`bar` or `card`)
- **Default dock position** (`bottom` or `top`)
- **Lyric text size** (`12px` – `28px`)
- **Overlay opacity** (`50%` – `100%`)
- **Show mini playback controls**
- **Preview next lyric line in bar mode**
- **Use LRCLIB fallback for synced lyrics**

## Permissions & Privacy

- `network`: When LRCLIB fallback is enabled and no local lyrics plugin returns synced lyrics, queries `https://lrclib.net/api/search` via Nuclear's `api.Http.fetch`.
