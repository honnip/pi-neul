import fs from "node:fs";
import path from "node:path";
import {
  type GitIdentity,
  type Ledger,
  type NeulPlugin,
  type PluginContext,
  type ProjectRecord,
  type ProjectsServiceV1,
  type RegisterProjectInput,
  type SecretStore,
  type StatePaths,
  type WorktreeAllocation,
  DEFAULT_GIT_IDENTITY,
  PROJECT_SLUG_PATTERN,
  canonicalizePathForGuard,
  isInsideManagedState,
  projectRef as makeProjectRef,
} from "../../kernel/index.ts";
import {
  addTaskWorktree,
  cloneBareRepository,
  computeTaskWorktreeDiff,
  fetchBareRepository,
  importDirectorySnapshot,
  initEmptyBareRepo,
  inspectReadiness,
  isGitDirectory,
  mergeWorktreeBranchLocally,
  refreshDirectorySnapshot,
  removeWorktree,
  sanitizeGitUrl,
  withRepoLock,
} from "./git.ts";

export interface ProjectsPluginOptions {
  readonly ledger: Ledger;
  readonly statePaths: StatePaths;
  readonly secretStore: SecretStore;
  readonly getGitIdentity?: () => GitIdentity;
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

  for (const project of projects) {
    const roots = [
      path.dirname(project.repoPath),
      path.join(statePaths.worktreesDir, project.slug),
      ...(project.sourceType === "server_path" && project.sourceUri ? [project.sourceUri] : []),
    ];
    for (const rawRoot of roots) {
      const resolvedRoot = path.resolve(rawRoot);
      const canonicalRoot = canonicalizePathForGuard(rawRoot, path.dirname(rawRoot));
      for (const cand of candidates) {
        if (isSameOrInside(cand, canonicalRoot) || isSameOrInside(cand, resolvedRoot)) {
          return project;
        }
      }
    }
  }
  return null;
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

  const getSecretValue = (secretName: string | null | undefined): string | undefined => {
    if (!secretName) return undefined;
    return secretStore.getSecret(secretName);
  };

