import { Logs } from "@ubiquity-os/ubiquity-os-logger";
import { describe, expect, it, mock } from "bun:test";
import { issueMatching, issueMatchingForUsers, issueMatchingWithComment } from "../src/handlers/issue-matching";
import { runPlugin } from "../src/plugin";
import type { Context } from "../src/types/index";

const REPO_OWNER = "ubiquity-os-marketplace";
const REPO_NAME = "command-config";
const ISSUES_OPENED_EVENT = "issues.opened" as const;
const ISSUES_LABELED_EVENT = "issues.labeled" as const;
const CURRENT_ISSUE_URL = "https://github.com/ubiquity-os-marketplace/command-config/issues/16";
const CURRENT_ISSUE_TITLE = "Preserve comments in configuration updates";
const MATCHED_REPO_NAME = "text-conversation-rewards";
const MATCHED_ISSUE_TITLE = "Reward formatting check";
const MATCHED_ISSUE_URL = "https://github.com/ubiquity-os-marketplace/text-conversation-rewards/issues/46";
const CONTRIBUTOR_URL = "https://github.com/contributor";
const REVIEWER_URL = "https://github.com/reviewer";
const CREATED_AT_ISO = "2025-07-23T08:43:10.000Z";
const INITIAL_LABEL_AT_ISO = "2025-07-23T08:43:12.000Z";
const LATER_LABEL_AT_ISO = "2025-07-23T08:44:00.000Z";
const MATCH_HEADER = ">[!NOTE]\n>The following contributors may be suitable for this task:";

interface StoredComment {
  id: number;
  body: string;
}

function createMatchingContext(options: {
  eventName?: "issues.opened" | "issues.labeled";
  issueBody?: string | null;
  createdAt?: string;
  updatedAt?: string;
  similarIssues: Array<{ id: string; issue_id: string; similarity: number }>;
  graphqlImpl: (query: string, vars: { issueNodeId: string }) => Promise<unknown>;
  commentsStore?: StoredComment[];
  createCommentDelayMs?: number;
  onBeforeCreateComment?: (commentsStore: StoredComment[]) => void;
  onAfterCreateComment?: (commentsStore: StoredComment[], created: StoredComment) => void;
}): {
  context: Context<"issues.opened" | "issues.labeled">;
  commentsStore: StoredComment[];
  graphqlMock: ReturnType<typeof mock>;
  findSimilarMock: ReturnType<typeof mock>;
  createCommentMock: ReturnType<typeof mock>;
  updateCommentMock: ReturnType<typeof mock>;
  deleteCommentMock: ReturnType<typeof mock>;
} {
  const commentsStore = options.commentsStore ?? [];
  let nextCommentId = commentsStore.reduce((maxId, item) => Math.max(maxId, item.id), 0) + 1;

  const graphqlMock = mock(options.graphqlImpl);
  const findSimilarMock = mock(async () => [...options.similarIssues]);
  const createCommentMock = mock(async (params: { body: string }) => {
    if (options.createCommentDelayMs) {
      await new Promise((resolve) => setTimeout(resolve, options.createCommentDelayMs));
    } else {
      await Promise.resolve();
    }
    if (options.onBeforeCreateComment) {
      options.onBeforeCreateComment(commentsStore);
      nextCommentId = commentsStore.reduce((maxId, item) => Math.max(maxId, item.id), 0) + 1;
    }
    const created: StoredComment = { id: nextCommentId++, body: params.body };
    commentsStore.push(created);
    if (options.onAfterCreateComment) {
      options.onAfterCreateComment(commentsStore, created);
      nextCommentId = commentsStore.reduce((maxId, item) => Math.max(maxId, item.id), 0) + 1;
    }
    return { data: created };
  });
  const updateCommentMock = mock(async (params: { comment_id: number; body: string }) => {
    const found = commentsStore.find((item) => item.id === params.comment_id);
    if (found) {
      found.body = params.body;
    }
    return { data: found };
  });
  const deleteCommentMock = mock(async (params: { comment_id: number }) => {
    const idx = commentsStore.findIndex((item) => item.id === params.comment_id);
    if (idx === -1) {
      const notFoundError = new Error("Not Found") as Error & { status?: number };
      notFoundError.status = 404;
      throw notFoundError;
    }
    commentsStore.splice(idx, 1);
    return {};
  });
  const listCommentsMock = mock(async () => ({ data: [...commentsStore] }));

  const context = {
    eventName: options.eventName ?? ISSUES_OPENED_EVENT,
    command: null,
    authToken: "",
    commentHandler: {} as Context<"issues.opened">["commentHandler"],
    payload: {
      issue: {
        node_id: "I_target_16",
        number: 16,
        html_url: CURRENT_ISSUE_URL,
        title: CURRENT_ISSUE_TITLE,
        body: options.issueBody !== undefined ? options.issueBody : "Keep documentation comments intact when updating YAML plugin settings.",
        ...(options.createdAt && { created_at: options.createdAt }),
        ...(options.updatedAt && { updated_at: options.updatedAt }),
        user: { id: 1, login: "0x4007", type: "User" },
      },
      repository: {
        name: REPO_NAME,
        owner: { login: REPO_OWNER },
        private: false,
      },
    } as unknown as Context<"issues.opened">["payload"],
    config: {
      dedupeWarningThreshold: 0.75,
      dedupeMatchThreshold: 0.95,
      jobMatchingThreshold: 0.7,
      annotateThreshold: 0.65,
      alwaysRecommend: 0,
      demoFlag: false,
    },
    logger: new Logs("fatal") as unknown as Context<"issues.opened">["logger"],
    env: {
      DATABASE_URL: "postgres://db.example/text-vector-embeddings",
      EMBEDDINGS_QUEUE_ENABLED: "false",
    } as Context<"issues.opened">["env"],
    octokit: {
      graphql: graphqlMock,
      paginate: mock(async () => [...commentsStore]),
      rest: {
        issues: {
          listComments: listCommentsMock,
          createComment: createCommentMock,
          updateComment: updateCommentMock,
          deleteComment: deleteCommentMock,
        },
      },
    } as unknown as Context<"issues.opened">["octokit"],
    adapters: {
      supabase: {
        issue: {
          createIssue: mock(async () => undefined),
          findSimilarIssuesToMatch: findSimilarMock,
        },
      },
      voyage: {},
      issueStore: {
        addIssue: mock(async () => undefined),
        hasData: mock(async () => false),
      },
      llm: {
        createCompletion: mock(async () => ""),
      },
      close: mock(async () => undefined),
    } as unknown as Context<"issues.opened">["adapters"],
  } as Context<"issues.opened" | "issues.labeled">;

  return {
    context,
    commentsStore,
    graphqlMock,
    findSimilarMock,
    createCommentMock,
    updateCommentMock,
    deleteCommentMock,
  };
}

