import { FirebaseError } from "firebase/app";
import {
  applyActionCode,
  confirmPasswordReset,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  onIdTokenChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut as firebaseSignOut,
  updateProfile,
  type User,
} from "firebase/auth";
import {
  auth,
  authPersistenceReady,
  googleProvider,
  syncUserProfile,
  firebaseApiKey,
} from "../firebase";
import {
  clearServiceStatus,
  setTokenProvider,
  setTokenRefresher,
  resetSessionGuard,
  apiCall,
} from "./api";
import { diagnoseInternalError } from "./authErrors";

// Always await Firebase persistence setup and auth-state hydration before
// reading `auth.currentUser`, preventing premature unauthenticated 401s right
// after a full page reload on protected routes.
setTokenProvider(async () => {
  await authPersistenceReady;
  await auth.authStateReady();
  return auth.currentUser ? auth.currentUser.getIdToken() : null;
});

/** Minimal shape of the backend's `/diagnose/firebase` response. */
interface FirebaseDiagnosis {
  apiKeyValid: boolean;
  emailPasswordEnabled: boolean | null;
  reason: string;
  diagnosis: string;
}

/**
 * Probe the backend's Firebase diagnostic endpoint. The Firebase Web SDK hides
 * the real reason behind `auth/internal-error`, so we ask the backend (which can
 * reach the Identity Toolkit API) what the actual cause is. Returns null if the
 * probe is unavailable or fails — the caller falls back to the generic message.
 */
export async function probeFirebaseDiagnosis(): Promise<FirebaseDiagnosis | null> {
  if (!firebaseApiKey) return null;
  try {
    return await apiCall<FirebaseDiagnosis>(
      `/diagnose/firebase?key=${encodeURIComponent(firebaseApiKey)}`,
    );
  } catch {
    return null;
  }
}

/**
 * For `auth/internal-error`, replace the generic message with the precise,
 * actionable diagnosis from the backend probe. Other errors keep the synchronous
 * mapping in `formatAuthError`.
 */
async function enrichAuthError(error: unknown): Promise<Error> {
  if (error instanceof FirebaseError && error.code === "auth/internal-error") {
    const probe = await probeFirebaseDiagnosis();
    if (probe?.diagnosis) return new Error(probe.diagnosis);
  }
  return formatAuthError(error);
}

let inflightTokenRefresh: Promise<string | null> | null = null;

/**
 * Forces a fresh ID token from Firebase (bypassing the cached one), deduplicating
 * concurrent calls when several requests fail with 401 simultaneously. The API client
 * uses this to recover from a stale/expired token before deciding the session is dead.
 */
export async function refreshIdToken(): Promise<string | null> {
  await authPersistenceReady;
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) return null;
  if (!inflightTokenRefresh) {
    inflightTokenRefresh = user
      .getIdToken(true)
      .catch(() => null)
      .finally(() => {
        inflightTokenRefresh = null;
      });
  }
  return inflightTokenRefresh;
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
      case "auth/cancelled-popup-request":
        return new Error("Another sign-in popup was already open. Please try again.");
      case "auth/popup-blocked":
        return new Error("Pop-up was blocked by your browser. Please allow pop-ups and try again.");
      case "auth/unauthorized-domain":
        return new Error(
          "This domain is not authorized in Firebase Authentication. Add it under Firebase Console → Authentication → Settings → Authorized domains.",
        );
      case "auth/network-request-failed":
        return new Error("Network error while contacting Firebase Auth. Check your connection and try again.");
      case "auth/user-disabled":
        return new Error("This account has been disabled.");
      case "auth/operation-not-allowed":
        return new Error(
          "Email/Password sign-in is not enabled in Firebase Authentication yet. Enable it in Firebase Console (Authentication → Sign-in method) or use Continue with Google.",
        );
      case "auth/internal-error":
        return new Error(diagnoseInternalError(error));
      case "auth/invalid-api-key":
        return new Error("The app's Firebase API key is invalid. Check the Firebase web configuration in the Vercel environment variables.");
      default:
        return new Error(error.message);
    }
  }
  return error instanceof Error ? error : new Error("Authentication failed.");
}

