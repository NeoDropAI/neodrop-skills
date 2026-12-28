import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const scriptPath = fileURLToPath(import.meta.url);
const scriptDir = dirname(scriptPath);
const isMonorepo = basename(scriptDir) === 'scripts';
const root = dirname(scriptDir);
const pkg = isMonorepo ? root : join(root, 'skills/neodrop-cli');

const read = (file) => readFileSync(file, 'utf8');

function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (['.git', 'node_modules'].includes(entry.name)) return [];
    return entry.isDirectory() ? files(path) : [path];
  });
}

function isPackEntry(value) {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Array.isArray(value.files)
  );
}

function extractPackEntry(parsed, pkgName) {
  if (Array.isArray(parsed)) {
    const first = parsed[0];
    return isPackEntry(first) ? first : null;
  }
  if (parsed !== null && typeof parsed === 'object') {
    if (
      pkgName &&
      Object.hasOwn(parsed, pkgName) &&
      isPackEntry(parsed[pkgName])
    ) {
      return parsed[pkgName];
    }
    for (const value of Object.values(parsed)) {
      if (isPackEntry(value)) return value;
    }
    if (isPackEntry(parsed)) return parsed;
  }
  return null;
}

/**
 * Extract and parse the pack entry emitted by `npm pack --dry-run --json`,
 * supporting both npm <=11 top-level arrays (`[{ files: [...] }]`) and
 * npm 12+ package-keyed objects (`{ "<pkg>": { files: [...] } }`), while
 * tolerating leading/trailing non-JSON text such as `npm notice` lines.
 */
export function parseNpmPackJson(packRaw, pkgName) {
  const trimmed = packRaw.trim();
  if (
    (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
    (trimmed.startsWith('{') && trimmed.endsWith('}'))
  ) {
    try {
      const entry = extractPackEntry(JSON.parse(trimmed), pkgName);
      if (entry) return entry;
    } catch {
      // Fall through to bracket-matched extraction.
    }
  }

  for (let start = 0; start < packRaw.length; start++) {
    const open = packRaw[start];
    if (open !== '{' && open !== '[') continue;
    const close = open === '{' ? '}' : ']';

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < packRaw.length; i++) {
      const ch = packRaw[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === open) {
        depth++;
      } else if (ch === close) {
        depth--;
        if (depth === 0) {
          try {
            const entry = extractPackEntry(
              JSON.parse(packRaw.slice(start, i + 1)),
              pkgName,
            );
            if (entry) return entry;
          } catch {
            // Try the next candidate.
          }
          break;
        }
      }
    }
  }

  throw new Error(`Unexpected npm pack output: ${packRaw}`);
}

