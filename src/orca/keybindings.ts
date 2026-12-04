import { copyFileSync, existsSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { privateBackupFile } from './backup-access.ts'
import { isObject, writeTextFile, type JsonObject } from '../core/json.ts'

/**
 * ~/.orca/keybindings.json is a user-edited file: `{ version, keybindings, platforms: { darwin,
 * linux, win32 } }`. Per-platform bindings live in one file, so it syncs across operating systems
 * as is. Orca reads it at start-up, so changes land on the next launch.
 */

export function readKeybindings(file: string): JsonObject | undefined {
  if (!existsSync(file)) return undefined
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isObject(value)) throw new Error(`${file} is not a JSON object`)
  return value
}

/** Same formatting Orca uses when it saves the file. */
export function writeKeybindings(file: string, value: JsonObject | undefined): void {
  if (value === undefined) {
    if (existsSync(file)) rmSync(file)
    return
  }
  writeTextFile(file, `${JSON.stringify(value, null, 2)}\n`)
}

/** Puts the backup back, or removes the file if there was none before. */
export function restoreKeybindings(file: string, backupFile: string | null): void {
  if (backupFile) copyFileSync(backupFile, file)
  else if (existsSync(file)) rmSync(file)
}

export function backupKeybindings(file: string, targetDir: string): string | null {
  if (!existsSync(file)) return null
  const target = privateBackupFile(targetDir, 'keybindings.json')
  writeFileSync(target, readFileSync(file))
  return target
}
