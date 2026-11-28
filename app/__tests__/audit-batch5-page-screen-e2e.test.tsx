/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.5 (Batch 5) — PageScreen and RootLayout lifecycle E2E tests.
 *
 * The real `PageScreen` runs against mocked storage hooks, OS pickers and
 * child presentational components (exposed as simple pressables) so each
 * editor race can be driven deterministically.
 *
 * Covers E2E-5.2 (M5, Low) and E2E-5.3 (M5).
 */
import React from 'react';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import type { Page } from 'canto-data';

const mockNotify = jest.fn();
jest.mock('@/lib/dialogs', () => ({
  notify: (...args: any[]) => mockNotify(...args),
  confirmDestructive: (_t: string, _m: string, _o: unknown, onConfirm: () => void) => onConfirm(),
  confirmChoice: jest.fn(),
}));

let mockParams: Record<string, string> = { id: 'p1', journalId: 'j1', edit: 'true' };
jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  router: { back: jest.fn(), replace: jest.fn() },
}));
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ addListener: () => () => {}, dispatch: jest.fn() }),
}));
const mockSafeBack = jest.fn();
jest.mock('@/hooks/useSafeBack', () => ({ useSafeBack: () => mockSafeBack }));
jest.mock('react-native-keyboard-aware-scroll-view', () => {
  const { View } = require('react-native');
  return { KeyboardAwareScrollView: View };
});

jest.mock('@/hooks/useTheme', () => {
  const React = require('react');
  const { lightTheme } = require('@/styles/themes');
  const ThemeContext = React.createContext({ theme: lightTheme });
  return {
    ThemeContext,
    useTheme: () => ({ theme: lightTheme, setThemeName: jest.fn(), isDark: false }),
  };
});
jest.mock('@/hooks/useI18n', () => ({
  useI18n: () => ({ t: require('@/i18n/dictionaries').dictionaries.en, lang: 'en' }),
}));
jest.mock('@/contexts/FontPrefsContext', () => ({
  useFontPrefs: () => ({ fontFamily: 'default', fontSize: 'default' }),
}));

let mockLeaseValid = true;
let mockAutoLock: (() => void) | null = null;
jest.mock('@/contexts/JournalKeyContext', () => ({
  useJournalKeys: () => ({
    getKey: () => new Uint8Array(32).fill(1),
    isLeaseValid: () => mockLeaseValid,
    onAutoLock: (cb: () => void) => {
      mockAutoLock = cb;
      return () => {};
    },
    onBeforeLock: () => () => {},
    onJournalLocked: () => () => {},
  }),
}));
jest.mock('@/hooks/useKeyLease', () => ({
  useKeyLease: () => ({ locked: false, lease: { journalId: 'j1', epoch: 1 } }),
}));
jest.mock('@/hooks/useBiometricGate', () => ({
  useBiometricGate: () => ({ biometricPending: false }),
}));

const mockPages: Record<string, Page> = {};
const mockPageErrors: Record<string, Error> = {};
let mockUse24h = false;
const mockSaveStream = jest.fn();
const mockGetAttachment = jest.fn();
jest.mock('@/hooks/useStorage', () => ({
  usePage: (_j: string, id: string) => ({
    page: mockPages[id] ?? null,
    loading: false,
    error: mockPageErrors[id] ?? null,
  }),
  useSavePage: () => ({ save: jest.fn() }),
  useDeletePage: () => ({ deletePage: jest.fn() }),
  useJournalTags: () => ({ tags: [] }),
  useJournalOverview: () => ({
    overview: { metadata: { settings: { use24h: mockUse24h }, secure: false } },
  }),
  useAttachment: () => ({
    saveAttachmentStream: (...args: any[]) => mockSaveStream(...args),
    getAttachment: (...args: any[]) => mockGetAttachment(...args),
    materializeImage: jest.fn(),
  }),
  saveDraft: jest.fn(async () => {}),
  getDraft: jest.fn(async () => null),
  deleteDraft: jest.fn(async () => {}),
}));