describe("issue #108 similarity matching deduplication", () => {
  it("deduplicates repeated issue IDs, identical issue URLs, self-issue URLs, and duplicate assignee entries", async () => {
    const { context, graphqlMock, findSimilarMock } = createMatchingContext({
      issueBody: null,
      similarIssues: [
        { id: "1", issue_id: "I_46", similarity: 0.74 },
        { id: "2", issue_id: "I_46", similarity: 0.74 },
        { id: "3", issue_id: "I_46_mirror", similarity: 0.71 },
        { id: "4", issue_id: "I_self_redirect", similarity: 0.99 },
      ],
      graphqlImpl: async (query: string, vars: { issueNodeId: string }) => {
        void query;
        if (vars.issueNodeId === "I_self_redirect") {
          return {
            node: {
              title: CURRENT_ISSUE_TITLE,
              url: CURRENT_ISSUE_URL,
              state: "CLOSED",
              stateReason: "COMPLETED",
              closed: true,
              repository: { owner: { login: REPO_OWNER }, name: REPO_NAME },
              assignees: {
                nodes: [{ login: "selfAssignee", url: "https://github.com/selfAssignee" }],
              },
            },
          };
        }
        return {
          node: {
            title: MATCHED_ISSUE_TITLE,
            url: MATCHED_ISSUE_URL,
            state: "CLOSED",
            stateReason: "COMPLETED",
            closed: true,
            repository: { owner: { login: REPO_OWNER }, name: MATCHED_REPO_NAME },
            assignees: {
              nodes: [
                { login: "contributor", url: CONTRIBUTOR_URL },
                { login: "contributor", url: CONTRIBUTOR_URL },
                { login: "Contributor", url: CONTRIBUTOR_URL },
              ],
            },
          },
        };
      },
    });

    const result = await issueMatching(context);

    expect(result).not.toBeNull();
    expect(findSimilarMock).toHaveBeenCalledWith({
      markdown: CURRENT_ISSUE_TITLE,
      threshold: 0.7,
      currentId: "I_target_16",
      topK: undefined,
    });
    expect(graphqlMock).toHaveBeenCalledTimes(3);
    expect(result?.sortedContributors).toHaveLength(1);
    expect(result?.sortedContributors[0].login).toBe("contributor");
    expect(result?.sortedContributors[0].matches).toEqual([
      "> `74% Match` [ubiquity-os-marketplace/text-conversation-rewards#46](https://www.github.com/ubiquity-os-marketplace/text-conversation-rewards/issues/46)",
    ]);
  });

  it("skips initial creation-window issues.labeled events in runPlugin while running later label updates", async () => {
    const sharedComments: StoredComment[] = [];
    const similarIssues = [{ id: "1", issue_id: "I_46", similarity: 0.74 }];
    async function graphqlImpl(query: string, vars: { issueNodeId: string }) {
      void query;
      void vars;
      return {
        node: {
          title: MATCHED_ISSUE_TITLE,
          url: MATCHED_ISSUE_URL,
          state: "CLOSED",
          stateReason: "COMPLETED",
          closed: true,
          repository: { owner: { login: REPO_OWNER }, name: MATCHED_REPO_NAME },
          assignees: {
            nodes: [{ login: "contributor", url: CONTRIBUTOR_URL }],
          },
        },
      };
    }

    const openedRun = createMatchingContext({
      eventName: ISSUES_OPENED_EVENT,
      createdAt: CREATED_AT_ISO,
      updatedAt: CREATED_AT_ISO,
      similarIssues,
      graphqlImpl,
      commentsStore: sharedComments,
    });
    const initialLabeledRun = createMatchingContext({
      eventName: ISSUES_LABELED_EVENT,
      createdAt: CREATED_AT_ISO,
      updatedAt: INITIAL_LABEL_AT_ISO,
      similarIssues,
      graphqlImpl,
      commentsStore: sharedComments,
    });
    const laterLabeledRun = createMatchingContext({
      eventName: ISSUES_LABELED_EVENT,
      createdAt: CREATED_AT_ISO,
      updatedAt: LATER_LABEL_AT_ISO,
      similarIssues,
      graphqlImpl: async () => ({
        node: {
          title: MATCHED_ISSUE_TITLE,
          url: MATCHED_ISSUE_URL,
          state: "CLOSED",
          stateReason: "COMPLETED",
          closed: true,
          repository: { owner: { login: REPO_OWNER }, name: MATCHED_REPO_NAME },
          assignees: {
            nodes: [{ login: "reviewer", url: REVIEWER_URL }],
          },
        },
      }),
      commentsStore: sharedComments,
    });

    await Promise.all([runPlugin(openedRun.context), runPlugin(initialLabeledRun.context)]);

    expect(initialLabeledRun.findSimilarMock).not.toHaveBeenCalled();
    expect(initialLabeledRun.createCommentMock).not.toHaveBeenCalled();
    expect(sharedComments).toHaveLength(1);
    expect(sharedComments[0].body).toContain("contributor");

    await runPlugin(laterLabeledRun.context);

    expect(laterLabeledRun.findSimilarMock).toHaveBeenCalledTimes(1);
    expect(laterLabeledRun.createCommentMock).not.toHaveBeenCalled();
    expect(sharedComments).toHaveLength(1);
    expect(sharedComments[0].body).toContain("reviewer");
  });

  it("posts a single recommendation comment when issues.opened and issues.labeled run concurrently", async () => {
    const sharedComments: StoredComment[] = [];
    const similarIssues = [{ id: "1", issue_id: "I_46", similarity: 0.74 }];
    async function graphqlImpl(query: string, vars: { issueNodeId: string }) {
      void query;
      void vars;
      await new Promise((resolve) => setTimeout(resolve, 15));
      return {
        node: {
          title: MATCHED_ISSUE_TITLE,
          url: MATCHED_ISSUE_URL,
          state: "CLOSED",
          stateReason: "COMPLETED",
          closed: true,
          repository: { owner: { login: REPO_OWNER }, name: MATCHED_REPO_NAME },
          assignees: {
            nodes: [{ login: "contributor", url: CONTRIBUTOR_URL }],
          },
        },
      };
    }

    const openedRun = createMatchingContext({
      eventName: ISSUES_OPENED_EVENT,
      similarIssues,
      graphqlImpl,
      commentsStore: sharedComments,
      createCommentDelayMs: 20,
    });
    const labeledRun = createMatchingContext({
      eventName: ISSUES_LABELED_EVENT,
      similarIssues,
      graphqlImpl,
      commentsStore: sharedComments,
      createCommentDelayMs: 20,
    });

    await Promise.all([issueMatchingWithComment(openedRun.context), issueMatchingWithComment(labeledRun.context)]);

    const recommendationComments = sharedComments.filter((item) => item.body.includes(MATCH_HEADER));
    expect(recommendationComments).toHaveLength(1);
  });

  it("removes duplicate pre-existing and cross-worker recommendation comments", async () => {
    const preExistingComments: StoredComment[] = [
      { id: 10, body: `${MATCH_HEADER}\n>### [oldUser](https://www.github.com/oldUser)` },
      { id: 11, body: `${MATCH_HEADER}\n>### [duplicateUser](https://www.github.com/duplicateUser)` },
    ];
    const similarIssues = [{ id: "1", issue_id: "I_46", similarity: 0.74 }];
    async function graphqlImpl(query: string, vars: { issueNodeId: string }) {
      void query;
      void vars;
      return {
        node: {
          title: MATCHED_ISSUE_TITLE,
          url: MATCHED_ISSUE_URL,
          state: "CLOSED",
          stateReason: "COMPLETED",
          closed: true,
          repository: { owner: { login: REPO_OWNER }, name: MATCHED_REPO_NAME },
          assignees: {
            nodes: [{ login: "reviewer", url: "https://github.com/reviewer" }],
          },
        },
      };
    }

    const cleanupRun = createMatchingContext({
      similarIssues,
      graphqlImpl,
      commentsStore: preExistingComments,
    });

    await issueMatchingWithComment(cleanupRun.context);

    expect(preExistingComments).toHaveLength(1);
    expect(preExistingComments[0].id).toBe(10);
    expect(preExistingComments[0].body).toContain("reviewer");
    expect(cleanupRun.deleteCommentMock).toHaveBeenCalledWith({
      owner: REPO_OWNER,
      repo: REPO_NAME,
      comment_id: 11,
    });

    const raceComments: StoredComment[] = [];
    const crossWorkerRun = createMatchingContext({
      similarIssues,
      graphqlImpl,
      commentsStore: raceComments,
      onBeforeCreateComment: (store) => {
        store.push({ id: 50, body: `${MATCH_HEADER}\n>### [staleUser](https://www.github.com/staleUser)` });
      },
    });

    await issueMatchingWithComment(crossWorkerRun.context);

    expect(raceComments).toHaveLength(1);
    expect(raceComments[0].id).toBe(50);
    expect(raceComments[0].body).toContain("reviewer");

    const canonicalCreatorComments: StoredComment[] = [];
    const canonicalCreatorRun = createMatchingContext({
      similarIssues,
      graphqlImpl,
      commentsStore: canonicalCreatorComments,
      onAfterCreateComment: (store) => {
        store.push({ id: 99, body: `${MATCH_HEADER}\n>### [duplicateFromSecondWorker](https://www.github.com/duplicateFromSecondWorker)` });
      },
    });

    await issueMatchingWithComment(canonicalCreatorRun.context);

    expect(canonicalCreatorComments).toHaveLength(1);
    expect(canonicalCreatorComments[0].id).toBe(1);
  });

  it("deletes all duplicate recommendation comments when matches drop to zero and deduplicates case-variant user queries", async () => {
    const staleComments: StoredComment[] = [
      { id: 21, body: `${MATCH_HEADER}\n>### [alice](https://www.github.com/alice)` },
      { id: 22, body: `${MATCH_HEADER}\n>### [bob](https://www.github.com/bob)` },
    ];
    const emptyMatchRun = createMatchingContext({
      similarIssues: [{ id: "1", issue_id: "I_open", similarity: 0.85 }],
      graphqlImpl: async (query: string, vars: { issueNodeId: string }) => {
        void query;
        void vars;
        return {
          node: {
            title: MATCHED_ISSUE_TITLE,
            url: MATCHED_ISSUE_URL,
            state: "OPEN",
            stateReason: null,
            closed: false,
            repository: { owner: { login: REPO_OWNER }, name: MATCHED_REPO_NAME },
            assignees: {
              nodes: [{ login: "contributor", url: CONTRIBUTOR_URL }],
            },
          },
        };
      },
      commentsStore: staleComments,
    });

    await issueMatchingWithComment(emptyMatchRun.context);
    expect(staleComments).toHaveLength(0);

    const userResult = await issueMatchingForUsers(emptyMatchRun.context, ["Contributor", "contributor", " CONTRIBUTOR "]);
    expect(userResult?.sortedContributors).toHaveLength(1);
    expect(userResult?.sortedContributors[0].login).toBe("Contributor");
    expect(userResult?.sortedContributors[0].matches).toHaveLength(1);

    const emptySimilarUserRun = createMatchingContext({
      similarIssues: [],
      graphqlImpl: async () => ({ node: null }),
    });
    const emptyUserResult = await issueMatchingForUsers(emptySimilarUserRun.context, ["Alice", "alice"]);
    expect(emptyUserResult?.sortedContributors).toHaveLength(1);
    expect(emptyUserResult?.sortedContributors[0].login).toBe("Alice");
    expect(emptyUserResult?.sortedContributors[0].matches).toEqual([]);
  });
});
