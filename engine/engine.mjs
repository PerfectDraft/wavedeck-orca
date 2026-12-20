// WaveDeck engine: low-RAM YouTube & YouTube Music deck for Windows/macOS/Linux.
//   audio  -> one mpv process (3MiB cache, auto-idle shutdown), driven over JSON IPC
//   cover  -> crisp native thumbnail preview fetched via Node fetch (0 MB ffmpeg)
//   eco    -> zero-ffmpeg reactive spectrum mode (0 MB video)
//   video  -> optional ffmpeg 160x90 @ 12fps decoder
//   auth   -> encrypted YouTube/Google cookie snapshot (browser or cookies.txt)
//   search -> built-in Songs, Playlists & YouTube Music search via yt-dlp

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { frameToPixels, fit } from './ascii.mjs'

const FPS = 12
const MW = 160, MH = 90
const MAX_VURLS = 20
const MAX_COVERS = 20
const MAX_COVER_BYTES = 450 * 1024
const IDLE_PAUSE_MS = 5 * 60e3
const IDLE_STOP_MS = 60e3
const SPEEDS = [0.75, 1, 1.25, 1.5, 2]
const MODES = ['eco', 'cover', 'video']
const BROWSERS = ['firefox', 'chrome', 'edge', 'brave', 'vivaldi', 'opera', 'chromium']
const SEARCH_KINDS = ['songs', 'playlists', 'ytm']
const COVER_HOST = /^https:\/\/([a-z0-9-]+\.)*(ytimg\.com|youtube\.com|ggpht\.com|googleusercontent\.com|spotifycdn\.com|scdn\.co)\//i
const SPOTIFY_URL = /^https?:\/\/(?:open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]+)|(?:spotify\.link|spoti\.fi)\/\S+)/i
const isSpotifyUrl = (u) => typeof u === 'string' && SPOTIFY_URL.test(u.trim())
const isWin = process.platform === 'win32'
const isUrl = (u) => typeof u === 'string' && /^https?:\/\/\S+$/i.test(u.trim())
const uid = () => Math.random().toString(36).slice(2, 10)
const SINGLES = 'singles'

// Enrich PATH for desktop launchers
{
  const extra = isWin
    ? [
        path.join(os.homedir(), '.local', 'bin'),
        path.join(os.homedir(), 'scoop', 'shims'),
        path.join(os.homedir(), 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links'),
        'C:\\Program Files\\MPV Player',
      ]
    : ['/opt/homebrew/bin', '/usr/local/bin', path.join(os.homedir(), '.local/bin')]
  const parts = (process.env.PATH || '').split(path.delimiter)
  process.env.PATH = parts.concat(extra.filter((d) => !parts.includes(d))).join(path.delimiter)
}

const TOOLS = ['mpv', 'yt-dlp', 'ffmpeg']
const hasTool = (bin) => new Promise((resolve) => {
  const p = spawn(bin, ['--version'], { stdio: 'ignore', windowsHide: true })
  p.on('error', () => resolve(false))
  p.on('close', () => resolve(true))
})

function installHint(missing) {
  if (!missing.length) return null
  const list = missing.join(' ')
  if (process.platform === 'darwin') return { cmd: `brew install ${list}`, note: 'needs Homebrew (brew.sh)' }
  if (isWin) {
    const map = { mpv: 'shinchiro.mpv', ffmpeg: 'Gyan.FFmpeg', 'yt-dlp': 'yt-dlp.yt-dlp' }
    return { cmd: `winget install ${missing.map((m) => map[m] || m).join(' ')}`, note: 'restart Orca or click Check again after installing' }
  }
  let id = ''
  try {
    const r = fs.readFileSync('/etc/os-release', 'utf8')
    id = ((r.match(/^ID=(.*)$/m) || [])[1] || '') + ' ' + ((r.match(/^ID_LIKE=(.*)$/m) || [])[1] || '')
  } catch (e) {}
  if (/fedora|rhel|centos/.test(id)) return { cmd: `sudo dnf install ${list}`, note: missing.includes('ffmpeg') ? 'full ffmpeg comes from RPM Fusion; ffmpeg-free also works' : null }
  if (/arch/.test(id)) return { cmd: `sudo pacman -S ${list}`, note: null }
  if (/debian|ubuntu/.test(id)) return { cmd: `sudo apt install ${list}`, note: missing.includes('yt-dlp') ? "if YouTube links fail, apt's yt-dlp is too old: pipx install yt-dlp" : null }
  return { cmd: list, note: 'install these with your package manager' }
}

function run(cmd, args, { timeout = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let out = '', err = ''
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(cmd + ' took too long')) }, timeout)
    p.stdout.on('data', (d) => (out += d))
    p.stderr.on('data', (d) => (err += d))
    p.on('error', (e) => { clearTimeout(t); reject(new Error(e.code === 'ENOENT' ? cmd + ' is not installed' : e.message)) })
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(friendly(err))) })
  })
}

function friendly(err) {
  const full = err || ''
  if (/dpapi|could not copy chrome cookie|cookie database|failed to decrypt|cannot find.*cookies/i.test(full)) {
    return 'Browser locked its cookies (Chrome/Edge on Windows). Close browser once for snapshot, use Firefox, or paste cookies.txt'
  }
  const e = full.trim().split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() || full.trim().split(/\r?\n/).pop() || 'failed'
  if (/private/i.test(e)) return 'that playlist or video is private. Sign in via YouTube Music Account or set it to Unlisted'
  if (/does not exist|not found|unavailable/i.test(e)) return 'YouTube says that link is unavailable'
  if (/sign in|age|login|cookies/i.test(e)) return 'YouTube requires sign-in — connect your account in YouTube Music Account'
  if (/unsupported url/i.test(e)) return 'that link is not something WaveDeck can play'
  return e.replace(/^ERROR:\s*(\[[^\]]+\]\s*)?/, '').slice(0, 200)
}

function videoIdOf(u) {
  if (!u || typeof u !== 'string') return null
  const m = u.match(/(?:[?&]v=|youtu\.be\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/)
  return m ? m[1] : null
}

const thumbOf = (x) => {
  if (x.thumbnails && x.thumbnails.length) return x.thumbnails[x.thumbnails.length - 1].url
  if (x.thumbnail) return x.thumbnail
  const vid = videoIdOf(x.url || x.webpage_url) || (x.id && /^[A-Za-z0-9_-]{11}$/.test(x.id) ? x.id : null)
  return vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : null
}

const trackFrom = (e) => ({
  id: e.id || uid(),
  url: e.url && isUrl(e.url) ? e.url : e.webpage_url || 'https://www.youtube.com/watch?v=' + e.id,
  title: e.title || 'untitled',
  duration: e.duration || null,
  channel: e.channel || e.uploader || null,
  thumb: thumbOf(e),
})

async function fetchSpotifyEntity(rawUrl) {
  let u = rawUrl.trim()
  if (/^https?:\/\/(?:spotify\.link|spoti\.fi)\//i.test(u)) {
    const redir = await fetch(u, { redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' } })
    u = redir.url || u
  }
  const m = u.match(/^https?:\/\/open\.spotify\.com\/(?:intl-[a-z-]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]+)/i)
  if (!m) throw new Error('Could not read that Spotify link (supports track, album, playlist, artist)')
  const kind = m[1].toLowerCase(), id = m[2]
  const canonical = `https://open.spotify.com/${kind}/${id}`
  const res = await fetch(`https://open.spotify.com/embed/${kind}/${id}`, {
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' },
  })
  if (!res.ok) throw new Error('Spotify link is private or unavailable')
  const html = await res.text()
  const nm = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/)
  if (!nm) throw new Error('Could not parse Spotify page')
  const ent = JSON.parse(nm[1])?.props?.pageProps?.state?.data?.entity
  if (!ent) throw new Error('Spotify link is empty or unavailable')

  const cover = ent.visualIdentity?.image?.[0]?.url || ent.coverArt?.sources?.[0]?.url || null
  const name = ent.name || ent.title || 'Spotify'
  const cleanSub = (s) => String(s || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()

  if (kind === 'track') {
    const artist = (ent.artists || []).map((a) => a.name).filter(Boolean).join(', ') || cleanSub(ent.subtitle)
    const dur = ent.duration ? Math.round(ent.duration / 1000) : null
    return {
      kind: 'track',
      canonical,
      track: {
        id: `sp_${id}`,
        url: canonical,
        title: name,
        channel: artist || null,
        duration: dur,
        thumb: cover,
        spotifyQuery: artist ? `${artist} - ${name}` : name,
        resolvedUrl: null,
      },
    }
  }

  const tracks = (ent.trackList || []).map((it) => {
    const tid = (it.uri && it.uri.split(':').pop()) || uid()
    const artist = cleanSub(it.subtitle)
    const title = it.title || 'untitled'
    return {
      id: `sp_${tid}`,
      url: `https://open.spotify.com/track/${tid}`,
      title,
      channel: artist || null,
      duration: it.duration ? Math.round(it.duration / 1000) : null,
      thumb: cover,
      spotifyQuery: artist ? `${artist} - ${title}` : title,
      resolvedUrl: null,
    }
  })
  if (!tracks.length) throw new Error('That Spotify playlist or album has no public tracks')
  const deckTitle = kind === 'artist' ? `${name} · Top Tracks` : name
  return { kind: 'collection', canonical, name: deckTitle, tracks }
}

const BAD_MATCH_WORDS = /\b(live|cover|karaoke|reaction|8d|slowed|reverb|sped up|nightcore|1 hour|10 hours|instrumental|tutorial|piano version)\b/i
function pickBestYouTubeMatch(entries, track) {
  const want = `${track.channel || ''} ${track.title || ''}`.toLowerCase()
  const targetDur = track.duration || 0
  let best = null, bestScore = -1e9
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]
    if (!e || !(e.url || e.id)) continue
    let score = (entries.length - i) * 3
    const t = `${e.title || ''} ${e.channel || e.uploader || ''}`
    if (targetDur > 0 && e.duration > 0) {
      const diff = Math.abs(e.duration - targetDur)
      if (diff <= 4) score += 45
      else if (diff <= 12) score += 28
      else if (diff <= 30) score += 10
      else if (diff > 90) score -= 35
    }
    if (/ - topic$/i.test(e.channel || e.uploader || '') || /official audio|official music video|vevo/i.test(t)) score += 18
    const bad = t.match(BAD_MATCH_WORDS)
    if (bad && !want.includes(bad[0].toLowerCase())) score -= 28
    if (score > bestScore) { bestScore = score; best = e }
  }
  return best ? trackFrom(best) : null
}

