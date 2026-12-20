// WaveDeck inside Orca: hosts the lean engine in the plugin worker, feeds the side panel,
// and keeps the single status bar item in sync.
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
  const secrets = {
    get: async (key) => { const r = await call('secrets.get', { key }); return r ? r.value : null },
    set: async (key, value) => { await call('secrets.set', { key, value }) },
    delete: async (key) => { await call('secrets.delete', { key }) },
  }
  const engine = createEngine({ post, store, secrets, log })
  for (const [name, fn] of Object.entries(engine.handlers)) orca.panels.handle(name, (input) => fn(input || {}))
  for (const s of ['exit', 'SIGTERM', 'SIGINT']) process.on(s, () => { engine.dispose(); if (s !== 'exit') process.exit(0) })

  // ---------------------------------------------------------------- status bar + commands
  let last = null, statusSig = ''
  const clip = (s, max) => (s && s.length > max ? s.slice(0, max - 1) + '…' : s || '')
  function status(st) {
    if (st) last = st
    const p = last && last.player
    const active = !!(p && p.title)
    const vol = p ? p.vol : 70
    const muted = !!(p && p.muted)

    const song = active
      ? (p.paused ? '‖ ' : muted ? '✕ ' : '♪ ') + clip(p.title, 28) + (muted ? ' · muted' : ` · ${vol}%`)
      : 'WaveDeck'
    const meta = active
      ? [last.deckName, last.qn ? `${last.qi + 1}/${last.qn}` : null, muted ? 'muted' : `vol ${vol}%`, p.speed && p.speed !== 1 ? `${p.speed}x` : null].filter(Boolean).join(' · ')
      : ''
    const nextLine = active && last.nextTitle ? `\nNext: ${clip(last.nextTitle, 52)}` : ''
    const tooltip = active
      ? `${p.title}${p.paused ? ' (paused)' : ''}${meta ? '\n' + meta : ''}${nextLine}\nClick to play/pause`
      : 'WaveDeck — click to play'

    const patch = {
      id: 'wavedeck',
      text: clip(song, 64),
      tooltip: clip(tooltip, 250),
      tone: active && !p.paused ? 'accent' : 'neutral',
      icon: active && !p.paused ? 'play' : 'pause',
    }
    const sig = JSON.stringify(patch)
    if (sig === statusSig) return
    statusSig = sig
    call('statusBar.update', patch).catch(() => {})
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
