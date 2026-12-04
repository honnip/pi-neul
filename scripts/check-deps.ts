import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export function isExactSemver(spec: string): boolean {
  const match = version.exec(spec);
  return match !== null && !match[4]?.split('.').some(id => /^0\d+$/.test(id));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

function optionalPeer(pkg: unknown, section: string, name: string) {
  if (section !== 'peerDependencies' || !isRecord(pkg) || !isRecord(pkg.peerDependenciesMeta)) return false;
  const meta = pkg.peerDependenciesMeta[name];
  return isRecord(meta) && meta.optional === true;
}

export function validateDependencyPins(pkg: unknown, lockfile: unknown) {
  const errors: string[] = [];
  if (!isRecord(pkg)) errors.push('Expected a package.json object');
  const lock = isRecord(lockfile) ? lockfile : {};
  if (typeof lock.lockfileVersion !== 'number' || !Number.isInteger(lock.lockfileVersion) || lock.lockfileVersion < 3) {
    errors.push('Expected package-lock.json with lockfileVersion >= 3');
  }
  const packages = isRecord(lock.packages) ? lock.packages : {};
  const root = packages[''];
  if (!isRecord(root)) errors.push('Missing root package in package-lock.json');

  for (const [path, entry] of Object.entries(packages)) {
    if (path.startsWith('node_modules/') && (!isRecord(entry) ||
      (entry.link !== true && !(typeof entry.integrity === 'string' && entry.integrity.trim())))) {
      errors.push('Missing integrity for ' + path);
    }
  }

  function checkOverride(value: unknown, key: string) {
    if (isRecord(value)) {
      for (const [name, child] of Object.entries(value)) checkOverride(child, key + '.' + name);
    } else if (typeof value !== 'string' || !isExactSemver(value)) errors.push(key + ' requires an exact semver pin');
  }
  if (isRecord(pkg) && pkg.overrides !== undefined) checkOverride(pkg.overrides, 'overrides');
  for (const section of sections) {
    const deps = isRecord(pkg) ? pkg[section] : undefined;
    const locked = isRecord(root) ? root[section] : undefined;
    if (isRecord(locked)) {
      for (const name of Object.keys(locked)) {
        if (!isRecord(deps) || !Object.hasOwn(deps, name)) errors.push('Stale lockfile root ' + section + '.' + name);
      }
    }
    if (deps === undefined) continue;
    if (!isRecord(deps)) {
      errors.push(`Invalid package.json ${section}`);
      continue;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== 'string' || !isExactSemver(spec)) {
        errors.push(`${section}.${name} requires an exact semver pin`);
        continue;
      }
      if (!isRecord(locked) || locked[name] !== spec) errors.push(`Expected lockfile root ${section}.${name} to equal ${spec}`);
      const entry = packages[`node_modules/${name}`];
      if (entry === undefined && optionalPeer(pkg, section, name)) continue;
      if (!isRecord(entry) || entry.version !== spec) errors.push(`Expected locked node_modules/${name} version ${spec}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function checkDependencyDirectory(rootDir: string) {
  function readJson(name: string): unknown {
    return JSON.parse(readFileSync(join(rootDir, name), 'utf8'));
  }
  try {
    const pkg = readJson('package.json');
    const lock = readJson('package-lock.json');
    const result = validateDependencyPins(pkg, lock);
    const hidden = 'node_modules/.package-lock.json';
    if (isRecord(pkg) && isRecord(lock) && isRecord(lock.packages) && existsSync(join(rootDir, hidden))) {
      const installed = readJson(hidden);
      if (!isRecord(installed) || !isRecord(installed.packages)) throw new Error('Invalid ' + hidden);
      for (const section of sections) {
        const deps = pkg[section];
        if (!isRecord(deps)) continue;
        for (const name of Object.keys(deps)) {
          const key = 'node_modules/' + name;
          const actual = installed.packages[key];
          if (actual === undefined && optionalPeer(pkg, section, name)) continue;
          const expected = lock.packages[key];
          if (!isRecord(actual) || !isRecord(expected) || actual.version !== expected.version) {
            result.errors.push('Installed version mismatch for ' + key);
          }
        }
      }
    }
    return { ok: result.errors.length === 0, errors: result.errors };
  } catch (error) {
    return { ok: false, errors: [String(error)] };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = checkDependencyDirectory(process.cwd());
  if (result.ok) console.log('OK');
  else {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  }
}
