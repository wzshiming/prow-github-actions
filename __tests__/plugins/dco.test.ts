import type { PullCommit } from '../../src/plugins/dco'
import type { DcoConfig } from '../../src/utils/config'
import { Buffer } from 'node:buffer'
import { http } from 'msw'
import { setupServer } from 'msw/node'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { isProtectedLabel } from '../../src/labels/prefixed'
import { checkDco, contributingUrl, dco, dcoVerdict, failureComment, isSignedOff, syncDco } from '../../src/plugins/dco'
import { mergeProwConfig, parseProwConfig, resolveDco } from '../../src/utils/config'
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
const configPath = '.github/prow.yaml'
const headSha = pullReqOpenedEvent.pull_request.head.sha
const marker = '<!-- prow-github-actions/dco -->'
const bot = { login: 'github-actions[bot]', type: 'Bot' }
const enabled = 'dco:\n  enabled: true\n'

function serveConfig(text: string) {
  const file = structuredClone(labelFileContents)
  file.content = Buffer.from(text).toString('base64')
  server.use(
    http.get(utils.contentsUrl(configPath), utils.mockResponse(200, file)),
    ...utils.noOrgOrRepoConfigExcept(configPath),
  )
}

function commit(sha: string, message: string, login?: string, parents = 1): PullCommit {
  return { sha, commit: { message }, author: login === undefined ? null : { login }, parents: Array.from({ length: parents }, (_, i) => ({ sha: `p${i}` })) }
}

const signed = commit('aaaaaaa1', 'feat: one\n\nSigned-off-by: Alice <alice@example.com>', 'alice')
const unsigned = commit('bbbbbbb2', 'fix: two', 'bob')

const settings = (dco: DcoConfig = {}) => resolveDco({ enabled: true, ...dco })
const octokit = () => newOctokit('some-token')
const context = () => new utils.MockContext(pullReqOpenedEvent)
const target = (labels: string[] = []) => ({ issueNumber: 1, headSha, labels })

interface Writes {
  status: utils.ObserveRequest
  add: utils.ObserveRequest
  remove: utils.ObserveRequest
  create: utils.ObserveRequest
  update: utils.ObserveRequest
  delete: utils.ObserveRequest
}

function serve(commits: PullCommit[], comments: { id: number, body: string, user: { login: string, type: string } }[] = []): Writes {
  const writes: Writes = { status: new utils.ObserveRequest(), add: new utils.ObserveRequest(), remove: new utils.ObserveRequest(), create: new utils.ObserveRequest(), update: new utils.ObserveRequest(), delete: new utils.ObserveRequest() }
  server.use(
    http.get(`${repo}/pulls/1/commits`, utils.mockResponse(200, commits)),
    http.post(`${repo}/statuses/${headSha}`, utils.mockResponse(201, {}, writes.status)),
    utils.repoHasLabels(['dco-signoff: yes', 'dco-signoff: no']),
    http.post(`${repo}/issues/1/labels`, utils.mockResponse(200, [], writes.add)),
    http.delete(`${repo}/issues/1/labels/:name`, utils.mockResponse(200, [], writes.remove)),
    http.get(`${repo}/issues/1/comments`, utils.mockResponse(200, comments)),
    http.post(`${repo}/issues/1/comments`, utils.mockResponse(201, { id: 9 }, writes.create)),
    http.patch(`${repo}/issues/comments/:id`, utils.mockResponse(200, { id: 7 }, writes.update)),
    http.delete(`${repo}/issues/comments/:id`, utils.mockResponse(204, null, writes.delete)),
  )
  return writes
}

beforeEach(() => {
  utils.setupActionsEnv()
})

describe('isSignedOff', () => {
  it.each([
    ['a trailer', 'fix\n\nSigned-off-by: A <a@example.com>', true],
    ['another case', 'fix\n\nsigned-off-by: A <a@example.com>', true],
    ['no trailer', 'fix: things', false],
    ['the words mid-line', 'fix: mention Signed-off-by: in docs', false],
  ])('%s', (_, message, expected) => {
    expect(isSignedOff(message)).toBe(expected)
  })
})

