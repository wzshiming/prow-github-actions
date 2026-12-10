import type { Octokit } from '@octokit/rest'
import type { ProwConfig } from '../utils/config'
import type { Context } from '../utils/context'

import { platform } from '../platform'
import { checkCollaborator, checkOrgMember } from '../utils/auth'
import { createComment, isBotUser, normalizeLogin } from '../utils/comments'
import { loadProwConfig } from '../utils/config'
import { getCurrentLabels, labelIssue, removeLabels } from '../utils/labeling'
import { newOctokitFromInputs } from '../utils/octokit'

export interface DcoSettings {
  enabled: boolean
  skip_dco_check_for_members: boolean
  skip_dco_check_for_collaborators: boolean
  /** unset: the repository owner */
  trusted_org?: string
  trusted_apps: string[]
  contributing_path: string
}

/** the commit status context the check sets on the head commit */
export const dcoStatusContext = 'dco'
export const dcoYesLabel = 'dco-signoff: yes'
export const dcoNoLabel = 'dco-signoff: no'
export const defaultContributingPath = 'CONTRIBUTING.md'

/** GitHub lists at most this many commits of a pull request */
export const maxListedCommits = 250

// Prow's dco plugin: a trailer line, case-insensitive, anywhere in the message
const signedOffPattern = /^signed-off-by:/im

const marker = '<!-- prow-github-actions/dco -->'

const triggerActions = new Set(['opened', 'reopened', 'synchronize'])

export const permissionHint = 'grant `statuses: write` to the workflow'

/** one commit of a pull request, as the pull request commits endpoint lists it */
export interface PullCommit {
  sha: string
  commit: { message: string }
  author?: { login?: string, type?: string } | null
  parents?: { sha: string }[]
}

export interface DcoVerdict {
  /** the commits that need a sign-off and have none, oldest first */
  unsigned: PullCommit[]
  /** the pull request has more commits than GitHub lists, so the rest went unchecked */
  truncated: boolean
}

interface IssueComment {
  id: number
  body?: string | null
  user?: { login?: string, type?: string } | null
}

/**
 * dcoSettings resolves the `dco` configuration: off by default, nobody
 * trusted, the policy in `CONTRIBUTING.md`.
 *
 * @param config - the merged prow configuration
 */
export function dcoSettings(config: ProwConfig): DcoSettings {
  const raw = config.dco
  return {
    enabled: raw.enabled ?? false,
    skip_dco_check_for_members: raw.skip_dco_check_for_members ?? false,
    skip_dco_check_for_collaborators: raw.skip_dco_check_for_collaborators ?? false,
    trusted_org: raw.trusted_org,
    trusted_apps: raw.trusted_apps ?? [],
    contributing_path: raw.contributing_path ?? defaultContributingPath,
  }
}

/**
 * isSignedOff reports whether a commit message carries a `Signed-off-by:`
 * trailer, compared case-insensitively like Prow does.
 *
 * @param message - the full commit message
 */
export function isSignedOff(message: string): boolean {
  return signedOffPattern.test(message)
}

/**
 * dcoOnPullRequest is the `pull_request` / `pull_request_target` handler: on
 * `opened`, `reopened` and `synchronize` it checks the pull request's
 * commits when `dco.enabled` is set.
 *
 * @param context - the github context of the current action event
 */
export async function dcoOnPullRequest(context: Context = platform().context()): Promise<void> {
  const action: string | undefined = context.payload.action
  if (action === undefined || !triggerActions.has(action)) {
    platform().log.debug(`dco: skipping ${action} action`)
    return
  }

  const number: unknown = context.payload.pull_request?.number
  if (typeof number !== 'number') {
    throw new TypeError(`github context payload missing pull request number: ${JSON.stringify(context.payload)}`)
  }

  await checkDco(newOctokitFromInputs(), context, number)
}

/**
 * checkDcoCommand is the `/check-dco` comment command: anyone may re-run the
 * check on an open pull request.
 *
 * @param context - the github context of the current action event
 */
export async function checkDcoCommand(context: Context = platform().context()): Promise<void> {
  const issue = context.payload.issue
  if (issue?.pull_request === undefined) {
    platform().log.debug('dco: /check-dco only applies to pull requests')
    return
  }
  if (issue.state !== 'open') {
    platform().log.debug(`dco: #${issue.number} is not open, nothing to check`)
    return
  }

  await checkDco(newOctokitFromInputs(), context, issue.number)
}

/**
 * checkDco runs the DCO check on one pull request: it reads its commits,
 * sets the `dco` commit status on the head, swaps the `dco-signoff: yes` /
 * `dco-signoff: no` labels and keeps one comment listing the unsigned
 * commits while there are any. Nothing is read beyond the configuration
 * unless `dco.enabled` is set.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param number - the pull request number
 * @param options - how to run the check
 * @param options.onlyUnchecked - skip a head commit that already carries a `dco` status, as the sweep job does
 */
