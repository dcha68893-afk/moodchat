'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { recognise } = require('../../src/services/intelligence/intents');
const { createEngine } = require('../../src/services/intelligence/engine');
const tools = { run: async (name, a) => ({ ok: true, kind: 'known', data: {}, say: { en: name + ':' + (a.period || 'today'), sw: name + ':' + (a.period || 'today') } }) };

test('misspelled and Sheng questions are recognised', () => {
  assert.equal(recognise('niko na mabeshte wangapi').intent, 'friends.count_friends');
  assert.equal(recognise('hau mach did i sel leo').intent, 'duka.report');
});
test('suggestions, members and gender are not answered as a friend count', () => {
  for (const q of ['how many friend suggestions', 'how many women are my friends']) assert.notEqual(recognise(q).intent, 'friends.count_friends', q);
  assert.notEqual(recognise('group members how many').intent, 'groups.count');
});
test('yesterday sales and follow-ups', async () => {
  const e = createEngine({ tools });
  assert.equal((await e.handle({ userId: 1, text: 'mauzo ya jana' })).say, 'duka.sales_summary:yesterday');
  await e.handle({ userId: 2, text: 'how much did we sell today' });
  assert.equal((await e.handle({ userId: 2, text: 'what about yesterday' })).say, 'duka.sales_summary:yesterday');
  assert.equal((await e.handle({ userId: 3, text: 'what about yesterday', previous: 'how much did we sell today' })).say, 'duka.sales_summary:yesterday');
});
test('alternative transcripts help questions but never changes', async () => {
  const e = createEngine({ tools });
  assert.equal((await e.handle({ userId: 4, text: 'blah blur', alternatives: ['how much did we sell today'] })).type, 'answer');
  assert.equal((await e.handle({ userId: 5, text: 'blah blur', alternatives: ['send 500 to John'] })).type, 'unknown');
});
