import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ServerCapabilities } from '@sv2-ui/shared';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

import { AUTH_QUERY_KEY } from '../hooks/useAuth.js';

// react-dom decides whether it has a DOM on first import, so globals must exist first.
const dom = new JSDOM('', { url: 'http://localhost/' }).window;
dom.matchMedia = () => ({ matches: false }) as MediaQueryList;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  localStorage: dom.localStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { Settings } = await import('./Settings.js');

async function mountSettings(t: TestContext, capabilities: ServerCapabilities) {
  // Nothing answers, so the page only sees the query data the test sets.
  t.mock.method(globalThis, 'fetch', () => new Promise<Response>(() => {}));
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity }, mutations: { gcTime: Infinity } },
  });
  queryClient.setQueryData(AUTH_QUERY_KEY, {
    passwordSet: true,
    authenticated: true,
    recoveryKeySet: true,
    needsSetup: false,
  });
  const setStatus = (status: unknown) =>
    act(async () => {
      queryClient.setQueryData(['setup-status'], status);
      // React Query tells mounted components about new data from a timer.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
    });
  await setStatus({ capabilities, configured: true, running: true });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
  });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Router hook={memoryLocation({ path: '/settings' }).hook}>
          <Settings />
        </Router>
      </QueryClientProvider>,
    );
  });

  const tabs = () => [...container.querySelectorAll<HTMLElement>('[role="tab"]')];
  return {
    setStatus,
    tabNames: () => tabs().map((tab) => tab.textContent),
    activeTab: () => tabs().find((tab) => tab.dataset.state === 'active')?.textContent,
    async open(name: string) {
      const tab = tabs().find((candidate) => candidate.textContent === name);
      assert.ok(tab, `expected a "${name}" tab`);
      await act(async () => tab.click());
    },
  };
}

const ALL: ServerCapabilities = { lifecycle: true, logs: true, setup: true, settings: true, diagnostics: true };
const NONE: ServerCapabilities = { lifecycle: false, logs: false, setup: false, settings: false, diagnostics: false };

test('a status poll that gets no answer leaves the open tab alone', async (t) => {
  const settings = await mountSettings(t, ALL);
  await settings.open('Logs');
  assert.equal(settings.activeTab(), 'Logs');

  // What useSetupStatus stores when the backend cannot be reached.
  await settings.setStatus(null);
  assert.equal(settings.activeTab(), 'Logs');

  await settings.setStatus({ capabilities: ALL, configured: true, running: true });
  assert.equal(settings.activeTab(), 'Logs');
});

test('the tabs the server cannot serve are not offered', async (t) => {
  const settings = await mountSettings(t, NONE);
  assert.deepEqual(settings.tabNames(), ['Appearance', 'Security', 'Experimental']);
  assert.equal(settings.activeTab(), 'Appearance');
});
