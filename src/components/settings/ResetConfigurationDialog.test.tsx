import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';

// react-dom decides whether it has a DOM when it is first imported, so the
// globals have to exist before it loads: hence the dynamic imports below.
const dom = new JSDOM('', { url: 'http://localhost/' }).window;
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { act } = await import('react');
const { createRoot } = await import('react-dom/client');
const { ResetConfigurationDialog } = await import('./ResetConfigurationDialog.js');

type RecordedRequest = { url: string; method?: string; body?: string; contentType: string | null };

async function mountDialog(
  t: TestContext,
  respond: () => Response,
  calls: { reset: number; close: number },
  requests: RecordedRequest[],
  credentialManagedExternally = false,
) {
  t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      url: String(input),
      method: init?.method,
      body: typeof init?.body === 'string' ? init.body : undefined,
      contentType: headers.get('content-type'),
    });
    return respond();
  });

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(() => {
    act(() => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(
      <ResetConfigurationDialog
        title="Reset configuration?"
        description="This deletes the saved setup."
        confirmLabel="Reset configuration"
        credentialManagedExternally={credentialManagedExternally}
        onClose={() => {
          calls.close += 1;
        }}
        onReset={() => {
          calls.reset += 1;
        }}
      />,
    );
  });

  const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));
  const field = () => {
    const input = container.querySelector<HTMLInputElement>('#reset-secret');
    assert.ok(input, 'expected a #reset-secret field');
    return input;
  };
  const button = (label: string) => {
    const found = [...container.querySelectorAll('button')].find((b) => b.textContent === label);
    assert.ok(found, `expected a "${label}" button`);
    return found;
  };

  return {
    text: () => container.textContent ?? '',
    field,
    button,
    async fill(value: string) {
      const input = field();
      await act(async () => {
        Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value')!.set!.call(input, value);
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
      });
    },
    async click(label: string) {
      await act(async () => button(label).click());
      await settle();
    },
  };
}

test('asks for the current password and resets with it', async (t) => {
  const calls = { reset: 0, close: 0 };
  const requests: RecordedRequest[] = [];
  const dialog = await mountDialog(t, () => Response.json({ success: true }), calls, requests);

  assert.match(dialog.text(), /Current password/);
  assert.equal(dialog.button('Reset configuration').disabled, true);

  await dialog.fill('sup3rsecret');
  assert.equal(dialog.button('Reset configuration').disabled, false);
  await dialog.click('Reset configuration');

  assert.equal(calls.reset, 1);
  assert.equal(calls.close, 0);
  assert.deepEqual(requests, [{
    url: '/api/reset',
    method: 'POST',
    body: JSON.stringify({ currentPassword: 'sup3rsecret' }),
    contentType: 'application/json',
  }]);
});

test('can confirm with the recovery key and shows a refused secret', async (t) => {
  const calls = { reset: 0, close: 0 };
  const requests: RecordedRequest[] = [];
  const dialog = await mountDialog(
    t,
    () => Response.json({ error: 'Current password or recovery key is incorrect.' }, { status: 401 }),
    calls,
    requests,
  );

  await dialog.fill('typed-password');
  await dialog.click('Use recovery key instead');
  assert.match(dialog.text(), /Recovery key/);
  assert.equal(dialog.field().value, '');

  await dialog.fill('typed-recovery-key');
  await dialog.click('Reset configuration');

  assert.equal(calls.reset, 0);
  assert.deepEqual(requests, [{
    url: '/api/reset',
    method: 'POST',
    body: JSON.stringify({ recoveryKey: 'typed-recovery-key' }),
    contentType: 'application/json',
  }]);
  assert.match(dialog.text(), /Current password or recovery key is incorrect\./);
});

test('does not offer a recovery key when the host manages the password', async (t) => {
  const calls = { reset: 0, close: 0 };
  const dialog = await mountDialog(t, () => Response.json({ success: true }), calls, [], true);

  assert.match(dialog.text(), /Current password/);
  assert.doesNotMatch(dialog.text(), /recovery key/i);
});
