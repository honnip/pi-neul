import fs from "node:fs";
import path from "node:path";
import {
  type DeliveryMode,
  type GitIdentity,
  type Ledger,
  type NeulPlugin,
  type PluginContext,
  type ProjectRecord,
  type ProjectForgeConfig,
  type ProjectGrants,
  type ProjectsServiceV1,
  type RegisterProjectInput,
  type SecretStore,
  type StatePaths,
  type WorktreeAllocation,
  DEFAULT_GIT_IDENTITY,
  PROJECT_SLUG_PATTERN,
  canonicalizePathForGuard,
  isInsideManagedState,
  isValidGitHash,
  projectRef as makeProjectRef,
} from "../../kernel/index.ts";
import {
  addImplWorktree,
  addTaskWorktree,
  cloneBareRepository,
  commitAllWorktreeChanges,
  computeTaskWorktreeDiff,
  createDetachedCheckWorktree,
  detectObjectFormat,
  fetchBareRepository,
  hasEmbeddedGitCredentials,
  importDirectorySnapshot,
  initEmptyBareRepo,
  inspectReadiness,
  integrateCommitWithMergeTree,
  isGitDirectory,
  listChangedFilesSinceBase,
  mergeWorktreeBranchLocally,
  refreshDirectorySnapshot,
  removeDetachedWorktree,
  removeWorktree,
  resolveBranchHead,
  runGit,
  sanitizeGitUrl,
  syncWorktreeToCommit,
  withRepoLock,
} from "./git.ts";
import { createGitHubForge, ForgeError, type ForgeAdapter } from "./forge.ts";
import { detectSelfRepo } from "./self-repo.ts";

export interface ProjectsPluginOptions {
  readonly ledger: Ledger;
  readonly statePaths: StatePaths;
  readonly secretStore: SecretStore;
  readonly getGitIdentity?: () => GitIdentity;
  readonly forge?: ForgeAdapter;
  readonly neulRepoRoot?: string | null;
}

export class ProjectGrantError extends Error {
  constructor(message: string) {
    super(`[grant_denied] ${message}`);
    this.name = "ProjectGrantError";
  }
}

function normalizeGrants(grants: Partial<ProjectGrants> | undefined): Partial<ProjectGrants> | undefined {
  if (!Array.isArray(grants?.allowedBranches)) return grants;
  const branches = grants.allowedBranches
    .filter((branch): branch is string => typeof branch === "string")
    .map((branch) => branch.trim()).filter(Boolean);
  return { ...grants, allowedBranches: [...new Set(branches)] };
}

function normalizeForge(forge: ProjectForgeConfig | null | undefined): ProjectForgeConfig | null | undefined {
  if (!forge) return forge;
  const trim = (value: string | undefined) => typeof value === "string" ? value.trim() || undefined : undefined;
  return {
    kind: forge.kind,
    apiBaseUrl: trim(forge.apiBaseUrl),
    owner: trim(forge.owner),
    repo: trim(forge.repo),
    remoteName: trim(forge.remoteName),
    tokenSecretName: forge.tokenSecretName === null ? null : trim(forge.tokenSecretName),
  };
}

function worktreePathSegment(value: string, label: string): string {
  if (!/^[a-z0-9][a-z0-9._-]*$/i.test(value)) throw new Error(`Invalid ${label} for worktree path.`);
  return value;
}

function isSameOrInside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = path.relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

export function matchProjectForPath(
  targetPath: string,
  cwd: string,
  projects: readonly ProjectRecord[],
  statePaths: StatePaths,
): ProjectRecord | null {
  const lexicalTarget = path.resolve(cwd, targetPath);
  const canonicalTarget = canonicalizePathForGuard(targetPath, cwd);
  const candidates = [canonicalTarget, lexicalTarget];
  let match: ProjectRecord | null = null;

  for (const project of projects) {
    const roots = [
      path.dirname(project.repoPath),
      path.join(statePaths.worktreesDir, project.slug),
      ...(project.sourceType === "server_path" && project.sourceUri ? [project.sourceUri] : []),
    ];
    const matches = roots.some((rawRoot) => {
      const resolvedRoot = path.resolve(rawRoot);
      const canonicalRoot = canonicalizePathForGuard(rawRoot, path.dirname(rawRoot));
      return candidates.some((candidate) => isSameOrInside(candidate, canonicalRoot) || isSameOrInside(candidate, resolvedRoot));
    });
    if (matches && (!match || (project.privacyTier === "private" && match.privacyTier === "public"))) {
      match = project;
    }
  }
  return match;
}

