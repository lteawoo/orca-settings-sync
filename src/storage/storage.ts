import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

/**
 * Where the synced snapshot lives. The user brings their own:
 *   git     any remote they can push to (private GitHub/GitLab/Gitea repo, or a Gist's clone URL).
 *           The tool keeps its own clone and owns it: local edits there are discarded on refresh.
 *           Authentication is git's own (credential helper, SSH agent); the tool stores no tokens.
 *   folder  a plain directory, e.g. inside a cloud drive that syncs it between machines.
 */

export type StorageConfig = { type: 'git'; url: string; branch: string } | { type: 'folder'; path: string }
export type StorageOptions = { signal?: AbortSignal; timeoutMs?: number }

export type PublishResult = 'pushed' | 'written' | 'unchanged'
export const DEFAULT_GIT_TIMEOUT_MS = 120_000

export interface Storage {
  readonly dir: string
  describe(): string
  /** Brings `dir` up to date with the remote side. */
  refresh(): void
  refreshAsync(options?: StorageOptions): Promise<void>
  /** Publishes what is in `dir`. Throws PushRejectedError when the remote moved meanwhile. */
  publish(message: string): PublishResult
  publishAsync(message: string, options?: StorageOptions): Promise<PublishResult>
}

export class PushRejectedError extends Error {}
export class StorageError extends Error {}

export function createStorage(config: StorageConfig, gitDir: string): Storage {
  return config.type === 'git' ? new GitStorage(config.url, config.branch, gitDir) : new FolderStorage(config.path)
}

class FolderStorage implements Storage {
  readonly dir: string
  constructor(dir: string) {
    this.dir = dir
  }
  describe(): string {
    return `folder ${this.dir}`
  }
  refresh(): void {
    mkdirSync(this.dir, { recursive: true })
  }
  async refreshAsync(): Promise<void> {
    this.refresh()
  }
  publish(): PublishResult {
    return 'written'
  }
  async publishAsync(): Promise<PublishResult> {
    return this.publish()
  }
}

type GitRun = { ok: boolean; stdout: string; stderr: string }

const DEFAULT_COMMIT_NAME = 'orca-settings-sync'
const DEFAULT_COMMIT_EMAIL = 'orca-settings-sync@local'

