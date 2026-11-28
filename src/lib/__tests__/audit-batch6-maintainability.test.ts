/**
 * Plan 21.6 (Batch 6) — maintainability behaviour.
 *
 * Covers E2E-6.5 (Low): exports carry the real app version, `getAutoLocation`
 * attaches GPS only when permitted (and fails silently otherwise), and the
 * storage helpers shared by the native and Web stores live in one module.
 */
import { readFileSync } from 'fs';
import { join } from 'path';

const mockExpoConfig: { version?: string } = { version: '9.8.7' };
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    get expoConfig() {
      return mockExpoConfig;
    },
  },
}));
const mockPermission = jest.fn();
const mockPosition = jest.fn();
jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: (...args: unknown[]) => mockPermission(...args),
  getCurrentPositionAsync: (...args: unknown[]) => mockPosition(...args),
  Accuracy: { Balanced: 3 },
}));

import { getAppVersion } from '../app-version';
import { AUTO_LOCATION_TIMEOUT_MS, getAutoLocation } from '../auto-location';
import {
  assertCompletePageScan,
  decryptAttachmentFrame,
  hashCode,
  opaqueRecordId,
  parseJournalImportMarker,
  parseValidPage,
} from '../storage/shared';
import { aesGcmEncrypt } from '../encryption/utils';

const root = join(__dirname, '..', '..', '..');

describe('Plan 21.6 Batch 6 — maintainability', () => {
  beforeEach(() => jest.clearAllMocks());

  it('E2E-6.5 (Low): exports record the running app version', () => {
    expect(getAppVersion()).toBe('9.8.7');
    delete mockExpoConfig.version;
    expect(getAppVersion()).toBe('unknown');
    mockExpoConfig.version = '9.8.7';
    for (const file of ['src/lib/backup/export.ts', 'src/lib/backup/export.web.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      expect(source).not.toMatch(/appVersion: '\d/);
      expect(source).toMatch(/appVersion: getAppVersion\(\)/);
    }
  });

  it('E2E-6.5 (Low): auto-location attaches GPS when permitted and fails silently otherwise', async () => {
    mockPermission.mockResolvedValueOnce({ status: 'granted' });
    mockPosition.mockResolvedValueOnce({
      coords: { latitude: 1, longitude: 2, altitude: null, accuracy: 5 },
    });
    await expect(getAutoLocation()).resolves.toEqual({
      latitude: 1,
      longitude: 2,
      altitude: undefined,
      accuracy: 5,
    });

    mockPermission.mockResolvedValueOnce({ status: 'denied' });
    await expect(getAutoLocation()).resolves.toBeUndefined();
    expect(mockPosition).toHaveBeenCalledTimes(1);

    mockPermission.mockRejectedValueOnce(new Error('services off'));
    await expect(getAutoLocation()).resolves.toBeUndefined();

    jest.useFakeTimers();
    try {
      mockPermission.mockResolvedValueOnce({ status: 'granted' });
      mockPosition.mockReturnValueOnce(new Promise(() => {}));
      const pending = getAutoLocation();
      await jest.advanceTimersByTimeAsync(AUTO_LOCATION_TIMEOUT_MS);
      await expect(pending).resolves.toBeUndefined();
    } finally {
      jest.useRealTimers();
    }
  });

  it('E2E-6.5 (Low): native and Web stores share one implementation of their pure helpers', async () => {
    expect(hashCode('abc')).toBe(96354);
    expect(opaqueRecordId('/x')).toBe(`record:${hashCode('/x').toString(16)}`);
    expect(parseValidPage('not json', 'r1')).toBeUndefined();
    expect(
      parseValidPage(
        JSON.stringify({
          id: 'p',
          text: '',
          date: '2026-01-01T00:00:00.000Z',
          tags: [],
          images: [],
          files: [],
          comments: [],
          modified: 1,
          deleted: false,
        }),
        'r2',
      )?.id,
    ).toBe('p');
    expect(
      parseJournalImportMarker('{"version":2,"journalId":"j","phase":"writing"}', 'j'),
    ).toEqual({ version: 2, journalId: 'j', phase: 'writing' });
    expect(
      parseJournalImportMarker('{"version":2,"journalId":"other","phase":"writing"}', 'j'),
    ).toBeNull();
    expect(parseJournalImportMarker('{', 'j')).toBeNull();
    expect(() =>
      assertCompletePageScan(
        'j',
        { pages: [], legacyPages: [], legacyRecords: [], unusable: ['r'] },
        'CATALOG_UNREADABLE',
      ),
    ).toThrow(/could not be read safely/);
    expect(() =>
      assertCompletePageScan(
        'j',
        { pages: [], legacyPages: [{} as never], legacyRecords: ['r'], unusable: [] },
        'CATALOG_UNREADABLE',
      ),
    ).toThrow(/auto-locked key/);
    expect(() =>
      assertCompletePageScan(
        'j',
        { pages: [], legacyPages: [], legacyRecords: [], unusable: [] },
        'CATALOG_UNREADABLE',
      ),
    ).not.toThrow();
    const key = new Uint8Array(32).fill(3);
    await expect(
      decryptAttachmentFrame(await aesGcmEncrypt('frame', key), true, key),
    ).resolves.toBe('frame');
    await expect(decryptAttachmentFrame('plain', true, key)).resolves.toBe('plain');
    await expect(decryptAttachmentFrame('plain', false, key)).resolves.toBe('plain');

    for (const file of ['src/lib/storage/local.ts', 'src/lib/storage/local.web.ts']) {
      const source = readFileSync(join(root, file), 'utf8');
      for (const name of [
        'hashCode',
        'opaqueRecordId',
        'parseValidPage',
        'assertCompletePageScan',
        'parseJournalImportMarker',
        'decryptAttachmentFrame',
      ]) {
        expect(`${file}:${name}:${new RegExp(`function ${name}\\(`).test(source)}`).toBe(
          `${file}:${name}:false`,
        );
      }
    }
  });
});
