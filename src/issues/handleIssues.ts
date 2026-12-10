import type { Context } from '../utils/context'
import type { EventHandler } from '../utils/events'

import { handleOpenedBody } from '../issueComment/handleIssueComment'
import { platform } from '../platform'
import { requireMatchingLabel } from '../plugins/requireMatchingLabel'
import { runEventHandlers } from '../utils/events'

/** handlers that run on every `issues` event, in this order: the commands in an opened issue's body apply their labels before the required labels are checked */
export const issueEventHandlers: EventHandler[] = [handleOpenedBody, requireMatchingLabel]

/**
 * Dispatches an `issues` event to the registered handlers.
 *
 * @param context - the github context of the current action event
 */
export async function handleIssues(context: Context = platform().context()): Promise<void> {
  await runEventHandlers('issues', issueEventHandlers, context)
}
