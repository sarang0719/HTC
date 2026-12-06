import { initializeApp } from "firebase/app";
import {
  getAuth, GoogleAuthProvider, signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendEmailVerification, updateProfile, signOut,
} from "firebase/auth";

// HTC's Firebase project. These values are public by design (they are shipped to every browser);
// access is protected by the authorised-domains list in the Firebase console. Env vars can override them.
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyA2rhLF-SfJrUqlO-CvjBRwrqZL5de36TQ",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "login-page-4aa4d.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "login-page-4aa4d",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "login-page-4aa4d.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "124977202944",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:124977202944:web:913c1662f79929f07155e5",
  measurementId: import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || "G-ZHZWSPY3ET",
};

let app: any = null;
let auth: any = { onAuthStateChanged: () => () => {} };   // stand-in if Firebase cannot start
let googleProvider: any = null;

try {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  googleProvider = new GoogleAuthProvider();
  googleProvider.setCustomParameters({ prompt: "select_account" });
} catch (e) {
  console.warn("[Auth] Firebase could not start; using site login only.", e);
  (window as any).__FIREBASE_DISABLED__ = true;
}

// Analytics: loaded later and only where supported (not on localhost or browsers that block it)
if (app && typeof window !== "undefined" && !/^(localhost|127\.0\.0\.1)$/.test(window.location.hostname)) {
  setTimeout(() => {
    import("firebase/analytics")
      .then(async ({ getAnalytics, isSupported }) => { if (await isSupported()) getAnalytics(app); })
      .catch(() => { /* analytics is optional */ });
  }, 4000);
}

export { app, auth, googleProvider };
export { signInWithPopup, signInWithEmailAndPassword, createUserWithEmailAndPassword, sendEmailVerification, updateProfile, signOut };
export default app;
