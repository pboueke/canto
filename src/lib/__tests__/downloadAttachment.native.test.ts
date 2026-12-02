/**
 * Tests for the native implementation of downloadAttachment.
 * Mocks expo-file-system and expo-sharing.
 */

const mockShareAsync = jest.fn().mockResolvedValue(undefined);
jest.mock('expo-sharing', () => ({
  shareAsync: mockShareAsync,
}));

const mockDir = {
  exists: false,
  uri: 'file:///cache/canto-share',
  create: jest.fn(() => {
    mockDir.exists = true;
  }),
};

const mockFile = {
  exists: false,
  uri: 'file:///cache/canto-share/uuid-photo.jpg',
  create: jest.fn(() => {
    mockFile.exists = true;
  }),
  write: jest.fn(),
  delete: jest.fn(() => {
    mockFile.exists = false;
  }),
};
jest.mock('expo-file-system', () => ({
  Paths: { cache: '/cache' },
  Directory: jest.fn(() => mockDir),
  File: jest.fn((dir: { uri?: string }, name: string) => {
    mockFile.uri = `${dir?.uri ?? '/cache/canto-share'}/${name}`;
    return mockFile;
  }),
}));

const { downloadAttachment } = require('../downloadAttachment') as {
  downloadAttachment: (base64Data: string, filename: string) => Promise<void>;
};

describe('downloadAttachment (native)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockDir.exists = false;
    mockFile.exists = false;
  });

  it('writes base64 data into canto-share, opens share sheet, and deletes temp file', async () => {
    const base64 = 'SGVsbG8gV29ybGQ=';
    await downloadAttachment(base64, 'photo.jpg');

    expect(mockDir.create).toHaveBeenCalledWith({ intermediates: true, idempotent: true });
    expect(mockFile.create).toHaveBeenCalledWith({ intermediates: true });
    expect(mockFile.write).toHaveBeenCalledWith(base64, { encoding: 'base64' });
    expect(mockShareAsync).toHaveBeenCalledWith(mockFile.uri);
    expect(mockFile.uri).toContain('canto-share/');
    expect(mockFile.uri.endsWith('-photo.jpg')).toBe(true);
    expect(mockFile.delete).toHaveBeenCalledTimes(1);
  });

  it('sanitizes traversal filenames and deletes temp file even when sharing fails', async () => {
    mockDir.exists = true;
    mockFile.exists = true;
    mockShareAsync.mockRejectedValueOnce(new Error('sharing cancelled'));
    await expect(downloadAttachment('data', '../../etc/..')).rejects.toThrow('sharing cancelled');
    expect(mockFile.uri).not.toContain('..');
    expect(mockFile.delete).toHaveBeenCalledTimes(1);
  });
});
