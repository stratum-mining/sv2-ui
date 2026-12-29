import type { SetupData } from './types.js';

export const BITCOIN_PROBE_IMAGE = 'node:24-alpine';

export const SV2_APP_IMAGES = {
  // Pinned to the sv2-apps v0.10.0 release tags and their multi-arch index digests.
  translatorNoJd: 'stratumv2/translator_sv2:v0.10.0@sha256:f3e45117e2e21da4aa6c9891577988ae39ca192f656bf3ef50d28ecbdca4f4c4',
  jd: {
    jdc: 'stratumv2/jd_client_sv2:v0.10.0@sha256:20538a7a33e21b8676d8cacfd0275f893c4d6096471316accb82783875be56d5',
    translator: 'stratumv2/translator_sv2:v0.10.0@sha256:f3e45117e2e21da4aa6c9891577988ae39ca192f656bf3ef50d28ecbdca4f4c4',
  },
} as const satisfies {
  translatorNoJd: string;
  jd: { jdc: string; translator: string };
};

export type SetupImageSelection =
  | {
      mode: 'no-jd';
      translator: string;
    }
  | {
      mode: 'jd';
      jdc: string;
      translator: string;
    };

export function getImageSelectionForSetup(data: SetupData): SetupImageSelection {
  if (data.mode === 'no-jd') {
    return {
      mode: 'no-jd',
      translator: SV2_APP_IMAGES.translatorNoJd,
    };
  }

  if (data.mode === 'jd') {
    return {
      mode: 'jd',
      jdc: SV2_APP_IMAGES.jd.jdc,
      translator: SV2_APP_IMAGES.jd.translator,
    };
  }

  throw new Error('Setup mode is required before selecting sv2-apps images.');
}

/**
 * Returns the tag of an image reference from this file, dropping the
 * repository and any `@sha256:` digest: `stratumv2/translator_sv2:v0.9.2@sha256:…`
 * gives `v0.9.2`. Every reference here names its tag, on `main` as well as on
 * release branches.
 */
export function getImageTag(image: string): string {
  const withoutDigest = image.split('@', 1)[0];
  return withoutDigest.slice(withoutDigest.lastIndexOf(':') + 1);
}

/**
 * The distinct tags of the selected sv2-apps images. A release pins every
 * image to the same sv2-apps release, so this normally holds one entry.
 */
export function getSv2AppsVersions(): string[] {
  const images = [SV2_APP_IMAGES.translatorNoJd, SV2_APP_IMAGES.jd.jdc, SV2_APP_IMAGES.jd.translator];
  return [...new Set(images.map(getImageTag))];
}
