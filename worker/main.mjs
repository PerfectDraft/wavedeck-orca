// WaveDeck inside Orca: hosts the lean engine in the plugin worker, feeds the side panel,
// keeps the status bar in sync, and watches for agents that need you in other workspaces.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import { createEngine } from '../engine/engine.mjs'

export default async function activate(orca) {
  const log = {
    info: (...a) => { try { orca.log(a.join(' ')) } catch (e) {} },
    warn: (...a) => { try { orca.log('warn: ' + a.join(' ')) } catch (e) {} },
  }
  const call = (m, p) => orca.host.call(m, p)

  // Clean up any stale Unix sockets left by a hard-killed worker (POSIX only)
  if (process.platform !== 'win32') {
    for (const f of fs.readdirSync(os.tmpdir()).filter((x) => /^wavedeck-mpv-\d+\.sock$/.test(x))) {
      const pid = Number(f.match(/\d+/)[0])
      let alive = true; try { process.kill(pid, 0) } catch (e) { alive = false }
      if (!alive) { spawnSync('pkill', ['-f', f]); try { fs.unlinkSync(os.tmpdir() + '/' + f) } catch (e) {} }
    }
  }

  const post = (event, data) => {
    try { orca.panels.post(event, data) } catch (e) {}
    if (event === 'wd.state') status(data)
  }
  const store = {
    get: async (key) => { const r = await call('storage.get', { key }); return r ? r.value : null },
    set: async (key, value) => { await call('storage.set', { key, value }) },
  }
  const engine = createEngine({ post, store, log })
  for (const [name, fn] of Object.entries(engine.handlers)) orca.panels.handle(name, (input) => fn(input || {}))
  for (const s of ['exit', 'SIGTERM', 'SIGINT']) process.on(s, () => { engine.dispose(); if (s !== 'exit') process.exit(0) })

  // ---------------------------------------------------------------- elsewhere: agents in other workspaces
  let fleet = { calling: [], working: [], finished: [] }, fleetSig = '', scanning = false, again = false
  async function scan() {
    if (scanning) { again = true; return }
    scanning = true
    try {
      const ws = (await call('workspace.list', { includeStatus: true })) || []
      const list = Array.isArray(ws) ? ws : ws.workspaces || []
      const busy = list.filter((w) => w.status && w.status.state && w.status.state !== 'inactive')
      const calling = [], working = [], finished = []
      const cutoff = Date.now() - 30 * 60e3
      for (const w of busy.slice(0, 30)) {
        let agents = []
        try { const r = await call('agents.list', { workspaceId: w.id }); agents = Array.isArray(r) ? r : (r && r.agents) || [] } catch (e) { continue }
        const where = [w.project, w.branch || w.name].filter(Boolean).join(' / ')
        for (const a of agents) {
          const row = {
            key: a.terminalId || a.sessionId || w.id + a.agent,
            agent: a.agent || 'agent',
            state: a.state,
            since: a.stateStartedAt || Date.now(),
            where,
            title: (a.task && a.task.title) || a.title || null,
            terminalId: a.terminalId || null,
            workspaceId: w.id,
          }
          if (a.state === 'blocked' || a.state === 'waiting') calling.push(row)
          else if (a.state === 'working') working.push(row)
          else if (a.state === 'done' && row.since > cutoff) finished.push(row)
        }
      }
      calling.sort((a, b) => a.since - b.since)
      working.sort((a, b) => a.since - b.since)
      finished.sort((a, b) => b.since - a.since)
      fleet = { calling, working, finished: finished.slice(0, 5) }
      const sig = JSON.stringify(fleet)
      if (sig !== fleetSig) { fleetSig = sig; post('wd.fleet', fleet); status() }
    } catch (e) { log.warn('scan', e && e.message) }
    finally { scanning = false; if (again) { again = false; setTimeout(scan, 300) } }
  }
  let debounce = null
  const soon = () => { clearTimeout(debounce); debounce = setTimeout(scan, 400) }
  try { orca.events.on('agent.status.changed', soon) } catch (e) {}
  try { orca.events.on('workspace.changed', soon) } catch (e) {}
  setInterval(scan, 30000)
  scan()

  orca.panels.handle('wd.fleet', async () => fleet)
  orca.panels.handle('wd.focus', async (a) => {
    if (a && a.terminalId) { try { await call('terminal.focus', { terminalId: a.terminalId }); return true } catch (e) {} }
    if (a && a.workspaceId) { await call('workspace.open', { workspaceId: a.workspaceId }); return true }
    return false
  })

  // ---------------------------------------------------------------- status bar mini-player + commands
  let last = null
  const sbSig = new Map()
  const clip = (s, max) => (s && s.length > max ? s.slice(0, max - 1) + '…' : s || '')
  function setBar(id, patch) {
    const sig = JSON.stringify(patch)
    if (sbSig.get(id) === sig) return
    sbSig.set(id, sig)
    call('statusBar.update', { id, ...patch }).catch(() => {})
  }

  function status(st) {
    if (st) last = st
    const p = last && last.player
    const tapes = (last && last.tapes) || []
    const nonEmpty = tapes.filter((t) => t.count > 0)
    const active = !!(p && p.title)
    const n = fleet.calling.length
    const vol = p ? p.vol : 70
    const muted = !!(p && p.muted)

    const song = active
      ? (p.paused ? '‖ ' : muted ? '✕ ' : '♪ ') + clip(p.title, 26)
      : 'wavedeck'
    const text = (n ? `▲${n} · ` : '') + song
    const meta = active
      ? [last.deckName, last.qn ? `${last.qi + 1}/${last.qn}` : null, p.speed && p.speed !== 1 ? `${p.speed}x` : null].filter(Boolean).join(' · ')
      : ''
    const tooltip = (n ? fleet.calling.map((a) => `${a.agent} needs you in ${a.where}`).join('\n') + '\n\n' : '')
      + (active
        ? `${p.title}${p.paused ? ' (paused)' : ''}${meta ? '\n' + meta : ''}\nClick to play or pause`
        : 'WaveDeck — click to play')

    setBar('wavedeck', {
      visible: true,
      text,
      tooltip: clip(tooltip, 250),
      tone: n ? 'warning' : active && !p.paused ? 'accent' : 'neutral',
      icon: n ? 'bell' : active && !p.paused ? 'play' : 'pause',
    })

    setBar('wavedeck-prev', {
      visible: active,
      text: '⏮',
      tone: 'neutral',
      tooltip: clip(last && last.prevTitle ? `Previous: ${last.prevTitle}` : 'Previous track / restart', 250),
    })

    setBar('wavedeck-next', {
      visible: active,
      text: '⏭',
      tone: 'neutral',
      tooltip: clip(last && last.nextTitle ? `Next: ${last.nextTitle}` : 'Next track', 250),
    })

    const deckLabel = last && last.deckName ? last.deckName : (nonEmpty[0] ? nonEmpty[0].name : '')
    const deckAction = nonEmpty.length > 1 ? 'Click to switch playlist' : 'Click to pick another random track'
    const deckList = nonEmpty.length ? '\nDecks: ' + nonEmpty.map((t) => `${t.name} (${t.count})`).join(', ') : ''
    setBar('wavedeck-deck', {
      visible: nonEmpty.length > 0,
      text: deckLabel ? `▣ ${clip(deckLabel, 12)}` : '▣',
      tone: 'neutral',
      tooltip: clip(`${deckAction}${deckList}`, 250),
    })

    setBar('wavedeck-voldown', {
      visible: active,
      text: '−',
      tone: 'neutral',
      tooltip: `Volume down (${vol}% → ${Math.max(0, vol - 10)}%)`,
    })

    setBar('wavedeck-vol', {
      visible: active,
      text: muted ? '✕' : `${vol}%`,
      tone: muted ? 'warning' : 'neutral',
      tooltip: muted ? `Muted (${vol}%) — click to unmute` : `Volume ${vol}% — click to mute`,
    })

    setBar('wavedeck-volup', {
      visible: active,
      text: '+',
      tone: 'neutral',
      tooltip: `Volume up (${vol}% → ${Math.min(130, vol + 10)}%)`,
    })

    setBar('wavedeck-open', {
      visible: true,
      text: '☰',
      tone: 'neutral',
      tooltip: 'Toggle right sidebar to pick tracks or search YouTube',
    })
  }

  orca.commands.register('wavedeck.toggle', () => engine.handlers['wd.toggle']())
  orca.commands.register('wavedeck.next', () => engine.handlers['wd.next']())
  orca.commands.register('wavedeck.prev', () => engine.handlers['wd.prev']())
  orca.commands.register('wavedeck.mute', () => engine.handlers['wd.mute']())
  orca.commands.register('wavedeck.volDown', () => engine.handlers['wd.volStep']({ delta: -10 }))
  orca.commands.register('wavedeck.volUp', () => engine.handlers['wd.volStep']({ delta: 10 }))
  orca.commands.register('wavedeck.cycleDeck', () => engine.handlers['wd.cycleDeck']())
  orca.commands.register('wavedeck.openPanel', () => call('commands.run', { action: 'sidebar.right.toggle' }).catch(() => {}))
  orca.commands.register('wavedeck.stop', () => engine.handlers['wd.stop']())

  await engine.ready
  status(await engine.handlers['wd.state']())
  log.info('wavedeck ready')
}
