/**
 * Plan 21.6 (Batch 6) — repository contract tests (CSP, dependencies, CI,
 * documentation and tooling). These read the files that ship or gate a
 * release and fail when one drifts from its contract.
 *
 * Covers E2E-6.1 (M13), E2E-6.2 (M14), E2E-6.3 (M15), E2E-6.4 (Low).
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '..', '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const pkg = JSON.parse(read('package.json')) as {
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
};

function filesUnder(dir: string, ext: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(root, dir), { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === '__tests__' || entry.name === '__mocks__') continue;
      out.push(...filesUnder(path, ext));
    } else if (ext.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

describe('Plan 21.6 Batch 6 — repository contracts', () => {
  it('E2E-6.1 (M13): the Web CSP is enforced and allows every Google origin the app calls', () => {
    const headers = read('web/public/_headers');
    expect(headers).not.toMatch(/Content-Security-Policy-Report-Only/);
    const csp = headers.match(/^\s*Content-Security-Policy:\s*(.+)$/m)?.[1];
    expect(csp).toBeDefined();
    const directive = (name: string) =>
      csp!
        .split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${name} `)) ?? '';
    expect(directive('script-src')).toBe("script-src 'self'");
    for (const origin of [
      'https://www.googleapis.com',
      'https://oauth2.googleapis.com',
      'https://accounts.google.com',
    ]) {
      expect(directive('connect-src')).toContain(origin);
    }
    expect(directive('frame-ancestors')).toBe("frame-ancestors 'none'");
    expect(directive('object-src')).toBe("object-src 'none'");
    // Every Google API origin referenced by app code is covered.
    const used = new Set<string>();
    for (const file of [...filesUnder('src', /\.tsx?$/), ...filesUnder('app', /\.tsx?$/)]) {
      for (const match of read(file).matchAll(/https:\/\/[a-z0-9.-]+\.googleapis\.com/g)) {
        used.add(match[0]);
      }
    }
    for (const origin of used) expect(directive('connect-src')).toContain(origin);
    // 0.21.9: web backup import reads the picked zip with fetch() on the
    // blob: URL expo-document-picker returns. Chrome refuses that under
    // connect-src 'self', which broke import once the CSP was enforced.
    expect(directive('connect-src').split(/\s+/)).toContain('blob:');
  });

  it('E2E-6.2 (M14): fresh clones are set up and dependencies are classified correctly', () => {
    expect(existsSync(join(root, 'google-credentials.ts.example'))).toBe(true);
    expect(read('google-credentials.ts.example')).toMatch(/export const GOOGLE_CREDENTIALS/);
    expect(read('Makefile')).toMatch(/google-credentials\.ts\.example/);
    expect(read('CONTRIBUTING.md')).toMatch(/google-credentials\.ts\.example/);

    expect(pkg.dependencies['jest-expo']).toBeUndefined();
    expect(pkg.devDependencies['jest-expo']).toBeDefined();

    // Runtime code never imports a dev-only crypto dependency.
    for (const file of [...filesUnder('src', /\.tsx?$/), ...filesUnder('app', /\.tsx?$/)]) {
      expect(`${file}: ${/from '@noble\/ciphers/.test(read(file))}`).toBe(`${file}: false`);
    }

    const manifest = JSON.parse(read('src/assets/dep-manifest.json')) as
      | { name: string }[]
      | { dependencies?: { name: string }[] };
    const names = (Array.isArray(manifest) ? manifest : (manifest.dependencies ?? [])).map(
      (dep) => dep.name,
    );
    expect(names).not.toContain('jest-expo');
  });

  it('E2E-6.3 (M15): workflows never interpolate event data into shell and pin third-party code', () => {
    for (const workflow of readdirSync(join(root, '.github/workflows'))) {
      const text = read(`.github/workflows/${workflow}`);
      // `${{ ... }}` inside a `run:` block is expanded before the shell parses
      // it, so attacker-controlled PR fields become shell code.
      const runBlocks = text.split(/\n\s*-?\s*(?:name|uses|with|env|if):/);
      for (const block of runBlocks) {
        const run = block.match(/\brun:\s*\|?([\s\S]*)/)?.[1] ?? '';
        expect(`${workflow}: ${/\$\{\{\s*github\.event\./.test(run)}`).toBe(`${workflow}: false`);
      }
    }
    const review = read('.github/workflows/pr-review.yml');
    expect(review).toMatch(/git -C \/tmp\/carranca checkout --detach [0-9a-f]{40}\b/);
    const ci = read('.github/workflows/ci.yml');
    expect(ci).toMatch(/npm audit/);
    expect(ci).toMatch(/expo export --platform web/);
  });

  it('E2E-6.4 (Low): documentation and tooling match the codebase', () => {
    const contributing = read('CONTRIBUTING.md');
    expect(contributing).toMatch(/20 languages/);
    expect(contributing).toMatch(/10 themes/);
    expect(contributing).toMatch(/95%/);
    expect(contributing).toMatch(/canto-data/);
    expect(read('README.md')).toMatch(/coverage.*(src\/lib|lib|hooks)/is);
    expect(read('SECURITY.md')).toMatch(/requireAuthentication/);
    expect(read('SECURITY.md')).toMatch(/rate limit/i);
    expect(read('PRIVACY.md')).toMatch(/screenshot/i);
    expect(read('docs/privacy.html')).toMatch(/class="back" href="\.\/"/);

    expect(read('.gitignore')).toMatch(/^\.idea\/$/m);
    expect(existsSync(join(root, 'src/components/journal/ExportMenu.tsx'))).toBe(false);

    const preCommit = read('.husky/pre-commit');
    expect(preCommit).toMatch(/^set -e$/m);
    expect(preCommit).not.toMatch(/grep -oP|sed -i/);
    expect(preCommit).not.toMatch(/\bjest\b/);
    expect(preCommit).toMatch(/node scripts\/sync-version\.js/);
    expect(pkg.scripts.badges).toBeDefined();
  });
});

describe('Plan 21.6 Batch 6 — no dead StyleSheet rules', () => {
  it('E2E-6.4 (Low): every StyleSheet rule in a UI module is referenced', () => {
    const dead: string[] = [];
    for (const file of [
      ...filesUnder('src/components', /\.tsx$/),
      ...filesUnder('app', /\.tsx$/),
    ]) {
      const source = read(file);
      const sheet = source.match(/const styles = StyleSheet\.create\(\{\n([\s\S]*?)\n\}\);/);
      if (!sheet) continue;
      const rest = source.replace(sheet[0], '');
      for (const [, key] of sheet[1].matchAll(/^ {2}([a-zA-Z0-9_]+): \{/gm)) {
        if (!new RegExp(`styles\\.${key}\\b`).test(rest)) dead.push(`${file}:${key}`);
      }
    }
    expect(dead).toEqual([]);
  });
});
