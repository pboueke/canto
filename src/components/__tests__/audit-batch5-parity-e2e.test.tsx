/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Plan 21.5 (Batch 5) — Web/iOS parity for modals, viewers and carousels.
 *
 * Covers E2E-5.6 (Low): Android hardware back closes every modal (except a
 * busy one), the Web image viewer navigates by button and keyboard without
 * closing on an image click, and the carousel indicator follows Web scroll.
 */
import React from 'react';
import { act, fireEvent, render } from '@testing-library/react-native';
import { FlatList, Image, Modal, Platform } from 'react-native';
import { ThemeContext } from '@/hooks/useTheme';
import { I18nContext } from '@/hooks/useI18n';
import { dictionaries } from '@/i18n/dictionaries';
import { lightTheme } from '@/styles/themes';

jest.mock('@expo/vector-icons', () => ({ Feather: () => null }));
jest.mock('@/styles/web', () => ({ webModalContent: {} }));
jest.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
const mockOverlay = { covered: false, locked: false, locking: false };
jest.mock('@/contexts/JournalKeyContext', () => ({
  useJournalKeys: () => ({
    getOverlayState: () => mockOverlay,
    subscribePrivacyCover: () => () => {},
    dismissLockScreen: jest.fn(),
    touchActivity: jest.fn(),
    onAutoLock: () => () => {},
  }),
}));
jest.mock('expo-router', () => ({ router: { replace: jest.fn() } }));

import { ChangePasswordModal } from '@/components/journal/ChangePasswordModal';
import { ConfirmDeleteModal } from '@/components/journal/ConfirmDeleteModal';
import { CommentModal } from '@/components/page/CommentModal';
import { AddAttachmentPopup } from '@/components/page/AddAttachmentPopup';
import { TagEditor } from '@/components/page/TagEditor';
import { FilterModal } from '@/components/journal/FilterModal';
import ImageViewing from '@/components/page/ImageViewing.web';
import { ImageCarousel } from '@/components/page/ImageCarousel';

const t = dictionaries.en;

function wrap(element: React.ReactElement) {
  return (
    <ThemeContext.Provider value={{ theme: lightTheme, setThemeName: jest.fn(), isDark: false }}>
      <I18nContext.Provider value={{ lang: 'en', setLang: jest.fn(), t }}>
        {element}
      </I18nContext.Provider>
    </ThemeContext.Provider>
  );
}

function backPress(screen: ReturnType<typeof render>) {
  const modals = screen.UNSAFE_getAllByType(Modal);
  for (const modal of modals) expect(typeof modal.props.onRequestClose).toBe('function');
  act(() => modals[0].props.onRequestClose());
}

