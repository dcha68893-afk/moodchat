'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { recognise } = require('../../src/services/intelligence/intents');
const actions = require('../../src/services/voiceActions');

test('built-in voice grammar handles common Duka questions and commands without a model', () => {
  const cases = [
    ['sell two tomatoes', 'duka.sale'],
    ['nimeuza nyanya mbili', 'duka.sale'],
    ['open duka', 'nav.open'],
    ['who owes me', 'duka.debts'],
    ['how many products do we have', 'duka.products_count']
  ];
  for (const [spoken, expected] of cases) {
    const result = recognise(spoken);
    assert.equal(result.matched, true, spoken);
    assert.equal(result.intent, expected, spoken);
    if (result.ui && !(result.missing || []).length) {
      const phrase = actions.buildPhrase(result.ui, result.slots);
      assert.ok(phrase, spoken);
      assert.equal(phrase.id, result.ui, spoken);
    }
  }
});

test('built-in grammar does not invent an action from unrelated small talk', () => {
  const result = recognise('tell me a joke');
  assert.equal(result.matched, false);
});

test('read-only Duka intents are distinguished from UI actions', () => {
  const result = recognise('which products are selling slowly');
  assert.equal(result.matched, true);
  assert.equal(result.intent, 'duka.slow_movers');
  assert.equal(result.tool, 'duka.slow_movers');
});
