import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import {
  getAllowedCorsOrigins,
  createCorsOriginValidator,
  validateChatRequestBody,
  withTimeout,
} from './security.js';

test('CORS allows localhost in dev and enforces ALLOWED_ORIGINS without wildcard in production', () => {
  const devOrigins = getAllowedCorsOrigins({ env: { NODE_ENV: 'development' } });
  assert.ok(devOrigins.includes('http://localhost:5173'));

  const prodOrigins = getAllowedCorsOrigins({
    env: {
      NODE_ENV: 'production',
      ALLOWED_ORIGINS: 'https://jarvis.example.com, *, https://app.example.com',
    },
  });
  assert.deepEqual(prodOrigins, ['https://jarvis.example.com', 'https://app.example.com']);
  assert.equal(prodOrigins.includes('*'), false);

  const validator = createCorsOriginValidator({
    env: { NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://jarvis.example.com' },
  });

  // Allowed origin
  validator('https://jarvis.example.com', (err, ok) => {
    assert.equal(err, null);
    assert.equal(ok, true);
  });

  // Blocked origin
  validator('https://evil.example.com', (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err.status, 403);
  });
});

test('validateChatRequestBody accepts valid payloads and rejects malformed/oversized inputs', () => {
  const valid = validateChatRequestBody({
    message: '  Hello\u0000 JARVIS  ',
    history: [{ role: 'user', text: 'Hi' }],
    conversationId: 'conv-123',
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.value.message, 'Hello JARVIS');
  assert.equal(valid.value.conversationId, 'conv-123');

  assert.equal(validateChatRequestBody(null).ok, false);
  assert.equal(validateChatRequestBody([]).ok, false);
  assert.equal(validateChatRequestBody({ message: '   ' }).ok, false);
  assert.equal(validateChatRequestBody({ message: 'a'.repeat(2001) }).ok, false);
  assert.equal(validateChatRequestBody({ message: 'hi', history: 'bad' }).ok, false);
  assert.equal(validateChatRequestBody({ message: 'hi', history: [{ role: 1, text: 'x' }] }).ok, false);
  assert.equal(validateChatRequestBody({ message: 'hi', conversationId: 'bad/id' }).ok, false);
});

test('withTimeout rejects hung promises with status 504 ETIMEDOUT', async () => {
  const fast = await withTimeout(Promise.resolve('ok'), 200, 'Fast');
  assert.equal(fast, 'ok');

  await assert.rejects(
    () => withTimeout(new Promise(() => {}), 25, 'Gemini request'),
    (err) => err.status === 504 && err.code === 'ETIMEDOUT'
  );
});

test('Express HTTP middleware enforces rate limiting (429), malformed JSON (400), and CORS (403)', async () => {
  const app = express();
  app.use(cors({
    origin: createCorsOriginValidator({
      env: { NODE_ENV: 'production', ALLOWED_ORIGINS: 'https://jarvis.example.com' },
    }),
  }));
  app.use(express.json({ limit: '50kb' }));
  app.use('/api/chat', rateLimit({
    windowMs: 60000,
    max: 2,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests.' },
  }));
  app.post('/api/chat', (req, res) => {
    const v = validateChatRequestBody(req.body);
    if (!v.ok) return res.status(v.status).json({ error: v.error });
    return res.json({ ok: true });
  });
  app.use((err, _req, res, _next) => {
    if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
      return res.status(400).json({ error: 'Malformed JSON request body.' });
    }
    if (err?.status === 403) {
      return res.status(403).json({ error: 'Origin not allowed by CORS.' });
    }
    return res.status(500).json({ error: 'Internal server error.' });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });

  try {
    const { port } = server.address();
    const base = `http://127.0.0.1:${port}`;

    // 1. Blocked origin -> 403
    const corsRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({ message: 'Hi' }),
    });
    assert.equal(corsRes.status, 403);

    // 2. Malformed JSON -> 400
    const badJsonRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{bad json',
    });
    assert.equal(badJsonRes.status, 400);

    // 3. Rate limit: 2 allowed, 3rd -> 429
    const okRes1 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hi 1' }),
    });
    assert.equal(okRes1.status, 200);

    const okRes2 = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hi 2' }),
    });
    assert.equal(okRes2.status, 200);

    const limitedRes = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Hi 3' }),
    });
    assert.equal(limitedRes.status, 429);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
