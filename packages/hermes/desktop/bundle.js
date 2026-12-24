const { Buffer } = require('node:buffer');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PACKAGE_ROOT = path.resolve(__dirname, '..');
const FETCH_SCRIPT = path.join(PACKAGE_ROOT, 'scripts', 'fetch-binaries.mjs');

const PLATFORM_DIRECTORIES = {
  'darwin-arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'linux-x64': 'linux-x64',
  'linux-arm64': 'linux-arm64',
  'win32-x64': 'win32-x64',
  'win32-arm64': 'win32-arm64',
};

function hostDirectory() {
  const directory = PLATFORM_DIRECTORIES[`${process.platform}-${process.arch}`];
  if (!directory) {
    throw new Error(
      `@react-native-gpui/hermes has no binaries for ${process.platform}-${process.arch}`,
    );
  }
  return directory;
}

const VM_LIBRARY = {
  darwin: 'libhermesvm.dylib',
  linux: 'libhermesvm.so',
  win32: 'hermesvm.dll',
}[process.platform];

function hostBinDirectory() {
  const binRoot =
    process.env.RN_GPUI_HERMES_BIN_ROOT || path.join(PACKAGE_ROOT, 'bin');
  return path.join(binRoot, hostDirectory());
}

function compilerFile() {
  return path.join(
    hostBinDirectory(),
    process.platform === 'win32' ? 'hermesc.exe' : 'hermesc',
  );
}

// Downloads this host's VMs and compiler from the pinned release when any is
// missing, with the script's progress on the terminal.
function ensureBinaries() {
  const dir = hostBinDirectory();
  const wanted = [
    compilerFile(),
    path.join(dir, VM_LIBRARY),
    path.join(dir, 'release', VM_LIBRARY),
  ];
  if (wanted.every(file => fs.existsSync(file))) return;
  console.log('Downloading the Hermes binaries for this platform (once)');
  execFileSync(
    process.execPath,
    [FETCH_SCRIPT, '--platform', hostDirectory()],
    { cwd: PACKAGE_ROOT, stdio: 'inherit' },
  );
}

function compilerPath() {
  const candidate = compilerFile();
  if (!fs.existsSync(candidate)) ensureBinaries();
  if (!fs.existsSync(candidate)) {
    throw new Error(
      `hermesc not found at ${candidate} after downloading the Hermes binaries. ` +
        `Install them by hand with \`node ${FETCH_SCRIPT} --from <hermes-zip>\`.`,
    );
  }
  return candidate;
}

module.exports = {
  ensureBinaries,

  // Hermes bytecode is not source, so the transform must emit the profile the
  // Hermes parser and optimizer expect.
  metroConfig: () => ({
    transformer: { unstable_transformProfile: 'hermes-stable' },
  }),

  bundleExtension: '.hbc',

  // The first four bytes of a Hermes bytecode file, followed by the version.
  // Hermes and React Native's loader identify bytecode by content, not extension.
  bytecodeMagic: Buffer.from([0xc6, 0x1f, 0xbc, 0x03]),

  compile: ({ input, output, sourcemapInput, sourcemapOutput, dev }) => {
    // `-w` silences the undefined-variable warnings Hermes emits for a bundled
    // React Native runtime, and each one quotes the whole minified source line —
    // about 120 KB a time, 1.5-2 MB a build. That buried every CI log. React
    // Native's own release scripts compile with warnings off for the same
    // reason; `dev` builds keep them, because there the source is readable and a
    // warning can be acted on.
    const args = ['-emit-binary', '-out', output];
    if (!dev) args.push('-w', '-O');
    if (sourcemapInput) args.push('-source-map', sourcemapInput);
    if (sourcemapOutput) args.push('-output-source-map');
    args.push(input);
    execFileSync(compilerPath(), args, { stdio: 'inherit' });
    // The compiler chooses the name itself.
    if (
      sourcemapOutput &&
      path.resolve(sourcemapOutput) !== `${path.resolve(output)}.map`
    ) {
      fs.renameSync(`${output}.map`, sourcemapOutput);
    }
    return { output };
  },
};
