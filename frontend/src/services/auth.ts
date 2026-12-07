import { FirebaseError } from "firebase/app";
import {
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from "firebase/auth";
import { auth, googleProvider, syncUserProfile } from "../firebase";
import { setTokenProvider, setTokenRefresher, resetSessionGuard } from "./api";

setTokenProvider(async () => (auth.currentUser ? auth.currentUser.getIdToken() : null));

/**
 * Forces a fresh ID token from Firebase (bypassing the cached one). The API client uses
 * this to recover from a stale/expired token: when a request is rejected with 401 it
 * refreshes and retries once before deciding the session is dead.
 */
export async function refreshIdToken(): Promise<string | null> {
  if (!auth.currentUser) return null;
  try {
    return await auth.currentUser.getIdToken(true);
  } catch {
    return null;
  }
}

setTokenRefresher(refreshIdToken);

function formatAuthError(error: unknown): Error {
  if (error instanceof FirebaseError) {
    switch (error.code) {
      case "auth/invalid-credential":
      case "auth/wrong-password":
      case "auth/user-not-found":
        return new Error("Invalid email or password.");
      case "auth/email-already-in-use":
        return new Error("An account with this email already exists. Try signing in instead.");
      case "auth/weak-password":
        return new Error("Password must be at least 6 characters.");
      case "auth/invalid-email":
        return new Error("Enter a valid email address.");
      case "auth/too-many-requests":
        return new Error("Too many attempts. Please wait a moment and try again.");
      case "auth/popup-closed-by-user":
        return new Error("Google sign-in popup was closed before finishing.");
      case "auth/popup-blocked":
        return new Error("Pop-up was blocked by your browser. Please allow pop-ups and try again.");
      case "auth/operation-not-allowed":
        return new Error(
          "Email/Password sign-in is not enabled in Firebase Authentication yet. Enable it in Firebase Console (Authentication → Sign-in method) or use Continue with Google.",
        );
      case "auth/internal-error":
        return new Error(
          "Sign-in is unavailable on this app's Firebase project. Enable Email/Password and Google under Firebase Console → Build → Authentication → Sign-in method, then retry.",
        );
      case "auth/invalid-api-key":
        return new Error("The app's Firebase API key is invalid. Check the Firebase web configuration in the Vercel environment variables.");
      default:
        return new Error(error.message);
    }
  }
  return error instanceof Error ? error : new Error("Authentication failed.");
}

export async function getSession(): Promise<{ user: { id: string; email: string } } | null> {
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) return null;
  return { user: { id: user.uid, email: user.email ?? "" } };
}

export async function signIn(email: string, password: string): Promise<{ user: User }> {
  try {
    const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
    void syncUserProfile(cred.user, "password").catch((e) => console.warn("Profile sync skipped:", e));
    resetSessionGuard();
    return { user: cred.user };
  } catch (error) {
    throw formatAuthError(error);
  }
}

export async function signUp(email: string, password: string, name?: string): Promise<{ user: User }> {
  try {
    const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
    const displayName = (name?.trim() || email.split("@")[0]).slice(0, 120);
    if (displayName) {
      await updateProfile(cred.user, { displayName });
    }
    void sendEmailVerification(cred.user).catch(() => {});
    void syncUserProfile(cred.user, "password").catch((e) => console.warn("Profile sync skipped:", e));
    resetSessionGuard();
    return { user: cred.user };
  } catch (error) {
    throw formatAuthError(error);
  }
}

export async function signInWithGoogle(): Promise<{ user: User }> {
  try {
    const cred = await signInWithPopup(auth, googleProvider);
    void syncUserProfile(cred.user, "google").catch((e) => console.warn("Profile sync skipped:", e));
    resetSessionGuard();
    return { user: cred.user };
  } catch (error) {
    throw formatAuthError(error);
  }
}

export async function signOut(): Promise<void> {
  await firebaseSignOut(auth);
}

export function onAuthChange(cb: (email: string | null) => void): () => void {
  return onAuthStateChanged(auth, (user) => {
    cb(user?.email ?? null);
  });
}