describe('the dco section', () => {
  it('is off by default and shallow-merges across tiers', () => {
    expect(resolveDco({})).toEqual({ enabled: false, skip_dco_check_for_members: false, skip_dco_check_for_collaborators: false, trusted_org: undefined, trusted_apps: [], contributing_path: 'CONTRIBUTING.md' })
    expect(mergeProwConfig({ dco: { enabled: true, trusted_org: 'org' } }, { dco: { contributing_path: 'DCO.md' } }).dco).toEqual({ enabled: true, trusted_org: 'org', contributing_path: 'DCO.md' })
  })

  it('parses every field', () => {
    const text = `${enabled}  skip_dco_check_for_members: true\n  skip_dco_check_for_collaborators: false\n  trusted_org: cncf\n  trusted_apps: ['dependabot[bot]']\n  contributing_path: https://example.com/dco\n`
    expect(parseProwConfig('x', text).dco).toEqual({ enabled: true, skip_dco_check_for_members: true, skip_dco_check_for_collaborators: false, trusted_org: 'cncf', trusted_apps: ['dependabot[bot]'], contributing_path: 'https://example.com/dco' })
  })

  it.each([
    ['a list', 'dco: []', 'x: dco must be a mapping'],
    ['a non-boolean enabled', 'dco:\n  enabled: on please', 'x: dco.enabled must be a boolean'],
    ['a non-boolean skip', 'dco:\n  skip_dco_check_for_members: 1', 'x: dco.skip_dco_check_for_members must be a boolean'],
    ['an empty trusted_org', 'dco:\n  trusted_org: ""', 'x: dco.trusted_org must be a non-empty string'],
    ['a numeric contributing_path', 'dco:\n  contributing_path: 3', 'x: dco.contributing_path must be a non-empty string'],
    ['an invalid login', 'dco:\n  trusted_apps: ["not a login"]', 'x: dco.trusted_apps must be a list of logins'],
  ])('refuses %s', (_, text, message) => {
    expect(() => parseProwConfig('x', text)).toThrow(message)
  })

  it('puts both labels in the catalogue only while enabled, and protects them from /label', () => {
    expect(desiredLabels({ ...mergeProwConfig({}, {}), sources: [] }).map(label => label.name)).not.toContain('dco-signoff: yes')
    expect(desiredLabels({ ...mergeProwConfig({}, { dco: { enabled: true } }), sources: [] })).toEqual(expect.arrayContaining([
      { name: 'dco-signoff: yes', color: 'bfe5bf', description: 'Indicates the PR\'s author has DCO signed all their commits.' },
      { name: 'dco-signoff: no', color: 'e11d21', description: 'Indicates the PR\'s author has not DCO signed all their commits.' },
    ]))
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

describe('dcoVerdict', () => {
  it('skips merge commits and trusted apps, and lists the rest', async () => {
    const commits = [signed, unsigned, commit('ccccccc3', 'Merge branch main', 'carol', 2), commit('ddddddd4', 'deps: bump', 'dependabot[bot]'), commit('eeeeeee5', 'no account')]
    expect(await dcoVerdict(octokit(), context(), commits, settings({ trusted_apps: ['Dependabot'] }))).toEqual({ unsigned: [unsigned, commits[4]], truncated: false })
  })

  it('trusts org members and collaborators only when asked', async () => {
    server.use(
      http.get(`${utils.api}/orgs/Codertocat/members/bob`, utils.mockResponse(204)),
      http.get(`${utils.api}/orgs/other/members/bob`, utils.mockResponse(404, { message: 'Not Found' })),
      http.get(`${repo}/collaborators/bob`, utils.mockResponse(204)),
    )
    expect((await dcoVerdict(octokit(), context(), [unsigned], settings())).unsigned).toEqual([unsigned])
    expect((await dcoVerdict(octokit(), context(), [unsigned], settings({ skip_dco_check_for_members: true }))).unsigned).toEqual([])
    expect((await dcoVerdict(octokit(), context(), [unsigned], settings({ skip_dco_check_for_members: true, trusted_org: 'other' }))).unsigned).toEqual([unsigned])
    expect((await dcoVerdict(octokit(), context(), [unsigned], settings({ skip_dco_check_for_collaborators: true }))).unsigned).toEqual([])
  })

  it('reports GitHub\'s cap of 250 listed commits as truncated', async () => {
    const commits = Array.from<PullCommit>({ length: 250 }).fill(signed)
    expect(await dcoVerdict(octokit(), context(), commits, settings())).toEqual({ unsigned: [], truncated: true })
  })
})

describe('failureComment', () => {
  it('lists the unsigned commits, the truncation and the fixes', () => {
    const body = failureComment({ unsigned: [commit('bbbbbbb2222', 'fix: `two`\n\nbody')], truncated: true }, 'https://example.com/dco')
    expect(body).toContain('- bbbbbbb fix: \'two\'\n')
    expect(body).toContain('first 250 commits')
    expect(body).toContain('git commit --amend --signoff --no-edit')
    expect(body).toContain('git rebase --signoff')
    expect(body).toContain('[the sign-off policy](https://example.com/dco)')
  })
})

describe('syncDco', () => {
  it('reads nothing beyond the configuration while dco is not enabled', async () => {
    server.use(...utils.noOrgOrRepoConfigExcept())
    await expect(syncDco(octokit(), context(), target())).resolves.toBeUndefined()
  })

  it('passes: success status, dco-signoff: yes replaces no, the bot comment goes', async () => {
    serveConfig(enabled)
    const writes = serve([signed], [{ id: 7, body: `old\n\n${marker}`, user: bot }, { id: 8, body: marker, user: { login: 'mallory', type: 'User' } }])

    await syncDco(octokit(), context(), target(['dco-signoff: no']))

    expect(await writes.status.body()).toEqual({ context: 'dco', state: 'success', description: 'Every commit is signed off', target_url: 'https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md' })
    expect(await writes.add.body()).toEqual({ labels: ['dco-signoff: yes'] })
    expect(writes.remove.ref?.url).toContain(encodeURIComponent('dco-signoff: no'))
    expect(writes.delete.ref?.url).toMatch(/\/issues\/comments\/7$/)
    await expect(writes.create.notCalled()).resolves.toBe('not called')
  })

  it('fails: failure status, dco-signoff: no, one comment listing the unsigned commits', async () => {
    serveConfig(`${enabled}  contributing_path: docs/contributing.md\n`)
    const writes = serve([signed, unsigned])

    await syncDco(octokit(), context(), target(['dco-signoff: yes']))

    expect(await writes.status.body()).toEqual({ context: 'dco', state: 'failure', description: '1 commit missing Signed-off-by', target_url: 'https://github.com/Codertocat/Hello-World/blob/master/docs/contributing.md' })
    expect(await writes.add.body()).toEqual({ labels: ['dco-signoff: no'] })
    expect(writes.remove.ref?.url).toContain(encodeURIComponent('dco-signoff: yes'))
    const comment = await writes.create.body() as { body: string }
    expect(comment.body).toContain('- bbbbbbb fix: two')
    expect(comment.body.endsWith(marker)).toBe(true)
  })

  it('fails again: edits its comment and writes no label that is already right', async () => {
    serveConfig(enabled)
    const writes = serve([unsigned], [{ id: 7, body: `stale\n\n${marker}`, user: bot }])

    await syncDco(octokit(), context(), target(['dco-signoff: no']))

    await expect(writes.add.notCalled()).resolves.toBe('not called')
    await expect(writes.remove.notCalled()).resolves.toBe('not called')
    await expect(writes.create.notCalled()).resolves.toBe('not called')
    expect(((await writes.update.body()) as { body: string }).body).toContain('- bbbbbbb fix: two')
  })

  it('fails at GitHub\'s cap of listed commits, even when they are all signed', async () => {
    serveConfig(enabled)
    const writes = serve(Array.from<PullCommit>({ length: 250 }).fill(signed))

    await syncDco(octokit(), context(), target())

    expect(await writes.status.body()).toMatchObject({ state: 'failure', description: '250 commits or more: cannot check them all' })
  })

  it('a 403 on the status names the permission to grant', async () => {
    serveConfig(enabled)
    serve([signed])
    server.use(http.post(`${repo}/statuses/${headSha}`, utils.mockResponse(403, { message: 'Resource not accessible by integration' })))

    await expect(syncDco(octokit(), context(), target())).rejects.toThrow('cannot set the dco status: grant `statuses: write` to the workflow')
  })
})

describe('dco', () => {
  it('skips other activity types', async () => {
    await expect(dco(new utils.MockContext({ ...pullReqOpenedEvent, action: 'labeled' }))).resolves.toBeUndefined()
  })

  it('checks on synchronize with the payload\'s head and labels', async () => {
    serveConfig(enabled)
    const writes = serve([signed])
    const payload = structuredClone(pullReqOpenedEvent) as Record<string, any>
    payload.action = 'synchronize'
    payload.pull_request.labels = [{ name: 'dco-signoff: yes' }]

    await dco(new utils.MockContext(payload))

    await expect(writes.status.called()).resolves.toBe('called')
    await expect(writes.add.notCalled()).resolves.toBe('not called')
  })
})

describe('checkDco', () => {
  it('skips an issue and a closed pull request', async () => {
    const issue = structuredClone(issueCommentEvent) as Record<string, any>
    delete issue.issue.pull_request
    await expect(checkDco(new utils.MockContext(issue))).resolves.toBeUndefined()

    const closed = structuredClone(issueCommentEvent) as Record<string, any>
    Object.assign(closed.issue, { pull_request: { url: 'x' }, state: 'closed' })
    await expect(checkDco(new utils.MockContext(closed))).resolves.toBeUndefined()
  })

  it('reads the head and checks an open pull request', async () => {
    serveConfig(enabled)
    const writes = serve([unsigned])
    server.use(http.get(`${repo}/pulls/1`, utils.mockResponse(200, { head: { sha: headSha } })))
    const comment = structuredClone(issueCommentEvent) as Record<string, any>
    Object.assign(comment.issue, { number: 1, pull_request: { url: 'x' }, state: 'open', labels: [] })

    await checkDco(new utils.MockContext(comment))

    expect(await writes.status.body()).toMatchObject({ state: 'failure' })
  })
})
