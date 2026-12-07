import { initializeApp } from "firebase/app";
import {
  browserLocalPersistence,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  inMemoryPersistence,
  setPersistence,
  type User,
} from "firebase/auth";
import {
  doc,
  getDoc,
  getFirestore,
  serverTimestamp,
  setDoc,
  updateDoc,
} from "firebase/firestore";
// The config lives inside the frontend project so the Vercel build (Root
// Directory: frontend) is self-contained — importing from the repo root
// would fail with TS2307 because files outside the project are not part of
// the build context.
import fallbackConfig from "../firebase-applet-config.json";

/**
 * Firebase is configured through Vercel environment variables so the real
 * project can be pointed at without a code change or redeploy of source.
 * Each `VITE_FIREBASE_*` var overrides the corresponding field in the
 * committed fallback config. This keeps secrets out of the repo and makes
 * the deployment reproducible: set the vars in Vercel, redeploy, done.
 */
function resolveFirebaseConfig() {
  const env = import.meta.env as Record<string, string | undefined>;
  const override = (key: string): string | undefined => {
    const v = env[`VITE_FIREBASE_${key}`];
    return v && v.trim() ? v.trim() : undefined;
  };
  const apiKey = override("API_KEY");
  const projectId = override("PROJECT_ID");
  const appId = override("APP_ID");
  // A Firebase web app needs at least an API key + project id to function.
  // If neither is provided via env, fall back to the committed config so the
  // app still boots in local/dev without forcing env setup.
  if (!apiKey && !projectId) return fallbackConfig;
  return {
    ...fallbackConfig,
    ...(apiKey ? { apiKey } : {}),
    ...(projectId ? { projectId } : {}),
    ...(appId ? { appId } : {}),
    ...(override("AUTH_DOMAIN") ? { authDomain: override("AUTH_DOMAIN") as string } : {}),
    ...(override("STORAGE_BUCKET") ? { storageBucket: override("STORAGE_BUCKET") as string } : {}),
    ...(override("MESSAGING_SENDER_ID") ? { messagingSenderId: override("MESSAGING_SENDER_ID") as string } : {}),
    ...(override("FIRESTORE_DATABASE_ID") ? { firestoreDatabaseId: override("FIRESTORE_DATABASE_ID") as string } : {}),
    ...(override("OAUTH_CLIENT_ID") ? { oAuthClientId: override("OAUTH_CLIENT_ID") as string } : {}),
  };
}

const firebaseConfig = resolveFirebaseConfig();

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);

/**
 * The resolved Firebase web API key. This is a PUBLIC key (it ships in the
 * bundle regardless), so the auth service can pass it to the backend's
 * `/diagnose/firebase` probe — the browser cannot call the Identity Toolkit
 * API cross-origin, but the backend can, and returns the real cause behind
 * `auth/internal-error`.
 */
export const firebaseApiKey: string = firebaseConfig.apiKey ?? "";
export const auth = getAuth(app);

// Explicitly persist sign-in sessions across full page refreshes and browser restarts.
// Fall back gracefully in restricted environments (e.g. private browsing / blocked storage).
export const authPersistenceReady: Promise<void> = setPersistence(auth, browserLocalPersistence)
  .catch(() => setPersistence(auth, browserSessionPersistence))
  .catch(() => setPersistence(auth, inMemoryPersistence))
  .catch(() => undefined);

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: "select_account" });

export enum OperationType {
  CREATE = "create",
  UPDATE = "update",
  DELETE = "delete",
  LIST = "list",
  GET = "get",
  WRITE = "write",
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function syncUserProfile(user: User, provider: "google" | "password"): Promise<void> {
  // Sync the profile for every signed-in user that has an email. Email
  // verification is NOT required: the backend provisions the Supabase user from
  // the Firebase identity regardless of verification status, so gating the
  // Firestore profile on emailVerified would leave email/password users (whose
  // emails are unverified by default) without a profile document and break any
  // part of the app that reads it.
  if (!user.email) return;
  const path = `users/${user.uid}`;
  const ref = doc(db, "users", user.uid);
  const displayName = (user.displayName || user.email.split("@")[0] || "User").trim().slice(0, 120);
  const email = user.email.trim().slice(0, 320);
  const photoUrl = user.photoURL ? user.photoURL.slice(0, 2048) : undefined;

  let existing;
  try {
    existing = await getDoc(ref);
  } catch (error) {
    handleFirestoreError(error, OperationType.GET, path);
  }

  if (!existing.exists()) {
    const payload: Record<string, unknown> = {
      uid: user.uid,
      email,
      displayName,
      provider,
      role: "user",
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (photoUrl) payload.photoUrl = photoUrl;
    try {
      await setDoc(ref, payload);
    } catch (error) {
      handleFirestoreError(error, OperationType.CREATE, path);
    }
    return;
  }

  const patch: Record<string, unknown> = {
    email,
    displayName,
    updatedAt: serverTimestamp(),
  };
  if (photoUrl) patch.photoUrl = photoUrl;
  try {
    await updateDoc(ref, patch);
  } catch (error) {
    handleFirestoreError(error, OperationType.UPDATE, path);
  }
}
