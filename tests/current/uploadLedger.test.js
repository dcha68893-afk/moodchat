/** Uploaded files are remembered per user and removed on purge; failed deletions are kept for retry. */
const mockDelete = jest.fn(async id => id !== 'stuck');
const mockQuery = jest.fn(async sql => (sql.startsWith('SELECT') ? [{ publicId: 'ok', resourceType: 'raw' }, { publicId: 'stuck', resourceType: null }] : []));
jest.mock('../../src/services/cloudinaryService', () => ({ deleteFromCloudinary: mockDelete, isConfigured: () => true }));
jest.mock('../../src/models', () => ({ sequelize: { query: mockQuery } }));
const { recordUpload, removeUploads } = require('../../src/services/uploadLedger');

test('records the uploader and resource type', async () => {
  await recordUpload(7, { publicId: 'p', url: 'https://res.cloudinary.com/x/raw/upload/v1/p' });
  expect(mockQuery.mock.calls.at(-1)[1].replacements).toEqual({ publicId: 'p', userId: 7, type: 'raw' });
});
test('removes files and keeps the row when deletion fails', async () => {
  mockQuery.mockClear();
  expect(await removeUploads({ query: mockQuery }, 7)).toBe(1);
  const deletedRows = mockQuery.mock.calls.filter(c => c[0].startsWith('DELETE')).map(c => c[1].replacements.publicId);
  expect(deletedRows).toEqual(['ok']);
});
