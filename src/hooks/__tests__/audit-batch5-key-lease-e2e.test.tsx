/**
 * Plan 21.5 (Batch 5) — `useKeyLease` reactivity over the real JournalKeyProvider.
 *
 * Covers E2E-5.1 (M5): a mounted editor unlocks when its key arrives late
 * (direct routes, auto-derivation) and re-captures its lease after a password
 * change, instead of staying permanently locked.
 */
import React from 'react';
import { act, renderHook } from '@testing-library/react-native';
import { JournalKeyProvider, useJournalKeys } from '@/contexts/JournalKeyContext';
import { useKeyLease } from '@/hooks/useKeyLease';

jest.mock('@/lib/attachment-display', () => ({
  purgeAttachmentDisplayCache: jest.fn(),
  purgeEncryptedAttachmentDisplayCache: jest.fn(),
}));
jest.mock('@/components/home/SecuritySettingsModal', () => ({
  getAutoLockTimeout: async () => 0,
  AUTO_LOCK_OPTIONS: [],
}));
jest.mock('react-native', () => ({
  AppState: { addEventListener: jest.fn(() => ({ remove: jest.fn() })) },
}));

function wrapper({ children }: { children: React.ReactNode }) {
  return React.createElement(JournalKeyProvider, null, children);
}

function useHarness(journalId: string) {
  return { keys: useJournalKeys(), ...useKeyLease(journalId) };
}

describe('Plan 21.5 Batch 5 — useKeyLease reactivity', () => {
  it('E2E-5.1 (M5): unlocks on late key arrival, re-captures after a password change, and locks on revocation', async () => {
    // Direct route: the editor mounts before the key is derived.
    const { result } = renderHook(() => useHarness('j1'), { wrapper });
    await act(async () => {});
    expect(result.current.locked).toBe(true);

    // Late auto-derivation must unlock the mounted editor without a remount.
    await act(async () => {
      await result.current.keys.deriveAndCache('j1', '', 'c2FsdHNhbHRzYWx0c2FsdA==', 1000);
    });
    expect(result.current.locked).toBe(false);
    const firstEpoch = result.current.lease!.epoch;

    // A password change installs a new key epoch; the editor follows it.
    act(() => result.current.keys.setKey('j1', new Uint8Array(32).fill(9)));
    expect(result.current.locked).toBe(false);
    expect(result.current.lease!.epoch).toBeGreaterThan(firstEpoch);
    expect(result.current.keys.isLeaseValid(result.current.lease!)).toBe(true);

    // Other journals' key changes do not disturb this lease.
    const before = result.current.lease;
    act(() => result.current.keys.setKey('j2', new Uint8Array(32).fill(3)));
    expect(result.current.lease).toEqual(before);

    // Revocation still locks immediately.
    act(() => result.current.keys.clearKey('j1'));
    expect(result.current.locked).toBe(true);
    expect(result.current.lease).toBeNull();
  });
});
