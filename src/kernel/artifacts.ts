import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Ledger } from "./ledger.ts";
import { type CanonicalRef, type PrivacyTier, type RefExcerpt, parseRef } from "./refs.ts";

export interface WriteArtifactInput {
  readonly content: string | Uint8Array;
  readonly scope: string;
  readonly privacyTier: PrivacyTier;
  readonly label?: string;
  readonly mediaType?: string;
}

export interface ArtifactRecord {
  readonly ref: CanonicalRef;
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BoundToolOutputOptions {
  readonly scope: string;
  readonly privacyTier: PrivacyTier;
  readonly maxBytes: number;
  readonly label?: string;
}

export interface BoundedToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly artifactRef?: CanonicalRef;
}

/** Largest prefix of `buffer` no longer than `maxBytes` that does not split a UTF-8 sequence. */
export function utf8SafePrefix(buffer: Uint8Array, maxBytes: number): Buffer {
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (buf.length <= maxBytes) return buf;
  let end = Math.max(0, Math.floor(maxBytes));
  // Step back over continuation bytes (10xxxxxx) so the cut lands on a sequence boundary.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

/** Best-effort fsync of a directory so a rename into it is durable; some filesystems refuse directory fsync. */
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

function removeBlob(filePath: string): void {
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // already gone or not ours to chmod; rmSync below decides
  }
  fs.rmSync(filePath, { force: true });
}

/** Immutable blob store under `artifacts/`; each blob is addressed by `artifact:<uuid>` registered in the ledger. */
export class ArtifactStore {
  readonly artifactsDir: string;
  readonly #ledger: Ledger;
  readonly #redact?: (text: string) => string;

  constructor(artifactsDir: string, ledger: Ledger, redact?: (text: string) => string) {
    this.artifactsDir = path.resolve(artifactsDir);
    this.#ledger = ledger;
    this.#redact = redact;
    fs.mkdirSync(this.artifactsDir, { recursive: true });
  }

  /**
   * Writes `content` to a temp file, fsyncs, makes it owner-read-only (0400), renames to `artifacts/<uuid>`, fsyncs the
   * directory (best effort), and registers its ref. If registration fails the blob is removed before rethrowing.
   */
  write(input: WriteArtifactInput): ArtifactRecord {
    let data: Buffer;
    if (typeof input.content === "string") {
      const text = this.#redact ? this.#redact(input.content) : input.content;
      data = Buffer.from(text, "utf8");
    } else if (this.#redact && input.mediaType?.startsWith("text/")) {
      const text = this.#redact(Buffer.from(input.content).toString("utf8"));
      data = Buffer.from(text, "utf8");
    } else {
      data = Buffer.from(input.content);
    }
    const id = crypto.randomUUID();
    const ref: CanonicalRef = `artifact:${id}`;
    const finalPath = path.join(this.artifactsDir, id);
    const tempPath = path.join(this.artifactsDir, `.${id}.tmp`);
    const sha256 = crypto.createHash("sha256").update(data).digest("hex");
    const fd = fs.openSync(tempPath, "wx", 0o600);
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } catch (error) {
      fs.closeSync(fd);
      fs.rmSync(tempPath, { force: true });
      throw error;
    }
    fs.closeSync(fd);
    try {
      fs.chmodSync(tempPath, 0o400);
      fs.renameSync(tempPath, finalPath);
    } catch (error) {
      removeBlob(tempPath);
      throw error;
    }
    try {
      fsyncDirectory(this.artifactsDir);
      this.#ledger.registerRef({
        ref,
        scope: input.scope,
        privacyTier: input.privacyTier,
        metadata: {
          sha256,
          size: data.length,
          ...(input.label !== undefined ? { label: input.label } : {}),
          ...(input.mediaType !== undefined ? { mediaType: input.mediaType } : {}),
        },
      });
    } catch (error) {
      // No orphan blob without a ledger ref.
      removeBlob(finalPath);
      throw error;
    }
    return { ref, path: finalPath, sha256, size: data.length };
  }

  /** Absolute blob path of an artifact ref. Performs no access check: resolve the ref through the ledger first. */
  pathFor(ref: string): string {
    const parsed = parseRef(ref);
    if (!parsed || parsed.kind !== "artifact") throw new TypeError(`not an artifact ref: ${ref}`);
    return path.join(this.artifactsDir, parsed.id);
  }

  /** Full blob contents. Performs no access check: resolve the ref through the ledger first. */
  read(ref: string): Buffer {
    return fs.readFileSync(this.pathFor(ref));
  }

  /** First `maxBytes` of the blob as UTF-8 text, cut on a character boundary. No access check. */
  readExcerpt(ref: string, maxBytes = 4096): RefExcerpt {
    const filePath = this.pathFor(ref);
    const fd = fs.openSync(filePath, "r");
    try {
      const totalBytes = fs.fstatSync(fd).size;
      const want = Math.min(totalBytes, Math.max(0, maxBytes) + 4);
      const buffer = Buffer.alloc(want);
      let read = 0;
      while (read < want) {
        const n = fs.readSync(fd, buffer, read, want - read, read);
        if (n === 0) break;
        read += n;
      }
      const prefix = utf8SafePrefix(buffer.subarray(0, read), maxBytes);
      return { content: prefix.toString("utf8"), truncated: prefix.length < totalBytes, totalBytes };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Returns `text` unchanged when it fits in `maxBytes` (UTF-8). Otherwise stores the full output as an artifact and
   * returns a character-safe prefix followed by a notice naming the canonical `artifact:<uuid>` ref, within `maxBytes`
   * where the notice itself fits.
   */
  boundToolOutput(text: string, options: BoundToolOutputOptions): BoundedToolOutput {
    const safeText = this.#redact ? this.#redact(text) : text;
    const totalBytes = Buffer.byteLength(safeText, "utf8");
    if (totalBytes <= options.maxBytes) return { text: safeText, truncated: false };
    const artifact = this.write({
      content: safeText,
      scope: options.scope,
      privacyTier: options.privacyTier,
      mediaType: "text/plain; charset=utf-8",
      ...(options.label !== undefined ? { label: options.label } : {}),
    });
    const buildNotice = (shown: number): string =>
      `\n[output truncated: showing ${shown} of ${totalBytes} bytes${options.label ? ` of ${options.label}` : ""}; full output: ${artifact.ref}]`;
    // Reserve room for the notice using the widest possible "shown" count.
    const reserve = Buffer.byteLength(buildNotice(totalBytes), "utf8");
    const budget = Math.max(0, options.maxBytes - reserve);
    const prefix = utf8SafePrefix(Buffer.from(safeText, "utf8"), budget);
    return {
      text: prefix.toString("utf8") + buildNotice(prefix.length),
      truncated: true,
      artifactRef: artifact.ref,
    };
  }
}