export async function getSession(): Promise<{ user: { id: string; email: string } } | null> {
  await authPersistenceReady;
  await auth.authStateReady();
  const user = auth.currentUser;
  if (!user) return null;
  return { user: { id: user.uid, email: user.email ?? "" } };
}

export async function signIn(email: string, password: string): Promise<{ user: User }> {
  try {
    await authPersistenceReady;
    const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
    void syncUserProfile(cred.user, "password").catch((e) => console.warn("Profile sync skipped:", e));
    resetSessionGuard();
    clearServiceStatus();
    return { user: cred.user };
  } catch (error) {
    throw await enrichAuthError(error);
  }
}

export async function signUp(email: string, password: string, name?: string): Promise<{ user: User }> {
  try {
    await authPersistenceReady;
    const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
    const displayName = (name?.trim() || email.split("@")[0]).slice(0, 120);
    if (displayName) {
      await updateProfile(cred.user, { displayName });
    }
    void sendEmailVerification(cred.user).catch(() => {});
    void syncUserProfile(cred.user, "password").catch((e) => console.warn("Profile sync skipped:", e));
    resetSessionGuard();
    clearServiceStatus();
    return { user: cred.user };
  } catch (error) {
    throw await enrichAuthError(error);
  }
}

export async function signInWithGoogle(): Promise<{ user: User }> {
  try {
    await authPersistenceReady;
    const cred = await signInWithPopup(auth, googleProvider);
    void syncUserProfile(cred.user, "google").catch((e) => console.warn("Profile sync skipped:", e));
    resetSessionGuard();
    clearServiceStatus();
    return { user: cred.user };
  } catch (error) {
    throw await enrichAuthError(error);
  }
}

export async function signOut(): Promise<void> {
  clearServiceStatus();
  await firebaseSignOut(auth);
  resetSessionGuard();
}

export function onAuthChange(cb: (email: string | null) => void): () => void {
  let active = true;
  let hydrated = false;

  const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
    if (!active || !hydrated) return;
    if (user) resetSessionGuard();
    cb(user ? (user.email ?? user.uid) : null);
  });

  // Reset the 401 session guard whenever Firebase silently rotates the ID token.
  const unsubscribeToken = onIdTokenChanged(auth, (user) => {
    if (!active) return;
    if (user) resetSessionGuard();
  });

  void authPersistenceReady
    .then(() => auth.authStateReady())
    .finally(() => {
      if (!active) return;
      hydrated = true;
      const user = auth.currentUser;
      if (user) resetSessionGuard();
      cb(user ? (user.email ?? user.uid) : null);
    });

  return () => {
    active = false;
    unsubscribeAuth();
    unsubscribeToken();
  };
}

// ───────────────────────── password reset ─────────────────────────

/**
 * Map Firebase's password-reset codes to clear, actionable messages.
 * Firebase returns `auth/user-not-found` for a reset request on an
 * unregistered email (it deliberately does not confirm existence), and
 * `auth/invalid-action-code` / `auth/expired-action-code` for a reset link
 * that is malformed or has timed out.
 */
