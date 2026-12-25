import { Capacitor } from "@capacitor/core";
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";
import { getApps, initializeApp } from "firebase/app";
import {
  getAuth,
  GoogleAuthProvider,
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type Auth,
  type User,
} from "firebase/auth";

export type AuraAuthUser = {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoUrl: string | null;
  emailVerified: boolean;
};

const firebaseWebConfig = {
  apiKey: "AIzaSyASIRijBrg_nM4WwVH7Oxic2X_NkLT62Qs",
  authDomain: "pro-essence-slxdt.firebaseapp.com",
  projectId: "pro-essence-slxdt",
  appId: "1:357130459814:web:27cb3707e01aee330d3267",
};

let webAuth: Auth | null = null;
let initialWebUserPromise: Promise<User | null> | null = null;

function getWebAuth(): Auth {
  if (!webAuth) {
    const app =
      getApps().find((candidate) => candidate.name === "aura-web-auth") ??
      initializeApp(firebaseWebConfig, "aura-web-auth");
    webAuth = getAuth(app);
  }
  return webAuth;
}

function mapNativeUser(user: {
  uid: string;
  email?: string | null;
  displayName?: string | null;
  photoUrl?: string | null;
  emailVerified?: boolean;
}): AuraAuthUser {
  return {
    uid: user.uid,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    photoUrl: user.photoUrl ?? null,
    emailVerified: user.emailVerified ?? false,
  };
}

function mapWebUser(user: User): AuraAuthUser {
  return {
    uid: user.uid,
    email: user.email,
    displayName: user.displayName,
    photoUrl: user.photoURL,
    emailVerified: user.emailVerified,
  };
}

async function getInitialWebUser(): Promise<User | null> {
  const auth = getWebAuth();
  if (!initialWebUserPromise) {
    initialWebUserPromise = (async () => {
      await getRedirectResult(auth);
      return new Promise<User | null>((resolve) => {
        let unsubscribe = () => {};
        unsubscribe = onAuthStateChanged(
          auth,
          (user) => {
            unsubscribe();
            resolve(user);
          },
          () => {
            unsubscribe();
            resolve(null);
          }
        );
      });
    })().catch((error) => {
      initialWebUserPromise = null;
      throw error;
    });
  }
  return initialWebUserPromise;
}

export async function getAuthenticatedUser(): Promise<AuraAuthUser | null> {
  if (Capacitor.isNativePlatform()) {
    const { user } = await FirebaseAuthentication.getCurrentUser();
    return user ? mapNativeUser(user) : null;
  }
  const user = await getInitialWebUser();
  return user ? mapWebUser(user) : null;
}

export async function signInWithGoogle(): Promise<AuraAuthUser | null> {
  if (Capacitor.isNativePlatform()) {
    const { user } = await FirebaseAuthentication.signInWithGoogle();
    if (!user) {
      throw new Error("Google Sign-In non ha restituito un utente autenticato.");
    }
    return mapNativeUser(user);
  }

  const auth = getWebAuth();
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: "select_account" });
  try {
    const credential = await signInWithPopup(auth, provider);
    return mapWebUser(credential.user);
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String((error as { code?: unknown }).code)
        : "";
    if (
      code === "auth/popup-blocked" ||
      code === "auth/operation-not-supported-in-this-environment"
    ) {
      await signInWithRedirect(auth, provider);
      return null;
    }
    throw error;
  }
}

export async function getFirebaseIdToken(): Promise<string | null> {
  if (Capacitor.isNativePlatform()) {
    const { user } = await FirebaseAuthentication.getCurrentUser();
    if (!user) return null;
    const { token } = await FirebaseAuthentication.getIdToken();
    return token || null;
  }

  const auth = getWebAuth();
  await getInitialWebUser();
  const user = auth.currentUser;
  return user ? user.getIdToken() : null;
}

export async function signOutFromAura(): Promise<void> {
  if (Capacitor.isNativePlatform()) {
    await FirebaseAuthentication.signOut();
    return;
  }
  await signOut(getWebAuth());
  initialWebUserPromise = Promise.resolve(null);
}
