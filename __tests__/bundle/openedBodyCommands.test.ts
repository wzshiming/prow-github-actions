import type { FakeGithub } from './fakeGithub'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import issuesLabeledEvent from '../fixtures/issues/issuesLabeledEvent.json'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import { start } from './fakeGithub'
import { helpersFor, repo, repoLabels, token } from './helpers'
import { runBundle } from './runBundle'

vi.setConfig({ testTimeout: 30_000 })

// The body of a newly opened issue or pull request is read like a comment by its author: its
// commands apply their labels before require_matching_label looks, so an issue opened with
// /kind bug never gets needs-kind or the reminder comment (handleIssueComment.ts handleOpenedBody)
describe('dist/index.js commands in an opened body', () => {
  let gh: FakeGithub
  const { routeOwners } = helpersFor(() => gh)

  beforeAll(async () => {
    gh = await start()
  })
  afterEach(() => gh.reset())
  afterAll(() => gh.close())

  const needsKindComment = 'Please add a kind label.'

  function issueOpened(body: string | null, action = 'opened') {
    const { label: _label, ...payload } = structuredClone(issuesLabeledEvent)
    return { ...payload, action, issue: { ...payload.issue, labels: [], body } }
  }

  // the issue's labels as the fake holds them: written by POST, read back by GET
  function routeRule(labels: string[] = []) {
    const file = structuredClone(labelFileContents)
    file.content = Buffer.from(
      `labels:\n  kind:\n    - bug\nrequire_matching_label:\n  - regexp: ^kind/\n    missing_label: needs-kind\n    missing_comment: ${needsKindComment}\n    issues: true\n    prs: true\n`,
    ).toString('base64')
    gh.route('GET', '/repos/Codertocat/.project/contents/prow.yaml', { status: 200, body: file })
    gh.route('GET', `${repo}/labels`, repoLabels('kind/bug', 'needs-kind', 'do-not-merge/hold'))
    gh.route('GET', `${repo}/issues/1`, { status: 200, body: { state: 'open', labels: labels.map(name => ({ name })) } })
    gh.route('GET', `${repo}/issues/1/comments`, { status: 200, body: [] })
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })
    gh.route('POST', `${repo}/issues/1/comments`, { status: 201, body: {} })
  }

  function labelPosts() {
    return gh.requestsMatching('POST', /\/issues\/1\/labels$/).map(r => r.body)
  }

  it('applies /kind bug from an opened issue body and adds no needs-kind', async () => {
    routeRule(['kind/bug'])

    const result = await runBundle({
      eventName: 'issues',
      payload: issueOpened('Steps to reproduce...\n\n/kind bug\n'),
      inputs: { ...token, 'prow-commands': '/kind' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(labelPosts()).toEqual([{ labels: ['kind/bug'] }])
    expect(gh.requestsMatching('POST', /\/issues\/1\/comments$/)).toEqual([])
  })

  it('ignores a /kind left in a template\'s HTML comment, so needs-kind still comes', async () => {
    routeRule()

    const result = await runBundle({
      eventName: 'issues',
      payload: issueOpened('<!--\n/kind bug\n-->\nSteps to reproduce...'),
      inputs: { ...token, 'prow-commands': '/kind' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(labelPosts()).toEqual([{ labels: ['needs-kind'] }])
    expect(gh.requestsMatching('POST', /\/issues\/1\/comments$/)).toHaveLength(1)
  })

  it('runs no body command on an edited issue', async () => {
    const result = await runBundle({
      eventName: 'issues',
      payload: issueOpened('/kind bug', 'edited'),
      inputs: { ...token, 'prow-commands': '/kind' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requests).toEqual([])
  })

  it('needs no prow-commands input: an opened issue without one only gets the required-label check', async () => {
    routeRule()

    const result = await runBundle({
      eventName: 'issues',
      payload: issueOpened('/kind bug'),
      inputs: token,
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(labelPosts()).toEqual([{ labels: ['needs-kind'] }])
  })

  it('applies /hold from an opened pull request description under pull_request_target', async () => {
    routeRule(['kind/bug', 'do-not-merge/hold'])
    routeOwners({}, ['x.go'])

    const payload = structuredClone(pullReqOpenedEvent)
    payload.pull_request.body = 'A change.\n\n/kind bug\n/hold\n'
    const result = await runBundle({
      eventName: 'pull_request_target',
      payload,
      inputs: { ...token, 'prow-commands': '/kind /hold' },
      apiUrl: gh.url,
    })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(labelPosts()).toEqual(expect.arrayContaining([{ labels: ['kind/bug'] }, { labels: ['do-not-merge/hold'] }]))
    expect(labelPosts()).not.toContainEqual({ labels: ['needs-kind'] })
  })
})
