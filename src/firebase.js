// J.A.R.V.I.S. – Firebase Configuration (Stage 2)
// Project: jarvis-8a8ab | Firebase JS SDK v9+

import { initializeApp } from 'firebase/app';
import { getAuth, browserLocalPersistence, setPersistence } from 'firebase/auth';

const firebaseConfig = {
  apiKey:            "AIzaSyBXJKWeprfL1VV7Bg-94sxRLWQnEisO9QA",
  authDomain:        "jarvis-8a8ab.firebaseapp.com",
  projectId:         "jarvis-8a8ab",
  storageBucket:     "jarvis-8a8ab.firebasestorage.app",
  messagingSenderId: "689609048165",
  appId:             "1:689609048165:web:1140dc1fdd37472f0e468c",
  measurementId:     "G-V3J0DFP0M2",
};

// Initialise Firebase app (single instance)
const app = initializeApp(firebaseConfig);

// Auth instance with LOCAL persistence so sessions survive browser refresh
export const auth = getAuth(app);
setPersistence(auth, browserLocalPersistence).catch(console.error);

export default app;
