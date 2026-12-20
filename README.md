# WaveDeck

Low-RAM YouTube & YouTube Music player for your [Orca](https://github.com/stablyai/orca) sidebar — works natively on **Windows**, **macOS**, and **Linux**.

Derived from [ICEQ-JO/tape-orca](https://github.com/ICEQ-JO/tape-orca) (MIT), redesigned to match Orca's native UI with full Windows support, lower RAM usage, thumbnail cover preview, playlist search, and Google OAuth 2.0.

## Features

- **Orca-Native UI**: warm dark rounded cards, capsule seek & volume sliders, scrollable ~10-track playlist view, and a single clean status bar readout (`♪ Title… · 70%`).
- **Three Display Modes (`Eco | Cover | Video`)**:
  - **Cover** *(default)*: crisp native song thumbnail preview with ambient blurred backdrop (**0 MB ffmpeg**).
  - **Eco**: ultra-lightweight reactive audio spectrum visualizer (**0 MB video**).
  - **Video**: optional lean `160×90 @ 12fps` live video decoder.
- **Low RAM**:
  - Auto-idle `mpv` shutdown after 5 min paused (frees ~60–80 MB RAM and resumes seamlessly).
  - Reduced `mpv` demuxer cache (`3MiB / 512KiB`) and disabled subtitles (`--no-sub`).
- **Built-in Search (`Songs | Playlists | YT Music`)**: search tracks, import full playlists, or query YouTube Music directly inside the panel.
- **YouTube Music Account Sign-In**:
  - **Google OAuth 2.0** (Desktop app PKCE + localhost callback) — sign in with Google in your browser to browse & sync **all your YouTube / YouTube Music playlists** (including private playlists) and **Liked Music** via YouTube Data API v3.
  - **Browser cookie snapshot** & **encrypted `cookies.txt`** fallback (snapshots cookies once into OS keyring so reopening Chrome/Edge on Windows never locks playback).
- **Playback Controls**: speed (`0.75x`–`2x`), mute (`m`), sleep timer (`15m`–`60m`), shuffle, loop, and live track filter (`f`).

## Install

Install the free CLI tools first:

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

## License

MIT (see [LICENSE](LICENSE)). Derived from [ICEQ-JO/tape-orca](https://github.com/ICEQ-JO/tape-orca).
