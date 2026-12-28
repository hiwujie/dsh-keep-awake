// Integration test: drives the real plugin with a fake Cordis context and
// exercises the real PowerShell helper. Windows only.
import assert from 'node:assert/strict'
import { apply } from '../index.js'

if (process.platform !== 'win32') {
  console.log('skip: keep-awake only acts on Windows')
  process.exit(0)
}

const listeners = new Map()
const logs = []
let disposer
const ctx = {
  logger: {
    info: (message) => { logs.push(['info', message]) },
    warn: (message) => { logs.push(['warn', message]) },
  },
  on(name, fn) {
    let set = listeners.get(name)
    if (!set) listeners.set(name, (set = new Set()))
    set.add(fn)
    return () => set.delete(fn)
  },
  effect(fn) { disposer = fn(); return () => disposer?.() },
  agents: { list: () => [] },
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const emit = (name, payload) => { for (const fn of listeners.get(name) ?? []) fn(payload) }
const holds = () => logs.filter(([, m]) => m.includes('holding a system-required power request')).length
const released = () => logs.some(([, m]) => m.includes('released the power request'))
async function waitFor(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(200)
  }
  return predicate()
}

apply(ctx, { idleReleaseSeconds: 1, keepDisplayOn: false })
const agent = { id: 'test-agent', status: 'running' }

emit('agent/status', { agent, status: 'running' })
assert.equal(await waitFor(() => holds() >= 1), true, 'holds a power request while an agent runs')

emit('agent/status', { agent, status: 'idle' })
await sleep(500)
assert.equal(released(), false, 'keeps the request during the idle grace period')
assert.equal(await waitFor(released), true, 'releases after the grace period')

emit('agent/status', { agent, status: 'running' })
assert.equal(await waitFor(() => holds() >= 2), true, 're-acquires for a new task')

disposer?.()
await sleep(1500)
assert.equal(logs.filter(([level]) => level === 'warn').length, 0, 'no helper warnings')

console.log('keep-awake tests passed')
