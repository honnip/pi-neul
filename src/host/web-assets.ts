import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HOST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HOST_DIR, "..", "..");
const WEB_ROOT = fs.realpathSync(path.join(REPO_ROOT, "src", "web"));
const NODE_MODULES_ROOT = path.join(REPO_ROOT, "node_modules");

interface VendorEntry {
  readonly specifier: string;
  readonly urlPath: string;
  readonly diskPath: string;
}

const VENDOR_ENTRIES: readonly VendorEntry[] = [
  {
    specifier: "preact",
    urlPath: "/vendor/preact.js",
    diskPath: path.join(NODE_MODULES_ROOT, "preact", "dist", "preact.mjs"),
  },
  {
    specifier: "preact/hooks",
    urlPath: "/vendor/preact-hooks.js",
    diskPath: path.join(NODE_MODULES_ROOT, "preact", "hooks", "dist", "hooks.mjs"),
  },
  {
    specifier: "@preact/signals",
    urlPath: "/vendor/preact-signals.js",
    diskPath: path.join(NODE_MODULES_ROOT, "@preact", "signals", "dist", "signals.mjs"),
  },
  {
    specifier: "@preact/signals-core",
    urlPath: "/vendor/preact-signals-core.js",
    diskPath: path.join(NODE_MODULES_ROOT, "@preact", "signals-core", "dist", "signals-core.module.js"),
  },
  {
    specifier: "htm",
    urlPath: "/vendor/htm.js",
    diskPath: path.join(NODE_MODULES_ROOT, "htm", "dist", "htm.module.js"),
  },
  {
    specifier: "htm/preact",
    urlPath: "/vendor/htm-preact.js",
    diskPath: path.join(NODE_MODULES_ROOT, "htm", "preact", "index.module.js"),
  },
];

const VENDOR_BY_URL = new Map<string, VendorEntry>(VENDOR_ENTRIES.map((v) => [v.urlPath, v]));

export const IMPORT_MAP_JSON = JSON.stringify(
  {
    imports: Object.fromEntries(VENDOR_ENTRIES.map((v) => [v.specifier, v.urlPath])),
  },
  null,
  2,
);

const tsCache = new Map<string, { readonly mtimeMs: number; readonly js: string }>();

function baseSecurityHeaders(): Record<string, string> {
  return {
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "strict-origin-when-cross-origin",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin-allow-popups",
    "permissions-policy": "camera=(), geolocation=(), microphone=()",
  };
}

export function appCspHeader(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
  ].join("; ");
}

export function wantsHtmlResponse(req: IncomingMessage): boolean {
  const accept = String(req.headers.accept ?? "").toLowerCase();
  return accept.includes("text/html");
}

export function isAppPagePath(pathname: string): boolean {
  return pathname === "/" || pathname === "/chats" || pathname === "/board" || pathname === "/inbox" || pathname === "/settings";
}

export function isStaticWebAssetPath(pathname: string): boolean {
  return (
    VENDOR_BY_URL.has(pathname) ||
    pathname.startsWith("/app/") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/sw.js" ||
    pathname === "/icon.svg"
  );
}

