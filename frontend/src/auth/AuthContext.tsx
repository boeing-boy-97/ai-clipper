import { createContext, useContext } from "react";

/**
 * Auth state exposed to the router without pulling Firebase into the initial
 * bundle. The router only needs `{ email, loading, setEmail }` to decide
 * redirects and route guards. The values themselves are produced by a
 * lazily-loaded provider (see `LazyAuthProvider`), so the public landing and
 * login pages can paint immediately without waiting for the Firebase chunk to
 * download and execute — this is what keeps first paint fast (no NO_FCP) even
 * when the Firebase SDK is large and the network is throttled.
 */
export type AuthValue = {
  email: string | null;
  loading: boolean;
  setEmail: (email: string | null) => void;
};

const DEFAULT_VALUE: AuthValue = {
  email: null,
  loading: true,
  setEmail: () => {},
};

export const AuthContext = createContext<AuthValue>(DEFAULT_VALUE);

export function useAuthContext(): AuthValue {
  return useContext(AuthContext);
}

export { DEFAULT_VALUE as DEFAULT_AUTH_VALUE };
