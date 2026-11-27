import { Logs } from "@ubiquity-os/ubiquity-os-logger";
import { describe, expect, it, mock } from "bun:test";
import { commentChecker } from "../src/handlers/annotate";
import { issueDedupe } from "../src/handlers/issue-deduplication";
import type { Comment } from "../src/types/comment";
import type { Context } from "../src/types/index";

const REPO_OWNER = "ubiquity";
const REPO_NAME = "business-development";
const DEDUPE_SENTENCE = "Compensation simulation parameters should follow the updated base multiplier.";
const DEDUPE_ISSUE_TITLE = "issue-creator-multiplier formula";
const DEDUPE_ISSUE_URL = "https://github.com/ubiquity/business-development/issues/583";
const LEGACY_HASHED_ISSUE_PATH = "/issues/583#583";
const USER_FOOTNOTE_DEF = "[^1]: https://docs.github.com/en/get-started/writing-on-github";
const ANNOTATE_SENTENCE = "Refactor base pay multiplier compensation simulations.";

function createIssueContext(options: {
  body: string;
  similarIssues: Array<{ issue_id: string; similarity: number }>;
  graphqlNode: {
    title: string;
    url: string;
    number: number;
    body: string;
    repository: { name: string; owner: { login: string } };
  };
  updateIssue: ReturnType<typeof mock>;
}): Context<"issues.opened"> {
  return {
    eventName: "issues.opened",
    command: null,
    authToken: "",
    commentHandler: {} as Context<"issues.opened">["commentHandler"],
    payload: {
      issue: {
        node_id: "I_current",
        number: 154,
        title: "Base Pay Shift Follow-up",
        body: options.body,
        state: "open",
        state_reason: null,
        user: { id: 1, login: "author", type: "User" },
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
      jobMatchingThreshold: 0.75,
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
      graphql: mock(async () => ({ node: options.graphqlNode })),
      rest: {
        issues: {
          update: options.updateIssue,
        },
      },
    } as unknown as Context<"issues.opened">["octokit"],
    adapters: {
      supabase: {
        issue: {
          findSimilarIssues: mock(async () => options.similarIssues),
        },
      },
      llm: {
        createCompletion: mock(async () => ""),
      },
    } as unknown as Context<"issues.opened">["adapters"],
  };
}

describe("issue #93 deduplication and annotation issue URLs", () => {
  it("omits invalid #<number> hash from warning duplicate footnote links", async () => {
    const updateCalls: Array<{ body?: string }> = [];
    const updateIssue = mock(async (params: { body?: string }) => {
      updateCalls.push(params);
    });
    const context = createIssueContext({
      body: DEDUPE_SENTENCE,
      similarIssues: [{ issue_id: "I_sim_583", similarity: 0.82 }],
      graphqlNode: {
        title: DEDUPE_ISSUE_TITLE,
        url: DEDUPE_ISSUE_URL,
        number: 583,
        body: DEDUPE_SENTENCE,
        repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
      },
      updateIssue,
    });

    await issueDedupe(context);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].body).toContain(
      "[^01^]: ⚠ 82% possible duplicate - [issue-creator-multiplier formula](https://www.github.com/ubiquity/business-development/issues/583)"
    );
    expect(updateCalls[0].body).not.toContain(LEGACY_HASHED_ISSUE_PATH);
  });

  it("omits invalid #<number> hash from match caution links and replaces legacy hashed footnotes", async () => {
    const updateCalls: Array<{ body?: string; state?: string }> = [];
    const updateIssue = mock(async (params: { body?: string; state?: string }) => {
      updateCalls.push(params);
    });
    const legacyBody =
      `${DEDUPE_SENTENCE} [^01^]\n\n` +
      "[^01^]: ⚠ 82% possible duplicate - [issue-creator-multiplier formula](https://www.github.com/ubiquity/business-development/issues/583#583)\n";
    const context = createIssueContext({
      body: legacyBody,
      similarIssues: [{ issue_id: "I_sim_583", similarity: 0.97 }],
      graphqlNode: {
        title: DEDUPE_ISSUE_TITLE,
        url: DEDUPE_ISSUE_URL,
        number: 583,
        body: DEDUPE_SENTENCE,
        repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
      },
      updateIssue,
    });

    await issueDedupe(context);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].state).toBe("closed");
    expect(updateCalls[0].body).toContain("> - [issue-creator-multiplier formula](https://www.github.com/ubiquity/business-development/issues/583)\n");
    expect(updateCalls[0].body).not.toContain(LEGACY_HASHED_ISSUE_PATH);
  });

  it("replaces legacy hashed warning footnotes without stripping user-authored standard footnotes", async () => {
    const updateCalls: Array<{ body?: string }> = [];
    const updateIssue = mock(async (params: { body?: string }) => {
      updateCalls.push(params);
    });
    const mixedBody =
      `${DEDUPE_SENTENCE} [^1] [^01^]\n\n${USER_FOOTNOTE_DEF}\n\n` +
      "[^01^]: ⚠ 77% possible duplicate - [Legacy issue](https://www.github.com/ubiquity/business-development/issues/583#583)\n";
    const context = createIssueContext({
      body: mixedBody,
      similarIssues: [{ issue_id: "I_sim_583", similarity: 0.82 }],
      graphqlNode: {
        title: DEDUPE_ISSUE_TITLE,
        url: DEDUPE_ISSUE_URL,
        number: 583,
        body: DEDUPE_SENTENCE,
        repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
      },
      updateIssue,
    });

    await issueDedupe(context);

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0].body).toContain("[^1]");
    expect(updateCalls[0].body).toContain(USER_FOOTNOTE_DEF);
    expect(updateCalls[0].body).toContain(
      "[^01^]: ⚠ 82% possible duplicate - [issue-creator-multiplier formula](https://www.github.com/ubiquity/business-development/issues/583)"
    );
    expect(updateCalls[0].body).not.toContain(LEGACY_HASHED_ISSUE_PATH);
    expect(updateCalls[0].body).not.toContain("Legacy issue");
  });

  it("omits invalid #<number> hash from /annotate issue footnotes while preserving comment anchors", async () => {
    const updateCommentCalls: Array<{ body: string }> = [];
    const graphql = mock(async (query: string, vars: { issueNodeId?: string; commentNodeId?: string }) => {
      void query;
      if (vars.issueNodeId) {
        return {
          node: {
            title: "Base Pay Shift: Compensation Simulations",
            url: "https://github.com/ubiquity/business-development/issues/152",
            number: 152,
            body: ANNOTATE_SENTENCE,
            repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
          },
        };
      }
      return {
        node: {
          body: ANNOTATE_SENTENCE,
          url: "https://github.com/ubiquity/business-development/issues/152#issuecomment-2721793725",
          issue: {
            number: "152",
            repository: { name: REPO_NAME, owner: { login: REPO_OWNER } },
          },
        },
      };
    });

    const context = {
      eventName: "issue_comment.created",
      command: null,
      authToken: "",
      commentHandler: {} as Context<"issue_comment.created">["commentHandler"],
      payload: {
        repository: {
          name: REPO_NAME,
          owner: { login: REPO_OWNER },
        },
      } as unknown as Context<"issue_comment.created">["payload"],
      config: {
        annotateThreshold: 0.65,
      } as Context<"issue_comment.created">["config"],
      logger: new Logs("fatal") as unknown as Context<"issue_comment.created">["logger"],
      octokit: {
        graphql,
        rest: {
          issues: {
            updateComment: mock(async (params: { body: string }) => {
              updateCommentCalls.push(params);
            }),
          },
        },
      } as unknown as Context<"issue_comment.created">["octokit"],
      adapters: {
        supabase: {
          issue: {
            findSimilarIssues: mock(async () => [{ id: "1", issue_id: "I_152", similarity: 0.69 }]),
          },
          comment: {
            findSimilarComments: mock(async () => [{ comment_id: "IC_1", similarity: 0.72 }]),
          },
        },
      } as unknown as Context<"issue_comment.created">["adapters"],
    } as unknown as Context<"issue_comment.created">;

    const targetComment = {
      id: 42,
      node_id: "IC_target",
      body: ANNOTATE_SENTENCE,
    } as unknown as Comment;

    await commentChecker(context, targetComment, "org");

    expect(updateCommentCalls).toHaveLength(1);
    expect(updateCommentCalls[0].body).toContain(
      "[^01^]: 69% similar to issue: [Base Pay Shift: Compensation Simulations](https://www.github.com/ubiquity/business-development/issues/152)"
    );
    expect(updateCommentCalls[0].body).not.toContain("/issues/152#152");
    expect(updateCommentCalls[0].body).toContain(
      "[^02^]: 72% similar to comment: [#152 (comment)](https://www.github.com/ubiquity/business-development/issues/152#issuecomment-2721793725)"
    );
  });
});
