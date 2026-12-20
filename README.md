# WaveDeck

Low-RAM YouTube audio & visual deck for your [Orca](https://github.com/stablyai/orca) sidebar — works natively on **Windows**, **macOS**, and **Linux**.

Based on [ICEQ-JO/tape-orca](https://github.com/ICEQ-JO/tape-orca) (MIT), rebuilt with full Windows support, lower memory footprint, and extra playback/search features.

## Features

- **Full Windows Support**: uses Windows Named Pipes (`\\.\pipe\wavedeck-mpv-<pid>`) for `mpv` JSON IPC, handles CRLF output from `yt-dlp`, hides spawned console windows (`windowsHide: true`), and cleanly terminates `mpv` over IPC on exit.
- **Eco Mode (Default, 0 MB video RAM)**: audio-only playback with a reactive spectrum visualizer driven by `mpv`'s loudness meter — no `ffmpeg` process spawned unless you switch to `video`, `ascii`, or `dots`.
- **Lean Memory Footprint**:
  - Auto-idle `mpv` shutdown after 5 min paused (or 1 min stopped), freeing ~60–80 MB RAM and resuming at the same timestamp when you press play again.
  - Reduced `mpv` demuxer cache (`3MiB` / `512KiB`) and subtitles disabled (`--no-sub`).
  - Reduced `ffmpeg` decode resolution (`160×90 @ 12fps`, max 36 buffered frames ≈ 1.5 MB) and bounded URL cache.
- **Built-in YouTube Search**: type any song name or artist directly in the input bar (`a` or `/`) to get top 5 results inline without opening a browser.
- **Playback Controls**:
  - **Status Bar Mini-Player**: control playback directly from Orca's bottom bar (`⏮` prev, `▶/‖` title, `⏭` next with upcoming-track tooltip, `▣` switch playlist / random track, `−` / `70%` mute / `+` volume controls, and `☰` sidebar picker toggle)
  - Playback speed cycling (`0.75x`, `1x`, `1.25x`, `1.5x`, `2x`)
  - Mute toggle (`m`) preserving your saved volume
  - Sleep timer (`zz`: `15m`, `30m`, `45m`, `60m`) that pauses and shuts down `mpv` when finished
  - Live track filter (`f`) inside playlists
- **Elsewhere**: monitors agents working or waiting on you in other Orca workspaces.

## Install

Install the three free CLI tools first:

| System | Command |
| --- | --- |
| Windows | `winget install shinchiro.mpv Gyan.FFmpeg` and `uv tool install yt-dlp` (or `winget install yt-dlp.yt-dlp`) |
| macOS | `brew install mpv yt-dlp ffmpeg` |
| Fedora | `sudo dnf install mpv yt-dlp ffmpeg` |
| Ubuntu / Debian | `sudo apt install mpv ffmpeg` and `pipx install yt-dlp` |
| Arch | `sudo pacman -S mpv yt-dlp ffmpeg` |

Then install the plugin in Orca:

```sh
orca plugin install PerfectDraft/wavedeck-orca
```

## Keys (while panel is focused)

| Key | Action |
| --- | --- |
| `space` | play / pause |
| `n` / `p` | next / previous |
| `←` / `→` | seek 10s |
| `+` / `-` | volume |
| `m` | mute / unmute |
| `d` | cycle `eco` / `video` / `ascii` / `dots` |
| `c` | colour / amber mono |
| `s` / `r` | shuffle / loop |
| `a` / `/` | search YouTube or paste a link |
| `f` | filter tracks in open deck |
| `h` / `esc` | back to shelf / close search |
| `?` | toggle help |

Global shortcuts in Orca: `Ctrl+Alt+Shift+P` (play/pause) and `Ctrl+Alt+Shift+N` (next track) (`Cmd` on macOS).

## Develop

```sh
node dev/server.mjs          # preview in browser at http://127.0.0.1:8770
orca plugin dev load .       # load directly into Orca
```

## License

MIT (see [LICENSE](LICENSE)). Derived from [ICEQ-JO/tape-orca](https://github.com/ICEQ-JO/tape-orca). Includes JetBrains Mono (SIL OFL) and Preact + htm (MIT / Apache-2.0).
