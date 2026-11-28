/**
 * Plan 21.7 item 6: a Switch without an accessible name is read by TalkBack
 * as just "switch" (and, on web, react-native-web renders it without an
 * aria-label). Every Switch in the app must set accessibilityLabel.
 */
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

const ROOTS = ['src', 'app'].map((dir) => join(__dirname, '..', '..', '..', dir));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (name === '__tests__' || name === 'node_modules') return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.tsx$/.test(name) ? [path] : [];
  });
}

/** The JSX opening tag of each `<Switch`, up to its matching `/>` or `>`. */
function switchTags(source: string): string[] {
  const tags: string[] = [];
  const re = /<Switch\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(source))) {
    let depth = 0;
    let i = match.index + 1;
    for (; i < source.length; i++) {
      const ch = source[i];
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth === 0) break;
    }
    tags.push(source.slice(match.index, i + 1));
  }
  return tags;
}

describe('Switch accessibility labels (plan 21.7 item 6)', () => {
  it('finds the switches it checks', () => {
    const count = ROOTS.flatMap(sourceFiles).reduce(
      (n, file) => n + switchTags(readFileSync(file, 'utf8')).length,
      0,
    );
    expect(count).toBeGreaterThanOrEqual(7);
  });

  it('gives every Switch an accessibilityLabel', () => {
    const missing = ROOTS.flatMap(sourceFiles).flatMap((file) =>
      switchTags(readFileSync(file, 'utf8'))
        .filter((tag) => !/\baccessibilityLabel=/.test(tag))
        .map(() => relative(join(__dirname, '..', '..', '..'), file)),
    );
    expect(missing).toEqual([]);
  });
});
