import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const REDACTED_PLACEHOLDER = "[REDACTED_SECRET]";
const MAX_SCAN_SECRET_BYTES = 64 * 1024;

export interface SecretMeta {
  readonly name: string;
  readonly description: string;
  readonly scope: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SetSecretMetaInput {
  readonly description?: string;
  readonly scope?: string;
}

function nowIso(): string {
  return new Date().toISOString();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function percentEncodingPattern(encoded: string): string {
  return escapeRegExp(encoded).replace(/%[0-9A-F]{2}/g, (byte) =>
    byte.replace(/[A-F]/g, (digit) => `[${digit}${digit.toLowerCase()}]`),
  );
}

function fsyncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, "r");
    fs.fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR") throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function writeFileAtomic(targetPath: string, content: string | Uint8Array, mode: number): void {
  const dir = path.dirname(targetPath);
  const base = path.basename(targetPath);
  const tempPath = path.join(dir, `.${base}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  const fd = fs.openSync(tempPath, "wx", mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.chmodSync(tempPath, mode);
    fs.renameSync(tempPath, targetPath);
    fsyncDirectory(dir);
  } catch (error) {
    fs.rmSync(tempPath, { force: true });
    throw error;
  }
}

function readRegularFileNoFollow(filePath: string, maxBytes: number): Buffer | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return undefined;
    if (stat.size > maxBytes) {
      process.emitWarning(`Skipping secret file larger than ${maxBytes} bytes during redaction: ${filePath}`);
      return undefined;
    }
    return fs.readFileSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ELOOP" || code === "EINVAL" || code === "ENOTDIR") return undefined;
    throw error;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export class SecretStore {
  readonly secretsDir: string;
  readonly configDir: string;
  readonly indexPath: string;

  constructor(secretsDir: string, configDir: string) {
    this.secretsDir = path.resolve(secretsDir);
    this.configDir = path.resolve(configDir);
    this.indexPath = path.join(this.configDir, "secrets-index.json");
    fs.mkdirSync(this.configDir, { recursive: true });
    fs.mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.secretsDir, 0o700);
  }

  validateName(name: string): void {
    if (typeof name !== "string" || !SECRET_NAME_PATTERN.test(name)) {
      throw new TypeError(`Invalid secret name: ${JSON.stringify(name)}`);
    }
  }

  #readIndex(): Record<string, SecretMeta> {
    let raw: string;
    try {
      raw = fs.readFileSync(this.indexPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, SecretMeta> = {};
    for (const [key, val] of Object.entries(parsed as Record<string, unknown>)) {
      if (!val || typeof val !== "object" || Array.isArray(val)) continue;
      const entry = val as Record<string, unknown>;
      if (typeof entry["name"] !== "string" || typeof entry["createdAt"] !== "string") continue;
      out[key] = {
        name: entry["name"],
        description: typeof entry["description"] === "string" ? entry["description"] : "",
        scope: typeof entry["scope"] === "string" ? entry["scope"] : "owner",
        createdAt: entry["createdAt"],
        updatedAt: typeof entry["updatedAt"] === "string" ? entry["updatedAt"] : entry["createdAt"],
      };
    }
    return out;
  }

  #writeIndex(index: Record<string, SecretMeta>): void {
    writeFileAtomic(this.indexPath, `${JSON.stringify(index, null, 2)}\n`, 0o600);
  }

  #secretPath(name: string): string {
    this.validateName(name);
    return path.join(this.secretsDir, name);
  }

  setSecret(name: string, value: string, meta: SetSecretMetaInput = {}): SecretMeta {
    const filePath = this.#secretPath(name);
    if (typeof value !== "string" || value.length === 0) {
      throw new TypeError("Secret value must be a non-empty string");
    }
    fs.mkdirSync(this.secretsDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(this.secretsDir, 0o700);
    writeFileAtomic(filePath, value, 0o600);
    const ts = nowIso();
    const index = this.#readIndex();
    const existing = index[name];
    const record: SecretMeta = {
      name,
      description: meta.description ?? existing?.description ?? "",
      scope: meta.scope ?? existing?.scope ?? "owner",
      createdAt: existing?.createdAt ?? ts,
      updatedAt: ts,
    };
    index[name] = record;
    this.#writeIndex(index);
    return record;
  }

  getSecret(name: string): string | undefined {
    const filePath = this.#secretPath(name);
    let fd: number | undefined;
    try {
      fd = fs.openSync(filePath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) return undefined;
      return fs.readFileSync(fd, "utf8");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return undefined;
      throw error;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }

  hasSecret(name: string): boolean {
    const filePath = this.#secretPath(name);
    try {
      const stat = fs.lstatSync(filePath);
      return stat.isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
  }

  deleteSecret(name: string): boolean {
    const filePath = this.#secretPath(name);
    let existed = false;
    try {
      fs.unlinkSync(filePath);
      existed = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const index = this.#readIndex();
    if (Object.hasOwn(index, name)) {
      delete index[name];
      this.#writeIndex(index);
    }
    return existed;
  }

  listSecrets(): SecretMeta[] {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.secretsDir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const index = this.#readIndex();
    const out: SecretMeta[] = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.isSymbolicLink() || !entry.isFile()) continue;
      if (!SECRET_NAME_PATTERN.test(entry.name)) continue;
      const existing = index[entry.name];
      if (existing) {
        out.push(existing);
      } else {
        const stat = fs.lstatSync(path.join(this.secretsDir, entry.name));
        const ts = stat.mtime.toISOString();
        out.push({
          name: entry.name,
          description: "",
          scope: "owner",
          createdAt: stat.birthtime.toISOString(),
          updatedAt: ts,
        });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  getSecretValues(): string[] {
    const values = new Set<string>();
    const scan = (entryPath: string): void => {
      try {
        const stat = fs.lstatSync(entryPath);
        if (stat.isDirectory()) {
          for (const name of fs.readdirSync(entryPath)) {
            if (!name.startsWith(".")) scan(path.join(entryPath, name));
          }
        } else if (stat.isFile() && entryPath !== this.secretsDir) {
          const buf = readRegularFileNoFollow(entryPath, MAX_SCAN_SECRET_BYTES);
          if (!buf || buf.length === 0) return;
          const raw = buf.toString("utf8");
          const trimmed = raw.replace(/[\r\n]+$/, "");
          if (raw.length >= 4) values.add(raw);
          if (trimmed.length >= 4) values.add(trimmed);
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
    };
    scan(this.secretsDir);
    return [...values].sort((a, b) => b.length - a.length || a.localeCompare(b));
  }

  readonly redactText = (text: string): string => {
    if (!text) return text;
    const secrets = this.getSecretValues();
    if (secrets.length === 0) return text;
    const variants = new Set<string>();
    const percentEncoded = new Set<string>();
    for (const value of secrets) {
      variants.add(value);
      const buf = Buffer.from(value, "utf8");
      const b64 = buf.toString("base64");
      if (b64.length >= 4) variants.add(b64);
      const b64Unpadded = b64.replace(/=+$/, "");
      if (b64Unpadded.length >= 4) variants.add(b64Unpadded);
      const b64url = buf.toString("base64url");
      if (b64url.length >= 4) variants.add(b64url);
      const escaped = JSON.stringify(value).slice(1, -1);
      if (escaped !== value) variants.add(escaped);
      if (value.length >= 6) {
        const hex = buf.toString("hex");
        variants.add(hex);
        variants.add(hex.toUpperCase());
        for (const prefix of ["", "a", "aa"]) {
          const shifted = Buffer.concat([Buffer.from(prefix), buf]);
          // Each base64 character encodes six bits. Keep only characters made entirely of secret bits.
          const start = Math.ceil((prefix.length * 8) / 6);
          const end = Math.floor((shifted.length * 8) / 6);
          if (end - start >= 6) {
            variants.add(shifted.toString("base64").slice(start, end));
            variants.add(shifted.toString("base64url").slice(start, end));
          }
        }
      }
      try {
        const pct = encodeURIComponent(value);
        if (pct !== value && pct.length >= 4) {
          variants.add(pct);
          percentEncoded.add(pct);
        }
      } catch {
        // Ignore malformed surrogate sequences if any.
      }
    }
    if (variants.size === 0) return text;
    const ordered = [...variants].sort((a, b) => b.length - a.length);
    const pattern = new RegExp(ordered.map((variant) =>
      percentEncoded.has(variant) ? percentEncodingPattern(variant) : escapeRegExp(variant),
    ).join("|"), "g");
    return text.replace(pattern, REDACTED_PLACEHOLDER);
  };

  readonly redactValue = <T>(value: T): T => {
    const seen = new WeakSet<object>();
    const visit = (current: unknown): unknown => {
      if (typeof current === "string") return this.redactText(current);
      if (current === null || typeof current !== "object") return current;
      if (seen.has(current)) return current;
      seen.add(current);
      if (Array.isArray(current)) {
        let changed = false;
        const next = current.map((item) => {
          const updated = visit(item);
          if (updated !== item) changed = true;
          return updated;
        });
        return changed ? next : current;
      }
      if (Object.getPrototypeOf(current) !== Object.prototype && Object.getPrototypeOf(current) !== null) {
        return current;
      }
      const record = current as Record<string, unknown>;
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const key of Object.keys(record)) {
        const val = record[key];
        const updated = visit(val);
        if (updated !== val) changed = true;
        out[key] = updated;
      }
      return changed ? out : current;
    };
    return visit(value) as T;
  };
}
