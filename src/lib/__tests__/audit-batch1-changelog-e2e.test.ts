/**
 * Plan 21.1 (Batch 1) — Real-layer E2E test for native loadChangelog.
 *
 * Covers: E2E-10 (H15).
 * Mocks expo-file-system's File.text() to return a Promise<string> matching
 * real Expo SDK 55 runtime semantics (previously changelog.ts imported
 * expo-file-system/next and cast unawaited Promise<string> as string).
 */

const mockText = jest.fn(async () => '# Changelog\n\n## v0.21.1 - Critical Fixes\n\n- Hotfix');
const mockFileCtor = jest.fn();

jest.mock('expo-asset', () => ({
  Asset: {
    loadAsync: jest.fn(async () => [{ localUri: 'file:///bundle/CHANGELOG.md' }]),
  },
}));

jest.mock('expo-file-system', () => ({
  File: class MockFile {
    uri: string;
    text = mockText;
    constructor(uri: string) {
      this.uri = uri;
      mockFileCtor(uri);
    }
  },
}));

jest.mock('../../../CHANGELOG.md', () => 'mock-changelog-asset', { virtual: true });

import { loadChangelog, parseVersionFromChangelog } from '../changelog';

describe('E2E-10 (H15): native loadChangelog async File.text() contract', () => {
  it('reads via expo-file-system, awaits File.text(), and parses version cleanly', async () => {
    const markdown = await loadChangelog();

    expect(typeof markdown).toBe('string');
    expect(mockFileCtor).toHaveBeenCalledWith('file:///bundle/CHANGELOG.md');
    expect(mockText).toHaveBeenCalledTimes(1);
    expect(parseVersionFromChangelog(markdown)).toBe('0.21.1');
  });
});
