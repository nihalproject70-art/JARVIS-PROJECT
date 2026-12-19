import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanTextForSpeech,
  detectTextLanguage,
  buildSpeechSegments,
  getAvailableVoicesByLanguage,
  selectTamilVoice,
  selectEnglishVoice,
  selectVoiceForLanguage,
  selectVoicesMap,
  TTS_PROFILES,
} from './ttsService.js';

const MOCK_VOICES = [
  { name: 'Microsoft David - English (United States)', lang: 'en-US', localService: true },
  { name: 'Microsoft Heera - English (India)', lang: 'en-IN', localService: true },
  { name: 'Microsoft Valluvar Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
  { name: 'Microsoft Pallavi Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
];

test('1. English response detection and voice selection', () => {
  const text = 'All systems are operational, sir.';
  assert.equal(detectTextLanguage(text), 'en');

  const segments = buildSpeechSegments(text);
  assert.deepEqual(segments, [{ lang: 'en', text }]);

  const voice = selectVoiceForLanguage('en', MOCK_VOICES);
  assert.equal(voice.lang, 'en-IN');
  assert.equal(TTS_PROFILES.en.rate, 0.98);
});

test('2. Tamil response detection and ta-IN voice selection', () => {
  const text = 'வணக்கம்! இன்று வானிலை நன்றாக உள்ளது.';
  assert.equal(detectTextLanguage(text), 'ta');

  const segments = buildSpeechSegments(text);
  assert.equal(segments.length, 1);
  assert.equal(segments[0].lang, 'ta');
  assert.equal(segments[0].text, text);

  const voice = selectVoiceForLanguage('ta', MOCK_VOICES);
  assert.equal(voice.lang, 'ta-IN');
  assert.match(voice.name, /Natural/i);
  assert.equal(TTS_PROFILES.ta.lang, 'ta-IN');
  assert.equal(TTS_PROFILES.ta.rate, 0.94);
});

test('3. Tamil-English mixed response segmentation', () => {
  const text = 'வணக்கம்! Today we will check React and Node performance. நன்றி.';
  const segments = buildSpeechSegments(text);

  assert.equal(segments[0].lang, 'ta');
  assert.equal(segments[0].text, 'வணக்கம்!');
  assert.equal(segments[1].lang, 'en');
  assert.equal(segments[1].text, 'Today we will check React and Node performance.');
  assert.equal(segments[2].lang, 'ta');
  assert.equal(segments[2].text, 'நன்றி.');

  // Mixed within a single sentence
  const inlineMixed = 'நான் Python மற்றும் JavaScript பற்றி சொல்கிறேன்.';
  const inlineSegments = buildSpeechSegments(inlineMixed);
  assert.deepEqual(inlineSegments, [
    { lang: 'ta', text: 'நான்' },
    { lang: 'en', text: 'Python' },
    { lang: 'ta', text: 'மற்றும்' },
    { lang: 'en', text: 'JavaScript' },
    { lang: 'ta', text: 'பற்றி சொல்கிறேன்.' },
  ]);
});

test('4. Long Tamil response splits at sentence and clause boundaries', () => {
  const sentence = 'தமிழ் மொழி மிகவும் பழமையான மற்றும் வளமான செம்மொழியாகும், இது உலகம் முழுவதும் பல கோடி மக்களால் பேசப்படுகிறது.';
  const longText = `${sentence} ${sentence} ${sentence}`;
  const segments = buildSpeechSegments(longText);

  assert.ok(segments.length >= 3);
  for (const seg of segments) {
    assert.equal(seg.lang, 'ta');
    assert.ok(seg.text.length <= 180, `Chunk too long: ${seg.text.length}`);
  }
});

test('5. Missing Tamil voice never falls back to an English voice', () => {
  const englishOnly = MOCK_VOICES.filter((v) => v.lang.startsWith('en'));
  const synthMock = { getVoices: () => englishOnly };

  const { tamilVoices, englishVoices } = getAvailableVoicesByLanguage(synthMock);
  assert.equal(tamilVoices.length, 0);
  assert.equal(englishVoices.length, 2);

  assert.equal(selectTamilVoice(englishOnly), null);
  assert.equal(selectVoiceForLanguage('ta', englishOnly), null);
  assert.equal(selectEnglishVoice(englishOnly).lang, 'en-IN');
});

test('6. Markdown cleanup before speech', () => {
  const raw = '**வணக்கம்!** `JARVIS` தயாராக உள்ளது.';
  assert.equal(cleanTextForSpeech(raw), 'வணக்கம்! JARVIS தயாராக உள்ளது.');
});

test('7. 324-voice browser list with localService: false prefers Pallavi/Valluvar ta-IN', () => {
  const largeVoiceList = Array.from({ length: 320 }, (_, i) => ({
    name: `Voice ${i}`,
    lang: i % 2 === 0 ? 'fr-FR' : 'es-ES',
    localService: false,
  }));
  largeVoiceList.push(
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Valluvar Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
    { name: 'Microsoft Pallavi Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
    { name: 'Other Tamil Voice', lang: 'ta-SG', localService: true }
  );

  assert.equal(largeVoiceList.length, 324);

  const selectedTamil = selectVoiceForLanguage('ta', largeVoiceList);
  assert.equal(selectedTamil.name, 'Microsoft Pallavi Online (Natural) - Tamil (India)');
  assert.equal(selectedTamil.lang, 'ta-IN');
  assert.equal(selectedTamil.localService, false);

  // If Pallavi is absent, Valluvar (ta-IN, localService: false) is selected
  const withoutPallavi = largeVoiceList.filter((v) => !/pallavi/i.test(v.name));
  const selectedValluvar = selectVoiceForLanguage('ta', withoutPallavi);
  assert.equal(selectedValluvar.name, 'Microsoft Valluvar Online (Natural) - Tamil (India)');
  assert.equal(selectedValluvar.lang, 'ta-IN');
  assert.equal(selectedValluvar.localService, false);

  // English selection preserved
  const selectedEnglish = selectVoiceForLanguage('en', largeVoiceList);
  assert.equal(selectedEnglish.lang, 'en-IN');
});

test('8. Tamil-script Edge voices (பல்லவி & வள்ளுவர்) with localService: false are detected and preferred', () => {
  const edgeTamilVoices = [
    { name: 'Microsoft David - English (United States)', lang: 'en-US', localService: true },
    { name: 'Microsoft வள்ளுவர் Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
    { name: 'Microsoft பல்லவி Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
  ];

  const { tamilVoices } = getAvailableVoicesByLanguage({ getVoices: () => edgeTamilVoices });
  assert.equal(tamilVoices.length, 2);

  // Prefer Pallavi (பல்லவி) even when Valluvar appears first
  const preferred = selectVoiceForLanguage('ta', edgeTamilVoices);
  assert.equal(preferred.name, 'Microsoft பல்லவி Online (Natural) - Tamil (India)');
  assert.equal(preferred.lang, 'ta-IN');
  assert.equal(preferred.localService, false);

  // Fall back to Valluvar (வள்ளுவர்) when Pallavi is absent
  const onlyValluvar = edgeTamilVoices.filter((v) => !/பல்லவி/.test(v.name));
  const fallback = selectVoiceForLanguage('ta', onlyValluvar);
  assert.equal(fallback.name, 'Microsoft வள்ளுவர் Online (Natural) - Tamil (India)');
  assert.equal(fallback.lang, 'ta-IN');
  assert.equal(fallback.localService, false);
});

test('9. Async voiceschanged simulation: initially 0 Tamil voices, then loaded via voiceschanged', async () => {
  let currentVoices = [
    { name: 'Microsoft David - English (United States)', lang: 'en-US', localService: true },
  ];
  const listeners = new Set();
  const mockSynth = {
    getVoices: () => currentVoices,
    addEventListener: (ev, fn) => {
      if (ev === 'voiceschanged') listeners.add(fn);
    },
    removeEventListener: (ev, fn) => {
      if (ev === 'voiceschanged') listeners.delete(fn);
    },
  };

  // Initially no Tamil voice
  assert.equal(getAvailableVoicesByLanguage(mockSynth).tamilVoices.length, 0);

  // Simulate async voiceschanged firing with Tamil voices
  setTimeout(() => {
    currentVoices = [
      ...currentVoices,
      { name: 'Microsoft பல்லவி Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
    ];
    for (const fn of listeners) fn();
  }, 15);

  await new Promise((resolve) => {
    const onChanged = () => {
      mockSynth.removeEventListener('voiceschanged', onChanged);
      resolve();
    };
    mockSynth.addEventListener('voiceschanged', onChanged);
  });

  const after = getAvailableVoicesByLanguage(mockSynth);
  assert.equal(after.tamilVoices.length, 1);
  assert.equal(selectVoiceForLanguage('ta', after.voices).lang, 'ta-IN');
});

test('10. English voice selection prefers Microsoft Neerja Online (Natural) over local en-IN voices', () => {
  const voices = [
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Ravi - English (India)', lang: 'en-IN', localService: true },
    { name: 'Microsoft Neerja Online (Natural) - English (India)', lang: 'en-IN', localService: false },
  ];
  const selected = selectVoiceForLanguage('en', voices);
  assert.equal(selected.name, 'Microsoft Neerja Online (Natural) - English (India)');
  assert.equal(selected.lang, 'en-IN');
});

test('11. selectVoicesMap resolves both Tamil and English voices in one pass', () => {
  const voices = [
    { name: 'Microsoft Neerja Online (Natural) - English (India)', lang: 'en-IN', localService: false },
    { name: 'Microsoft பல்லவி Online (Natural) - Tamil (India)', lang: 'ta-IN', localService: false },
  ];
  const map = selectVoicesMap(voices);
  assert.equal(map.en.name, 'Microsoft Neerja Online (Natural) - English (India)');
  assert.equal(map.ta.name, 'Microsoft பல்லவி Online (Natural) - Tamil (India)');
});
