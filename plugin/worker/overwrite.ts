import { createHash } from 'node:crypto'
import { deepEqual, formatPath, getAt, preview, stableStringify } from '../../src/core/json.ts'
import type { Side } from '../../src/core/merge3.ts'
import { executeAsync, overwritePlan, prepareAsync, type EngineContext } from '../../src/engine/engine.ts'
import { cancelApplyWaiter, startApplyWaiter } from '../../src/engine/waiter.ts'
import type { StorageOptions } from '../../src/storage/storage.ts'
import { m, type SupportedLocale } from '../messages.ts'
import type { OverwritePreview, StorageTarget } from '../protocol.ts'
import { boundOverwritePreview, MAX_REVIEW_VALUE_CHARS, WorkerError } from './state.ts'

type OverwriteOptions = {
  locale: SupportedLocale
  applyOnExit: boolean
  confirmation?: { token: string }
  storageOptions?: StorageOptions
}

export async function reviewOverwrite(
  ctx: EngineContext, target: StorageTarget, source: Side, { locale, applyOnExit, confirmation, storageOptions }: OverwriteOptions,
): Promise<OverwritePreview> {
  const inputs = await prepareAsync(ctx, storageOptions)
  if (source === 'remote' && !inputs.remote) throw new WorkerError('emptyStorage')
  const plan = overwritePlan(inputs, source)
  const token = createHash('sha256').update(stableStringify({
    source, target, home: ctx.state.home, profile: ctx.paths.profileDir, rules: inputs.rules,
    actual: inputs.local.actual, remote: inputs.remote, pending: inputs.local.outstanding,
  })).digest('hex')
  const diff = source === 'remote' ? plan.incoming : plan.outgoing
  const unsupported = new Set<string>()
  const applicable = diff.filter(({ path: [domain, key] }) => {
    if (source === 'remote' && (domain === 'settings' || domain === 'ui') && key &&
        (!inputs.rules[domain].sync.includes(key) || !Object.hasOwn(inputs.local.documents.get(domain) ?? {}, key))) {
      unsupported.add(formatPath([domain, key]))
      return false
    }
    return true
  })
  const changes = applicable.map(c => ({
    path: formatPath(c.path), before: c.before === undefined ? '—' : preview(c.before, MAX_REVIEW_VALUE_CHARS),
    after: c.after === undefined ? m('removedValue', {}, locale) : preview(c.after, MAX_REVIEW_VALUE_CHARS),
  }))
  const cancelled = inputs.local.outstanding.filter(c =>
    !deepEqual(getAt(plan.merged, c.path), c.target)).map(c => formatPath(c.path))
  if (confirmation) {
    if (confirmation.token !== token) throw new WorkerError('overwriteStale')
    const { apply } = await executeAsync(ctx, plan, { applyLocal: false, storage: storageOptions })
    if (!apply.waiting.length) cancelApplyWaiter(ctx)
    else if (applyOnExit) startApplyWaiter(ctx, { relaunch: false })
  }
  return boundOverwritePreview({ source, token, changes, cancelled, unsupported: [...unsupported] })
}
