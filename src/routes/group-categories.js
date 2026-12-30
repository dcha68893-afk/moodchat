'use strict';
// Which tab a group belongs to: normal, chama or duka. Only the group's creator can change it.
const express = require('express');
const { QueryTypes } = require('sequelize');
const router = express.Router();
const run = (sql, replacements) => require('../models').sequelize.query(sql, { replacements, type: QueryTypes.SELECT });
const uid = (req) => Number(req.user && (req.user.id || req.user.userId));

router.get('/', async (req, res) => {
  try {
    const rows = await run('SELECT chat_id, category FROM group_categories', {});
    res.json({ success: true, data: Object.fromEntries(rows.map((r) => [r.chat_id, r.category])) });
  } catch (e) { console.error('[group-categories]', e.message); res.status(500).json({ success: false, message: 'Could not load group types' }); }
});

router.put('/:chatId', async (req, res) => {
  try {
    const id = Number(req.params.chatId), category = req.body && req.body.category;
    if (!Number.isInteger(id) || !['normal', 'chama', 'duka'].includes(category)) return res.status(400).json({ success: false, message: 'Invalid group type' });
    const chat = await require('../models').sequelize.models.Chats?.findByPk(id);
    if (!chat || Number(chat.createdBy) !== uid(req)) return res.status(403).json({ success: false, message: 'Only the group creator can change its type' });
    await run(`INSERT INTO group_categories (chat_id, category) VALUES (:id, :category)
               ON CONFLICT (chat_id) DO UPDATE SET category = :category RETURNING chat_id`, { id, category });
    res.json({ success: true });
  } catch (e) { console.error('[group-categories]', e.message); res.status(500).json({ success: false, message: 'Could not save the group type' }); }
});

module.exports = router;
