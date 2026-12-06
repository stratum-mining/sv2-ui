/**
 * Runtime stack configuration and monitoring endpoint resolution.
 *
 * By default (`docker`), sv2-ui orchestrates Translator and JDC containers
 * through Docker and reaches their monitoring APIs on `sv2-network` (or
 * localhost in development). Setting `SV2_UI_STACK=external` turns Docker off
 * and runs sv2-ui as a monitoring dashboard against externally supervised
 * services, reporting its reduced feature set via `capabilities`.
 */

import {
  JDC_MONITORING_PORT,
  TRANSLATOR_MONITORING_PORT,
  type ServerCapabilities,
} from '@sv2-ui/shared';

export const DOCKER_CAPABILITIES: ServerCapabilities = {
  lifecycle: true,
  logs: true,
  setup: true,
  settings: true,
  diagnostics: true,
};

export const EXTERNAL_CAPABILITIES: ServerCapabilities = {
  lifecycle: false,
  logs: false,
  setup: false,
  settings: false,
  diagnostics: false,
};

export interface StackConfig {
  docker: boolean;
  capabilities: ServerCapabilities;
  translatorMonitoringUrl: string;
  /** Null when Docker is off and no JDC address was given. */
  jdcMonitoringUrl: string | null;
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
  // Every read appends `/api/v1/...` to this address. One that already holds
  // an `api` segment, such as `.../api/v1/health`, would be read at
  // `.../api/v1/health/api/v1/state`, which no monitoring API serves.
  if (normalizedPath.split('/').some((segment) => segment.toLowerCase() === 'api')) {
    throw new StackConfigError(
      `${envName} must be the address of the monitoring API without any /api path.`,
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
  let docker: boolean;
  if (!rawMode || rawMode === 'docker') {
    docker = true;
  } else if (rawMode === 'external') {
    docker = false;
  } else {
    throw new StackConfigError(
      `Invalid SV2_UI_STACK="${env.SV2_UI_STACK}". Expected "docker" or "external".`,
    );
  }

  const hasTranslatorVar = env.TRANSLATOR_MONITORING_URL !== undefined;
  const hasJdcVar = env.JDC_MONITORING_URL !== undefined;

  if (docker) {
    // Monitoring URL variables are accepted only when Docker is off: in Docker
    // mode sv2-ui owns the containers on :9092/:9091, so setting these catches
    // a missing SV2_UI_STACK=external instead of reading from another stack.
    if (hasTranslatorVar || hasJdcVar) {
      throw new StackConfigError(
        'TRANSLATOR_MONITORING_URL and JDC_MONITORING_URL require SV2_UI_STACK=external.',
      );
    }

    return {
      docker: true,
      capabilities: { ...DOCKER_CAPABILITIES },
      translatorMonitoringUrl: defaultContainerUrl('sv2-translator', TRANSLATOR_MONITORING_PORT, env.NODE_ENV),
      jdcMonitoringUrl: defaultContainerUrl('sv2-jdc', JDC_MONITORING_PORT, env.NODE_ENV),
    };
  }

  const rawTranslator = env.TRANSLATOR_MONITORING_URL?.trim();
  if (!rawTranslator) {
    throw new StackConfigError(
      'SV2_UI_STACK=external requires TRANSLATOR_MONITORING_URL to be set.',
    );
  }
  if (hasJdcVar && !env.JDC_MONITORING_URL!.trim()) {
    throw new StackConfigError(
      'JDC_MONITORING_URL is set but empty; unset it for Translator-only stacks.',
    );
  }

  const translatorMonitoringUrl = normalizeMonitoringUrl(rawTranslator, 'TRANSLATOR_MONITORING_URL');
  const jdcMonitoringUrl = hasJdcVar
    ? normalizeMonitoringUrl(env.JDC_MONITORING_URL!, 'JDC_MONITORING_URL')
    : null;

  return {
    docker: false,
    capabilities: { ...EXTERNAL_CAPABILITIES },
    translatorMonitoringUrl,
    jdcMonitoringUrl,
  };
}
