/**
 * Plan 21.5 (Batch 5) — Web/iOS parity helpers (E2E-5.6, Low).
 */
import { fromLocalDateInputValue, openInputPicker, toLocalDateInputValue } from '../web-input';
import { mapsUrl } from '../maps';
import { downloadBlob, OBJECT_URL_REVOKE_DELAY_MS } from '../web-download';

describe('Plan 21.5 Batch 5 — parity helpers', () => {
  it('formats and parses <input type="date"> values in local time', () => {
    // 23:30 local on May 1st is still May 1st, whatever the UTC date is.
    const lateEvening = new Date(2026, 4, 1, 23, 30);
    expect(toLocalDateInputValue(lateEvening)).toBe('2026-05-01');
    const parsed = fromLocalDateInputValue('2026-05-01');
    expect([parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), parsed.getHours()]).toEqual([
      2026, 4, 1, 0,
    ]);
    expect(toLocalDateInputValue(new Date(2026, 0, 9))).toBe('2026-01-09');
    expect(() => fromLocalDateInputValue('not-a-date')).toThrow();
  });

  it('opens a date picker only through a supported, non-throwing showPicker', () => {
    const supported = { showPicker: jest.fn(), focus: jest.fn() };
    expect(openInputPicker(supported)).toBe(true);
    expect(supported.focus).not.toHaveBeenCalled();

    const throwing = {
      showPicker: jest.fn(() => {
        throw new DOMException('not allowed', 'NotAllowedError');
      }),
      focus: jest.fn(),
      click: jest.fn(),
    };
    expect(openInputPicker(throwing)).toBe(false);
    expect(throwing.focus).toHaveBeenCalled();
    expect(throwing.click).toHaveBeenCalled();

    const legacy = { focus: jest.fn(), click: jest.fn() };
    expect(openInputPicker(legacy)).toBe(false);
    expect(legacy.click).toHaveBeenCalled();
    expect(openInputPicker(null)).toBe(false);
  });

  it('uses the platform maps app for a location', () => {
    expect(mapsUrl({ latitude: 1.5, longitude: -2.25 }, 'ios')).toBe(
      'https://maps.apple.com/?ll=1.5,-2.25&q=1.5,-2.25',
    );
    expect(mapsUrl({ latitude: 1.5, longitude: -2.25 }, 'android')).toBe(
      'geo:1.5,-2.25?q=1.5,-2.25',
    );
    expect(mapsUrl({ latitude: 1.5, longitude: -2.25 }, 'web')).toBe(
      'https://www.google.com/maps?q=1.5,-2.25',
    );
  });

  it('revokes a download object URL only after the browser has started the download', () => {
    jest.useFakeTimers();
    const revoke = jest.fn();
    const click = jest.fn();
    const originalUrl = globalThis.URL;
    const originalDocument = (globalThis as { document?: unknown }).document;
    Object.assign(globalThis, {
      URL: { createObjectURL: () => 'blob:x', revokeObjectURL: revoke },
      document: { createElement: () => ({ click, href: '', download: '' }) },
    });
    try {
      downloadBlob(new Blob(['x']), 'file.txt');
      expect(click).toHaveBeenCalled();
      expect(revoke).not.toHaveBeenCalled();
      jest.advanceTimersByTime(OBJECT_URL_REVOKE_DELAY_MS);
      expect(revoke).toHaveBeenCalledWith('blob:x');
    } finally {
      Object.assign(globalThis, { URL: originalUrl, document: originalDocument });
      jest.useRealTimers();
    }
  });
});
