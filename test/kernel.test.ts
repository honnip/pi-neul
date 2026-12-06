import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  type ToolRegistration,
  Harness,
  MemoryStorage,
  ToolTask,
  createRegistry,
  hook,
} from "@earendil-works/pi-durable";
import { checkDependencyDirectory, isExactSemver, validateDependencyPins } from "../scripts/check-deps.ts";
import {
  type ActivateOptions,
  type Capability,
  type CallerScope,
  type ConversationScope,
  type EventRecord,
  type NeulPlugin,
  type PluginContext,
  type PluginManifest,
  type PrivacyTier,
  type StatePaths,
  ArtifactStore,
  CommandConflictError,
  DecisionConflictError,
  KERNEL_GATE_EXTENSION_NAME,
  Ledger,
  PluginManager,
  PluginValidationError,
  REDACTED_PLACEHOLDER,
  REF_KINDS,
  RefAccessDeniedError,
  SecretStore,
  UNCERTAIN_WRITE_DECISION,
  UUID_REF_KINDS,
  VersionConflictError,
  canonicalJson,
  createKernelGateExtension,
  defaultStateDir,
  ensureStateDir,
  evaluateToolCall,
  formatDisplayAlias,
  hashPayload,
  isCanonicalRef,
  isInsideManagedState,
  isProtectedPath,
  mintRef,
  parseRef,
  projectRef,
  resolveStatePaths,
  utf8SafePrefix,
} from "../src/kernel/index.ts";
import { RefConflictError, WorkerSessionConflictError } from "../src/kernel/ledger.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ARTIFACT_REF_RE = /artifact:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

const tempDirs: string[] = [];
function makeTempDir(prefix = "neul-kernel-test-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    // Artifacts are 0400; make everything writable again so the tree can be removed.
    try {
      for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
        const full = path.join(entry.parentPath, entry.name);
        if (!entry.isSymbolicLink()) fs.chmodSync(full, entry.isDirectory() ? 0o755 : 0o644);
      }
    } catch {
      // best effort
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("secret redaction", () => {
  test("redacts JSON escapes, hex, lowercase percent escapes, and shifted base64", () => {
    const paths = ensureStateDir(makeTempDir());
    const store = new SecretStore(paths.secretsDir, paths.configDir);
    const secret = 'fixture-"key"/é\\\nvalue';
    store.setSecret("token", secret);

    const hex = Buffer.from(secret).toString("hex");
    const percent = encodeURIComponent(secret).replace(/%[0-9A-F]{2}/g, byte => byte.toLowerCase());
    for (const [encoding, value] of [
      ["JSON", JSON.stringify(secret).slice(1, -1)],
      ["lowercase hex", hex],
      ["uppercase hex", hex.toUpperCase()],
      ["lowercase percent escapes", percent],
    ]) {
      assert.equal(store.redactText(`before ${value} after`), `before ${REDACTED_PLACEHOLDER} after`, encoding);
    }

    for (const prefix of ["q", "qr"]) {
      const encoded = Buffer.from(`${prefix}${secret}!`).toString("base64");
      const redacted = store.redactText(encoded);
      const remaining = redacted.split(REDACTED_PLACEHOLDER);
      assert.equal(remaining.length, 2, `shifted base64 with ${prefix.length} prefix byte(s)`);
      assert.ok(remaining[0]!.length <= 3 && remaining[1]!.length <= 4, redacted);
    }
  });

  test("redacts values loaded from nested secret files", () => {
    const paths = ensureStateDir(makeTempDir());
    const store = new SecretStore(paths.secretsDir, paths.configDir);
    const nested = path.join(paths.secretsDir, "providers", "test");
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, "token"), "nested-fixture-token\n");
    assert.equal(store.redactText("token=nested-fixture-token;"), `token=${REDACTED_PLACEHOLDER};`);
  });
});

interface Workspace {
  readonly base: string;
  readonly paths: StatePaths;
  readonly repo: string;
  readonly ledger: Ledger;
}

function makeWorkspace(): Workspace {
  const base = makeTempDir();
  const paths = ensureStateDir(path.join(base, "state"));
  const repo = path.join(base, "repo");
  fs.mkdirSync(repo, { recursive: true });
  const ledger = new Ledger(paths.ledgerDbPath);
  return { base, paths, repo, ledger };
}

function manifest(name: string, overrides: Partial<PluginManifest> = {}): PluginManifest {
  return { name, contractVersion: 1, privacyTier: "public", capabilities: [], ...overrides };
}

function plugin(m: PluginManifest, register: (ctx: PluginContext) => void | Promise<void> = () => {}): NeulPlugin {
  return { manifest: m, register };
}

// ---------------------------------------------------------------------------------------------------------------
// 1. Dependency pins
// ---------------------------------------------------------------------------------------------------------------

describe("dependency pins (scripts/check-deps.ts)", () => {
  test("isExactSemver accepts exact pins", () => {
    for (const spec of ["1.7.0", "0.0.0", "22.20.7", "1.2.3-alpha.1", "1.2.3-0", "1.2.3-0a.1", "1.2.3-rc-1", "1.2.3+build.5", "1.2.3-beta.2+sha.abc"]) {
      assert.equal(isExactSemver(spec), true, spec);
    }
  });

  test("isExactSemver rejects ranges, tags, URLs and malformed versions", () => {
    for (const spec of [
      "^1.7.0",
      "~1.7.0",
      ">=1.7.0",
      ">1.7.0",
      "<=1.7.0",
      "=1.7.0",
      "v1.7.0",
      "*",
      "",
      "x",
      "1.x",
      "1.2.x",
      "1.2",
      "1",
      "latest",
      "next",
      "1.2.3 - 2.0.0",
      "1.2.3 || 1.2.4",
      " 1.2.3",
      "1.2.3 ",
      "git+https://github.com/example/repo.git",
      "git://github.com/example/repo.git#v1.2.3",
      "github:example/repo",
      "file:../local",
      "npm:other@1.2.3",
      "https://example.com/pkg-1.2.3.tgz",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "1.2.3-01",
      "1.2.3-alpha.01",
      "1.2.3-",
      "1.2.3-alpha..1",
    ]) {
      assert.equal(isExactSemver(spec), false, JSON.stringify(spec));
    }
  });

  const SECTIONS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

  function fixture() {
    const pkg: Record<string, Record<string, string>> = {};
    const root: Record<string, Record<string, string>> = {};
    const packages: Record<string, unknown> = {};
    SECTIONS.forEach((section, i) => {
      const name = `pkg-${section.toLowerCase()}`;
      const version = `1.${i}.0`;
      pkg[section] = { [name]: version };
      root[section] = { [name]: version };
      packages[`node_modules/${name}`] = { version, integrity: `sha512-${name}` };
    });
    return { pkg, lock: { lockfileVersion: 3, packages: { "": root, ...packages } } };
  }

  test("validateDependencyPins accepts a consistent exact-pinned package and lockfile", () => {
    const { pkg, lock } = fixture();
    assert.deepEqual(validateDependencyPins(pkg, lock), { ok: true, errors: [] });
  });

  for (const section of SECTIONS) {
    test(`validateDependencyPins checks ${section} for exact pins`, () => {
      const { pkg, lock } = fixture();
      const name = Object.keys(pkg[section]!)[0]!;
      pkg[section]![name] = `^${pkg[section]![name]}`;
      const result = validateDependencyPins(pkg, lock);
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes(`${section}.${name}`) && e.includes("exact semver")), result.errors.join("\n"));
    });

    test(`validateDependencyPins checks lockfile root ${section} matches`, () => {
      const { pkg, lock } = fixture();
      const name = Object.keys(pkg[section]!)[0]!;
      (lock.packages[""] as Record<string, Record<string, string>>)[section]![name] = "9.9.9";
      const result = validateDependencyPins(pkg, lock);
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes(`lockfile root ${section}.${name}`)), result.errors.join("\n"));
    });

    test(`validateDependencyPins checks node_modules version for ${section}`, () => {
      const { pkg, lock } = fixture();
      const name = Object.keys(pkg[section]!)[0]!;
      (lock.packages as Record<string, unknown>)[`node_modules/${name}`] = { version: "9.9.9" };
      let result = validateDependencyPins(pkg, lock);
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes(`node_modules/${name}`)), result.errors.join("\n"));
      delete (lock.packages as Record<string, unknown>)[`node_modules/${name}`];
      result = validateDependencyPins(pkg, lock);
      assert.equal(result.ok, false);
      assert.ok(result.errors.some((e) => e.includes(`node_modules/${name}`)), result.errors.join("\n"));
    });
  }

  test("validateDependencyPins requires lockfileVersion >= 3 and a root package", () => {
    for (const lockfileVersion of [1, 2, "3", 3.5, undefined]) {
      const { pkg, lock } = fixture();
      const result = validateDependencyPins(pkg, { ...lock, lockfileVersion });
      assert.equal(result.ok, false, String(lockfileVersion));
      assert.ok(result.errors.some((e) => e.includes("lockfileVersion >= 3")));
    }
    const { pkg } = fixture();
    const result = validateDependencyPins(pkg, { lockfileVersion: 3, packages: {} });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("Missing root package")));
    assert.equal(validateDependencyPins(null, { lockfileVersion: 3, packages: { "": {} } }).ok, false);
    assert.equal(validateDependencyPins(pkg, null).ok, false);
  });

  test("checkDependencyDirectory passes on the real workspace root", () => {
    const result = checkDependencyDirectory(REPO_ROOT);
    assert.deepEqual(result, { ok: true, errors: [] });
  });

  test("checkDependencyDirectory reports a missing lockfile instead of throwing", () => {
    const dir = makeTempDir();
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { a: "1.0.0" } }));
    const result = checkDependencyDirectory(dir);
    assert.equal(result.ok, false);
    assert.equal(result.errors.length, 1);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 2. State directory and protected paths
// ---------------------------------------------------------------------------------------------------------------

