import type { FakeGithub } from './fakeGithub'
import { Buffer } from 'node:buffer'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import labelFileContents from '../fixtures/labels/labelFileContentsResp.json'
import pullReqOpenedEvent from '../fixtures/pullReq/pullReqOpenedEvent.json'
import { start } from './fakeGithub'
import { helpersFor, prComment, repo, repoLabels, token } from './helpers'
import { runBundle } from './runBundle'

vi.setConfig({ testTimeout: 30_000 })

// the DCO check through dist/index.js: /check-dco on a pull request with one unsigned commit, and the
// pull_request handler on a fully signed-off push
describe('dist/index.js dco', () => {
  let gh: FakeGithub
  const { routeOwners } = helpersFor(() => gh)
  const head = 'headsha'

  beforeAll(async () => {
    gh = await start()
  })
  afterEach(() => {
    try {
      gh.assertNoUnexpectedRequests()
    }
    finally {
      gh.reset()
    }
  })
  afterAll(() => gh.close())

  function route(commits: { sha: string, message: string, login: string }[], labels: string[]) {
    const file = structuredClone(labelFileContents)
    file.content = Buffer.from('dco:\n  enabled: true\n  trusted_apps: [\'dependabot[bot]\']\n').toString('base64')
    gh.route('GET', `${repo}/contents/${encodeURIComponent('.github/prow.yaml')}`, { status: 200, body: file })
    // the pull request as every plugin reads it, in a repository without OWNERS files
    routeOwners({}, ['README.md'], { number: 1, state: 'open', commits: commits.length, head: { sha: head }, labels: labels.map(name => ({ name })) })
    gh.route('GET', `${repo}/pulls/1/commits`, { status: 200, body: commits.map(c => ({ sha: c.sha, commit: { message: c.message }, author: { login: c.login }, parents: [{ sha: 'p' }] })) })
    gh.route('POST', `${repo}/statuses/${head}`, { status: 201, body: {} })
    gh.route('GET', `${repo}/issues/1`, { status: 200, body: { labels: labels.map(name => ({ name })) } })
    gh.route('GET', `${repo}/labels`, repoLabels('dco-signoff: yes', 'dco-signoff: no'))
    gh.route('POST', `${repo}/issues/1/labels`, { status: 200, body: [] })
    gh.route('DELETE', new RegExp(`^${repo}/issues/1/labels/`), { status: 200, body: [] })
    gh.route('GET', `${repo}/issues/1/comments`, { status: 200, body: [] })
    gh.route('POST', `${repo}/issues/1/comments`, { status: 201, body: { id: 1 } })
  }

  it('/check-dco fails a pull request with an unsigned commit and comments the list', async () => {
    route([
      { sha: 'aaaaaaa111', message: 'one\n\nSigned-off-by: A <a@example.com>', login: 'alice' },
      { sha: 'bbbbbbb222', message: 'two', login: 'bob' },
      { sha: 'ccccccc333', message: 'bump', login: 'dependabot[bot]' },
    ], ['dco-signoff: yes'])
    // the post-command sweep re-checks the needs-* rules and the merge gate, which asks about a merge queue
    gh.allowUnmatched('GET', /./)
    gh.mergeQueue({ pullRequestId: 'PR_none', headOid: head, enabled: false })

    const result = await runBundle({ eventName: 'issue_comment', payload: prComment('/check-dco'), inputs: { ...token, 'prow-commands': '/check-dco' }, apiUrl: gh.url })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requestsMatching('POST', /\/statuses\//)[0].body).toEqual({ context: 'dco', state: 'failure', description: '1 commit missing Signed-off-by', target_url: 'https://github.com/Codertocat/Hello-World/blob/master/CONTRIBUTING.md' })
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/)[0].body).toEqual({ labels: ['dco-signoff: no'] })
    expect(gh.requestsMatching('DELETE', /\/issues\/1\/labels\//).map(r => r.path)).toEqual([`${repo}/issues/1/labels/${encodeURIComponent('dco-signoff: yes')}`])
    const comment = gh.requestsMatching('POST', /\/issues\/1\/comments$/)[0].body as { body: string }
    expect(comment.body).toContain('- bbbbbbb two')
    expect(comment.body).not.toContain('ccccccc')
    expect(result.stdout).toContain('dco: #1 at headsha failed (1 unsigned commit)')
  })

  it('pull_request synchronize passes a fully signed-off pull request', async () => {
    route([{ sha: 'aaaaaaa111', message: 'one\n\nSigned-off-by: A <a@example.com>', login: 'alice' }], [])
    // owners-label and approve look for OWNERS files and find none
    gh.allowUnmatched('GET', /./)

    const result = await runBundle({ eventName: 'pull_request', payload: { ...pullReqOpenedEvent, action: 'synchronize', pull_request: { ...pullReqOpenedEvent.pull_request, head: { ...pullReqOpenedEvent.pull_request.head, sha: head } } }, inputs: token, apiUrl: gh.url })

    expect(result.status, result.stdout).toBe(0)
    expect(result.errors).toEqual([])
    expect(gh.requestsMatching('POST', /\/statuses\//)[0].body).toMatchObject({ context: 'dco', state: 'success' })
    expect(gh.requestsMatching('POST', /\/issues\/1\/labels$/)[0].body).toEqual({ labels: ['dco-signoff: yes'] })
    expect(gh.requestsMatching('POST', /\/issues\/1\/comments$/)).toEqual([])
  })
})
