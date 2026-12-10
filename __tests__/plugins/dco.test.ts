import type { PullCommit } from '../../src/plugins/dco'
import type { DcoConfig } from '../../src/utils/config'
import { Buffer } from 'node:buffer'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { isProtectedLabel } from '../../src/labels/prefixed'
import { checkDco, checkDcoCommand, contributingUrl, dcoOnPullRequest, dcoSettings, evaluateDco, failureComment, isSignedOff } from '../../src/plugins/dco'
import { mergeProwConfig, parseProwConfig } from '../../src/utils/config'
import { desiredLabels } from '../../src/utils/labelCatalog'
import { newOctokit } from '../../src/utils/octokit'
import issueCommentEvent from '../fixtures/issues/issueCommentEvent.json'
import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import * as utils from '../testUtils'

const server = setupServer()
utils.failTestOnUnhandledRequests(server)
beforeAll(() => server.listen(utils.failOnUnhandledRequest))
afterEach(() => server.resetHandlers())
afterAll(() => server.close())

const repo = `${utils.api}/repos/Codertocat/Hello-World`
const headSha = pullReqOpenedEvent.pull_request.head.sha
const marker = '<!-- prow-github-actions/dco -->'
const bot = { login: 'github-actions[bot]', type: 'Bot' }

function prowYaml(text: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  return [
    ...utils.noOrgOrRepoConfigExcept('.github/prow.yaml'),
    http.get(utils.contentsUrl('.github/prow.yaml'), utils.mockResponse(200, file)),
  ]
}

function commit(sha: string, message: string, login?: string, parents = 1): PullCommit {
  return { sha, commit: { message }, author: login === undefined ? null : { login }, parents: Array.from({ length: parents }, (_, i) => ({ sha: `p${i}` })) }
}

const signed = commit('aaaaaaa1', 'feat: one\n\nSigned-off-by: Alice <alice@example.com>', 'alice')
const unsigned = commit('bbbbbbb2', 'fix: two', 'bob')

interface Observed {
  status: utils.ObserveRequest
  addLabels: utils.ObserveRequest
  removeYes: utils.ObserveRequest
  removeNo: utils.ObserveRequest
  createComment: utils.ObserveRequest
  updateComment: utils.ObserveRequest
  deleteComment: utils.ObserveRequest
}

interface Serve {
  commits: PullCommit[]
  total?: number
  state?: string
  labels?: string[]
  comments?: { id: number, body: string, user: { login: string, type: string } }[]
  statuses?: { context: string, state: string }[]
}

function serve(options: Serve): Observed {
  const observed: Observed = {
    status: new utils.ObserveRequest(),
    addLabels: new utils.ObserveRequest(),
    removeYes: new utils.ObserveRequest(),
    removeNo: new utils.ObserveRequest(),
    createComment: new utils.ObserveRequest(),
    updateComment: new utils.ObserveRequest(),
    deleteComment: new utils.ObserveRequest(),
  }
  server.use(
    http.get(`${repo}/pulls/1`, utils.mockResponse(200, { number: 1, state: options.state ?? 'open', commits: options.total ?? options.commits.length, head: { sha: headSha } })),
    http.get(`${repo}/pulls/1/commits`, utils.mockResponse(200, options.commits)),
    http.get(`${repo}/commits/${headSha}/status`, utils.mockResponse(200, { state: 'pending', statuses: options.statuses ?? [] })),
    http.post(`${repo}/statuses/${headSha}`, utils.mockResponse(201, {}, observed.status)),
    http.get(`${repo}/issues/1`, utils.mockResponse(200, { labels: (options.labels ?? []).map(name => ({ name })) })),
    utils.repoHasLabels(['dco-signoff: yes', 'dco-signoff: no']),
    http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], observed.addLabels)),
    http.delete(`${repo}/issues/1/labels/${encodeURIComponent('dco-signoff: yes')}`, utils.mockResponse(200, [], observed.removeYes)),
    http.delete(`${repo}/issues/1/labels/${encodeURIComponent('dco-signoff: no')}`, utils.mockResponse(200, [], observed.removeNo)),
    http.get(`${repo}/issues/1/comments`, utils.mockResponse(200, options.comments ?? [])),
    http.post(`${repo}/issues/1/comments`, utils.mockResponse(201, { id: 9 }, observed.createComment)),
    http.patch(`${repo}/issues/comments/:id`, utils.mockResponse(200, { id: 7 }, observed.updateComment)),
    http.delete(`${repo}/issues/comments/:id`, utils.mockResponse(204, null, observed.deleteComment)),
  )
  return observed
}

