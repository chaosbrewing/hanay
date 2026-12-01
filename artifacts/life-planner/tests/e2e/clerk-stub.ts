// Test-only stand-in for '@clerk/react' (aliased in vite.vault.config.ts): the vault harness picks the signed-in user.
export function useAuth() {
  const userId = new URLSearchParams(location.search).get('user') || null;
  return { userId, isSignedIn: !!userId, isLoaded: true, getToken: async () => 'test-token', signOut: async () => {} };
}
