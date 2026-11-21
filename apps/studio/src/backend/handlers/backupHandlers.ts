import { ChildProcessWithoutNullStreams, spawn } from 'child_process'
import path from 'path'
import rawLog from '@bksLogger'
import { state } from '@/handlers/handlerState'
import { Command } from '@/lib/db/models'
import { toolSearchPath } from './cliHandlers'

const log = rawLog.scope('backupHandlers')

/**
 * Rejection values are plain strings: the backup clients and their tests
 * compare against these exact messages.
 */
export const errorMessages = {
  nonZero: 'Command exited with a non-zero exit code. Check the log for details.',
  cancelled: 'Command cancelled',
  alreadyRunning: 'Another backup or restore command is already running',
  invalidCommand: 'Invalid command',
  noConnection: 'No database connection found',
}

/**
 * Environment variables a command may not override. These change how every
 * binary loads code, so they would turn "run pg_dump" into "run anything".
 */
const BLOCKED_ENV = [/^LD_/i, /^DYLD_/i, /^NODE_OPTIONS$/i, /^ELECTRON_RUN_AS_NODE$/i]

function commandEnv(extra: Record<string, any> | undefined): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  for (const [key, value] of Object.entries(extra ?? {})) {
    if (value === undefined || value === null) continue
    if (BLOCKED_ENV.some((re) => re.test(key))) {
      if (process.env[key] !== String(value)) log.warn(`Ignoring blocked environment variable ${key}`)
      continue
    }
    env[key] = String(value)
  }
  env.PATH = toolSearchPath(env)
  return env
}

function post(sId: string, type: string, input: unknown): void {
  try {
    state(sId)?.port?.postMessage({ type, input })
  } catch {
    // Port may be closed if the renderer went away
  }
}

function notify(sId: string, text: string, type: 'success' | 'error' | 'info' | 'warning'): void {
  post(sId, 'backupNotif', { text, type })
}

function validate(command: Command): void {
  if (!command || typeof command !== 'object') throw errorMessages.invalidCommand
  if (typeof command.mainCommand !== 'string' || command.mainCommand.trim() === '') {
    throw errorMessages.invalidCommand
  }
  if (command.options !== undefined && command.options !== null && !Array.isArray(command.options)) {
    throw errorMessages.invalidCommand
  }
}

async function runSql(command: Command, sId: string): Promise<void> {
  const connection = state(sId)?.connection
  if (!connection) throw errorMessages.noConnection
  const sql = [command.mainCommand, ...(command.options ?? [])].join(' ')
  post(sId, 'backupLog', `${sql}\n`)
  try {
    const query = await connection.query(sql)
    await query?.execute()
  } catch (e) {
    const message = e?.message ?? String(e)
    post(sId, 'backupLog', `${message}\n`)
    notify(sId, message, 'error')
    throw message
  }
}

/**
 * Spawns the tool directly (never through a shell): `mainCommand` is the
 * executable and each option is one argv entry, passed verbatim.
 */
function runProcess(command: Command, sId: string): Promise<void> {
  const s = state(sId)
  if (s?.backupProc && s.backupProc.exitCode === null && !s.backupProc.killed) {
    return Promise.reject(errorMessages.alreadyRunning)
  }

  const args = (command.options ?? []).map((o) => String(o))
  const toolName = path.basename(command.mainCommand)

  return new Promise<void>((resolve, reject) => {
    let settled = false
    let proc: ChildProcessWithoutNullStreams = null
    const done = (err?: string) => {
      if (settled) return
      settled = true
      const current = state(sId)
      if (current && proc && current.backupProc === proc) current.backupProc = null
      if (err) reject(err)
      else resolve()
    }

    try {
      proc = spawn(command.mainCommand, args, {
        shell: false,
        windowsHide: true,
        env: commandEnv(command.env),
      })
    } catch (e) {
      done(e?.message ?? String(e))
      return
    }
    if (s) s.backupProc = proc

    proc.stdout.on('data', (chunk: Buffer) => post(sId, 'backupLog', chunk.toString()))
    proc.stderr.on('data', (chunk: Buffer) => post(sId, 'backupLog', chunk.toString()))

    proc.on('error', (err: NodeJS.ErrnoException) => {
      log.error(`Failed to run ${toolName}`, err)
      const message = err?.message ?? String(err)
      post(sId, 'backupLog', `${message}\n`)
      notify(sId, `Failed to run ${toolName}: ${err?.code ?? message}`, 'error')
      done(message)
    })

    proc.on('close', (code, signal) => {
      if (code === null && signal) {
        done(errorMessages.cancelled)
      } else if (code !== 0) {
        notify(sId, `${toolName} exited with code ${code}`, 'error')
        done(errorMessages.nonZero)
      } else {
        done()
      }
    })
  })
}

async function runCommand(command: Command, sId: string): Promise<void> {
  validate(command)
  if (command.isSql) {
    await runSql(command, sId)
  } else {
    await runProcess(command, sId)
  }
  if (command.postCommand) {
    await runCommand(command.postCommand, sId)
  }
}

export interface IBackupHandlers {
  'backup/runCommand': (args: { command: Command, sId: string }) => Promise<void>,
  'backup/cancelCommand': (args: { sId: string }) => Promise<boolean>,
}

export const BackupHandlers: IBackupHandlers = {
  'backup/runCommand': async function({ command, sId }) {
    await runCommand(command, sId)
  },

  'backup/cancelCommand': async function({ sId }) {
    const proc = state(sId)?.backupProc
    if (!proc || proc.exitCode !== null) return false
    const killed = proc.kill('SIGTERM')
    if (killed) {
      // Escalate if the tool ignores SIGTERM.
      const timer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
      }, 5000)
      timer.unref?.()
      notify(sId, 'Command cancelled', 'info')
    }
    return killed
  },
}