  const syncInternal = async (projectRef: string): Promise<ProjectRecord> => {
    const project = ledger.getProject(projectRef);
    if (!project) throw new Error(`Unknown project: ${projectRef}`);

    return withRepoLock(project.slug, async () => {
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
          const managedCheck = isInsideManagedState(project.sourceUri, path.dirname(project.sourceUri), statePaths);
          if (managedCheck.managed) {
            throw new Error(`Refusing server_path inside Neul managed XDG state: ${project.sourceUri}`);
          }
          if (!fs.existsSync(project.sourceUri) || !fs.statSync(project.sourceUri).isDirectory()) {
            throw new Error(`Server path no longer exists or is not a directory: ${project.sourceUri}`);
          }
          if (await isGitDirectory(project.sourceUri)) {
            const fetched = await fetchBareRepository(project.repoPath, project.sourceUri, project.defaultBranch);
            headCommit = fetched.headCommit;
          } else {
            const snapped = await refreshDirectorySnapshot(project.sourceUri, project.repoPath, project.defaultBranch, gitIdentity());
            headCommit = snapped.headCommit || headCommit;
          }
        }

        const readiness = await inspectReadiness(project.repoPath, project.defaultBranch);
        return ledger.upsertProject({
          projectRef: project.projectRef,
          slug: project.slug,
          name: project.name,
          sourceType: project.sourceType,
          sourceUri: project.sourceUri,
          credentialSecretName: project.credentialSecretName,
          privacyTier: project.privacyTier,
          deliveryMode: project.deliveryMode,
          defaultBranch: project.defaultBranch,
          objectFormat: readiness.objectFormat,
          repoPath: project.repoPath,
          headCommit: readiness.headCommit ?? headCommit,
          status: "ready",
          readiness,
          lastSyncedAt: new Date().toISOString(),
          lastError: null,
        });
      } catch (error) {
        const message = secretStore.redactText(error instanceof Error ? error.message : String(error));
        ledger.upsertProject({
          projectRef: project.projectRef,
          slug: project.slug,
          name: project.name,
          sourceType: project.sourceType,
          sourceUri: project.sourceUri,
          credentialSecretName: project.credentialSecretName,
          privacyTier: project.privacyTier,
          deliveryMode: project.deliveryMode,
          defaultBranch: project.defaultBranch,
          objectFormat: project.objectFormat,
          repoPath: project.repoPath,
          headCommit: project.headCommit,
          status: "error",
          readiness: project.readiness,
          lastSyncedAt: project.lastSyncedAt,
          lastError: message,
        });
        throw new Error(message);
      }
    });
  };

  const service: ProjectsServiceV1 = {
    async registerProject(input: RegisterProjectInput): Promise<ProjectRecord> {
      const name = input.name.trim();
      if (!name) throw new Error("Project name is required.");
      const slug = deriveSlug(name, input.slug);
      const ref = makeProjectRef(slug);
      if (ledger.getProject(ref) || ledger.getProjectBySlug(slug)) {
        throw new Error(`Project with slug "${slug}" already exists.`);
      }

      const privacyTier = input.privacyTier ?? "public";
      const deliveryMode = input.deliveryMode ?? "local_merge";
      const preferredBranch = input.defaultBranch?.trim() || "main";
      const repoPath = path.join(statePaths.projectsDir, slug, "repo.git");

      return withRepoLock(slug, async () => {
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
            const resolvedPath = path.resolve(rawPath);
            if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isDirectory()) {
              throw new Error(`Server path does not exist or is not a directory: ${resolvedPath}`);
            }
            const managedCheck = isInsideManagedState(resolvedPath, path.dirname(resolvedPath), statePaths);
            if (managedCheck.managed) {
              throw new Error(`Refusing to register server_path inside Neul managed XDG directory: ${resolvedPath}`);
            }
            sourceUri = fs.realpathSync(resolvedPath);
            if (isInsideManagedState(sourceUri, path.dirname(sourceUri), statePaths).managed) {
              throw new Error(`Refusing to register server_path inside Neul managed XDG directory: ${sourceUri}`);
            }
            if (await isGitDirectory(sourceUri)) {
              const cloned = await cloneBareRepository(sourceUri, repoPath, {
                preferredBranch: input.defaultBranch?.trim(),
                gitIdentity: gitIdentity(),
              });
              actualBranch = cloned.defaultBranch;
            } else {
              const snapped = await importDirectorySnapshot(sourceUri, repoPath, preferredBranch, "sha256", gitIdentity());
              actualBranch = snapped.defaultBranch;
            }
          } else {
            throw new Error(`Unsupported project sourceType: ${String(input.sourceType)}`);
          }

          const readiness = await inspectReadiness(repoPath, actualBranch);
          return ledger.upsertProject({
            projectRef: ref,
            slug,
            name,
            sourceType: input.sourceType,
            sourceUri,
            credentialSecretName: input.credentialSecretName ?? null,
            privacyTier,
            deliveryMode,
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
          const message = secretStore.redactText(error instanceof Error ? error.message : String(error));
          throw new Error(message);
        }
      });
    },

    async listProjects() {
      return ledger.listProjects();
    },

    async getProject(projectRef: string) {
      return ledger.getProject(projectRef) ?? null;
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
        }),
      );
    },

    async removeTaskWorktree(allocation, rmOptions) {
      const project = ledger.getProject(allocation.projectRef);
      if (!project) throw new Error(`Unknown project: ${allocation.projectRef}`);
      return withRepoLock(project.slug, async () =>
        removeWorktree(project.repoPath, allocation.worktreePath, allocation.branch, rmOptions),
      );
    },

    async mergeCandidateLocally(allocation) {
      const project = ledger.getProject(allocation.projectRef);
      if (!project) throw new Error(`Unknown project: ${allocation.projectRef}`);
      return withRepoLock(project.slug, async () => {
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
          projectRef: project.projectRef,
          slug: project.slug,
          name: project.name,
          sourceType: project.sourceType,
          sourceUri: project.sourceUri,
          credentialSecretName: project.credentialSecretName,
          privacyTier: project.privacyTier,
          deliveryMode: project.deliveryMode,
          defaultBranch: project.defaultBranch,
          objectFormat: readiness.objectFormat,
          repoPath: project.repoPath,
          headCommit: merged.mergedCommit,
          status: "ready",
          readiness,
          lastSyncedAt: project.lastSyncedAt,
          lastError: null,
        });
        return merged;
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
