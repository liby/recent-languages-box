import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

export interface FileData {
  additions: number;
  changes: number;
  deletions: number;
  patch?: string;
  path: string;
}

interface LanguageDetails {
  size: number;
  percentage: string;
  files: string[];
}

interface LinguistResult {
  [language: string]: LanguageDetails;
}

export interface ProcessedLanguageStats {
  name: string;
  percent: number;
  additions: number;
  deletions: number;
  count: number;
}

interface MergedFile {
  additions: number;
  deletions: number;
  content: string[];
}

const run = promisify(execFile);

// These files would change how Git and Linguist treat the other files. Both
// are data languages, which Linguist leaves out of language stats anyway.
const GIT_CONTROL_FILES = new Set([".gitattributes", ".gitignore"]);

// Linguist counts only programming and markup languages by default; SQL (data)
// and Markdown (prose) are counted too. Its documentation rules still apply,
// so files such as READMEs stay out.
const GIT_ATTRIBUTES = "*.sql linguist-detectable\n*.md linguist-detectable\n";

// Every diff line, context included: only the line counts from the API enter
// the stats, so more content just gives Linguist's heuristics more to match.
const createFileContent = ({ patch, changes }: FileData): string => {
  if (patch) {
    return patch
      .split("\n")
      .filter((line) => /^[-+ ]/.test(line))
      .map((line) => line.substring(1))
      .join("\n");
  }
  // Without a patch (binary or very large diffs) Linguist can still detect the
  // language from the path, as long as the file is not empty.
  return "\n".repeat(changes);
};

// Changes to the same path are merged into one file so each file keeps its
// real path, which Linguist's vendored, generated, and documentation rules
// match against.
const mergeFilesByPath = (files: FileData[]): Map<string, MergedFile> => {
  const merged = new Map<string, MergedFile>();
  for (const file of files) {
    if (GIT_CONTROL_FILES.has(path.posix.basename(file.path))) continue;
    const entry = merged.get(file.path) ?? {
      additions: 0,
      deletions: 0,
      content: [],
    };
    entry.additions += file.additions;
    entry.deletions += file.deletions;
    entry.content.push(createFileContent(file));
    merged.set(file.path, entry);
  }
  return merged;
};

const writeFiles = async (dir: string, files: Map<string, MergedFile>) => {
  for (const [filePath, { content }] of files) {
    const target = path.join(dir, filePath);
    try {
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, content.join("\n"));
    } catch (error) {
      // A path can be a file in one repository and a directory in another.
      console.warn(`Skipping ${filePath}: ${error}`);
      files.delete(filePath);
    }
  }
};

export const runLinguist = async (files: FileData[]): Promise<ProcessedLanguageStats[]> => {
  const dir = await mkdtemp(path.join(tmpdir(), "recent-languages-"));
  try {
    const mergedFiles = mergeFilesByPath(files);
    await writeFiles(dir, mergedFiles);
    if (mergedFiles.size === 0) return [];
    await writeFile(path.join(dir, ".gitattributes"), GIT_ATTRIBUTES);

    // Linguist analyzes the committed tree of a Git repository.
    const git = (...args: string[]) =>
      run(
        "git",
        [
          "-c",
          "user.name=dummy",
          "-c",
          "user.email=dummy@github.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: dir },
      );
    await git("init", "--quiet");
    await git("add", "--all");
    await git("commit", "--quiet", "--no-verify", "--message", "dummy");

    const { stdout } = await run("github-linguist", [dir, "--breakdown", "--json"], {
      maxBuffer: 256 * 1024 * 1024,
    });
    const linguistResult = JSON.parse(stdout) as LinguistResult;

    const languageStats = Object.entries(linguistResult).map(([name, stats]) => {
      let additions = 0;
      let deletions = 0;
      for (const filePath of stats.files) {
        additions += mergedFiles.get(filePath)?.additions ?? 0;
        deletions += mergedFiles.get(filePath)?.deletions ?? 0;
      }
      return {
        name,
        additions,
        deletions,
        count: stats.files.length,
        percent: 0,
      };
    });

    const totalChanges = languageStats.reduce(
      (sum, lang) => sum + lang.additions + lang.deletions,
      0,
    );
    for (const lang of languageStats) {
      lang.percent = ((lang.additions + lang.deletions) / totalChanges) * 100;
    }

    return languageStats.sort((a, b) => b.percent - a.percent);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};