export async function checkDco(octokit: Octokit, context: Context, number: number, options: { onlyUnchecked?: boolean } = {}): Promise<void> {
  const settings = dcoSettings(await loadProwConfig(octokit, context))
  if (!settings.enabled) {
    platform().log.debug('dco: dco.enabled is false')
    return
  }

  let pull: { state: string, commits: number, head: { sha: string } }
  try {
    pull = (await octokit.pulls.get({ ...context.repo, pull_number: number })).data
  }
  catch (e) {
    throw new Error(`could not get pull request #${number}: ${e}`)
  }
  if (pull.state !== 'open') {
    platform().log.debug(`dco: #${number} is not open`)
    return
  }
  const sha = pull.head.sha

  if (options.onlyUnchecked === true && await hasDcoStatus(octokit, context, sha)) {
    platform().log.debug(`dco: ${sha.slice(0, 7)} of #${number} is already checked`)
    return
  }

  let commits: PullCommit[]
  try {
    commits = await octokit.paginate(octokit.pulls.listCommits, { ...context.repo, pull_number: number, per_page: 100 }) as PullCommit[]
  }
  catch (e) {
    throw new Error(`could not list the commits of #${number}: ${e}`)
  }

  const verdict = await evaluateDco(octokit, context, settings, commits, pull.commits)
  const passed = verdict.unsigned.length === 0 && !verdict.truncated
  const contributing = contributingUrl(context, settings.contributing_path)

  await setStatus(octokit, context, sha, passed, verdict, contributing)
  await swapLabels(octokit, context, number, passed)
  if (passed) {
    await deleteComments(octokit, context, number)
  }
  else {
    await upsertComment(octokit, context, number, failureComment(verdict, contributing))
  }

  platform().log.info(`dco: #${number} at ${sha.slice(0, 7)} ${passed ? 'passed' : `failed (${verdict.unsigned.length} unsigned commit${verdict.unsigned.length === 1 ? '' : 's'}${verdict.truncated ? ', more than 250 commits' : ''})`}`)
}

/**
 * evaluateDco lists the commits that need a sign-off and have none. Merge
 * commits are not checked; neither are commits authored by a `trusted_apps`
 * login, nor, when configured, by an organization member or a collaborator.
 *
 * @param octokit - a hydrated github client
 * @param context - the github context of the current action event
 * @param settings - the resolved `dco` configuration
 * @param commits - the commits GitHub listed
 * @param total - how many commits the pull request has
 */
export async function evaluateDco(octokit: Octokit, context: Context, settings: DcoSettings, commits: PullCommit[], total: number = commits.length): Promise<DcoVerdict> {
  const unsigned: PullCommit[] = []
  for (const commit of commits) {
    if ((commit.parents ?? []).length > 1 || isSignedOff(commit.commit.message)) {
      continue
    }
    if (await isTrustedAuthor(octokit, context, settings, commit.author?.login)) {
      platform().log.debug(`dco: ${commit.sha.slice(0, 7)} is by trusted ${commit.author?.login}`)
      continue
    }
    unsigned.push(commit)
  }

  return { unsigned, truncated: total > commits.length }
}

async function isTrustedAuthor(octokit: Octokit, context: Context, settings: DcoSettings, login: string | undefined): Promise<boolean> {
  // a commit whose author email is linked to no GitHub account has no login to trust
  if (login === undefined || login === '') {
    return false
  }
  if (settings.trusted_apps.some(app => normalizeLogin(app) === normalizeLogin(login))) {
    return true
  }
  if (settings.skip_dco_check_for_members && await isOrgMember(octokit, context, settings.trusted_org, login)) {
    return true
  }
  return settings.skip_dco_check_for_collaborators && await checkCollaborator(octokit, context, login)
}

