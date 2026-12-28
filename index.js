/**
 * Keeps Windows awake while any DSH agent is running.
 *
 * The host process holds no native power API. Instead, while at least one
 * agent is `running`, this plugin spawns a hidden PowerShell helper that calls
 * SetThreadExecutionState(ES_CONTINUOUS | ES_SYSTEM_REQUIRED) and blocks.
 * When every agent has been idle for a grace period the helper is terminated,
 * which drops the power request. The helper also exits by itself when the
 * DSH host process is gone, so a crash cannot leave the system pinned awake.
 */
import { spawn } from 'node:child_process'

export const name = 'keep-awake'
export const inject = ['agents']

const ES_CONTINUOUS = 0x80000000
const ES_SYSTEM_REQUIRED = 0x00000001
const ES_DISPLAY_REQUIRED = 0x00000002
const RESTART_DELAY_MS = 2000
const PARENT_POLL_SECONDS = 3

/** Build the PowerShell script that holds one persistent power request. */
function helperScript(flags, parentPid) {
  return [
    "$ErrorActionPreference = 'Stop'",
    'Add-Type @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class DshKeepAwake {',
    '  [DllImport("kernel32.dll", SetLastError = true)]',
    '  public static extern uint SetThreadExecutionState(uint esFlags);',
    '}',
    '"@',
    `[void][DshKeepAwake]::SetThreadExecutionState([uint32]${flags})`,
    "[Console]::Out.WriteLine('ready')",
    '[Console]::Out.Flush()',
    `$parent = ${parentPid}`,
    'try {',
    '  while ($true) {',
    `    Start-Sleep -Seconds ${PARENT_POLL_SECONDS}`,
    '    if (-not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { break }',
    '  }',
    '} finally {',
    `  [void][DshKeepAwake]::SetThreadExecutionState([uint32]${ES_CONTINUOUS})`,
    '}',
  ].join('\n')
}

/** Number of seconds to stay awake after the last agent goes idle. */
function idleReleaseMsOf(config) {
  const raw = Number(config?.idleReleaseSeconds ?? 60)
  if (!Number.isFinite(raw)) return 60_000
  return Math.min(3600, Math.max(0, raw)) * 1000
}

export function apply(ctx, config = {}) {
  const idleReleaseMs = idleReleaseMsOf(config)
  const keepDisplayOn = config.keepDisplayOn === true
  // JavaScript bitwise operators yield a signed 32-bit integer; keep it unsigned for PowerShell.
  const flags = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED | (keepDisplayOn ? ES_DISPLAY_REQUIRED : 0)) >>> 0

  /** Live agents whose status is `running`. */
  const running = new Set()
  /** The helper process holding the request, when one is alive. */
  let helper
  let helperReady = false
  let releaseTimer
  let restartTimer
  let disposed = false

  const wanted = () => running.size > 0

  function clearRestart() {
    if (restartTimer !== undefined) {
      clearTimeout(restartTimer)
      restartTimer = undefined
    }
  }

  function scheduleRestart() {
    if (disposed || restartTimer !== undefined || !wanted()) return
    restartTimer = setTimeout(() => {
      restartTimer = undefined
      if (!disposed && wanted() && helper === undefined) startHelper()
    }, RESTART_DELAY_MS)
    restartTimer.unref?.()
  }

  function startHelper() {
    if (disposed || helper !== undefined || !wanted()) return
    if (process.platform !== 'win32') return
    clearRestart()

    let child
    try {
      child = spawn(
        'powershell.exe',
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-ExecutionPolicy',
          'Bypass',
          '-WindowStyle',
          'Hidden',
          '-Command',
          helperScript(flags, process.pid),
        ],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      )
    } catch (error) {
      ctx.logger.warn('keep-awake: could not start the Windows helper', error)
      scheduleRestart()
      return
    }

    helper = child
    helperReady = false
    let stderr = ''

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      if (String(chunk).includes('ready')) {
        helperReady = true
        ctx.logger.info('keep-awake: holding a system-required power request while agents run')
      }
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk) => {
      stderr = (stderr + String(chunk)).slice(-2000)
    })

    child.on('error', (error) => {
      if (helper === child) {
        helper = undefined
        helperReady = false
      }
      ctx.logger.warn('keep-awake: the Windows helper failed', error)
      if (!disposed && wanted()) scheduleRestart()
    })

    child.on('exit', (code, signal) => {
      if (helper === child) {
        helper = undefined
        helperReady = false
      }
      if (disposed) return
      if (code !== 0 && code !== null && wanted()) {
        ctx.logger.warn(`keep-awake: the Windows helper exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`)
      }
      if (wanted()) scheduleRestart()
    })
  }

  function stopHelper() {
    clearRestart()
    if (helper === undefined) return
    const child = helper
    helper = undefined
    if (helperReady) ctx.logger.info('keep-awake: released the power request; agents are idle')
    helperReady = false
    try {
      child.kill()
    } catch {
      // The helper may already be gone; its request is released either way.
    }
  }

  function sync() {
    if (disposed) return
    if (wanted()) {
      if (releaseTimer !== undefined) {
        clearTimeout(releaseTimer)
        releaseTimer = undefined
      }
      startHelper()
      return
    }
    if (helper === undefined && restartTimer === undefined) return
    if (releaseTimer !== undefined) return
    releaseTimer = setTimeout(() => {
      releaseTimer = undefined
      if (!disposed && !wanted()) stopHelper()
    }, idleReleaseMs)
    releaseTimer.unref?.()
  }

  function observe(agent, status) {
    if (status === 'running') running.add(agent)
    else running.delete(agent)
    sync()
  }

  for (const agent of ctx.agents.list()) {
    if (agent.status === 'running') running.add(agent)
  }

  ctx.effect(() => {
    const offStatus = ctx.on('agent/status', ({ agent, status }) => {
      observe(agent, status)
    })
    const offCreated = ctx.on('agent/created', ({ agent }) => {
      if (agent.status === 'running') running.add(agent)
      sync()
    })
    const offDisposed = ctx.on('agent/disposed', ({ agent }) => {
      running.delete(agent)
      sync()
    })

    sync()

    return () => {
      disposed = true
      offStatus()
      offCreated()
      offDisposed()
      if (releaseTimer !== undefined) {
        clearTimeout(releaseTimer)
        releaseTimer = undefined
      }
      clearRestart()
      running.clear()
      stopHelper()
    }
  }, 'keep-awake')
}
