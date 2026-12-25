/** Purging an account removes its chat files, but not ones other people's messages still use. */
const mockDelete = jest.fn(async () => true);
jest.mock('../../src/services/cloudinaryService', () => ({ deleteFromCloudinary: mockDelete, isConfigured: () => true }));
const { removeChatMedia } = require('../../src/services/accountCleanup');
const url = (type, name) => `https://res.cloudinary.com/x/${type}/upload/v1/necpa/${name}`;

test('deletes own chat files with the right type and keeps shared or foreign ones', async () => {
  const body = JSON.stringify({ content: url('video', 'files/videos/a.mp4'), metadata: {
    doc: url('raw', 'files/documents/b.pdf'), fwd: url('image', 'files/images/shared.jpg'), other: url('image', 'user-avatars/z.jpg') } });
  const sequelize = { query: async (sql, { replacements }) =>
    sql.startsWith('SELECT row_to_json') ? [{ body }] : (replacements.id.endsWith('shared') ? [1] : []) };
  expect(await removeChatMedia(sequelize, 7)).toBe(2);
  expect(mockDelete.mock.calls).toEqual([['necpa/files/videos/a', 'video'], ['necpa/files/documents/b.pdf', 'raw']]);
});
