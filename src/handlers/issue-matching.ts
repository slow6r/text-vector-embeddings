import { IssueSimilaritySearchResult } from "../adapters/supabase/helpers/issues";
import { Context } from "../types/index";

export interface IssueGraphqlResponse {
  node: {
    title: string;
    url: string;
    state: string;
    stateReason: string;
    closed: boolean;
    repository: {
      owner: {
        login: string;
      };
      name: string;
    };
    assignees: {
      nodes: Array<{
        login: string;
        url: string;
      }>;
    };
  };
  similarity: number;
}

type IssueNodeResponse = IssueGraphqlResponse | { node: null };

type IssueCommentSummary = {
  id: number;
  body?: string | null;
};

const RECOMMENDATION_COMMENT_MARKER = ">[!NOTE]\n>The following contributors may be suitable for this task:";
const inFlightIssueMatching = new Map<string, Promise<void>>();

function hasIssueNode(response: IssueNodeResponse): response is IssueGraphqlResponse {
  return response.node !== null;
}

function isRecommendationComment(comment: IssueCommentSummary): boolean {
  return Boolean(comment.body && comment.body.includes(RECOMMENDATION_COMMENT_MARKER));
}

function normalizeIssueLink(url: string): string {
  return url.replace(/https?:\/\/(?:www\.)?github\.com/, "https://www.github.com").replace(/\/+$/, "");
}

function deduplicateSimilarIssues(similarIssues: IssueSimilaritySearchResult[]): IssueSimilaritySearchResult[] {
  const sorted = [...similarIssues].sort((a, b) => b.similarity - a.similarity);
  const seenIssueIds = new Set<string>();
  return sorted.filter((item) => {
    if (seenIssueIds.has(item.issue_id)) {
      return false;
    }
    seenIssueIds.add(item.issue_id);
    return true;
  });
}

async function listRecommendationComments(context: Context<"issues.opened" | "issues.edited" | "issues.labeled">): Promise<IssueCommentSummary[]> {
  const { octokit, payload } = context;
  const listIssues = (await octokit.paginate(octokit.rest.issues.listComments, {
    owner: payload.repository.owner.login,
    repo: payload.repository.name,
    issue_number: payload.issue.number,
  })) as IssueCommentSummary[];
  return listIssues.filter(isRecommendationComment).sort((a, b) => a.id - b.id);
}

async function deleteCommentIfPresent(context: Context<"issues.opened" | "issues.edited" | "issues.labeled">, commentId: number): Promise<void> {
  const { octokit, payload } = context;
  try {
    await octokit.rest.issues.deleteComment({
      owner: payload.repository.owner.login,
      repo: payload.repository.name,
      comment_id: commentId,
    });
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status !== 404) {
      throw error;
    }
  }
}

async function updateCommentIfPresent(context: Context<"issues.opened" | "issues.edited" | "issues.labeled">, commentId: number, body: string): Promise<void> {
  const { octokit, payload } = context;
  try {
    await octokit.rest.issues.updateComment({
      owner: payload.repository.owner.login,
      repo: payload.repository.name,
      comment_id: commentId,
      body,
    });
  } catch (error) {
    const status = (error as { status?: number } | null)?.status;
    if (status !== 404) {
      throw error;
    }
  }
}

async function reconcileCreatedComment(
  context: Context<"issues.opened" | "issues.edited" | "issues.labeled">,
  createdCommentId: number,
  commentBody: string
): Promise<void> {
  const currentComments = await listRecommendationComments(context);
  if (currentComments.length <= 1) {
    return;
  }
  const [canonicalComment, ...duplicateComments] = currentComments;
  for (const duplicateComment of duplicateComments) {
    await deleteCommentIfPresent(context, duplicateComment.id);
  }
  if (canonicalComment.id !== createdCommentId && canonicalComment.body !== commentBody) {
    await updateCommentIfPresent(context, canonicalComment.id, commentBody);
  }
}