const YT_COOKIE_DOMAIN = /(^|\.)(youtube\.com|google\.com|youtu\.be|ytimg\.com|googleusercontent\.com)$/i
const KEY_COOKIE_NAMES = /^(SAPISID|APISID|HSID|SSID|SID|SIDCC|LOGIN_INFO|PREF|VISITOR_INFO1_LIVE|VISITOR_PRIVACY_METADATA|YSC|__Secure-1PSID|__Secure-3PSID|__Secure-1PAPISID|__Secure-3PAPISID|__Secure-1PSIDTS|__Secure-3PSIDTS|__Secure-1PSIDCC|__Secure-3PSIDCC|__Secure-YEC|SOCS|CONSENT)$/

function filterYouTubeCookies(raw) {
  const nowSec = Math.floor(Date.now() / 1000)
  const kept = []
  for (const line of String(raw || '').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const isHttpOnly = trimmed.startsWith('#HttpOnly_')
    if (trimmed.startsWith('#') && !isHttpOnly) continue
    const body = isHttpOnly ? trimmed.slice('#HttpOnly_'.length) : trimmed
    const cols = body.split('\t')
    if (cols.length < 7) continue
    const domain = cols[0].trim()
    let exp = Number(cols[4])
    // Normalize Windows Chromium 17-digit FILETIME (microseconds since 1601) to Unix seconds
    if (Number.isFinite(exp) && exp > 1e12) exp = Math.floor(exp / 1e6 - 11644473600)
    if (!YT_COOKIE_DOMAIN.test(domain)) continue
    if (Number.isFinite(exp) && exp > 0 && exp < nowSec) continue
    cols[4] = Number.isFinite(exp) && exp > 0 ? String(Math.floor(exp)) : '0'
    const normalized = (isHttpOnly ? '#HttpOnly_' : '') + cols.join('\t')
    kept.push({ line: normalized, domain, name: cols[5] })
  }
  const format = (arr) => '# Netscape HTTP Cookie File\n' + arr.map((x) => x.line).join('\n') + '\n'
  let out = format(kept)
  if (out.length > 60000) {
    out = format(kept.filter((x) => /youtube\.com$/i.test(x.domain) || KEY_COOKIE_NAMES.test(x.name)))
  }
  if (out.length > 60000) {
    out = format(kept.filter((x) => KEY_COOKIE_NAMES.test(x.name)))
  }
  return out
}

function parseYouTubeCookieJar(raw) {
  const jar = new Map()
  for (const line of String(raw || '').split(/\r?\n/)) {
    const t = line.trim()
    if (!t || (t.startsWith('#') && !t.startsWith('#HttpOnly_'))) continue
    const body = t.startsWith('#HttpOnly_') ? t.slice('#HttpOnly_'.length) : t
    const c = body.split('\t')
    if (c.length < 7) continue
    const dom = c[0].trim().toLowerCase()
    if (dom.endsWith('youtube.com')) jar.set(c[5], c[6])
  }
  return jar
}