async function isOrgMember(octokit: Octokit, context: Context, org: string | undefined, login: string): Promise<boolean> {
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
 * contributingUrl is where the status and the comment point for the
 * sign-off policy: `contributing_path` as given when it is a url, else that
 * path on the repository's default branch.
 *
 * @param context - the github context of the current action event
 * @param path - the resolved `dco.contributing_path`
 */
export function contributingUrl(context: Context, path: string): string {
  if (/^https?:\/\//i.test(path)) {
    return path
  }
  const branch: unknown = context.payload.repository?.default_branch
  const htmlUrl: unknown = context.payload.repository?.html_url
  const repoUrl = typeof htmlUrl === 'string' ? htmlUrl.replace(/\/$/, '') : `https://github.com/${context.repo.owner}/${context.repo.repo}`
  return `${repoUrl}/blob/${typeof branch === 'string' ? branch : 'HEAD'}/${path.replace(/^\/+/, '')}`
}

/**
 * failureComment explains a failed check: the unsigned commits and how to
 * sign them off.
 *
 * @param verdict - the failed verdict
 * @param contributing - the url of the sign-off policy
 */
export function failureComment(verdict: DcoVerdict, contributing: string): string {
  const lines = ['Thanks for your pull request. Before it can be merged, every commit needs a [Developer Certificate of Origin](https://developercertificate.org/) sign-off: a `Signed-off-by: Your Name <you@example.com>` line in its message.', '']

  if (verdict.unsigned.length > 0) {
    lines.push(`${verdict.unsigned.length === 1 ? 'This commit is' : 'These commits are'} missing a sign-off:`, '')
    for (const commit of verdict.unsigned) {
      lines.push(`- ${commit.sha.slice(0, 7)} ${firstLine(commit.commit.message)}`)
    }
    lines.push('')
  }
  if (verdict.truncated) {
    lines.push(`The pull request has more than ${maxListedCommits} commits, and GitHub lists only the first ${maxListedCommits}, so the rest cannot be checked. Squash the commits, or split the pull request.`, '')
  }

  lines.push(
    'To sign off the last commit, run `git commit --amend --signoff --no-edit`. To sign off every commit of the branch, run `git rebase --signoff <base branch>`. Then push with `git push --force-with-lease`.',
    '',
    `See [the contributing guide](${contributing}) for the sign-off policy. Comment \`/check-dco\` to run the check again.`,
  )
  return lines.join('\n')
}

function firstLine(message: string): string {
  // backticks would break out of the list item's plain text
  return (message.split('\n')[0] ?? '').replace(/`/g, '\'').slice(0, 100)
}

async function hasDcoStatus(octokit: Octokit, context: Context, sha: string): Promise<boolean> {
  try {
    const { data } = await octokit.repos.getCombinedStatusForRef({ ...context.repo, ref: sha, per_page: 100 })
    return data.statuses.some(status => status.context === dcoStatusContext)
  }
  catch (e) {
    throw new Error(`could not read the statuses of ${sha.slice(0, 7)}: ${e}`)
  }
}

async function setStatus(octokit: Octokit, context: Context, sha: string, passed: boolean, verdict: DcoVerdict, contributing: string): Promise<void> {
  let description = 'Commits are signed off'
  if (!passed) {
    description = verdict.unsigned.length > 0
      ? `${verdict.unsigned.length} commit${verdict.unsigned.length === 1 ? '' : 's'} missing Signed-off-by`
      : `More than ${maxListedCommits} commits: cannot check them all`
  }

  try {
    await octokit.repos.createCommitStatus({
      ...context.repo,
      sha,
      context: dcoStatusContext,
      state: passed ? 'success' : 'failure',
      description,
      target_url: contributing,
    })
  }
  catch (e) {
    if (isForbidden(e)) {
      throw new Error(`cannot set the ${dcoStatusContext} status: ${permissionHint}`)
    }
    throw new Error(`could not set the ${dcoStatusContext} status of ${sha.slice(0, 7)}: ${e}`)
  }
}

async function swapLabels(octokit: Octokit, context: Context, number: number, passed: boolean): Promise<void> {
  const [want, drop] = passed ? [dcoYesLabel, dcoNoLabel] : [dcoNoLabel, dcoYesLabel]
  const labels = (await getCurrentLabels(octokit, context, number)).map(label => label.toLowerCase())

  if (labels.includes(drop)) {
    await removeLabels(octokit, context, number, [drop])
  }
  if (!labels.includes(want)) {
    await labelIssue(octokit, context, number, [want])
  }
}

async function botComments(octokit: Octokit, context: Context, number: number): Promise<IssueComment[]> {
  let comments: IssueComment[]
  try {
    comments = await octokit.paginate(octokit.issues.listComments, { ...context.repo, issue_number: number, per_page: 100 })
  }
  catch (e) {
    throw new Error(`could not list comments: ${e}`)
  }
  return comments.filter(comment => isBotUser(comment.user) && (comment.body ?? '').includes(marker))
}

// one comment per pull request, kept current: a new push that leaves other commits unsigned edits it
async function upsertComment(octokit: Octokit, context: Context, number: number, message: string): Promise<void> {
  const body = `${message}\n\n${marker}`
  const [existing, ...extra] = await botComments(octokit, context, number)
  if (existing === undefined) {
    await createComment(octokit, context, number, body)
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

async function deleteComments(octokit: Octokit, context: Context, number: number): Promise<void> {
  await deleteEach(octokit, context, await botComments(octokit, context, number))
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
