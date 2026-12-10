import type { Octokit } from '@octokit/rest'
import type { DcoConfig } from '../utils/config'
import type { Context } from '../utils/context'

import { platform } from '../platform'
import { checkCollaborator, checkOrgMember } from '../utils/auth'
import { createComment, isBotUser, normalizeLogin } from '../utils/comments'
import { defaultDcoContributingPath, loadProwConfig } from '../utils/config'
import { labelIssue, removeLabels } from '../utils/labeling'
import { newOctokitFromInputs } from '../utils/octokit'

/** a pull request to check the sign-offs of */
export interface DcoSubject {
  issueNumber: number
  /** the head commit, which carries the `dco` status */
  headSha: string
  /** the names of the labels it carries */
  labels: string[]
}

/** one commit of a pull request, as the pull request commits endpoint lists it */
export interface PullCommit {
  sha: string
  commit: { message: string }
  author?: { login?: string } | null
  parents?: { sha: string }[]
}

export interface DcoVerdict {
  /** the commits that need a sign-off and have none, oldest first */
  unsigned: PullCommit[]
  /** GitHub listed its cap of commits, so later ones went unchecked */
  truncated: boolean
}

export const dcoStatusContext = 'dco'
export const dcoYesLabel = 'dco-signoff: yes'
export const dcoNoLabel = 'dco-signoff: no'
/** GitHub lists at most this many commits of a pull request */
export const maxListedCommits = 250

// Prow's dco plugin: a trailer line anywhere in the message, case-insensitive
const signedOffPattern = /^signed-off-by:/im
const marker = '<!-- prow-github-actions/dco -->'
const triggerActions = new Set(['opened', 'reopened', 'synchronize'])

/**
 * isSignedOff reports whether a commit message carries a `Signed-off-by:`
 * line, as Prow's dco plugin decides it.
 *
 * @param message - the full commit message
 */
export function isSignedOff(message: string): boolean {
  return signedOffPattern.test(message)
}

/**
 * dco is the `pull_request` / `pull_request_target` handler modelled on
 * Prow's dco plugin: on `opened`, `reopened` and `synchronize` it checks the
 * commits of the pull request when `dco.enabled` is set.
 *
 * @param context - the github context of the current action event
 */
export async function dco(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !triggerActions.has(action)) {
    platform().log.debug(`dco: skipping ${action} action`)
    return
  }

  const pr = context.payload.pull_request
  if (pr === undefined) {
    throw new Error(`github context payload missing pull request: ${JSON.stringify(context.payload)}`)
  }

  const octokit = newOctokitFromInputs()
  await syncDco(octokit, context, {
    issueNumber: pr.number,
    headSha: pr.head.sha,
    labels: pr.labels.map((label: { name: string }) => label.name),
  })
}

/**
 * checkDco is the `/check-dco` comment command: anyone may re-run the check
 * on an open pull request.
 *
 * @param context - the github context of the current action event
 */
export async function checkDco(context: Context = platform().context()): Promise<void> {
  const issue = context.payload.issue
  if (issue?.pull_request === undefined || issue.state !== 'open') {
    platform().log.debug('dco: /check-dco only applies to open pull requests')
    return
  }

  const octokit = newOctokitFromInputs()
  let headSha: string
  try {
    headSha = (await octokit.pulls.get({ ...context.repo, pull_number: issue.number })).data.head.sha
  }
  catch (e) {
    throw new Error(`could not get pull request #${issue.number}: ${e}`)
  }

  await syncDco(octokit, context, {
    issueNumber: issue.number,
    headSha,
    labels: (issue.labels ?? []).map((label: { name: string }) => label.name),
  })
}

/**
 * syncDco checks the sign-offs of a pull request when `dco.enabled` is set:
 * it sets the `dco` status on the head commit, keeps `dco-signoff: yes` or
 * `dco-signoff: no` on the pull request, and keeps one comment listing the
 * unsigned commits while there are any. A label already right is not
 * written again.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param target - the pull request
 */
