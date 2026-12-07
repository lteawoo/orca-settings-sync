import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export type JsonObject = { [key: string]: unknown }
/** A location inside a JSON tree. Segments are kept as an array because keys may contain dots or slashes. */
export type JsonPath = readonly string[]

export function isObject(value: unknown): value is JsonObject {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/** Recursively sorts object keys (arrays keep their order) so files diff cleanly. */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (isObject(value)) {
    const out: JsonObject = {}
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key])
    return out
  }
  return value
}

export function stableStringify(value: unknown): string {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`
}

/** Structural equality. `undefined` means "absent" and only equals itself. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) return a === b
  return JSON.stringify(canonicalize(a)) === JSON.stringify(canonicalize(b))
}

export function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T)
}

export function getAt(value: unknown, path: JsonPath): unknown {
  let current = value
  for (const segment of path) {
    if (!isObject(current)) return undefined
    current = current[segment]
  }
  return current
}

/** Sets (or, with `undefined`, deletes) a value, creating intermediate objects as needed. */
export function setAt(root: JsonObject, path: JsonPath, value: unknown): void {
  if (path.length === 0) throw new Error('setAt needs a non-empty path')
  let current: JsonObject = root
  for (const segment of path.slice(0, -1)) {
    const next = current[segment]
    if (!isObject(next)) {
      if (value === undefined) return
      current[segment] = {}
    }
    current = current[segment] as JsonObject
  }
  const last = path[path.length - 1] as string
  if (value === undefined) delete current[last]
  else current[last] = clone(value)
}

export type LeafChange = { path: JsonPath; before: unknown; after: unknown }

/** Differences between two trees, descending into objects; arrays and scalars are compared whole. */
export function leafChanges(before: unknown, after: unknown, path: JsonPath = []): LeafChange[] {
  if (deepEqual(before, after)) return []
  if (isObject(before) && isObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()
    return keys.flatMap((key) => leafChanges(before[key], after[key], [...path, key]))
  }
  return [{ path, before, after }]
}

export function formatPath(path: JsonPath): string {
  return path.join('.')
}

export function preview(value: unknown, max = 80): string {
  if (value === undefined) return '(none)'
  const text = JSON.stringify(value)
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function readJsonFile<T>(file: string): T | null {
  if (!existsSync(file)) return null
  return JSON.parse(readFileSync(file, 'utf8')) as T
}

const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100]
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  Atomics.wait(sleepBuffer, 0, 0, ms)
}

export type WriteTextOptions = {
  rename?: typeof renameSync
  sleep?: (ms: number) => void
}

/** Writes atomically (temp file + rename). Returns false when the content was already identical. */
export function writeTextFile(file: string, text: string, options?: WriteTextOptions): boolean {
  if (existsSync(file) && readFileSync(file, 'utf8') === text) return false
  mkdirSync(dirname(file), { recursive: true })
  const rename = options?.rename ?? renameSync
  const sleep = options?.sleep ?? sleepSync
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(tmp, text, 'utf8')
    for (let attempt = 0; ; attempt++) {
      try {
        rename(tmp, file)
        return true
      } catch (error) {
        const code = (error as { code?: string }).code
        const delay = RENAME_RETRY_DELAYS_MS[attempt]
        if ((code !== 'EPERM' && code !== 'EBUSY') || delay === undefined) throw error
        sleep(delay)
      }
    }
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
    }
    throw error
  }
}

export function writeJsonFile(file: string, value: unknown): boolean {
  return writeTextFile(file, stableStringify(value))
}

export function removeFile(file: string): boolean {
  if (!existsSync(file)) return false
  rmSync(file)
  return true
}
