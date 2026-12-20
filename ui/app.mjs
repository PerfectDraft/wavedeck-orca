// WaveDeck: Orca-native YouTube & YouTube Music audio/visual deck.
import { html, render, useState, useEffect, useRef, useCallback } from './vendor/preact-htm.mjs'

// ------------------------------------------------------------------ bridge
const orca = window.orca && window.orca.plugin ? window.orca : null
const unwrap = (r) => (r && typeof r === 'object' && 'output' in r ? r.output : r)
const bridge = orca
  ? {
      request: (n, i = {}) => orca.plugin.request(n, i, { timeoutMs: 120000 }).then(unwrap),
      on: (n, cb) => { const d = orca.plugin.on(n, cb); return () => d && d.dispose && d.dispose() },
    }
  : (() => {
      const es = new EventSource('/events'), subs = {}
      const on = (n, cb) => {
        (subs[n] ||= new Set()).add(cb)
        if (!subs[n].hooked) {
          subs[n].hooked = true
          es.addEventListener(n, (e) => { const d = JSON.parse(e.data); for (const f of subs[n]) f(d) })
        }
        return () => subs[n].delete(cb)
      }
      const request = async (n, i = {}) => {
        const r = await fetch('/api/' + n, { method: 'POST', body: JSON.stringify(i) })
        const j = await r.json()
        if (!r.ok) throw new Error(j.error || 'failed')
        return unwrap(j)
      }
      return { request, on }
    })()

