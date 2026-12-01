// Build a local release archive from the package allowlist. All temporary
// files stay under the selected output directory, outside the working source.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fs.realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const destinationArg = process.argv[2];
if (process.argv.length !== 3 || !destinationArg) {
  throw new Error('Usage: node scripts/pack-release.mjs <output directory>');
}
const destination = path.resolve(destinationArg);
const relativeOutput = path.relative(root, destination);
if (!relativeOutput || (!relativeOutput.startsWith('..' + path.sep) && relativeOutput !== '..' && !path.isAbsolute(relativeOutput))) {
  throw new Error('Choose an output directory outside the source directory');
}
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (manifest.name !== 'dsh-feiyu-memory' || !/^\d+\.\d+\.\d+(?:-rc\.[1-9]\d*)?$/.test(manifest.version)) {
  throw new Error('Expected a dsh-feiyu-memory stable or release candidate version');
}
const stamp = 'lib/build-info.json';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const nodeDir = path.dirname(process.execPath);
const npm = [process.env.npm_execpath, path.join(nodeDir, 'node_modules/npm/bin/npm-cli.js'),
  path.resolve(nodeDir, '../lib/node_modules/npm/bin/npm-cli.js'),
  path.resolve(nodeDir, '../share/nodejs/npm/bin/npm-cli.js')]
  .find(file => file && path.basename(file) === 'npm-cli.js' && fs.existsSync(file));
if (!npm) throw new Error('Cannot locate the npm CLI for this Node installation');

fs.mkdirSync(destination, { recursive: true });
const temp = fs.mkdtempSync(path.join(destination, '.feiyu-release-'));
const stage = path.join(temp, 'package');
function pack() {
  const args = [npm, 'pack', '--json', '--ignore-scripts', '--offline', '--no-audit', '--no-fund',
    '--no-update-notifier', '--userconfig=' + path.join(temp, 'user.npmrc'),
    '--globalconfig=' + path.join(temp, 'global.npmrc'), '--cache=' + path.join(temp, 'cache'),
    '--pack-destination=' + temp];
  return JSON.parse(execFileSync(process.execPath, args, { cwd: stage, encoding: 'utf8' }))[0];
}

try {
  const sources = new Set(['package.json', 'LICENSE']);
  for (const name of manifest.files) {
    if (name === stamp) continue;
    if (name === 'lib/*.js') {
      for (const entry of fs.readdirSync(path.join(root, 'lib'))) {
        if (/^[\w-]+\.js$/.test(entry)) sources.add('lib/' + entry);
      }
    } else {
      if (!/^(?:[\w\p{L}.-]+\/)*[\w\p{L}.-]+$/u.test(name) || name.split('/').includes('..')) {
        throw new Error('Expected an explicit file path in the package allowlist: ' + name);
      }
      sources.add(name);
    }
  }
  const files = [...sources].sort();
  const pairs = [];
  for (const name of files) {
    const source = path.join(root, name);
    if (fs.realpathSync(source) !== source || !fs.lstatSync(source).isFile()) throw new Error('Expected a regular source file: ' + name);
    const bytes = fs.readFileSync(source);
    const target = path.join(stage, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { mode: 0o644 });
    pairs.push([name, sha(bytes)]);
  }
  const contentSha256 = sha(JSON.stringify(pairs));
  fs.writeFileSync(path.join(stage, stamp), JSON.stringify({ version: manifest.version, contentSha256 }) + '\n');
  const result = pack();
  const packedFiles = result.files.map(entry => entry.path).sort();
  if (JSON.stringify(packedFiles) !== JSON.stringify([...files, stamp].sort())) {
    throw new Error('Packed file list changed after stamping');
  }
  const output = path.join(destination, result.filename);
  fs.copyFileSync(path.join(temp, result.filename), output, fs.constants.COPYFILE_EXCL);
  console.log(JSON.stringify({ file: output, version: manifest.version, files: packedFiles.length,
    contentSha256, sha256: sha(fs.readFileSync(output)) }));
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
