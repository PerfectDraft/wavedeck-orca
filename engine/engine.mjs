// WaveDeck engine: low-RAM YouTube & YouTube Music deck for Windows/macOS/Linux.
//   audio  -> one mpv process (3MiB cache, auto-idle shutdown), driven over JSON IPC
//   cover  -> crisp native thumbnail preview fetched via Node fetch (0 MB ffmpeg)
//   eco    -> zero-ffmpeg reactive spectrum mode (0 MB video)
//   video  -> optional ffmpeg 160x90 @ 12fps decoder
//   oauth  -> Google OAuth 2.0 (PKCE + loopback callback) for YouTube Data API v3 playlists & Liked Music
//   search -> built-in Songs, Playlists & YouTube Music search via yt-dlp

import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import http from 'node:http'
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
const COVER_HOST = /^https:\/\/([a-z0-9-]+\.)*(ytimg\.com|youtube\.com|ggpht\.com|googleusercontent\.com)\//i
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
    return 'Browser locked its cookies (common on Chrome/Edge on Windows). Use Google OAuth, Firefox, or cookies.txt'
  }
  const e = full.trim().split(/\r?\n/).filter((l) => /ERROR/.test(l)).pop() || full.trim().split(/\r?\n/).pop() || 'failed'
  if (/private/i.test(e)) return 'that playlist or video is private. Sign in via Google OAuth or set it to Unlisted'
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

const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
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
    const exp = Number(cols[4])
    if (!YT_COOKIE_DOMAIN.test(domain)) continue
    if (Number.isFinite(exp) && exp > 0 && exp < nowSec) continue
    kept.push({ line: trimmed, domain, name: cols[5] })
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

