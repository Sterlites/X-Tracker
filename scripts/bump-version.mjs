#!/usr/bin/env node
/**
 * Atomically bump the extension version in BOTH manifest.json and shared/constants.js.
 *
 * Usage:
 *   node scripts/bump-version.mjs              # patch bump (e.g. 3.0.0 -> 3.0.1)
 *   node scripts/bump-version.mjs --minor      # minor bump (e.g. 3.0.1 -> 3.1.0)
 *   node scripts/bump-version.mjs --major      # major bump (e.g. 3.1.0 -> 4.0.0)
 *   node scripts/bump-version.mjs 3.2.0        # explicit semver
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST_PATH = path.join(ROOT_DIR, 'manifest.json');
const CONSTANTS_PATH = path.join(ROOT_DIR, 'shared', 'constants.js');

function computeNextVersion(current, arg) {
  if (arg && /^\d+\.\d+\.\d+$/.test(arg)) {
    return arg;
  }
  const match = String(current || '').match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    throw new Error(`Invalid current version "${current}". Expected X.Y.Z semver.`);
  }
  let major = Number(match[1]);
  let minor = Number(match[2]);
  let patch = Number(match[3]);

  if (arg === '--major') {
    major += 1;
    minor = 0;
    patch = 0;
  } else if (arg === '--minor') {
    minor += 1;
    patch = 0;
  } else {
    patch += 1;
  }
  return `${major}.${minor}.${patch}`;
}

const arg = process.argv[2] || '--patch';
const manifestRaw = fs.readFileSync(MANIFEST_PATH, 'utf8');
const manifest = JSON.parse(manifestRaw);
const nextVersion = computeNextVersion(manifest.version, arg);

// Preserve original line endings and formatting
const updatedManifest = manifestRaw.replace(
  /("version"\s*:\s*")\d+\.\d+\.\d+(")/,
  `$1${nextVersion}$2`
);
if (updatedManifest === manifestRaw) {
  throw new Error('Could not locate "version" field in manifest.json');
}

const constantsRaw = fs.readFileSync(CONSTANTS_PATH, 'utf8');
const updatedConstants = constantsRaw.replace(
  /(export const APP_VERSION\s*=\s*['"])\d+\.\d+\.\d+(['"])/,
  `$1${nextVersion}$2`
);
if (updatedConstants === constantsRaw) {
  throw new Error('Could not locate APP_VERSION constant in shared/constants.js');
}

fs.writeFileSync(MANIFEST_PATH, updatedManifest, 'utf8');
fs.writeFileSync(CONSTANTS_PATH, updatedConstants, 'utf8');
console.log(`Bumped version: ${manifest.version} -> ${nextVersion}`);
