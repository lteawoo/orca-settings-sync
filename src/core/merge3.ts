import { clone, deepEqual, isObject, type JsonObject, type JsonPath } from './json.ts'

/**
 * Three-way merge of JSON trees, the way VS Code Settings Sync merges settings:
 *   base   = what this machine and the remote last agreed on
 *   local  = this machine now
 *   remote = the shared storage now
 * A side that did not move from `base` takes the other side's value. Objects are merged key by
 * key; arrays and scalars are atomic. `undefined` means "absent", so additions and deletions merge
 * like any other change. When both sides moved to different values the caller decides.
 */

export type Side = 'local' | 'remote'
export type Conflict = { path: JsonPath; base: unknown; local: unknown; remote: unknown }
export type ConflictDecider = (conflict: Conflict) => Side
export type MergeOutcome = { value: unknown; conflicts: Conflict[] }

export function merge3(
  base: unknown,
  local: unknown,
  remote: unknown,
  decide: ConflictDecider,
  path: JsonPath = [],
): MergeOutcome {
  if (deepEqual(local, remote)) return { value: clone(local), conflicts: [] }
  if (deepEqual(base, local)) return { value: clone(remote), conflicts: [] }
  if (deepEqual(base, remote)) return { value: clone(local), conflicts: [] }

  if (isObject(local) && isObject(remote)) {
    const baseObject = isObject(base) ? base : {}
    const keys = [...Object.keys(local), ...Object.keys(remote).filter((key) => !(key in local))]
    const value: JsonObject = {}
    const conflicts: Conflict[] = []
    for (const key of keys) {
      const child = merge3(baseObject[key], local[key], remote[key], decide, [...path, key])
      conflicts.push(...child.conflicts)
      if (child.value !== undefined) value[key] = child.value
    }
    return { value, conflicts }
  }

  const conflict: Conflict = { path, base, local, remote }
  return { value: clone(decide(conflict) === 'local' ? local : remote), conflicts: [conflict] }
}

export function conflictKey(path: JsonPath): string {
  return JSON.stringify(path)
}

/** Builds a decider from answers keyed by `conflictKey`, falling back to `fallback`. */
export function deciderFrom(answers: ReadonlyMap<string, Side>, fallback: Side): ConflictDecider {
  return (conflict) => answers.get(conflictKey(conflict.path)) ?? fallback
}
