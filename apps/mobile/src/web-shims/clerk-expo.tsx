import { useMemo, type ReactNode } from "react";
import { View } from "react-native";

export type UserProfileCustomPage = Record<string, unknown>;

export function ClerkProvider(props: { children: ReactNode }) {
  return props.children;
}

export function useAuth(_options?: unknown) {
  return useMemo(
    () => ({
      isLoaded: true,
      isSignedIn: false,
      userId: null as string | null,
      sessionId: null as string | null,
      orgId: null as string | null,
      getToken: async () => null as string | null,
      signOut: async () => {},
    }),
    [],
  );
}

export function useUser() {
  return useMemo(
    () => ({
      isLoaded: true,
      isSignedIn: false,
      user: null,
    }),
    [],
  );
}

export function getClerkInstance(_options?: unknown) {
  return {
    loaded: true,
    session: null,
    user: null,
    addListener: () => () => {},
    signOut: async () => {},
  };
}

export function AuthView() {
  return <View />;
}

export function UserProfileView() {
  return <View />;
}

export const resourceCache = {};
export const tokenCache = {
  getToken: async () => null,
  saveToken: async () => {},
  clearToken: async () => {},
};