// ------------------------------------------------------------------ icons (Lucide-style)
const I = {
  play: html`<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 4.8v14.4a1 1 0 0 0 1.5.86l12-7.2a1 1 0 0 0 0-1.72l-12-7.2A1 1 0 0 0 6 4.8Z"/></svg>`,
  pause: html`<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4.5" height="16" rx="1.2"/><rect x="13.5" y="4" width="4.5" height="16" rx="1.2"/></svg>`,
  prev: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 20 9 12l10-8v16Z"/><path d="M5 19V5"/></svg>`,
  next: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m5 4 10 8-10 8V4Z"/><path d="M19 5v14"/></svg>`,
  shuffle: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m18 14 4 4-4 4"/><path d="m18 2 4 4-4 4"/><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22"/><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2"/><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45"/></svg>`,
  repeat: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/></svg>`,
  vol: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  mute: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H2v6h4l5 4V5Z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>`,
  search: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/></svg>`,
  list: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>`,
  disc: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="2.5"/></svg>`,
  music: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>`,
  plus: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>`,
  x: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
  sync: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"/><path d="M16 16h5v5"/></svg>`,
  help: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"/><path d="M12 17h.01"/></svg>`,
  user: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="8" r="4"/><path d="M20 21a8 8 0 0 0-16 0"/></svg>`,
}

// ------------------------------------------------------------------ helpers
const mmss = (s) => {
  if (!s && s !== 0) return '--:--'
  s = Math.max(0, Math.floor(s))
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), x = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`
}
const long = (s) => {
  if (!s) return ''
  const h = Math.floor(s / 3600), m = Math.round((s % 3600) / 60)
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m} min`
}
const ago = (t) => {
  const s = Math.max(0, (Date.now() - t) / 1000)
  return s < 60 ? Math.round(s) + 's' : s < 3600 ? Math.round(s / 60) + 'm' : Math.round(s / 3600) + 'h'
}
const SLEEP_STEPS = [0, 15, 30, 45, 60]
const css = (v, d) => getComputedStyle(document.documentElement).getPropertyValue(v).trim() || d
const clean = (e) => String((e && e.message) || e || 'something went wrong').replace(/^(Error: )+/, '')

function useTicker(ms, on = true) {
  const [, set] = useState(0)
  useEffect(() => {
    if (!on) return
    const t = setInterval(() => { if (!document.hidden) set((x) => x + 1) }, ms)
    return () => clearInterval(t)
  }, [ms, on])
}

// ------------------------------------------------------------------ the screen
const FONT = { ascii: 6, dots: 6 }
const MAXPX = 160
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v)
const unb64 = typeof Uint8Array.fromBase64 === 'function' ? (s) => Uint8Array.fromBase64(s)
  : (s) => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u }

function Screen({ color, mode, title, playing, onToggleColor }) {
  const cv = useRef(null), box = useRef(null), last = useRef(null)
  const dims = useRef({ cols: 0, rows: 0, cw: 5, ch: 8, W: 0, H: 0 })
  const live = useRef({ color, mode, title, playing }); live.current = { color, mode, title, playing }
  const api = useRef({})

  useEffect(() => {
    const c = cv.current, ctx = c.getContext('2d')
    const px = document.createElement('canvas'), pctx = px.getContext('2d')
    const gl = document.createElement('canvas'), gctx = gl.getContext('2d')
    let img = null, visible = true, raf = 0, idleT = 0, dpr = 1
    const timers = new Set()
    const fx = { tuneAt: -1e9, firstAt: -1e9, lv: 0, slow: 0, env: 0, bars: new Float32Array(24) }
    const isVideo = () => live.current.mode === 'video'
    const isEco = () => live.current.mode === 'eco'
    const size = () => FONT[live.current.mode] || 6
    const font = () => `${size()}px "JetBrains Mono", ui-monospace, monospace`

    function measure() {
      const r = box.current.getBoundingClientRect(), avail = Math.max(80, r.width - 2)
      dpr = Math.min(devicePixelRatio || 1, 2)
      let cols, rows, cw, ch
      if (isEco()) {
        cols = 64; rows = 24
        cw = avail / cols; ch = Math.max(66, Math.min(88, avail * 0.28)) / rows
      } else if (isVideo()) {
        cols = Math.min(MAXPX, Math.floor(avail / 2)); rows = Math.round((cols * 9) / 16)
        cw = ch = avail / cols
      } else {
        ctx.font = font()
        cw = ctx.measureText('M').width; ch = size() * (live.current.mode === 'dots' ? 1.18 : 1.05)
        cols = Math.max(20, Math.floor(avail / cw)); rows = Math.max(8, Math.round((cols * cw * 9) / 16 / ch))
      }
      const W = cols * cw, H = rows * ch
      dims.current = { cols, rows, cw, ch, W, H }
      c.width = Math.round(W * dpr); c.height = Math.round(H * dpr)
      c.style.width = W + 'px'; c.style.height = H + 'px'
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      gl.width = Math.max(8, Math.round(W / 9)); gl.height = Math.max(5, Math.round(H / 9))
      last.current = null; img = null
      report(); draw(performance.now())
    }
    const report = () => bridge.request('wd.view', { cols: dims.current.cols, rows: dims.current.rows, visible }).catch(() => {})

    function glow(src, base, beat = 1) {
      const { W, H } = dims.current
      gctx.imageSmoothingEnabled = true
      gctx.clearRect(0, 0, gl.width, gl.height); gctx.drawImage(src, 0, 0, gl.width, gl.height)
      ctx.save(); ctx.globalCompositeOperation = 'lighter'; ctx.globalAlpha = clamp(base + fx.env * 0.45 * beat, 0, 1)
      ctx.imageSmoothingEnabled = true; ctx.drawImage(gl, 0, 0, W, H); ctx.restore()
    }
    function pulse() { fx.env = Math.max(clamp((fx.lv - fx.slow) * 2.6, 0, 1), fx.env * 0.82) }

    function paintVideo(rgb) {
      const { cols, rows, W, H } = dims.current
      if (!img || px.width !== cols || px.height !== rows) { px.width = cols; px.height = rows; img = pctx.createImageData(cols, rows) }
      const d = img.data, mono = !live.current.color, n = cols * rows
      for (let i = 0, j = 0, k = 0; i < n; i++, j += 3, k += 4) {
        if (mono) { const y = 0.2126 * rgb[j] + 0.7152 * rgb[j + 1] + 0.0722 * rgb[j + 2]; d[k] = y; d[k + 1] = y * 0.74; d[k + 2] = y * 0.36 }
        else { d[k] = rgb[j]; d[k + 1] = rgb[j + 1]; d[k + 2] = rgb[j + 2] }
        d[k + 3] = 255
      }
      pctx.putImageData(img, 0, 0)
      ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'medium'
      ctx.drawImage(px, 0, 0, W, H)
    }

    function paintText(f, rgb) {
      const { cw, ch, cols } = dims.current
      ctx.font = font(); ctx.textBaseline = 'top'
      const lines = f.chars.split('\n'), fc = f.cols || cols
      if (!rgb) {
        ctx.fillStyle = css('--acc', '#e5a853')
        for (let y = 0; y < lines.length; y++) ctx.fillText(lines[y], 0, y * ch)
      } else {
        let prev = ''
        for (let y = 0; y < lines.length; y++) {
          const L = lines[y]
          for (let x = 0; x < L.length; x++) {
            const s = L[x]; if (s === ' ' || s === '⠀') continue
            const k = (y * fc + x) * 3, r = rgb[k], g = rgb[k + 1], b = rgb[k + 2]
            const mx = Math.max(r, g, b, 1), lift = Math.min(2.3, 210 / mx)
            const st = `rgb(${Math.min(255, r * lift) | 0},${Math.min(255, g * lift) | 0},${Math.min(255, b * lift) | 0})`
            if (st !== prev) { ctx.fillStyle = st; prev = st }
            ctx.fillText(s, x * cw, y * ch)
          }
        }
      }
      glow(c, 0.22)
    }

    function paint(f) {
      const { W, H } = dims.current
      ctx.fillStyle = css('--screen', '#11110f'); ctx.fillRect(0, 0, W, H)
      const rgb = f.colors ? (f._rgb ||= unb64(f.colors)) : null
      if (f.mode === 'video') { if (rgb) paintVideo(rgb) } else paintText(f, live.current.color ? rgb : null)
    }

    // Eco mode: compact, warm Orca-native rounded-pill audio spectrum (0 MB video RAM)
    function ecoViz(t) {
      const { W, H } = dims.current
      const bg = css('--screen', '#11110f'), acc = css('--acc', '#e5a853'), dim = css('--dim', '#928e86'), fg = css('--fg', '#e8e4dc')
      ctx.fillStyle = bg; ctx.fillRect(0, 0, W, H)
      const n = fx.bars.length, pad = 14, bw = (W - pad * 2) / n, maxH = H * 0.56, midY = H * 0.56
      const active = live.current.playing
      for (let i = 0; i < n; i++) {
        const shape = Math.sin((i / (n - 1)) * Math.PI) * 0.65 + 0.35
        const wave = 0.5 + 0.5 * Math.sin(t / 190 + i * 0.6) * Math.cos(t / 300 - i * 0.28)
        const target = active ? clamp((0.18 + fx.lv * 0.85) * shape * (0.45 + wave * 0.72), 0.08, 1) : 0.08
        fx.bars[i] = fx.bars[i] * 0.68 + target * 0.32
        const bh = Math.max(4, fx.bars[i] * maxH), rw = Math.max(2.5, bw - 4)
        const x = pad + i * bw + (bw - rw) / 2, y = midY - bh / 2
        ctx.fillStyle = live.current.color && fx.bars[i] > 0.62 ? fg : acc
        ctx.globalAlpha = active ? 0.32 + fx.bars[i] * 0.68 : 0.2
        ctx.beginPath()
        ctx.roundRect ? ctx.roundRect(x, y, rw, bh, 99) : ctx.rect(x, y, rw, bh)
        ctx.fill()
      }
      ctx.globalAlpha = 1
      ctx.font = '500 10px "Segoe UI", system-ui, sans-serif'; ctx.textBaseline = 'top'
      ctx.fillStyle = dim
      ctx.fillText(active ? 'Eco audio · 0 MB video' : 'Eco audio · standby', pad, 8)
    }

    function idlePlaceholder() {
      const { W, H } = dims.current
      ctx.fillStyle = css('--screen', '#11110f'); ctx.fillRect(0, 0, W, H)
      ctx.font = '500 11px "Segoe UI", system-ui, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
      ctx.fillStyle = css('--dim', '#928e86')
      ctx.fillText(live.current.title ? 'Loading video…' : 'Select a track to play', W / 2, H / 2)
      ctx.textAlign = 'left'
    }

    const stage = () => (isEco() ? 'eco' : last.current ? 'live' : 'idle')
    function draw(t) {
      const st = stage()
      if (st === 'eco') ecoViz(t)
      else if (st === 'live') paint(last.current)
      else idlePlaceholder()
    }
    function loop(t) {
      raf = 0; if (!visible) return
      const st = stage()
      if (st !== 'eco') { draw(t); return }
      const step = live.current.playing ? 100 : 400
      if (t - idleT > step) { idleT = t; draw(t) }
      raf = requestAnimationFrame(loop)
    }
    const kick = () => { if (visible && !raf) raf = requestAnimationFrame(loop) }
    const clearTimers = () => { for (const t of timers) clearTimeout(t); timers.clear() }

    const offFrames = bridge.on('wd.frames', (b) => {
      const want = live.current.mode
      if (want === 'eco' || b.cols !== dims.current.cols || b.rows !== dims.current.rows || (b.mode && b.mode !== want)) return
      if (b.still) clearTimers()
      if (typeof b.lvl === 'number') { fx.lv = clamp((b.lvl + 36) / 30, 0, 1); fx.slow = fx.slow * 0.85 + fx.lv * 0.15 }
      for (const f of b.frames) {
        f.cols = b.cols; f.mode = b.mode || want
        const id = setTimeout(() => {
          timers.delete(id)
          last.current = f; pulse()
          if (visible) paint(f)
        }, f.d)
        timers.add(id)
      }
    })
    const offMeter = bridge.on('wd.meter', (b) => {
      if (typeof b.lvl === 'number') { fx.lv = clamp((b.lvl + 36) / 30, 0, 1); fx.slow = fx.slow * 0.85 + fx.lv * 0.15 }
    })
    const setVis = (v) => { if (v !== visible) { visible = v; report(); kick() } }
    const ro = new ResizeObserver(() => { clearTimeout(ro.t); ro.t = setTimeout(measure, 120) }); ro.observe(box.current)
    const io = new IntersectionObserver(([e]) => setVis(e.isIntersecting && !document.hidden)); io.observe(box.current)
    const vis = () => setVis(!document.hidden)
    document.addEventListener('visibilitychange', vis)
    document.fonts.ready.then(measure)
    api.current = {
      measure: () => { clearTimers(); measure(); kick() },
      draw: () => { draw(performance.now()); kick() },
      tune: () => { clearTimers(); last.current = null; kick() },
    }
    kick()
    return () => {
      offFrames(); offMeter(); ro.disconnect(); io.disconnect()
      document.removeEventListener('visibilitychange', vis)
      cancelAnimationFrame(raf); clearTimers(); visible = false; report()
    }
  }, [])
  useEffect(() => { api.current.measure && api.current.measure() }, [mode])
  useEffect(() => { api.current.draw && api.current.draw() }, [color, playing])
  useEffect(() => { api.current.tune && api.current.tune() }, [title])
  return html`<div class="screen" ref=${box}>
    <canvas ref=${cv} aria-label="WaveDeck visual"></canvas>
    <div class="screen-overlay">
      <button class="screen-pill" onClick=${onToggleColor} title="Toggle colour / monochrome (c)">${color ? 'Colour' : 'Mono'}</button>
    </div>
  </div>`
}

// ------------------------------------------------------------------ capsule bars
function PillBar({ value, max, accent, label, onChange }) {
  const ref = useRef(null)
  const pct = max > 0 ? clamp((value / max) * 100, 0, 100) : 0
  const pick = (e) => {
    if (!max || !ref.current) return
    const r = ref.current.getBoundingClientRect()
    onChange(clamp((e.clientX - r.left) / r.width, 0, 1) * max)
  }
  return html`<div class="bar-wrap" ref=${ref} onClick=${pick} role="slider" aria-label=${label} aria-valuemin="0" aria-valuemax=${Math.round(max || 0)} aria-valuenow=${Math.round(value)}>
    <div class="bar-track"><div class=${'bar-fill' + (accent ? ' acc' : '')} style=${{ width: pct + '%' }}></div></div>
  </div>`
}

// ------------------------------------------------------------------ app
function App() {
  const [s, setS] = useState(null)
  const [stamp, setStamp] = useState(Date.now())
  const [url, setUrl] = useState('')
  const [note, setNote] = useState(null)
  const [openId, setOpenId] = useState(null)
  const [detail, setDetail] = useState(null)
  const [filter, setFilter] = useState('')
  const [searchRes, setSearchRes] = useState(null)
  const [searchKind, setSearchKind] = useState('songs')
  const [authOpen, setAuthOpen] = useState(false)
  const [authTab, setAuthTab] = useState('text')
  const [authBrowser, setAuthBrowser] = useState('firefox')
  const [authFile, setAuthFile] = useState('')
  const [authCookies, setAuthCookies] = useState('')
  const [sel, setSel] = useState(0)
  const [naming, setNaming] = useState(null)
  const [confirmDel, setConfirmDel] = useState(false)
  const [copyFor, setCopyFor] = useState(null)
  const [help, setHelp] = useState(false)
  const [fleet, setFleet] = useState(null)
  const input = useRef(null), filterInput = useRef(null), nameInput = useRef(null), noteT = useRef(0)

  const say = useCallback((text, bad) => {
    if (!text) return
    setNote({ text, bad })
    clearTimeout(noteT.current)
    noteT.current = setTimeout(() => setNote(null), bad ? 7000 : 3500)
  }, [])
  const call = useCallback(async (n, i) => {
    try { const r = await bridge.request(n, i); if (r && r.message) say(r.message); return r }
    catch (e) { say(clean(e), true); return null }
  }, [])

  useEffect(() => {
    bridge.request('wd.state').then((x) => { setS(x); setStamp(Date.now()) }).catch((e) => say(clean(e), true))
    const off = bridge.on('wd.state', (x) => { setS(x); setStamp(Date.now()) })
    const offN = bridge.on('wd.note', (x) => x && say(x.text, !!x.bad))
    const pull = () => bridge.request('wd.fleet').then(setFleet).catch(() => {})
    pull(); const offF = bridge.on('wd.fleet', setFleet)
    const t = setInterval(() => { if (!document.hidden && !orca) pull() }, 15000)
    return () => { off(); offN(); offF(); clearInterval(t) }
  }, [])

  const tapes = s ? s.tapes : []
  const open = tapes.find((t) => t.id === openId) || null
  const openSig = open ? open.id + ':' + open.count + ':' + open.syncedAt : ''
  useEffect(() => {
    if (!open) { setDetail(null); return }
    bridge.request('wd.tracks', { id: open.id }).then(setDetail).catch((e) => say(clean(e), true))
  }, [openSig])
  useEffect(() => { setSel(0); setConfirmDel(false); setCopyFor(null); setFilter('') }, [openId])
  useEffect(() => { if (naming && nameInput.current) nameInput.current.focus() }, [naming])

  const p = s ? s.player : null
  const playing = !!(p && !p.paused && p.title)
  const sleepLeft = s && s.sleepUntil ? Math.max(0, Math.ceil((s.sleepUntil - Date.now()) / 60e3)) : 0
  useTicker(250, playing)
  useTicker(1000, !!(fleet && fleet.calling && fleet.calling.length) || !!sleepLeft)

  const pos = p ? Math.min(p.dur || Infinity, p.pos + (playing && !p.loading ? ((Date.now() - stamp) / 1000) * (p.speed || 1) : 0)) : 0
  const from = s && tapes.find((t) => t.id === s.from)
  const cur = s && s.current
  const mixes = tapes.filter((t) => t.kind === 'mix')
  const target = open && open.kind === 'mix' ? open : tapes.find((t) => t.id === 'singles')

  const allTracks = open && detail && detail.id === open.id ? detail.tracks : []
  const fq = filter.trim().toLowerCase()
  const visibleTracks = fq
    ? allTracks.map((t, idx) => ({ t, idx })).filter(({ t }) => (t.title || '').toLowerCase().includes(fq) || (t.channel || '').toLowerCase().includes(fq))
    : allTracks.map((t, idx) => ({ t, idx }))
  const rows = open ? visibleTracks : tapes

  const add = async (e) => {
    e.preventDefault()
    const u = url.trim(); if (!u) return
    setUrl('')
    const r = await call('wd.add', { url: u, into: target && target.id, searchKind })
    if (r && r.results) { setSearchRes(r); return }
    setSearchRes(null)
    if (r && r.tape && !(open && open.id === r.tape)) setOpenId(r.tape)
  }

  const switchSearchKind = async (kind) => {
    setSearchKind(kind)
    if (searchRes && searchRes.query && searchRes.kind !== kind) {
      const r = await call('wd.search', { query: searchRes.query, kind })
      if (r && r.results) setSearchRes(r)
    }
  }

  const connectAuth = async (e) => {
    e && e.preventDefault()
    const payload = authTab === 'browser'
      ? { kind: 'browser', browser: authBrowser }
      : authTab === 'file'
        ? { kind: 'file', filePath: authFile }
        : { kind: 'text', cookiesText: authCookies }
    const r = await call('wd.authConnect', payload)
    if (r) setAuthCookies('')
  }

  const syncLib = async (which) => {
    const r = await call('wd.syncLibrary', { which })
    if (r && r.tape) setOpenId(r.tape)
  }

  const cycleSleep = () => {
    const curStep = sleepLeft ? SLEEP_STEPS.find((m) => m >= sleepLeft) || 60 : 0
    const nextMins = SLEEP_STEPS[(SLEEP_STEPS.indexOf(curStep) + 1) % SLEEP_STEPS.length]
    call('wd.sleep', { mins: nextMins })
  }

  const submitName = async (e) => {
    e.preventDefault()
    const v = nameInput.current.value.trim(); const n = naming; setNaming(null); if (!v) return
    if (n === 'new') { const r = await call('wd.create', { name: v }); if (r && r.tape) setOpenId(r.tape) }
    else await call('wd.rename', { id: n, name: v })
  }

  const playRow = (i) => {
    if (open) { const row = visibleTracks[i]; if (row) call('wd.play', { id: open.id, index: row.idx }) }
    else if (tapes[i]) setOpenId(tapes[i].id)
  }

  useEffect(() => {
    const h = (e) => {
      if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) { if (e.key === 'Escape') { e.target.blur(); setNaming(null) } return }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      const k = e.key, n = rows.length
      if (k === ' ') { e.preventDefault(); call('wd.toggle') }
      else if (k === 'n') call('wd.next')
      else if (k === 'p') call('wd.prev')
      else if (k === 'm') call('wd.mute')
      else if (k === 'ArrowRight') call('wd.seek', { rel: 10 })
      else if (k === 'ArrowLeft') call('wd.seek', { rel: -10 })
      else if (k === '+' || k === '=') call('wd.volume', { v: (p ? p.vol : 70) + 5 })
      else if (k === '-') call('wd.volume', { v: (p ? p.vol : 70) - 5 })
      else if (k === 'j' || k === 'ArrowDown') { e.preventDefault(); setSel((x) => Math.min(Math.max(0, n - 1), x + 1)) }
      else if (k === 'k' || k === 'ArrowUp') { e.preventDefault(); setSel((x) => Math.max(0, x - 1)) }
      else if (k === 'Enter') playRow(sel)
      else if (k === 'Backspace' || k === 'h' || k === 'Escape') { if (searchRes) setSearchRes(null); else if (open) setOpenId(null) }
      else if (k === 'a' || k === '/') { e.preventDefault(); input.current && input.current.focus() }
      else if (k === 'f' && open) { e.preventDefault(); filterInput.current && filterInput.current.focus() }
      else if (k === 'c' && s) call('wd.opt', { color: !s.color })
      else if (k === 'd' && s) call('wd.opt', { mode: { eco: 'video', video: 'ascii', ascii: 'dots', dots: 'eco' }[s.mode] || 'eco' })
      else if (k === 's' && s) call('wd.opt', { shuffle: !s.shuffle })
      else if (k === 'r' && s) call('wd.opt', { repeat: !s.repeat })
      else if (k === '?') setHelp((x) => !x)
    }
    window.addEventListener('keydown', h); return () => window.removeEventListener('keydown', h)
  }, [s, p, rows, sel, open, searchRes])

  const nCall = fleet && fleet.calling ? fleet.calling.length : 0
  const nWork = fleet && fleet.working ? fleet.working.length : 0

  return html`<div class="wd">
    ${s && s.missing && s.missing.length ? html`<section class="card warn">
      <div class="card-hd">
        <div class="card-title"><strong>Setup required</strong><span class="sub">· ${s.missing.join(', ')}</span></div>
        <button class="chip-btn pri" onClick=${() => call('wd.recheck')}>Check again</button>
      </div>
      <div class="panel-body">
        <p>Install the missing tools in a terminal to start playback:</p>
        ${s.install && html`<pre class="cmd-pre">${s.install.cmd}</pre>`}
        ${s.install && s.install.note && html`<p>${s.install.note}</p>`}
      </div>
    </section>` : null}

    <section class="card">
      <div class="card-hd">
        <div class="card-title" title=${p && p.mpvAlive ? 'mpv active (3MiB cache)' : 'mpv idle (0 MB RAM)'}>
          <span class=${'dot' + (playing ? ' live' : p && p.title ? ' acc' : '')}></span>
          <strong>WaveDeck</strong>
          <span class="sub">· ${playing ? 'playing' : p && p.title ? 'paused' : 'idle'}</span>
        </div>
        <div class="card-actions">
          <span class="seg" role="radiogroup" aria-label="Display mode (d)">
            ${[['eco', 'Eco'], ['video', 'Video'], ['ascii', 'ASCII'], ['dots', 'Dots']].map(([m, lbl]) => html`<button role="radio" aria-checked=${!!s && s.mode === m} class=${s && s.mode === m ? 'on' : ''} onClick=${() => call('wd.opt', { mode: m })} title=${lbl + ' mode (d)'}>${lbl}</button>`)}
          </span>
          <button class=${'icon-btn' + (help ? ' on' : '')} onClick=${() => setHelp(!help)} title="Shortcuts & info (?)" aria-pressed=${help}>${I.help}</button>
        </div>
      </div>

      <div class="deck-body">
        <${Screen} color=${s ? s.color : true} mode=${s ? s.mode : 'eco'} title=${p && p.title} playing=${playing} onToggleColor=${() => s && call('wd.opt', { color: !s.color })} />

        <div class="np-head">
          <div class="np-title" title=${p && p.title}>${p && p.title ? p.title : 'Nothing playing'}</div>
          <div class="np-sub">
            ${p && p.loading ? html`Loading stream…` : from ? html`<button class="lnk" onClick=${() => setOpenId(from.id)}>${from.name}</button> · ${s.qi + 1}/${s.qn}${p.channel ? ' · ' + p.channel : ''}` : 'Search below or pick a playlist'}
          </div>
        </div>

        <div class="time-row">
          <span class="num">${mmss(pos)}</span>
          <${PillBar} value=${pos} max=${p ? p.dur : 0} accent=${true} label="Seek" onChange=${(t) => call('wd.seek', { t })} />
          <span class="num">${mmss(p && p.dur)}</span>
        </div>

        <div class="transport">
          <button class="icon-btn" onClick=${() => call('wd.prev')} disabled=${!s || !s.hasPrev} title="Previous (p)">${I.prev}</button>
          <button class="play-btn" onClick=${() => call('wd.toggle')} title="Play / Pause (Space)">${playing ? I.pause : I.play}</button>
          <button class="icon-btn" onClick=${() => call('wd.next')} disabled=${!s || !s.hasNext} title="Next (n)">${I.next}</button>
          <span class="sp"></span>
          <button class=${'icon-btn' + (s && s.shuffle ? ' on' : '')} onClick=${() => call('wd.opt', { shuffle: !s.shuffle })} aria-pressed=${!!(s && s.shuffle)} title="Shuffle (s)">${I.shuffle}</button>
          <button class=${'icon-btn' + (s && s.repeat ? ' on' : '')} onClick=${() => call('wd.opt', { repeat: !s.repeat })} aria-pressed=${!!(s && s.repeat)} title="Loop (r)">${I.repeat}</button>
          <button class=${'chip-btn' + (p && p.speed !== 1 ? ' on' : '')} onClick=${() => call('wd.speed', {})} title="Playback speed">${p ? p.speed : 1}x</button>
          <button class=${'chip-btn' + (sleepLeft ? ' on' : '')} onClick=${cycleSleep} title="Sleep timer — pauses & frees RAM">${sleepLeft ? `${sleepLeft}m` : 'Sleep'}</button>
        </div>

        <div class="vol-row" onWheel=${(e) => { e.preventDefault(); call('wd.volume', { v: (p ? p.vol : 70) + (e.deltaY < 0 ? 5 : -5) }) }}>
          <button class=${'icon-btn' + (p && p.muted ? ' on' : '')} onClick=${() => call('wd.mute')} title="Mute / Unmute (m)">${p && p.muted ? I.mute : I.vol}</button>
          <div class="vol-bar"><${PillBar} value=${p && !p.muted ? p.vol : 0} max=${100} accent=${false} label="Volume" onChange=${(v) => call('wd.volume', { v })} /></div>
          <span class="num">${p && p.muted ? 'Muted' : (p ? p.vol : 70) + '%'}</span>
        </div>
      </div>

      ${help && html`<div class="panel-body" style="border-top:1px solid var(--line)">
        <div class="keysgrid">
          ${[['Space', 'Play / pause'], ['n / p', 'Next / previous'], ['← / →', 'Seek 10s'], ['+ / - / m', 'Volume & mute'], ['a / /', 'Search or paste URL'], ['f', 'Filter tracks'], ['d / c', 'Mode & colour'], ['s / r', 'Shuffle & loop']].map(([k, v]) => html`<kbd>${k}</kbd><span>${v}</span>`)}
        </div>
        <p><b>Eco mode</b> skips video decoding (0 MB ffmpeg). When paused for 5 min, <b>mpv</b> auto-sleeps to free RAM and resumes at the same second.</p>
      </div>`}
    </section>

    <section class="card">
      <div class="search-body">
        <div class="search-top">
          <span class="seg" role="radiogroup" aria-label="Search type">
            ${[['songs', 'Songs'], ['playlists', 'Playlists'], ['ytm', 'YT Music']].map(([k, lbl]) => html`<button role="radio" aria-checked=${searchKind === k} class=${searchKind === k ? 'on' : ''} onClick=${() => switchSearchKind(k)}>${lbl}</button>`)}
          </span>
          ${s && s.busy ? html`<span class="num">${s.busy.what}…</span>` : null}
        </div>
        <form class="search-box" onSubmit=${add}>
          ${I.search}
          <input ref=${input} value=${url} onInput=${(e) => setUrl(e.currentTarget.value)} placeholder=${searchKind === 'playlists' ? 'Search playlists or paste URL…' : searchKind === 'ytm' ? 'Search YouTube Music or paste URL…' : 'Search songs or paste YouTube URL…'} spellcheck="false" disabled=${!!(s && s.busy)} />
          ${url && html`<button type="button" class="icon-btn" onClick=${() => setUrl('')}>${I.x}</button>`}
        </form>
        ${note && html`<div class=${'hint ' + (note.bad ? 'bad' : 'good')} role="status">${note.text}</div>`}
      </div>

      ${searchRes && html`<div style="border-top:1px solid var(--line)">
        <div class="card-hd">
          <div class="card-title"><strong>${searchRes.kind === 'playlists' ? 'Playlists' : searchRes.kind === 'ytm' ? 'YT Music' : 'Songs'}</strong><span class="sub">· “${searchRes.query}”</span></div>
          <button class="icon-btn" onClick=${() => setSearchRes(null)} title="Close (Esc)">${I.x}</button>
        </div>
        <div class="rows">
          ${!searchRes.results.length ? html`<div class="empty">No results found</div>` : searchRes.results.map((item, i) => item.kind === 'playlist' ? html`<div key=${item.id + i} class="row" onClick=${async () => { const r = await call('wd.importPlaylist', { url: item.url, playNow: true }); setSearchRes(null); if (r && r.tape) setOpenId(r.tape) }}>
            <span class="ico">${I.list}</span>
            <div class="main"><div class="nm">${item.title}</div><div class="meta">${item.channel || 'YouTube playlist'}${item.count ? ' · ' + item.count + ' tracks' : ''}</div></div>
            <span class="acts"><button class="icon-btn" onClick=${async (e) => { e.stopPropagation(); const r = await call('wd.importPlaylist', { url: item.url, playNow: false }); if (r && r.tape) setOpenId(r.tape) }} title="Save playlist to Library">${I.plus}</button></span>
            <span class="chev">›</span>
          </div>` : html`<div key=${item.id + i} class="row" onClick=${async () => { await call('wd.addTrack', { track: item, into: target && target.id, playNow: true }); setSearchRes(null) }}>
            <span class="ico">${I.music}</span>
            <div class="main"><div class="nm">${item.title}</div>${item.channel && html`<div class="meta">${item.channel}</div>`}</div>
            <span class="rt">${mmss(item.duration)}</span>
            <span class="acts"><button class="icon-btn" onClick=${async (e) => { e.stopPropagation(); await call('wd.addTrack', { track: item, into: target && target.id, playNow: false }) }} title=${'Add to ' + (target ? target.name : 'Singles')}>${I.plus}</button></span>
          </div>`)}
        </div>
      </div>`}
    </section>

    <section class="card">
      <div class="card-hd">
        ${!open ? html`
          <div class="card-title"><strong>Library</strong><span class="sub">· ${tapes.length} ${tapes.length === 1 ? 'deck' : 'decks'}</span></div>
          <div class="card-actions"><button class="chip-btn" onClick=${() => setNaming('new')}>+ New mix</button></div>
        ` : html`
          <div class="card-title"><button class="lnk" onClick=${() => setOpenId(null)}>‹ Library</button><span class="sub">/ ${open.name}</span></div>
          <div class="card-actions">
            ${open.kind === 'youtube' && html`<button class="icon-btn" onClick=${() => call('wd.sync', { id: open.id })} title="Sync from YouTube">${I.sync}</button>`}
            <button class="chip-btn pri" onClick=${() => call('wd.play', { id: open.id, shuffle: false })} disabled=${!open.count}>Play</button>
          </div>
        `}
      </div>

      ${naming && html`<form class="namer" onSubmit=${submitName}>
        <input ref=${nameInput} defaultValue=${naming === 'new' ? '' : (open && open.name) || ''} placeholder=${naming === 'new' ? 'Mix name…' : 'Rename deck…'} onBlur=${() => setTimeout(() => setNaming(null), 150)} />
        <button type="submit" class="chip-btn pri">Save</button>
      </form>`}

      ${!open && html`<div class="rows">
        ${tapes.map((t, i) => html`<div key=${t.id} class=${'row' + (i === sel ? ' sel' : '') + (s && s.from === t.id ? ' cur' : '')} onClick=${() => setOpenId(t.id)} onMouseEnter=${() => setSel(i)}>
          <span class="ico">${s && s.from === t.id && playing ? html`<span class="eq"><i></i><i></i><i></i></span>` : t.kind === 'youtube' ? I.list : I.disc}</span>
          <div class="main">
            <div class="nm">${t.name}</div>
            <div class="meta">${t.count} tracks${t.duration ? ' · ' + long(t.duration) : ''}${t.syncedAt ? ' · synced ' + ago(t.syncedAt) + ' ago' : ''}</div>
          </div>
          <span class="acts"><button class="icon-btn" onClick=${(e) => { e.stopPropagation(); call('wd.play', { id: t.id }) }} title="Play deck">${I.play}</button></span>
          <span class="chev">›</span>
        </div>`)}
      </div>`}

      ${open && html`
        <div class="subbar">
          <button class="chip-btn" onClick=${() => call('wd.play', { id: open.id, shuffle: true })} disabled=${!open.count}>Shuffle</button>
          ${open.id !== 'singles' && html`<button class="chip-btn" onClick=${() => setNaming(open.id)}>Rename</button>`}
          ${open.id !== 'singles' && (confirmDel ? html`<button class="chip-btn danger" onClick=${async () => { setConfirmDel(false); const id = open.id; setOpenId(null); await call('wd.delete', { id }) }}>Confirm delete</button>` : html`<button class="chip-btn" onClick=${() => setConfirmDel(true)}>Delete</button>`)}
        </div>
        ${allTracks.length > 5 && html`<div class="filterbar">
          ${I.search}
          <input ref=${filterInput} value=${filter} onInput=${(e) => { setFilter(e.currentTarget.value); setSel(0) }} placeholder="Filter tracks (f)…" spellcheck="false" />
          ${filter && html`<button class="icon-btn" onClick=${() => setFilter('')}>${I.x}</button>`}
        </div>`}
        <div class="rows">
          ${!detail ? html`<div class="empty">Loading tracks…</div>` : !visibleTracks.length ? html`<div class="empty">${fq ? 'No matching tracks' : 'Empty deck — search above or paste a link'}</div>` : visibleTracks.map(({ t, idx }, j) => {
            const here = s && s.from === open.id && cur && cur.id === t.id
            return html`<div key=${t.id + idx}>
              <div class=${'row' + (j === sel ? ' sel' : '') + (here ? ' cur' : '')} onClick=${() => call('wd.play', { id: open.id, index: idx })} onMouseEnter=${() => setSel(j)}>
                <span class="ico">${here && playing ? html`<span class="eq"><i></i><i></i><i></i></span>` : String(idx + 1).padStart(2, '0')}</span>
                <div class="main"><div class="nm">${t.title}</div>${t.channel && html`<div class="meta">${t.channel}</div>`}</div>
                <span class="rt">${mmss(t.duration)}</span>
                <span class="acts">
                  ${mixes.some((m) => m.id !== open.id) && html`<button class="icon-btn" onClick=${(e) => { e.stopPropagation(); setCopyFor(copyFor === t.id ? null : t.id) }} title="Add to mix">${I.plus}</button>`}
                  ${open.kind === 'mix' && html`<button class="icon-btn" onClick=${(e) => { e.stopPropagation(); call('wd.removeTrack', { id: open.id, trackId: t.id }) }} title="Remove">${I.x}</button>`}
                </span>
              </div>
              ${copyFor === t.id && html`<div class="copyto">Add to: ${mixes.filter((m) => m.id !== open.id).map((m) => html`<button class="chip-btn" onClick=${() => { setCopyFor(null); call('wd.copy', { id: open.id, trackId: t.id, to: m.id }) }}>${m.name}</button>`)}</div>`}
            </div>`
          })}
        </div>
      `}

      <div class="foot-row" onClick=${() => setAuthOpen(!authOpen)} role="button" tabindex="0">
        <span style="display:inline-flex;align-items:center;gap:7px">${I.user} YouTube Music Account</span>
        <span class="sub"><span class=${'dot' + (s && s.auth ? ' live' : '')}></span>${s && s.auth ? s.auth.label : 'Sign in'} ›</span>
      </div>

      ${authOpen && html`<div class="panel-body" style="border-top:1px solid var(--line)">
        ${s && s.auth ? html`
          <p>Signed in via <b>${s.auth.label}</b>. Private playlists & YouTube Music library are unlocked.</p>
          <div class="btn-row">
            <button class="chip-btn pri" disabled=${!!(s && s.busy)} onClick=${() => syncLib('lm')}>Liked Music</button>
            <button class="chip-btn" disabled=${!!(s && s.busy)} onClick=${() => syncLib('ll')}>Liked Videos</button>
            <button class="chip-btn" disabled=${!!(s && s.busy)} onClick=${() => syncLib('wl')}>Watch Later</button>
            <button class="chip-btn" disabled=${!!(s && s.busy)} onClick=${() => syncLib('history')}>History</button>
            <button class="chip-btn danger" disabled=${!!(s && s.busy)} onClick=${() => call('wd.authDisconnect')}>Sign out</button>
          </div>
        ` : html`
          <div class="btn-row">
            <span class="seg">
              ${[['text', 'cookies.txt'], ['browser', 'Browser'], ['file', 'File path']].map(([k, lbl]) => html`<button class=${authTab === k ? 'on' : ''} onClick=${() => setAuthTab(k)}>${lbl}</button>`)}
            </span>
          </div>
          ${authTab === 'text' && html`<form onSubmit=${connectAuth} class="panel-body" style="padding:0">
            <p>Export Netscape <b>cookies.txt</b> from <b>music.youtube.com</b> (e.g. via "Get cookies.txt LOCALLY") and paste below. Stored encrypted in your OS keyring.</p>
            <textarea rows="4" value=${authCookies} onInput=${(e) => setAuthCookies(e.currentTarget.value)} placeholder="# Netscape HTTP Cookie File…" spellcheck="false"></textarea>
            <div class="btn-row"><button type="submit" class="chip-btn pri" disabled=${!!(s && s.busy) || !authCookies.trim()}>Connect & verify</button></div>
          </form>`}
          ${authTab === 'browser' && html`<form onSubmit=${connectAuth} class="panel-body" style="padding:0">
            <p>Use a signed-in browser session. On Windows, Chrome/Edge lock open profiles — <b>Firefox</b> or <b>cookies.txt</b> always work.</p>
            <div class="btn-row">
              ${['firefox', 'chrome', 'edge', 'brave', 'vivaldi', 'opera'].map((b) => html`<button type="button" class=${'chip-btn' + (authBrowser === b ? ' on' : '')} onClick=${() => setAuthBrowser(b)}>${b}</button>`)}
            </div>
            <div class="btn-row"><button type="submit" class="chip-btn pri" disabled=${!!(s && s.busy)}>Connect ${authBrowser}</button></div>
          </form>`}
          ${authTab === 'file' && html`<form onSubmit=${connectAuth} class="panel-body" style="padding:0">
            <p>Path to a local Netscape <b>cookies.txt</b> exported from <b>music.youtube.com</b>.</p>
            <input type="text" value=${authFile} onInput=${(e) => setAuthFile(e.currentTarget.value)} placeholder="C:\\Users\\…\\cookies.txt" spellcheck="false" />
            <div class="btn-row"><button type="submit" class="chip-btn pri" disabled=${!!(s && s.busy) || !authFile.trim()}>Connect & verify</button></div>
          </form>`}
        `}
      </div>`}
    </section>

    ${fleet && html`<section class=${'card' + (nCall ? ' warn' : '')}>
      <div class="card-hd">
        <div class="card-title"><strong>Elsewhere</strong><span class="sub">· ${nCall ? `${nCall} waiting` : nWork ? `${nWork} working` : 'all quiet'}</span></div>
      </div>
      <div class="rows">
        ${[...(fleet.calling || []), ...(fleet.working || []), ...(fleet.finished || []).slice(0, 3)].map((a) => html`<div class="row" key=${a.key} onClick=${() => call('wd.focus', a)} title=${a.title || 'Jump to workspace'}>
          <span class="ico"><span class=${'dot' + (a.state === 'working' ? ' live' : a.state === 'done' ? '' : ' acc')}></span></span>
          <div class="main"><div class="nm">${a.agent}</div><div class="meta">${a.where}</div></div>
          <span class="rt">${a.state === 'working' ? ago(a.since) : a.state === 'done' ? ago(a.since) + ' ago' : 'wait ' + mmss((Date.now() - a.since) / 1000)}</span>
          <span class="chev">›</span>
        </div>`)}
        ${!(fleet.calling || []).length && !(fleet.working || []).length && !(fleet.finished || []).length && html`<div class="empty">No active agents in other workspaces</div>`}
      </div>
    </section>`}
  </div>`
}

render(html`<${App} />`, document.getElementById('root'))