export function renderAppHtml(nonce: string, mode: "app" | "enroll"): string {
  const title = mode === "enroll" ? "Neul — Enroll Passkey" : "Neul";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="theme-color" content="#1A202A" />
  <title>${title}</title>
  <link rel="manifest" href="/manifest.webmanifest" />
  <link rel="icon" href="/icon.svg" type="image/svg+xml" />
  <link rel="stylesheet" href="/app/styles.css" />
  <script type="importmap" nonce="${nonce}">
${IMPORT_MAP_JSON}
  </script>
</head>
<body>
  <div id="app">
    <main class="boot-shell">
      <p class="muted">Loading Neul…</p>
    </main>
  </div>
  <noscript>Neul requires JavaScript to run the client interface.</noscript>
  <script type="module" nonce="${nonce}" src="/app/main.ts"></script>
</body>
</html>
`;
}

export function sendAppHtml(res: ServerResponse, status: number, mode: "app" | "enroll"): void {
  const nonce = crypto.randomBytes(16).toString("base64");
  const html = renderAppHtml(nonce, mode);
  res.writeHead(status, {
    ...baseSecurityHeaders(),
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": appCspHeader(nonce),
  });
  res.end(html);
}

export function sendEnrollmentRequiredHtml(res: ServerResponse): void {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Neul — Passkey Enrollment Required</title>
  <link rel="stylesheet" href="/app/styles.css" />
</head>
<body>
  <main class="auth-center">
    <section class="card auth-card">
      <h1>Enrollment Required</h1>
      <p>Neul has no enrolled passkeys yet. Open the single-use <code>/enroll?token=…</code> link printed in the Neul server terminal (or run <code>--mint-enrollment-link</code>).</p>
    </section>
  </main>
</body>
</html>
`;
  res.writeHead(401, {
    ...baseSecurityHeaders(),
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy":
      "default-src 'self'; script-src 'none'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  res.end(html);
}

function resolveSafeWebFile(relPath: string): string | null {
  if (!relPath || relPath.includes("\0") || relPath.includes("\\")) return null;
  const segments = relPath.split("/");
  if (segments.some((s) => !s || s === "." || s === "..")) return null;
  const candidate = path.resolve(WEB_ROOT, ...segments);
  if (!fs.existsSync(candidate)) return null;
  let real: string;
  try {
    real = fs.realpathSync(candidate);
  } catch {
    return null;
  }
  if (real !== WEB_ROOT && !real.startsWith(`${WEB_ROOT}${path.sep}`)) return null;
  try {
    if (!fs.statSync(real).isFile()) return null;
  } catch {
    return null;
  }
  return real;
}

export function tryServeWebAsset(pathname: string, res: ServerResponse): boolean {
  const vendor = VENDOR_BY_URL.get(pathname);
  if (vendor) {
    const content = fs.readFileSync(vendor.diskPath);
    res.writeHead(200, {
      ...baseSecurityHeaders(),
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "public, max-age=3600",
    });
    res.end(content);
    return true;
  }

  if (pathname === "/manifest.webmanifest") {
    const file = resolveSafeWebFile("manifest.webmanifest");
    if (!file) return false;
    res.writeHead(200, {
      ...baseSecurityHeaders(),
      "content-type": "application/manifest+json; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.end(fs.readFileSync(file));
    return true;
  }

  if (pathname === "/sw.js") {
    const file = resolveSafeWebFile("sw.js");
    if (!file) return false;
    res.writeHead(200, {
      ...baseSecurityHeaders(),
      "content-type": "application/javascript; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.end(fs.readFileSync(file));
    return true;
  }

  if (pathname === "/icon.svg") {
    const file = resolveSafeWebFile("icon.svg");
    if (!file) return false;
    res.writeHead(200, {
      ...baseSecurityHeaders(),
      "content-type": "image/svg+xml; charset=utf-8",
      "cache-control": "public, max-age=3600",
    });
    res.end(fs.readFileSync(file));
    return true;
  }

  if (pathname.startsWith("/app/")) {
    const rel = pathname.slice("/app/".length);
    const file = resolveSafeWebFile(rel);
    if (!file) return false;
    if (file.endsWith(".css")) {
      res.writeHead(200, {
        ...baseSecurityHeaders(),
        "content-type": "text/css; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(fs.readFileSync(file));
      return true;
    }
    if (file.endsWith(".ts")) {
      const stat = fs.statSync(file);
      const cached = tsCache.get(file);
      let js: string;
      if (cached && cached.mtimeMs === stat.mtimeMs) {
        js = cached.js;
      } else {
        const source = fs.readFileSync(file, "utf8");
        js = stripTypeScriptTypes(source, { mode: "strip", sourceUrl: pathname });
        tsCache.set(file, { mtimeMs: stat.mtimeMs, js });
      }
      res.writeHead(200, {
        ...baseSecurityHeaders(),
        "content-type": "application/javascript; charset=utf-8",
        "cache-control": "no-cache",
      });
      res.end(js);
      return true;
    }
  }

  return false;
}
