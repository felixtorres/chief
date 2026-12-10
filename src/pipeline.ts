import { existsSync, mkdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hookCouldNotRun, openOrUpdateDraftPr, pushBranch } from "./ado.js";

export { hookCouldNotRun };
import { categorize, type BlockCategory } from "./ledger.js";
import { callClaude } from "./claude.js";
import type { Config, RepoConfig } from "./config.js";
import { fixPrompt, reviewPrompt, workerPrompt, type Brief } from "./prompts.js";
import { addRuleLine, learnedTools } from "./recipes.js";
import { git, sh, tail } from "./run.js";
import type { ApprovedWork, Blast } from "./state.js";
import { plural, RunLog, type RunMetrics } from "./trace.js";

export type Log = (msg: string) => void;

export interface CookInput {
  id: string;
  title: string;
  notes: string[];
  repo: RepoConfig;
  /** Branch to start from and open the PR against; defaults to repo.defaultBranch. */
  base?: string;
  /** The last attempt of this card, when it ended Blocked, or at the Pass (then `pr` is its PR). */
  previous?: { reason?: string; approved?: ApprovedWork; pr?: { id: number; url?: string } };
  /** The branch to cook on, when not `chief/<id>-<slug>` (a card restarted after its PR was abandoned). */
  branch?: string;
}

/** The branch a card starts from and its PR targets. */
export function targetBranch(input: Pick<CookInput, "repo" | "base">): string {
  return input.base ?? input.repo.defaultBranch;
}

export interface Outcome {
  status: "pass" | "blocked";
  reason?: string;
  summary: string;
  blast?: Blast;
  findings?: string[];
  prId?: number;
  prUrl?: string;
  rounds: number;
  branch: string;
  worktree: string;
  /** Path of the Markdown run log for this attempt. */
  runLog?: string;
  metrics?: RunMetrics;
  /** Why it ended Blocked, for the ledger. */
  category?: BlockCategory;
  /** Rule files (REVIEW.md, CLAUDE.md, .claude/) the worker's diff touches. */
  ruleFiles?: string[];
  /** The commit Chief pushed for the PR. */
  pushedHead?: string;
  /** Approved work whose PR step failed; the next attempt skips straight to the PR. */
  approved?: ApprovedWork;
  /** The PR was already open for this branch and this attempt updated it. */
  prUpdated?: boolean;
}

export interface Review {
  verdict: "approve" | "changes" | "error";
  blast: Blast;
  findings: string[];
  error?: string;
  ruleFiles?: string[];
}

const MAX_DIFF_CHARS = 80_000;

/** Files that tell agents how to work or how to judge work. A worker must not grade itself. */
export function isRuleFile(path: string): boolean {
  return /(^|\/)(REVIEW|CLAUDE)\.md$/i.test(path) || /(^|\/)\.claude\//.test(path);
}

export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/, "") || "task";
}

export function workerTools(cfg: Config, repo: RepoConfig): string[] {
  const checks = [repo.testCmd, repo.lintCmd].filter(Boolean).map((c) => `Bash(${c}:*)`);
  const learned = learnedTools(cfg.learnedFile, repo.name, cfg.disallowedTools);
  return [...new Set([...cfg.allowedTools, ...repo.allowedTools, ...checks, ...learned])];
}

export function parseReview(text: string): Review {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  const candidate = fenced ?? text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1);
  try {
    const data = JSON.parse(candidate) as { verdict?: string; blast?: string; findings?: unknown };
    const verdict = data.verdict?.toLowerCase() === "approve" ? "approve" : "changes";
    const blast = (["green", "yellow", "red"] as const).find((b) => b === data.blast?.toLowerCase()) ?? "yellow";
    const findings = Array.isArray(data.findings) ? data.findings.map(String) : [];
    return { verdict, blast, findings };
  } catch {
    return { verdict: "error", blast: "yellow", findings: [], error: `unparseable review: ${tail(text, 300)}` };
  }
}

async function mustGit(args: string[], cwd: string): Promise<string> {
  const r = await git(args, cwd);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${tail(r.stderr, 500)}`);
  return r.stdout.trim();
}

export async function prepareWorktree(
  cfg: Config,
  input: Pick<CookInput, "id" | "title" | "repo" | "base" | "branch">,
): Promise<{ branch: string; worktree: string; base: string; refreshed?: string }> {
  const { repo, id, title } = input;
  const worktree = join(cfg.worktreesDir, `${repo.name}-${id}`);
  // A rerun reuses the card's worktree, which stays on the branch its first run made. Name
  // the branch from that, not from the title: a card renamed between runs would otherwise
  // push a branch that doesn't exist (2026-11-25: ENT-8, retitled after it was blocked).
  const current = existsSync(worktree) ? (await git(["branch", "--show-current"], worktree)).stdout.trim() : "";
  const branch = input.branch ?? (current || `chief/${id}-${slugify(title)}`);
  const target = targetBranch(input);
  let baseRef = target;
  const notes: string[] = [];
  if (cfg.fetchBeforeBranch) {
    const fetched = await git(["fetch", "origin", target], repo.path);
    if (fetched.code === 0) baseRef = `origin/${target}`;
    else {
      notes.push(`Couldn't fetch ${target} from origin (${oneLineErr(fetched.stderr || fetched.stdout)}).`);
      // Without a fresh fetch, the local branch can be far older than what was last fetched:
      // a base card's own branch is left where Chief first made it, while its stacked PRs
      // merge into origin's copy. Take the last fetched origin/<target> whenever the local
      // branch is missing or behind it (2026-11-24: ENT-16 started from a Nov 16 commit).
      const remote = `origin/${target}`;
      const commit = async (ref: string) => (await git(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], repo.path)).code === 0;
      if (await commit(remote)) {
        const localBehind = !(await commit(target)) || (await git(["merge-base", "--is-ancestor", target, remote], repo.path)).code === 0;
        if (localBehind) {
          baseRef = remote;
          notes.push(`Started from the last fetched ${remote} instead.`);
        } else notes.push(`Started from the local ${target}, which has commits ${remote} doesn't.`);
      }
    }
  }
  if ((await git(["rev-parse", "--verify", "--quiet", `${baseRef}^{commit}`], repo.path)).code !== 0) {
    throw new Error(`base branch "${target}" was not found on origin or locally in ${repo.name}`);
  }
  if (!existsSync(worktree)) {
    mkdirSync(cfg.worktreesDir, { recursive: true });
    const exists = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo.path)).code === 0;
    await mustGit(exists ? ["worktree", "add", worktree, branch] : ["worktree", "add", "-b", branch, worktree, baseRef], repo.path);
  }
  const moved = await refreshBranch(worktree, branch, baseRef);
  if (moved) notes.push(moved);
  const base = await mustGit(["merge-base", "HEAD", baseRef], worktree);
  return { branch, worktree, base, ...(notes.length ? { refreshed: notes.join(" ") } : {}) };
}

