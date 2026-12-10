import type { FixedLabelCommand } from '../labels/fixed'
import type { PrefixedLabelCommand } from '../labels/prefixed'
import type { Context } from '../utils/context'

import { addFixedLabels, fixedLabelCommands, removeFixedLabels } from '../labels/fixed'
import { hold } from '../labels/hold'
import { lgtm } from '../labels/lgtm'
import { addPrefixedLabels, dynamicPrefixedCommand, labelCommandName, prefixedLabelCommands, removeCommandFor, removePrefixedLabels } from '../labels/prefixed'
import { remove } from '../labels/remove'
import { platform } from '../platform'
import { autoCc } from '../plugins/blunderbuss'
import { checkRequiredLabels } from '../plugins/requireMatchingLabel'
import { tideOnComment } from '../plugins/tide'
import { hasCommand } from '../utils/command'
import { approve } from './approve'
import { assign } from './assign'
import { cc } from './cc'
import { close } from './close'
import { labelSyncCommand } from './labelSync'
import { lock } from './lock'
import { meow } from './meow'
import { milestone } from './milestone'
import { reopen } from './reopen'
import { retitle } from './retitle'
import { okToTest, retest, test } from './trigger'
import { unassign } from './unassign'
import { uncc } from './uncc'

// hand-written commands; looked up lazily so the module bindings stay spy-able
const handlers: Record<string, (context: Context) => Promise<void>> = {
  '/assign': context => assign(context),
  '/cc': context => cc(context),
  '/uncc': context => uncc(context),
  '/unassign': context => unassign(context),
  '/approve': context => approve(context),
  '/retitle': context => retitle(context),
  '/remove': context => remove(context),
  '/hold': context => hold(context),
  '/lgtm': context => lgtm(context),
  '/close': context => close(context),
  '/lock': context => lock(context),
  '/reopen': context => reopen(context),
  '/milestone': context => milestone(context),
  '/meow': context => meow(context),
  '/label-sync': context => labelSyncCommand(context),
  '/check-required-labels': context => checkRequiredLabels(context),
  '/auto-cc': context => autoCc(context),
  '/retest': context => retest(context),
  '/test': context => test(context),
  '/ok-to-test': context => okToTest(context),
}

// Prow-style spellings that are handled by the canonical command's module
const commandAliases: Record<string, string[]> = {
  '/lgtm': ['/remove-lgtm'],
  '/approve': ['/remove-approve'],
  '/hold': ['/unhold', '/remove-hold'],
  ...Object.fromEntries(
    [...prefixedLabelCommands, ...fixedLabelCommands]
      .map(cmd => [cmd.command, [removeCommandFor(cmd.command)]]),
  ),
}

// any other /<key> names a label section of the prow configuration
function isDynamicLabelCommand(command: string): boolean {
  return command.startsWith('/')
    && labelCommandName.test(command.slice(1))
    && !(command in handlers)
    && !(command in commandAliases)
}

// only a command that may have written a label needs the post-command sweep; the rest stay free of extra calls
const labelWritingHandlers = new Set(['/lgtm', '/approve', '/hold', '/remove', '/ok-to-test'])

function changesLabels(command: string): boolean {
  return labelWritingHandlers.has(command)
    || prefixedLabelCommands.some(cmd => cmd.command === command)
    || fixedLabelCommands.some(cmd => cmd.command === command)
    || isDynamicLabelCommand(command)
}

function canonicalCommand(name: string): string {
  // the alias table wins so /remove-lgtm, /remove-hold and friends keep their bases
  for (const [command, aliases] of Object.entries(commandAliases)) {
    if (aliases.includes(name)) {
      return command
    }
  }

  const base = name.replace(/^\/remove-/, '/')
  return base !== name && isDynamicLabelCommand(base) ? base : name
}

function commandForms(command: string): string[] {
  if (isDynamicLabelCommand(command)) {
    return [command, removeCommandFor(command)]
  }
  return [command, ...(commandAliases[command] ?? [])]
}

/**
 * This Method handles any issue comments
 * Note that the github api considers PRs issues
 * A user should define which of the commands they want to run in their workflow yaml
 *
 * @param context - the github context of the current action event
 */
export async function handleIssueComment(context: Context = platform().context()): Promise<void> {
  // only a newly written comment carries commands: editing an old comment (or deleting one)
  // must not replay or smuggle in a command after the fact
  const action: string | undefined = context.payload.action
  if (action !== undefined && action !== 'created') {
    platform().log.info(`issue_comment: ignoring the ${action} action; commands run only on created comments`)
    return
  }

  const commandConfig = configuredCommands()
  // GitHub allows an empty comment, whose body arrives as null
  const commentBody: string = context.payload.comment?.body ?? ''

  if (commandConfig.length === 0) {
    platform().fail(
      `please provide a list of space delimited commands / jobs to run. None found`,
    )
    return
  }

  const failures = await runCommands(context, commandConfig, commentBody, { checkRequiredLabels: true })

  if (failures.length > 0) {
    platform().fail(failures.join('; '))
  }
}

/**
 * handleOpenedBody is the `issues` / `pull_request` event handler that runs
 * the commands found in the body of a newly opened issue or pull request, as
 * Prow does: the body is treated as a comment written by the author, under the
 * same `prow-commands` list, parser and authorization. Only `opened` runs it,
 * so editing the body never replays a command. Text inside HTML comments
 * (`<!-- /kind bug -->` in a template) is not a command. Without a
 * `prow-commands` input nothing runs. The `require_matching_label` check is
 * left to the handler registered after this one; on a pull request the merge
 * gate is evaluated after a command that writes labels, like on a comment.
 *
 * @param context - the github context of the current action event
 */
