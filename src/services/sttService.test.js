import test from 'node:test';
import assert from 'node:assert/strict';
import {
  selectBestTranscriptAlternative,
  applyContextualTranscriptCorrection,
} from './sttService.js';

test('selectBestTranscriptAlternative prefers Nihal alternative when top result is Nohal', () => {
  const result = [
    { transcript: 'My name is Nohal', confidence: 0.85 },
    { transcript: 'My name is Nihal', confidence: 0.82 },
  ];
  assert.equal(selectBestTranscriptAlternative(result), 'My name is Nihal');
});

test('applyContextualTranscriptCorrection corrects Nohal only in explicit name context', () => {
  assert.equal(
    applyContextualTranscriptCorrection('My name is Nohal.'),
    'My name is Nihal.'
  );
  assert.equal(
    applyContextualTranscriptCorrection('I am Nohal'),
    'I am Nihal'
  );
  assert.equal(
    applyContextualTranscriptCorrection('call me Nohal'),
    'call me Nihal'
  );
  // Does not blindly replace outside name-introduction context
  assert.equal(
    applyContextualTranscriptCorrection('What is the weather in Nohal today?'),
    'What is the weather in Nohal today?'
  );
});

test('applyContextualTranscriptCorrection preserves Tamil and general English sentences', () => {
  assert.equal(
    applyContextualTranscriptCorrection('  வணக்கம்   ஜார்விஸ்  '),
    'வணக்கம் ஜார்விஸ்'
  );
  assert.equal(
    applyContextualTranscriptCorrection('What is the time now?'),
    'What is the time now?'
  );
});