describe('Plan 21.5 Batch 5 — parity', () => {
  it('E2E-5.6 (Low): Android back closes every modal that lacked it', () => {
    const cases: [string, (close: jest.Mock) => React.ReactElement][] = [
      [
        'ChangePasswordModal',
        (close) => <ChangePasswordModal visible isSecure onSubmit={jest.fn()} onCancel={close} />,
      ],
      [
        'ConfirmDeleteModal',
        (close) => (
          <ConfirmDeleteModal
            visible
            journalName="J"
            isSecure={false}
            onConfirm={jest.fn()}
            onCancel={close}
          />
        ),
      ],
      [
        'CommentModal',
        (close) => (
          <CommentModal
            visible
            comment={null}
            onSave={jest.fn()}
            onDelete={jest.fn()}
            onClose={close}
          />
        ),
      ],
      [
        'AddAttachmentPopup',
        (close) => (
          <AddAttachmentPopup
            visible
            onClose={close}
            onAddImage={jest.fn()}
            onAddEncryptedImage={jest.fn()}
            onTakePhoto={jest.fn()}
            onTakeEncryptedPhoto={jest.fn()}
            onAddFile={jest.fn()}
            onAddEncryptedFile={jest.fn()}
            onAddLocation={jest.fn()}
            onAddComment={jest.fn()}
            hasLocation={false}
          />
        ),
      ],
      [
        'FilterModal',
        (close) => (
          <FilterModal
            visible
            filter={{
              query: '',
              properties: {
                tags: [],
                hasFile: false,
                hasImage: false,
                hasComments: false,
                hasLocation: false,
              },
            }}
            availableTags={[]}
            onToggleProperty={jest.fn()}
            onToggleTag={jest.fn()}
            onClose={close}
          />
        ),
      ],
    ];
    for (const [, build] of cases) {
      const close = jest.fn();
      const screen = render(wrap(build(close)));
      backPress(screen);
      expect(close).toHaveBeenCalled();
      screen.unmount();
    }

    // TagEditor's add-tag modal closes on back too.
    const tags = render(
      wrap(<TagEditor tags={[]} allJournalTags={[]} editable onChange={jest.fn()} />),
    );
    fireEvent.press(tags.getByLabelText(t.page.addTag));
    const modal = tags.UNSAFE_getByType(Modal);
    expect(modal.props.visible).toBe(true);
    act(() => modal.props.onRequestClose());
    expect(tags.UNSAFE_getByType(Modal).props.visible).toBe(false);
  });

  it('E2E-5.6 (Low): the Web image viewer navigates by button and keyboard', () => {
    const listeners: Record<string, (event: any) => void> = {};
    const target = globalThis as any;
    const originalAdd = target.addEventListener;
    const originalRemove = target.removeEventListener;
    target.addEventListener = (type: string, fn: (event: any) => void) => {
      listeners[type] = fn;
    };
    target.removeEventListener = (type: string) => {
      delete listeners[type];
    };
    try {
      const close = jest.fn();
      const images = [{ uri: 'a' }, { uri: 'b' }, { uri: 'c' }];
      const screen = render(
        wrap(<ImageViewing images={images} imageIndex={0} visible onRequestClose={close} />),
      );
      const current = () => screen.UNSAFE_getByType(Image).props.source.uri;
      expect(current()).toBe('a');
      fireEvent.press(screen.getByLabelText(t.a11y.nextImage));
      expect(current()).toBe('b');
      act(() => listeners.keydown({ key: 'ArrowRight' }));
      expect(current()).toBe('c');
      act(() => listeners.keydown({ key: 'ArrowLeft' }));
      expect(current()).toBe('b');
      fireEvent.press(screen.getByLabelText(t.a11y.previousImage));
      expect(current()).toBe('a');

      // Clicking the image itself does not close the viewer.
      fireEvent.press(screen.getByTestId('image-viewing-image'), { stopPropagation: jest.fn() });
      expect(close).not.toHaveBeenCalled();
      act(() => listeners.keydown({ key: 'Escape' }));
      expect(close).toHaveBeenCalledTimes(1);
      screen.unmount();
      expect(listeners.keydown).toBeUndefined();
    } finally {
      target.addEventListener = originalAdd;
      target.removeEventListener = originalRemove;
    }
  });

  it('E2E-5.6 (Low): the carousel indicator follows Web scrolling', () => {
    const original = Platform.OS;
    Object.defineProperty(Platform, 'OS', { value: 'web', configurable: true });
    try {
      const imgs = ['i1', 'i2'].map((id) => ({
        id,
        path: `/${id}`,
        name: `${id}.jpg`,
        type: 'image' as const,
        encrypted: false,
        deleted: false,
      }));
      const screen = render(
        wrap(
          <ImageCarousel images={imgs} editable={false} loadImage={jest.fn(async () => null)} />,
        ),
      );
      const list = screen.UNSAFE_getByType(FlatList);
      expect(typeof list.props.onScroll).toBe('function');
      act(() => list.props.onScroll({ nativeEvent: { contentOffset: { x: 10_000, y: 0 } } }));
      const activeColor = (testID: string) =>
        [screen.getByTestId(testID).props.style].flat(Infinity).find((s: any) => s?.backgroundColor)
          ?.backgroundColor;
      expect(activeColor('carousel-dot-1')).toBe(lightTheme.colors.primary);
      expect(activeColor('carousel-dot-0')).toBe(lightTheme.colors.border);
    } finally {
      Object.defineProperty(Platform, 'OS', { value: original, configurable: true });
    }
  });
});
