import { githubRequest } from "./github-api-client";
import { createLanguageStats } from "./language-stats";
import { type FileData, runLinguist } from "./linguist-analyzer";

const { GH_TOKEN, GIST_ID, DAYS } = process.env;

// The events API serves at most 300 events, 100 per page.
const EVENT_PAGES = 3;
const PER_PAGE = 100;
const COMMIT_FETCH_CONCURRENCY = 10;

interface RepoCommit {
  owner: string;
  repo: string;
  sha: string;
}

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
      `Keeping ${head.owner}/${head.repo}@${head.sha} unresolved: ${error instanceof Error ? error.message : error}`,
    );
    return head;
  }
};

// Lists the user's own non-merge commits reachable from each branch head, so
// every commit of a multi-commit push counts, while commits by others (such as
// Renovate merges the user pushed) do not. A commit on several branches or
// repositories counts once.
const listUserCommits = async (
  heads: RepoCommit[],
  username: string,
  fromDate: Date,
): Promise<Map<string, RepoCommit>> => {
  const commits = new Map<string, RepoCommit>();

  for (const head of heads) {
    // Another branch's history already listed this head's history.
    if (commits.has(head.sha)) continue;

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
          if (parents.length <= 1 && !commits.has(sha)) {
            commits.set(sha, { owner: head.owner, repo: head.repo, sha });
          }
        }
        if (data.length < PER_PAGE) break;
      }
    } catch (error) {
      console.warn(
        `Skipping ${head.owner}/${head.repo}@${head.sha}: ${error instanceof Error ? error.message : error}`,
      );
    }
  }

  return commits;
};

const fetchCommitFiles = async (commits: RepoCommit[]): Promise<FileData[]> => {
  const files: FileData[] = [];

  for (let i = 0; i < commits.length; i += COMMIT_FETCH_CONCURRENCY) {
    const batch = commits.slice(i, i + COMMIT_FETCH_CONCURRENCY);
    const results = await Promise.allSettled(
      batch.map(({ owner, repo, sha }) =>
        githubRequest("GET /repos/{owner}/{repo}/commits/{ref}", {
          owner,
          repo,
          ref: sha,
        }),
      ),
    );

    results.forEach((result, index) => {
      if (result.status === "rejected") {
        const { owner, repo, sha } = batch[index];
        console.warn(`Skipping commit ${owner}/${repo}@${sha}: ${result.reason}`);
        return;
      }
      for (const { filename, additions, deletions, changes, patch } of result.value.data.files ??
        []) {
        files.push({ path: filename, additions, deletions, changes, patch });
      }
    });
  }

  return files;
};

// Keeps the gist's file name, and leaves the gist untouched when the stats did
// not change.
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
  try {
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
    const heads = await Promise.all(branchHeads.map(resolveMergedHead));

    const commits = await listUserCommits(heads, username, fromDate);
    console.log(`${commits.size} commits authored by the user found.`);

    const files = await fetchCommitFiles([...commits.values()]);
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
    console.log("\nGenerated content:");
    console.log(content);
    console.log("\n");

    await updateGist(GIST_ID, content);
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  }
};

main();
