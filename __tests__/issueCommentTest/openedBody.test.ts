import type { Context } from '../../src/utils/context'
import * as core from '@actions/core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import * as assign from '../../src/issueComment/assign'
import * as cc from '../../src/issueComment/cc'
import { bodyAsComment, handleOpenedBody, stripHtmlComments } from '../../src/issueComment/handleIssueComment'
import * as hold from '../../src/labels/hold'
import * as prefixed from '../../src/labels/prefixed'
import * as requireMatchingLabel from '../../src/plugins/requireMatchingLabel'
import * as tide from '../../src/plugins/tide'
import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'
import prOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'

import * as utils from '../testUtils'

// an `issues` `opened` payload: the issue_comment fixture without its comment
function issueOpened(body: string | null, action = 'opened'): utils.MockContext {
  const { comment: _comment, ...payload } = structuredClone(issueCommentEvent)
  const context = new utils.MockContext({ ...payload, action, issue: { ...payload.issue, body } as typeof payload.issue })
  context.eventName = 'issues'
  return context
}

function prOpened(body: string | null, action = 'opened', eventName = 'pull_request_target'): utils.MockContext {
  const payload = structuredClone(prOpenedEvent)
  const context = new utils.MockContext({ ...payload, action, pull_request: { ...payload.pull_request, body } as typeof payload.pull_request })
  context.eventName = eventName
  return context
}

function contextOf(spy: { mock: { calls: unknown[][] } }): Context {
  return spy.mock.calls[0][0] as Context
}

let checkRequired: ReturnType<typeof vi.spyOn>
let tideOnComment: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  checkRequired = vi.spyOn(requireMatchingLabel, 'checkRequiredLabels').mockResolvedValue()
  tideOnComment = vi.spyOn(tide, 'tideOnComment').mockResolvedValue()
})
afterEach(() => {
  vi.restoreAllMocks()
})

describe('handleOpenedBody on an opened issue', () => {
  it('runs a label command from the body as a comment by the author', async () => {
    utils.setupActionsEnv('/kind /area')
    const add = vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()

    await handleOpenedBody(issueOpened('Something is broken.\r\n\r\n/kind feature\r\n'))

    expect(add).toHaveBeenCalledTimes(1)
    expect(add.mock.calls[0][1]).toMatchObject({ command: '/kind' })
    const context = contextOf(add)
    expect(context.payload.action).toBe('created')
    expect(context.payload.comment?.body).toBe('Something is broken.\r\n\r\n/kind feature\r\n')
    expect(context.payload.comment?.user.login).toBe(issueCommentEvent.issue.user.login)
    expect(context.payload.comment?.id).toBeUndefined()
    expect(context.payload.issue?.number).toBe(issueCommentEvent.issue.number)
    expect(context.payload.issue?.pull_request).toBeUndefined()
  })

  it('leaves the required-label check to the next handler and still runs the merge gate', async () => {
    utils.setupActionsEnv('/kind')
    vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()

    await handleOpenedBody(issueOpened('/kind bug'))

    expect(checkRequired).not.toHaveBeenCalled()
    expect(tideOnComment).toHaveBeenCalledTimes(1)
  })

  it.each(['edited', 'reopened', 'labeled', 'closed'])('runs nothing on %s', async (action) => {
    utils.setupActionsEnv('/kind')
    const add = vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()

    await handleOpenedBody(issueOpened('/kind bug', action))

    expect(add).not.toHaveBeenCalled()
    expect(tideOnComment).not.toHaveBeenCalled()
  })

  it('runs nothing and does not fail without a prow-commands input', async () => {
    utils.setupActionsEnv('')
    const add = vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()
    const setFailed = vi.spyOn(core, 'setFailed').mockImplementation(() => {})

    await handleOpenedBody(issueOpened('/kind bug'))

    expect(add).not.toHaveBeenCalled()
    expect(setFailed).not.toHaveBeenCalled()
  })

  it('runs nothing for an empty body', async () => {
    utils.setupActionsEnv('/kind')
    const add = vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()

    await handleOpenedBody(issueOpened(null))

    expect(add).not.toHaveBeenCalled()
    expect(tideOnComment).not.toHaveBeenCalled()
  })

  it('ignores a command inside an HTML comment, as left by a template', async () => {
    utils.setupActionsEnv('/kind')
    const add = vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()

    await handleOpenedBody(issueOpened('<!--\nUncomment one:\n/kind bug\n/kind feature\n-->\nDescribe the issue.'))

    expect(add).not.toHaveBeenCalled()
  })

  it('ignores a command that is not in prow-commands', async () => {
    utils.setupActionsEnv('/area')
    const add = vi.spyOn(prefixed, 'addPrefixedLabels').mockResolvedValue()
    const assignSpy = vi.spyOn(assign, 'assign').mockResolvedValue()

    await handleOpenedBody(issueOpened('/kind bug\n/assign'))

    expect(add).not.toHaveBeenCalled()
    expect(assignSpy).not.toHaveBeenCalled()
  })

  it('throws the failures of the commands so the event fails once', async () => {
    utils.setupActionsEnv('/assign')
    vi.spyOn(assign, 'assign').mockRejectedValue(new Error('not allowed'))

    await expect(handleOpenedBody(issueOpened('/assign @someone'))).rejects.toThrow('error handling issue comment: Error: not allowed')
  })
})

