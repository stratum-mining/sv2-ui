import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Router } from 'wouter';
import { memoryLocation } from 'wouter/memory-location';

import { AUTH_QUERY_KEY } from '../../hooks/useAuth.js';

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
const { Shell } = await import('./Shell.js');

test('preserves navbar logo and action button DOM nodes across Shell re-renders', async (t) => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity }, mutations: { gcTime: Infinity } },
  });
  queryClient.setQueryData(AUTH_QUERY_KEY, {
    passwordSet: true,
    authenticated: true,
    recoveryKeySet: true,
    needsSetup: false,
  });
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    container.remove();
  });

  const routerHook = memoryLocation({ path: '/' }).hook;
  const render = (uptime: number) =>
    act(async () => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <Router hook={routerHook}>
            <Shell connectionStatus="connected" uptime={uptime}>
              <div>uptime {uptime}</div>
            </Shell>
          </Router>
        </QueryClientProvider>,
      );
    });

  await render(120);
  const selectors = [
    'header img[alt="Stratum V2"]',
    'header button[aria-label="Toggle theme"]',
    'header button[aria-label="Log out"]',
  ];
  const before = selectors.map((sel) => {
    const el = container.querySelector(sel);
    assert.ok(el, `expected ${sel}`);
    return el;
  });

  await render(125);
  selectors.forEach((sel, i) => {
    // Compare by reference via assert.ok so a failure does not ask node:assert
    // to inspect and diff two jsdom Element graphs.
    assert.ok(container.querySelector(sel) === before[i], `${sel} must stay mounted across re-renders`);
  });
});