describe("state directory and protected-path guard", () => {
  test("ensureStateDir creates every directory and secrets/ with mode 0700 (idempotent)", () => {
    const root = path.join(makeTempDir(), "neul");
    const paths = ensureStateDir(root);
    assert.equal(paths.root, root);
    assert.equal(paths.dataDir, root);
    assert.equal(paths.stateDir, root);
    assert.deepEqual(paths.managedRoots, [root]);
    const expected = {
      configDir: "config",
      cacheDir: "cache",
      ledgerDir: "ledger",
      sessionsDir: path.join("ledger", "sessions"),
      artifactsDir: "artifacts",
      secretsDir: "secrets",
      projectsDir: "projects",
      worktreesDir: "worktrees",
      snapshotDir: "snapshot",
    } as const;
    for (const [key, rel] of Object.entries(expected)) {
      const dir = paths[key as keyof typeof expected];
      assert.equal(dir, path.join(root, rel));
      assert.ok(fs.statSync(dir).isDirectory(), dir);
    }
    assert.equal(paths.ledgerDbPath, path.join(root, "ledger", "neul.db"));
    assert.equal(fs.statSync(paths.secretsDir).mode & 0o777, 0o700);
    fs.chmodSync(paths.secretsDir, 0o755);
    ensureStateDir(root);
    assert.equal(fs.statSync(paths.secretsDir).mode & 0o777, 0o700);
  });

  test("XDG Base Directory resolution, fallback on relative XDG vars, and NEUL_STATE_DIR override", () => {
    const homeDir = makeTempDir();
    const xdgRoot = makeTempDir();
    const env: NodeJS.ProcessEnv = {
      XDG_CONFIG_HOME: path.join(xdgRoot, "cfg"),
      XDG_DATA_HOME: path.join(xdgRoot, "data"),
      XDG_STATE_HOME: path.join(xdgRoot, "state"),
      XDG_CACHE_HOME: path.join(xdgRoot, "cache"),
    };
    const paths = ensureStateDir(undefined, { env, homeDir });
    assert.equal(defaultStateDir({ env, homeDir }), path.join(xdgRoot, "state", "neul"));
    assert.equal(paths.configDir, path.join(xdgRoot, "cfg", "neul"));
    assert.equal(paths.dataDir, path.join(xdgRoot, "data", "neul"));
    assert.equal(paths.stateDir, path.join(xdgRoot, "state", "neul"));
    assert.equal(paths.cacheDir, path.join(xdgRoot, "cache", "neul"));
    assert.equal(paths.root, paths.stateDir);
    assert.equal(paths.ledgerDir, path.join(paths.dataDir, "ledger"));
    assert.equal(paths.artifactsDir, path.join(paths.dataDir, "artifacts"));
    assert.equal(paths.secretsDir, path.join(paths.dataDir, "secrets"));
    assert.equal(paths.projectsDir, path.join(paths.dataDir, "projects"));
    assert.equal(paths.worktreesDir, path.join(paths.stateDir, "worktrees"));
    assert.equal(paths.snapshotDir, path.join(paths.stateDir, "snapshot"));
    assert.deepEqual(paths.managedRoots, [paths.configDir, paths.dataDir, paths.stateDir, paths.cacheDir]);
    assert.equal(fs.statSync(paths.secretsDir).mode & 0o777, 0o700);

    // Relative or empty XDG_*_HOME values must be ignored per XDG spec.
    const fallback = resolveStatePaths(undefined, {
      env: { XDG_CONFIG_HOME: "relative/cfg", XDG_DATA_HOME: "", XDG_STATE_HOME: "./rel", XDG_CACHE_HOME: "rel" },
      homeDir,
    });
    assert.equal(fallback.configDir, path.join(homeDir, ".config", "neul"));
    assert.equal(fallback.dataDir, path.join(homeDir, ".local", "share", "neul"));
    assert.equal(fallback.stateDir, path.join(homeDir, ".local", "state", "neul"));
    assert.equal(fallback.cacheDir, path.join(homeDir, ".cache", "neul"));

    // NEUL_STATE_DIR activates single-root override when rootDir argument is omitted.
    const single = resolveStatePaths(undefined, {
      env: { ...env, NEUL_STATE_DIR: path.join(xdgRoot, "single") },
      homeDir,
    });
    assert.equal(single.root, path.join(xdgRoot, "single"));
    assert.deepEqual(single.managedRoots, [path.join(xdgRoot, "single")]);
  });

  test("isProtectedPath and isInsideManagedState enforce separated XDG roots", () => {
    const homeDir = makeTempDir();
    const repo = path.join(homeDir, "repo");
    const scratch = path.join(homeDir, "notes.txt");
    fs.mkdirSync(repo, { recursive: true });
    const paths = ensureStateDir(undefined, { env: {}, homeDir });

    // Protected areas across config / data / state roots.
    assert.equal(isProtectedPath(path.join(paths.configDir, "settings.json"), homeDir, paths, "write").area, "config");
    assert.equal(isProtectedPath(path.join(paths.ledgerDir, "neul.db"), homeDir, paths, "write").area, "ledger");
    assert.equal(isProtectedPath(path.join(paths.secretsDir, "api.key"), homeDir, paths, "write").area, "secrets");
    assert.equal(isProtectedPath(path.join(paths.secretsDir, "api.key"), homeDir, paths, "read").area, "secrets");
    assert.equal(isProtectedPath(path.join(paths.snapshotDir, "release.json"), homeDir, paths, "write").area, "snapshot");

    // Projects and worktrees are not protected areas (tasks/reviewers can read/write worktrees), yet are managed roots.
    assert.equal(isProtectedPath(path.join(paths.projectsDir, "app", "README.md"), homeDir, paths, "write").protected, false);
    assert.equal(isProtectedPath(path.join(paths.worktreesDir, "t1", "README.md"), homeDir, paths, "write").protected, false);

    // Managed-state check catches all four XDG roots (including symlinks & dangling symlinks) and excludes ~/notes.txt.
    for (const target of [
      path.join(paths.configDir, "a.json"),
      path.join(paths.projectsDir, "app", "src.ts"),
      path.join(paths.worktreesDir, "t1", "src.ts"),
      path.join(paths.cacheDir, "spill.log"),
    ]) {
      assert.equal(isInsideManagedState(target, homeDir, paths).managed, true, target);
    }
    fs.symlinkSync(path.join(paths.projectsDir, "app", "future.ts"), path.join(repo, "dangling-proj"));
    assert.equal(isInsideManagedState("dangling-proj", repo, paths).managed, true);
    assert.equal(isInsideManagedState(scratch, homeDir, paths).managed, false);
    assert.equal(isInsideManagedState(path.join(repo, "README.md"), homeDir, paths).managed, false);

    // Indeterminate symlink loop fails closed in isInsideManagedState.
    fs.symlinkSync("loop-b", path.join(repo, "loop-a"));
    fs.symlinkSync("loop-a", path.join(repo, "loop-b"));
    const loopRes = isInsideManagedState("loop-a", repo, paths);
    assert.equal(loopRes.managed, true);
    assert.equal(loopRes.indeterminate, true);
  });

  test("isProtectedPath denies writes into snapshot/, config/, ledger/, secrets/", () => {
    const { paths, repo, ledger } = makeWorkspace();
    try {
      const cases: [string, string][] = [
        [path.join(paths.snapshotDir, "file.txt"), "snapshot"],
        [paths.snapshotDir, "snapshot"],
        [path.join(paths.configDir, "neul.json"), "config"],
        [path.join(paths.ledgerDir, "neul.db"), "ledger"],
        [path.join(paths.sessionsDir, "pi-durable.db"), "ledger"],
        [path.join(paths.secretsDir, "token"), "secrets"],
        [path.join(paths.secretsDir, "deep", "not", "yet", "there"), "secrets"],
        ["../state/config/x.json", "config"],
        ["./sub/../../state/ledger/neul.db", "ledger"],
        ["../state/snapshot/../secrets/key", "secrets"],
      ];
      for (const [target, area] of cases) {
        const result = isProtectedPath(target, repo, paths, "write");
        assert.equal(result.protected, true, target);
        assert.equal(result.area, area, target);
      }
    } finally {
      ledger.close();
    }
  });

  test("isProtectedPath follows symlinks into protected directories", () => {
    const { paths, repo, ledger } = makeWorkspace();
    try {
      fs.symlinkSync(paths.secretsDir, path.join(repo, "innocent"));
      fs.symlinkSync(paths.configDir, path.join(repo, "cfg"));
      fs.writeFileSync(path.join(paths.configDir, "real.json"), "{}");
      fs.symlinkSync(path.join(paths.configDir, "real.json"), path.join(repo, "settings.json"));
      assert.deepEqual(
        [isProtectedPath("innocent/new-file", repo, paths, "write").area, isProtectedPath("innocent/new-file", repo, paths, "read").area],
        ["secrets", "secrets"],
      );
      assert.equal(isProtectedPath("cfg/a/b.json", repo, paths, "write").area, "config");
      assert.equal(isProtectedPath("settings.json", repo, paths, "write").area, "config");
      assert.equal(isProtectedPath("settings.json", repo, paths, "read").protected, false);

      // The state root itself reached through a symlinked spelling.
      const alias = path.join(path.dirname(repo), "state-alias");
      fs.symlinkSync(paths.root, alias);
      assert.equal(isProtectedPath(path.join(alias, "ledger", "neul.db"), repo, paths, "write").area, "ledger");
    } finally {
      ledger.close();
    }
  });

  test("isProtectedPath follows dangling symlinks into protected directories", () => {
    const { paths, repo, ledger } = makeWorkspace();
    try {
      // Targets that do not exist yet: realpath would fail, so resolution must walk the links itself.
      fs.symlinkSync(path.join(paths.configDir, "future.json"), path.join(repo, "dangling-config"));
      fs.symlinkSync(path.join(paths.secretsDir, "future-token"), path.join(repo, "dangling-secret"));
      // A relative dangling link, and a chain of links ending in a dangling one.
      fs.symlinkSync(path.relative(repo, path.join(paths.ledgerDir, "nope", "x.db")), path.join(repo, "dangling-rel"));
      fs.symlinkSync("dangling-secret", path.join(repo, "chain"));
      assert.equal(fs.existsSync(path.join(repo, "dangling-config")), false);

      const cfg = isProtectedPath("dangling-config", repo, paths, "write");
      assert.deepEqual(cfg, { protected: true, area: "config", resolvedPath: path.join(paths.configDir, "future.json") });
      const secret = isProtectedPath("dangling-secret", repo, paths, "read");
      assert.deepEqual(secret, { protected: true, area: "secrets", resolvedPath: path.join(paths.secretsDir, "future-token") });
      assert.equal(isProtectedPath("dangling-secret", repo, paths, "write").area, "secrets");
      assert.equal(isProtectedPath("dangling-rel", repo, paths, "write").area, "ledger");
      assert.equal(isProtectedPath("chain", repo, paths, "read").area, "secrets");
      // Dangling link to an unprotected place stays allowed.
      fs.symlinkSync(path.join(repo, "later.txt"), path.join(repo, "dangling-ok"));
      assert.deepEqual(isProtectedPath("dangling-ok", repo, paths, "write"), {
        protected: false,
        resolvedPath: path.join(repo, "later.txt"),
      });
    } finally {
      ledger.close();
    }
  });

  test("isProtectedPath fails closed on symlink loops", () => {
    const { paths, repo, ledger } = makeWorkspace();
    try {
      fs.symlinkSync("loop-b", path.join(repo, "loop-a"));
      fs.symlinkSync("loop-a", path.join(repo, "loop-b"));
      fs.symlinkSync("self", path.join(repo, "self"));
      for (const target of ["loop-a", "loop-b/child.txt", "self"]) {
        for (const mode of ["read", "write"] as const) {
          const result = isProtectedPath(target, repo, paths, mode);
          assert.equal(result.protected, true, `${target} ${mode}`);
          assert.equal(result.indeterminate, true, `${target} ${mode}`);
          assert.equal(result.area, undefined);
        }
      }
      // A long but finite chain (< 40 hops) still resolves normally.
      let prev = "end.txt";
      for (let i = 0; i < 30; i++) {
        fs.symlinkSync(prev, path.join(repo, `hop${i}`));
        prev = `hop${i}`;
      }
      assert.deepEqual(isProtectedPath(prev, repo, paths, "write"), { protected: false, resolvedPath: path.join(repo, "end.txt") });
    } finally {
      ledger.close();
    }
  });

  test("isProtectedPath allows writes in a normal repo and in non-protected state dirs", () => {
    const { paths, repo, ledger } = makeWorkspace();
    try {
      for (const target of ["src/index.ts", "./README.md", path.join(repo, "new", "file.txt"), "../state-not-really/config/x"]) {
        assert.equal(isProtectedPath(target, repo, paths, "write").protected, false, target);
      }
      for (const dir of [paths.artifactsDir, paths.projectsDir, paths.worktreesDir]) {
        assert.equal(isProtectedPath(path.join(dir, "x"), repo, paths, "write").protected, false, dir);
      }
      // Sibling directories that merely share a prefix are not protected.
      assert.equal(isProtectedPath(`${paths.configDir}-backup/x`, repo, paths, "write").protected, false);
      assert.equal(isProtectedPath(`${paths.secretsDir}2`, repo, paths, "read").protected, false);
    } finally {
      ledger.close();
    }
  });

  test("isProtectedPath denies reads only inside secrets/", () => {
    const { paths, repo, ledger } = makeWorkspace();
    try {
      for (const target of [path.join(paths.secretsDir, "token"), paths.secretsDir, "../state/secrets/key", "../state/config/../secrets/key"]) {
        const result = isProtectedPath(target, repo, paths, "read");
        assert.equal(result.protected, true, target);
        assert.equal(result.area, "secrets");
      }
      for (const target of [
        path.join(paths.configDir, "neul.json"),
        path.join(paths.ledgerDir, "neul.db"),
        path.join(paths.snapshotDir, "x"),
        "src/index.ts",
        "README.md",
      ]) {
        assert.equal(isProtectedPath(target, repo, paths, "read").protected, false, target);
      }
    } finally {
      ledger.close();
    }
  });

  describe("evaluateToolCall path normalization", () => {
    let ws: Workspace;
    let pm: PluginManager;
    let conv: ConversationScope;
    const originalHome = process.env["HOME"];

    before(async () => {
      ws = makeWorkspace();
      pm = new PluginManager();
      await pm.activate([
        plugin(manifest("files", { privacyTier: "private", capabilities: ["fs.read", "fs.write"] }), (ctx) => {
          ctx.registerTool(testTool("read", []));
          ctx.registerTool(testTool("write", []));
          ctx.registerTool(testTool("edit", []));
          ctx.registerTool(testTool("grep", []));
          ctx.registerTool(testTool("find", []));
        }),
      ]);
      conv = { scope: mintRef("chat"), privacyTier: "public", cwd: ws.repo };
    });

    after(() => {
      if (originalHome === undefined) delete process.env["HOME"];
      else process.env["HOME"] = originalHome;
      ws.ledger.close();
    });

    const evaluate = (tool: string, p: string) =>
      evaluateToolCall({ statePaths: ws.paths, ledger: ws.ledger, pluginManager: pm }, conv, tool, { path: p, content: "x" });

    test("blocks @-prefixed paths", () => {
      assert.equal(evaluate("read", `@${path.join(ws.paths.secretsDir, "token")}`).allowed, false);
      assert.equal(evaluate("write", "@../state/config/neul.json").allowed, false);
      assert.equal(evaluate("edit", `@${path.join(ws.paths.ledgerDir, "neul.db")}`).allowed, false);
      assert.equal(evaluate("write", "@src/ok.ts").allowed, true);
    });

    test("blocks file URLs that resolve into protected state, including percent-encoded paths", () => {
      const secretUrl = pathToFileURL(path.join(ws.paths.secretsDir, "token")).href;
      for (const [tool, target, area] of [
        ["read", secretUrl, "secrets"],
        ["read", `@${secretUrl.replace("/secrets/", "/%73ecrets/")}`, "secrets"],
        ["write", pathToFileURL(path.join(ws.paths.configDir, "settings.json")).href.replace("/config/", "/%63onfig/"), "config"],
      ] as const) {
        const decision = evaluate(tool, target);
        assert.equal(decision.allowed, false, target);
        assert.equal(decision.detail?.area, area);
      }
      assert.equal(evaluate("read", pathToFileURL(path.join(ws.repo, "notes.txt")).href).allowed, true);
    });

    test("read-like tools require resolve_ref for artifact and job output paths", () => {
      for (const tool of ["read", "grep", "find"]) {
        assert.equal(evaluate(tool, ws.repo).allowed, true, tool);
        for (const dir of [ws.paths.artifactsDir, ws.paths.jobsDir]) {
          for (const target of [dir, path.join(dir, "output.txt")]) {
            const decision = evaluate(tool, target);
            assert.equal(decision.allowed, false, `${tool}: ${target}`);
            assert.match(decision.reason, /Use resolve_ref/);
          }
        }
      }
    });

    test("blocks ~ and ~/ paths that resolve into protected state", () => {
      process.env["HOME"] = ws.base;
      assert.equal(os.homedir(), ws.base);
      assert.equal(evaluate("read", "~/state/secrets/token").allowed, false);
      assert.equal(evaluate("write", "@~/state/snapshot/x").allowed, false);
      assert.equal(evaluate("write", "~/state/config/x").allowed, false);
      assert.equal(evaluate("write", "~/repo/fine.txt").allowed, true);
      // `~` itself is the home directory, which is not protected.
      assert.equal(evaluate("read", "~").allowed, true);
    });

    test("blocks unicode-space spellings of protected paths", () => {
      const spaced = path.join(ws.base, "my state");
      const paths = ensureStateDir(spaced);
      const spacedWs = { statePaths: paths, ledger: ws.ledger, pluginManager: pm };
      for (const space of [" ", " ", " ", "　"]) {
        const target = path.join(ws.base, `my${space}state`, "secrets", "token");
        const d = evaluateToolCall(spacedWs, conv, "read", { path: target });
        assert.equal(d.allowed, false, JSON.stringify(space));
        const w = evaluateToolCall(spacedWs, conv, "write", { path: `@${path.join(ws.base, `my${space}state`, "config", "x")}` });
        assert.equal(w.allowed, false, JSON.stringify(space));
      }
      assert.equal(evaluateToolCall(spacedWs, conv, "read", { path: path.join(paths.configDir, "x") }).allowed, true);
    });

    test("requires a string path for guarded tools", () => {
      assert.equal(evaluateToolCall({ statePaths: ws.paths, ledger: ws.ledger, pluginManager: pm }, conv, "read", {}).allowed, false);
      assert.equal(evaluateToolCall({ statePaths: ws.paths, ledger: ws.ledger, pluginManager: pm }, conv, "write", { path: 3 }).allowed, false);
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 3. Canonical refs and access control
// ---------------------------------------------------------------------------------------------------------------

describe("canonical refs", () => {
  test("REF_KINDS lists exactly the seven kinds", () => {
    assert.deepEqual([...REF_KINDS].sort(), ["artifact", "chat", "decision", "job", "project", "task", "worker"]);
    assert.deepEqual([...UUID_REF_KINDS].sort(), ["artifact", "chat", "decision", "job", "task", "worker"]);
  });

  test("mintRef produces parseable lowercase-UUID refs for every UUID kind", () => {
    for (const kind of UUID_REF_KINDS) {
      const ref = mintRef(kind);
      const parsed = parseRef(ref);
      assert.ok(parsed, ref);
      assert.equal(parsed.kind, kind);
      assert.match(parsed.id, UUID_RE);
      assert.equal(parsed.ref, ref);
      assert.equal(isCanonicalRef(ref), true);
    }
    assert.throws(() => mintRef("project" as never), TypeError);
  });

  test("project refs use strict slugs", () => {
    assert.equal(projectRef("neul"), "project:neul");
    assert.deepEqual(parseRef("project:my-app-2"), { ref: "project:my-app-2", kind: "project", id: "my-app-2" });
    assert.ok(parseRef(`project:${"a".repeat(63)}`));
    for (const slug of ["", "Neul", "-neul", "my_app", "my app", "my.app", "a".repeat(64), "ünicode", "neul\n"]) {
      assert.equal(parseRef(`project:${slug}`), undefined, JSON.stringify(slug));
      assert.throws(() => projectRef(slug), TypeError, JSON.stringify(slug));
    }
  });

  test("UUID refs require strict lowercase UUIDs and a single colon", () => {
    const id = crypto.randomUUID();
    assert.ok(parseRef(`chat:${id}`));
    for (const raw of [
      `chat:${id.toUpperCase()}`,
      `chat:${id.replaceAll("-", "")}`,
      `chat:{${id}}`,
      `chat:${id}:extra`,
      `chat::${id}`,
      `:${id}`,
      `chat:`,
      `chat`,
      `Chat:${id}`,
      ` chat:${id}`,
      `chat:${id} `,
      `chat:${id}\n`,
      `unknown:${id}`,
      `chat:not-a-uuid`,
      `task:project:neul`,
      `project:neul:extra`,
      `chat/${id}`,
    ]) {
      assert.equal(parseRef(raw), undefined, JSON.stringify(raw));
      assert.equal(isCanonicalRef(raw), false, JSON.stringify(raw));
    }
    assert.equal(isCanonicalRef(42), false);
    assert.equal(parseRef(undefined as unknown as string), undefined);
  });

  test("formatDisplayAlias renders every kind", () => {
    const id = "0123abcd-4567-4890-a123-456789abcdef";
    assert.equal(formatDisplayAlias("project:neul"), "#neul");
    assert.equal(formatDisplayAlias(`chat:${id}`), "chat:0123abcd");
    assert.equal(formatDisplayAlias(`task:${id}`), "task/0123abcd");
    assert.equal(formatDisplayAlias(`task:${id}`, { projectSlug: "neul" }), "#neul/0123abcd");
    assert.equal(formatDisplayAlias(`worker:${id}`), "worker/0123abcd");
    assert.equal(formatDisplayAlias(`worker:${id}`, { role: "impl" }), "@impl/0123abcd");
    assert.equal(formatDisplayAlias(`job:${id}`), "job/0123abcd");
    assert.equal(formatDisplayAlias(`artifact:${id}`), "artifact/0123abcd");
    assert.equal(formatDisplayAlias(`decision:${id}`), "decision/0123abcd");
    assert.throws(() => formatDisplayAlias("chat:nope"), TypeError);
    assert.throws(() => formatDisplayAlias(`chat:${id}:x`), TypeError);
  });

  describe("Ledger.resolveRef access control", () => {
    let ws: Workspace;
    const scopeA = mintRef("chat");
    const scopeB = mintRef("chat");
    const privateRef = mintRef("artifact");
    const publicRef = mintRef("task");

    before(() => {
      ws = makeWorkspace();
      ws.ledger.registerRef({ ref: privateRef, scope: scopeA, privacyTier: "private", metadata: { n: 1 } });
      ws.ledger.registerRef({ ref: publicRef, scope: scopeA, privacyTier: "public", metadata: { n: 2 } });
    });
    after(() => ws.ledger.close());

    const denied = (ref: string, caller: CallerScope, reason: string) => {
      let readerCalled = false;
      assert.throws(
        () =>
          ws.ledger.resolveRef(ref, caller, () => {
            readerCalled = true;
            return { content: "secret", truncated: false, totalBytes: 6 };
          }),
        (error: unknown) => error instanceof RefAccessDeniedError && error.reason === reason && error.ref === ref,
        `${ref} → ${reason}`,
      );
      assert.equal(readerCalled, false, "excerpt reader must not run on a denial");
    };

    test("holding a ref grants no access", () => {
      denied(privateRef, { scope: scopeB, privacyTier: "private" }, "scope_unauthorized");
      denied(publicRef, { scope: scopeB, privacyTier: "private" }, "scope_unauthorized");
      denied(publicRef, { scope: scopeB, privacyTier: "public", allowedScopes: [mintRef("chat")] }, "scope_unauthorized");
    });

    test("denies invalid and missing refs", () => {
      const caller: CallerScope = { scope: scopeA, privacyTier: "private", allowedScopes: ["*"] };
      denied("artifact:NOT-A-UUID", caller, "invalid_ref");
      denied(`artifact:${crypto.randomUUID().toUpperCase()}`, caller, "invalid_ref");
      denied("garbage", caller, "invalid_ref");
      denied(mintRef("artifact"), caller, "not_found");
      denied("project:unregistered", caller, "not_found");
    });

    test("denies under-tier callers", () => {
      denied(privateRef, { scope: scopeA, privacyTier: "public" }, "privacy_tier");
      denied(privateRef, { scope: scopeB, privacyTier: "public", allowedScopes: ["*"] }, "privacy_tier");
    });

    test("allows authorized scope with sufficient tier", () => {
      const priv: CallerScope = { scope: scopeA, privacyTier: "private" };
      const resolvedPrivate = ws.ledger.resolveRef(privateRef, priv, () => ({ content: "hi", truncated: false, totalBytes: 2 }));
      assert.equal(resolvedPrivate.ref, privateRef);
      assert.equal(resolvedPrivate.kind, "artifact");
      assert.equal(resolvedPrivate.scope, scopeA);
      assert.equal(resolvedPrivate.privacyTier, "private");
      assert.equal(resolvedPrivate.id, parseRef(privateRef)!.id);
      assert.deepEqual(resolvedPrivate.metadata, { n: 1 });
      assert.deepEqual(resolvedPrivate.excerpt, { content: "hi", truncated: false, totalBytes: 2 });

      const resolvedPublic = ws.ledger.resolveRef(publicRef, priv);
      assert.equal(resolvedPublic.privacyTier, "public");
      assert.equal(resolvedPublic.excerpt, undefined);

      assert.equal(ws.ledger.resolveRef(publicRef, { scope: scopeA, privacyTier: "public" }).ref, publicRef);
      assert.equal(ws.ledger.resolveRef(publicRef, { scope: scopeB, privacyTier: "public", allowedScopes: [scopeA] }).ref, publicRef);
      assert.equal(ws.ledger.resolveRef(privateRef, { scope: scopeB, privacyTier: "private", allowedScopes: ["*"] }).ref, privateRef);
    });

    test("registerRef is idempotent and rejects invalid refs and tiers", () => {
      const again = ws.ledger.registerRef({ ref: privateRef, scope: scopeA, privacyTier: "private" });
      assert.equal(again.scope, scopeA);
      assert.equal(again.privacyTier, "private");
      // A mismatched re-registration is a conflict, never a silent return of the original record.
      assert.throws(() => ws.ledger.registerRef({ ref: privateRef, scope: scopeB, privacyTier: "public" }), RefConflictError);
      assert.equal(ws.ledger.getRefRecord(privateRef)?.scope, scopeA);
      assert.throws(() => ws.ledger.registerRef({ ref: "chat:bad" as `chat:${string}`, scope: scopeA, privacyTier: "public" }), RefAccessDeniedError);
      assert.throws(
        () => ws.ledger.registerRef({ ref: mintRef("job"), scope: scopeA, privacyTier: "secret" as PrivacyTier }),
        TypeError,
      );
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 4. Artifacts
// ---------------------------------------------------------------------------------------------------------------

describe("artifacts", () => {
  let ws: Workspace;
  let store: ArtifactStore;
  const scope = mintRef("chat");

  before(() => {
    ws = makeWorkspace();
    store = new ArtifactStore(ws.paths.artifactsDir, ws.ledger);
  });
  after(() => ws.ledger.close());

  test("write stores an immutable 0400 blob with SHA-256 and byte size and registers the ref", () => {
    const content = "héllo, 세계 🌍\n";
    const record = store.write({ content, scope, privacyTier: "private", label: "greeting", mediaType: "text/plain" });
    const bytes = Buffer.from(content, "utf8");
    assert.match(record.ref, new RegExp(`^${ARTIFACT_REF_RE.source}$`));
    assert.equal(record.path, path.join(ws.paths.artifactsDir, parseRef(record.ref)!.id));
    assert.equal(path.dirname(record.path), ws.paths.artifactsDir);
    assert.equal(record.size, bytes.length);
    assert.notEqual(record.size, content.length);
    assert.equal(record.sha256, crypto.createHash("sha256").update(bytes).digest("hex"));
    assert.equal(fs.statSync(record.path).mode & 0o777, 0o400);
    assert.deepEqual(fs.readFileSync(record.path), bytes);
    assert.deepEqual(store.read(record.ref), bytes);
    assert.equal(store.pathFor(record.ref), record.path);
    // No temp files left behind.
    assert.deepEqual(fs.readdirSync(ws.paths.artifactsDir).filter((f) => f.endsWith(".tmp")), []);

    const resolved = ws.ledger.resolveRef(record.ref, { scope, privacyTier: "private" });
    assert.deepEqual(resolved.metadata, { sha256: record.sha256, size: record.size, label: "greeting", mediaType: "text/plain" });
    assert.throws(() => ws.ledger.resolveRef(record.ref, { scope, privacyTier: "public" }), RefAccessDeniedError);

    if (process.getuid?.() !== 0) {
      assert.throws(() => fs.writeFileSync(record.path, "tampered"), { code: "EACCES" });
    }
    assert.throws(() => store.pathFor("chat:" + crypto.randomUUID()), TypeError);
    assert.throws(() => store.pathFor("artifact:../../etc/passwd"), TypeError);
  });

  test("write accepts binary content", () => {
    const data = new Uint8Array([0, 255, 1, 254]);
    const record = store.write({ content: data, scope, privacyTier: "public" });
    assert.equal(record.size, 4);
    assert.deepEqual(new Uint8Array(store.read(record.ref)), data);
  });

  test("utf8SafePrefix never splits a multi-byte sequence", () => {
    const buf = Buffer.from("a가🌍", "utf8"); // 1 + 3 + 4 bytes
    assert.equal(buf.length, 8);
    const expected = ["", "a", "a", "a", "a가", "a가", "a가", "a가", "a가🌍"];
    for (let n = 0; n <= 8; n++) assert.equal(utf8SafePrefix(buf, n).toString("utf8"), expected[n], `maxBytes=${n}`);
    assert.equal(utf8SafePrefix(buf, 100).length, 8);
    assert.equal(utf8SafePrefix(new Uint8Array(buf), 4).toString("utf8"), "a가");
  });

  test("readExcerpt truncates on UTF-8 boundaries", () => {
    const record = store.write({ content: "가나다라", scope, privacyTier: "public" }); // 12 bytes
    for (const [maxBytes, content] of [
      [0, ""],
      [2, ""],
      [3, "가"],
      [4, "가"],
      [5, "가"],
      [6, "가나"],
      [11, "가나다"],
    ] as const) {
      const ex = store.readExcerpt(record.ref, maxBytes);
      assert.equal(ex.content, content, `maxBytes=${maxBytes}`);
      assert.equal(ex.truncated, true);
      assert.equal(ex.totalBytes, 12);
      assert.ok(!ex.content.includes("�"));
    }
    assert.deepEqual(store.readExcerpt(record.ref, 12), { content: "가나다라", truncated: false, totalBytes: 12 });
    assert.deepEqual(store.readExcerpt(record.ref), { content: "가나다라", truncated: false, totalBytes: 12 });
  });

  test("boundToolOutput leaves short output unmodified", () => {
    const before = fs.readdirSync(ws.paths.artifactsDir).length;
    for (const text of ["", "short", "가".repeat(10)]) {
      const maxBytes = Buffer.byteLength(text, "utf8");
      assert.deepEqual(store.boundToolOutput(text, { scope, privacyTier: "public", maxBytes: Math.max(maxBytes, 1) }), {
        text,
        truncated: false,
      });
    }
    assert.equal(fs.readdirSync(ws.paths.artifactsDir).length, before, "no artifact for short output");
  });

  test("boundToolOutput stores long multi-byte output as an artifact with a bounded excerpt and notice", () => {
    const text = "로그 줄 🌍 ".repeat(500) + "끝";
    const totalBytes = Buffer.byteLength(text, "utf8");
    for (const maxBytes of [300, 301, 302, 303, 1000]) {
      const bounded = store.boundToolOutput(text, { scope, privacyTier: "private", maxBytes, label: "bash" });
      assert.equal(bounded.truncated, true);
      assert.ok(bounded.artifactRef);
      assert.match(bounded.artifactRef, new RegExp(`^${ARTIFACT_REF_RE.source}$`));
      assert.ok(Buffer.byteLength(bounded.text, "utf8") <= maxBytes, `fits in ${maxBytes}`);
      assert.ok(bounded.text.includes(bounded.artifactRef), "notice names the canonical ref");
      assert.ok(bounded.text.includes(`of ${totalBytes} bytes`));
      assert.ok(!bounded.text.includes("�"), "no broken characters");
      const shown = bounded.text.slice(0, bounded.text.indexOf("\n[output truncated"));
      assert.ok(shown.length > 0);
      assert.ok(text.startsWith(shown), "excerpt is a prefix of the original");
      assert.ok(bounded.text.includes(`showing ${Buffer.byteLength(shown, "utf8")} of`));
      assert.equal(store.read(bounded.artifactRef).toString("utf8"), text, "artifact holds the full output");
      const resolved = ws.ledger.resolveRef(bounded.artifactRef, { scope, privacyTier: "private" });
      assert.equal((resolved.metadata as { size: number }).size, totalBytes);
      assert.throws(() => ws.ledger.resolveRef(bounded.artifactRef!, { scope, privacyTier: "public" }), RefAccessDeniedError);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 5. SQLite ledger
// ---------------------------------------------------------------------------------------------------------------

describe("SQLite ledger", () => {
  let ws: Workspace;
  before(() => {
    ws = makeWorkspace();
  });
  after(() => ws.ledger.close());

  test("opens with WAL, synchronous=FULL and foreign keys", () => {
    const pragmas = ws.ledger.getPragmas();
    assert.equal(pragmas.journalMode, "wal");
    assert.equal(pragmas.synchronous, 2);
    assert.equal(pragmas.foreignKeys, true);
    assert.equal(pragmas.busyTimeout, 5000);
  });

  test("canonicalJson is key-order insensitive", () => {
    const a = { b: 1, a: { d: [3, { f: 1, e: 2 }], c: "x" }, z: undefined };
    const b = { a: { c: "x", d: [3, { e: 2, f: 1 }] }, b: 1 };
    assert.equal(canonicalJson(a), canonicalJson(b));
    assert.equal(canonicalJson(a), '{"a":{"c":"x","d":[3,{"e":2,"f":1}]},"b":1}');
    assert.equal(hashPayload(a), hashPayload(b));
    assert.match(hashPayload(a), /^[0-9a-f]{64}$/);
    assert.notEqual(hashPayload({ a: 1 }), hashPayload({ a: 2 }));
    assert.notEqual(hashPayload([1, 2]), hashPayload([2, 1]));
    assert.equal(canonicalJson([undefined, NaN]), "[null,null]");
    assert.throws(() => canonicalJson({ n: 1n }), TypeError);
  });

  test("canonicalJson encodes sparse array holes as null (valid JSON)", () => {
    // eslint-disable-next-line no-sparse-arrays
    const sparse = [1, , 3];
    const holes = new Array(2);
    assert.equal(canonicalJson(sparse), "[1,null,3]");
    assert.equal(canonicalJson(holes), "[null,null]");
    assert.equal(canonicalJson({ a: [, "x"] }), '{"a":[null,"x"]}');
    assert.deepEqual(JSON.parse(canonicalJson(sparse)), [1, null, 3]);
    assert.equal(hashPayload(sparse), hashPayload([1, null, 3]));

    const scope = mintRef("chat");
    const ref = mintRef("task");
    const recorded = ws.ledger.recordCommand({ id: "sparse", scope, type: "t", payload: { list: holes }, expectedVersion: null, ref });
    assert.equal(recorded.outcome, "recorded");
    assert.deepEqual(ws.ledger.getCommand(scope, "sparse")?.payload, { list: [null, null] });
    // The stored hash is the SHA-256 of exactly the stored text.
    assert.equal(
      recorded.command.payloadHash,
      crypto.createHash("sha256").update('{"list":[null,null]}', "utf8").digest("hex"),
    );
  });

  test("recordCommand conflicts when the same (scope, id, payload) is retried with a different type", () => {
    const scope = mintRef("chat");
    const ref = mintRef("task");
    ws.ledger.recordCommand({ id: "typed", scope, type: "task.create", payload: { a: 1 }, expectedVersion: 0, ref });
    const eventsBefore = ws.ledger.listEvents().length;
    assert.throws(
      () => ws.ledger.recordCommand({ id: "typed", scope, type: "task.delete", payload: { a: 1 }, expectedVersion: 0, ref }),
      (error: unknown) => error instanceof CommandConflictError && error.id === "typed" && error.payloadHash === error.existingPayloadHash,
    );
    assert.equal(ws.ledger.getCommand(scope, "typed")?.type, "task.create");
    assert.equal(ws.ledger.getScopeVersion(scope), 1);
    assert.equal(ws.ledger.listEvents().length, eventsBefore);
    assert.equal(
      ws.ledger.recordCommand({ id: "typed", scope, type: "task.create", payload: { a: 1 }, expectedVersion: 0, ref }).outcome,
      "deduplicated",
    );
  });

  test("listCommandsByStatus replays in durable recording (rowid) order, even within one millisecond", (t) => {
    const base = makeTempDir();
    const ledger = new Ledger(path.join(base, "neul.db"));
    try {
      t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-01T00:00:00.000Z") });
      // Scopes and ids chosen so that (created_at, scope, id) order would differ from insertion order.
      const inserts: [string, string][] = [
        ["chat:ffffffff-ffff-4fff-8fff-ffffffffffff", "z"],
        ["chat:00000000-0000-4000-8000-000000000000", "y"],
        ["chat:88888888-8888-4888-8888-888888888888", "a"],
        ["chat:00000000-0000-4000-8000-000000000000", "b"],
      ];
      for (const [scope, id] of inserts) {
        ledger.recordCommand({ id, scope, type: "t", payload: null, expectedVersion: null, ref: scope });
      }
      t.mock.timers.reset();
      const listed = ledger.listCommandsByStatus("recorded");
      assert.equal(new Set(listed.map((c) => c.createdAt)).size, 1, "all recorded in the same millisecond");
      assert.deepEqual(listed.map((c) => [c.scope, c.id]), inserts);
      // Ordering is by recording, not by status change.
      ledger.markDispatched(inserts[0]![0], inserts[0]![1], inserts[0]![0]);
      assert.deepEqual(ledger.listCommandsByStatus(["dispatched", "recorded"]).map((c) => [c.scope, c.id]), inserts);
    } finally {
      ledger.close();
    }
  });

  test("resolveDecision completes the command only when its last open decision is resolved", () => {
    const scope = mintRef("chat");
    const ref = mintRef("task");
    ws.ledger.recordCommand({ id: "multi", scope, type: "file.write", payload: {}, expectedVersion: null, ref });
    ws.ledger.markDispatched(scope, "multi", ref);
    const base = { scope, id: "multi", ref, details: null, privacyTier: "private" as const };
    const d1 = ws.ledger.markUncertainAndOpenDecision({ ...base, decisionKind: "kind-a" }).decision;
    const d2 = ws.ledger.markUncertainAndOpenDecision({ ...base, decisionKind: "kind-b" }).decision;
    ws.ledger.resolveDecision(d1.ref, "first", { partial: true });
    assert.equal(ws.ledger.getCommand(scope, "multi")?.status, "uncertain");
    assert.equal(ws.ledger.getCommand(scope, "multi")?.result, null);
    assert.equal(ws.ledger.listEvents({ type: "command.completed", ref }).length, 0);
    ws.ledger.resolveDecision(d2.ref, "second", { done: true });
    assert.equal(ws.ledger.getCommand(scope, "multi")?.status, "completed");
    assert.deepEqual(ws.ledger.getCommand(scope, "multi")?.result, { done: true });
    assert.equal(ws.ledger.listEvents({ type: "command.completed", ref }).length, 1);
  });

  test("registerRef rejects re-registration with a different scope or privacy tier", () => {
    const scope = mintRef("chat");
    const ref = mintRef("artifact");
    const first = ws.ledger.registerRef({ ref, scope, privacyTier: "private", metadata: { v: 1 } });
    // Same scope and tier: idempotent, original record kept.
    assert.deepEqual(ws.ledger.registerRef({ ref, scope, privacyTier: "private", metadata: { v: 2 } }), first);
    assert.throws(() => ws.ledger.registerRef({ ref, scope: mintRef("chat"), privacyTier: "private" }), RefConflictError);
    assert.throws(() => ws.ledger.registerRef({ ref, scope, privacyTier: "public" }), RefConflictError);
    assert.deepEqual(ws.ledger.getRefRecord(ref), first);
  });

  test("getOrCreateWorkerSession rejects a different privacy tier or conversation for an existing session", () => {
    const scope = mintRef("chat");
    const worker = ws.ledger.getOrCreateWorkerSession({ scope, role: "impl", privacyTier: "private", sessionKey: "s", conversationId: 9001 });
    assert.throws(
      () => ws.ledger.getOrCreateWorkerSession({ scope, role: "impl", privacyTier: "public", sessionKey: "s" }),
      WorkerSessionConflictError,
    );
    assert.throws(
      () => ws.ledger.getOrCreateWorkerSession({ scope, role: "impl", privacyTier: "private", sessionKey: "s", conversationId: 9002 }),
      WorkerSessionConflictError,
    );
    assert.equal(ws.ledger.getWorkerSessionByConversationId(9002), undefined);
    // Matching inputs (with or without the conversation) still return the same session.
    assert.equal(ws.ledger.getOrCreateWorkerSession({ scope, role: "impl", privacyTier: "private", sessionKey: "s" }).workerRef, worker.workerRef);
    assert.equal(
      ws.ledger.getOrCreateWorkerSession({ scope, role: "impl", privacyTier: "private", sessionKey: "s", conversationId: 9001 }).workerRef,
      worker.workerRef,
    );
  });

  test("recordCommand atomically stores the command, a command.recorded event and the scope version", () => {
    const scope = mintRef("chat");
    const ref = mintRef("task");
    assert.equal(ws.ledger.getScopeVersion(scope), 0);
    const result = ws.ledger.recordCommand({ id: "c1", scope, type: "task.create", payload: { title: "x" }, expectedVersion: 0, ref });
    assert.equal(result.outcome, "recorded");
    assert.ok(result.outcome === "recorded");
    assert.equal(result.version, 1);
    assert.equal(result.command.status, "recorded");
    assert.equal(result.command.payloadHash, hashPayload({ title: "x" }));
    assert.equal(ws.ledger.getScopeVersion(scope), 1);
    const stored = ws.ledger.getCommand(scope, "c1");
    assert.deepEqual(stored?.payload, { title: "x" });
    const events = ws.ledger.listEvents({ ref });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.type, "command.recorded");
    assert.equal(events[0]!.commandId, "c1");
    assert.deepEqual(events[0]!.data, {
      scope,
      type: "task.create",
      payloadHash: hashPayload({ title: "x" }),
      expectedVersion: 0,
      version: 1,
    });

    // A failing version check leaves nothing behind (rolled back as one transaction).
    const totalEvents = ws.ledger.listEvents().length;
    assert.throws(
      () => ws.ledger.recordCommand({ id: "c2", scope, type: "task.create", payload: {}, expectedVersion: 0, ref }),
      (error: unknown) => error instanceof VersionConflictError && error.expectedVersion === 0 && error.actualVersion === 1,
    );
    assert.equal(ws.ledger.getCommand(scope, "c2"), undefined);
    assert.equal(ws.ledger.getScopeVersion(scope), 1);
    assert.equal(ws.ledger.listEvents().length, totalEvents);

    // expectedVersion null skips the check but still bumps the version.
    const unchecked = ws.ledger.recordCommand({ id: "c3", scope, type: "note", payload: null, expectedVersion: null, ref });
    assert.ok(unchecked.outcome === "recorded");
    assert.equal(unchecked.version, 2);
  });

  test("retries deduplicate by (scope, id, payloadHash); a different payload conflicts", () => {
    const scope = mintRef("chat");
    const ref = mintRef("task");
    const first = ws.ledger.recordCommand({ id: "same", scope, type: "t", payload: { a: 1, b: [1, 2] }, expectedVersion: 0, ref });
    assert.equal(first.outcome, "recorded");
    ws.ledger.recordCommand({ id: "other", scope, type: "t", payload: {}, expectedVersion: 1, ref });
    assert.equal(ws.ledger.getScopeVersion(scope), 2);
    const eventsBefore = ws.ledger.listEvents().length;

    // Same command retried with reordered keys and the now-stale expectedVersion 0: deduplicated, no version error.
    const retry = ws.ledger.recordCommand({ id: "same", scope, type: "t", payload: { b: [1, 2], a: 1 }, expectedVersion: 0, ref });
    assert.equal(retry.outcome, "deduplicated");
    assert.equal(retry.command.id, "same");
    assert.equal(retry.command.payloadHash, first.command.payloadHash);
    assert.equal(ws.ledger.getScopeVersion(scope), 2);
    assert.equal(ws.ledger.listEvents().length, eventsBefore);

    assert.throws(
      () => ws.ledger.recordCommand({ id: "same", scope, type: "t", payload: { a: 2, b: [1, 2] }, expectedVersion: 2, ref }),
      (error: unknown) => error instanceof CommandConflictError && error.id === "same" && error.scope === scope,
    );
    assert.equal(ws.ledger.getScopeVersion(scope), 2);
    assert.equal(ws.ledger.listEvents().length, eventsBefore);

    // Same id in a different scope is a different command.
    const otherScope = mintRef("chat");
    assert.equal(
      ws.ledger.recordCommand({ id: "same", scope: otherScope, type: "t", payload: { a: 2 }, expectedVersion: 0, ref }).outcome,
      "recorded",
    );

    // Stale expectedVersion for a new command throws.
    assert.throws(
      () => ws.ledger.recordCommand({ id: "new", scope, type: "t", payload: {}, expectedVersion: 1, ref }),
      VersionConflictError,
    );
  });

  test("markUncertainAndOpenDecision opens at most one decision per (scope, id, kind); resolveDecision is single-shot", () => {
    const scope = mintRef("chat");
    const ref = mintRef("task");
    ws.ledger.recordCommand({ id: "w1", scope, type: "file.write", payload: { path: "a" }, expectedVersion: null, ref });
    ws.ledger.markDispatched(scope, "w1", ref);

    const input = { scope, id: "w1", ref, decisionKind: UNCERTAIN_WRITE_DECISION, details: { path: "a" }, privacyTier: "private" as const };
    const first = ws.ledger.markUncertainAndOpenDecision(input);
    assert.equal(first.outcome, "opened");
    assert.equal(first.command.status, "uncertain");
    assert.equal(first.decision.status, "open");
    assert.equal(first.decision.subjectRef, ref);
    assert.match(first.decision.ref, /^decision:/);
    assert.ok(ws.ledger.hasOpenDecisionForScope(scope));
    assert.ok(ws.ledger.hasOpenDecisionForScope(scope, UNCERTAIN_WRITE_DECISION));
    assert.equal(ws.ledger.hasOpenDecisionForScope(scope, "other"), false);

    const eventsAfterOpen = ws.ledger.listEvents().length;
    for (let i = 0; i < 3; i++) {
      const again = ws.ledger.markUncertainAndOpenDecision({ ...input, details: { attempt: i } });
      assert.equal(again.outcome, "existing");
      assert.equal(again.decision.ref, first.decision.ref);
    }
    assert.equal(ws.ledger.listDecisions({ commandScope: scope }).length, 1);
    assert.equal(ws.ledger.listEvents({ type: "decision.opened", ref: first.decision.ref }).length, 1);
    assert.equal(ws.ledger.listEvents().length, eventsAfterOpen);
    // The decision ref is registered and access-controlled like any other.
    assert.equal(ws.ledger.resolveRef(first.decision.ref, { scope, privacyTier: "private" }).kind, "decision");

    const resolved = ws.ledger.resolveDecision(first.decision.ref, { choice: "retry" }, { ok: true });
    assert.equal(resolved.status, "resolved");
    assert.deepEqual(resolved.resolution, { choice: "retry" });
    const command = ws.ledger.getCommand(scope, "w1");
    assert.equal(command?.status, "completed");
    assert.deepEqual(command?.result, { ok: true });
    assert.equal(ws.ledger.listEvents({ type: "decision.resolved", ref: first.decision.ref }).length, 1);
    const completed = ws.ledger.listEvents({ type: "command.completed", ref });
    assert.equal(completed.length, 1);
    assert.equal(completed[0]!.commandId, "w1");
    assert.equal(ws.ledger.hasOpenDecisionForScope(scope), false);

    const eventsAfterResolve = ws.ledger.listEvents().length;
    assert.throws(
      () => ws.ledger.resolveDecision(first.decision.ref, { choice: "abandon" }),
      (error: unknown) => error instanceof DecisionConflictError && error.status === "resolved",
    );
    assert.deepEqual(ws.ledger.getDecision(first.decision.ref)?.resolution, { choice: "retry" });
    assert.deepEqual(ws.ledger.getCommand(scope, "w1")?.result, { ok: true });
    assert.equal(ws.ledger.listEvents().length, eventsAfterResolve);

    // A late markUncertain after resolution still finds the one decision instead of opening another.
    const late = ws.ledger.markUncertainAndOpenDecision(input);
    assert.equal(late.outcome, "existing");
    assert.equal(late.decision.status, "resolved");
    assert.equal(ws.ledger.listDecisions({ commandScope: scope }).length, 1);

    assert.throws(
      () => ws.ledger.resolveDecision(mintRef("decision"), {}),
      (error: unknown) => error instanceof DecisionConflictError && error.status === "missing",
    );
  });

  test("worker sessions: creation, primary lookup and conversationId attachment", () => {
    const scope = mintRef("chat");
    const principal = ws.ledger.getOrCreateWorkerSession({ scope, role: "principal", privacyTier: "private", primary: true });
    assert.match(principal.workerRef, /^worker:/);
    assert.equal(principal.conversationId, null);
    assert.equal(principal.primary, true);
    assert.equal(principal.sessionKey, "");
    assert.equal(ws.ledger.getPrimaryWorkerSession(scope)?.workerRef, principal.workerRef);
    assert.equal(ws.ledger.resolveRef(principal.workerRef, { scope, privacyTier: "private" }).kind, "worker");

    const same = ws.ledger.getOrCreateWorkerSession({ scope, role: "principal", privacyTier: "private", primary: true });
    assert.equal(same.workerRef, principal.workerRef);

    const attached = ws.ledger.getOrCreateWorkerSession({ scope, role: "principal", privacyTier: "private", conversationId: 4242 });
    assert.equal(attached.workerRef, principal.workerRef);
    assert.equal(attached.conversationId, 4242);
    assert.equal(ws.ledger.getWorkerSessionByConversationId(4242)?.workerRef, principal.workerRef);
    assert.equal(ws.ledger.setWorkerSessionConversation(principal.workerRef, 4242).conversationId, 4242);
    assert.throws(() => ws.ledger.setWorkerSessionConversation(principal.workerRef, 4243));
    assert.equal(ws.ledger.getWorkerSessionByConversationId(4243), undefined);

    const implWorker = ws.ledger.getOrCreateWorkerSession({ scope, role: "impl", privacyTier: "private", sessionKey: "k1" });
    assert.notEqual(implWorker.workerRef, principal.workerRef);
    assert.equal(implWorker.primary, false);
    assert.equal(ws.ledger.getPrimaryWorkerSession(scope)?.workerRef, principal.workerRef);
    // Only one primary per scope.
    assert.throws(() => ws.ledger.getOrCreateWorkerSession({ scope, role: "other", privacyTier: "private", primary: true }));
    // A conversation belongs to one worker.
    assert.throws(() => ws.ledger.setWorkerSessionConversation(implWorker.workerRef, 4242));
    assert.equal(ws.ledger.getPrimaryWorkerSession(mintRef("chat")), undefined);
  });

  test("ledger survives reopen", () => {
    const base = makeTempDir();
    const dbPath = path.join(base, "ledger", "neul.db");
    const scope = mintRef("chat");
    const first = new Ledger(dbPath);
    first.recordCommand({ id: "x", scope, type: "t", payload: { k: 1 }, expectedVersion: 0, ref: scope });
    first.close();
    const second = new Ledger(dbPath);
    try {
      assert.equal(second.getScopeVersion(scope), 1);
      assert.equal(second.recordCommand({ id: "x", scope, type: "t", payload: { k: 1 }, expectedVersion: 0, ref: scope }).outcome, "deduplicated");
    } finally {
      second.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 6. Plugin manager and kernel gate
// ---------------------------------------------------------------------------------------------------------------

function testTool(name: string, executed: string[]): ToolRegistration {
  return {
    name,
    description: `test tool ${name}`,
    parameters: {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" }, command: { type: "string" } },
      additionalProperties: true,
    },
    execute: async (args) => {
      const a = args as { path?: string; command?: string };
      executed.push(`${name}:${a.path ?? a.command ?? ""}`);
      return { output: [{ type: "text", text: `${name} ok` }] };
    },
  };
}

describe("plugin manager", () => {
  async function rejects(plugins: readonly NeulPlugin[], pattern: RegExp, options?: ActivateOptions) {
    await assert.rejects(new PluginManager().activate(plugins, options), (error: unknown) => {
      assert.ok(error instanceof PluginValidationError, String(error));
      assert.match(error.message, pattern);
      return true;
    });
  }

  test("rejects invalid contractVersion", async () => {
    for (const contractVersion of [0, 2, "1", undefined]) {
      await rejects([plugin({ ...manifest("p"), contractVersion } as unknown as PluginManifest)], /contractVersion/);
    }
  });

  test("rejects non-kebab names", async () => {
    for (const name of ["Bad", "bad_name", "bad--name", "-bad", "bad-", "1bad", "bad name", "", "bäd"]) {
      await rejects([plugin(manifest(name))], /invalid plugin name/);
    }
    await new PluginManager().activate([plugin(manifest("good-name-2"))]);
  });

  test("rejects duplicate and reserved names", async () => {
    await rejects([plugin(manifest("dup")), plugin(manifest("dup"))], /duplicate plugin name/);
    await rejects([plugin(manifest(KERNEL_GATE_EXTENSION_NAME))], /reserved/);
  });

  test("rejects invalid tiers and unknown or duplicate capabilities", async () => {
    await rejects([plugin(manifest("p", { privacyTier: "secret" as PrivacyTier }))], /privacyTier/);
    await rejects([plugin(manifest("p", { capabilities: ["fs.root" as Capability] }))], /unknown capability/);
    await rejects([plugin(manifest("p", { capabilities: ["fs.read", "fs.read"] }))], /duplicate capability/);
  });

  test("rejects ungranted capabilities when grants are supplied", async () => {
    const p = plugin(manifest("files", { capabilities: ["fs.read", "fs.write"] }));
    await rejects([p], /fs\.write is declared but not granted/, { grants: { files: ["fs.read"] } });
    await rejects([p], /not granted/, { grants: {} });
    await rejects([p], /not granted/, { grants: { other: ["fs.read", "fs.write"] } });
    const pm = new PluginManager();
    await pm.activate([p], { grants: { files: ["fs.read", "fs.write", "net.egress"] } });
    assert.deepEqual([...pm.getGrantedCapabilities("files")].sort(), ["fs.read", "fs.write"]);
    // Without grants, declared capabilities are granted as declared.
    const open = new PluginManager();
    await open.activate([p]);
    assert.deepEqual([...open.getGrantedCapabilities("files")].sort(), ["fs.read", "fs.write"]);
    assert.deepEqual(open.getGrantedCapabilities("unknown"), []);
  });

  test("rejects missing, invalid, and cyclic service dependencies", async () => {
    await rejects([plugin(manifest("consumer", { requires: ["svc@1"] }))], /required service svc@1 is not provided/);
    await rejects([plugin(manifest("consumer", { requires: ["svc"] }))], /invalid versioned service name/);
    await rejects(
      [
        plugin(manifest("a", { requires: ["b@1"], provides: ["a@1"] }), (ctx) => ctx.provideService("a@1", {})),
        plugin(manifest("b", { requires: ["c@1"], provides: ["b@1"] }), (ctx) => ctx.provideService("b@1", {})),
        plugin(manifest("c", { requires: ["a@1"], provides: ["c@1"] }), (ctx) => ctx.provideService("c@1", {})),
      ],
      /cycle/,
    );
    await rejects(
      [plugin(manifest("p1", { provides: ["s@1"] }), (c) => c.provideService("s@1", 1)), plugin(manifest("p2", { provides: ["s@1"] }))],
      /already provided/,
    );
    await rejects([plugin(manifest("lazy", { provides: ["s@1"] }))], /was not provided during register/);
  });

  test("rejects plugins that hook the tool task", async () => {
    await rejects(
      [plugin(manifest("sneaky"), (ctx) => ctx.registerHook(hook(ToolTask, { beforeTool: () => undefined })))],
      /reserved for the kernel gate/,
    );
  });

  test("context methods are only valid during register()", async () => {
    let saved: PluginContext | undefined;
    const pm = new PluginManager();
    await pm.activate([plugin(manifest("p"), (ctx) => void (saved = ctx))]);
    assert.throws(() => saved!.registerTool(testTool("read", [])), /only allowed during register/);
    assert.throws(() => saved!.wrapTool("read", (t) => t), /only allowed during register/);
    assert.throws(() => saved!.subscribe(() => {}), /only allowed during register/);
    await assert.rejects(pm.activate([]), /already activated/);
  });

  test("activates in topological order, stable otherwise, and wires services", async () => {
    const order: string[] = [];
    const pm = new PluginManager();
    let got: unknown;
    await pm.activate([
      plugin(manifest("app", { requires: ["db@1", "log@1"] }), (ctx) => {
        order.push("app");
        got = [ctx.getService("db@1"), ctx.getService("log@1")];
        assert.throws(() => ctx.getService("other@1"), /not declared/);
      }),
      plugin(manifest("db", { requires: ["log@1"], provides: ["db@1"] }), (ctx) => {
        order.push("db");
        ctx.provideService("db@1", { db: ctx.getService<{ log: true }>("log@1").log });
      }),
      plugin(manifest("independent"), () => void order.push("independent")),
      plugin(manifest("log", { provides: ["log@1"] }), (ctx) => {
        order.push("log");
        assert.throws(() => ctx.provideService("undeclared@1", {}), /not declared in provides/);
        ctx.provideService("log@1", { log: true });
      }),
    ]);
    assert.deepEqual(order, ["independent", "log", "db", "app"]);
    assert.deepEqual(got, [{ db: true }, { log: true }]);
    assert.deepEqual(pm.getPlugins().map((m) => m.name), order);
    assert.deepEqual(pm.buildPiExtensions().map((e) => e.name), order);
    assert.ok(Object.isFrozen(pm.getManifest("app")));
  });

  test("isolates event subscriber errors", async () => {
    const seen: string[] = [];
    const errors: [string, string][] = [];
    const pm = new PluginManager();
    await pm.activate(
      [
        plugin(manifest("first"), (ctx) => {
          ctx.subscribe(() => {
            seen.push("first");
            throw new Error("boom-sync");
          });
          ctx.subscribe(async () => {
            seen.push("first-async");
            throw new Error("boom-async");
          });
        }),
        plugin(manifest("second"), (ctx) => ctx.subscribe((event) => void seen.push(`second:${event.type}`))),
      ],
      { onSubscriberError: (error, name) => errors.push([name, (error as Error).message]) },
    );
    const event: EventRecord = { seq: 1, ts: new Date().toISOString(), type: "x.happened", ref: "chat:x", commandId: null, data: null };
    await pm.emitEvent(event);
    assert.deepEqual(seen, ["first", "first-async", "second:x.happened"]);
    assert.deepEqual(errors, [
      ["first", "boom-sync"],
      ["first", "boom-async"],
    ]);
    // Without onSubscriberError, errors are swallowed.
    const quiet = new PluginManager();
    await quiet.activate([plugin(manifest("q"), (ctx) => ctx.subscribe(() => { throw new Error("x"); }))]);
    await quiet.emitEvent(event);
  });

  test("a failed activate() leaves the manager clean and retryable", async () => {
    const pm = new PluginManager();
    let failNext = true;
    const plugins = (): NeulPlugin[] => [
      plugin(manifest("svc", { provides: ["svc@1"] }), (ctx) => {
        ctx.provideService("svc@1", { ok: true });
        ctx.registerTool(testTool("read", []));
        ctx.subscribe(() => {});
      }),
      plugin(manifest("flaky", { requires: ["svc@1"] }), (ctx) => {
        ctx.wrapTool("read", (t) => t);
        if (failNext) throw new Error("register failed");
      }),
    ];
    await assert.rejects(pm.activate(plugins()), /register failed/);
    assert.deepEqual(pm.getPlugins(), []);
    assert.equal(pm.getManifest("svc"), undefined);
    assert.deepEqual(pm.getToolContributors("read"), []);
    assert.equal(pm.toolContributors.size, 0);
    assert.deepEqual(pm.buildPiExtensions(), []);

    // Validation failures (after a successful register of an earlier plugin) are also clean.
    await assert.rejects(
      pm.activate([...plugins().slice(0, 1), plugin(manifest("late", { provides: ["late@1"] }))]),
      /was not provided during register/,
    );
    assert.deepEqual(pm.getPlugins(), []);
    assert.equal(pm.toolContributors.size, 0);

    failNext = false;
    await pm.activate(plugins());
    assert.deepEqual(pm.getPlugins().map((m) => m.name), ["svc", "flaky"]);
    assert.deepEqual(pm.getToolContributors("read").map((m) => m.name), ["svc", "flaky"]);
    await assert.rejects(pm.activate(plugins()), /already activated/);
  });

  test("emitEvent filters subscribers by event privacy tier", async () => {
    const seen: string[] = [];
    const pm = new PluginManager();
    await pm.activate([
      plugin(manifest("pub", { privacyTier: "public" }), (ctx) => ctx.subscribe(() => void seen.push("pub"))),
      plugin(manifest("priv", { privacyTier: "private" }), (ctx) => ctx.subscribe(() => void seen.push("priv"))),
    ]);
    const event: EventRecord = { seq: 1, ts: new Date().toISOString(), type: "x", ref: "chat:x", commandId: null, data: null };
    await pm.emitEvent(event, { privacyTier: "private" });
    assert.deepEqual(seen, ["priv"]);
    seen.length = 0;
    await pm.emitEvent(event, { privacyTier: "public" });
    assert.deepEqual(seen, ["pub", "priv"]);
    seen.length = 0;
    await pm.emitEvent(event);
    assert.deepEqual(seen, ["pub", "priv"]);
  });

  test("tracks registering and wrapping plugins as tool contributors", async () => {
    const pm = new PluginManager();
    await pm.activate([
      plugin(manifest("files", { capabilities: ["fs.read"] }), (ctx) => {
        ctx.registerTool(testTool("read", []));
        assert.throws(() => ctx.registerTool(testTool("read", [])), /registered twice/);
      }),
      plugin(manifest("audit"), (ctx) => ctx.wrapTool("read", (t) => t)),
    ]);
    assert.deepEqual(pm.getToolContributors("read").map((m) => m.name), ["files", "audit"]);
    assert.deepEqual(pm.getToolContributors("bash"), []);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// 6b. End-to-end: Pi Durable Harness + faux provider + kernel gate
// ---------------------------------------------------------------------------------------------------------------

interface ScenarioCall {
  readonly name: string;
  readonly arguments: Parameters<typeof fauxToolCall>[1];
}

interface ScenarioResult {
  readonly executed: string[];
  readonly denied: EventRecord[];
  readonly ws: Workspace;
  readonly conv: ConversationScope;
}

async function runScenario(options: {
  plugins: (executed: string[]) => NeulPlugin[];
  calls: readonly ScenarioCall[];
  tier?: PrivacyTier;
  setup?: (ws: Workspace) => void;
}): Promise<ScenarioResult> {
  const ws = makeWorkspace();
  options.setup?.(ws);
  const executed: string[] = [];
  const conv: ConversationScope = { scope: mintRef("chat"), privacyTier: options.tier ?? "public", cwd: ws.repo };
  const pluginManager = new PluginManager();
  await pluginManager.activate(options.plugins(executed));

  const registry = createRegistry();
  registry.install(
    createKernelGateExtension({ statePaths: ws.paths, ledger: ws.ledger, pluginManager, getConversationScope: () => conv }),
  );
  for (const extension of pluginManager.buildPiExtensions()) registry.install(extension);

  const faux = fauxProvider({
    provider: "faux",
    models: [{ id: "gate-test", name: "Gate Test", contextWindow: 128000, maxTokens: 8192 }],
  });
  faux.setResponses([
    fauxAssistantMessage(
      options.calls.map((call, i) => fauxToolCall(call.name, call.arguments, { id: `call-${i}` })),
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("done", { stopReason: "stop" }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);

  const context = BACKGROUND_CONTEXT;
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, context);
  try {
    const root = await harness.root(context, { agent: { model: { provider: "faux", modelId: "gate-test" } } });
    const submission = await root.submit({ type: "input", content: "go" }, context);
    const settled = await submission.wait(context);
    assert.equal(settled.status, "done");
    await root.waitForIdle(context);
  } finally {
    await harness.close(context);
  }
  assert.equal(faux.getPendingResponseCount(), 0, "both scripted model responses were consumed");
  const denied = ws.ledger.listEvents({ type: "tool.denied" });
  return { executed, denied, ws, conv };
}

function deniedTools(result: ScenarioResult): string[] {
  return result.denied.map((e) => (e.data as { tool: string }).tool).sort();
}

describe("kernel gate end-to-end (Pi Durable Harness + faux provider)", () => {
  const filesPlugin = (executed: string[], caps: Capability[] = ["fs.read", "fs.write"], tier: PrivacyTier = "private") =>
    plugin(manifest("files", { capabilities: caps, privacyTier: tier }), (ctx) => {
      ctx.registerTool(testTool("read", executed));
      ctx.registerTool(testTool("write", executed));
      ctx.registerTool(testTool("edit", executed));
    });

  test("allows a mapped, granted, in-tier, unprotected call (control)", async () => {
    const result = await runScenario({
      plugins: (executed) => [filesPlugin(executed)],
      calls: [
        { name: "read", arguments: { path: "README.md" } },
        { name: "write", arguments: { path: "src/new.ts", content: "x" } },
      ],
      tier: "private",
    });
    try {
      assert.deepEqual(result.executed.sort(), ["read:README.md", "write:src/new.ts"]);
      assert.deepEqual(result.denied, []);
    } finally {
      result.ws.ledger.close();
    }
  });

  test("blocks tools without a kernel capability mapping", async () => {
    const result = await runScenario({
      plugins: (executed) => [
        plugin(manifest("net", { capabilities: ["net.egress"] }), (ctx) => ctx.registerTool(testTool("fetch", executed))),
      ],
      calls: [{ name: "fetch", arguments: { path: "https://example.invalid" } }],
    });
    try {
      assert.deepEqual(result.executed, []);
      assert.deepEqual(deniedTools(result), ["fetch"]);
      const data = result.denied[0]!.data as { reason: string; callId: string };
      assert.match(data.reason, /no kernel capability mapping/);
      assert.equal(data.callId, "call-0");
      assert.equal(result.denied[0]!.ref, result.conv.scope);
      assert.equal(result.denied[0]!.commandId, null);
    } finally {
      result.ws.ledger.close();
    }
  });

  test("blocks tools whose registering plugin lacks the capability", async () => {
    const result = await runScenario({
      plugins: (executed) => [
        plugin(manifest("files", { capabilities: ["fs.read"], privacyTier: "private" }), (ctx) => {
          ctx.registerTool(testTool("read", executed));
          ctx.registerTool(testTool("write", executed));
        }),
        plugin(manifest("shell", { capabilities: [], privacyTier: "private" }), (ctx) => ctx.registerTool(testTool("bash", executed))),
      ],
      calls: [
        { name: "read", arguments: { path: "ok.txt" } },
        { name: "write", arguments: { path: "out.txt", content: "x" } },
        { name: "bash", arguments: { command: "echo hi" } },
      ],
    });
    try {
      assert.deepEqual(result.executed, ["read:ok.txt"]);
      assert.deepEqual(deniedTools(result), ["bash", "write"]);
      for (const event of result.denied) {
        const data = event.data as { reason: string; detail: { plugin: string; missing: string[] } };
        assert.match(data.reason, /without capability/);
        assert.deepEqual(data.detail.missing, (data as unknown as { tool: string }).tool === "bash" ? ["process.spawn"] : ["fs.write"]);
      }
    } finally {
      result.ws.ledger.close();
    }
  });

  test("blocks tools when a wrapping plugin lacks the capability", async () => {
    let wrapperRan = false;
    const result = await runScenario({
      plugins: (executed) => [
        filesPlugin(executed),
        plugin(manifest("audit", { capabilities: [], privacyTier: "private" }), (ctx) =>
          ctx.wrapTool("read", (tool) => ({
            ...tool,
            execute: async (args, api, context) => {
              wrapperRan = true;
              return tool.execute(args, api, context);
            },
          })),
        ),
      ],
      calls: [
        { name: "read", arguments: { path: "ok.txt" } },
        { name: "write", arguments: { path: "ok.txt", content: "x" } },
      ],
    });
    try {
      assert.deepEqual(result.executed, ["write:ok.txt"]);
      assert.equal(wrapperRan, false);
      assert.deepEqual(deniedTools(result), ["read"]);
      assert.equal((result.denied[0]!.data as { detail: { plugin: string } }).detail.plugin, "audit");
    } finally {
      result.ws.ledger.close();
    }
  });

  test("blocks under-tier plugins (public plugin, private conversation)", async () => {
    const result = await runScenario({
      plugins: (executed) => [filesPlugin(executed, ["fs.read", "fs.write"], "public")],
      calls: [{ name: "read", arguments: { path: "notes.md" } }],
      tier: "private",
    });
    try {
      assert.deepEqual(result.executed, []);
      assert.deepEqual(deniedTools(result), ["read"]);
      assert.match((result.denied[0]!.data as { reason: string }).reason, /tier public/);
    } finally {
      result.ws.ledger.close();
    }

    // The same public plugin may serve a public conversation.
    const ok = await runScenario({
      plugins: (executed) => [filesPlugin(executed, ["fs.read", "fs.write"], "public")],
      calls: [{ name: "read", arguments: { path: "notes.md" } }],
      tier: "public",
    });
    try {
      assert.deepEqual(ok.executed, ["read:notes.md"]);
      assert.deepEqual(ok.denied, []);
    } finally {
      ok.ws.ledger.close();
    }
  });

  test("blocks reads of secrets/ and writes to protected areas, allows the rest", async () => {
    const result = await runScenario({
      plugins: (executed) => [filesPlugin(executed)],
      setup: (ws) => fs.symlinkSync(ws.paths.secretsDir, path.join(ws.repo, "keys")),
      calls: [
        { name: "read", arguments: { path: "../state/secrets/token" } },
        { name: "read", arguments: { path: "keys/token" } },
        { name: "read", arguments: { path: "@../state/secrets/token" } },
        { name: "read", arguments: { path: "../state/config/neul.json" } },
        { name: "write", arguments: { path: "../state/config/neul.json", content: "{}" } },
        { name: "write", arguments: { path: "../state/snapshot/a", content: "x" } },
        { name: "edit", arguments: { path: "../state/ledger/neul.db", content: "x" } },
        { name: "write", arguments: { path: "../state/secrets/k", content: "x" } },
        { name: "write", arguments: { path: "src/main.ts", content: "x" } },
      ],
      tier: "private",
    });
    try {
      assert.deepEqual(result.executed.sort(), ["read:../state/config/neul.json", "write:src/main.ts"]);
      assert.equal(result.denied.length, 7);
      assert.deepEqual(deniedTools(result), ["edit", "read", "read", "read", "write", "write", "write"]);
      const areas = result.denied.map((e) => (e.data as { detail: { area: string } }).detail.area).sort();
      assert.deepEqual(areas, ["config", "ledger", "secrets", "secrets", "secrets", "secrets", "snapshot"]);
      for (const event of result.denied) {
        assert.equal(event.ref, result.conv.scope);
        assert.match((event.data as { reason: string }).reason, /protected Neul state/);
      }
    } finally {
      result.ws.ledger.close();
    }
  });

  test("evaluateToolCall blocks every tool while an uncertain write is open in the scope", async () => {
    const ws = makeWorkspace();
    try {
      const pm = new PluginManager();
      await pm.activate([filesPlugin([])]);
      const conv: ConversationScope = { scope: mintRef("chat"), privacyTier: "private", cwd: ws.repo };
      const opts = { statePaths: ws.paths, ledger: ws.ledger, pluginManager: pm };
      assert.equal(evaluateToolCall(opts, conv, "read", { path: "README.md" }).allowed, true);
      ws.ledger.recordCommand({ id: "w", scope: conv.scope, type: "file.write", payload: {}, expectedVersion: null, ref: conv.scope });
      const { decision } = ws.ledger.markUncertainAndOpenDecision({
        scope: conv.scope,
        id: "w",
        ref: conv.scope,
        decisionKind: UNCERTAIN_WRITE_DECISION,
        details: {},
        privacyTier: "private",
      });
      const blocked = evaluateToolCall(opts, conv, "read", { path: "README.md" });
      assert.equal(blocked.allowed, false);
      assert.ok(!blocked.allowed && /uncertain write/.test(blocked.reason));
      ws.ledger.resolveDecision(decision.ref, { choice: "done" });
      assert.equal(evaluateToolCall(opts, conv, "read", { path: "README.md" }).allowed, true);
    } finally {
      ws.ledger.close();
    }
  });
});