async function runIssueMatchingWithComment(context: Context<"issues.opened" | "issues.edited" | "issues.labeled">): Promise<void> {
  const { logger, payload } = context;
  const result = await issueMatching(context);

  if (!result) {
    return;
  }

  const { matchResultArray, sortedContributors } = result;
  const existingComments = await listRecommendationComments(context);

  if (matchResultArray.size === 0) {
    for (const existingComment of existingComments) {
      await deleteCommentIfPresent(context, existingComment.id);
    }
    logger.debug("No suitable contributors found");
    return;
  }

  const numToShow = context.config.alwaysRecommend || 3;
  const limitedContributors = new Map(sortedContributors.slice(0, numToShow).map(({ login, matches }) => [login, matches]));
  const comment = commentBuilder(limitedContributors);

  logger.debug("Comment to be added", { comment });

  if (existingComments.length > 0) {
    const [primaryComment, ...duplicateComments] = existingComments;
    if (primaryComment.body !== comment) {
      await updateCommentIfPresent(context, primaryComment.id, comment);
    }
    for (const duplicateComment of duplicateComments) {
      await deleteCommentIfPresent(context, duplicateComment.id);
    }
    return;
  }

  const createdResponse = (await context.octokit.rest.issues.createComment({
    owner: payload.repository.owner.login,
    repo: payload.repository.name,
    issue_number: payload.issue.number,
    body: comment,
  })) as { data?: { id?: number } } | undefined;
  const createdCommentId = createdResponse?.data?.id;
  if (typeof createdCommentId === "number") {
    await reconcileCreatedComment(context, createdCommentId, comment);
  }
}

export async function issueMatchingWithComment(context: Context<"issues.opened" | "issues.edited" | "issues.labeled">) {
  const { payload } = context;
  const issueKey = `${payload.repository.owner.login.toLowerCase()}/${payload.repository.name.toLowerCase()}#${payload.issue.number}`;
  const previousRun = inFlightIssueMatching.get(issueKey) ?? Promise.resolve();
  const currentRun = previousRun.catch(() => undefined).then(() => runIssueMatchingWithComment(context));
  inFlightIssueMatching.set(issueKey, currentRun);
  try {
    await currentRun;
  } finally {
    if (inFlightIssueMatching.get(issueKey) === currentRun) {
      inFlightIssueMatching.delete(issueKey);
    }
  }
}

type IssueMatchingEvents = "issues.opened" | "issues.edited" | "issues.labeled" | "issue_comment.created";

/**
 * Checks if the current issue is a duplicate of an existing issue.
 * If a similar completed issue is found, it will add a comment to the issue with the assignee(s) of the similar issue.
 * @param context The context object
 **/
export async function issueMatching(context: Context<IssueMatchingEvents>) {
  return issueMatchingInternal(context, {});
}

function deduplicateRequestedUsers(users: string[]): string[] {
  const seenLower = new Set<string>();
  const uniqueUsers: string[] = [];
  for (const rawUser of users) {
    const trimmed = rawUser.trim();
    if (!trimmed) {
      continue;
    }
    const lower = trimmed.toLowerCase();
    if (seenLower.has(lower)) {
      continue;
    }
    seenLower.add(lower);
    uniqueUsers.push(trimmed);
  }
  return uniqueUsers;
}

export async function issueMatchingForUsers(context: Context<IssueMatchingEvents>, users: string[]) {
  const uniqueUsers = deduplicateRequestedUsers(users);
  return issueMatchingInternal(context, {
    allowedLogins: new Set(uniqueUsers),
    ensureLogins: uniqueUsers,
    forceThresholdZero: true,
    topK: 50,
    includeNonCompleted: true,
  });
}

type IssueMatchingInternalOptions = {
  allowedLogins?: Set<string>;
  ensureLogins?: string[];
  forceThresholdZero?: boolean;
  topK?: number;
  includeNonCompleted?: boolean;
};

