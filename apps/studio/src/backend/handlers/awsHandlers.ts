import { spawn } from 'child_process'
import rawLog from '@bksLogger'
import { toolSearchPath } from './cliHandlers'

const log = rawLog.scope('awsHandlers')

/** Kill the AWS CLI if it hangs (for example waiting on an SSO prompt). */
const CLI_TIMEOUT_MS = 15000

/**
 * Runs the AWS CLI directly (no shell) and returns stdout. `cliPath` comes
 * from the connection form; it is only ever used as the executable, and the
 * arguments are fixed.
 */
function runAwsCli(cliPath: string, args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (err: Error | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(stdout)
    }

    let proc: ReturnType<typeof spawn>
    try {
      proc = spawn(cliPath, args, {
        shell: false,
        windowsHide: true,
        env: { ...process.env, PATH: toolSearchPath(process.env), AWS_PAGER: '' },
      })
    } catch (e) {
      reject(e)
      return
    }

    const timer = setTimeout(() => {
      proc.kill()
      finish(new Error(`AWS CLI did not respond within ${CLI_TIMEOUT_MS / 1000} seconds`))
    }, CLI_TIMEOUT_MS)

    proc.stdout?.on('data', (chunk) => { stdout += chunk.toString() })
    proc.stderr?.on('data', (chunk) => { stderr += chunk.toString() })
    proc.on('error', (err) => finish(err))
    proc.on('close', (code) => {
      if (code === 0) finish(null)
      else finish(new Error(`AWS CLI exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ''}`))
    })
  })
}

export interface IAwsHandlers {
  'aws/getProfiles': (args: { cliPath: string, sId?: string }) => Promise<string[]>,
}

export const AwsHandlers: IAwsHandlers = {
  /** Profile names from `aws configure list-profiles`, one per line. */
  'aws/getProfiles': async function({ cliPath }) {
    if (typeof cliPath !== 'string' || cliPath.trim() === '') {
      throw new Error('No AWS CLI path set')
    }
    const output = await runAwsCli(cliPath, ['configure', 'list-profiles'])
    const profiles = output
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    log.debug(`Found ${profiles.length} AWS profiles`)
    return Array.from(new Set(profiles))
  },
}
