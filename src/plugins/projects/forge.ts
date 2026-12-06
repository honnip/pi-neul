import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isValidGitHash } from "../../kernel/index.ts";
import { sanitizeGitUrl } from "./git.ts";
import { GuardedGitError, localGitRemotePath, parseGitNetworkRemote, runGuardedProjectGit } from "./self-repo.ts";

export type ForgeKind = "github" | "mock";

export interface ForgePushInput {
  readonly bareRepoPath: string;
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly localBranch: string;
  readonly remoteBranch: string;
  readonly expectedCommit: string;
  readonly secretValue?: string;
  readonly redact?: (text: string) => string;
}

export interface ForgePushResult {
  readonly remoteName: string;
  readonly remoteBranch: string;
  readonly pushedCommit: string;
}

export interface ForgeOpenPrInput {
  readonly owner?: string;
  readonly repo?: string;
  readonly apiBaseUrl?: string;
  readonly remoteUrl?: string | null;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly secretValue?: string;
  readonly redact?: (text: string) => string;
}

export interface ForgeOpenPrResult {
  readonly prNumber: number;
  readonly prUrl: string;
  readonly created: boolean;
  readonly uncertain?: boolean;
}

export interface ForgeAdapter {
  readonly kind?: ForgeKind;
  pushBranch(input: ForgePushInput): Promise<ForgePushResult>;
  openPullRequest(input: ForgeOpenPrInput): Promise<ForgeOpenPrResult>;
}

export class ForgeError extends Error {
  readonly uncertain: boolean;

  constructor(message: string, uncertain = false) {
    super(message);
    this.name = "ForgeError";
    this.uncertain = uncertain;
  }
}

export function parseGitHubRemote(remoteUrl: string): { readonly owner: string; readonly repo: string; readonly host: string } | null {
  const remote = parseGitNetworkRemote(remoteUrl);
  if (!remote || remote.protocol === "git:") return null;
  const segments = remote.pathname.replace(/\/+$/, "").split("/");
  if (segments.length !== 3) return null;
  try {
    const owner = decodeURIComponent(segments[1]!);
    const repo = decodeURIComponent(segments[2]!).replace(/\.git$/, "");
    if (!isRepositorySegment(owner) || !isRepositorySegment(repo)) return null;
    // A custom SSH port belongs to Git transport rather than the REST endpoint.
    const host = (remote.protocol === "ssh:" ? remote.hostname : remote.host).toLowerCase();
    return { owner, repo, host };
  } catch {
    return null;
  }
}

function isRepositorySegment(value: string): boolean {
  return /^[a-z0-9_.-]+$/i.test(value) && value !== "." && value !== "..";
}

type RedactionInput = Pick<ForgePushInput, "secretValue" | "redact">;

