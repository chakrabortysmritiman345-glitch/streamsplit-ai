import { getApps, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  getAuth,
  inMemoryPersistence,
  sendEmailVerification,
  sendPasswordResetEmail,
  setPersistence,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile,
  type Auth,
} from 'firebase/auth';
import firebaseConfig from '../../firebase-applet-config.json';

let cachedApp: FirebaseApp | null = null;
let cachedAuth: Auth | null = null;

export function isFirebaseClientConfigured(): boolean {
  return Boolean(firebaseConfig?.projectId && firebaseConfig?.apiKey && firebaseConfig?.authDomain);
}

async function getFirebaseClientAuth(): Promise<Auth> {
  if (!isFirebaseClientConfigured()) {
    throw new Error('Firebase client configuration is missing.');
  }
  if (!cachedApp) {
    const existing = getApps();
    cachedApp = existing.length > 0 ? existing[0] : initializeApp(firebaseConfig);
  }
  if (!cachedAuth) {
    cachedAuth = getAuth(cachedApp);
    // Keep Firebase client SDK tokens in memory only; persistent browser sessions
    // are maintained strictly via StreamSplit server-managed HttpOnly cookies.
    await setPersistence(cachedAuth, inMemoryPersistence);
  }
  return cachedAuth;
}

export async function signInWithFirebaseGoogle(): Promise<{
  idToken: string;
  email: string;
  displayName: string;
  emailVerified: boolean;
}> {
  const auth = await getFirebaseClientAuth();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  const cred = await signInWithPopup(auth, provider);
  const idToken = await cred.user.getIdToken(true);
  return {
    idToken,
    email: cred.user.email || '',
    displayName: cred.user.displayName || cred.user.email?.split('@')[0] || 'Workspace User',
    emailVerified: cred.user.emailVerified,
  };
}

export async function signInWithFirebaseEmail(
  email: string,
  password: string
): Promise<{ idToken: string; email: string; emailVerified: boolean }> {
  const auth = await getFirebaseClientAuth();
  const cred = await signInWithEmailAndPassword(auth, email, password);
  const idToken = await cred.user.getIdToken(true);
  return {
    idToken,
    email: cred.user.email || email,
    emailVerified: cred.user.emailVerified,
  };
}

export async function registerWithFirebaseEmail(
  email: string,
  password: string,
  displayName: string
): Promise<{ idToken: string; email: string; emailVerified: boolean }> {
  const auth = await getFirebaseClientAuth();
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  if (displayName.trim()) {
    await updateProfile(cred.user, { displayName: displayName.trim() });
  }
  try {
    await sendEmailVerification(cred.user);
  } catch {
    // Email verification send is best-effort if provider SMTP is not configured
  }
  const idToken = await cred.user.getIdToken(true);
  return {
    idToken,
    email: cred.user.email || email,
    emailVerified: cred.user.emailVerified,
  };
}

export async function sendFirebasePasswordReset(email: string): Promise<void> {
  const auth = await getFirebaseClientAuth();
  await sendPasswordResetEmail(auth, email);
}

export async function signOutFirebaseClient(): Promise<void> {
  if (!cachedAuth) return;
  try {
    await signOut(cachedAuth);
  } catch {
    // Ignore client sign-out errors
  }
}