const mockLaunchLibrary = jest.fn();
jest.mock('expo-image-picker', () => ({
  launchImageLibraryAsync: (...args: any[]) => mockLaunchLibrary(...args),
  launchCameraAsync: jest.fn(),
  requestCameraPermissionsAsync: jest.fn(),
}));
const mockGetDocument = jest.fn();
jest.mock('expo-document-picker', () => ({
  getDocumentAsync: (...args: any[]) => mockGetDocument(...args),
}));
const mockLocationPermission = jest.fn();
const mockCurrentPosition = jest.fn();
jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: (...args: any[]) => mockLocationPermission(...args),
  getCurrentPositionAsync: (...args: any[]) => mockCurrentPosition(...args),
}));
jest.mock('expo-file-system', () => ({
  File: class {
    size = 4;
    uri: string;
    constructor(path: string) {
      this.uri = path;
    }
  },
}));
const mockPersistPickedImage = jest.fn();
jest.mock('@/lib/image-ingestion', () => ({
  persistPickedImage: (...args: any[]) => mockPersistPickedImage(...args),
}));
jest.mock('@/lib/storage/attachment-ingestion', () => ({
  blobAttachmentChunks: jest.fn(),
  nativeAttachmentChunks: jest.fn(),
}));
jest.mock('@/lib/downloadAttachment', () => ({ downloadAttachment: jest.fn() }));
jest.mock('@/lib/thumbnail', () => ({ generateThumbnail: jest.fn() }));

// Presentational children as simple, drivable elements.
jest.mock('@/components/page/PageHeader', () => {
  const { Text, View, Pressable } = require('react-native');
  return {
    PageHeader: ({ date, time, onBack }: any) => (
      <View>
        <Text testID="page-date">{date}</Text>
        <Text testID="page-time">{time}</Text>
        <Pressable testID="page-back" onPress={onBack} />
      </View>
    ),
  };
});
jest.mock('@/components/page/PageContent', () => {
  const { Text, Pressable } = require('react-native');
  return {
    PageContent: ({ content, onChangeText }: any) => (
      <Pressable testID="type-text" onPress={() => onChangeText?.(`${content}!`)}>
        <Text testID="page-text">{content}</Text>
      </Pressable>
    ),
  };
});
jest.mock('@/components/page/FileRow', () => {
  const { Pressable, Text, View } = require('react-native');
  return {
    FileRow: ({ files, onOpen }: any) => (
      <View>
        {files.map((file: any) => (
          <Pressable key={file.id} testID={`open-${file.id}`} onPress={() => onOpen?.(file)}>
            <Text>{file.name}</Text>
          </Pressable>
        ))}
      </View>
    ),
  };
});
jest.mock('@/components/page/LocationTag', () => {
  const { Text } = require('react-native');
  return { LocationTag: () => <Text testID="location-tag">location</Text> };
});
jest.mock('@/components/page/AddAttachmentPopup', () => {
  const { Pressable, View } = require('react-native');
  return {
    AddAttachmentPopup: ({ onAddImage, onAddFile, onAddLocation }: any) => (
      <View>
        <Pressable testID="add-image" onPress={onAddImage} />
        <Pressable testID="add-file" onPress={onAddFile} />
        <Pressable testID="add-location" onPress={onAddLocation} />
      </View>
    ),
  };
});
jest.mock('@/components/page/TagEditor', () => ({ TagEditor: () => null }));
jest.mock('@/components/page/ImageCarousel', () => ({ ImageCarousel: () => null }));
jest.mock('@/components/page/CommentList', () => ({ CommentList: () => null }));
jest.mock('@/components/page/CommentModal', () => ({ CommentModal: () => null }));
jest.mock('@/components/common/FloatingActionButton', () => ({ FloatingActionButton: () => null }));
jest.mock('@/components/common/LockedPlaceholder', () => {
  const { Text } = require('react-native');
  return { LockedPlaceholder: () => <Text testID="locked">locked</Text> };
});

import { Platform } from 'react-native';
import PageScreen from '../page/[id]';

const t = require('@/i18n/dictionaries').dictionaries.en;

