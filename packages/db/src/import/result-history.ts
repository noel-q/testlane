/**
 * A run case's imported result history (WI-95, Testiny import R6): an ordered list of status changes turned
 * into chained `'result'` events and the run case's final result. Service-internal: `apps/web` checks the
 * order with its own zod refine and never imports this.
 */

export type ResultHistoryStatus = 'not_run' | 'pass' | 'fail' | 'blocked' | 'skip'

export type ResultHistoryItem = { status: ResultHistoryStatus | 'skipped'; actorId: string; at: Date }

export type ResultHistoryEvent = { fromStatus: ResultHistoryStatus; toStatus: ResultHistoryStatus; actorId: string; at: Date }

export type ResultHistory = {
  events: ResultHistoryEvent[]
  /** The run case's result after the history: the last item's; `not_run` has no executor. */
  final: { status: ResultHistoryStatus; executedBy: string | null; executedAt: Date | null }
}

/** An item earlier than the one before it; `index` is the first offending item. */
export class ResultHistoryOrderError extends Error {
  constructor(public readonly index: number) {
    super(`items[${index}].at is earlier than items[${index - 1}].at: send the history oldest first.`)
    this.name = 'ResultHistoryOrderError'
  }
}

/** Items must be in non-decreasing `at` (equal times keep list order). */
export function assertAscending(items: ReadonlyArray<{ at: Date }>): void {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i]!.at.getTime() < items[i - 1]!.at.getTime()) throw new ResultHistoryOrderError(i)
  }
}

/** The chained events (the first from `not_run`, each next from the previous status) and the final result. */
export function buildResultHistory(items: ReadonlyArray<ResultHistoryItem>): ResultHistory {
  if (items.length === 0) throw new Error('A result history needs at least one item.')
  assertAscending(items)
  let previous: ResultHistoryStatus = 'not_run'
  const events = items.map((item) => {
    const toStatus: ResultHistoryStatus = item.status === 'skipped' ? 'skip' : item.status
    const event = { fromStatus: previous, toStatus, actorId: item.actorId, at: item.at }
    previous = toStatus
    return event
  })
  const last = events[events.length - 1]!
  const cleared = last.toStatus === 'not_run'
  return {
    events,
    final: { status: last.toStatus, executedBy: cleared ? null : last.actorId, executedAt: cleared ? null : last.at },
  }
}
