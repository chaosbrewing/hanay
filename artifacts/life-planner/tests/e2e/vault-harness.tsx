// Browser harness for the planner vault: mounts the real usePlannerVault hook with a stubbed sign-in
// (?user=<id>) and a minimal UI that exposes its state. The planner API is mocked by the spec.
import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { usePlannerVault } from '../../src/usePlannerVault';

const starter = () => ({ tasks: [], notes: [], settings: { theme: 'light', accentHex: '#3b765e' } }) as never;

function Harness() {
  const [data, setData] = useState(starter);
  const vault = usePlannerVault(data, setData as never, () => setData(starter()));
  const secret = vault.deviceKey();
  return (
    <main>
      <div data-testid="unlocked">{String(vault.unlocked)}</div>
      <div data-testid="auto-pending">{String(vault.autoPending)}</div>
      <div data-testid="has-device-key">{String(vault.hasDeviceKey)}</div>
      <div data-testid="new-key-notice">{String(vault.newKeyNotice)}</div>
      <div data-testid="sync-status">{vault.syncStatus}</div>
      <div data-testid="error">{vault.passphraseError}</div>
      <div data-testid="device-key">{secret ?? ''}</div>
      <button data-testid="lock" onClick={() => void vault.lockPlanner()}>lock</button>
      <button data-testid="unlock-device" onClick={() => void vault.unlockOnDevice()}>unlock on device</button>
      <button data-testid="edit" onClick={() => setData((d: { tasks: unknown[] }) => ({ ...d, tasks: [...d.tasks, { id: String(Date.now()), title: 'x' }] }) as never)}>edit</button>
      <form onSubmit={vault.unlockPlanner}>
        <input data-testid="passphrase" value={vault.passphrase} onChange={e => vault.setPassphrase(e.target.value)} />
        <input data-testid="passphrase-again" value={vault.passphraseAgain} onChange={e => vault.setPassphraseAgain(e.target.value)} />
        <button data-testid="submit-passphrase" type="submit">submit</button>
      </form>
    </main>
  );
}

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><Harness /></QueryClientProvider>,
);