describe('handleOpenedBody on an opened pull request', () => {
  it('runs /cc and /hold from the description against the pull request', async () => {
    utils.setupActionsEnv('/cc /hold')
    const ccSpy = vi.spyOn(cc, 'cc').mockResolvedValue()
    const holdSpy = vi.spyOn(hold, 'hold').mockResolvedValue()

    await handleOpenedBody(prOpened('Fixes the thing.\n\n/cc @reviewer\n/hold\n'))

    expect(ccSpy).toHaveBeenCalledTimes(1)
    expect(holdSpy).toHaveBeenCalledTimes(1)
    const context = contextOf(ccSpy)
    expect(context.payload.issue?.number).toBe(prOpenedEvent.pull_request.number)
    expect(context.payload.issue?.state).toBe('open')
    expect(context.payload.issue?.pull_request).toEqual({
      url: prOpenedEvent.pull_request.url,
      html_url: prOpenedEvent.pull_request.html_url,
      diff_url: prOpenedEvent.pull_request.diff_url,
      patch_url: prOpenedEvent.pull_request.patch_url,
    })
    expect(context.payload.comment?.user.login).toBe(prOpenedEvent.pull_request.user.login)
    // /hold writes a label, so the merge gate is evaluated like after a comment
    expect(tideOnComment).toHaveBeenCalledTimes(1)
    expect(checkRequired).not.toHaveBeenCalled()
  })

  it('runs no sweep when only commands that write no label ran', async () => {
    utils.setupActionsEnv('/cc')
    vi.spyOn(cc, 'cc').mockResolvedValue()

    await handleOpenedBody(prOpened('/cc'))

    expect(tideOnComment).not.toHaveBeenCalled()
  })

  it('runs nothing on synchronize', async () => {
    utils.setupActionsEnv('/hold')
    const holdSpy = vi.spyOn(hold, 'hold').mockResolvedValue()

    await handleOpenedBody(prOpened('/hold', 'synchronize'))

    expect(holdSpy).not.toHaveBeenCalled()
  })
})

describe('bodyAsComment', () => {
  it('returns undefined for a payload without an issue or pull request', () => {
    const context = new utils.MockContext({ action: 'opened', repository: issueCommentEvent.repository })
    expect(bodyAsComment(context)).toBeUndefined()
  })

  it('returns undefined when the author is unknown', () => {
    const context = issueOpened('/kind bug')
    context.payload.issue!.user = null
    expect(bodyAsComment(context)).toBeUndefined()
  })

  it('leaves the original context untouched', () => {
    const context = issueOpened('/kind bug')
    bodyAsComment(context)
    expect(context.payload.action).toBe('opened')
    expect(context.payload.comment).toBeUndefined()
  })
})

describe('stripHtmlComments', () => {
  it.each([
    ['a <!-- /kind bug --> b', 'a  b'],
    ['<!--\n/kind bug\n-->\n/kind feature', '\n/kind feature'],
    ['<!-- one --> /x <!-- two -->', ' /x '],
    ['keep\n<!-- unclosed\n/kind bug', 'keep\n'],
    ['no comment', 'no comment'],
  ])('%j -> %j', (body, expected) => {
    expect(stripHtmlComments(body)).toBe(expected)
  })
})