export async function handleOpenedBody(context: Context = platform().context()): Promise<void> {
  if (context.payload.action !== 'opened') {
    return
  }

  const commandConfig = configuredCommands()
  if (commandConfig.length === 0) {
    platform().log.debug('body commands: no prow-commands configured')
    return
  }

  const commentContext = bodyAsComment(context)
  if (commentContext === undefined) {
    return
  }

  const body: string = commentContext.payload.comment!.body
  if (!commandConfig.some(command => commandForms(command).some(form => hasCommand(form, body)))) {
    platform().log.debug('body commands: the body carries no configured command')
    return
  }

  const failures = await runCommands(commentContext, commandConfig, body, { checkRequiredLabels: false })
  if (failures.length > 0) {
    throw new Error(failures.join('; '))
  }
}

/**
 * bodyAsComment builds the comment-shaped context the command handlers read
 * (`payload.issue`, `payload.comment`) from an `issues` or `pull_request`
 * payload: the comment is the body, written by the author. undefined when the
 * payload carries neither, or no author.
 *
 * @param context - the github context of an `issues` or `pull_request` event
 */
export function bodyAsComment(context: Context): Context | undefined {
  const { payload } = context
  const pull = payload.pull_request
  const issue = pull !== undefined
    ? {
        ...pull,
        // an issue_comment payload marks a pull request with this link object
        pull_request: { url: pull.url, html_url: pull.html_url, diff_url: pull.diff_url, patch_url: pull.patch_url },
      }
    : payload.issue
  if (issue === undefined || typeof issue.user?.login !== 'string') {
    return undefined
  }

  return {
    ...context,
    payload: {
      ...payload,
      action: 'created',
      issue,
      // no comment exists, so no id: a handler that reacts to the comment skips
      comment: {
        body: stripHtmlComments(issue.body ?? ''),
        user: issue.user,
        html_url: issue.html_url,
      },
    },
  }
}

/**
 * stripHtmlComments removes `<!-- ... -->` comments, which GitHub does not
 * render, so a template's commented-out hint is not a command. An unclosed
 * `<!--` hides the rest of the body, as it does when rendered.
 *
 * @param body - an issue or pull request body
 */
export function stripHtmlComments(body: string): string {
  return body.replace(/<!--[\s\S]*?(?:-->|$)/g, '')
}

function configuredCommands(): string[] {
  return [...new Set(
    platform().inputs.get('prow-commands', { required: false }).split(/\s+/).filter(command => command !== '').map(command => canonicalCommand(command.toLowerCase())),
  )]
}

async function runCommands(context: Context, commandConfig: string[], commentBody: string, options: { checkRequiredLabels: boolean }): Promise<string[]> {
  const results = await Promise.all(
    commandConfig.map(async (command): Promise<CommandResult> => {
      if (!commandForms(command).some(form => hasCommand(form, commentBody))) {
        return 'unmatched'
      }

      const prefixed = prefixedLabelCommands.find(cmd => cmd.command === command)
      if (prefixed) {
        return await prefixedLabels(context, prefixed, commentBody).catch(normalizeError)
      }

      const fixed = fixedLabelCommands.find(cmd => cmd.command === command)
      if (fixed) {
        return await fixedLabels(context, fixed, commentBody).catch(normalizeError)
      }

      const handler = handlers[command]
      if (handler) {
        return await handler(context).catch(normalizeError)
      }

      if (isDynamicLabelCommand(command)) {
        return await prefixedLabels(context, dynamicPrefixedCommand(command.slice(1)), commentBody).catch(normalizeError)
      }

      return new Error(
        `could not execute ${command}. May not be supported - please refer to docs`,
      )
    }),
  )

  const failures: string[] = results
    .filter(result => result instanceof Error)
    .map(commandError => `${new TypeError(`error handling issue comment: ${commandError}`)}`)

  if (commandConfig.some((command, i) => results[i] !== 'unmatched' && changesLabels(command))) {
    const alreadyChecked = !options.checkRequiredLabels
      || (commandConfig.includes('/check-required-labels') && hasCommand('/check-required-labels', commentBody))
    failures.push(...await sweep(context, alreadyChecked))
  }

  return failures
}

type CommandResult = 'unmatched' | void | Error

// The bot's own label writes fire no `labeled`/`unlabeled` event, so what those events would
// trigger runs here, after the commands: the needs-* re-check, then the merge gate.
async function sweep(context: Context, alreadyChecked: boolean): Promise<string[]> {
  const failures: string[] = []
  const steps: (() => Promise<void>)[] = [
    ...(alreadyChecked ? [] : [() => checkRequiredLabels(context)]),
    () => tideOnComment(context),
  ]

  for (const step of steps) {
    try {
      await step()
    }
    catch (e) {
      failures.push(`${normalizeError(e)}`)
    }
  }

  return failures
}

// a body may carry both '/kind bug' and '/remove-kind cleanup'; removals go first
async function prefixedLabels(context: Context, cmd: PrefixedLabelCommand, body: string): Promise<void> {
  if (hasCommand(removeCommandFor(cmd.command), body)) {
    await removePrefixedLabels(context, cmd)
  }
  if (hasCommand(cmd.command, body)) {
    await addPrefixedLabels(context, cmd)
  }
}

async function fixedLabels(context: Context, cmd: FixedLabelCommand, body: string): Promise<void> {
  if (hasCommand(removeCommandFor(cmd.command), body)) {
    await removeFixedLabels(context, cmd)
  }
  if (hasCommand(cmd.command, body)) {
    await addFixedLabels(context, cmd)
  }
}

// normalizeError coerces a non-Error rejection so it still fails the Action
function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}