async function runCheck() {
  // 1. Syntax check all JS/MJS/CJS files.
  const all = files(root);
  for (const path of all.filter((file) => /\.(?:[cm]?js)$/.test(file))) {
    execFileSync(process.execPath, ['--check', path]);
  }

  // 2. Manifest, version parity, and strict zero-dependency invariant.
  const manifest = JSON.parse(read(join(pkg, 'package.json')));
  for (const depField of [
    'dependencies',
    'devDependencies',
    'optionalDependencies',
    'peerDependencies',
  ]) {
    assert.equal(
      Object.keys(manifest[depField] || {}).length,
      0,
      `${depField} must remain empty to preserve zero-dependency standalone publishing`,
    );
  }

  const skill = read(join(pkg, 'SKILL.md'));
  assert.equal(skill.match(/^version: (.+)$/m)?.[1], manifest.version);

  const { USER_AGENT } = await import(
    pathToFileURL(join(pkg, 'lib/api.mjs')).href
  );
  assert.equal(USER_AGENT.split(' ')[0], `neodrop-cli/${manifest.version}`);

  // Enforce zero external imports across bin/ and lib/ (only node:* and relative paths).
  for (const path of all.filter((file) => {
    const rel = relative(pkg, file).replaceAll('\\', '/');
    return /^(?:bin|lib)\/.*\.mjs$/.test(rel);
  })) {
    const src = read(path);
    for (const [, specifier] of src.matchAll(
      /\b(?:import|export)\s+[\s\S]*?\bfrom\s+["']([^"']+)["']/g,
    )) {
      const allowed =
        specifier.startsWith('node:') ||
        specifier.startsWith('./') ||
        specifier.startsWith('../');
      assert.ok(
        allowed,
        `Disallowed external import "${specifier}" in ${relative(pkg, path)}`,
      );
    }
  }

  // 3. Parse all leaf commands (including nested dispatch groups) from bin/neodrop.mjs.
  const bin = join(pkg, manifest.bin.neodrop);
  const source = read(bin);

  const subTables = new Map();
  for (const [, tableName, body] of source.matchAll(
    /const (\w+_SUB) = \{\n([\s\S]*?)\n\};/g,
  )) {
    const entries = [];
    for (const [, sub] of body.matchAll(
      /^ {2}["']?([\w-]+)["']?:\s*cmd\w+/gm,
    )) {
      entries.push({ sub, nestedTable: null });
    }
    for (const [, sub, nestedTable] of body.matchAll(
      /^ {2}["']?([\w-]+)["']?:\s*\(rest\)\s*=>[\s\S]*?dispatchGroup\(\s*["'][^"']+["'],\s*(\w+_SUB)/gm,
    )) {
      entries.push({ sub, nestedTable });
    }
    subTables.set(tableName, entries);
  }

  function expandTable(prefix, tableName, out) {
    const entries = subTables.get(tableName);
    assert.ok(
      entries && entries.length > 0,
      `Missing or empty dispatch table ${tableName}`,
    );
    for (const entry of entries) {
      const full = `${prefix} ${entry.sub}`;
      if (entry.nestedTable) {
        expandTable(full, entry.nestedTable, out);
      } else {
        out.add(full);
      }
    }
  }

  const commands = new Set();
  const switchMatch = source.match(/switch \(cmd\) \{([\s\S]*?)\n {2}\}/);
  assert.ok(
    switchMatch,
    'Unable to locate top-level switch(cmd) in bin/neodrop.mjs',
  );
  const switchBody = switchMatch[1];

  for (const [, cmd, body] of switchBody.matchAll(
    /^ {4}case ["']([\w-]+)["']:\s*\n([\s\S]*?)(?=^ {4}case ["']|^ {4}default:)/gm,
  )) {
    if (cmd === 'grains') continue; // legacy alias for posts
    const groupMatch = body.match(
      /dispatchGroup\(\s*["']([^"']+)["'],\s*(\w+_SUB)/,
    );
    if (groupMatch) {
      expandTable(groupMatch[1], groupMatch[2], commands);
    } else {
      commands.add(cmd);
    }
  }
  for (const [, sub] of source.matchAll(
    /if \(sub === ["']([\w-]+)["']\) return cmdChat/g,
  )) {
    commands.add(`chat ${sub}`);
  }

  const help = spawnSync(process.execPath, [bin, '--help'], {
    encoding: 'utf8',
  });
  assert.equal(help.status, 0);
  const listed = new Set(
    [
      ...help.stderr.matchAll(
        /^ {2}(?!npx |--)([a-z][\w-]*(?: [a-z][\w-]*)*)(?: |$)/gm,
      ),
    ].map((match) => match[1]),
  );
  assert.deepEqual(listed, commands, 'CLI help differs from dispatch');

  // 4. Verify every command is documented in SKILL.md, references/commands.md, README.md, README.zh-CN.md.
  const docsToCheck = [
    join(pkg, 'SKILL.md'),
    join(pkg, 'references/commands.md'),
    join(root, 'README.md'),
    join(root, 'README.zh-CN.md'),
  ];
  for (const docPath of docsToCheck) {
    const doc = read(docPath);
    for (const cmd of commands) {
      assert.ok(
        new RegExp(`(?<![\\w-])${cmd}(?![\\w-])`).test(doc),
        `${relative(root, docPath)} missing "${cmd}"`,
      );
    }
  }

  // 5. Verify npm pack contents.
  const packRaw = execFileSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts', '--loglevel=error'],
    {
      cwd: pkg,
      encoding: 'utf8',
      env: { ...process.env, npm_config_loglevel: 'error' },
    },
  );
  const pack = parseNpmPackJson(packRaw, manifest.name);

  const pkgFiles = files(pkg)
    .map((path) => relative(pkg, path).replaceAll('\\', '/'))
    .filter((path) =>
      /^(?:bin\/|lib\/|references\/|SKILL\.md$|package\.json$)/.test(path),
    );
  for (const autoIncluded of ['LICENSE', 'README.md', 'README.zh-CN.md']) {
    if (existsSync(join(pkg, autoIncluded))) {
      pkgFiles.push(autoIncluded);
    }
  }
  assert.deepEqual(
    pack.files.map((file) => file.path).sort(),
    pkgFiles.sort(),
    'Unexpected npm package contents',
  );

  // 6. Run sanitization check when executing inside the monorepo source tree.
  if (isMonorepo) {
    execFileSync(process.execPath, [join(root, 'scripts/sanitize-check.mjs')], {
      stdio: 'inherit',
    });
  }

  console.log(
    `Checked syntax, zero-deps, version ${manifest.version}, ${commands.size} commands and ${pkgFiles.length} packed files.`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  await runCheck();
}
