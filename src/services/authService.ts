import { Capacitor } from "@capacitor/core";
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";

export type AuraAuthUser = {
  uid: string;
  email: string | null;
  displayName: string | null;
  photoUrl: string | null;
  emailVerified: boolean;
};

function requireNativeAuth(): void {
  if (!Capacitor.isNativePlatform()) {
    throw new Error(
      "L'accesso Google è disponibile nell'app AURA AI installata su Android. L'accesso web sarà configurato separatamente."
    );
  }
}

export async function getAuthenticatedUser(): Promise<AuraAuthUser | null> {
  requireNativeAuth();
  const { user } = await FirebaseAuthentication.getCurrentUser();
  if (!user) return null;
  return {
    uid: user.uid,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    photoUrl: user.photoUrl ?? null,
    emailVerified: user.emailVerified ?? false,
  };
}

export async function signInWithGoogle(): Promise<AuraAuthUser> {
  requireNativeAuth();
  const { user } = await FirebaseAuthentication.signInWithGoogle();
  if (!user) {
    throw new Error("Google Sign-In non ha restituito un utente autenticato.");
  }
  return {
    uid: user.uid,
    email: user.email ?? null,
    displayName: user.displayName ?? null,
    photoUrl: user.photoUrl ?? null,
    emailVerified: user.emailVerified ?? false,
  };
}

export async function getFirebaseIdToken(): Promise<string | null> {
  requireNativeAuth();
  const { user } = await FirebaseAuthentication.getCurrentUser();
  if (!user) return null;
  const { token } = await FirebaseAuthentication.getIdToken();
  return token || null;
}

export async function signOutFromAura(): Promise<void> {
  requireNativeAuth();
  await FirebaseAuthentication.signOut();
}