export async function syncDco(octokit: Octokit, context: Context, target: DcoSubject): Promise<void> {
  const config = await loadProwConfig(octokit, context)
  if (config.dco.enabled !== true) {
    platform().log.debug('dco: dco.enabled is false')
    return
  }

  let commits: PullCommit[]
  try {
    commits = await octokit.paginate(octokit.pulls.listCommits, { ...context.repo, pull_number: target.issueNumber, per_page: 100 }) as PullCommit[]
  }
  catch (e) {
    throw new Error(`could not list the commits of #${target.issueNumber}: ${e}`)
  }

  const verdict = await dcoVerdict(octokit, context, commits, config.dco)
  const passed = verdict.unsigned.length === 0 && !verdict.truncated
  const policy = contributingUrl(context, config.dco.contributing_path ?? defaultDcoContributingPath)

  await setStatus(octokit, context, target.headSha, verdict, policy)
  await syncLabels(octokit, context, target, passed)
  if (passed) {
    await deleteComments(octokit, context, target.issueNumber)
  }
  else {
    await upsertComment(octokit, context, target.issueNumber, failureComment(verdict, policy))
  }
}

/**
 * dcoVerdict lists the commits that need a sign-off and have none. Merge
 * commits need none; neither do commits authored by a `trusted_apps` login
 * nor, when asked, by an organization member or a collaborator.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param commits - the commits GitHub listed
 * @param dco - the merged dco section
 */
export async function dcoVerdict(octokit: Octokit, context: Context, commits: PullCommit[], dco: DcoConfig): Promise<DcoVerdict> {
  const unsigned: PullCommit[] = []
  for (const commit of commits) {
    if ((commit.parents ?? []).length > 1 || isSignedOff(commit.commit.message)) {
      continue
    }
    if (await isTrusted(octokit, context, commit.author?.login, dco)) {
      platform().log.debug(`dco: ${commit.sha.slice(0, 7)} is by trusted ${commit.author?.login}`)
      continue
    }
    unsigned.push(commit)
  }
  return { unsigned, truncated: commits.length >= maxListedCommits }
}

// a commit whose author email is linked to no GitHub account has no login to trust
async function isTrusted(octokit: Octokit, context: Context, login: string | undefined, dco: DcoConfig): Promise<boolean> {
  if (login === undefined || login === '') {
    return false
  }
  if ((dco.trusted_apps ?? []).some(app => normalizeLogin(app) === normalizeLogin(login))) {
    return true
  }
  if (dco.skip_dco_check_for_members === true && await isMember(octokit, context, dco.trusted_org, login)) {
    return true
  }
  return dco.skip_dco_check_for_collaborators === true && await checkCollaborator(octokit, context, login)
}

async function isMember(octokit: Octokit, context: Context, org: string | undefined, login: string): Promise<boolean> {
  if (org === undefined || org.toLowerCase() === context.repo.owner.toLowerCase()) {
    return checkOrgMember(octokit, context, login)
  }
  try {
    await octokit.orgs.checkMembershipForUser({ org, username: login })
    return true
  }
  catch (e) {
    platform().log.debug(`dco: ${login} is not a member of ${org}: ${e}`)
    return false
  }
}

/**
 * contributingUrl links the sign-off policy: `path` as given when it is a
 * url, else that file on the repository's default branch.
 *
 * @param context - the github context of the current action event
 * @param path - `dco.contributing_path`, default `CONTRIBUTING.md`
 */
export function contributingUrl(context: Context, path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path
  }
  const repository = context.payload.repository
  const repoUrl = repository?.html_url ?? `https://github.com/${context.repo.owner}/${context.repo.repo}`
  return `${repoUrl}/blob/${repository?.default_branch ?? 'HEAD'}/${path.replace(/^\/+/, '')}`
}

/**
 * failureComment explains a failed check: the unsigned commits and how to
 * sign them off.
 *
 * @param verdict - the failed verdict
 * @param policy - the url of the sign-off policy
 */
