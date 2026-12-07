import { spawnSync } from 'node:child_process'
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

export type PublishResult = 'pushed' | 'written' | 'unchanged'

export interface Storage {
  readonly dir: string
  describe(): string
  /** Brings `dir` up to date with the remote side. */
  refresh(): void
  /** Publishes what is in `dir`. Throws PushRejectedError when the remote moved meanwhile. */
  publish(message: string): PublishResult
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
  publish(): PublishResult {
    return 'written'
  }
}

type GitRun = { ok: boolean; stdout: string; stderr: string }

const DEFAULT_COMMIT_NAME = 'orca-settings-sync'
const DEFAULT_COMMIT_EMAIL = 'orca-settings-sync@local'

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

  private must(args: string[], cwd?: string): string {
    const res = this.git(args, cwd)
    if (!res.ok) {
      throw new StorageError(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}\n${authHint(res.stderr)}`.trim())
    }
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

  private remoteHasBranch(): boolean {
    return this.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${this.branch}`]).ok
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

  private hasConfig(key: string): boolean {
    const res = this.git(['config', '--get', key])
    return res.ok && res.stdout.length > 0
  }

  private commitIdentityArgs(): string[] {
    const args: string[] = []
    if (!this.hasConfig('user.name')) args.push('-c', `user.name=${DEFAULT_COMMIT_NAME}`)
    if (!this.hasConfig('user.email')) args.push('-c', `user.email=${DEFAULT_COMMIT_EMAIL}`)
    return args
  }

  publish(message: string): PublishResult {
    this.must(['add', '--all'])
    if (this.git(['diff', '--cached', '--quiet']).ok) return 'unchanged'
    this.must([...this.commitIdentityArgs(), 'commit', '--quiet', '-m', message])
    const push = this.git(['push', '--quiet', 'origin', `HEAD:refs/heads/${this.branch}`])
    if (push.ok) return 'pushed'
    if (/non-fast-forward|fetch first|rejected/i.test(push.stderr)) {
      throw new PushRejectedError('The remote changed while syncing.')
    }
    throw new StorageError(`git push failed: ${push.stderr}\n${authHint(push.stderr)}`.trim())
  }
}

function authHint(stderr: string): string {
  return /terminal prompts disabled|could not read Username|Authentication failed|Permission denied|403/i.test(stderr)
    ? 'git could not authenticate. Set up a credential helper (e.g. `gh auth setup-git`, Git Credential Manager) or an SSH key, then retry.'
    : ''
}
