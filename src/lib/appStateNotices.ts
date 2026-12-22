import type { MiningAppState, MiningAppStates } from '@sv2-ui/shared';

export interface AppStateNotice {
  app: 'translator' | 'jdc';
  variant: 'warning' | 'destructive';
  title: string;
  detail: string;
}

/** Each reason sv2-apps defines, with what it means for the operator. */
const REASONS: Record<string, { variant: AppStateNotice['variant']; title: string; fallback: string }> = {
  starting: {
    variant: 'warning',
    title: 'is starting',
    fallback: 'It is connecting, or waiting for its first block template.',
  },
  not_configured: {
    variant: 'warning',
    title: 'is not set up yet',
    fallback: 'A setting it cannot mine without is missing.',
  },
  template_provider_unreachable: {
    variant: 'destructive',
    title: 'cannot reach its Template Provider',
    fallback: 'The connection to the Bitcoin node could not be made, or was lost.',
  },
  no_server_available: {
    variant: 'destructive',
    title: 'has no server it can mine on',
    fallback: 'None of the configured servers can be used for now.',
  },
  listener_failed: {
    variant: 'destructive',
    title: 'cannot open its port for miners',
    fallback: 'The address it accepts miners on cannot be opened.',
  },
  internal_error: {
    variant: 'destructive',
    title: 'stopped mining on an error',
    fallback: 'It starts mining again by itself.',
  },
};

function describe(app: AppStateNotice['app'], state: MiningAppState): AppStateNotice | null {
  const name = app === 'translator' ? 'The Translator' : 'JD Client';
  switch (state.kind) {
    case 'ready':
      return null;
    case 'unreachable':
      return {
        app,
        variant: 'destructive',
        title: `${name} does not answer`,
        detail: 'SV2 UI cannot read its monitoring API. Check that it is running, and that the address SV2 UI was given for it is right.',
      };
    case 'unsupported':
      return {
        app,
        variant: 'destructive',
        title: `${name} is too old for SV2 UI`,
        detail: 'It does not say whether it is mining. Update it to sv2-apps v0.10.0 or newer.',
      };
    case 'not-ready': {
      // sv2-apps adds reasons over time, so one that is not in the list has
      // to be shown too: the application's own words say what it is.
      const known = state.reason === null ? undefined : REASONS[state.reason];
      return {
        app,
        variant: known?.variant ?? 'destructive',
        title: `${name} ${known?.title ?? 'is not mining'}`,
        detail: state.message ?? known?.fallback ??
          (state.reason === null ? 'It gave no reason.' : `Reason given: ${state.reason}.`),
      };
    }
  }
}

/**
 * What to tell the operator about applications that sv2-ui does not run and
 * that are not mining.
 *
 * JDC is only mentioned while nothing is mining: a host can run a JDC that
 * nobody uses, and that one is not a problem while the Translator mines on a
 * pool.
 */
export function describeAppStates(appStates: MiningAppStates | null, isRunning: boolean): AppStateNotice[] {
  if (!appStates) return [];
  const notices = [describe('translator', appStates.translator)];
  if (!isRunning && appStates.jdc) notices.push(describe('jdc', appStates.jdc));
  return notices.filter((notice): notice is AppStateNotice => notice !== null);
}
