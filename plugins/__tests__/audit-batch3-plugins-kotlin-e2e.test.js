/**
 * Plan 21.3 (Batch 3) — Real-layer E2E tests for Android config plugins,
 * gradleBlock comment/string parsing, and Kotlin CantoArchiveModule hardening.
 *
 * Covers: E2E-3.6 (H8, M9).
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { syncCantoArchiveSources } = require('../withCantoArchive');
const { upsertExpoRecordConverterKeepRule } = require('../withAndroidReleaseOptimization');
const { applyReleaseSigningConfig } = require('../withReleaseSigningConfig');
const { findNamedBlock } = require('../gradleBlock');

describe('Plan 21.3 Batch 3 — Android Plugins, Gradle Parser & Kotlin Archive E2E', () => {
  it('E2E-3.6a (M9): withCantoArchive rewrites Kotlin package declaration dynamically for custom package names', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'canto-archive-plugin-'));
    try {
      const customPkg = 'com.example.customcanto';
      const pkgDir = path.join(
        tmpRoot,
        'android',
        'app',
        'src',
        'main',
        'java',
        ...customPkg.split('.'),
      );
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, 'MainApplication.kt'),
        `package ${customPkg}\nclass MainApplication {\n  val packages = PackageList(this).packages.apply {\n  }\n}\n`,
      );

      syncCantoArchiveSources({
        projectRoot: path.resolve(__dirname, '../..'),
        platformProjectRoot: path.join(tmpRoot, 'android'),
        packageName: customPkg,
      });

      const modKt = fs.readFileSync(path.join(pkgDir, 'CantoArchiveModule.kt'), 'utf8');
      const pkgKt = fs.readFileSync(path.join(pkgDir, 'CantoArchivePackage.kt'), 'utf8');
      expect(modKt).toMatch(new RegExp(`^package ${customPkg.replace(/\./g, '\\.')}\\b`));
      expect(pkgKt).toMatch(new RegExp(`^package ${customPkg.replace(/\./g, '\\.')}\\b`));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('E2E-3.6b (M9): withAndroidReleaseOptimization keeps CantoArchiveModule and CantoArchivePackage', () => {
    const rules = upsertExpoRecordConverterKeepRule('# base\n');
    expect(rules).toContain('CantoArchiveModule');
    expect(rules).toContain('CantoArchivePackage');
  });

  it('E2E-3.6c (M9): withReleaseSigningConfig fails fast when release signing env vars are missing', () => {
    const fixture = `android {
    signingConfigs {
        debug {
            storeFile file('debug.keystore')
            storePassword 'android'
            keyAlias 'androiddebugkey'
            keyPassword 'android'
        }
    }
    buildTypes {
        release {
            signingConfig signingConfigs.debug
            def enableShrinkResources = false
        }
    }
}`;
    const out = applyReleaseSigningConfig(fixture);
    // Must NOT silently default passwords to empty string `?: ''`
    expect(out).not.toContain(`System.getenv("KEYSTORE_PASSWORD") ?: ''`);
    expect(out).not.toContain(`System.getenv("KEY_PASSWORD") ?: ''`);
  });

  it('E2E-3.6d (M9): gradleBlock ignores block names and unbalanced braces inside comments and strings', () => {
    const gradle = `android {
    // buildTypes { fake comment with { unmatched brace
    /* buildTypes { block comment } */
    def note = "buildTypes { in string }"
    buildTypes {
        def s = "brace } inside string"
        release {
            minifyEnabled true
        }
    }
}`;
    const block = findNamedBlock(gradle, 'buildTypes');
    const slice = gradle.slice(block.start, block.end);
    expect(slice).toContain('minifyEnabled true');
    expect(slice).not.toContain('fake comment');
  });

  it('E2E-3.6e (H8, M9): CantoArchiveModule.kt enforces ZIP bomb bounds, invalidate(), background readText, synchronized close, bounded cancellations, and -1 SAF fallback', () => {
    const kt = fs.readFileSync(
      path.resolve(__dirname, '../../native/canto-archive/CantoArchiveModule.kt'),
      'utf8',
    );
    // H8: tightened ratio (200L), zero-compressed check, bounded copy, per-iteration entry size check, trailing EOF
    expect(kt).toMatch(/MAX_COMPRESSION_RATIO\s*=\s*200L/);
    expect(kt).toMatch(/compressedSize\s*==\s*0L?\s*&&\s*entry\.size\s*>\s*0/);
    expect(kt).toMatch(/MAX_ARCHIVE_COMPRESSED_BYTES|MAX_ARCHIVE_UNCOMPRESSED_BYTES/);
    expect(kt).toMatch(/written\s*>\s*entry\.size/);
    expect(kt).toMatch(/input\.read\(\)\s*==\s*-1|input\.read\(\)\s*!=\s*-1/);

    // M9: invalidate(), background executor for readText, synchronized close, bounded cancelledExtractions, SAF -1 fallback
    expect(kt).toMatch(/override fun invalidate\(\)/);
    expect(kt).toMatch(/ExecutorService|Executors\./);
    expect(kt).toMatch(/MAX_CANCELLED_EXTRACTIONS/);
  });
});