const settings = (dco: DcoConfig = {}) => dcoSettings({ ...mergeProwConfig({}, { dco }), sources: [] })
const enabled = 'dco:\n  enabled: true\n'

const context = () => new utils.MockContext({ ...pullReqOpenedEvent, action: 'synchronize' })
const octokit = () => newOctokit('some-token')

beforeEach(() => {
  utils.setupActionsEnv()
})

describe('isSignedOff', () => {
  it.each([
    ['a trailer', 'fix\n\nSigned-off-by: A <a@example.com>', true],
    ['another case', 'fix\n\nsigned-off-by: A <a@example.com>', true],
    ['the trailer on the first line', 'Signed-off-by: A <a@example.com>', true],
    ['no trailer', 'fix: things', false],
    ['the words mid-line', 'fix: mention Signed-off-by: in docs', false],
  ])('%s', (_, message, expected) => {
    expect(isSignedOff(message)).toBe(expected)
  })
})

describe('the dco configuration section', () => {
  it('is off by default and shallow-merges across tiers', () => {
    expect(settings()).toEqual({ enabled: false, skip_dco_check_for_members: false, skip_dco_check_for_collaborators: false, trusted_org: undefined, trusted_apps: [], contributing_path: 'CONTRIBUTING.md' })
    expect(mergeProwConfig({ dco: { enabled: true, trusted_org: 'org' } }, { dco: { contributing_path: 'DCO.md' } }).dco).toEqual({ enabled: true, trusted_org: 'org', contributing_path: 'DCO.md' })
  })

  it('parses every field', () => {
    const text = 'dco:\n  enabled: true\n  skip_dco_check_for_members: true\n  skip_dco_check_for_collaborators: false\n  trusted_org: " cncf "\n  trusted_apps: ["dependabot[bot]"]\n  contributing_path: https://example.com/dco\n'
    expect(parseProwConfig('x', text).dco).toEqual({ enabled: true, skip_dco_check_for_members: true, skip_dco_check_for_collaborators: false, trusted_org: 'cncf', trusted_apps: ['dependabot[bot]'], contributing_path: 'https://example.com/dco' })
  })

  it.each([
    ['a list', 'dco: []', 'x: dco must be a mapping'],
    ['a bare key', 'dco:', 'x: dco must be a mapping'],
    ['a non-boolean enabled', 'dco:\n  enabled: on please', 'x: dco.enabled must be a boolean'],
    ['an unknown key', 'dco:\n  skip: true', 'x: dco.skip is not a known key'],
    ['a non-boolean skip', 'dco:\n  skip_dco_check_for_members: yes please', 'x: dco.skip_dco_check_for_members must be a boolean'],
    ['an empty trusted_org', 'dco:\n  trusted_org: ""', 'x: dco.trusted_org must be a non-empty string'],
    ['a numeric contributing_path', 'dco:\n  contributing_path: 3', 'x: dco.contributing_path must be a non-empty string'],
    ['an invalid login', 'dco:\n  trusted_apps: ["not a login"]', 'x: dco.trusted_apps must be a list of logins'],
  ])('refuses %s', (_, text, message) => {
    expect(() => parseProwConfig('x', text)).toThrow(message)
  })

  it('adds both labels to the catalogue only while enabled', () => {
    expect(desiredLabels({ ...mergeProwConfig({}, {}), sources: [] }).map(label => label.name)).not.toContain('dco-signoff: yes')
    const labels = desiredLabels({ ...mergeProwConfig({}, { dco: { enabled: true } }), sources: [] })
    expect(labels).toEqual(expect.arrayContaining([
      { name: 'dco-signoff: yes', color: 'bfe5bf', description: 'Indicates the PR\'s author has DCO signed all their commits.' },
      { name: 'dco-signoff: no', color: 'e11d21', description: 'Indicates the PR\'s author has not DCO signed all their commits.' },
    ]))
  })

  it('protects both labels from /label and /remove-label', () => {
    expect(isProtectedLabel('dco-signoff: yes')).toBe(true)
    expect(isProtectedLabel('DCO-signoff: no')).toBe(true)
  })
})