function gitCommandError(args: string[], res: GitRun): StorageError {
  return new StorageError(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}\n${authHint(res.stderr)}`.trim())
}

function pushFailure(stderr: string): Error {
  if (/non-fast-forward|fetch first|rejected/i.test(stderr)) {
    return new PushRejectedError('The remote changed while syncing.')
  }
  return new StorageError(`git push failed: ${stderr}\n${authHint(stderr)}`.trim())
}

function killProcessTree(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (!pid) return Promise.resolve()
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer.once('error', () => {
        try { child.kill() } catch {}
        resolve()
      })
      killer.once('close', () => resolve())
    })
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try { child.kill('SIGTERM') } catch {}
  }
  return Promise.resolve()
}

class GitStorage implements Storage {
  readonly dir: string
  private readonly url: string
  private readonly branch: string

  constructor(url: string, branch: string, dir: string) {
    this.url = url
    this.branch = branch
    this.dir = dir
  }

  describe(): string {
    return `git ${this.url} (${this.branch})`
  }

  private git(args: string[], cwd: string | undefined = this.dir): GitRun {
    const res = spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      windowsHide: true,
      // Fail instead of waiting for a password prompt nobody can see; git's credential helpers still work.
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    if (res.error) throw new StorageError(`git is not available: ${res.error.message}`)
    return { ok: res.status === 0, stdout: res.stdout.trim(), stderr: res.stderr.trim() }
  }

  private gitAsync(args: string[], options?: StorageOptions, cwd: string | undefined = this.dir): Promise<GitRun> {
    if (options?.signal?.aborted) return Promise.reject(new StorageError(`git ${args.join(' ')} cancelled.`))
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd,
        detached: process.platform !== 'win32',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      let timer: ReturnType<typeof setTimeout> | undefined

      const cleanup = () => {
        if (timer) clearTimeout(timer)
        options?.signal?.removeEventListener('abort', onAbort)
      }
      const terminate = (error: StorageError) => {
        if (settled) return
        settled = true
        cleanup()
        child.stdout.destroy()
        child.stderr.destroy()
        void killProcessTree(child).then(() => reject(error))
      }
      const onAbort = () => terminate(new StorageError(`git ${args.join(' ')} cancelled.`))

      options?.signal?.addEventListener('abort', onAbort, { once: true })
      const timeoutMs = options?.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => terminate(new StorageError(`git ${args.join(' ')} timed out after ${timeoutMs}ms.`)), timeoutMs)
      }

      child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk })
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk })
      child.once('error', (error) => {
        if (settled) return
        settled = true
        cleanup()
        reject(new StorageError(`git is not available: ${error.message}`))
      })
      child.once('close', (status) => {
        if (settled) return
        settled = true
        cleanup()
        resolve({ ok: status === 0, stdout: stdout.trim(), stderr: stderr.trim() })
      })
    })
  }

  private must(args: string[], cwd?: string): string {
    const res = this.git(args, cwd)
    if (!res.ok) throw gitCommandError(args, res)
    return res.stdout
  }

  private async mustAsync(args: string[], options?: StorageOptions, cwd?: string): Promise<string> {
    const res = await this.gitAsync(args, options, cwd)
    if (!res.ok) throw gitCommandError(args, res)
    return res.stdout
  }

  private ensureClone(): void {
    if (existsSync(join(this.dir, '.git'))) {
      const current = this.git(['remote', 'get-url', 'origin'])
      if (current.ok && current.stdout !== this.url) this.must(['remote', 'set-url', 'origin', this.url])
      return
    }
    if (existsSync(this.dir) && readdirSync(this.dir).length > 0) {
      throw new StorageError(`${this.dir} exists and is not a git clone; move it away and retry.`)
    }
    mkdirSync(this.dir, { recursive: true })
    this.must(['init', '--quiet'])
    this.must(['remote', 'add', 'origin', this.url])
  }

  private async ensureCloneAsync(options?: StorageOptions): Promise<void> {
    if (existsSync(join(this.dir, '.git'))) {
      const current = await this.gitAsync(['remote', 'get-url', 'origin'], options)
      if (current.ok && current.stdout !== this.url) await this.mustAsync(['remote', 'set-url', 'origin', this.url], options)
      return
    }
    if (existsSync(this.dir) && readdirSync(this.dir).length > 0) {
      throw new StorageError(`${this.dir} exists and is not a git clone; move it away and retry.`)
    }
    mkdirSync(this.dir, { recursive: true })
    await this.mustAsync(['init', '--quiet'], options)
    await this.mustAsync(['remote', 'add', 'origin', this.url], options)
  }

  private remoteHasBranch(): boolean {
    return this.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.branch}`]).ok
  }

  private async remoteHasBranchAsync(options?: StorageOptions): Promise<boolean> {
    return (await this.gitAsync(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.branch}`], options)).ok
  }

  refresh(): void {
    this.ensureClone()
    this.must(['fetch', '--quiet', '--prune', 'origin'])
    if (this.remoteHasBranch()) {
      // The clone belongs to the tool: the remote is the truth, local leftovers are dropped.
      this.must(['checkout', '--quiet', '-B', this.branch, `origin/${this.branch}`])
      this.must(['reset', '--quiet', '--hard', `origin/${this.branch}`])
    } else {
      // The tool may have been connected to a different repository or branch before.
      // Start with an empty index and working tree, and no old commit as the parent.
      const ref = `refs/heads/${this.branch}`
      this.must(['rm', '--quiet', '-rf', '--ignore-unmatch', '--', '.'])
      this.must(['symbolic-ref', 'HEAD', ref])
      this.must(['update-ref', '-d', ref])
    }
  }

  async refreshAsync(options?: StorageOptions): Promise<void> {
    await this.ensureCloneAsync(options)
    await this.mustAsync(['fetch', '--quiet', '--prune', 'origin'], options)
    if (await this.remoteHasBranchAsync(options)) {
      await this.mustAsync(['checkout', '--quiet', '-B', this.branch, `origin/${this.branch}`], options)
      await this.mustAsync(['reset', '--quiet', '--hard', `origin/${this.branch}`], options)
    } else {
      const ref = `refs/heads/${this.branch}`
      await this.mustAsync(['rm', '--quiet', '-rf', '--ignore-unmatch', '--', '.'], options)
      await this.mustAsync(['symbolic-ref', 'HEAD', ref], options)
      await this.mustAsync(['update-ref', '-d', ref], options)
    }
  }

  private hasConfig(key: string): boolean {
    const res = this.git(['config', '--get', key])
    return res.ok && res.stdout.length > 0
  }

  private async hasConfigAsync(key: string, options?: StorageOptions): Promise<boolean> {
    const res = await this.gitAsync(['config', '--get', key], options)
    return res.ok && res.stdout.length > 0
  }

  private commitIdentityArgs(): string[] {
    const args: string[] = []
    if (!this.hasConfig('user.name')) args.push('-c', `user.name=${DEFAULT_COMMIT_NAME}`)
    if (!this.hasConfig('user.email')) args.push('-c', `user.email=${DEFAULT_COMMIT_EMAIL}`)
    return args
  }

  private async commitIdentityArgsAsync(options?: StorageOptions): Promise<string[]> {
    const args: string[] = []
    if (!(await this.hasConfigAsync('user.name', options))) args.push('-c', `user.name=${DEFAULT_COMMIT_NAME}`)
    if (!(await this.hasConfigAsync('user.email', options))) args.push('-c', `user.email=${DEFAULT_COMMIT_EMAIL}`)
    return args
  }

  publish(message: string): PublishResult {
    this.must(['add', '--all'])
    if (this.git(['diff', '--cached', '--quiet']).ok) return 'unchanged'
    this.must([...this.commitIdentityArgs(), 'commit', '--quiet', '-m', message])
    const push = this.git(['push', '--quiet', 'origin', `HEAD:refs/heads/${this.branch}`])
    if (push.ok) return 'pushed'
    throw pushFailure(push.stderr)
  }

  async publishAsync(message: string, options?: StorageOptions): Promise<PublishResult> {
    await this.mustAsync(['add', '--all'], options)
    if ((await this.gitAsync(['diff', '--cached', '--quiet'], options)).ok) return 'unchanged'
    const identity = await this.commitIdentityArgsAsync(options)
    await this.mustAsync([...identity, 'commit', '--quiet', '-m', message], options)
    const push = await this.gitAsync(['push', '--quiet', 'origin', `HEAD:refs/heads/${this.branch}`], options)
    if (push.ok) return 'pushed'
    throw pushFailure(push.stderr)
  }
}

function authHint(stderr: string): string {
  return /terminal prompts disabled|could not read Username|Authentication failed|Permission denied|403/i.test(stderr)
    ? 'git could not authenticate. Set up a credential helper (e.g. `gh auth setup-git`, Git Credential Manager) or an SSH key, then retry.'
    : ''
}