function makePage(id: string, extra: Partial<Page> = {}): Page {
  return {
    id,
    text: `text ${id}`,
    date: new Date(2026, 4, 1, 14, 30).toISOString(),
    tags: [],
    images: [],
    files: [],
    comments: [],
    modified: 1,
    deleted: false,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Plan 21.5 Batch 5 — PageScreen lifecycle', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    for (const key of Object.keys(mockPages)) delete mockPages[key];
    for (const key of Object.keys(mockPageErrors)) delete mockPageErrors[key];
    mockPages.p1 = makePage('p1');
    mockPages.p2 = makePage('p2');
    mockParams = { id: 'p1', journalId: 'j1', edit: 'true' };
    mockLeaseValid = true;
    mockAutoLock = null;
    mockUse24h = false;
    mockLocationPermission.mockResolvedValue({ status: 'granted' });
  });

  it('E2E-5.2 (M5): discards picker results that return after a lock or with a revoked lease', async () => {
    const picked = deferred<any>();
    mockLaunchLibrary.mockReturnValueOnce(picked.promise);
    const screen = render(<PageScreen />);
    fireEvent.press(screen.getByTestId('add-image'));
    // The editor is locked while the OS picker is open.
    act(() => mockAutoLock?.());
    await act(async () => {
      picked.resolve({ canceled: false, assets: [{ uri: 'file:///x.jpg' }] });
    });
    expect(mockPersistPickedImage).not.toHaveBeenCalled();

    const doc = deferred<any>();
    mockGetDocument.mockReturnValueOnce(doc.promise);
    const second = render(<PageScreen />);
    fireEvent.press(second.getByTestId('add-file'));
    mockLeaseValid = false;
    await act(async () => {
      doc.resolve({ canceled: false, assets: [{ uri: 'file:///doc.pdf', name: 'doc.pdf' }] });
    });
    expect(mockSaveStream).not.toHaveBeenCalled();
  });

  it('E2E-5.2 (M5): concurrent picker results merge instead of overwriting each other', async () => {
    const position = deferred<any>();
    mockCurrentPosition.mockReturnValueOnce(position.promise);
    const doc = deferred<any>();
    mockGetDocument.mockReturnValueOnce(doc.promise);
    mockSaveStream.mockResolvedValue('/files/doc.pdf');
    const screen = render(<PageScreen />);

    fireEvent.press(screen.getByTestId('add-location'));
    fireEvent.press(screen.getByTestId('add-file'));
    await act(async () => {
      doc.resolve({ canceled: false, assets: [{ uri: 'file:///doc.pdf', name: 'doc.pdf' }] });
    });
    await act(async () => {
      position.resolve({ coords: { latitude: 1, longitude: 2, altitude: null, accuracy: null } });
    });
    expect(screen.getByTestId('location-tag')).toBeTruthy();
    expect(screen.getByText('doc.pdf')).toBeTruthy();
  });

  it('E2E-5.2 (M5): reports location and file-open failures instead of rejecting silently', async () => {
    mockCurrentPosition.mockRejectedValueOnce(new Error('GPS off'));
    mockPages.p1 = makePage('p1', {
      files: [
        {
          id: 'f1',
          path: '/f1',
          name: 'f1.pdf',
          type: 'file',
          encrypted: false,
          deleted: false,
        },
      ],
    });
    mockGetAttachment.mockRejectedValueOnce(new Error('unreadable'));
    const screen = render(<PageScreen />);

    await act(async () => {
      fireEvent.press(screen.getByTestId('add-location'));
    });
    expect(mockNotify).toHaveBeenCalledWith(t.common.error, t.page.locationError);

    await act(async () => {
      fireEvent.press(screen.getByTestId('open-f1'));
    });
    expect(mockNotify).toHaveBeenCalledWith(t.common.error, 'unreadable');
  });

  it('E2E-5.2 (M5): a page id change resets the editor to the new page', async () => {
    const screen = render(<PageScreen />);
    fireEvent.press(screen.getByTestId('type-text'));
    expect(screen.getByTestId('page-text').props.children).toBe('text p1!');

    mockParams = { id: 'p2', journalId: 'j1' };
    screen.rerender(<PageScreen />);
    await waitFor(() => expect(screen.getByTestId('page-text').props.children).toBe('text p2'));
  });

  it('E2E-5.2 (M5): a page read error shows an error view with a working back button', () => {
    mockPageErrors.p1 = new Error('corrupt');
    delete mockPages.p1;
    const screen = render(<PageScreen />);
    expect(screen.getByText(t.page.loadError)).toBeTruthy();
    fireEvent.press(screen.getByLabelText(t.common.back));
    expect(mockSafeBack).toHaveBeenCalled();
  });

  it('E2E-5.2 (Low): honors the journal 24-hour setting', () => {
    mockUse24h = true;
    const screen = render(<PageScreen />);
    expect(screen.getByTestId('page-time').props.children).toBe('14:30');
  });

  it('E2E-5.2 (M5): Web blob picks take their extension from the MIME type', async () => {
    const original = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      mockLaunchLibrary.mockResolvedValueOnce({
        canceled: false,
        assets: [
          {
            uri: 'blob:http://localhost/1234-5678',
            mimeType: 'image/png',
            file: new Blob(['x'], { type: 'image/png' }),
          },
        ],
      });
      mockPersistPickedImage.mockImplementation(async ({ attachment }: any) => ({
        attachment: { ...attachment, path: '/img' },
      }));
      const screen = render(<PageScreen />);
      await act(async () => {
        fireEvent.press(screen.getByTestId('add-image'));
      });
      expect(mockPersistPickedImage).toHaveBeenCalledWith(
        expect.objectContaining({
          attachment: expect.objectContaining({ name: expect.stringMatching(/\.png$/) }),
        }),
      );
    } finally {
      Object.defineProperty(Platform, 'OS', { value: original, configurable: true });
    }
  });
});
