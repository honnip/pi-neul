import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const LOADER_NAMES = new Set(['createRequire', 'getBuiltinModule']);

export interface CheckPluginFileOptions {
  readonly pluginsDir: string;
  readonly pluginName: string;
  readonly kernelContractPath: string;
}

function isSameOrInside(candidate: string, root: string): boolean {
  if (candidate === root) return true;
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isStrictlyInside(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function tryRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return target;
  }
}

function resolvesToKernelContract(target: string, kernelContractPath: string): boolean {
  const withoutExt = kernelContractPath.replace(/\.ts$/, '');
  const candidates = new Set([
    kernelContractPath,
    `${withoutExt}.js`,
    withoutExt,
  ]);
  if (candidates.has(target)) return true;
  const realTarget = tryRealpath(target);
  const realKernel = tryRealpath(kernelContractPath);
  return realTarget === realKernel;
}

function formatLineAndColumn(sourceFile: ts.SourceFile, pos: number): string {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(pos);
  return `${line + 1}:${character + 1}`;
}

function validateSpecifier(
  specifier: string,
  pos: number,
  sourceFile: ts.SourceFile,
  filePath: string,
  options: CheckPluginFileOptions,
): string | undefined {
  const location = `${filePath}:${formatLineAndColumn(sourceFile, pos)}`;
  if (specifier === 'node:module' || specifier === 'module') {
    return `${location}: module loader ${JSON.stringify(specifier)} is disallowed in plugins`;
  }

  const pluginRoot = resolve(options.pluginsDir, options.pluginName);
  const realPluginRoot = tryRealpath(pluginRoot);
  const kernelContractPath = resolve(options.kernelContractPath);

  if (specifier.startsWith('node:')) {
    return undefined;
  }

  let candidatePath: string | undefined;
  if (specifier.startsWith('file:')) {
    try {
      candidatePath = fileURLToPath(specifier);
    } catch {
      return `${location}: invalid file URL import ${JSON.stringify(specifier)}`;
    }
  } else if (specifier.startsWith('.') || specifier.startsWith('/')) {
    candidatePath = resolve(dirname(filePath), specifier);
  } else {
    if (specifier.startsWith('#') || specifier.split('/').includes('..') || specifier.startsWith('src/')) {
      return `${location}: disallowed module specifier ${JSON.stringify(specifier)} in plugin ${options.pluginName}`;
    }
    return undefined;
  }

  const resolvedTarget = resolve(candidatePath);
  const realTarget = tryRealpath(resolvedTarget);

  if (resolvesToKernelContract(resolvedTarget, kernelContractPath)) {
    return undefined;
  }

  if (isStrictlyInside(resolvedTarget, pluginRoot) && isStrictlyInside(realTarget, realPluginRoot)) {
    return undefined;
  }

  if (isSameOrInside(resolvedTarget, resolve(options.pluginsDir)) || isSameOrInside(realTarget, tryRealpath(options.pluginsDir))) {
    return `${location}: cross-plugin import ${JSON.stringify(specifier)} is forbidden in plugin ${options.pluginName}`;
  }

  return `${location}: plugin ${options.pluginName} may only import its own files, external packages, or src/kernel/index.ts (got ${JSON.stringify(specifier)})`;
}

function forbiddenLoader(node: ts.Node): string | undefined {
  if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
    const name = ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined;
    if (name !== undefined && LOADER_NAMES.has(name)) return name;
    if (name === 'require' && ts.isIdentifier(node.expression) && node.expression.text === 'module') {
      return 'module.require';
    }
  } else if (ts.isCallExpression(node)) {
    let callee: ts.Expression = node.expression;
    while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
    if (ts.isIdentifier(callee) && LOADER_NAMES.has(callee.text)) return callee.text;
  } else if (ts.isImportSpecifier(node) || (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent))) {
    const name = node.propertyName ?? node.name;
    if ((ts.isIdentifier(name) || ts.isStringLiteralLike(name)) && LOADER_NAMES.has(name.text)) return name.text;
  }
  return undefined;
}

export function checkPluginFile(
  filePath: string,
  sourceText: string,
  options: CheckPluginFileOptions,
): string[] {
  const errors: string[] = [];
  const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);

  function record(specifier: string, pos: number) {
    const err = validateSpecifier(specifier, pos, sourceFile, filePath, options);
    if (err) errors.push(err);
  }

  function visit(node: ts.Node): void {
    const loader = forbiddenLoader(node);
    if (loader !== undefined) {
      errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: ${loader} is disallowed in plugins`);
    }
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text, node.moduleSpecifier.getStart(sourceFile));
      } else {
        errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: non-literal import specifier is disallowed`);
      }
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        record(node.moduleSpecifier.text, node.moduleSpecifier.getStart(sourceFile));
      } else {
        errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: non-literal export specifier is disallowed`);
      }
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)) {
        record(node.arguments[0]!.text, node.arguments[0]!.getStart(sourceFile));
      } else {
        errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: non-literal dynamic import() is disallowed in plugins`);
      }
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        record(node.argument.literal.text, node.argument.literal.getStart(sourceFile));
      } else {
        errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: non-literal import() type is disallowed in plugins`);
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      if (ts.isStringLiteralLike(node.moduleReference.expression)) {
        record(node.moduleReference.expression.text, node.moduleReference.expression.getStart(sourceFile));
      } else {
        errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: non-literal import= reference is disallowed in plugins`);
      }
    } else if (
      ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === 'require'
    ) {
      if (node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]!)) {
        record(node.arguments[0]!.text, node.arguments[0]!.getStart(sourceFile));
      } else {
        errors.push(`${filePath}:${formatLineAndColumn(sourceFile, node.getStart(sourceFile))}: non-literal require() is disallowed in plugins`);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return errors;
}

function collectSourceFiles(dir: string, realPluginRoot: string, errors: string[]): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      const realTarget = tryRealpath(full);
      if (!isStrictlyInside(realTarget, realPluginRoot)) {
        errors.push(`${full}: symlink target escapes plugin boundary (${realTarget})`);
      }
      continue;
    }
    if (entry.isDirectory()) {
      results.push(...collectSourceFiles(full, realPluginRoot, errors));
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name))) {
      results.push(full);
    }
  }
  return results.sort();
}

export function checkPluginBoundaries(rootDir: string): { ok: boolean; errors: string[] } {
  const pluginsDir = resolve(rootDir, 'src', 'plugins');
  const kernelContractPath = resolve(rootDir, 'src', 'kernel', 'index.ts');
  if (!existsSync(pluginsDir)) return { ok: true, errors: [] };

  const errors: string[] = [];
  for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
    const full = join(pluginsDir, entry.name);
    if (!entry.isDirectory()) {
      if (SOURCE_EXTENSIONS.has(extname(entry.name)) || entry.isFile() || entry.isSymbolicLink()) {
        errors.push(`${full}: plugins must live under src/plugins/<name>/ directories`);
      }
      continue;
    }
    const pluginName = entry.name;
    const realPluginRoot = tryRealpath(full);
    for (const filePath of collectSourceFiles(full, realPluginRoot, errors)) {
      const sourceText = readFileSync(filePath, 'utf8');
      errors.push(...checkPluginFile(filePath, sourceText, { pluginsDir, pluginName, kernelContractPath }));
    }
  }
  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkPluginBoundaries(process.cwd());
  if (result.ok) console.log('OK');
  else {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  }
}