function deriveSlug(name: string, explicitSlug?: string): string {
  if (explicitSlug !== undefined && explicitSlug !== "") {
    if (!PROJECT_SLUG_PATTERN.test(explicitSlug)) {
      throw new Error(`Invalid project slug "${explicitSlug}": expected lowercase alphanumeric and hyphens.`);
    }
    return explicitSlug;
  }
  const normalized = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 62)
    .replace(/-+$/, "");
  const slug = normalized || "project";
  if (!PROJECT_SLUG_PATTERN.test(slug)) {
    throw new Error(`Could not derive a valid project slug from "${name}".`);
  }
  return slug;
}

export function createProjectsPlugin(options: ProjectsPluginOptions): NeulPlugin {
  const { ledger, statePaths, secretStore } = options;
  const gitIdentity = (): GitIdentity => options.getGitIdentity?.() ?? DEFAULT_GIT_IDENTITY;
  const githubForge = options.forge?.kind === "github" ? options.forge : createGitHubForge();
  const redact = (message: string): string => secretStore.redactText(message);
  const redactError = (error: unknown): string => redact(error instanceof Error ? error.message : String(error));

  const getSecretValue = (secretName: string | null | undefined): string | undefined => {
    if (!secretName) return undefined;
    return secretStore.getSecret(secretName);
  };

  const requireProject = (projectRef: string): ProjectRecord => {
    const project = ledger.getProject(projectRef);
    if (!project) throw new Error(`Unknown project: ${projectRef}`);
    return project;
  };

  const withProjectLock = async <T>(projectRef: string, fn: (project: ProjectRecord) => Promise<T>): Promise<T> => {
    try {
      const { slug } = requireProject(projectRef);
      return await withRepoLock(slug, () => fn(requireProject(projectRef)));
    } catch (error) {
      const message = redactError(error);
      if (error instanceof ProjectGrantError) {
        throw new ProjectGrantError(message.replace(/^\[grant_denied\] /, ""));
      }
      if (error instanceof ForgeError) throw new ForgeError(message, error.uncertain);
      throw new Error(message);
    }
  };

  const detectProjectSelfRepo = (project: Pick<ProjectRecord, "sourceType" | "sourceUri" | "repoPath">) =>
    detectSelfRepo({
      sourceType: project.sourceType,
      sourceUri: project.sourceUri,
      bareRepoPath: project.repoPath,
      neulRepoRoot: options.neulRepoRoot,
    });

  const resolveForge = (project: ProjectRecord): ForgeAdapter => {
    if (project.forge?.kind === "mock") {
      if (options.forge?.kind !== "mock") throw new ForgeError("This project requires a configured mock forge.");
      return options.forge;
    }
    return project.forge?.kind === "github" ? githubForge : options.forge ?? githubForge;
  };

  const managedRoots = () => statePaths.managedRoots.map((root) => canonicalizePathForGuard(root, path.dirname(root)));

  const validateServerPath = (source: string): string => {
    const { managed, resolvedPath } = isInsideManagedState(source, path.dirname(source), statePaths);
    if (managed || managedRoots().some((root) => isSameOrInside(root, resolvedPath))) {
      throw new Error(`Refusing server_path inside or containing a Neul managed XDG directory: ${source}`);
    }
    if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
      throw new Error(`Server path does not exist or is not a directory: ${source}`);
    }
    return fs.realpathSync(resolvedPath);
  };

  const projectWorktreeRoot = (project: ProjectRecord): string => path.join(
    canonicalizePathForGuard(statePaths.worktreesDir, path.dirname(statePaths.worktreesDir)), project.slug,
  );

  const resolveDeliveryRemote = async (project: ProjectRecord, remoteName: string): Promise<string | null> => {
    const remote = await runGit(
      ["-C", project.repoPath, "remote", "get-url", "--", remoteName],
      { allowFailure: true },
    );
    return (remote.code === 0 && remote.stdout.trim()) || null;
  };

  const ensureDeliveryGrant = (project: ProjectRecord, remoteName: string, branch: string, openPr = false): void => {
    const { grants } = project;
    if (grants.remotePush !== true) throw new ProjectGrantError("The remotePush grant is required.");
    if (openPr && grants.openPr !== true) throw new ProjectGrantError("The openPr grant is required.");
    if (grants.remoteName != null && grants.remoteName !== remoteName) {
      throw new ProjectGrantError("The selected remote is outside the project grants.");
    }
    if (!openPr && grants.allowedBranches != null && !grants.allowedBranches.includes(branch)) {
      throw new ProjectGrantError("The selected branch is outside the project grants.");
    }
  };

  const syncInternal = (projectRef: string): Promise<ProjectRecord> =>
    withProjectLock(projectRef, async (project) => {
      try {
        let headCommit = project.headCommit;
        if (project.sourceType === "git_url") {
          if (!project.sourceUri) throw new Error(`Project ${projectRef} has no sourceUri`);
          const secretValue = getSecretValue(project.credentialSecretName);
          const fetched = await fetchBareRepository(
            project.repoPath,
            project.sourceUri,
            project.defaultBranch,
            secretValue,
          );
          headCommit = fetched.headCommit;
        } else if (project.sourceType === "server_path") {
          if (!project.sourceUri) throw new Error(`Project ${projectRef} has no sourceUri`);
          const source = validateServerPath(project.sourceUri);
          if (await isGitDirectory(source)) {
            const fetched = await fetchBareRepository(project.repoPath, source, project.defaultBranch);
            headCommit = fetched.headCommit;
          } else {
            const snapped = await refreshDirectorySnapshot(source, project.repoPath, project.defaultBranch, gitIdentity(), managedRoots());
            headCommit = snapped.headCommit || headCommit;
          }
        }

        const readiness = await inspectReadiness(project.repoPath, project.defaultBranch);
        const detected = await detectProjectSelfRepo(project);
        return ledger.upsertProject({
          ...project,
          isSelfRepo: project.isSelfRepo || detected.isSelfRepo,
          objectFormat: readiness.objectFormat,
          headCommit: readiness.headCommit ?? headCommit,
          status: "ready",
          readiness,
          lastSyncedAt: new Date().toISOString(),
          lastError: null,
        });
      } catch (error) {
        ledger.upsertProject({ ...project, status: "error", lastError: redactError(error) });
        throw error;
      }
    });

  const service: ProjectsServiceV1 = {
    async registerProject(input: RegisterProjectInput): Promise<ProjectRecord> {
      const name = input.name.trim();
      if (!name) throw new Error("Project name is required.");
      const slug = deriveSlug(name, input.slug);
      const ref = makeProjectRef(slug);
      // Stage 2B's Board Proj leaves the server_path tier unset and receives instructions from a public chat.
      const credentialed = input.sourceType === "git_url"
        && (Boolean(input.credentialSecretName) || hasEmbeddedGitCredentials(input.sourceUri?.trim() ?? ""));
      const privacyTier = input.privacyTier ?? (credentialed ? "private" : "public");
      const deliveryMode = (input.deliveryMode?.trim() ?? "local_merge") as DeliveryMode;
      const preferredBranch = input.defaultBranch?.trim() || "main";
      const repoPath = path.join(statePaths.projectsDir, slug, "repo.git");

      return withRepoLock(slug, async () => {
        if (ledger.getProject(ref) || ledger.getProjectBySlug(slug)) {
          throw new Error(`Project with slug "${slug}" already exists.`);
        }
        try {
          let sourceUri: string | null = null;
          let actualBranch = preferredBranch;

          if (input.sourceType === "empty") {
            const initialized = await initEmptyBareRepo(repoPath, preferredBranch, "sha256", gitIdentity());
            actualBranch = initialized.defaultBranch;
          } else if (input.sourceType === "git_url") {
            const rawUrl = input.sourceUri?.trim();
            if (!rawUrl) throw new Error("git_url project requires a non-empty sourceUri.");
            if (rawUrl.startsWith("file://")) {
              const filePath = new URL(rawUrl).pathname;
              if (isInsideManagedState(filePath, path.dirname(filePath), statePaths).managed) {
                throw new Error(`Refusing git_url inside Neul managed XDG state: ${sanitizeGitUrl(rawUrl)}`);
              }
            }
            sourceUri = sanitizeGitUrl(rawUrl);
            const secretValue = getSecretValue(input.credentialSecretName);
            const cloned = await cloneBareRepository(rawUrl, repoPath, {
              preferredBranch: input.defaultBranch?.trim(),
              gitIdentity: gitIdentity(),
              ...(secretValue !== undefined ? { secretValue } : {}),
            });
            actualBranch = cloned.defaultBranch;
          } else if (input.sourceType === "server_path") {
            const rawPath = input.sourceUri?.trim();
            if (!rawPath) throw new Error("server_path project requires a non-empty sourceUri.");
            sourceUri = validateServerPath(path.resolve(rawPath));
            if (await isGitDirectory(sourceUri)) {
              const cloned = await cloneBareRepository(sourceUri, repoPath, {
                preferredBranch: input.defaultBranch?.trim(),
                gitIdentity: gitIdentity(),
              });
              actualBranch = cloned.defaultBranch;
            } else {
              const snapped = await importDirectorySnapshot(sourceUri, repoPath, preferredBranch, "sha256", gitIdentity(), managedRoots());
              actualBranch = snapped.defaultBranch;
            }
          } else {
            throw new Error(`Unsupported project sourceType: ${String(input.sourceType)}`);
          }

          const readiness = await inspectReadiness(repoPath, actualBranch);
          const detected = await detectProjectSelfRepo({
            sourceType: input.sourceType, sourceUri: sourceUri ?? input.sourceUri ?? null, repoPath,
          });
          return ledger.upsertProject({
            projectRef: ref,
            slug,
            name,
            sourceType: input.sourceType,
            sourceUri,
            credentialSecretName: input.credentialSecretName ?? null,
            privacyTier,
            deliveryMode,
            checkCommand: input.checkCommand?.trim() || null,
            isSelfRepo: Boolean(input.isSelfRepo) || detected.isSelfRepo,
            autoDelivery: input.autoDelivery === true,
            grants: normalizeGrants(input.grants),
            forge: normalizeForge(input.forge),
            defaultBranch: actualBranch,
            objectFormat: readiness.objectFormat,
            repoPath,
            headCommit: readiness.headCommit,
            status: "ready",
            readiness,
            lastSyncedAt: new Date().toISOString(),
            lastError: null,
          });
        } catch (error) {
          fs.rmSync(path.dirname(repoPath), { recursive: true, force: true });
          throw new Error(redactError(error));
        }
      });
    },

    async listProjects() {
      return ledger.listProjects();
    },

    async getProject(projectRef: string) {
      return ledger.getProject(projectRef) ?? null;
    },

    async updateProject(input) {
      return withProjectLock(input.projectRef, async (project) => {
        const detected = await detectProjectSelfRepo(project);
        return ledger.updateProject({
          ...input,
          name: input.name?.trim(),
          deliveryMode: input.deliveryMode?.trim() as DeliveryMode | undefined,
          defaultBranch: input.defaultBranch?.trim(),
          checkCommand: input.checkCommand === undefined ? undefined : input.checkCommand?.trim() || null,
          isSelfRepo: Boolean(input.isSelfRepo ?? project.isSelfRepo) || detected.isSelfRepo,
          autoDelivery: input.autoDelivery === undefined ? undefined : input.autoDelivery === true,
          grants: normalizeGrants(input.grants),
          forge: normalizeForge(input.forge),
        });
      });
    },

    syncProject: syncInternal,
    fetchBeforeTask: syncInternal,

    async allocateTaskWorktree(projectRef: string, taskRef: string): Promise<WorktreeAllocation> {
      const project = ledger.getProject(projectRef);
      if (!project) throw new Error(`Unknown project: ${projectRef}`);
      const taskUuid = taskRef.replace(/^task:/, "");
      const branch = `neul/task/${taskUuid}`;
      const worktreePath = path.join(statePaths.worktreesDir, project.slug, taskUuid);

      return withRepoLock(project.slug, async () => {
        const readiness = await inspectReadiness(project.repoPath, project.defaultBranch);
        const baseCommit = readiness.headCommit;
        if (!baseCommit) {
          throw new Error(`Project ${projectRef} branch ${project.defaultBranch} has no head commit.`);
        }
        await addTaskWorktree(project.repoPath, worktreePath, branch, baseCommit);
        return {
          projectRef,
          taskRef,
          branch,
          baseBranch: project.defaultBranch,
          baseCommit,
          worktreePath,
          objectFormat: readiness.objectFormat,
        };
      });
    },

    async computeWorktreeDiff(allocation, diffOptions) {
      const project = ledger.getProject(allocation.projectRef);
      if (!project) throw new Error(`Unknown project: ${allocation.projectRef}`);
      return withRepoLock(project.slug, async () =>
        computeTaskWorktreeDiff({
          projectRef: allocation.projectRef,
          taskRef: allocation.taskRef,
          bareRepoPath: project.repoPath,
          worktreePath: allocation.worktreePath,
          baseCommit: allocation.baseCommit,
          branch: allocation.branch,
          objectFormat: allocation.objectFormat ?? project.objectFormat,
          includePatch: diffOptions?.includePatch,
          maxPatchBytes: diffOptions?.maxPatchBytes,
        }),
      );
    },

    async removeTaskWorktree(allocation, rmOptions) {
      const project = ledger.getProject(allocation.projectRef);
      if (!project) throw new Error(`Unknown project: ${allocation.projectRef}`);
      return withRepoLock(project.slug, async () =>
        removeWorktree(project.repoPath, allocation.worktreePath, allocation.branch, {
          ...rmOptions, worktreeRoot: projectWorktreeRoot(project),
        }),
      );
    },

    async mergeCandidateLocally(allocation) {
      return withProjectLock(allocation.projectRef, async (project) => {
        const merged = await mergeWorktreeBranchLocally({
          projectRef: allocation.projectRef,
          taskRef: allocation.taskRef,
          bareRepoPath: project.repoPath,
          worktreePath: allocation.worktreePath,
          baseCommit: allocation.baseCommit,
          branch: allocation.branch,
          baseBranch: allocation.baseBranch,
          gitIdentity: gitIdentity(),
        });
        const readiness = await inspectReadiness(project.repoPath, project.defaultBranch);
        ledger.upsertProject({
          ...project,
          objectFormat: readiness.objectFormat,
          headCommit: merged.mergedCommit,
          status: "ready",
          readiness,
          lastError: null,
        });
        return merged;
      });
    },

    async allocateImplWorktree(projectRef, taskRef, workerRef, fromBranch) {
      return withProjectLock(projectRef, async (project) => {
        const taskUuid = worktreePathSegment(taskRef.replace(/^task:/, ""), "task ID");
        const implUuid = worktreePathSegment(workerRef.replace(/^worker:/, ""), "worker ID");
        const branch = `neul/${taskUuid}/${implUuid}`;
        const worktreePath = path.join(statePaths.worktreesDir, project.slug, `${taskUuid}-${implUuid}`);
        const baseCommit = await resolveBranchHead(project.repoPath, fromBranch);
        if (baseCommit === null) throw new Error(`Branch ${fromBranch} has no head commit.`);
        const objectFormat = await detectObjectFormat(project.repoPath);
        await addImplWorktree(project.repoPath, worktreePath, branch, baseCommit, projectWorktreeRoot(project));
        return { projectRef, taskRef, workerRef, branch, baseCommit, worktreePath, objectFormat };
      });
    },

    async commitWorktreeChanges(allocation, message) {
      return withProjectLock(allocation.projectRef, () =>
        commitAllWorktreeChanges(allocation.worktreePath, gitIdentity(), message),
      );
    },

    async integrateImplCommit(input) {
      return withProjectLock(input.projectRef, (project) =>
        integrateCommitWithMergeTree({ ...input, bareRepoPath: project.repoPath, gitIdentity: gitIdentity() }),
      );
    },

    async syncTaskWorktree(input) {
      return withProjectLock(input.projectRef, async (project) => {
        const headCommit = await resolveBranchHead(project.repoPath, input.taskBranch);
        if (headCommit !== null) await syncWorktreeToCommit(input.taskWorktreePath, headCommit, input.taskBranch);
        return { headCommit };
      });
    },

    async computeImplChangedFiles(input) {
      return withProjectLock(input.projectRef, () => listChangedFilesSinceBase(input.worktreePath, input.baseCommit));
    },

    async prepareCheckWorktree(input) {
      return withProjectLock(input.projectRef, (project) => {
        const taskUuid = worktreePathSegment(input.taskRef.replace(/^task:/, ""), "task ID");
        const checkId = worktreePathSegment(input.checkId, "check ID");
        const checkWorktreePath = path.join(statePaths.worktreesDir, project.slug, `check-${taskUuid}-${checkId}`);
        return createDetachedCheckWorktree({ ...input, bareRepoPath: project.repoPath, checkWorktreePath, gitIdentity: gitIdentity() });
      });
    },

    async removeCheckWorktree(input) {
      return withProjectLock(input.projectRef, (project) => {
        const worktreePath = path.resolve(input.worktreePath);
        const worktreeRoot = path.resolve(statePaths.worktreesDir, project.slug);
        if (path.dirname(worktreePath) !== worktreeRoot || !path.basename(worktreePath).startsWith("check-")) {
          throw new Error("Check worktree path is outside the project's check worktrees.");
        }
        return removeDetachedWorktree(project.repoPath, worktreePath, projectWorktreeRoot(project));
      });
    },

    async pushTaskBranch(input) {
      return withProjectLock(input.projectRef, async (project) => {
        const remoteName = project.forge?.remoteName || "origin";
        const remoteBranch = input.targetBranch ?? input.branch;
        ensureDeliveryGrant(project, remoteName, remoteBranch);
        const expectedCommit = input.candidateCommit.trim();
        if (!isValidGitHash(expectedCommit)) throw new Error("Invalid Git hash for push candidate.");
        await runGit(["check-ref-format", `refs/heads/${remoteBranch}`]);
        const remoteUrl = await resolveDeliveryRemote(project, remoteName);
        if (!remoteUrl) throw new Error(`Project remote ${remoteName} has no URL.`);
        const secretValue = getSecretValue(project.forge?.tokenSecretName ?? project.credentialSecretName);
        return resolveForge(project).pushBranch({
          bareRepoPath: project.repoPath,
          remoteName,
          remoteUrl,
          localBranch: input.branch,
          remoteBranch,
          expectedCommit,
          secretValue,
          redact,
        });
      });
    },

    async openTaskPullRequest(input) {
      return withProjectLock(input.projectRef, async (project) => {
        const remoteName = project.forge?.remoteName || "origin";
        const headBranch = input.branch;
        const baseBranch = input.baseBranch ?? project.defaultBranch;
        ensureDeliveryGrant(project, remoteName, headBranch, true);
        const remoteUrl = await resolveDeliveryRemote(project, remoteName);
        if (!remoteUrl) throw new Error(`Project remote ${remoteName} has no URL.`);
        const secretValue = getSecretValue(project.forge?.tokenSecretName ?? project.credentialSecretName);
        const result = await resolveForge(project).openPullRequest({
          remoteUrl,
          owner: project.forge?.owner,
          repo: project.forge?.repo,
          apiBaseUrl: project.forge?.apiBaseUrl,
          headBranch,
          baseBranch,
          title: input.title,
          body: input.body,
          secretValue,
          redact,
        });
        return {
          remoteName, headBranch, baseBranch, prNumber: result.prNumber, prUrl: redact(result.prUrl), uncertain: result.uncertain,
        };
      });
    },

    async getBranchHead(projectRef, branch) {
      return withProjectLock(projectRef, (project) => resolveBranchHead(project.repoPath, branch));
    },

    async isSelfRepo(projectRef) {
      return withProjectLock(projectRef, async (project) => {
        const detected = await detectProjectSelfRepo(project);
        if (detected.isSelfRepo && !project.isSelfRepo) ledger.updateProject({ projectRef, isSelfRepo: true });
        return project.isSelfRepo || detected.isSelfRepo;
      });
    },

    async findProjectForPath(targetPath: string, cwd = process.cwd()) {
      return matchProjectForPath(targetPath, cwd, ledger.listProjects(), statePaths);
    },
  };

  return {
    manifest: {
      name: "neul-projects",
      contractVersion: 1,
      privacyTier: "private",
      capabilities: ["fs.read", "fs.write", "process.spawn"],
      provides: ["projects@1"],
    },
    register(ctx: PluginContext) {
      ctx.provideService<ProjectsServiceV1>("projects@1", service);
    },
  };
}
