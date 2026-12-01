import path from 'path';
import { mergeConfig } from 'vite';
import base from './vite.config';

// Same build as the app, but sign-in is stubbed so the vault hook can run without a Clerk account.
export default mergeConfig(base, {
  resolve: { alias: { '@clerk/react': path.resolve(import.meta.dirname, 'tests/e2e/clerk-stub.ts') } },
});
