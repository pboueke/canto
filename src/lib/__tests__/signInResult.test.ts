import { signInErrorCode } from '../signInResult';

describe('signInErrorCode (plan 21.7 item 8)', () => {
  it('reads string and numeric provider codes', () => {
    expect(signInErrorCode({ code: '10' })).toBe('10');
    expect(signInErrorCode({ code: 12501 })).toBe('12501');
  });

  it('falls back to unknown for missing, empty or odd codes', () => {
    expect(signInErrorCode(new Error('x'))).toBe('unknown');
    expect(signInErrorCode({ code: '' })).toBe('unknown');
    expect(signInErrorCode({ code: { nested: true } })).toBe('unknown');
    expect(signInErrorCode(null)).toBe('unknown');
    expect(signInErrorCode('DEVELOPER_ERROR')).toBe('unknown');
  });
});
