import { useEffect, useRef, useState } from 'react';
import { Platform } from 'react-native';
import { router } from 'expo-router';
import { useJournalKeys } from '@/contexts/JournalKeyContext';
import { useI18n } from '@/hooks/useI18n';
import { authenticateBiometric, getBiometricKey } from '@/lib/biometric';
import { verifyJournalKey } from '@/hooks/useStorage';
import { releaseAndZeroAesKey } from '@/lib/encryption/utils';

interface BiometricGateOptions {
  journalId: string | undefined;
  biometric: boolean | undefined;
  secure: boolean | undefined;
}

/**
 * Route-level biometric gate. Blocks direct deep-link navigation to
 * `/journal/[id]`, `/journal/[id]/calendar`, and `/page/[id]` on native until
 * biometric authentication succeeds for the current unlock session.
 */
export function useBiometricGate({ journalId, biometric, secure }: BiometricGateOptions): {
  biometricPending: boolean;
} {
  const { t } = useI18n();
  const { getKey, setKey, isBiometricVerified, markBiometricVerified } = useJournalKeys();
  const needsGate =
    Platform.OS !== 'web' && !!journalId && !!biometric && !isBiometricVerified(journalId);
  const [verifiedId, setVerifiedId] = useState<string | null>(null);
  const promptingRef = useRef<string | null>(null);

  useEffect(() => {
    if (!needsGate || !journalId || verifiedId === journalId) return;
    if (promptingRef.current === journalId) return;
    promptingRef.current = journalId;
    let cancelled = false;

    void (async () => {
      try {
        if (secure && !getKey(journalId)) {
          const bioKey = await getBiometricKey(journalId);
          if (bioKey) {
            let verdict: Awaited<ReturnType<typeof verifyJournalKey>> = 'invalid';
            try {
              verdict = await verifyJournalKey(journalId, bioKey);
            } catch {
              verdict = 'invalid';
            }
            if (verdict === 'valid') {
              if (!cancelled) {
                setKey(journalId, bioKey);
                markBiometricVerified(journalId);
                setVerifiedId(journalId);
              } else {
                releaseAndZeroAesKey(bioKey);
              }
              return;
            }
            releaseAndZeroAesKey(bioKey);
          }
          if (!cancelled) router.replace('/');
          return;
        }
        const ok = await authenticateBiometric(t.home.biometricReason);
        if (cancelled) return;
        if (ok) {
          markBiometricVerified(journalId);
          setVerifiedId(journalId);
        } else {
          router.replace('/');
        }
      } catch {
        if (!cancelled) router.replace('/');
      } finally {
        if (promptingRef.current === journalId) promptingRef.current = null;
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [needsGate, journalId, secure, verifiedId, getKey, setKey, markBiometricVerified, t]);

  return {
    biometricPending: needsGate && verifiedId !== journalId,
  };
}
