/**
 * Runtime stack mode and monitoring endpoint configuration.
 *
 * By default (`docker`), sv2-ui orchestrates Translator and JDC containers
 * through Docker and reaches their monitoring APIs on `sv2-network` (or
 * localhost in development). Setting `SV2_UI_STACK=external` switches sv2-ui
 * into a Docker-free dashboard against externally supervised services.
 */

import {
  JDC_MONITORING_PORT,
  TRANSLATOR_MONITORING_PORT,
  type SetupMode,
} from '@sv2-ui/shared';

export type StackMode = 'docker' | 'external';

export interface StackConfig {
  stackMode: StackMode;
  translatorMonitoringUrl: string;
  jdcMonitoringUrl: string | null;
  /** In external mode, JD vs No-JD is determined by whether a JDC endpoint is configured. */
  externalSetupMode: SetupMode | null;
}

export class StackConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StackConfigError';
  }
}

export function normalizeMonitoringUrl(raw: string, envName: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new StackConfigError(`${envName} must be a valid http:// or https:// URL.`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StackConfigError(`${envName} must use http:// or https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new StackConfigError(`${envName} must not include embedded credentials.`);
  }
  if (parsed.search || parsed.hash) {
    throw new StackConfigError(`${envName} must not include a query string or fragment.`);
  }
  if (trimmed.includes('..')) {
    throw new StackConfigError(`${envName} must not contain relative path segments.`);
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  if (/\/api(\/v\d+)?$/i.test(normalizedPath)) {
    throw new StackConfigError(
      `${envName} must be a base URL without a trailing /api or /api/v1 path.`,
    );
  }
  return `${parsed.origin}${normalizedPath}`;
}

/**
 * Build an upstream monitoring URL while guaranteeing the request path cannot
 * escape `<baseUrl>/api/` via `..` traversal or percent-encoded dot segments.
 */
export function buildMonitoringProxyUrl(baseUrl: string, reqUrl: string): string | null {
  if (!reqUrl.startsWith('/') || reqUrl.startsWith('//') || reqUrl.includes('\\')) {
    return null;
  }

  // Inspect the raw path before WHATWG URL normalization collapses `..` or `%2e%2e`.
  const queryStart = reqUrl.indexOf('?');
  const hashStart = reqUrl.indexOf('#');
  if (hashStart !== -1) {
    return null;
  }
  const rawPath = queryStart === -1 ? reqUrl : reqUrl.slice(0, queryStart);
  const rawSearch = queryStart === -1 ? '' : reqUrl.slice(queryStart);

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return null;
  }

  if (decodedPath.includes('\\')) {
    return null;
  }

  const rawSegments = rawPath.split('/');
  const decodedSegments = decodedPath.split('/');
  if (
    rawSegments.some((seg) => seg === '..' || seg === '.') ||
    decodedSegments.some((seg) => seg === '..' || seg === '.')
  ) {
    return null;
  }

  const base = new URL(`${baseUrl}/api/`);
  let resolved: URL;
  try {
    resolved = new URL(`${baseUrl}/api${rawPath}${rawSearch}`);
  } catch {
    return null;
  }
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
    return null;
  }

  return resolved.toString();
}

function defaultContainerUrl(containerName: string, port: number, nodeEnv: string | undefined): string {
  return nodeEnv === 'production'
    ? `http://${containerName}:${port}`
    : `http://localhost:${port}`;
}

export function resolveStackConfig(env: NodeJS.ProcessEnv = process.env): StackConfig {
  const rawMode = env.SV2_UI_STACK?.trim().toLowerCase();
  let stackMode: StackMode;
  if (!rawMode || rawMode === 'docker') {
    stackMode = 'docker';
  } else if (rawMode === 'external') {
    stackMode = 'external';
  } else {
    throw new StackConfigError(
      `Invalid SV2_UI_STACK="${env.SV2_UI_STACK}". Expected "docker" or "external".`,
    );
  }

  const rawTranslator = env.TRANSLATOR_MONITORING_URL?.trim();
  const rawJdc = env.JDC_MONITORING_URL?.trim();

  if (stackMode === 'external') {
    if (!rawTranslator) {
      throw new StackConfigError(
        'SV2_UI_STACK=external requires TRANSLATOR_MONITORING_URL to be set.',
      );
    }

    const translatorMonitoringUrl = normalizeMonitoringUrl(rawTranslator, 'TRANSLATOR_MONITORING_URL');
    const jdcMonitoringUrl = rawJdc
      ? normalizeMonitoringUrl(rawJdc, 'JDC_MONITORING_URL')
      : null;

    return {
      stackMode,
      translatorMonitoringUrl,
      jdcMonitoringUrl,
      externalSetupMode: jdcMonitoringUrl ? 'jd' : 'no-jd',
    };
  }

  return {
    stackMode,
    translatorMonitoringUrl: rawTranslator
      ? normalizeMonitoringUrl(rawTranslator, 'TRANSLATOR_MONITORING_URL')
      : defaultContainerUrl('sv2-translator', TRANSLATOR_MONITORING_PORT, env.NODE_ENV),
    jdcMonitoringUrl: rawJdc
      ? normalizeMonitoringUrl(rawJdc, 'JDC_MONITORING_URL')
      : defaultContainerUrl('sv2-jdc', JDC_MONITORING_PORT, env.NODE_ENV),
    externalSetupMode: null,
  };
}
