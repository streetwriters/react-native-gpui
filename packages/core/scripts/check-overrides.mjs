// Checks overrides.json against the installed React Native: every override is
// recorded, every record has its file, and the upstream file each one was made
// from has not changed since. Exits 1 and lists what is wrong.
//
//   node scripts/check-overrides.mjs [--update]
//
// `--update` records the current hash of each upstream file. Merge the upstream
// changes into the overrides first.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const coreRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const manifestPath = path.join(coreRoot, 'overrides.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const reactNative = path.dirname(
  createRequire(manifestPath).resolve('react-native/package.json'),
);
const UPSTREAM = 'packages/react-native/';

// The npm package leaves these out, so there is nothing to compare with.
const notInstalled = file => file.startsWith(`${UPSTREAM}ReactCxxPlatform`);

/** The hash `react-native-platform-override` records: of the CRLF form. */
const hash = file =>
  createHash('sha1')
    .update(fs.readFileSync(file, 'utf8').replace(/(?<!\r)\n/gu, '\r\n'))
    .digest('hex');

const problems = [];
const installed = JSON.parse(
  fs.readFileSync(path.join(reactNative, 'package.json'), 'utf8'),
).version;
if (installed !== manifest.baseVersion)
  problems.push(
    `made for react-native ${manifest.baseVersion}, but ${installed} is installed`,
  );

const recorded = [];
for (const override of manifest.overrides) {
  const name = override.file ?? override.directory;
  recorded.push(name);
  if (!fs.existsSync(path.join(coreRoot, name)))
    problems.push(`${name}: recorded, but does not exist`);
  if (!override.baseFile || notInstalled(override.baseFile)) continue;
  const base = path.join(reactNative, override.baseFile.slice(UPSTREAM.length));
  if (!override.baseFile.startsWith(UPSTREAM) || !fs.existsSync(base)) {
    problems.push(`${name}: no upstream file ${override.baseFile}`);
    continue;
  }
  const current = hash(base);
  if (current === override.baseHash) continue;
  if (process.argv.includes('--update')) override.baseHash = current;
  else problems.push(`${name}: upstream has changed (${override.baseFile})`);
}

for (const root of [
  'ReactCommonOverrides',
  'ReactCommonOverrides.loom',
  'src-gpui',
]) {
  for (const entry of fs.readdirSync(path.join(coreRoot, root), {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile() || /^(README\.md|\..*)$/u.test(entry.name)) continue;
    const file = path
      .relative(coreRoot, path.join(entry.parentPath, entry.name))
      .replaceAll(path.sep, '/');
    if (!recorded.some(name => file === name || file.startsWith(`${name}/`)))
      problems.push(`${file}: not recorded`);
  }
}

if (process.argv.includes('--update'))
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
for (const problem of problems) console.error(problem);
if (problems.length > 0) process.exit(1);
console.log(`${manifest.overrides.length} overrides are up to date`);
