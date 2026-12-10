import { request } from "@octokit/request";
import { createLanguageStats } from "./language-stats";
import { type FileData, runLinguist } from "./linguist-analyzer";

const { GH_TOKEN, GIST_ID, DAYS } = process.env;

const githubRequest = request.defaults({
  headers: { authorization: `bearer ${GH_TOKEN}` },
});

// The events API serves at most 300 events, 100 per page.
const EVENT_PAGES = 3;
const PER_PAGE = 100;
// GitHub's secondary rate limit allows at most 100 concurrent requests.
const REQUEST_CONCURRENCY = 10;

interface RepoCommit {
  owner: string;
  repo: string;
  sha: string;
}

// Maps the items with at most `limit` calls in flight, keeping the input order.
const mapConcurrently = async <T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
};

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

// Push event payloads carry only the pushed head, not the pushed commits. Only
// the latest head of each branch is kept: earlier pushes are in its history
// unless a force push rewrote them away. The events are not strictly ordered
// by time, so every page is read.
const fetchBranchHeads = async (username: string, fromDate: Date): Promise<RepoCommit[]> => {
  const heads = new Map<string, RepoCommit & { pushedAt: string }>();

  for (let page = 1; page <= EVENT_PAGES; page++) {
    const { data: events } = await githubRequest("GET /users/{username}/events", {
      username,
      per_page: PER_PAGE,
      page,
    });

    for (const { type, actor, created_at, repo, payload } of events) {
      if (type !== "PushEvent" || actor.login !== username) continue;
      if (!created_at || new Date(created_at) <= fromDate) continue;
      if (!("head" in payload) || typeof payload.head !== "string") continue;
      if (!("ref" in payload) || typeof payload.ref !== "string") continue;
      if (!payload.ref.startsWith("refs/heads/")) continue;

      const key = `${repo.name}:${payload.ref}`;
      const latest = heads.get(key);
      if (latest && latest.pushedAt >= created_at) continue;

      const [owner, repoName] = repo.name.split("/");
      heads.set(key, {
        owner,
        repo: repoName,
        sha: payload.head,
        pushedAt: created_at,
      });
    }

    if (events.length < PER_PAGE) break;
  }

  return [...heads.values()];
};

// A squash or rebase merge writes the branch's change again as new commits on
// the base branch, so a branch whose head was merged through a pull request is
// replaced by the merge result to count that change once. This also counts a
// fork branch's change where it landed upstream.
const resolveMergedHead = async (head: RepoCommit): Promise<RepoCommit> => {
  try {
    const { data: pulls } = await githubRequest(
      "GET /repos/{owner}/{repo}/commits/{commit_sha}/pulls",
      { owner: head.owner, repo: head.repo, commit_sha: head.sha },
    );
    const merged = pulls.find((pull) => pull.merged_at && pull.head.sha === head.sha);
    if (!merged?.merge_commit_sha) return head;
    return {
      owner: merged.base.repo.owner.login,
      repo: merged.base.repo.name,
      sha: merged.merge_commit_sha,
    };
  } catch (error) {
    console.warn(
      `Keeping ${head.owner}/${head.repo}@${head.sha} unresolved: ${errorMessage(error)}`,
    );
    return head;
  }
};

// Lists the user's own non-merge commits reachable from the head, so every
// commit of a multi-commit push counts, while commits by others (such as
// Renovate merges the user pushed) do not.
const listUserCommits = async (
  head: RepoCommit,
  username: string,
  fromDate: Date,
): Promise<RepoCommit[]> => {
  const commits: RepoCommit[] = [];
  try {
    for (let page = 1; ; page++) {
      const { data } = await githubRequest("GET /repos/{owner}/{repo}/commits", {
        owner: head.owner,
        repo: head.repo,
        sha: head.sha,
        author: username,
        since: fromDate.toISOString(),
        per_page: PER_PAGE,
        page,
      });
      for (const { sha, parents } of data) {
        if (parents.length <= 1) commits.push({ owner: head.owner, repo: head.repo, sha });
      }
      if (data.length < PER_PAGE) break;
    }
  } catch (error) {
    console.warn(`Skipping ${head.owner}/${head.repo}@${head.sha}: ${errorMessage(error)}`);
  }
  return commits;
};

const fetchCommitFiles = async ({ owner, repo, sha }: RepoCommit): Promise<FileData[]> => {
  try {
    const { data } = await githubRequest("GET /repos/{owner}/{repo}/commits/{ref}", {
      owner,
      repo,
      ref: sha,
    });
    return (data.files ?? []).map(({ filename, additions, deletions, changes, patch }) => ({
      path: filename,
      additions,
      deletions,
      changes,
      patch,
    }));
  } catch (error) {
    console.warn(`Skipping commit ${owner}/${repo}@${sha}: ${errorMessage(error)}`);
    return [];
  }
};

const updateGist = async (gistId: string, content: string) => {
  const { data: gist } = await githubRequest("GET /gists/{gist_id}", {
    gist_id: gistId,
  });
  const [filename, file] = Object.entries(gist.files ?? {})[0] ?? [];
  if (!filename) throw new Error(`Gist ${gistId} has no file to update.`);
  if (file?.content === content) {
    console.log("Stats unchanged. Skipping gist update.");
    return;
  }
  await githubRequest("PATCH /gists/{gist_id}", {
    gist_id: gistId,
    files: { [filename]: { content } },
  });
  console.log("Update succeeded.");
};

const main = async () => {
  if (!GH_TOKEN) throw new Error("GH_TOKEN is not provided.");
  if (!GIST_ID) throw new Error("GIST_ID is not provided.");

  // The stats are about whoever owns the token, not whoever triggered the run.
  const {
    data: { login: username },
  } = await githubRequest("GET /user");
  const days = Math.max(1, Math.min(30, Number(DAYS || 14)));
  const fromDate = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

  console.log(`Username: ${username}`);
  console.log(`Fetching data for the last ${days} days`);

  const branchHeads = await fetchBranchHeads(username, fromDate);
  console.log(`${branchHeads.length} pushed branches found.`);

  const resolvedHeads = await mapConcurrently(branchHeads, REQUEST_CONCURRENCY, resolveMergedHead);
  // Branches pushed to the same commit, or merged by the same pull request,
  // share one history.
  const heads = [
    ...new Map(
      resolvedHeads.map((head) => [`${head.owner}/${head.repo}@${head.sha}`, head]),
    ).values(),
  ];
  const commitLists = await mapConcurrently(heads, REQUEST_CONCURRENCY, (head) =>
    listUserCommits(head, username, fromDate),
  );
  // A commit on several branches or repositories counts once.
  const commits = [...new Map(commitLists.flat().map((commit) => [commit.sha, commit])).values()];
  console.log(`${commits.length} commits authored by the user found.`);

  const files = (await mapConcurrently(commits, REQUEST_CONCURRENCY, fetchCommitFiles)).flat();
  console.log(`${files.length} file changes fetched.\n`);
  if (files.length === 0) {
    console.log("No file changes found. Skipping gist update.");
    return;
  }

  const langs = await runLinguist(files);
  if (langs.length === 0) {
    console.log("No language detected. Skipping gist update.");
    return;
  }
  console.log("\nLanguage statistics:");
  for (const lang of langs) {
    console.log(`${lang.name}: ${lang.count} files, ${lang.additions + lang.deletions} changes`);
  }

  const content = createLanguageStats(langs);
  console.log(`\nGenerated content:\n${content}\n`);

  await updateGist(GIST_ID, content);
};

await main();
