import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

export const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface DiscoveredSkillSummary {
  readonly name: string;
  readonly description: string;
  readonly source: 'repo' | 'xdg';
  readonly path: string;
}

export interface LoadedSkillFile extends DiscoveredSkillSummary {
  readonly content: string;
}

interface SkillDirectories {
  readonly repoSkillsDir: string;
  readonly xdgSkillsDir: string;
  readonly secretsDir?: string;
}

export function isValidSkillName(name: string): boolean {
  return SKILL_NAME_PATTERN.test(name);
}

function realPath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function isSameOrInside(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function resolveSecretsRoot(secretsDir: string | undefined): string | null {
  return secretsDir === undefined ? null : (realPath(secretsDir) ?? resolve(secretsDir));
}

function resolveWithinRoot(path: string, root: string, secretsRoot: string | null): string | null {
  const resolved = realPath(path);
  if (resolved === null || !isSameOrInside(resolved, root)) return null;
  if (secretsRoot !== null && isSameOrInside(resolved, secretsRoot)) return null;
  return resolved;
}

function readFrontmatterValue(raw: string, lines: readonly string[], index: number, end: number): string {
  const value = raw.trim();
  const singleQuoted = /^'((?:[^']|'')*)'(?:\s+#.*)?$/.exec(value);
  if (singleQuoted) return singleQuoted[1].replace(/''/g, "'");

  const doubleQuoted = /^("(?:(?:[^"\\])|\\.)*")(?:\s+#.*)?$/.exec(value);
  if (doubleQuoted) {
    try {
      return JSON.parse(doubleQuoted[1]) as string;
    } catch {
      return doubleQuoted[1].slice(1, -1);
    }
  }

  const unquoted = value.replace(/(?:^|\s+)#.*$/, '').trimEnd();
  if (/^[|>][+-]?$/.test(unquoted)) {
    const block = [];
    for (let next = index + 1; next < end; next++) {
      const line = lines[next];
      if (line.trim() && !/^\s/.test(line)) break;
      block.push(line.trim());
    }
    return block.join(unquoted.startsWith('>') ? ' ' : '\n').trim();
  }
  return unquoted;
}

function readDescription(content: string, name: string): string | null {
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/);
  const headerEnd = lines[0]?.trimEnd() === '---'
    ? lines.findIndex((line, index) => index > 0 && line.trimEnd() === '---')
    : -1;

  let description = '';
  for (let index = 1; index < headerEnd; index++) {
    const property = /^(name|description):\s*(.*)$/.exec(lines[index]);
    if (!property) continue;
    const value = readFrontmatterValue(property[2], lines, index, headerEnd);
    if (property[1] === 'name' && value !== name) return null;
    if (property[1] === 'description') description = value.trim();
  }

  if (description) return description;
  const body = lines.slice(headerEnd + 1).join('\n').replace(/<!--[\s\S]*?-->/g, '');
  for (const line of body.split('\n')) {
    const text = line.trim().replace(/^#{1,6}(?:\s+|$)/, '');
    if (text && !/^(?:-{3,}|\*{3,}|_{3,})$/.test(text)) return text;
  }
  return '';
}

function readSkill(
  name: string,
  root: string,
  source: DiscoveredSkillSummary['source'],
  secretsRoot: string | null,
): LoadedSkillFile | null {
  const directory = resolveWithinRoot(join(root, name), root, secretsRoot);
  if (directory === null) return null;
  const path = resolveWithinRoot(join(directory, 'SKILL.md'), root, secretsRoot);
  if (path === null) return null;

  let content: string;
  try {
    if (!statSync(path).isFile()) return null;
    content = readFileSync(path, 'utf8');
  } catch {
    return null;
  }

  const description = readDescription(content, name);
  return description === null ? null : { name, description, source, path, content };
}

export function discoverSkills(options: SkillDirectories, redact?: (text: string) => string): DiscoveredSkillSummary[] {
  const secretsRoot = resolveSecretsRoot(options.secretsDir);
  const skills = new Map<string, DiscoveredSkillSummary>();
  const roots = { repo: options.repoSkillsDir, xdg: options.xdgSkillsDir };

  for (const source of ['repo', 'xdg'] as const) {
    const root = realPath(roots[source]);
    if (root === null || (secretsRoot !== null && isSameOrInside(root, secretsRoot))) continue;

    let names: string[];
    try {
      names = readdirSync(root);
    } catch {
      continue;
    }
    for (const name of names) {
      if (!isValidSkillName(name)) continue;
      const skill = readSkill(name, root, source, secretsRoot);
      if (skill) {
        const { content: _content, ...summary } = skill;
        skills.set(name, summary);
      }
    }
  }

  const summaries = [...skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  return redact ? summaries.map((summary) => ({
    ...summary,
    name: redact(summary.name),
    description: redact(summary.description),
    path: redact(summary.path),
  })) : summaries;
}

export function loadSkillFile(name: string, options: SkillDirectories): LoadedSkillFile | null {
  if (!isValidSkillName(name)) throw new Error(`Invalid skill name: ${JSON.stringify(name)}`);

  const secretsRoot = resolveSecretsRoot(options.secretsDir);
  const roots = { repo: options.repoSkillsDir, xdg: options.xdgSkillsDir };
  for (const source of ['xdg', 'repo'] as const) {
    const root = realPath(roots[source]);
    if (root === null || (secretsRoot !== null && isSameOrInside(root, secretsRoot))) continue;
    const skill = readSkill(name, root, source, secretsRoot);
    if (skill) return skill;
  }
  return null;
}