describe('contributingUrl', () => {
  it('links a path on the default branch, and a url as given', () => {
    expect(contributingUrl(context(), 'CONTRIBUTING.md')).toBe('https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md')
    expect(contributingUrl(context(), '/docs/contributing.md')).toBe('https://github.com/Codertocat/Hello-World/blob/master/docs/contributing.md')
    expect(contributingUrl(context(), 'https://example.com/dco')).toBe('https://example.com/dco')
  })
})

describe('evaluateDco', () => {
  it('skips merge commits and trusted apps, and lists the rest', async () => {
    const commits = [signed, unsigned, commit('ccccccc3', 'Merge branch main', 'carol', 2), commit('ddddddd4', 'deps: bump', 'dependabot[bot]'), commit('eeeeeee5', 'no account')]
    const verdict = await evaluateDco(octokit(), context(), settings({ trusted_apps: ['Dependabot'] }), commits)
    expect(verdict).toEqual({ unsigned: [unsigned, commits[4]], truncated: false })
  })

  it('trusts org members and collaborators only when asked', async () => {
    server.use(
      http.get(`${utils.api}/orgs/Codertocat/members/bob`, utils.mockResponse(204)),
      http.get(`${utils.api}/orgs/other/members/bob`, utils.mockResponse(404, { message: 'Not Found' })),
      http.get(`${repo}/collaborators/bob`, utils.mockResponse(204)),
    )
    expect((await evaluateDco(octokit(), context(), settings(), [unsigned])).unsigned).toEqual([unsigned])
    expect((await evaluateDco(octokit(), context(), settings({ skip_dco_check_for_members: true }), [unsigned])).unsigned).toEqual([])
    expect((await evaluateDco(octokit(), context(), settings({ skip_dco_check_for_members: true, trusted_org: 'other' }), [unsigned])).unsigned).toEqual([unsigned])
    expect((await evaluateDco(octokit(), context(), settings({ skip_dco_check_for_collaborators: true }), [unsigned])).unsigned).toEqual([])
  })

  it('reports a pull request with more commits than GitHub lists as truncated', async () => {
    expect(await evaluateDco(octokit(), context(), settings(), [signed], 251)).toEqual({ unsigned: [], truncated: true })
  })
})

describe('failureComment', () => {
  it('lists the unsigned commits, the truncation and the fixes', () => {
    const body = failureComment({ unsigned: [commit('bbbbbbb2222', 'fix: `two`\n\nbody')], truncated: true }, 'https://example.com/dco')
    expect(body).toContain('This commit is missing a sign-off:\n\n- bbbbbbb fix: \'two\'\n')
    expect(body).toContain('more than 250 commits')
    expect(body).toContain('git commit --amend --signoff --no-edit')
    expect(body).toContain('git rebase --signoff')
    expect(body).toContain('[the contributing guide](https://example.com/dco)')
    expect(body).toContain('/check-dco')
  })
})

