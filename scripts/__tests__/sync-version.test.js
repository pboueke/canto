/**
 * Plan 21.6 (Batch 6) — portable version sync used by .husky/pre-commit.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { syncVersion } = require('../sync-version');

function fixture(version, { appVersion = '1.0.0', gradle = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'canto-sync-version-'));
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  write('CHANGELOG.md', `# Changelog\n\n## v${version} — notes\n\n## v1.0.0\n`);
  write('package.json', `${JSON.stringify({ name: 'canto', version: appVersion }, null, 2)}\n`);
  write(
    'app.json',
    `${JSON.stringify({ expo: { version: appVersion, android: { versionCode: 7 } } }, null, 2)}\n`,
  );
  write('README.md', `![v](https://img.shields.io/badge/version-${appVersion}-blue)\n`);
  if (gradle) {
    write(
      'android/app/build.gradle',
      `android {\n  defaultConfig {\n    versionCode 41\n    versionName "${appVersion}"\n  }\n}\n`,
    );
  }
  return dir;
}

const readJson = (dir, file) => JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));

describe('sync-version', () => {
  it('syncs every version field and bumps versionCode once on a version change', () => {
    const dir = fixture('1.1.0');
    const changed = syncVersion(dir);
    expect(changed.sort()).toEqual(
      ['README.md', 'android/app/build.gradle', 'app.json', 'package.json'].sort(),
    );
    expect(readJson(dir, 'package.json').version).toBe('1.1.0');
    expect(readJson(dir, 'app.json').expo).toEqual({
      version: '1.1.0',
      android: { versionCode: 8 },
    });
    const gradle = fs.readFileSync(path.join(dir, 'android/app/build.gradle'), 'utf8');
    expect(gradle).toMatch(/versionCode 42\n/);
    expect(gradle).toMatch(/versionName "1.1.0"/);
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toMatch(/version-1\.1\.0-blue/);
    // Idempotent: a second run changes nothing (no double versionCode bump).
    expect(syncVersion(dir)).toEqual([]);
    expect(readJson(dir, 'app.json').expo.android.versionCode).toBe(8);
  });

  it('is a no-op when the CHANGELOG already matches or has no version', () => {
    const same = fixture('1.0.0', { gradle: false });
    expect(syncVersion(same)).toEqual([]);
    const none = fixture('1.0.0');
    fs.writeFileSync(path.join(none, 'CHANGELOG.md'), '# Changelog\n');
    expect(syncVersion(none)).toEqual([]);
  });
});
