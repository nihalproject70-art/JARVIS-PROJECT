/**
 * J.A.R.V.I.S. – Firebase Admin SDK & Cloud Firestore  (server/config/firebase.js)
 *
 * Initializes Firebase Admin SDK once (preventing duplicate initialization)
 * using backend-only service account credentials and exports `admin` and `db`.
 *
 * Security:
 *   - Credentials are loaded only on the backend and never exposed to React/frontend.
 *   - Private keys and credential contents are never logged.
 */

import admin from 'firebase-admin';
import { getApps, getApp, initializeApp, cert } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { config } from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Preserve and load existing backend .env without overwriting existing variables
config({ path: path.resolve(__dirname, '..', '.env') });

const CANDIDATE_KEY_PATHS = [
  path.join(__dirname, 'serviceAccountKey.json'),
  path.resolve(__dirname, '..', '..', 'backend', 'config', 'serviceAccountKey.json'),
];

function resolveServiceAccountPath() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_PATH) {
    const customPath = path.resolve(process.env.FIREBASE_SERVICE_ACCOUNT_PATH);
    if (fs.existsSync(customPath)) {
      return customPath;
    }
  }

  for (const candidate of CANDIDATE_KEY_PATHS) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

function loadServiceAccount() {
  const keyPath = resolveServiceAccountPath();
  if (!keyPath) {
    throw new Error(
      'Firebase service account key file not found. ' +
      'Place your downloaded JSON at "server/config/serviceAccountKey.json" ' +
      '(or "backend/config/serviceAccountKey.json").'
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(keyPath, 'utf8'));
  } catch {
    throw new Error(`Failed to parse Firebase service account JSON at "${keyPath}".`);
  }

  if (!parsed || !parsed.project_id || !parsed.client_email || !parsed.private_key) {
    throw new Error(
      'Invalid Firebase service account JSON: missing required fields (project_id, client_email, private_key).'
    );
  }

  return parsed;
}

// Prevent duplicate Firebase initialization
const app =
  getApps().length === 0
    ? initializeApp({
        credential: cert(loadServiceAccount()),
      })
    : getApp();

const db = getFirestore(app);

export { admin, db };
export default { admin, db };