describe('checkDco', () => {
  it('reads nothing beyond the configuration when dco is not enabled', async () => {
    server.use(...utils.noOrgOrRepoConfigExcept())
    await expect(checkDco(octokit(), context(), 1)).resolves.toBeUndefined()
  })

  it('passes: success status, dco-signoff: yes, the no label and the old comment go', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [signed], labels: ['dco-signoff: no'], comments: [{ id: 7, body: `old\n\n${marker}`, user: bot }, { id: 8, body: marker, user: { login: 'mallory', type: 'User' } }] })

    await checkDco(octokit(), context(), 1)

    expect(await observed.status.body()).toEqual({ context: 'dco', state: 'success', description: 'Commits are signed off', target_url: 'https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md' })
    expect(await observed.addLabels.body()).toEqual({ labels: ['dco-signoff: yes'] })
    await expect(observed.removeNo.called()).resolves.toBe('called')
    await expect(observed.removeYes.notCalled()).resolves.toBe('not called')
    expect(observed.deleteComment.ref?.url).toMatch(/\/issues\/comments\/7$/)
    await expect(observed.createComment.notCalled()).resolves.toBe('not called')
  })

  it('fails: failure status, dco-signoff: no, one comment listing the unsigned commits', async () => {
    server.use(...prowYaml(`${enabled}  contributing_path: docs/contributing.md\n`))
    const observed = serve({ commits: [signed, unsigned], labels: ['dco-signoff: yes'] })

    await checkDco(octokit(), context(), 1)

    expect(await observed.status.body()).toEqual({ context: 'dco', state: 'failure', description: '1 commit missing Signed-off-by', target_url: 'https://github.com/Codertocat/Hello-World/blob/master/docs/contributing.md' })
    expect(await observed.addLabels.body()).toEqual({ labels: ['dco-signoff: no'] })
    await expect(observed.removeYes.called()).resolves.toBe('called')
    const comment = await observed.createComment.body() as { body: string }
    expect(comment.body).toContain('- bbbbbbb fix: two')
    expect(comment.body.endsWith(marker)).toBe(true)
  })

  it('fails again: edits its comment when the list changed, and leaves the labels alone', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [unsigned], labels: ['dco-signoff: no'], comments: [{ id: 7, body: `stale\n\n${marker}`, user: bot }] })

    await checkDco(octokit(), context(), 1)

    await expect(observed.addLabels.notCalled()).resolves.toBe('not called')
    await expect(observed.createComment.notCalled()).resolves.toBe('not called')
    expect(((await observed.updateComment.body()) as { body: string }).body).toContain('- bbbbbbb fix: two')
  })

  it('fails on a pull request with more commits than GitHub lists, even when the listed ones are signed', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [signed], total: 300 })

    await checkDco(octokit(), context(), 1)

    expect(((await observed.status.body()) as { state: string, description: string })).toMatchObject({ state: 'failure', description: 'More than 250 commits: cannot check them all' })
    expect(await observed.addLabels.body()).toEqual({ labels: ['dco-signoff: no'] })
  })

  it('skips a closed pull request', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [unsigned], state: 'closed' })

    await checkDco(octokit(), context(), 1)

    await expect(observed.status.notCalled()).resolves.toBe('not called')
  })

  it('onlyUnchecked skips a head that already has a dco status', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [unsigned], statuses: [{ context: 'dco', state: 'failure' }] })

    await checkDco(octokit(), context(), 1, { onlyUnchecked: true })

    await expect(observed.status.notCalled()).resolves.toBe('not called')
  })

  it('a 403 on the status names the permission to grant', async () => {
    server.use(...prowYaml(enabled))
    serve({ commits: [signed] })
    server.use(http.post(`${repo}/statuses/${headSha}`, utils.mockResponse(403, { message: 'Resource not accessible by integration' })))

    await expect(checkDco(octokit(), context(), 1)).rejects.toThrow('cannot set the dco status: grant `statuses: write` to the workflow')
  })
})

describe('the event and command entry points', () => {
  it('dcoOnPullRequest skips other activity types', async () => {
    await expect(dcoOnPullRequest(new utils.MockContext({ ...pullReqOpenedEvent, action: 'labeled' }))).resolves.toBeUndefined()
  })

  it('dcoOnPullRequest checks on synchronize', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [signed], labels: ['dco-signoff: yes'] })

    await dcoOnPullRequest(context())

    await expect(observed.status.called()).resolves.toBe('called')
  })

  it('/check-dco skips an issue and a closed pull request', async () => {
    const issue = structuredClone(issueCommentEvent)
    delete (issue.issue as { pull_request?: unknown }).pull_request
    await expect(checkDcoCommand(new utils.MockContext(issue))).resolves.toBeUndefined()

    const closed = structuredClone(issueCommentEvent)
    Object.assign(closed.issue, { pull_request: { url: 'x' }, state: 'closed' })
    await expect(checkDcoCommand(new utils.MockContext(closed))).resolves.toBeUndefined()
  })

  it('/check-dco checks an open pull request', async () => {
    server.use(...prowYaml(enabled))
    const observed = serve({ commits: [unsigned] })
    const comment = structuredClone(issueCommentEvent)
    Object.assign(comment.issue, { number: 1, pull_request: { url: 'x' }, state: 'open' })

    await checkDcoCommand(new utils.MockContext(comment))

    expect(((await observed.status.body()) as { state: string }).state).toBe('failure')
  })
})
