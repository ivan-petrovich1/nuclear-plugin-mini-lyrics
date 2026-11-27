# Mini Lyrics Player

Shows a live synced lyric line bar docked right above Nuclear's seek bar and player bar, with a quick mic toggle button in the player bar.

## Features

- Live synced lyric line centered above the seek bar, plus an optional muted preview of the next line.
- Click the lyric bar to jump straight to Nuclear's Lyrics view.
- Quick hide button (`×`) on the right edge and a mic toggle icon in the player bar to show or hide the bar anytime.
- Uses installed Nuclear lyrics providers (`api.Lyrics.getLyricsForTrack`) first and optionally falls back to LRCLIB (`https://lrclib.net`).

## Settings

Configure under Settings -> Plugins -> Mini Lyrics Player:
- Show live lyric bar above the player bar
- Show next lyric line preview
- Lyric bar text size (`11px` to `18px`)
- Use LRCLIB fallback when no synced lyrics are provided

## Permissions

- `network`: When LRCLIB fallback is enabled and no local lyrics plugin returns synced lyrics, queries `https://lrclib.net/api/search` through `api.Http.fetch`.