export function createEngine({ post, store, secrets = null, log = console }) {
  const S = {
    tapes: [],
    queue: [], qi: -1, from: null,
    shuffle: false, repeat: false,
    player: { title: null, channel: null, pos: 0, dur: 0, paused: true, vol: 70, muted: false, speed: 1, loading: false, error: null, mpvAlive: false },
    view: { cols: 0, rows: 0, visible: false, color: true, mode: 'cover' },
    auth: null,
    sleepUntil: null,
    busy: null,
    missing: [],
  }

  // ---------------------------------------------------------------- YouTube Music auth helpers
  const tempCookiePath = path.join(os.tmpdir(), `wavedeck-cookies-${process.pid}.txt`)
  let hasTempCookie = false

  function clearTempCookie() {
    if (hasTempCookie || fs.existsSync(tempCookiePath)) {
      try { fs.unlinkSync(tempCookiePath) } catch (e) {}
    }
    hasTempCookie = false
  }
  function writeTempCookie(text) {
    fs.writeFileSync(tempCookiePath, text, { encoding: 'utf8', mode: 0o600 })
    hasTempCookie = true
    return tempCookiePath
  }
  function readActiveCookieText(cfg = S.auth) {
    if (!cfg) return null
    if (cfg.kind === 'file' && cfg.filePath && fs.existsSync(cfg.filePath)) return fs.readFileSync(cfg.filePath, 'utf8')
    if ((cfg.kind === 'text' || cfg.kind === 'browser') && hasTempCookie && fs.existsSync(tempCookiePath)) return fs.readFileSync(tempCookiePath, 'utf8')
    return null
  }
  async function withDisposableCookies(fn, cfg = S.auth) {
    const text = readActiveCookieText(cfg)
    if (text) {
      const copyPath = path.join(os.tmpdir(), `wavedeck-ck-${process.pid}-${uid()}.txt`)
      fs.writeFileSync(copyPath, text, { encoding: 'utf8', mode: 0o600 })
      try { return await fn(['--cookies', copyPath]) }
      finally { try { fs.unlinkSync(copyPath) } catch (e) {} }
    }
    if (cfg && cfg.kind === 'browser' && BROWSERS.includes(cfg.browser)) {
      return await fn(['--cookies-from-browser', cfg.browser])
    }
    return await fn([])
  }
  function mpvAuthArgs() {
    // Public YouTube/YTM tracks play cleanly without cookies and avoid triggering YouTube session rotation
    return []
  }

  async function checkTools() {
    const ok = await Promise.all(TOOLS.map(hasTool))
    S.missing = TOOLS.filter((_, i) => !ok[i])
    if (S.missing.length) log.warn('missing tools', S.missing.join(', '))
    pub()
    return { missing: S.missing }
  }
  checkTools()
  let posAt = Date.now()

  // ---------------------------------------------------------------- persistence
  const save = () => store.set('wavedeck.v1', {
    tapes: S.tapes, vol: S.player.vol, muted: S.player.muted, speed: S.player.speed,
    shuffle: S.shuffle, repeat: S.repeat, color: S.view.color, mode: S.view.mode,
    auth: S.auth,
  }).catch((e) => log.warn('save failed', e.message))

  const ensureSingles = () => {
    if (!S.tapes.find((t) => t.id === SINGLES)) S.tapes.push({ id: SINGLES, name: 'Singles', kind: 'mix', tracks: [] })
  }

  const ready = (async () => {
    try {
      const d = (await store.get('wavedeck.v1')) || (await store.get('tape.v2'))
      if (d) {
        S.tapes = d.tapes || []
        S.player.vol = d.vol ?? 70
        S.player.muted = !!d.muted
        S.player.speed = SPEEDS.includes(d.speed) ? d.speed : 1
        S.shuffle = !!d.shuffle
        S.repeat = !!d.repeat
        S.view.color = d.color ?? true
        S.view.mode = MODES.includes(d.mode) ? d.mode : 'cover'
        if (d.auth && d.auth.kind) {
          if (d.auth.kind === 'text' && secrets) {
            const raw = await secrets.get('ytm.cookies').catch(() => null)
            if (raw) { writeTempCookie(raw); S.auth = d.auth }
          } else if (d.auth.kind === 'file' && d.auth.filePath && fs.existsSync(d.auth.filePath)) {
            S.auth = d.auth
          } else if (d.auth.kind === 'browser' && BROWSERS.includes(d.auth.browser)) {
            const snap = secrets ? await secrets.get('ytm.cookies').catch(() => null) : null
            if (snap) writeTempCookie(snap)
            S.auth = d.auth
          }
        }
      }
    } catch (e) { log.warn('load failed', e.message) }
    ensureSingles()
  })()

  // ---------------------------------------------------------------- cover thumbnail cache (0 MB ffmpeg)
  const coverCache = new Map()
  let currentCover = null

  async function fetchCover(t) {
    if (!t) { currentCover = null; post('wd.cover', { url: null, dataUrl: null }); return }
    const cached = coverCache.get(t.url)
    if (cached) {
      currentCover = { url: t.url, dataUrl: cached }
      post('wd.cover', currentCover)
      return
    }
    const vid = videoIdOf(t.resolvedUrl || t.url)
    const candidates = [
      t.thumb,
      vid ? `https://i.ytimg.com/vi/${vid}/hqdefault.jpg` : null,
      vid ? `https://i.ytimg.com/vi/${vid}/mqdefault.jpg` : null,
    ].filter((u, idx, arr) => u && COVER_HOST.test(u) && arr.indexOf(u) === idx)

    for (const u of candidates) {
      try {
        const res = await fetch(u)
        if (!res.ok) continue
        const type = (res.headers.get('content-type') || 'image/jpeg').split(';')[0].trim()
        if (!/^image\/(jpeg|png|webp)$/.test(type)) continue
        const buf = Buffer.from(await res.arrayBuffer())
        if (!buf.length || buf.length > MAX_COVER_BYTES) continue
        const dataUrl = `data:${type};base64,${buf.toString('base64')}`
        if (coverCache.size >= MAX_COVERS) coverCache.delete(coverCache.keys().next().value)
        coverCache.set(t.url, dataUrl)
        if (S.queue[S.qi] === t) {
          currentCover = { url: t.url, dataUrl }
          post('wd.cover', currentCover)
        }
        return
      } catch (e) {}
    }
  }

  // ---------------------------------------------------------------- state broadcast
  let stateTimer = null
  const pub = () => { if (!stateTimer) stateTimer = setTimeout(() => { stateTimer = null; post('wd.state', snapshot()) }, 80) }
  const tapeInfo = (t) => ({
    id: t.id, name: t.name, kind: t.kind, url: t.url || null, apiPlaylistId: t.apiPlaylistId || null,
    count: t.tracks.length, duration: t.tracks.reduce((a, x) => a + (x.duration || 0), 0), syncedAt: t.syncedAt || null,
  })
  const snapshot = () => {
    const cur = S.queue[S.qi] || null
    const prevTrack = S.qi > 0 ? S.queue[S.qi - 1] : null
    const nextTrack = S.qi >= 0 ? (S.queue[S.qi + 1] || (S.repeat ? S.queue[0] : null)) : null
    const activeDeck = S.from ? S.tapes.find((t) => t.id === S.from) : null
    return {
      tapes: S.tapes.map(tapeInfo), from: S.from, qi: S.qi, qn: S.queue.length, current: cur,
      cover: cur && currentCover && currentCover.url === cur.url ? currentCover.dataUrl : null,
      prevTitle: prevTrack ? prevTrack.title : null,
      nextTitle: nextTrack ? nextTrack.title : null,
      deckName: activeDeck ? activeDeck.name : null,
      hasNext: S.qi >= 0 && (S.qi + 1 < S.queue.length || S.repeat), hasPrev: S.qi >= 0,
      shuffle: S.shuffle, repeat: S.repeat, player: S.player, color: S.view.color, mode: S.view.mode,
      auth: S.auth ? { kind: S.auth.kind, label: S.auth.label, connectedAt: S.auth.connectedAt || null } : null,
      sleepUntil: S.sleepUntil, busy: S.busy, missing: S.missing, install: installHint(S.missing),
    }
  }
  const tape = (id) => { const t = S.tapes.find((x) => x.id === id); if (!t) throw new Error('that deck no longer exists'); return t }

  // ---------------------------------------------------------------- mpv (low-RAM + auto-idle)
  let mpv = null, sock = null, buf = '', reqId = 0, mpvStarting = null, idleTimer = null
  let mpvNoAuth = false, mpvUsedAuth = false, consecutiveErrors = 0
  const pending = new Map()
  const sockPath = isWin ? `\\\\.\\pipe\\wavedeck-mpv-${process.pid}` : path.join(os.tmpdir(), `wavedeck-mpv-${process.pid}.sock`)

  function clearIdleTimer() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null } }
  function scheduleIdleShutdown(ms) {
    clearIdleTimer()
    if (!mpv) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      if (S.player.paused && mpv) {
        log.info('mpv idle shutdown to free RAM')
        shutdownMpv()
      }
    }, ms)
  }
  function shutdownMpv() {
    clearIdleTimer()
    stopVideo()
    if (sock) { try { sock.write('{"command":["quit"]}\n'); sock.end() } catch (e) {} sock = null }
    if (mpv) { const p = mpv; mpv = null; setTimeout(() => { try { p.kill() } catch (e) {} }, 250) }
    S.player.mpvAlive = false
    pub()
  }

  function startMpv() {
    clearIdleTimer()
    if (mpv && sock) return Promise.resolve()
    if (mpvStarting) return mpvStarting
    if (!isWin) try { fs.unlinkSync(sockPath) } catch (e) {}
    const authArgs = mpvAuthArgs()
    mpvUsedAuth = authArgs.length > 0
    const proc = spawn('mpv', [
      '--no-video', '--idle=yes', '--no-terminal', '--force-window=no',
      '--input-ipc-server=' + sockPath,
      '--ytdl-format=bestaudio/best',
      '--cache=yes', '--demuxer-max-bytes=3MiB', '--demuxer-max-back-bytes=512KiB',
      '--no-sub', '--no-sub-auto',
      '--volume=' + S.player.vol,
      '--mute=' + (S.player.muted ? 'yes' : 'no'),
      '--speed=' + S.player.speed,
      '--audio-display=no', '--osc=no',
      ...authArgs,
    ], { stdio: 'ignore', windowsHide: true })
    mpv = proc
    proc.on('exit', () => {
      if (mpv === proc) mpv = null
      if (sock) { try { sock.destroy() } catch (e) {} sock = null }
      for (const [, p] of pending) p.reject(new Error('player stopped'))
      pending.clear()
      S.player.paused = true
      S.player.mpvAlive = false
      stopVideo()
      pub()
    })
    proc.on('error', (e) => {
      S.player.error = e.code === 'ENOENT' ? 'mpv is not installed' : e.message
      if (mpv === proc) mpv = null
      S.player.mpvAlive = false
      pub()
    })
    mpvStarting = new Promise((resolve, reject) => {
      let tries = 0
      const go = () => {
        if (mpv !== proc) { reject(new Error('mpv did not start')); return }
        const c = net.connect(sockPath)
        c.on('connect', () => { sock = c; S.player.mpvAlive = true; wire(c); pub(); resolve() })
        c.on('error', () => {
          c.destroy()
          if (++tries > 60) {
            try { proc.kill() } catch (e) {}
            if (mpv === proc) mpv = null
            reject(new Error('mpv did not start'))
          } else setTimeout(go, 100)
        })
      }
      go()
    }).finally(() => { mpvStarting = null })
    return mpvStarting
  }

  function wire(c) {
    c.on('data', (d) => {
      buf += d
      let i
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1)
        if (!line) continue
        let m; try { m = JSON.parse(line) } catch (e) { continue }
        if (m.request_id && pending.has(m.request_id)) {
          const p = pending.get(m.request_id); pending.delete(m.request_id)
          m.error === 'success' ? p.resolve(m.data) : p.reject(new Error(m.error))
        } else if (m.event) onMpv(m)
      }
    })
    ;['time-pos', 'duration', 'pause', 'media-title', 'volume', 'mute', 'speed', 'paused-for-cache']
      .forEach((n, i) => cmd(['observe_property', i + 1, n]).catch(() => {}))
    cmd(['af', 'add', '@lv:lavfi=[astats=metadata=1:reset=1:measure_perchannel=none:measure_overall=RMS_level]']).catch(() => {})
  }

  function cmd(c) {
    if (!sock) return Promise.reject(new Error('player not running'))
    const id = ++reqId
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      sock.write(JSON.stringify({ command: c, request_id: id }) + '\n')
      setTimeout(() => { if (pending.delete(id)) reject(new Error('player did not answer')) }, 8000)
    })
  }

  let lastPosPub = 0
  function onMpv(m) {
    if (m.event === 'property-change') {
      const v = m.data
      if (m.name === 'time-pos') {
        if (v != null) { S.player.pos = v; posAt = Date.now(); if (posAt - lastPosPub > 1000) { lastPosPub = posAt; pub() } }
        return
      }
      if (m.name === 'duration') S.player.dur = v || S.player.dur
      else if (m.name === 'pause') {
        S.player.paused = !!v
        if (v) { stopVideo(); scheduleIdleShutdown(IDLE_PAUSE_MS) }
        else { clearIdleTimer(); restartVideo() }
      }
      else if (m.name === 'media-title') { if (v && !/^watch\?v=/.test(v)) S.player.title = v }
      else if (m.name === 'volume') S.player.vol = Math.round(v || 0)
      else if (m.name === 'mute') S.player.muted = !!v
      else if (m.name === 'speed' && typeof v === 'number') S.player.speed = Math.round(v * 100) / 100
      else if (m.name === 'paused-for-cache') S.player.loading = !!v
      pub()
    } else if (m.event === 'file-loaded') {
      consecutiveErrors = 0
      S.player.loading = false; S.player.error = null; pub()
      if (resumeAt > 1) cmd(['seek', resumeAt, 'absolute']).catch(() => {})
      resumeAt = 0
      restartVideo()
      // Silently pre-resolve the next Spotify track so skipping/advancing is instant
      const nxt = S.queue[S.qi + 1]
      if (nxt && isSpotifyUrl(nxt.url) && !nxt.resolvedUrl) resolvePlayableUrl(nxt).catch(() => {})
    } else if (m.event === 'end-file') {
      if (m.reason !== 'eof' && m.reason !== 'error') return
      const cur = S.queue[S.qi], pos = S.player.pos, dur = S.player.dur
      log.info('track ended', m.reason, m.file_error || '', `${pos.toFixed(1)}/${(dur || 0).toFixed(0)}s`, 'try', tries)
      const early = m.reason === 'eof' && dur > 20 && pos < dur - 8
      if (m.reason === 'eof' && !early) { consecutiveErrors = 0; next(true).catch(() => {}); return }
      // If mpv failed while passing cookies (e.g. expired/locked cookies), auto-fallback to cookieless playback
      if (m.reason === 'error' && mpvUsedAuth && !mpvNoAuth) {
        log.warn('mpv failed with cookies; retrying without cookies')
        mpvNoAuth = true
        shutdownMpv()
        if (cur) setTimeout(() => { if (S.queue[S.qi] === cur) load(S.qi, { resume: Math.max(0, pos - 1) }).catch(() => {}) }, 300)
        return
      }
      if (cur && tries < 2) {
        tries++
        S.player.loading = true; S.player.error = null; pub()
        setTimeout(() => { if (S.queue[S.qi] === cur) load(S.qi, { resume: Math.max(0, pos - 1) }).catch(() => {}) }, 700)
        return
      }
      consecutiveErrors++
      S.player.loading = false
      if (consecutiveErrors >= 3) {
        S.player.paused = true
        S.player.error = 'Playback failed on 3 tracks in a row — check network or account cookies'
        post('wd.note', { text: S.player.error, bad: true })
        pub()
        return
      }
      S.player.error = 'YouTube would not play “' + ((cur || {}).title || 'this track') + '”, skipping'
      pub()
      setTimeout(() => { if (S.queue[S.qi] === cur) next(true).catch(() => {}) }, 1500)
    }
  }
  const clock = () => S.player.pos + (S.player.paused || S.player.loading ? 0 : ((Date.now() - posAt) / 1000) * (S.player.speed || 1))

  // ---------------------------------------------------------------- sleep timer
  let sleepTimer = null
  function sleep({ mins }) {
    if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null }
    const m = Math.max(0, Math.min(240, Math.round(Number(mins) || 0)))
    if (!m) { S.sleepUntil = null; pub(); return { message: 'sleep timer off' } }
    S.sleepUntil = Date.now() + m * 60e3
    sleepTimer = setTimeout(() => {
      sleepTimer = null; S.sleepUntil = null
      S.player.paused = true
      shutdownMpv()
      post('wd.note', { text: 'Sleep timer finished — paused & RAM freed' })
    }, m * 60e3)
    pub()
    return { message: `Sleep timer set for ${m} min` }
  }

  // ---------------------------------------------------------------- YouTube Music cookie auth & library
  async function fetchYtmPlaylistsFromCookies(cookieText) {
    const jar = parseYouTubeCookieJar(cookieText)
    if (!jar.size) return { loggedIn: false, playlists: [] }
    const cookieHdr = [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ')
    const ua = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    const origin = 'https://music.youtube.com'

    const pageRes = await fetch(origin + '/library/playlists', {
      headers: { cookie: cookieHdr, 'user-agent': ua, 'accept-language': 'en-US,en;q=0.9' },
    })
    const html = await pageRes.text()
    const loggedIn = /"LOGGED_IN":true/.test(html)
    if (!loggedIn) return { loggedIn: false, playlists: [] }

    const ver = html.match(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/)?.[1] || '1.20260101.01.00'
    const visitor = html.match(/"VISITOR_DATA":"([^"]+)"/)?.[1]
    const pageId = html.match(/"DELEGATED_SESSION_ID":"([^"]+)"/)?.[1]
    const sessionIdx = html.match(/"SESSION_INDEX":"([^"]+)"/)?.[1] || '0'
    const ts = Math.floor(Date.now() / 1000)
    const mkHash = (val) => `${ts}_${crypto.createHash('sha1').update(`${ts} ${val} ${origin}`).digest('hex')}`
    const authParts = []
    if (jar.get('SAPISID')) authParts.push('SAPISIDHASH ' + mkHash(jar.get('SAPISID')))
    if (jar.get('__Secure-1PAPISID')) authParts.push('SAPISID1PHASH ' + mkHash(jar.get('__Secure-1PAPISID')))
    if (jar.get('__Secure-3PAPISID')) authParts.push('SAPISID3PHASH ' + mkHash(jar.get('__Secure-3PAPISID')))

    const hdrs = {
      'content-type': 'application/json',
      cookie: cookieHdr,
      origin,
      referer: origin + '/library/playlists',
      'x-origin': origin,
      'x-goog-authuser': sessionIdx,
      'x-youtube-client-name': '67',
      'x-youtube-client-version': ver,
      'user-agent': ua,
    }
    if (authParts.length) hdrs.authorization = authParts.join(' ')
    if (visitor) hdrs['x-goog-visitor-id'] = visitor
    if (pageId) hdrs['x-goog-pageid'] = pageId

    const bRes = await fetch(origin + '/youtubei/v1/browse?prettyPrint=false', {
      method: 'POST',
      headers: hdrs,
      body: JSON.stringify({
        context: { client: { clientName: 'WEB_REMIX', clientVersion: ver, hl: 'en', gl: 'VN' } },
        browseId: 'FEmusic_liked_playlists',
      }),
    })
    if (!bRes.ok) return { loggedIn: true, playlists: [] }
    const bj = await bRes.json()
    const seen = new Set(), playlists = []
    const walk = (o) => {
      if (!o || typeof o !== 'object') return
      if (Array.isArray(o)) { for (const x of o) walk(x); return }
      if (o.musicTwoRowItemRenderer) {
        const r = o.musicTwoRowItemRenderer
        const title = (r.title && r.title.runs || []).map((x) => x.text).join('').trim()
        const sub = (r.subtitle && r.subtitle.runs || []).map((x) => x.text).join('').trim()
        const bid = r.navigationEndpoint && r.navigationEndpoint.browseEndpoint && r.navigationEndpoint.browseEndpoint.browseId
        let pid = bid && bid.startsWith('VL') ? bid.slice(2) : null
        if (!pid) {
          const m = JSON.stringify(r.thumbnailOverlay || '').match(/"playlistId":"([^"]+)"/)
          if (m) pid = m[1]
        }
        if (title && pid && !seen.has(pid) && pid !== 'SE') {
          seen.add(pid)
          playlists.push({ id: pid, title, sub, url: `https://music.youtube.com/playlist?list=${pid}` })
        }
      }
      for (const v of Object.values(o)) walk(v)
    }
    walk(bj)
    return { loggedIn: true, playlists }
  }

  async function listMyPlaylists() {
    if (!S.auth) throw new Error('Sign in to YouTube Music first')
    S.busy = { what: 'loading your YouTube Music playlists', url: 'music.youtube.com' }; pub()
    try {
      const ck = readActiveCookieText()
      if (ck) {
        const r = await fetchYtmPlaylistsFromCookies(ck).catch(() => null)
        if (r && r.loggedIn && r.playlists.length) return { playlists: r.playlists }
        if (r && !r.loggedIn) {
          throw new Error('YouTube rotated your Chrome session after Chrome reopened. Export cookies.txt from a Chrome Incognito window (sign in → export → close Incognito) or use Firefox so it stays signed in')
        }
      }
      const raw = await withDisposableCookies((authArgs) =>
        run('yt-dlp', [...authArgs, '-J', '--flat-playlist', '--no-warnings', '--playlist-end', '50', '--', 'https://www.youtube.com/feed/playlists'], { timeout: 60000 })
      )
      const d = JSON.parse(raw)
      const playlists = (d.entries || [])
        .filter((e) => e && e.title && (e.id || e.url))
        .map((e) => {
          const url = e.url && isUrl(e.url) ? e.url : `https://www.youtube.com/playlist?list=${e.id}`
          return { id: e.id || uid(), title: e.title, sub: e.playlist_count ? `${e.playlist_count} tracks` : '', url }
        })
      return { playlists }
    } finally { S.busy = null; pub() }
  }

  async function authConnect({ kind, browser, filePath, cookiesText }) {
    let candidate = null, wroteTemp = false
    if (kind === 'browser') {
      const b = String(browser || '').toLowerCase().trim()
      if (!BROWSERS.includes(b)) throw new Error('unsupported browser: ' + b)
      candidate = { kind: 'browser', browser: b, label: `browser: ${b} (snapshot)`, connectedAt: Date.now() }
    } else if (kind === 'file') {
      const fp = String(filePath || '').trim().replace(/^["']|["']$/g, '')
      if (!fp || !fs.existsSync(fp)) throw new Error('cookies.txt file not found at that path')
      candidate = { kind: 'file', filePath: fp, label: path.basename(fp), connectedAt: Date.now() }
    } else if (kind === 'text') {
      const txt = filterYouTubeCookies(cookiesText)
      if (!/youtube\.com|google\.com/i.test(txt)) {
        throw new Error('paste a valid Netscape cookies.txt exported from music.youtube.com')
      }
      writeTempCookie(txt); wroteTemp = true
      candidate = { kind: 'text', label: 'cookies.txt (encrypted)', connectedAt: Date.now() }
    } else {
      throw new Error('unsupported auth kind')
    }

    S.busy = { what: 'verifying session', url: candidate.label }; pub()
    const probeFile = path.join(os.tmpdir(), `wavedeck-probe-${process.pid}-${uid()}.txt`)
    try {
      const authArgs = candidate.kind === 'browser'
        ? ['--cookies-from-browser', candidate.browser, '--cookies', probeFile]
        : (fs.writeFileSync(probeFile, readActiveCookieText(candidate) || '', { encoding: 'utf8', mode: 0o600 }), ['--cookies', probeFile])
      const args = [...authArgs, '-J', '--flat-playlist', '--no-warnings', '--playlist-end', '1', '--']
      let ok = false, lastErr = null
      for (const testUrl of ['https://music.youtube.com/playlist?list=LM', 'https://www.youtube.com/playlist?list=WL']) {
        try {
          const out = await run('yt-dlp', [...args, testUrl], { timeout: 35000 })
          const d = JSON.parse(out)
          if (d && (d._type === 'playlist' || d.title || Array.isArray(d.entries))) { ok = true; break }
        } catch (e) { lastErr = e }
      }
      if (!ok) throw lastErr || new Error('could not verify YouTube Music session')
      if (candidate.kind === 'browser' && fs.existsSync(probeFile)) {
        const filtered = filterYouTubeCookies(fs.readFileSync(probeFile, 'utf8'))
        writeTempCookie(filtered)
        if (secrets) await secrets.set('ytm.cookies', filtered)
      } else if (candidate.kind === 'text' && secrets) {
        const filtered = filterYouTubeCookies(cookiesText)
        writeTempCookie(filtered)
        await secrets.set('ytm.cookies', filtered)
      }
      mpvNoAuth = false
      S.auth = candidate
      save(); pub()
      return { message: `Connected (${candidate.label})` }
    } catch (e) {
      if (wroteTemp && (!S.auth || (S.auth.kind !== 'text' && S.auth.kind !== 'browser'))) clearTempCookie()
      throw e
    } finally {
      try { fs.unlinkSync(probeFile) } catch (e) {}
      S.busy = null; pub()
    }
  }

  async function authDisconnect() {
    S.auth = null
    clearTempCookie()
    if (secrets) await secrets.delete('ytm.cookies').catch(() => {})
    save(); pub()
    if (mpv) shutdownMpv()
    return { message: 'Signed out' }
  }

  async function syncLibrary({ which }) {
    if (!S.auth) throw new Error('Sign in to YouTube Music first')
    const map = {
      lm: { url: 'https://music.youtube.com/playlist?list=LM', name: 'YTM · Liked Music', limit: 200 },
      ll: { url: 'https://www.youtube.com/playlist?list=LL', name: 'YouTube · Liked', limit: 200 },
      wl: { url: 'https://www.youtube.com/playlist?list=WL', name: 'Watch Later', limit: 200 },
      history: { url: 'https://www.youtube.com/feed/history', name: 'Listening History', limit: 50 },
    }
    const spec = map[which]
    if (!spec) throw new Error('unknown library source')
    S.busy = { what: 'syncing ' + spec.name, url: spec.url }; pub()
    try {
      const raw = await withDisposableCookies((authArgs) =>
        run('yt-dlp', [...authArgs, '-J', '--flat-playlist', '--no-warnings', '--playlist-end', String(spec.limit), '--', spec.url], { timeout: 120000 })
      )
      const d = JSON.parse(raw)
      const tracks = (d.entries || []).filter((e) => e && (e.url || e.id)).map(trackFrom)
      const existing = S.tapes.find((t) => t.kind === 'youtube' && t.url === spec.url)
      if (existing) {
        existing.tracks = tracks; existing.syncedAt = Date.now(); save()
        return { tape: existing.id, message: `Synced “${existing.name}”: ${tracks.length} tracks` }
      }
      const t = { id: uid(), name: spec.name, kind: 'youtube', url: spec.url, syncedAt: Date.now(), tracks }
      S.tapes.unshift(t); save()
      return { tape: t.id, message: `Imported “${t.name}” (${tracks.length} tracks)` }
    } finally { S.busy = null; pub() }
  }

  // ---------------------------------------------------------------- search & decks
  async function search({ query, kind = 'songs' }) {
    const q = String(query || '').trim()
    if (!q) throw new Error('type something to search')
    const mode = SEARCH_KINDS.includes(kind) ? kind : 'songs'
    const label = mode === 'playlists' ? 'searching playlists' : mode === 'ytm' ? 'searching YouTube Music' : 'searching songs'
    S.busy = { what: label, url: q }; pub()
    try {
      const baseArgs = mode === 'playlists'
        ? ['-J', '--flat-playlist', '--no-warnings', '--playlist-end', '10', '--', `https://www.youtube.com/results?search_query=${encodeURIComponent(q)}&sp=EgIQAw%3D%3D`]
        : mode === 'ytm'
          ? ['-J', '--flat-playlist', '--no-warnings', '--playlist-end', '18', '--', `https://music.youtube.com/search?q=${encodeURIComponent(q)}`]
          : ['-J', '--flat-playlist', '--no-warnings', '--', 'ytsearch10:' + q]
      const raw = await run('yt-dlp', baseArgs, { timeout: 60000 })
      const d = JSON.parse(raw)
      const entries = d.entries || []
      if (mode === 'playlists') {
        const seen = new Set(), results = []
        for (const e of entries) {
          if (!e || !e.title) continue
          const url = e.url && isUrl(e.url) ? e.url : e.id ? `https://www.youtube.com/playlist?list=${e.id}` : null
          if (!url || !/list=/.test(url) || seen.has(url)) continue
          seen.add(url)
          results.push({
            kind: 'playlist', id: e.id || uid(), url, title: e.title,
            channel: e.channel || e.uploader || null, count: e.playlist_count || null,
          })
          if (results.length >= 10) break
        }
        return { kind: mode, query: q, results }
      }
      const filtered = mode === 'ytm'
        ? entries.filter((e) => e && e.title && e.url && /watch\?v=/.test(e.url))
        : entries.filter((e) => e && (e.url || e.id))
      const results = filtered.slice(0, 10).map((e) => ({ kind: 'track', ...trackFrom(e) }))
      return { kind: mode, query: q, results }
    } finally { S.busy = null; pub() }
  }

  async function importPlaylist({ url, playNow }) {
    const r = await add({ url })
    if (playNow && r && r.tape) await play({ id: r.tape })
    return r
  }

  async function addTrack({ track, into, playNow }) {
    const target = S.tapes.find((t) => t.id === into && t.kind === 'mix') || S.tapes.find((t) => t.id === SINGLES)
    let idx = target.tracks.findIndex((x) => x.url === track.url)
    if (idx < 0) {
      target.tracks.push({ ...track, id: track.id || uid() })
      idx = target.tracks.length - 1
      save(); pub()
    }
    if (playNow) await play({ id: target.id, index: idx, shuffle: false })
    return { tape: target.id, message: playNow ? `Playing “${track.title}”` : `Added “${track.title}” to “${target.name}”` }
  }

  const resolving = new Map()
  async function resolvePlayableUrl(t) {
    if (!t) return null
    if (!isSpotifyUrl(t.url)) return t.url
    if (t.resolvedUrl && isUrl(t.resolvedUrl)) return t.resolvedUrl
    if (resolving.has(t.url)) return resolving.get(t.url)
    const p = (async () => {
      const q = (t.spotifyQuery || `${t.channel ? t.channel + ' - ' : ''}${t.title}`).trim()
      const raw = await run('yt-dlp', ['-J', '--flat-playlist', '--no-warnings', '--', `ytsearch5:${q} audio`], { timeout: 30000 })
      const d = JSON.parse(raw)
      const match = pickBestYouTubeMatch(d.entries || [], t)
      if (!match) throw new Error(`Could not find YouTube audio for “${t.title}”`)
      t.resolvedUrl = match.url
      if (!t.duration && match.duration) t.duration = match.duration
      if (!t.thumb && match.thumb) t.thumb = match.thumb
      // Persist cached YouTube URL back onto the saved track in library
      for (const deck of S.tapes) {
        const hit = deck.tracks.find((x) => x.url === t.url)
        if (hit && !hit.resolvedUrl) { hit.resolvedUrl = match.url; if (!hit.duration && match.duration) hit.duration = match.duration }
      }
      save()
      return match.url
    })().finally(() => resolving.delete(t.url))
    resolving.set(t.url, p)
    return p
  }

  async function add({ url, into, searchKind = 'songs' }) {
    if (!isUrl(url)) return search({ query: url, kind: searchKind })
    url = url.trim()
    if (isSpotifyUrl(url)) {
      S.busy = { what: 'reading Spotify link', url }; pub()
      try {
        const sp = await fetchSpotifyEntity(url)
        if (sp.kind === 'track') {
          const target = S.tapes.find((t) => t.id === into && t.kind === 'mix') || S.tapes.find((t) => t.id === SINGLES)
          if (target.tracks.some((x) => x.url === sp.track.url)) return { tape: target.id, message: `Already in “${target.name}”` }
          target.tracks.push(sp.track); save()
          return { tape: target.id, message: `Added “${sp.track.title}” from Spotify to “${target.name}”` }
        }
        const existing = S.tapes.find((t) => t.kind === 'spotify' && t.url === sp.canonical)
        if (existing) {
          const prevResolved = new Map(existing.tracks.filter((x) => x.resolvedUrl).map((x) => [x.url, x.resolvedUrl]))
          existing.tracks = sp.tracks.map((tr) => ({ ...tr, resolvedUrl: prevResolved.get(tr.url) || null }))
          existing.syncedAt = Date.now(); save()
          return { tape: existing.id, message: `Synced Spotify “${existing.name}”: ${existing.tracks.length} tracks` }
        }
        const t = { id: uid(), name: sp.name, kind: 'spotify', url: sp.canonical, syncedAt: Date.now(), tracks: sp.tracks }
        S.tapes.unshift(t); save()
        return { tape: t.id, message: `Imported Spotify “${t.name}” (${sp.tracks.length} tracks)` }
      } finally { S.busy = null; pub() }
    }
    S.busy = { what: 'reading the link', url }; pub()
    try {
      const baseArgs = ['-J', '--flat-playlist', '--no-warnings', '--', url]
      let raw
      try {
        raw = await withDisposableCookies((authArgs) => run('yt-dlp', [...authArgs, ...baseArgs], { timeout: 120000 }))
      } catch (e) {
        raw = await run('yt-dlp', baseArgs, { timeout: 120000 })
      }
      const d = JSON.parse(raw)
      if (d._type === 'playlist') {
        const tracks = (d.entries || []).filter((e) => e && (e.url || e.id)).map(trackFrom)
        const existing = S.tapes.find((t) => t.kind === 'youtube' && t.url === url)
        if (existing) {
          existing.tracks = tracks; existing.syncedAt = Date.now(); save()
          return { tape: existing.id, message: `“${existing.name}” synced: ${tracks.length} tracks` }
        }
        const t = { id: uid(), name: d.title || 'YouTube playlist', kind: 'youtube', url, syncedAt: Date.now(), tracks }
        S.tapes.unshift(t); save()
        return { tape: t.id, message: `New deck “${t.name}” with ${tracks.length} tracks` }
      }
      const target = S.tapes.find((t) => t.id === into && t.kind === 'mix') || S.tapes.find((t) => t.id === SINGLES)
      const tr = trackFrom(d)
      if (target.tracks.some((x) => x.url === tr.url)) return { tape: target.id, message: `Already in “${target.name}”` }
      target.tracks.push(tr); save()
      return { tape: target.id, message: `Added “${tr.title}” to “${target.name}”` }
    } finally { S.busy = null; pub() }
  }

  async function sync({ id }) {
    const t = tape(id)
    if (t.kind === 'spotify') {
      S.busy = { what: 'syncing Spotify ' + t.name, url: t.url }; pub()
      try {
        const sp = await fetchSpotifyEntity(t.url)
        if (sp.kind !== 'collection') throw new Error('cannot sync a single track')
        const before = t.tracks.length
        const prevResolved = new Map(t.tracks.filter((x) => x.resolvedUrl).map((x) => [x.url, x.resolvedUrl]))
        t.tracks = sp.tracks.map((tr) => ({ ...tr, resolvedUrl: prevResolved.get(tr.url) || null }))
        t.syncedAt = Date.now(); save()
        const diff = t.tracks.length - before
        return { message: `Synced “${t.name}”: ${t.tracks.length} tracks${diff ? ` (${diff > 0 ? '+' : ''}${diff})` : ', nothing new'}` }
      } finally { S.busy = null; pub() }
    }
    if (t.kind !== 'youtube') throw new Error('only YouTube or Spotify playlists can be synced')
    S.busy = { what: 'syncing ' + t.name, url: t.url }; pub()
    try {
      const limitArgs = /feed\/history/.test(t.url) ? ['--playlist-end', '50'] : []
      const baseArgs = ['-J', '--flat-playlist', '--no-warnings', ...limitArgs, '--', t.url]
      let raw
      try {
        raw = await withDisposableCookies((authArgs) => run('yt-dlp', [...authArgs, ...baseArgs], { timeout: 120000 }))
      } catch (e) {
        if (/list=(LM|LL|WL)|feed\/history/.test(t.url)) throw e
        raw = await run('yt-dlp', baseArgs, { timeout: 120000 })
      }
      const d = JSON.parse(raw)
      const before = t.tracks.length
      t.tracks = (d.entries || []).filter((e) => e && (e.url || e.id)).map(trackFrom)
      t.syncedAt = Date.now(); save()
      const diff = t.tracks.length - before
      return { message: `Synced “${t.name}”: ${t.tracks.length} tracks${diff ? ` (${diff > 0 ? '+' : ''}${diff})` : ', nothing new'}` }
    } finally { S.busy = null; pub() }
  }

  function create({ name }) {
    const t = { id: uid(), name: String(name || '').trim().slice(0, 60) || 'New mix', kind: 'mix', tracks: [] }
    S.tapes.splice(S.tapes.findIndex((x) => x.id === SINGLES), 0, t)
    save(); pub()
    return { tape: t.id, message: `Created “${t.name}”` }
  }
  function rename({ id, name }) { const t = tape(id); t.name = String(name || '').trim().slice(0, 60) || t.name; save(); pub(); return { message: 'Renamed to “' + t.name + '”' } }
  function del({ id }) { if (id === SINGLES) throw new Error('Singles stays as your default loose-track deck'); const t = tape(id); S.tapes = S.tapes.filter((x) => x !== t); if (S.from === id) S.from = null; save(); pub(); return { message: `Removed “${t.name}”` } }
  function tracks({ id }) { const t = tape(id); return { ...tapeInfo(t), tracks: t.tracks.slice(0, 2000) } }
  function removeTrack({ id, trackId }) { const t = tape(id); if (t.kind !== 'mix') throw new Error('this deck mirrors a YouTube or Spotify playlist; edit it there and sync'); t.tracks = t.tracks.filter((x) => x.id !== trackId); save(); pub(); return { message: 'Removed' } }
  function copy({ id, trackId, to }) {
    const tr = tape(id).tracks.find((x) => x.id === trackId), dst = tape(to)
    if (!tr) throw new Error('track not found'); if (dst.kind !== 'mix') throw new Error('you can only add tracks to your own mixes')
    if (dst.tracks.some((x) => x.url === tr.url)) return { message: `Already in “${dst.name}”` }
    dst.tracks.push({ ...tr, id: uid() }); save(); pub(); return { message: `Added to “${dst.name}”` }
  }

  // ---------------------------------------------------------------- playback
  async function play({ id, index, shuffle }) {
    const t = tape(id)
    if (!t.tracks.length) throw new Error(`“${t.name}” is empty`)
    let q = t.tracks.slice(), start = Math.max(0, Math.min(index || 0, q.length - 1))
    if (shuffle ?? S.shuffle) {
      const first = index != null ? q.splice(start, 1)[0] : null
      for (let i = q.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [q[i], q[j]] = [q[j], q[i]] }
      if (first) q.unshift(first)
      start = 0
    }
    S.queue = q; S.from = t.id; consecutiveErrors = 0
    await load(start)
    return {}
  }

  let tries = 0, resumeAt = 0
  async function load(i, { resume } = {}) {
    if (i < 0 || i >= S.queue.length) return
    if (resume == null) tries = 0
    resumeAt = resume || 0
    S.qi = i
    const t = S.queue[i]
    Object.assign(S.player, { title: t.title, channel: t.channel || null, pos: resumeAt, dur: t.duration || 0, loading: true, error: null })
    posAt = Date.now()
    stopVideo()
    if (S.view.mode === 'cover') fetchCover(t).catch(() => {})
    pub()
    await startMpv()
    const playUrl = await resolvePlayableUrl(t)
    if (S.queue[S.qi] !== t) return
    await cmd(['loadfile', playUrl, 'replace'])
    await cmd(['set_property', 'pause', false])
  }

  async function next(auto = false) {
    if (S.qi < 0) return {}
    let i = S.qi + 1
    if (i >= S.queue.length) {
      if (!S.repeat) {
        if (auto) { S.player.paused = true; stopVideo(); scheduleIdleShutdown(IDLE_PAUSE_MS); pub() }
        return { message: auto ? '' : 'End of the deck. Turn on loop to repeat' }
      }
      i = 0
    }
    await load(i); return {}
  }

  async function prev() {
    if (S.qi < 0) return {}
    if (clock() > 4 || S.qi === 0) { await seek({ t: 0 }); return {} }
    await load(S.qi - 1); return {}
  }

  async function toggle() {
    if (!mpv || S.qi < 0) {
      if (S.queue.length) { await load(Math.max(0, S.qi), { resume: S.player.pos > 1 ? S.player.pos : undefined }); return {} }
      const t = S.tapes.find((x) => x.tracks.length)
      if (t) return play({ id: t.id })
      return { message: 'Nothing to play yet. Search YouTube or paste a link first' }
    }
    await cmd(['cycle', 'pause']); return {}
  }

  async function seek({ t, rel }) {
    if (!mpv || S.qi < 0) return {}
    if (rel != null) await cmd(['seek', rel, 'relative'])
    else await cmd(['seek', Math.max(0, t), 'absolute'])
    if (S.view.mode === 'video') setTimeout(restartVideo, 200)
    return {}
  }

  async function volume({ v }) {
    S.player.vol = Math.max(0, Math.min(130, Math.round(v)))
    if (S.player.muted && S.player.vol > 0) S.player.muted = false
    if (mpv) {
      await cmd(['set_property', 'volume', S.player.vol]).catch(() => {})
      await cmd(['set_property', 'mute', S.player.muted]).catch(() => {})
    }
    save(); pub(); return {}
  }

  async function volStep({ delta }) { return volume({ v: S.player.vol + (Number(delta) || 0) }) }

  async function cycleDeck() {
    const nonEmpty = S.tapes.filter((t) => t.tracks.length > 0)
    if (!nonEmpty.length) return { message: 'No tracks yet — open WaveDeck to search or paste a link' }
    if (nonEmpty.length === 1) {
      const only = nonEmpty[0]
      if (S.from === only.id && only.tracks.length > 1) {
        let idx = Math.floor(Math.random() * only.tracks.length)
        if (S.queue[S.qi] && only.tracks[idx].url === S.queue[S.qi].url) idx = (idx + 1) % only.tracks.length
        return play({ id: only.id, index: idx, shuffle: false })
      }
      return play({ id: only.id })
    }
    const curIdx = nonEmpty.findIndex((t) => t.id === S.from)
    return play({ id: nonEmpty[(curIdx + 1) % nonEmpty.length].id })
  }

  async function mute() {
    S.player.muted = !S.player.muted
    if (mpv) await cmd(['set_property', 'mute', S.player.muted]).catch(() => {})
    save(); pub(); return {}
  }

  async function speed({ v }) {
    const nextSpeed = v != null ? Number(v) : SPEEDS[(SPEEDS.indexOf(S.player.speed) + 1) % SPEEDS.length]
    S.player.speed = SPEEDS.includes(nextSpeed) ? nextSpeed : 1
    if (mpv) await cmd(['set_property', 'speed', S.player.speed]).catch(() => {})
    save(); pub(); return {}
  }

  function opt({ shuffle, repeat, color, mode }) {
    if (shuffle != null) S.shuffle = !!shuffle
    if (repeat != null) S.repeat = !!repeat
    if (color != null) S.view.color = !!color
    if (MODES.includes(mode) && mode !== S.view.mode) {
      S.view.mode = mode
      if (mode === 'eco') { stopVideo(); startEcoMeter() }
      else if (mode === 'cover') { stopVideo(); if (S.queue[S.qi]) fetchCover(S.queue[S.qi]).catch(() => {}) }
      else if (mode === 'video' && !ff && !starting) restartVideo()
    }
    save(); pub(); return {}
  }

  async function stop() {
    stopVideo()
    if (mpv) await cmd(['stop']).catch(() => {})
    Object.assign(S.player, { paused: true, title: null, channel: null, pos: 0, dur: 0 })
    S.qi = -1; S.queue = []; S.from = null; currentCover = null
    scheduleIdleShutdown(IDLE_STOP_MS)
    pub(); return {}
  }

  // ---------------------------------------------------------------- eco meter & optional video
  let ff = null, ffBase = 0, ffN = 0, ffAt = 0, lead = 1.5, vq = [], tick = null, ecoTick = null
  let shown = null, seq = 0, starting = false
  const vurls = new Map()
  let lvl = -60
  const meter = () => cmd(['get_property', 'af-metadata/lv']).then((m) => {
    const v = parseFloat(m && m['lavfi.astats.Overall.RMS_level'])
    lvl = Number.isFinite(v) ? v : -60
  }).catch(() => {})

  const pack = (f) => ({ colors: Buffer.from(f.colors).toString('base64') })
  const scaleTo = `scale=${MW}:${MH}:force_original_aspect_ratio=increase:flags=area,crop=${MW}:${MH}`

  function startEcoMeter() {
    if (ecoTick) { clearInterval(ecoTick); ecoTick = null }
    if (S.view.mode !== 'eco' || !S.view.visible || S.player.paused || !mpv) return
    ecoTick = setInterval(() => {
      if (S.view.mode !== 'eco' || !S.view.visible || S.player.paused || !mpv) {
        clearInterval(ecoTick); ecoTick = null; return
      }
      meter().then(() => post('wd.meter', { lvl }))
    }, 180)
  }

  async function videoUrl(t) {
    const targetUrl = await resolvePlayableUrl(t)
    const hit = vurls.get(targetUrl)
    if (hit && Date.now() - hit.at < 3600e3) return hit.url
    const baseArgs = ['-g', '--no-warnings', '-f', 'bv*[height<=360][vcodec!*=av01]/bv*[height<=480]/b[height<=480]/b', '--', targetUrl]
    const out = await run('yt-dlp', baseArgs, { timeout: 60000 })
    const url = out.split(/\r?\n/).map((s) => s.trim()).find(isUrl)
    if (!url) throw new Error('no video stream')
    if (vurls.size >= MAX_VURLS) vurls.delete(vurls.keys().next().value)
    vurls.set(targetUrl, { url, at: Date.now() })
    return url
  }

  function stopVideo() {
    seq++; starting = false
    if (ff) { try { ff.kill('SIGKILL') } catch (e) {} ff = null }
    vq = []
    if (tick) { clearInterval(tick); tick = null }
    if (ecoTick) { clearInterval(ecoTick); ecoTick = null }
  }

  async function restartVideo() {
    const t = S.queue[S.qi]
    stopVideo()
    if (!S.view.visible || !t || S.player.paused || !mpv) return
    if (S.view.mode === 'eco') { startEcoMeter(); return }
    if (S.view.mode !== 'video') return
    const my = seq
    let url
    starting = true
    try { url = await videoUrl(t) } catch (e) { log.warn('video', e.message); return }
    finally { if (my === seq) starting = false }
    if (my !== seq || S.view.mode !== 'video') return
    const start = clock() + lead, size = MW * MH * 3
    const p = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-threads', '1',
      '-ss', start.toFixed(2), '-re', '-i', url, '-an', '-sn',
      '-vf', `fps=${FPS},${scaleTo}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1',
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    let errText = ''
    p.stderr.on('data', (d) => { if (errText.length < 800) errText += d })
    p.on('error', (e) => log.warn('video', e.code === 'ENOENT' ? 'ffmpeg is not installed' : e.message))
    p.on('close', (code) => {
      if (code && ff === p) { log.warn('video stopped', code, errText.trim().slice(0, 300)); vurls.delete(t.url) }
    })
    ff = p; ffBase = start; ffN = 0; ffAt = Date.now()
    let acc = Buffer.alloc(0)
    p.stdout.on('data', (d) => {
      if (ff !== p) return
      acc = acc.length ? Buffer.concat([acc, d]) : d
      while (acc.length >= size) {
        const frame = Buffer.from(acc.subarray(0, size))
        acc = acc.subarray(size)
        vq.push({ t: ffBase + ffN / FPS, rgb: frame }); ffN++
        if (vq.length > FPS * 3) vq.shift()
      }
    })
    p.on('exit', () => { if (ff === p) ff = null })
    tick = setInterval(() => {
      if (my !== seq) return
      const now = clock(), { cols, rows, mode } = S.view
      if (mode !== 'video') { stopVideo(); if (mode === 'eco') startEcoMeter(); return }
      while (vq.length > 1 && vq[1].t <= now - 0.05) vq.shift()
      const due = []
      while (vq.length && vq[0].t < now + 0.2) { const f = vq.shift(); if (f.t >= now - 0.15) due.push(f) }
      if (due.length) {
        if (!cols || !rows) return
        let batch = [], bytes = 0
        const flush = () => { if (batch.length) post('wd.frames', { cols, rows, mode, frames: batch }); batch = []; bytes = 0 }
        shown = { t: S.queue[S.qi], rgb: due[due.length - 1].rgb }
        for (const f of due) {
          const px = fit(f.rgb, MW, MH, cols, rows)
          const out = { d: Math.max(0, Math.round((f.t - now) * 1000)), ...pack(frameToPixels(px, cols, rows)) }
          const n = out.colors.length
          if (bytes + n > 180e3) flush()
          batch.push(out); bytes += n
        }
        flush(); return
      }
      const newest = ffBase + ffN / FPS
      if (Date.now() - ffAt > 4000 && newest < now - 1) { lead = Math.min(6, lead + 1.5); restartVideo() }
    }, 200)
  }

  function view({ cols, rows, visible }) {
    const nc = Math.max(8, Math.min(200, cols | 0)), nr = Math.max(4, Math.min(120, rows | 0))
    Object.assign(S.view, { cols: nc, rows: nr, visible: !!visible })
    if (!S.view.visible) { stopVideo(); return {} }
    if (S.view.mode === 'eco') { startEcoMeter(); return {} }
    if (S.view.mode === 'cover') { if (S.queue[S.qi]) fetchCover(S.queue[S.qi]).catch(() => {}); return {} }
    if (!ff && !starting) restartVideo()
    return {}
  }

  function dispose() {
    if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null }
    shutdownMpv()
    clearTempCookie()
    if (!isWin) try { fs.unlinkSync(sockPath) } catch (e) {}
  }

  const handlers = {
    'wd.state': async () => { await ready; return snapshot() },
    'wd.tracks': tracks, 'wd.add': add, 'wd.search': search, 'wd.addTrack': addTrack, 'wd.importPlaylist': importPlaylist,
    'wd.listMyPlaylists': listMyPlaylists,
    'wd.authConnect': authConnect, 'wd.authDisconnect': authDisconnect, 'wd.syncLibrary': syncLibrary,
    'wd.sync': sync, 'wd.create': create, 'wd.rename': rename, 'wd.delete': del,
    'wd.removeTrack': removeTrack, 'wd.copy': copy,
    'wd.play': play, 'wd.toggle': toggle, 'wd.next': () => next(false), 'wd.prev': prev,
    'wd.jump': ({ index }) => load(index).then(() => ({})),
    'wd.recheck': checkTools,
    'wd.seek': seek, 'wd.volume': volume, 'wd.volStep': volStep, 'wd.cycleDeck': cycleDeck,
    'wd.mute': mute, 'wd.speed': speed, 'wd.sleep': sleep,
    'wd.opt': opt, 'wd.stop': stop, 'wd.view': view,
  }
  return { handlers, dispose, state: S, ready }
}
