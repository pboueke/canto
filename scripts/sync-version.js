#!/usr/bin/env node
/**
 * Sync the version from the newest `## vX.Y.Z` CHANGELOG heading into
 * package.json, app.json (+ android.versionCode), android/app/build.gradle
 * (+ versionCode), packages/canto-data/package.json and the README badge.
 *
 * Portable replacement for the former GNU-only `grep -oP`/`sed -i` hook logic.
 * Each versionCode is bumped exactly once per version change, so re-running
 * is a no-op. Run by .husky/pre-commit; prints nothing when nothing changed.
 */
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

function readIfExists(file) {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

/** Returns the repo-relative paths it changed. */
function syncVersion(root) {
  const changelog = readIfExists(path.join(root, 'CHANGELOG.md'));
  const version = changelog?.match(/^## v([^\s]+)/m)?.[1];
  if (!version) return [];
  const changed = [];

  for (const rel of ['package.json', 'packages/canto-data/package.json']) {
    const file = path.join(root, rel);
    if (!fs.existsSync(file)) continue;
    const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (pkg.version !== version) {
      pkg.version = version;
      writeJson(file, pkg);
      changed.push(rel);
    }
  }

  const appFile = path.join(root, 'app.json');
  if (fs.existsSync(appFile)) {
    const app = JSON.parse(fs.readFileSync(appFile, 'utf8'));
    if (app.expo && app.expo.version !== version) {
      app.expo.version = version;
      if (app.expo.android && Number.isInteger(app.expo.android.versionCode)) {
        app.expo.android.versionCode += 1;
      }
      writeJson(appFile, app);
      changed.push('app.json');
    }
  }

  const gradleRel = 'android/app/build.gradle';
  const gradleFile = path.join(root, gradleRel);
  const gradle = readIfExists(gradleFile);
  const gradleVersion = gradle?.match(/versionName "([^"]+)"/)?.[1];
  if (gradle && gradleVersion !== undefined && gradleVersion !== version) {
    const next = gradle
      .replace(/versionName "[^"]+"/, `versionName "${version}"`)
      .replace(/versionCode (\d+)/, (_, code) => `versionCode ${Number(code) + 1}`);
    fs.writeFileSync(gradleFile, next);
    changed.push(gradleRel);
  }

  const readmeFile = path.join(root, 'README.md');
  const readme = readIfExists(readmeFile);
  if (readme && /version-[0-9.]+-/.test(readme) && !readme.includes(`version-${version}-`)) {
    fs.writeFileSync(readmeFile, readme.replace(/version-[0-9.]+-/g, `version-${version}-`));
    changed.push('README.md');
  }

  return changed;
}

module.exports = { syncVersion };

if (require.main === module) {
  const root = path.resolve(__dirname, '..');
  const changed = syncVersion(root);
  // android/ is generated and gitignored; never stage it.
  const tracked = changed.filter((rel) => !rel.startsWith('android/'));
  if (tracked.length > 0) {
    execFileSync('git', ['add', '--', ...tracked], { cwd: root, stdio: 'inherit' });
    console.log(`sync-version: updated ${changed.join(', ')}`);
  }
}