export function createEngine({ post, store, secrets = null, log = console }) {
  const S = {
    tapes: [],
    queue: [], qi: -1, from: null,
    shuffle: false, repeat: false,
    player: { title: null, channel: null, pos: 0, dur: 0, paused: true, vol: 70, muted: false, speed: 1, loading: false, error: null, mpvAlive: false },
    view: { cols: 0, rows: 0, visible: false, color: true, mode: 'cover' },
    auth: null,
    oauthClientId: '',
    oauthPending: false,
    sleepUntil: null,
    busy: null,
    missing: [],
  }

  // ---------------------------------------------------------------- YouTube Music auth helpers
  const tempCookiePath = path.join(os.tmpdir(), `wavedeck-cookies-${process.pid}.txt`)
  let hasTempCookie = false
  let oauthServer = null, oauthTimeout = null

  function stopOAuthServer() {
    if (oauthTimeout) { clearTimeout(oauthTimeout); oauthTimeout = null }
    if (oauthServer) { try { oauthServer.close() } catch (e) {} oauthServer = null }
    if (S.oauthPending) { S.oauthPending = false; pub() }
  }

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
  function ytdlAuthArgs(cfg = S.auth) {
    if (!cfg || cfg.kind === 'oauth') return []
    if (cfg.kind === 'file' && cfg.filePath) return ['--cookies', cfg.filePath]
    if ((cfg.kind === 'text' || cfg.kind === 'browser') && hasTempCookie) return ['--cookies', tempCookiePath]
    if (cfg.kind === 'browser' && BROWSERS.includes(cfg.browser)) return ['--cookies-from-browser', cfg.browser]
    return []
  }
  function mpvAuthArgs(cfg = S.auth) {
    if (!cfg || cfg.kind === 'oauth' || mpvNoAuth) return []
    if (cfg.kind === 'file' && cfg.filePath) return ['--ytdl-raw-options-append=cookies=' + cfg.filePath.replace(/\\/g, '/')]
    if ((cfg.kind === 'text' || cfg.kind === 'browser') && hasTempCookie) return ['--ytdl-raw-options-append=cookies=' + tempCookiePath.replace(/\\/g, '/')]
    // Never pass live --cookies-from-browser to mpv on Windows/desktop (open browser locks DB and breaks all public songs)
    return []
  }

  async function readOAuthSecret() {
    if (!secrets) return null
    try {
      const raw = await secrets.get('ytm.oauth')
      return raw ? JSON.parse(raw) : null
    } catch (e) { return null }
  }
  async function writeOAuthSecret(obj) {
    if (!secrets) throw new Error('encrypted secret storage is unavailable')
    await secrets.set('ytm.oauth', JSON.stringify(obj))
  }

  async function getOAuthAccessToken() {
    const data = await readOAuthSecret()
    if (!data || !data.refreshToken) throw new Error('Google OAuth session expired — please sign in again')
    if (data.accessToken && data.expiresAt && Date.now() < data.expiresAt - 60e3) return data.accessToken
    const params = new URLSearchParams({
      client_id: data.clientId,
      grant_type: 'refresh_token',
      refresh_token: data.refreshToken,
    })
    if (data.clientSecret) params.set('client_secret', data.clientSecret)
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    })
    const j = await res.json().catch(() => ({}))
    if (!res.ok || !j.access_token) throw new Error(j.error_description || j.error || 'failed to refresh Google token')
    data.accessToken = j.access_token
    data.expiresAt = Date.now() + (j.expires_in || 3600) * 1000
    await writeOAuthSecret(data)
    return data.accessToken
  }

  async function ytApi(endpoint, query = {}) {
    const token = await getOAuthAccessToken()
    const u = new URL(`https://www.googleapis.com/youtube/v3/${endpoint}`)
    for (const [k, v] of Object.entries(query)) if (v != null) u.searchParams.set(k, String(v))
    const res = await fetch(u.toString(), { headers: { authorization: `Bearer ${token}` } })
    const j = await res.json().catch(() => ({}))
    if (!res.ok) {
      const msg = (j.error && j.error.message) || `YouTube API error (${res.status})`
      throw new Error(msg)
    }
    return j
  }

  async function fetchApiPlaylistTracks(playlistId, maxItems = 200) {
    const tracks = []
    let pageToken = null
    while (tracks.length < maxItems) {
      const d = await ytApi('playlistItems', {
        part: 'snippet,contentDetails',
        playlistId,
        maxResults: Math.min(50, maxItems - tracks.length),
        pageToken,
      })
      for (const it of d.items || []) {
        const sn = it.snippet || {}
        const vid = (it.contentDetails && it.contentDetails.videoId) || (sn.resourceId && sn.resourceId.videoId)
        if (!vid || sn.title === 'Deleted video' || sn.title === 'Private video') continue
        const thumbs = sn.thumbnails || {}
        const th = (thumbs.maxres || thumbs.standard || thumbs.high || thumbs.medium || thumbs.default || {}).url
          || `https://i.ytimg.com/vi/${vid}/hqdefault.jpg`
        tracks.push({
          id: vid,
          url: `https://www.youtube.com/watch?v=${vid}`,
          title: sn.title || 'untitled',
          duration: null,
          channel: sn.videoOwnerChannelTitle || sn.channelTitle || null,
          thumb: th,
        })
      }
      pageToken = d.nextPageToken || null
      if (!pageToken) break
    }
    return tracks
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
    auth: S.auth, oauthClientId: S.oauthClientId,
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
        S.oauthClientId = d.oauthClientId || ''
        if (d.auth && d.auth.kind) {
          if (d.auth.kind === 'oauth') {
            const oa = await readOAuthSecret()
            if (oa && oa.refreshToken) S.auth = d.auth
          } else if (d.auth.kind === 'text' && secrets) {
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
    const vid = videoIdOf(t.url)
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
      auth: S.auth ? { kind: S.auth.kind, label: S.auth.label, channel: S.auth.channel || null, connectedAt: S.auth.connectedAt || null } : null,
      oauthClientId: S.oauthClientId,
      oauthPending: S.oauthPending,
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

  // ---------------------------------------------------------------- Google OAuth 2.0 + cookie fallback
  async function oauthStart({ clientId, clientSecret }) {
    const cid = String(clientId || S.oauthClientId || '').trim()
    const existingSecret = await readOAuthSecret()
    const csec = String(clientSecret || (existingSecret && existingSecret.clientSecret) || '').trim()
    if (!cid) throw new Error('Enter your Google OAuth Client ID first (Desktop app)')
    S.oauthClientId = cid
    save()

    stopOAuthServer()
    const verifier = b64url(crypto.randomBytes(32))
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest())
    const state = b64url(crypto.randomBytes(16))

    const port = await new Promise((resolve, reject) => {
      const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url, 'http://127.0.0.1')
        if (u.pathname !== '/callback') { res.writeHead(404); res.end('Not found'); return }
        const gotState = u.searchParams.get('state')
        const code = u.searchParams.get('code')
        const err = u.searchParams.get('error')
        const page = (ok, msg) => `<!doctype html><html><head><meta charset="utf-8"><title>WaveDeck</title>
          <style>body{margin:0;height:100vh;display:grid;place-items:center;background:#181816;color:#e8e4dc;font:14px/1.5 "Segoe UI",system-ui,sans-serif}
          .c{background:#22211e;border:1px solid #35342f;border-radius:12px;padding:24px 28px;max-width:420px;text-align:center}
          h2{margin:0 0 8px;font-size:17px;color:${ok ? '#5ec27e' : '#e87467'}}p{margin:0;color:#9c988f;font-size:13px}</style></head>
          <body><div class="c"><h2>${ok ? 'Connected to WaveDeck' : 'Sign-in failed'}</h2><p>${msg}</p></div></body></html>`

        if (err || !code || gotState !== state) {
          res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
          res.end(page(false, err || 'Invalid OAuth callback. Please try again from Orca.'))
          stopOAuthServer()
          post('wd.note', { text: 'Google sign-in cancelled or failed', bad: true })
          return
        }

        try {
          const redirectUri = `http://127.0.0.1:${port}/callback`
          const params = new URLSearchParams({
            client_id: cid,
            code,
            code_verifier: verifier,
            grant_type: 'authorization_code',
            redirect_uri: redirectUri,
          })
          if (csec) params.set('client_secret', csec)
          const tokRes = await fetch('https://oauth2.googleapis.com/token', {
            method: 'POST',
            headers: { 'content-type': 'application/x-www-form-urlencoded' },
            body: params.toString(),
          })
          const tok = await tokRes.json().catch(() => ({}))
          if (!tokRes.ok || !tok.access_token) throw new Error(tok.error_description || tok.error || 'Token exchange failed')

          await writeOAuthSecret({
            clientId: cid,
            clientSecret: csec || '',
            accessToken: tok.access_token,
            refreshToken: tok.refresh_token || (existingSecret && existingSecret.refreshToken) || '',
            expiresAt: Date.now() + (tok.expires_in || 3600) * 1000,
          })

          let channelName = 'Google Account'
          try {
            const ch = await ytApi('channels', { part: 'snippet', mine: 'true' })
            const first = ch.items && ch.items[0] && ch.items[0].snippet
            if (first && first.title) channelName = first.title
          } catch (e) {}

          S.auth = { kind: 'oauth', label: channelName, channel: channelName, connectedAt: Date.now() }
          save()
          stopOAuthServer()
          pub()
          post('wd.note', { text: `Signed in to YouTube Music as ${channelName}` })
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
          res.end(page(true, `Signed in as ${channelName}. You can close this tab and return to Orca.`))
        } catch (e) {
          stopOAuthServer()
          post('wd.note', { text: e.message || 'Google sign-in failed', bad: true })
          res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' })
          res.end(page(false, e.message || 'Token exchange failed.'))
        }
      })
      srv.on('error', reject)
      srv.listen(0, '127.0.0.1', () => { oauthServer = srv; resolve(srv.address().port) })
    })

    S.oauthPending = true; pub()
    oauthTimeout = setTimeout(() => { stopOAuthServer() }, 5 * 60e3)

    const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth')
    authUrl.searchParams.set('client_id', cid)
    authUrl.searchParams.set('redirect_uri', `http://127.0.0.1:${port}/callback`)
    authUrl.searchParams.set('response_type', 'code')
    authUrl.searchParams.set('scope', 'https://www.googleapis.com/auth/youtube.readonly')
    authUrl.searchParams.set('access_type', 'offline')
    authUrl.searchParams.set('prompt', 'consent')
    authUrl.searchParams.set('code_challenge', challenge)
    authUrl.searchParams.set('code_challenge_method', 'S256')
    authUrl.searchParams.set('state', state)

    return { authUrl: authUrl.toString() }
  }

  async function listMyPlaylists() {
    if (!S.auth || S.auth.kind !== 'oauth') throw new Error('Sign in with Google OAuth to browse your YouTube playlists')
    S.busy = { what: 'loading your playlists', url: 'youtube' }; pub()
    try {
      const d = await ytApi('playlists', { part: 'snippet,contentDetails,status', mine: 'true', maxResults: 50 })
      const playlists = (d.items || []).map((p) => ({
        id: p.id,
        title: (p.snippet && p.snippet.title) || 'Untitled playlist',
        count: (p.contentDetails && p.contentDetails.itemCount) || 0,
        privacy: (p.status && p.status.privacyStatus) || 'public',
      }))
      return { playlists }
    } finally { S.busy = null; pub() }
  }

  async function importOAuthPlaylist({ playlistId, title, playNow }) {
    if (!S.auth || S.auth.kind !== 'oauth') throw new Error('Sign in with Google OAuth first')
    S.busy = { what: `syncing ${title || 'playlist'}`, url: playlistId }; pub()
    try {
      const tracks = await fetchApiPlaylistTracks(playlistId, 200)
      const url = `https://www.youtube.com/playlist?list=${playlistId}`
      const existing = S.tapes.find((t) => t.apiPlaylistId === playlistId || t.url === url)
      if (existing) {
        existing.tracks = tracks; existing.syncedAt = Date.now(); existing.apiPlaylistId = playlistId
        save(); pub()
        if (playNow && tracks.length) await play({ id: existing.id })
        return { tape: existing.id, message: `Synced “${existing.name}”: ${tracks.length} tracks` }
      }
      const t = { id: uid(), name: title || 'YouTube playlist', kind: 'youtube', url, apiPlaylistId: playlistId, syncedAt: Date.now(), tracks }
      S.tapes.unshift(t); save(); pub()
      if (playNow && tracks.length) await play({ id: t.id })
      return { tape: t.id, message: `Imported “${t.name}” (${tracks.length} tracks)` }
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
    try {
      // For browser sign-in, snapshot cookies into tempCookiePath so reopening Chrome/Edge never locks WaveDeck out!
      const authArgs = candidate.kind === 'browser'
        ? ['--cookies-from-browser', candidate.browser, '--cookies', tempCookiePath]
        : ytdlAuthArgs(candidate)
      if (candidate.kind === 'browser') wroteTemp = true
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
      if (candidate.kind === 'browser' && fs.existsSync(tempCookiePath)) {
        const filtered = filterYouTubeCookies(fs.readFileSync(tempCookiePath, 'utf8'))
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
      if (mpv) {
        const wasPlaying = !S.player.paused, curIdx = S.qi, curPos = clock()
        shutdownMpv()
        if (wasPlaying && curIdx >= 0) load(curIdx, { resume: curPos }).catch(() => {})
      }
      return { message: `Connected (${candidate.label})` }
    } catch (e) {
      if (wroteTemp && (!S.auth || (S.auth.kind !== 'text' && S.auth.kind !== 'browser'))) clearTempCookie()
      throw e
    } finally { S.busy = null; pub() }
  }

  async function authDisconnect() {
    stopOAuthServer()
    S.auth = null
    clearTempCookie()
    if (secrets) {
      await secrets.delete('ytm.cookies').catch(() => {})
      await secrets.delete('ytm.oauth').catch(() => {})
    }
    save(); pub()
    if (mpv) shutdownMpv()
    return { message: 'Signed out' }
  }

  async function syncLibrary({ which }) {
    if (!S.auth) throw new Error('Sign in to YouTube Music first')
    if (S.auth.kind === 'oauth') {
      if (which === 'lm') {
        try { return await importOAuthPlaylist({ playlistId: 'LM', title: 'YTM · Liked Music', playNow: false }) }
        catch (e) { return await importOAuthPlaylist({ playlistId: 'LL', title: 'YouTube · Liked', playNow: false }) }
      }
      if (which === 'll') return await importOAuthPlaylist({ playlistId: 'LL', title: 'YouTube · Liked', playNow: false })
      throw new Error('Watch Later / History are restricted by Google API — use cookies.txt for those')
    }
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
      const raw = await run('yt-dlp', [...ytdlAuthArgs(), '-J', '--flat-playlist', '--no-warnings', '--playlist-end', String(spec.limit), '--', spec.url], { timeout: 120000 })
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

  async function add({ url, into, searchKind = 'songs' }) {
    if (!isUrl(url)) return search({ query: url, kind: searchKind })
    url = url.trim()
    S.busy = { what: 'reading the link', url }; pub()
    try {
      const baseArgs = ['-J', '--flat-playlist', '--no-warnings', '--', url]
      const safeAuth = S.auth && S.auth.kind === 'browser' && !hasTempCookie ? [] : ytdlAuthArgs()
      let raw
      try { raw = await run('yt-dlp', [...safeAuth, ...baseArgs], { timeout: 120000 }) }
      catch (e) { if (!safeAuth.length) throw e; raw = await run('yt-dlp', baseArgs, { timeout: 120000 }) }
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
    if (t.kind !== 'youtube') throw new Error('only YouTube playlists can be synced')
    if (t.apiPlaylistId && S.auth && S.auth.kind === 'oauth') {
      return importOAuthPlaylist({ playlistId: t.apiPlaylistId, title: t.name, playNow: false })
    }
    S.busy = { what: 'syncing ' + t.name, url: t.url }; pub()
    try {
      const limitArgs = /feed\/history/.test(t.url) ? ['--playlist-end', '50'] : []
      const baseArgs = ['-J', '--flat-playlist', '--no-warnings', ...limitArgs, '--', t.url]
      const auth = ytdlAuthArgs()
      let raw
      try { raw = await run('yt-dlp', [...auth, ...baseArgs], { timeout: 120000 }) }
      catch (e) {
        if (!auth.length || /list=(LM|LL|WL)|feed\/history/.test(t.url)) throw e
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
  function removeTrack({ id, trackId }) { const t = tape(id); if (t.kind !== 'mix') throw new Error('this deck mirrors a YouTube playlist; edit it on YouTube and sync'); t.tracks = t.tracks.filter((x) => x.id !== trackId); save(); pub(); return { message: 'Removed' } }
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
    await cmd(['loadfile', t.url, 'replace'])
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
    const hit = vurls.get(t.url)
    if (hit && Date.now() - hit.at < 3600e3) return hit.url
    const baseArgs = ['-g', '--no-warnings', '-f', 'bv*[height<=360][vcodec!*=av01]/bv*[height<=480]/b[height<=480]/b', '--', t.url]
    const safeAuth = S.auth && S.auth.kind === 'browser' && !hasTempCookie ? [] : ytdlAuthArgs()
    let out
    try {
      out = await run('yt-dlp', [...safeAuth, ...baseArgs], { timeout: 60000 })
    } catch (e) {
      if (!safeAuth.length) throw e
      out = await run('yt-dlp', baseArgs, { timeout: 60000 })
    }
    const url = out.split(/\r?\n/).map((s) => s.trim()).find(isUrl)
    if (!url) throw new Error('no video stream')
    if (vurls.size >= MAX_VURLS) vurls.delete(vurls.keys().next().value)
    vurls.set(t.url, { url, at: Date.now() })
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
    stopOAuthServer()
    if (sleepTimer) { clearTimeout(sleepTimer); sleepTimer = null }
    shutdownMpv()
    clearTempCookie()
    if (!isWin) try { fs.unlinkSync(sockPath) } catch (e) {}
  }

  const handlers = {
    'wd.state': async () => { await ready; return snapshot() },
    'wd.tracks': tracks, 'wd.add': add, 'wd.search': search, 'wd.addTrack': addTrack, 'wd.importPlaylist': importPlaylist,
    'wd.oauthStart': oauthStart, 'wd.oauthCancel': () => { stopOAuthServer(); return {} },
    'wd.listMyPlaylists': listMyPlaylists, 'wd.importOAuthPlaylist': importOAuthPlaylist,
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