export function failureComment(verdict: DcoVerdict, policy: string): string {
  const lines = ['Every commit needs a [Developer Certificate of Origin](https://developercertificate.org/) sign-off: a `Signed-off-by: Your Name <you@example.com>` line in its message.', '']
  if (verdict.unsigned.length > 0) {
    lines.push('Missing a sign-off:', '', ...verdict.unsigned.map(commit => `- ${commit.sha.slice(0, 7)} ${commit.commit.message.split('\n')[0].replace(/`/g, '\'')}`), '')
  }
  if (verdict.truncated) {
    lines.push(`GitHub lists only the first ${maxListedCommits} commits of a pull request, so the rest cannot be checked: squash the commits or split the pull request.`, '')
  }
  lines.push(
    'Sign off the last commit with `git commit --amend --signoff --no-edit`, or every commit of the branch with `git rebase --signoff <base branch>`, then `git push --force-with-lease`.',
    '',
    `See [the sign-off policy](${policy}). Comment \`/check-dco\` to check again.`,
  )
  return lines.join('\n')
}

async function setStatus(octokit: Octokit, context: Context, sha: string, verdict: DcoVerdict, policy: string): Promise<void> {
  const count = verdict.unsigned.length
  let description = 'Every commit is signed off'
  if (count > 0) {
    description = `${count} commit${count === 1 ? '' : 's'} missing Signed-off-by`
  }
  else if (verdict.truncated) {
    description = `${maxListedCommits} commits or more: cannot check them all`
  }

  try {
    await octokit.repos.createCommitStatus({
      ...context.repo,
      sha,
      context: dcoStatusContext,
      state: count === 0 && !verdict.truncated ? 'success' : 'failure',
      description,
      target_url: policy,
    })
  }
  catch (e) {
    if (isForbidden(e)) {
      throw new Error(`cannot set the ${dcoStatusContext} status: grant \`statuses: write\` to the workflow`)
    }
    throw new Error(`could not set the ${dcoStatusContext} status of ${sha.slice(0, 7)}: ${e}`)
  }
}

async function syncLabels(octokit: Octokit, context: Context, target: DcoSubject, passed: boolean): Promise<void> {
  const [label, other] = passed ? [dcoYesLabel, dcoNoLabel] : [dcoNoLabel, dcoYesLabel]
  if (target.labels.includes(other)) {
    platform().log.info(`dco: removing ${other} from #${target.issueNumber}`)
    await removeLabels(octokit, context, target.issueNumber, [other])
  }
  if (target.labels.includes(label)) {
    platform().log.debug(`dco: ${label} is already on #${target.issueNumber}`)
    return
  }
  platform().log.info(`dco: adding ${label} to #${target.issueNumber}`)
  await labelIssue(octokit, context, target.issueNumber, [label])
}

interface IssueComment {
  id: number
  body?: string | null
  user?: { login?: string, type?: string } | null
}

async function botComments(octokit: Octokit, context: Context, issueNumber: number): Promise<IssueComment[]> {
  let comments: IssueComment[]
  try {
    comments = await octokit.paginate(octokit.issues.listComments, { ...context.repo, issue_number: issueNumber, per_page: 100 })
  }
  catch (e) {
    throw new Error(`could not list comments: ${e}`)
  }
  return comments.filter(comment => isBotUser(comment.user) && (comment.body ?? '').includes(marker))
}

// one comment per pull request, edited when a push changes which commits are unsigned
async function upsertComment(octokit: Octokit, context: Context, issueNumber: number, message: string): Promise<void> {
  const body = `${message}\n\n${marker}`
  const [existing, ...extra] = await botComments(octokit, context, issueNumber)
  if (existing === undefined) {
    await createComment(octokit, context, issueNumber, body)
    return
  }
  if (existing.body !== body) {
    try {
      await octokit.issues.updateComment({ ...context.repo, comment_id: existing.id, body })
    }
    catch (e) {
      throw new Error(`could not update comment ${existing.id}: ${e}`)
    }
  }
  await deleteEach(octokit, context, extra)
}

async function deleteComments(octokit: Octokit, context: Context, issueNumber: number): Promise<void> {
  await deleteEach(octokit, context, await botComments(octokit, context, issueNumber))
}

async function deleteEach(octokit: Octokit, context: Context, comments: IssueComment[]): Promise<void> {
  for (const comment of comments) {
    try {
      await octokit.issues.deleteComment({ ...context.repo, comment_id: comment.id })
    }
    catch (e) {
      throw new Error(`could not delete comment ${comment.id}: ${e}`)
    }
  }
}

function isForbidden(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && error.status === 403
}