function deduplicateFetchedIssues(issueList: PromiseSettledResult<IssueGraphqlResponse | null>[], currentIssueUrl?: string | null): IssueGraphqlResponse[] {
  const seenIssueLinks = new Set<string>();
  if (currentIssueUrl) {
    seenIssueLinks.add(normalizeIssueLink(currentIssueUrl));
  }
  const uniqueIssues: IssueGraphqlResponse[] = [];
  for (const issuePromise of issueList) {
    if (!issuePromise || issuePromise.status === "rejected" || !issuePromise.value) {
      continue;
    }
    const issueLink = normalizeIssueLink(issuePromise.value.node.url);
    if (seenIssueLinks.has(issueLink)) {
      continue;
    }
    seenIssueLinks.add(issueLink);
    uniqueIssues.push(issuePromise.value);
  }
  return uniqueIssues;
}

function populateContributorMatches(issues: IssueGraphqlResponse[], options: IssueMatchingInternalOptions, matchResultArray: Map<string, Array<string>>): void {
  const allowedLoginsLower = options.allowedLogins ? new Set(Array.from(options.allowedLogins, (login) => login.toLowerCase())) : null;
  const canonicalLoginByLower = new Map<string, string>();
  if (options.ensureLogins) {
    for (const login of options.ensureLogins) {
      canonicalLoginByLower.set(login.toLowerCase(), login);
    }
  }
  const seenIssuesByContributor = new Map<string, Set<string>>();

  for (const issue of issues) {
    const hasAssignees = issue.node.assignees.nodes.length > 0;
    const isCompletedWithAssignees = issue.node.closed && issue.node.stateReason === "COMPLETED" && hasAssignees;
    const isEligible = options.includeNonCompleted ? hasAssignees : isCompletedWithAssignees;
    if (!isEligible) {
      continue;
    }

    const issueLink = normalizeIssueLink(issue.node.url);
    const issueNumber = issueLink.split("/").pop();
    const similarityPercentage = Math.round(issue.similarity * 100);
    const matchLine = `> \`${similarityPercentage}% Match\` [${issue.node.repository.owner.login}/${issue.node.repository.name}#${issueNumber}](${issueLink})`;

    for (const assignee of issue.node.assignees.nodes) {
      const lowerLogin = assignee.login.toLowerCase();
      if (allowedLoginsLower && !allowedLoginsLower.has(lowerLogin)) {
        continue;
      }
      const canonicalLogin = canonicalLoginByLower.get(lowerLogin) ?? assignee.login;
      canonicalLoginByLower.set(lowerLogin, canonicalLogin);

      let seenLinks = seenIssuesByContributor.get(lowerLogin);
      if (!seenLinks) {
        seenLinks = new Set<string>();
        seenIssuesByContributor.set(lowerLogin, seenLinks);
      }
      if (seenLinks.has(issueLink)) {
        continue;
      }
      seenLinks.add(issueLink);

      const existingMatches = matchResultArray.get(canonicalLogin);
      if (existingMatches) {
        existingMatches.push(matchLine);
      } else {
        matchResultArray.set(canonicalLogin, [matchLine]);
      }
    }
  }

  if (options.ensureLogins) {
    for (const login of options.ensureLogins) {
      const canonicalLogin = canonicalLoginByLower.get(login.toLowerCase()) ?? login;
      if (!matchResultArray.has(canonicalLogin)) {
        matchResultArray.set(canonicalLogin, []);
      }
    }
  }
}

