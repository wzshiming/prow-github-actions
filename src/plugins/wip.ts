import type { Octokit } from '@octokit/rest'
import type { WipConfig } from '../utils/config'
import type { Context } from '../utils/context'

import { platform } from '../platform'
import { compilePattern, defaultWipTitleRegexp, loadProwConfig, resolveWipLabel } from '../utils/config'
import { labelIssue, removeLabels } from '../utils/labeling'
import { newOctokitFromInputs } from '../utils/octokit'

/** what the plugin reads of a pull request: the webhook payload and `GET /pulls` both carry it */
export interface WipSubject {
  number: number
  title: string
  draft?: boolean
  labels: Array<{ name: string }>
}

export type WipVerdict = 'add' | 'remove' | 'none'

const triggerActions = new Set(['opened', 'reopened', 'edited', 'ready_for_review', 'converted_to_draft'])

/**
 * isWorkInProgress decides, like Prow's wip plugin, whether a pull request
 * is a work in progress: its title matches `title_regexp` (default Prow's
 * `(?i)^\W?WIP\W`), or it is a draft and `drafts` is on (the default).
 *
 * @param pr - the pull request
 * @param wip - the merged wip section
 */
export function isWorkInProgress(pr: WipSubject, wip: WipConfig): boolean {
  return ((wip.drafts ?? true) && pr.draft === true) || compilePattern(wip.title_regexp ?? defaultWipTitleRegexp).test(pr.title)
}

/**
 * wipVerdict says what keeps the label in sync with the pull request:
 * nothing when it already is.
 *
 * @param pr - the pull request
 * @param wip - the merged wip section
 */
export function wipVerdict(pr: WipSubject, wip: WipConfig): WipVerdict {
  const label = resolveWipLabel(wip)
  const hasLabel = pr.labels.some(l => l.name === label)
  const inProgress = isWorkInProgress(pr, wip)
  if (inProgress && !hasLabel) {
    return 'add'
  }
  if (!inProgress && hasLabel) {
    return 'remove'
  }
  return 'none'
}

/**
 * wip is the `pull_request` / `pull_request_target` handler modelled on
 * Prow's wip plugin: on `opened`, `reopened`, `edited`, `ready_for_review`
 * and `converted_to_draft` it adds `wip.label` (default
 * `do-not-merge/work-in-progress`) to a draft or a pull request whose title
 * matches `wip.title_regexp`, and removes it from one that is neither. It
 * runs only when the prow configuration has a `wip` section. tide runs
 * after it in the same event, so a pull request the removal unblocks is
 * evaluated for merge right away: the token's own label write raises no
 * event.
 *
 * @param context - the github context of the current action event
 */
export async function wip(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !triggerActions.has(action)) {
    platform().log.debug(`wip: skipping ${action} action`)
    return
  }

  const pr = context.payload.pull_request
  if (pr === undefined) {
    throw new Error(`github context payload missing pull request: ${JSON.stringify(context.payload)}`)
  }

  const octokit = newOctokitFromInputs()
  const config = await loadProwConfig(octokit, context)
  if (config.wip === undefined) {
    platform().log.debug('wip: not configured')
    return
  }

  await syncWipLabel(octokit, context, { number: pr.number, title: pr.title, draft: pr.draft, labels: pr.labels }, config.wip)
}

/**
 * syncWipLabel adds or removes the work-in-progress label so that it
 * matches the pull request; it makes no request when the label is already
 * right.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param pr - the pull request, as the payload or `GET /pulls` gives it
 * @param wip - the merged wip section
 */
export async function syncWipLabel(octokit: Octokit, context: Context, pr: WipSubject, wip: WipConfig): Promise<void> {
  const label = resolveWipLabel(wip)
  const verdict = wipVerdict(pr, wip)
  switch (verdict) {
    case 'add':
      platform().log.info(`wip: #${pr.number} is a work in progress, adding ${label}`)
      await labelIssue(octokit, context, pr.number, [label])
      break

    case 'remove':
      platform().log.info(`wip: #${pr.number} is no longer a work in progress, removing ${label}`)
      await removeLabels(octokit, context, pr.number, [label])
      break

    default:
      platform().log.debug(`wip: ${label} is already correct on #${pr.number}`)
  }
}