/**
 * A retried card reuses its branch, which starts wherever the target was on the first
 * attempt. When the target has moved on (say, the fix that unblocked the card was merged),
 * rebase the card's commits onto it so the worker and the checks see today's code. A branch
 * that was already pushed is left alone (rewriting it would need a force push), and so is
 * one that doesn't rebase cleanly. Returns a note for the run log, or undefined.
 */
async function refreshBranch(worktree: string, branch: string, baseRef: string): Promise<string | undefined> {
  if ((await git(["merge-base", "--is-ancestor", baseRef, "HEAD"], worktree)).code === 0) return undefined; // up to date
  if ((await git(["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`], worktree)).code === 0) {
    return `${baseRef} has moved on, but this branch was already pushed, so it stays on its old base.`;
  }
  const before = await mustGit(["rev-parse", "--short", "HEAD"], worktree);
  const r = await git(["-c", "core.editor=true", "rebase", "--quiet", baseRef], worktree);
  if (r.code !== 0) {
    await git(["rebase", "--abort"], worktree);
    return `${baseRef} has moved on, but this branch doesn't rebase cleanly onto it (${oneLineErr(r.stderr || r.stdout)}), so it stays on its old base.`;
  }
  const after = await mustGit(["rev-parse", "--short", "HEAD"], worktree);
  return after === before
    ? `Moved the branch up to the latest ${baseRef}.`
    : `Rebased this branch's commits onto the latest ${baseRef} (${before} → ${after}) so the worker and the checks see today's code.`;
}

function oneLineErr(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 160 ? flat.slice(0, 159) + "…" : flat;
}

/**
 * Remove a finished card's worktree and its local chief/ branch. Only touches paths under
 * worktreesDir and branches named chief/..., so your own checkouts are never affected.
 * The merged work lives on in the target branch; the remote branch is ADO's to delete.
 */
export async function removeWorktree(cfg: Config, repo: RepoConfig, worktree?: string, branch?: string): Promise<string[]> {
  const removed: string[] = [];
  const root = resolve(cfg.worktreesDir) + sep;
  if (worktree && resolve(worktree).startsWith(root)) {
    if (existsSync(worktree)) {
      const r = await git(["worktree", "remove", "--force", worktree], repo.path);
      if (r.code !== 0) throw new Error(`git worktree remove failed: ${tail(r.stderr || r.stdout, 300)}`);
      removed.push(worktree);
    }
    await git(["worktree", "prune"], repo.path);
  }
  if (branch?.startsWith("chief/")) {
    const exists = (await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], repo.path)).code === 0;
    if (exists) {
      const r = await git(["branch", "-D", branch], repo.path);
      if (r.code !== 0) throw new Error(`git branch -D failed: ${tail(r.stderr || r.stdout, 300)}`);
      removed.push(branch);
    }
  }
  return removed;
}

/** Why the repo's commit hooks rejected a commit: which hook, and its own error lines. */
export interface CommitRejection {
  /** The commit-msg hook rejected the message itself. */
  message: boolean;
  /** The failing hooks, their steps and error lines, readable. */
  detail: string;
}

/**
 * Safety net for work the worker left uncommitted. When the repo's commit hooks reject
 * Chief's generic message or the change, says which hook failed and why, so the worker
 * can fix it and commit with a message in the repo's own convention.
 */
async function commitLeftovers(worktree: string, title: string): Promise<CommitRejection | undefined> {
  const status = await mustGit(["status", "--porcelain"], worktree);
  if (!status) return undefined;
  await mustGit(["add", "-A"], worktree);
  const changed = (await mustGit(["diff", "--cached", "--name-only"], worktree)).split("\n").filter(Boolean);
  const messages = conventionalMessages(title, changed);
  let r = await git(["commit", "-m", messages[0]!], worktree);
  // A commitlint that requires a scope rejects the scopeless message: try the scoped one.
  for (const message of messages.slice(1)) {
    if (r.code === 0) break;
    r = await git(["commit", "-m", message], worktree);
  }
  if (r.code === 0) return undefined;
  const message = messages.at(-1)!;
  // git stops at the first hook that fails, so its output names one; run each hook alone to know both.
  const pre = await hookRun(worktree, "pre-commit");
  const msg = await commitMessageRejection(worktree, message);
  const parts = [pre && `pre-commit hook:\n${pre}`, msg && `commit-msg hook (the message \`${message}\`):\n${msg}`].filter(Boolean);
  return { message: msg !== undefined, detail: parts.length ? parts.join("\n\n") : hookRejection(`${r.stdout}\n${r.stderr}`) };
}

/** The longest first line Chief writes: Conventional Commits' common limit. */
export const COMMIT_HEADER_MAX = 72;

/**
 * Conventional Commits messages for a card, most likely first: `type: subject`, then
 * `type(scope): subject` with the package or folder most of the changed files sit in.
 * The type comes from the card's title (fix only for a title that starts with fix or names a
 * bug, a break, a regression or a crash; docs, test, refactor; else feat); the
 * subject is the title with a capitalised first word lowered (acronyms such as ERA stay)
 * and no trailing period, cut at a word so the first line fits COMMIT_HEADER_MAX.
 */
export function conventionalMessages(title: string, changedFiles: string[] = []): string[] {
  const t = title.trim();
  const type = /^fix(es|ed)?\b|\b(bug|broken|regression|crash(es|ing)?)\b/i.test(t)
    ? "fix"
    : /\b(docs?|readme|documentation|design doc)\b/i.test(t)
      ? "docs"
      : /^(tests?|add tests?|cover)\b/i.test(t)
        ? "test"
        : /^(refactor|rename|move|extract|simplify)\b/i.test(t)
          ? "refactor"
          : "feat";
  let subject = t.replace(/[.\s]+$/, "");
  if (/^[A-Z][a-z]/.test(subject)) subject = subject[0]!.toLowerCase() + subject.slice(1);
  const scope = commitScope(changedFiles);
  const fit = (prefix: string) => {
    const room = COMMIT_HEADER_MAX - prefix.length;
    if (subject.length <= room) return prefix + subject;
    const cut = subject.slice(0, room + 1).replace(/\s+\S*$/, "").replace(/[\s,;:(-]+$/, "");
    return prefix + (cut || subject.slice(0, room));
  };
  const plain = fit(`${type}: `);
  return scope ? [plain, fit(`${type}(${scope}): `)] : [plain];
}

/** The package or folder most changed files sit in (packages/agents/... -> agents), if any. */
function commitScope(files: string[]): string | undefined {
  const counts = new Map<string, number>();
  for (const f of files) {
    const parts = f.split("/");
    const scope = /^(packages|apps|libs|services|cmd|internal|pkg|src)$/.test(parts[0] ?? "") && parts.length > 2 ? parts[1] : parts.length > 1 ? parts[0] : undefined;
    if (scope && /^[a-z0-9][a-z0-9-]*$/.test(scope)) counts.set(scope, (counts.get(scope) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
}

/** Run one git hook: its readable rejection, or undefined if it passes or the repo has none. */
async function hookRun(worktree: string, hook: string, args: string[] = []): Promise<string | undefined> {
  const r = await git(["hook", "run", "--ignore-missing", hook, ...(args.length ? ["--", ...args] : [])], worktree);
  return r.code === 0 ? undefined : hookRejection(`${r.stdout}\n${r.stderr}`);
}

/** Run only the commit-msg hook on a message: its readable rejection, or undefined if it accepts it. */
async function commitMessageRejection(worktree: string, message: string): Promise<string | undefined> {
  const file = resolve(worktree, await mustGit(["rev-parse", "--git-path", "CHIEF_COMMIT_MSG"], worktree));
  writeFileSync(file, `${message}\n`);
  try {
    return await hookRun(worktree, "commit-msg", [file]);
  } finally {
    rmSync(file, { force: true });
  }
}

const HOOK_ERROR_LINE = /✖|✗|×|\bFAIL\b|\berror\b|\bfailed\b|must not|must be|may not/i;

/**
 * A rejected commit's hook output cut down to what failed. lefthook prints every step,
 * passing ones included (turbo build logs run to thousands of lines), then a summary that
 * marks each failed step with 🥊: keep only those steps' sections, and of each its error
 * lines (commitlint's ✖ lines) or, with none, its last lines. Other hook managers get the
 * end of their output. ANSI codes are always stripped.
 */
export function hookRejection(output: string, maxLines = 30, maxChars = 3000): string {
  const lines = stripAnsi(output).split("\n").map((l) => l.trimEnd());
  const failed = [
    ...new Set(
      lines
        .filter((l) => /^\s*🥊\s*\S/.test(l) && !/\blefthook\b/.test(l))
        .map((l) => l.replace(/^\s*🥊\s*/, "").replace(/\s*\([\d.]+ seconds?\)\s*$/, "").trim()),
    ),
  ];
  if (!failed.length) return readableOutput(output, maxLines, maxChars);
  const sections = new Map<string, string[]>();
  let current: string[] | undefined;
  for (const l of lines) {
    const head = /^┃\s+(.+?)\s+❯/.exec(l);
    if (head) {
      const step = head[1]!.trim();
      current = failed.includes(step) ? (sections.get(step) ?? []) : undefined;
      if (current) sections.set(step, current);
      continue;
    }
    if (/^\s*─{5,}\s*$/.test(l) || /^summary:/.test(l)) current = undefined;
    else current?.push(l);
  }
  const parts = failed.map((step) => {
    const body = (sections.get(step) ?? []).filter((l) => l.trim() && !/^exit status \d+$/.test(l.trim()));
    const errors = body.filter((l) => HOOK_ERROR_LINE.test(l));
    const kept = (errors.length ? errors : body).slice(-maxLines);
    return kept.length ? `${step}:\n${kept.join("\n")}` : step;
  });
  return tail(`Failed hook step${failed.length > 1 ? "s" : ""}: ${failed.join(", ")}\n${parts.join("\n")}`, maxChars);
}

/** What the worker is told when the repo's hooks rejected Chief's fallback commit. */
export function commitRejectionFeedback(title: string, rejected: CommitRejection): string {
  return rejected.message
    ? `Your changes are not committed: this repo's hooks rejected Chief's fallback commit for "${title}":\n${rejected.detail}\n\n${rejected.detail.startsWith("pre-commit") ? "Fix what the pre-commit hook reports, then commit" : "Commit"} them yourself (git add, git commit) with a Conventional Commits message that hook accepts: \`type(scope): subject\`, using a scope from this repo's \`git log\` when its hook requires one, first line at most 72 characters. Then finish.`
    : `Your changes are not committed: this repo's commit hooks rejected the commit:\n${rejected.detail}\n\nFix what failed, then commit (git add, git commit) with a Conventional Commits message, first line at most 72 characters, and finish.`;
}

async function commitCount(worktree: string, base: string): Promise<number> {
  return Number(await mustGit(["rev-list", "--count", `${base}..HEAD`], worktree));
}

/**
 * The end of a failing command's output, made readable. Some tools (golangci-lint's logfmt)
 * print one huge line with escaped "\\n"/"\\t"; unescape those, then keep the last lines.
 */
export function readableOutput(text: string, maxLines = 40, maxChars = 3000): string {
  let t = stripAnsi(text).trim();
  const escaped = (t.match(/\\n/g) ?? []).length;
  if (escaped >= 3 && escaped > (t.match(/\n/g) ?? []).length) t = t.replace(/\\n/g, "\n").replace(/\\t/g, "  ");
  const lines = t.split("\n");
  if (lines.length > maxLines) t = "…\n" + lines.slice(-maxLines).join("\n");
  return tail(t, maxChars);
}

/**
 * Feedback cut down to one line for a block reason: no code blocks (the run log shows the
 * full output in its round), just the failing checks or the first findings.
 */
export function briefFeedback(feedback: string, max = 400): string {
  const flat = feedback.replace(/```[\s\S]*?(```|$)/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

interface CheckResult {
  ok: boolean;
  report: string;
  failed: string[];
  /** Full output of each failing command, for comparing failures between runs. */
  outputs: Record<string, string>;
}

async function runChecks(cfg: Config, repo: RepoConfig, worktree: string, only?: string[]): Promise<CheckResult> {
  const lines: string[] = [];
  const failed: string[] = [];
  const outputs: Record<string, string> = {};
  for (const [name, cmd] of [["test", repo.testCmd], ["lint", repo.lintCmd]] as const) {
    if (!cmd || (only && !only.includes(cmd))) continue;
    const r = await sh(cmd, worktree, cfg.checkTimeoutMinutes * 60_000);
    const passed = r.code === 0 && !r.timedOut;
    if (!passed) {
      failed.push(cmd);
      outputs[cmd] = `${r.stdout}\n${r.stderr}${r.timedOut ? "\n(timed out)" : ""}`;
    }
    lines.push(`${passed ? "✓" : "✗"} ${name}: \`${cmd}\`${r.timedOut ? " (timed out)" : ` (exit ${r.code})`}`);
    if (!passed) lines.push("```", readableOutput(`${r.stdout}\n${r.stderr}`), "```");
  }
  return { ok: failed.length === 0, report: lines.join("\n") || "no checks configured", failed, outputs };
}

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "");
}

/**
 * The lines of a failing command's output that name what failed (FAIL, ×, ✗, ERROR,
 * "N failed"), with timings, hashes and the worktree path taken out so the same failure
 * reads the same on the branch and on the base. Lines that only echo another package's
 * failure (pnpm's ELIFECYCLE) are dropped: they change with turbo's cancellation order.
 */
export function failureSignature(output: string, worktree = ""): Set<string> {
  const sig = new Set<string>();
  for (const raw of stripAnsi(output).split("\n")) {
    if (!/\bFAIL(ED)?\b|×|✗|\bERROR\b|\b\d+ failed\b|\bfailed\b.*\btests?\b/i.test(raw)) continue;
    if (/ELIFECYCLE/.test(raw)) continue;
    let line = worktree ? raw.split(worktree).join("") : raw;
    line = line
      .replace(/\b[0-9a-f]{12,}\b/g, "#")
      .replace(/\d+(\.\d+)?\s?(ms|s|m)\b/g, "T")
      .replace(/\(\d+ tests?[^)]*\)/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (line) sig.add(line);
  }
  return sig;
}

/** Signature lines of the branch's failure that the base's failure doesn't have. */
export function newFailures(branchOutput: string, baseOutput: string, worktree = ""): string[] {
  const base = failureSignature(baseOutput, worktree);
  return [...failureSignature(branchOutput, worktree)].filter((l) => !base.has(l));
}

/**
 * Run the failing checks on the base commit, in the same worktree (same deps and caches).
 * Returns the output of each command that fails there too, so the caller can tell the
 * base's own failures from the card's. Returns {} if they pass on base or the base can't
 * be checked out.
 */
async function failingOnBase(cfg: Config, worktree: string, base: string, branch: string, cmds: string[]): Promise<Record<string, string>> {
  if ((await git(["checkout", "--quiet", "--detach", base], worktree)).code !== 0) return {};
  const failing: Record<string, string> = {};
  try {
    for (const cmd of cmds) {
      const r = await sh(cmd, worktree, cfg.checkTimeoutMinutes * 60_000);
      if (r.code !== 0 || r.timedOut) failing[cmd] = `${r.stdout}\n${r.stderr}${r.timedOut ? "\n(timed out)" : ""}`;
    }
  } finally {
    await mustGit(["checkout", "--quiet", branch], worktree);
  }
  return failing;
}

async function review(cfg: Config, input: CookInput, worktree: string, base: string, runLog: RunLog, round: number): Promise<Review> {
  let diff = await mustGit(["diff", base, "HEAD"], worktree);
  if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + "\n… (diff truncated; read the files directly)";
  // Read the rules from the target branch, not the worktree: the worker can edit its own checkout.
  const shown = await git(["show", `${base}:REVIEW.md`], worktree);
  const reviewMd = shown.code === 0 ? shown.stdout : undefined;
  const ruleFiles = (await mustGit(["diff", "--name-only", base, "HEAD"], worktree)).split("\n").filter((f) => f && isRuleFile(f));
  const res = await callClaude(cfg, {
    cwd: worktree,
    prompt: reviewPrompt(input.title, diff, reviewMd),
    allowedTools: cfg.reviewAllowedTools,
    disallowedTools: [...new Set([...cfg.disallowedTools, "Edit", "Write"])],
    permissionMode: cfg.reviewPermissionMode,
    timeoutMs: cfg.workerTimeoutMinutes * 60_000,
    traceFile: runLog.traceFile(round, "reviewer"),
  });
  runLog.addAgent("reviewer", round, runLog.traceFile(round, "reviewer"), res.denials, res.ok ? undefined : res.error);
  const rev: Review = res.ok
    ? parseReview(res.text)
    : { verdict: "error", blast: "yellow", findings: [], error: `reviewer failed: ${res.error}` };
  if (ruleFiles.length && rev.verdict !== "error") {
    rev.blast = "red";
    rev.ruleFiles = ruleFiles;
    rev.findings.push(`Chief: this change edits agent rule files (${ruleFiles.join(", ")}); a human must review those lines`);
  }
  runLog.add({ kind: "review", round, verdict: rev.error ? `error: ${rev.error}` : rev.verdict, blast: rev.blast, findings: rev.findings });
  return rev;
}

function prDescription(input: CookInput, summary: string, checks: string, rev: Review, rounds: number, activity: string, update?: string[]): string {
  return [
    `Automated by Chief (card \`#chief-${input.id}\`, ${rounds} round${rounds === 1 ? "" : "s"}).`,
    ...(update
      ? [
          "",
          "## Updated",
          `Chief reran this card on ${new Date().toISOString().slice(0, 10)} and updated this PR instead of opening another. The sections below describe the latest attempt.`,
          ...(update.length ? ["", "Commits added by that attempt (newest first):", ...update.map((c) => `- ${c}`)] : ["", "That attempt added no new commits."]),
        ]
      : []),
    ...(input.base ? ["", `Stacked on \`${input.base}\`: this PR targets that branch, so it shows only this card's changes. Once that branch merges, retarget this PR to \`${input.repo.defaultBranch}\`.`] : []),
    "",
    "## Summary",
    summary.trim() || "(no summary)",
    "",
    "## Testing",
    checks,
    "",
    "## Risk",
    `Blast radius: **${rev.blast}**`,
    ...(rev.findings.length ? ["", "Reviewer notes:", ...rev.findings.map((f) => `- ${f}`)] : []),
    "",
    "## Agent activity",
    activity,
    "",
    "## How to revert",
    "Revert the merge commit of this PR (or abandon the PR and delete the branch).",
  ].join("\n");
}

/** Brief → worker → proof → review loop (max rounds) → draft PR. Never merges. */
export async function cook(cfg: Config, input: CookInput, log: Log = () => {}): Promise<Outcome> {
  const { branch, worktree, base, refreshed } = await prepareWorktree(cfg, input);
  const head = await mustGit(["rev-parse", "HEAD"], worktree);
  const commits = (await mustGit(["log", "--oneline", "-n", "10", `${base}..HEAD`], worktree)).split("\n").filter(Boolean);
  const brief: Brief = {
    title: input.title,
    notes: input.notes,
    repo: input.repo,
    previous:
      input.previous?.reason || input.previous?.pr || commits.length
        ? { reason: input.previous?.reason, commits, ...(input.previous?.pr ? { prId: input.previous.pr.id } : {}) }
        : undefined,
  };
  const runLog = new RunLog(cfg, { id: input.id, title: input.title, repo: input.repo.name }, branch);
  if (refreshed) {
    log(`[${input.id}] ${refreshed}`);
    runLog.add({ kind: "note", round: 1, text: refreshed });
  } else runLog.write();
  const blocked = (reason: string, rounds: number, summary = "", category = categorize(reason)): Outcome => {
    runLog.add({ kind: "outcome", status: "blocked", text: `Blocked after round ${rounds}: ${reason}` });
    return { status: "blocked", reason, summary, rounds, branch, worktree, runLog: runLog.path, metrics: runLog.metrics(), category };
  };

  try {
    return await runRounds();
  } catch (err) {
    runLog.add({ kind: "outcome", status: "blocked", text: `Chief error: ${(err as Error).message}` });
    throw err;
  }

  async function runRounds(): Promise<Outcome> {
    let sessionId: string | undefined;
    let feedback: string | undefined;
    let feedbackKind: BlockCategory = "other";
    let summary = "";
    let checks = "";
    let approved: Review | undefined;
    let rounds = 0;
    let lastFailedHead: string | undefined;
    let checkedBase = false;
    let reranChecks = false;
    /** Output of each check that also fails on the base commit. */
    let baseFailures: Record<string, string> = {};

    // Last time this exact commit passed checks and review, and only the PR step failed.
    const prior = input.previous?.approved;
    if (prior && prior.head === head && cfg.openPr) {
      log(`[${input.id}] ${head.slice(0, 8)} was already approved; retrying only the PR step`);
      runLog.add({ kind: "note", round: prior.rounds, text: `Commit ${head.slice(0, 8)} already passed Chief's checks and the review on the last attempt; only the PR step failed, so this attempt skips straight to the PR.` });
      return openPr(prior.summary, prior.checks, { verdict: "approve", blast: prior.blast, findings: prior.findings }, prior.rounds);
    }

    for (rounds = 1; rounds <= cfg.maxRounds; rounds++) {
      log(`[${input.id}] round ${rounds}: worker`);
      const resume = rounds > 1 && sessionId !== undefined;
      const trace = runLog.traceFile(rounds, "worker");
      let res = await callClaude(cfg, {
        cwd: worktree,
        prompt: resume ? fixPrompt(feedback ?? "") : workerPrompt(brief, feedback),
        allowedTools: workerTools(cfg, input.repo),
        disallowedTools: cfg.disallowedTools,
        permissionMode: cfg.workerPermissionMode,
        resumeSessionId: resume ? sessionId : undefined,
        timeoutMs: cfg.workerTimeoutMinutes * 60_000,
        traceFile: trace,
      });
      if (!res.ok && resume) {
        log(`[${input.id}] resume failed (${res.error}); retrying with a fresh session`);
        runLog.add({ kind: "note", round: rounds, text: `Resuming the worker session failed (${res.error}); retried with a fresh session.` });
        res = await callClaude(cfg, {
          cwd: worktree,
          prompt: workerPrompt(brief, feedback),
          allowedTools: workerTools(cfg, input.repo),
          disallowedTools: cfg.disallowedTools,
          permissionMode: cfg.workerPermissionMode,
          timeoutMs: cfg.workerTimeoutMinutes * 60_000,
          traceFile: trace,
        });
      }
      runLog.addAgent("worker", rounds, trace, res.denials, res.ok ? undefined : res.error);
      const denied = res.denials.length ? ` (denied: ${[...new Set(res.denials)].join("; ")})` : "";
      if (res.denials.length) log(`[${input.id}] permission denials: ${res.denials.join("; ")}`);
      if (!res.ok) return blocked(`worker failed: ${res.error}${denied}`, rounds, summary);
      sessionId = res.sessionId ?? sessionId;
      summary = res.text;
      if (/^\s*BLOCKED:/i.test(res.text)) return blocked(res.text.trim().split("\n")[0]! + denied, rounds, summary);

      const rejected = await commitLeftovers(worktree, input.title);
      if (rejected) {
        runLog.add({ kind: "note", round: rounds, text: `Chief's fallback commit was rejected by the repo's ${rejected.message ? "commit-msg hook (the message)" : "commit hooks"}; sent back to the worker. ${rejected.detail}` });
        feedbackKind = "commit";
        feedback = commitRejectionFeedback(input.title, rejected);
        continue;
      }
      if ((await commitCount(worktree, base)) === 0) {
        feedbackKind = "commit";
        feedback = "No changes were committed. Implement the card, then git add and git commit.";
        runLog.add({ kind: "note", round: rounds, text: "The worker committed nothing; asked again." });
        continue;
      }

      const headNow = await mustGit(["rev-parse", "HEAD"], worktree);
      if (feedbackKind === "checks" && headNow === lastFailedHead) {
        runLog.add({ kind: "note", round: rounds, text: "The worker made no new commits after the checks failed, so running them again would fail the same way." });
        return blocked(`checks fail and the worker made no new commits to fix them; last feedback: ${briefFeedback(feedback ?? "")}`, rounds, summary, "checks");
      }

      log(`[${input.id}] round ${rounds}: checks`);
      let result = await runChecks(cfg, input.repo, worktree);
      checks = result.report;
      runLog.add({ kind: "checks", round: rounds, ok: result.ok, report: result.report });
      if (!result.ok && !reranChecks) {
        // One rerun of just the failing commands rules out a flaky test (timing tests miss
        // their limits when the machine is busy) before anyone pays for a fix round.
        reranChecks = true;
        log(`[${input.id}] round ${rounds}: checks failed; running the failing ones again to rule out a flaky test`);
        const again = await runChecks(cfg, input.repo, worktree, result.failed);
        if (again.ok) {
          runLog.add({ kind: "note", round: rounds, text: `${result.failed.map((c) => `\`${c}\``).join(" and ")} passed when run again, so the first failure looks flaky; carrying on.` });
          result = { ...again, report: result.report.split("\n").filter((l) => /^[✓✗] /.test(l)).map((l) => l.replace(/^✗ (.*)$/, "✓ $1, passed on a second run")).join("\n") };
          checks = result.report;
        } else {
          runLog.add({ kind: "checks", round: rounds, ok: false, report: again.report });
          result = again;
        }
      }
      if (!result.ok) {
        lastFailedHead = headNow;
        if (!checkedBase) {
          checkedBase = true;
          log(`[${input.id}] checks failed; running them on ${targetBranch(input)} to see if the card caused it`);
          baseFailures = await failingOnBase(cfg, worktree, base, branch, result.failed);
        }
        // A check that fails on the base and fails here with nothing the base doesn't also
        // show is the base's problem; a fix round can't repair it. New failures are the card's.
        const shared = result.failed.filter((c) => c in baseFailures);
        const onlyBase = shared.filter((c) => newFailures(result.outputs[c] ?? "", baseFailures[c]!, worktree).length === 0);
        if (onlyBase.length) {
          const which = onlyBase.map((c) => `\`${c}\``).join(" and ");
          runLog.add({ kind: "note", round: rounds, text: `${which} also fail on ${targetBranch(input)} (${base.slice(0, 8)}) without this card's changes, the same way.` });
          return blocked(
            `${which} also fail on ${targetBranch(input)} (${base.slice(0, 8)}) without this card's changes, so no fix round can repair them. Fix the check or the repo setup, then move the card back to Ready. ${briefFeedback(result.report, 300)}`,
            rounds, summary, "environment",
          );
        }
        if (shared.length) {
          const lines = shared.flatMap((c) => newFailures(result.outputs[c] ?? "", baseFailures[c]!, worktree)).slice(0, 15);
          runLog.add({ kind: "note", round: rounds, text: `${shared.map((c) => `\`${c}\``).join(" and ")} also fail on ${targetBranch(input)}, but this branch has failures the base doesn't, so the worker gets a fix round for those.` });
          feedbackKind = "checks";
          feedback = `Checks failed:\n${result.report}\n\nSome of these failures are already on ${targetBranch(input)} and are not yours; leave them alone. Fix only these, which ${targetBranch(input)} doesn't have:\n${lines.map((l) => `- ${l}`).join("\n")}`;
          continue;
        }
        feedbackKind = "checks";
        feedback = `Checks failed:\n${result.report}`;
        continue;
      }

      log(`[${input.id}] round ${rounds}: review`);
      const rev = await review(cfg, input, worktree, base, runLog, rounds);
      if (rev.verdict === "error") return blocked(rev.error ?? "review failed", rounds, summary);
      if (rev.verdict === "approve") {
        approved = rev;
        break;
      }
      feedbackKind = "review";
      feedback = `Reviewer requested changes:\n${rev.findings.map((f) => `- ${f}`).join("\n") || "- (no specifics given)"}`;
    }

    if (!approved) {
      const last = Math.min(rounds, cfg.maxRounds);
      return blocked(`did not converge after ${cfg.maxRounds} rounds; last feedback: ${briefFeedback(feedback ?? "")}`, last, summary, feedbackKind);
    }

    const outcome: Outcome = {
      status: "pass", summary, blast: approved.blast, findings: approved.findings, rounds, branch, worktree, runLog: runLog.path,
      metrics: runLog.metrics(), ruleFiles: approved.ruleFiles,
    };
    if (!cfg.openPr) {
      runLog.add({ kind: "outcome", status: "pass", text: `Approved in ${plural(rounds, "round")}; work is on branch \`${branch}\` (openPr is off).` });
      return outcome;
    }

    return openPr(summary, checks, approved, rounds);
  }

  async function openPr(summary: string, checks: string, approved: Review, rounds: number): Promise<Outcome> {
    log(`[${input.id}] opening draft PR`);
    const approvedHead = await mustGit(["rev-parse", "HEAD"], worktree);
    try {
      await pushBranch(worktree, branch, input.repo.pushEnv);
      const added = (await mustGit(["log", "--oneline", "-n", "20", `${head}..HEAD`], worktree)).split("\n").filter(Boolean);
      const pr = await openOrUpdateDraftPr(cfg, input.repo, worktree, branch, targetBranch(input), input.title, (updating) =>
        prDescription(input, summary, checks, approved, rounds, runLog.activity(), updating ? added : undefined),
      );
      const verb = pr.updated ? "updated (it was already open for this branch)" : "opened";
      runLog.add({ kind: "outcome", status: "pass", text: `Draft PR [!${pr.id}](${pr.url}) ${verb} after ${plural(rounds, "round")}.` });
      return {
        status: "pass", summary, blast: approved.blast, findings: approved.findings, rounds, branch, worktree, runLog: runLog.path,
        metrics: runLog.metrics(), ruleFiles: approved.ruleFiles, prId: pr.id, prUrl: pr.url, pushedHead: approvedHead,
        ...(pr.updated ? { prUpdated: true } : {}),
      };
    } catch (err) {
      return {
        ...blocked(`work is ready on branch ${branch} but the PR step failed: ${(err as Error).message}`, rounds, summary),
        approved: { head: approvedHead, summary, checks, blast: approved.blast, findings: approved.findings, rounds },
      };
    }
  }
}

export interface RuleInput {
  /** The recipe card's #chief- id (names the branch and worktree). */
  id: string;
  recipeId: string;
  repo: RepoConfig;
  file: string;
  text: string;
  why: string;
  evidence: string[];
}

/**
 * Apply an approved review-rule / claude-rule recipe: one line under "## Chief recipes" in
 * the repo's REVIEW.md or CLAUDE.md, on its own branch, as a draft PR. You merge it.
 */
/**
 * Commit a recipe's rule line. Repos lint commit messages differently (nex-ts wants a
 * conventional type plus a scope from its own list), so try the common shapes in turn and
 * keep the first the hooks accept. Returns undefined on success, else the last hook output.
 */
/**
 * Commit the recipe's one-line rule. Tries messages a commit-msg hook (commitlint) may
 * accept, most specific first. When a hook could not run (hookCouldNotRun), commits once
 * more without hooks and says so: the change is one line in a rule file, and skipping a
 * hook that never ran checks nothing less. A hook that ran and refused still blocks.
 */
async function commitWithConventionalMessage(
  worktree: string,
  file: string,
  recipeId: string,
): Promise<{ rejected?: string; skippedHooks?: boolean }> {
  const what = `add ${file} rule from Chief recipe ${recipeId}`;
  const messages = [`docs(repo): ${what}`, `docs: ${what}`, `chore(repo): ${what}`, `chore: ${what}`];
  let last = "";
  for (const message of messages) {
    const r = await git(["commit", "-m", message], worktree);
    if (r.code === 0) return {};
    last = `${r.stdout}\n${r.stderr}`.trim();
    if (hookCouldNotRun(last)) break;
  }
  if (hookCouldNotRun(last)) {
    const r = await git(["commit", "--no-verify", "-m", messages[0]!], worktree);
    if (r.code === 0) return { skippedHooks: true };
    last = `${r.stdout}\n${r.stderr}`.trim();
  }
  return { rejected: last };
}

/**
 * The file a rule line goes in, relative to the worktree: the file git tracks. A tracked
 * symlink (CLAUDE.md -> AGENTS.md) resolves to its target. An untracked, gitignored CLAUDE.md
 * (some repos keep it as a local link to AGENTS.md) means AGENTS.md when that is tracked.
 * An untracked file that isn't ignored is created. Otherwise there is nothing Chief can commit.
 */
export async function ruleFileIn(worktree: string, file: string): Promise<{ file: string } | { problem: string }> {
  const tracked = async (f: string) => (await git(["ls-files", "-s", "--", f], worktree)).stdout.trim();
  const entry = await tracked(file);
  if (entry) {
    if (!entry.startsWith("120000")) return { file };
    const target = relative(worktree, resolve(worktree, dirname(file), readlinkSync(join(worktree, file))));
    if (target.startsWith("..") || isAbsolute(target) || !(await tracked(target))) {
      return { problem: `${file} is a symlink to ${target}, which isn't a tracked file in this repo` };
    }
    return { file: target.split(sep).join("/") };
  }
  if ((await git(["check-ignore", "-q", "--", file], worktree)).code !== 0) return { file };
  if (file === "CLAUDE.md" && (await tracked("AGENTS.md"))) return { file: "AGENTS.md" };
  return { problem: `${file} is gitignored in this repo, so a rule there can't go in a PR. Track it, or keep the repo's agent rules in a tracked AGENTS.md` };
}

export async function applyRule(cfg: Config, input: RuleInput, log: Log = () => {}): Promise<Outcome> {
  const title = `recipe ${input.file}`;
  const { branch, worktree, base } = await prepareWorktree(cfg, { id: input.id, title, repo: input.repo });
  const blocked = (reason: string): Outcome => ({ status: "blocked", reason, summary: "", rounds: 0, branch, worktree, category: "other" });
  const resolved = await ruleFileIn(worktree, input.file);
  if ("problem" in resolved) return blocked(resolved.problem);
  if (resolved.file !== input.file) {
    log(`[${input.id}] ${input.file} isn't a tracked file here; adding the rule to ${resolved.file}`);
    input = { ...input, file: resolved.file };
  }
  // A retry finds the last attempt's leftovers: drop anything uncommitted (this is Chief's own
  // recipe worktree), and if the rule was already committed, go straight on to the PR.
  await git(["reset", "--quiet", "--hard", "HEAD"], worktree);
  await git(["clean", "-fdq", "--", input.file], worktree);
  const path = join(worktree, input.file);
  const head = await mustGit(["rev-parse", "HEAD"], worktree);
  const next = addRuleLine(existsSync(path) ? readFileSync(path, "utf8") : undefined, input.file, input.text);
  if (next === undefined && head === base) return blocked(`${input.file} already has this rule`);
  let skippedHooks = false;
  if (next !== undefined) {
    writeFileSync(path, next);
    await mustGit(["add", input.file], worktree);
    const committed = await commitWithConventionalMessage(worktree, input.file, input.recipeId);
    if (committed.rejected !== undefined) return blocked(`commit rejected by the repo's hooks: ${tail(committed.rejected, 400)}`);
    skippedHooks = committed.skippedHooks === true;
    if (skippedHooks) log(`[${input.id}] the repo's commit hooks could not run in the recipe worktree; committed without them`);
  }

  const summary = `Adds one line under "## Chief recipes" in ${input.file}.${skippedHooks ? " Committed without the repo's commit hooks, which could not run in Chief's recipe worktree." : ""}`;
  const outcome: Outcome = { status: "pass", summary, blast: "green", rounds: 0, branch, worktree, findings: [] };
  if (!cfg.openPr) return outcome;
  log(`[${input.id}] opening draft PR for recipe ${input.recipeId}`);
  const description = [
    `Recipe \`${input.recipeId}\` from Chief's recipe book, approved on the board.`,
    "",
    "## Rule",
    `\`${input.file}\` → ${input.text}`,
    "",
    "## Why",
    input.why || "(none given)",
    "",
    "## Evidence",
    ...input.evidence.map((e) => `- ${e}`),
    ...(skippedHooks
      ? [
          "",
          "## Hooks",
          "The repo's commit hooks could not run in Chief's recipe worktree (its dependencies aren't installed there), so this one-line commit was made without them. The PR's own checks still run.",
        ]
      : []),
    "",
    "## How to revert",
    `Delete the line from \`${input.file}\` (or revert this PR's merge commit).`,
  ].join("\n");
  try {
    const pushed = await pushBranch(worktree, branch, input.repo.pushEnv, { skipHooksThatCannotRun: true });
    if (pushed.skippedHooks) log(`[${input.id}] the repo's pre-push hooks could not run in the recipe worktree; pushed without them`);
    const pushedHead = await mustGit(["rev-parse", "HEAD"], worktree);
    const pr = await openOrUpdateDraftPr(cfg, input.repo, worktree, branch, input.repo.defaultBranch, `Chief recipe: ${input.text.slice(0, 80)}`, pushed.skippedHooks ? description.replace("## How to revert", "## Pre-push hooks\nThe repo's pre-push hooks could not run in Chief's recipe worktree either, so the branch was pushed without them.\n\n## How to revert") : description);
    return { ...outcome, prId: pr.id, prUrl: pr.url, pushedHead, ...(pr.updated ? { prUpdated: true } : {}) };
  } catch (err) {
    return blocked(`rule is committed on branch ${branch} but the PR step failed: ${(err as Error).message}`);
  }
}