async function issueMatchingInternal(context: Context<IssueMatchingEvents>, options: IssueMatchingInternalOptions) {
  const {
    logger,
    adapters: { supabase },
    payload,
  } = context;
  const issue = payload.issue;
  const authorType = issue.user?.type;
  const isHumanAuthor = authorType === "User";
  if (!isHumanAuthor) {
    logger.debug("Skipping issue matching for non-human author.", {
      author: issue.user?.login,
      type: authorType,
      issue: issue.number,
    });
    return null;
  }
  const issueContent = `${issue.body ?? ""}${issue.title}`;
  const matchResultArray: Map<string, Array<string>> = new Map();

  // If alwaysRecommend is enabled, use a lower threshold to ensure we get enough recommendations
  const threshold =
    options.forceThresholdZero || (context.config.alwaysRecommend && context.config.alwaysRecommend > 0) ? 0 : context.config.jobMatchingThreshold;

  const similarIssues = await supabase.issue.findSimilarIssuesToMatch({
    markdown: issueContent,
    threshold: threshold,
    currentId: issue.node_id,
    topK: options.topK,
  });

  if (similarIssues && similarIssues.length > 0) {
    const uniqueSimilarIssues = deduplicateSimilarIssues(similarIssues);
    const fetchPromises = uniqueSimilarIssues.map(async (issue: IssueSimilaritySearchResult) => {
      try {
        const issueObject: IssueNodeResponse = await context.octokit.graphql(
          /* GraphQL */
          `
            query ($issueNodeId: ID!) {
              node(id: $issueNodeId) {
                ... on Issue {
                  title
                  url
                  state
                  repository {
                    name
                    owner {
                      login
                    }
                  }
                  stateReason
                  closed
                  assignees(first: 10) {
                    nodes {
                      login
                      url
                    }
                  }
                }
              }
            }
          `,
          { issueNodeId: issue.issue_id }
        );
        if (!hasIssueNode(issueObject)) {
          context.logger.warn("Skipping non-issue node in recommendations.", { issueNodeId: issue.issue_id });
          return null;
        }
        issueObject.similarity = issue.similarity;
        return issueObject;
      } catch (error) {
        context.logger.error(`Failed to fetch issue ${issue.issue_id}: ${error}`, { issue });
        return null;
      }
    });
    const issueList = await Promise.allSettled(fetchPromises);

    logger.debug("Fetched similar issues", { issueList });
    const uniqueFetchedIssues = deduplicateFetchedIssues(issueList, issue.html_url);
    populateContributorMatches(uniqueFetchedIssues, options, matchResultArray);

    logger.debug("Matched issues", { matchResultArray, length: matchResultArray.size });

    // Convert Map to array and sort by highest similarity
    const sortedContributors = Array.from(matchResultArray.entries())
      .map(([login, matches]) => ({
        login,
        matches,
        maxSimilarity: matches.length ? Math.max(...matches.map((match) => parseInt(match.match(/`(\d+)% Match`/)?.[1] || "0"))) : 0,
      }))
      .sort((a, b) => b.maxSimilarity - a.maxSimilarity);

    logger.debug("Sorted contributors", { sortedContributors });
    return { matchResultArray, similarIssues: uniqueSimilarIssues, sortedContributors };
  }

  if (options.ensureLogins && options.ensureLogins.length > 0) {
    for (const login of options.ensureLogins) {
      if (!matchResultArray.has(login)) {
        matchResultArray.set(login, []);
      }
    }
    const sortedContributors = Array.from(matchResultArray.entries())
      .map(([login, matches]) => ({
        login,
        matches,
        maxSimilarity: 0,
      }))
      .sort((a, b) => b.maxSimilarity - a.maxSimilarity);
    return { matchResultArray, similarIssues: [], sortedContributors };
  }

  logger.info(`Exiting issueMatching handler!`, { similarIssues: similarIssues || "No similar issues found" });

  return null;
}

/**
 * Builds the comment to be added to the issue
 * @param matchResultArray The array of issues to be matched
 * @returns The comment to be added to the issue
 */
function commentBuilder(matchResultArray: Map<string, Array<string>>): string {
  const commentLines: string[] = [">[!NOTE]", ">The following contributors may be suitable for this task:"];
  matchResultArray.forEach((issues: Array<string>, assignee: string) => {
    commentLines.push(`>### [${assignee}](https://www.github.com/${assignee})`);
    issues.forEach((issue: string) => {
      commentLines.push(issue);
    });
  });
  return commentLines.join("\n");
}