function stripUrlCredentials(text: string): string {
  return text.replace(/([a-z][a-z\d+.-]*:\/\/)[^/\s?#]*@/gi, "$1");
}

function secretPattern(secret: string): RegExp {
  const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const encoded = encodeURIComponent(secret.toWellFormed());
  const encodedPattern = escapePattern(encoded).replace(/%[A-F0-9]{2}/g, (hex) =>
    hex.replace(/[A-F]/g, (letter) => `[${letter}${letter.toLowerCase()}]`));
  return new RegExp(`${escapePattern(secret)}|${encodedPattern}`, "g");
}

function redactText(text: string, input: RedactionInput): string {
  const secret = input.secretValue ? secretPattern(input.secretValue) : null;
  const sanitize = (value: string): string => {
    const safe = stripUrlCredentials(value);
    return secret ? safe.replace(secret, "[REDACTED]") : safe;
  };
  const safe = sanitize(text);
  try {
    return input.redact ? sanitize(input.redact(safe)) : safe;
  } catch {
    return safe;
  }
}

function forgeError(input: RedactionInput, message: string, uncertain = false): ForgeError {
  return new ForgeError(redactText(message, input), uncertain);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ASKPASS_SCRIPT = `#!/bin/sh
case "$1" in
  Username*) printf '%s\\n' 'x-access-token' ;;
  Password*) printf '%s\\n' "$NEUL_FORGE_ASKPASS_SECRET" ;;
  *) exit 1 ;;
esac
`;

function gitPushRemote(input: ForgePushInput): string {
  const remoteUrl = input.remoteUrl;
  if (/^(?:ssh|https?):\/\//i.test(remoteUrl)) return sanitizeGitUrl(remoteUrl);
  return /^[a-z][\w+.-]*:\/\//i.test(remoteUrl) ? stripUrlCredentials(remoteUrl) : remoteUrl;
}

const PUSH_TRANSPORT_FAILURE = /rpc failed|remote end hung up|disconnect|connection (?:reset|closed|lost|aborted|timed out)|broken pipe|unexpected eof|network is unreachable|operation timed out|the requested url returned error: 5\d\d/i;

async function pushCommit(input: ForgePushInput): Promise<void> {
  try {
    if (!isValidGitHash(input.expectedCommit) || input.expectedCommit !== input.expectedCommit.trim()) {
      throw new Error("Expected a full Git commit hash for push.");
    }
    const remoteUrl = gitPushRemote(input);
    const secret = input.secretValue;
    if (secret && secretPattern(secret).test(remoteUrl)) {
      throw new Error("Pass Git push credentials through askpass instead of the remote URL.");
    }

    const env: NodeJS.ProcessEnv = { LC_ALL: "C", GIT_ALLOW_PROTOCOL: "file:git:http:https:ssh" };
    let askpassDir: string | undefined;
    try {
      if (secret) {
        askpassDir = mkdtempSync(path.join(tmpdir(), "neul-forge-askpass-"));
        const askpassPath = path.join(askpassDir, "askpass");
        writeFileSync(askpassPath, ASKPASS_SCRIPT, { mode: 0o700, flag: "wx" });
        env.GIT_ASKPASS = askpassPath;
        env.NEUL_FORGE_ASKPASS_SECRET = secret;
      }
      await runGuardedProjectGit([
        "-C", input.bareRepoPath, "-c", "credential.helper=", "push", "--no-follow-tags", "--",
        remoteUrl, `${input.expectedCommit}:refs/heads/${input.remoteBranch}`,
      ], env);
    } finally {
      if (askpassDir) rmSync(askpassDir, { recursive: true, force: true });
    }
  } catch (error) {
    const uncertain = error instanceof GuardedGitError
      && (error.killed || error.signal !== null
        || error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
        || (typeof error.code === "number" && PUSH_TRANSPORT_FAILURE.test(error.message)));
    throw forgeError(input, `Git push failed: ${errorMessage(error)}`, uncertain);
  }
}

function pushResult(input: ForgePushInput): ForgePushResult {
  return { remoteName: input.remoteName, remoteBranch: input.remoteBranch, pushedCommit: input.expectedCommit };
}

export interface GitHubForgeOptions {
  readonly defaultApiBaseUrl?: string;
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMs?: number;
}

function readPr(value: unknown, input: ForgeOpenPrInput, created: boolean): ForgeOpenPrResult {
  if (value && typeof value === "object" && "number" in value && "html_url" in value
      && typeof value.number === "number" && Number.isSafeInteger(value.number) && value.number > 0
      && typeof value.html_url === "string") {
    try {
      const url = new URL(value.html_url);
      if (url.hostname && (url.protocol === "https:" || url.protocol === "http:")) {
        return { prNumber: value.number, prUrl: redactText(url.href, input), created };
      }
    } catch {
      // Report invalid responses uniformly without echoing data from the forge.
    }
  }
  throw forgeError(input, "GitHub returned an invalid pull request response.", created);
}

export function createGitHubForge(options: GitHubForgeOptions = {}): ForgeAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;

  return {
    kind: "github",
    async pushBranch(input) {
      await pushCommit(input);
      return pushResult(input);
    },
    async openPullRequest(input) {
      const secret = input.secretValue;
      if (!secret?.trim()) throw forgeError(input, "A GitHub token is required to open a pull request.");

      const remote = input.remoteUrl ? parseGitHubRemote(input.remoteUrl) : null;
      const owner = input.owner?.trim() ?? remote?.owner;
      const repo = input.repo?.trim() ?? remote?.repo;
      if (!owner || !repo || !isRepositorySegment(owner) || !isRepositorySegment(repo)) {
        throw forgeError(input, "A GitHub owner and repository are required to open a pull request.");
      }

      const defaultBase = remote && remote.host !== "github.com" ? `https://${remote.host}/api/v3` : "https://api.github.com";
      let endpoint: URL;
      let headers: Headers;
      try {
        endpoint = new URL(input.apiBaseUrl ?? options.defaultApiBaseUrl ?? defaultBase);
        const loopbackHttp = endpoint.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname);
        if ((!loopbackHttp && endpoint.protocol !== "https:") || endpoint.username || endpoint.password) {
          throw new Error("Invalid API base URL.");
        }
        endpoint.pathname = `${endpoint.pathname.replace(/\/+$/, "")}/repos/${owner}/${repo}/pulls`;
        endpoint.search = "";
        endpoint.hash = "";
        headers = new Headers({
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${secret}`,
          "Content-Type": "application/json",
        });
      } catch (error) {
        throw forgeError(input, `Invalid GitHub API configuration: ${errorMessage(error)}`);
      }

      async function request(url: URL, method: "GET" | "POST", body?: string): Promise<unknown> {
        let response: Response;
        try {
          response = await fetchImpl(url, { method, headers, body, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
        } catch (error) {
          throw forgeError(input, `GitHub ${method} failed: ${errorMessage(error)}`, method === "POST");
        }
        if (!response.ok) {
          const detail = await response.text().catch(() => "");
          throw forgeError(input, `GitHub ${method} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
            method === "POST" && response.status >= 500);
        }
        try {
          return await response.json();
        } catch {
          throw forgeError(input, `GitHub ${method} returned unreadable pull request data.`, method === "POST");
        }
      }

      const lookup = new URL(endpoint);
      lookup.search = new URLSearchParams({ state: "open", head: `${owner}:${input.headBranch}`, base: input.baseBranch }).toString();
      const existing = await request(lookup, "GET");
      if (!Array.isArray(existing)) throw forgeError(input, "GitHub returned an invalid pull request list.");
      if (existing.length > 0) return readPr(existing[0], input, false);

      const created = await request(endpoint, "POST", JSON.stringify({
        title: input.title, head: input.headBranch, base: input.baseBranch, body: input.body,
      }));
      return readPr(created, input, true);
    },
  };
}

export interface MockForgeOptions {
  readonly performRealGitPush?: boolean;
  readonly prBaseUrl?: string;
}

export interface MockForgePush {
  readonly remoteName: string;
  readonly remoteUrl: string;
  readonly localBranch: string;
  readonly remoteBranch: string;
  readonly expectedCommit: string;
  readonly hadToken: boolean;
}

export interface MockForgePullRequest extends ForgeOpenPrResult {
  readonly owner: string;
  readonly repo: string;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly title: string;
  readonly body: string;
  readonly hadToken: boolean;
}

export class MockForge implements ForgeAdapter {
  readonly kind = "mock";
  readonly #performRealGitPush: boolean | undefined;
  readonly #prBaseUrl: string;
  readonly #pushes: MockForgePush[] = [];
  readonly #pullRequests: MockForgePullRequest[] = [];
  readonly #prNumbers = new Map<string, number>();
  #nextPushBehavior: "fail" | "ok" = "ok";
  #nextPrBehavior: "fail" | "uncertain" | "ok" = "ok";

  constructor(options: MockForgeOptions = {}) {
    this.#performRealGitPush = options.performRealGitPush;
    this.#prBaseUrl = stripUrlCredentials(options.prBaseUrl ?? "https://mock.forge").replace(/\/+$/, "");
  }

  get pushes(): readonly MockForgePush[] {
    return this.#pushes;
  }

  get pullRequests(): readonly MockForgePullRequest[] {
    return this.#pullRequests;
  }

  setNextPushBehavior(behavior: "fail" | "ok"): void {
    this.#nextPushBehavior = behavior;
  }

  setNextPrBehavior(behavior: "fail" | "uncertain" | "ok"): void {
    this.#nextPrBehavior = behavior;
  }

  async pushBranch(input: ForgePushInput): Promise<ForgePushResult> {
    const behavior = this.#nextPushBehavior;
    this.#nextPushBehavior = "ok";
    this.#pushes.push({
      remoteName: redactText(input.remoteName, input),
      remoteUrl: redactText(input.remoteUrl, input),
      localBranch: redactText(input.localBranch, input),
      remoteBranch: redactText(input.remoteBranch, input),
      expectedCommit: redactText(input.expectedCommit, input),
      hadToken: Boolean(input.secretValue),
    });
    if (behavior === "fail") throw forgeError(input, "Mock Git push failed.");
    if (this.#performRealGitPush ?? await isLocalBareRemote(input)) await pushCommit(input);
    return pushResult(input);
  }

  async openPullRequest(input: ForgeOpenPrInput): Promise<ForgeOpenPrResult> {
    const behavior = this.#nextPrBehavior;
    this.#nextPrBehavior = "ok";
    if (behavior !== "ok") throw forgeError(input, "Mock pull request creation failed.", behavior === "uncertain");

    const remote = input.remoteUrl ? parseGitHubRemote(input.remoteUrl) : null;
    const owner = input.owner ?? remote?.owner ?? "mock";
    const repo = input.repo ?? remote?.repo ?? "repo";
    const key = createHash("sha256").update(JSON.stringify([
      owner.toLowerCase(), repo.toLowerCase(), input.headBranch, input.baseBranch,
    ])).digest("hex");
    const existing = this.#prNumbers.get(key);
    if (existing !== undefined) {
      return { prNumber: existing, prUrl: redactText(this.#pullRequests[existing - 1]!.prUrl, input), created: false };
    }

    const prNumber = this.#pullRequests.length + 1;
    const repoPath = `${encodeURIComponent(owner.toWellFormed())}/${encodeURIComponent(repo.toWellFormed())}`;
    const prUrl = redactText(`${this.#prBaseUrl}/${repoPath}/pull/${prNumber}`, input);
    const result = { prNumber, prUrl, created: true };
    this.#pullRequests.push({
      ...result,
      owner: redactText(owner, input),
      repo: redactText(repo, input),
      headBranch: redactText(input.headBranch, input),
      baseBranch: redactText(input.baseBranch, input),
      title: redactText(input.title, input),
      body: redactText(input.body, input),
      hadToken: Boolean(input.secretValue),
    });
    this.#prNumbers.set(key, prNumber);
    return result;
  }
}

async function isLocalBareRemote(input: ForgePushInput): Promise<boolean> {
  if (/^file:\/\//i.test(input.remoteUrl)) return true;
  const remotePath = localGitRemotePath(input.remoteUrl, input.bareRepoPath);
  if (!remotePath) return false;
  const bare = await runGuardedProjectGit(["-C", remotePath, "rev-parse", "--is-bare-repository"]).catch(() => null);
  return bare === "true";
}

export function createMockForge(options?: MockForgeOptions): MockForge {
  return new MockForge(options);
}