function formatPasswordResetError(error: unknown): Error {
  if (error instanceof FirebaseError) {
    switch (error.code) {
      case "auth/invalid-email":
        return new Error("Enter a valid email address.");
      case "auth/user-not-found":
        return new Error("No account found for that email. If it exists, the reset link may have expired — request a new one.");
      case "auth/too-many-requests":
        return new Error("Too many attempts. Please wait a moment and try again.");
      case "auth/network-request-failed":
        return new Error("Network problem — check your connection and try again.");
      case "auth/operation-not-allowed":
        return new Error("Email/Password sign-in is not enabled on this project's Firebase settings.");
      case "auth/weak-password":
        return new Error("Password must be at least 6 characters.");
      case "auth/invalid-action-code":
        return new Error("This reset link is invalid. Request a new password reset link.");
      case "auth/expired-action-code":
        return new Error("This reset link has expired. Request a new password reset link.");
      case "auth/invalid-verification-code":
        return new Error("The reset code is invalid. Request a new password reset link.");
      default:
        return new Error("Could not reset the password. Please try again.");
    }
  }
  return error instanceof Error ? error : new Error("Could not reset the password. Please try again.");
}

/**
 * Send a password-reset email. Firebase deliberately returns the same
 * success response whether or not the email exists, so this never leaks
 * which emails are registered — the caller shows a neutral confirmation.
 */
export async function requestPasswordReset(email: string): Promise<void> {
  try {
    await sendPasswordResetEmail(auth, email.trim());
  } catch (error) {
    throw formatPasswordResetError(error);
  }
}

/**
 * Complete a password reset with the code from the emailed link
 * (`/reset-password?oobCode=...`). On success Firebase signs the user in
 * with the new password, so the caller reloads the session.
 */
export async function completePasswordReset(oobCode: string, newPassword: string): Promise<{ user: User }> {
  try {
    await confirmPasswordReset(auth, oobCode, newPassword);
    // confirmPasswordReset signs the user in; make sure the auth state is
    // reflected before the router redirects to the dashboard.
    await auth.authStateReady();
    const user = auth.currentUser;
    if (!user) throw new Error("Password was reset, but the session could not be restored. Please sign in.");
    resetSessionGuard();
    return { user };
  } catch (error) {
    throw formatPasswordResetError(error);
  }
}

// ───────────────────────── email verification ─────────────────────────

function formatEmailVerificationError(error: unknown): Error {
  if (error instanceof FirebaseError) {
    switch (error.code) {
      case "auth/invalid-action-code":
        return new Error("This verification link is invalid. Sign in and request a new verification email.");
      case "auth/expired-action-code":
        return new Error("This verification link has expired. Sign in and request a new verification email.");
      case "auth/invalid-verification-code":
        return new Error("The verification code is invalid. Request a new verification email.");
      case "auth/operation-not-allowed":
        return new Error("Email verification is not enabled on this project's Firebase settings.");
      case "auth/network-request-failed":
        return new Error("Network problem — check your connection and try again.");
      default:
        return new Error("Could not verify the email. Please request a new verification email.");
    }
  }
  return error instanceof Error ? error : new Error("Could not verify the email. Please request a new verification email.");
}

/**
 * Apply the email-verification code from the emailed link
 * (`/verify-email?oobCode=...`). On success the user's email is marked
 * verified; the session is reloaded so the rest of the app reflects it.
 */
export async function verifyEmailAction(oobCode: string): Promise<{ user: User }> {
  try {
    await applyActionCode(auth, oobCode);
    await auth.authStateReady();
    const user = auth.currentUser;
    if (!user) throw new Error("Email was verified, but the session could not be restored. Please sign in.");
    resetSessionGuard();
    return { user };
  } catch (error) {
    throw formatEmailVerificationError(error);
  }
}

/**
 * Re-send the verification email to the currently signed-in user.
 */
export async function resendEmailVerification(): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error("Sign in first to resend the verification email.");
  try {
    await sendEmailVerification(user);
  } catch (error) {
    throw formatEmailVerificationError(error);
  }
}

/**
 * One-shot Firebase health probe for the auth screen. Returns the diagnosis
 * (including `apiKeyValid`) so the UI can surface an invalid/expired API key
 * proactively, instead of waiting for a failed sign-in attempt to reveal it.
 */
export async function getFirebaseHealth(): Promise<FirebaseDiagnosis | null> {
  return probeFirebaseDiagnosis();
}
