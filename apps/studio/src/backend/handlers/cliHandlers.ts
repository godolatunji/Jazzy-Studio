import fs from 'fs'
import os from 'os'
import path from 'path'

/**
 * Database CLI tools (pg_dump, mysqldump, sqlite3, aws, docker...) are looked
 * up by walking PATH in-process. Nothing is spawned and no shell is involved,
 * so a tool name can never be interpreted as a command line.
 */

/** Plain executable names only: no paths, spaces or shell metacharacters. */
const TOOL_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/

const isWindows = () => process.platform === 'win32'

function existingDirs(dirs: string[]): string[] {
  return dirs.filter((dir) => {
    try {
      return fs.statSync(dir).isDirectory()
    } catch {
      return false
    }
  })
}

function versionedBinDirs(root: string, nested: (entry: string) => string): string[] {
  try {
    return fs.readdirSync(root)
      .sort()
      .reverse()
      .map((entry) => path.join(root, nested(entry)))
  } catch {
    return []
  }
}

/**
 * Install locations that a desktop app's PATH usually misses: a macOS GUI
 * process doesn't inherit the shell PATH (so Homebrew is invisible), and
 * Windows installers rarely add their bin directory to PATH.
 */
export function extraToolSearchDirs(): string[] {
  const home = os.homedir()
  if (process.platform === 'darwin') {
    return existingDirs([
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/local/sbin',
      '/opt/local/bin',
      '/Applications/Postgres.app/Contents/Versions/latest/bin',
      '/Applications/Docker.app/Contents/Resources/bin',
      path.join(home, '.local', 'bin'),
    ])
  }
  if (isWindows()) {
    const programDirs = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)']].filter(Boolean)
    const dirs: string[] = []
    for (const programFiles of programDirs) {
      dirs.push(...versionedBinDirs(path.join(programFiles, 'PostgreSQL'), (v) => path.join(v, 'bin')))
      dirs.push(...versionedBinDirs(path.join(programFiles, 'MySQL'), (v) => path.join(v, 'bin')))
      dirs.push(...versionedBinDirs(path.join(programFiles, 'MariaDB'), (v) => path.join(v, 'bin')))
      dirs.push(path.join(programFiles, 'Amazon', 'AWSCLIV2'))
      dirs.push(path.join(programFiles, 'Docker', 'Docker', 'resources', 'bin'))
    }
    return existingDirs(dirs)
  }
  return existingDirs(['/usr/local/bin', '/snap/bin', path.join(home, '.local', 'bin')])
}

/** PATH from the environment with the extra install locations appended. */
export function toolSearchPath(env: NodeJS.ProcessEnv = process.env): string {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH'
  const current = (env[key] ?? '').split(path.delimiter).filter(Boolean)
  const extra = extraToolSearchDirs().filter((dir) => !current.includes(dir))
  return [...current, ...extra].join(path.delimiter)
}

function isExecutable(file: string): boolean {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return false
    if (isWindows()) return true
    fs.accessSync(file, fs.constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function assertToolName(toolName: unknown): string {
  if (typeof toolName !== 'string' || !TOOL_NAME.test(toolName)) {
    throw new Error(`Invalid tool name: ${JSON.stringify(toolName)}`)
  }
  return toolName
}

/**
 * Finds `toolName` on the search path. Returns the path as found on PATH, so
 * a stable symlink (for example Homebrew's /opt/homebrew/bin/az) is kept
 * rather than resolved to a versioned target.
 */
export function findTool(toolName: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const name = assertToolName(toolName)
  const dirs = toolSearchPath(env).split(path.delimiter).filter(Boolean)
  const extensions = isWindows()
    ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)]
    : ['']

  for (const dir of dirs) {
    for (const ext of extensions) {
      const hasExt = ext && name.toLowerCase().endsWith(ext.toLowerCase())
      const candidate = path.join(dir, hasExt ? name : `${name}${ext}`)
      if (isExecutable(candidate)) return candidate
    }
  }
  return null
}

export interface ICliHandlers {
  'cli/which': (args: { toolName: string, sId?: string }) => Promise<string>,
}

export const CliHandlers: ICliHandlers = {
  'cli/which': async function({ toolName }) {
    const found = findTool(toolName)
    if (!found) {
      throw new Error(`${toolName} not found on PATH`)
    }
    return found
  },
}
