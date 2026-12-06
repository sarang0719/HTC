import admin from "firebase-admin";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

// v42.2 INSTITUTIONAL LAZY FIREBASE ADMIN
// Optimized for Vercel & Institutional Reliability

let initialized = false;
let hasServiceAccount = false;   // Firestore mirroring only with real credentials; token checks need just the project ID
// Public Firebase project of this site (not a secret; the same ID is in the browser code)
const DEFAULT_PROJECT_ID = "login-page-4aa4d";
export const firebaseProjectId = () => process.env.VITE_FIREBASE_PROJECT_ID || process.env.FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID;

function ensureInitialized() {
  if (initialized) return admin;
  if (admin.apps.length > 0) {
    initialized = true;
    return admin;
  }

  try {
     const projectId = firebaseProjectId();
     let serviceAccountData: any = null;
     
     // Choice A: Official Environment Variable (Vercel/Render)
     if (process.env.FIREBASE_SERVICE_ACCOUNT) {
        try {
           serviceAccountData = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
           if (serviceAccountData.private_key) {
              serviceAccountData.private_key = serviceAccountData.private_key.replace(/\\n/g, '\n');
           }
        } catch (e) {
           console.error("[Firebase] Error parsing FIREBASE_SERVICE_ACCOUNT env var. Ensure it is valid JSON.");
        }
     } 
     
     // Choice B: Institutional Private Key File (Local/Dedicated)
     if (!serviceAccountData) {
        const filePath = join(process.cwd(), "firebase-service-account.json");
        if (existsSync(filePath)) {
           try {
              serviceAccountData = JSON.parse(readFileSync(filePath, "utf8"));
           } catch (e) {
              console.error("[Firebase] Error reading firebase-service-account.json. Ensure it is valid JSON.");
           }
        }
     }
     
     if (serviceAccountData) {
        console.log(`[Firebase] SUCCESS: Initializing with Service Account: ${serviceAccountData.project_id}`);
        admin.initializeApp({
           credential: admin.credential.cert(serviceAccountData),
           projectId: serviceAccountData.project_id || projectId,
        });
        initialized = true;
        hasServiceAccount = true;
     } else if (projectId && projectId !== "YOUR_PROJECT_ID") {
        console.log(`[Firebase] Project ${projectId}: Google sign-in token checks enabled (no service account: Firestore mirroring off)`);
        admin.initializeApp({
           projectId,
        });
        initialized = true;
     } else {
        console.error("[Firebase] CRITICAL ERROR: No Credentials found for Cloud Bridge.");
     }
  } catch (error) {
     console.error("[Firebase] Fatal Init Error:", error);
  }
  return admin;
}

export const firebaseAdmin = {
  auth: () => ensureInitialized().auth(),
  firestore: () => {
    const app = ensureInitialized();
    if (!app || app.apps.length === 0 || !hasServiceAccount) return null;
    try {
      return app.firestore();
    } catch {
      return null;
    }
  },
  messaging: () => {
    const app = ensureInitialized();
    if (!app || app.apps.length === 0 || !hasServiceAccount) return null;
    try {
      return app.messaging();
    } catch {
      return null;
    }
  },
};

export const firestore = {
  collection: (path: string) => {
    const db = firebaseAdmin.firestore();
    if (!db) {
      return {
        add: async () => {},
        doc: () => ({ set: async () => {} }),
      };
    }
    return db.collection(path);
  }
} as any;

export async function syncUserToFirestore(localUser: any) {
  try {
     const docRef = firestore.collection("users").doc(localUser.id);
     if (docRef.set) {
       const { password, ...safe } = localUser || {};   // never copy password hashes to the cloud
       await docRef.set({
         ...safe,
         lastSyncedAt: new Date().toISOString(),
       }, { merge: true });
       console.log(`[Firestore Sync] User ${localUser.email} archived to cloud`);
     }
  } catch (error) {
     console.error("[Firestore Sync] Failed to mirror user to cloud:", error);
  }
}

export default admin;

/** For the admin Settings page: is Google sign-in checking on, and can the server write to Firestore? */
export function firebaseStatus() {
  ensureInitialized();
  return { projectId: firebaseProjectId(), googleSignIn: initialized, firestore: hasServiceAccount,
    hint: hasServiceAccount ? null : "Add FIREBASE_SERVICE_ACCOUNT (the service-account JSON) in Render → Environment to store users in Firestore." };
}

/** Copy every user (without password hashes) to Firestore once a service account is configured. */
export async function backfillUsersToFirestore(allUsers: any[]) {
  ensureInitialized();
  if (!hasServiceAccount) return 0;
  let n = 0;
  for (const u of allUsers) { await syncUserToFirestore(u); n++; }
  console.log(`[Firestore Sync] ${n} users copied to Firestore`);
  return n;
}
