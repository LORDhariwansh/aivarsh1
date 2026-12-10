export const DEFAULT_META_APP_ID =
  import.meta.env.VITE_META_APP_ID?.trim() || '1101283142266396';
export const DEFAULT_META_CONFIG_ID =
  import.meta.env.VITE_META_CONFIG_ID?.trim() || '1827275585242119';
export const DEFAULT_META_GRAPH_API_VERSION =
  import.meta.env.VITE_META_GRAPH_API_VERSION?.trim() || 'v26.0';
export const API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL?.trim() || 'https://api.aivarsh.in'
).replace(/\/+$/, '');

const META_SDK_SCRIPT_ID = 'facebook-jssdk';
const META_SDK_URL = 'https://connect.facebook.net/en_US/sdk.js';
const META_ORIGIN_REGEX = /^https:\/\/([a-z0-9-]+\.)?facebook\.com$/i;
const META_ID_REGEX = /^[0-9]{4,32}$/;

interface FacebookAuthResponse {
  code?: string;
  accessToken?: string;
  userID?: string;
}

interface FacebookLoginStatusResponse {
  status?: string;
  authResponse?: FacebookAuthResponse | null;
}

interface FacebookLoginOptions {
  config_id: string;
  response_type: 'code';
  override_default_response_type: boolean;
  extras: {
    setup: Record<string, never>;
    sessionInfoVersion: '3';
  };
}

interface FacebookSdk {
  init: (config: {
    appId: string;
    autoLogAppEvents?: boolean;
    xfbml?: boolean;
    version: string;
  }) => void;
  login: (
    callback: (response: FacebookLoginStatusResponse) => void,
    options: FacebookLoginOptions
  ) => void;
}

declare global {
  interface Window {
    FB?: FacebookSdk;
    fbAsyncInit?: () => void;
    __aivarshMetaSdkKey?: string;
  }
}

export interface EmbeddedSignupFinishMetadata {
  wabaId?: string;
  phoneNumberId?: string;
  businessPortfolioId?: string;
}

export type EmbeddedSignupWindowEvent =
  | ({
      kind: 'finish';
      rawEvent: string;
    } & EmbeddedSignupFinishMetadata)
  | {
      kind: 'cancel';
      currentStep?: string;
    }
  | {
      kind: 'error';
      errorMessage?: string;
    };

export type EmbeddedSignupLaunchResult =
  | ({
      status: 'authorized';
      code: string;
    } & EmbeddedSignupFinishMetadata)
  | {
      status: 'cancelled';
      reason: string;
      currentStep?: string;
    };

let sdkLoadPromise: Promise<FacebookSdk> | null = null;

function sanitizeMetaId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return META_ID_REGEX.test(trimmed) ? trimmed : undefined;
}

/**
 * Loads the official Meta Facebook JavaScript SDK once and initializes it for Embedded Signup.
 */
export function loadMetaFacebookSdk(
  appId: string = DEFAULT_META_APP_ID,
  graphApiVersion: string = DEFAULT_META_GRAPH_API_VERSION
): Promise<FacebookSdk> {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return Promise.reject(new Error('Meta JavaScript SDK can only be loaded in a browser.'));
  }

  const initKey = `${appId}:${graphApiVersion}`;
  if (window.FB) {
    if (window.__aivarshMetaSdkKey !== initKey) {
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: graphApiVersion,
      });
      window.__aivarshMetaSdkKey = initKey;
    }
    return Promise.resolve(window.FB);
  }

  if (sdkLoadPromise) {
    return sdkLoadPromise;
  }

  sdkLoadPromise = new Promise<FacebookSdk>((resolve, reject) => {
    let settled = false;
    const timeoutId = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      sdkLoadPromise = null;
      reject(
        new Error(
          'Timed out loading the Meta JavaScript SDK. Allow connect.facebook.net in your browser and try again.'
        )
      );
    }, 12_000);

    const completeInit = () => {
      if (settled || !window.FB) return;
      settled = true;
      window.clearTimeout(timeoutId);
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: false,
        version: graphApiVersion,
      });
      window.__aivarshMetaSdkKey = initKey;
      resolve(window.FB);
    };

    window.fbAsyncInit = completeInit;

    const existingScript = document.getElementById(META_SDK_SCRIPT_ID) as HTMLScriptElement | null;
    if (existingScript) {
      if (window.FB) {
        completeInit();
      }
      existingScript.addEventListener('error', () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timeoutId);
        sdkLoadPromise = null;
        reject(new Error('Unable to load Meta SDK script (connect.facebook.net blocked).'));
      });
      return;
    }

    const script = document.createElement('script');
    script.id = META_SDK_SCRIPT_ID;
    script.src = META_SDK_URL;
    script.async = true;
    script.defer = true;
    script.crossOrigin = 'anonymous';
    script.onerror = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeoutId);
      sdkLoadPromise = null;
      reject(
        new Error(
          'Failed to load Meta Facebook SDK. Disable script blockers for connect.facebook.net or use fallback redirect OAuth.'
        )
      );
    };
    document.body.appendChild(script);
  });

  return sdkLoadPromise;
}

/**
 * Parses and validates postMessage notifications emitted by Meta's WhatsApp Embedded Signup popup.
 */
export function parseWhatsAppEmbeddedSignupMessage(
  event: MessageEvent
): EmbeddedSignupWindowEvent | null {
  if (!META_ORIGIN_REGEX.test(event.origin)) {
    return null;
  }

  let parsed: unknown = event.data;
  if (typeof event.data === 'string') {
    try {
      parsed = JSON.parse(event.data);
    } catch {
      return null;
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return null;
  }

  const record = parsed as Record<string, unknown>;
  if (record.type !== 'WA_EMBEDDED_SIGNUP') {
    return null;
  }

  const eventName = typeof record.event === 'string' ? record.event : '';
  const data =
    record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : {};

  if (
    eventName === 'FINISH' ||
    eventName === 'FINISH_ONLY_WABA' ||
    eventName === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
  ) {
    return {
      kind: 'finish',
      rawEvent: eventName,
      wabaId: sanitizeMetaId(data.waba_id),
      phoneNumberId: sanitizeMetaId(data.phone_number_id),
      businessPortfolioId: sanitizeMetaId(data.business_id),
    };
  }

  if (eventName === 'CANCEL') {
    return {
      kind: 'cancel',
      currentStep: typeof data.current_step === 'string' ? data.current_step : undefined,
    };
  }

  if (eventName === 'ERROR') {
    return {
      kind: 'error',
      errorMessage:
        typeof data.error_message === 'string'
          ? data.error_message
          : 'Meta Embedded Signup reported an error.',
    };
  }

  return null;
}

/**
 * Invokes FB.login synchronously in the user click gesture (using preloaded SDK) and
 * correlates both the OAuth authorization code and WA_EMBEDDED_SIGNUP session metadata.
 */
export function launchEmbeddedSignupFlow(options: {
  configId: string;
}): Promise<EmbeddedSignupLaunchResult> {
  const fb = typeof window !== 'undefined' ? window.FB : undefined;
  if (!fb) {
    return Promise.reject(
      new Error('Meta JavaScript SDK is still loading. Please wait a moment and try again.')
    );
  }

  return new Promise<EmbeddedSignupLaunchResult>((resolve, reject) => {
    let finishMetadata: EmbeddedSignupFinishMetadata = {};
    let hasFinishEvent = false;
    let pendingAuthCode: string | undefined;
    let cancelStep: string | undefined;
    let sdkErrorMessage: string | undefined;
    let settled = false;
    let codeWaitTimer: number | undefined;

    const cleanup = () => {
      window.removeEventListener('message', handleWindowMessage);
      if (codeWaitTimer !== undefined) {
        window.clearTimeout(codeWaitTimer);
      }
    };

    const resolveAuthorized = (code: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        status: 'authorized',
        code,
        ...finishMetadata,
      });
    };

    const handleWindowMessage = (event: MessageEvent) => {
      const parsed = parseWhatsAppEmbeddedSignupMessage(event);
      if (!parsed) return;

      if (parsed.kind === 'finish') {
        finishMetadata = {
          wabaId: parsed.wabaId ?? finishMetadata.wabaId,
          phoneNumberId: parsed.phoneNumberId ?? finishMetadata.phoneNumberId,
          businessPortfolioId: parsed.businessPortfolioId ?? finishMetadata.businessPortfolioId,
        };
        hasFinishEvent = true;
        if (pendingAuthCode) {
          resolveAuthorized(pendingAuthCode);
        }
      } else if (parsed.kind === 'cancel') {
        cancelStep = parsed.currentStep;
      } else if (parsed.kind === 'error') {
        sdkErrorMessage = parsed.errorMessage;
      }
    };

    window.addEventListener('message', handleWindowMessage);

    try {
      fb.login(
        (response: FacebookLoginStatusResponse) => {
          const code = response.authResponse?.code?.trim();
          if (code) {
            if (hasFinishEvent) {
              resolveAuthorized(code);
              return;
            }
            pendingAuthCode = code;
            // Wait briefly for Meta WA_EMBEDDED_SIGNUP postMessage which can arrive right after FB.login
            codeWaitTimer = window.setTimeout(() => {
              resolveAuthorized(code);
            }, 1200);
            return;
          }

          settled = true;
          cleanup();
          if (sdkErrorMessage) {
            reject(new Error(sdkErrorMessage));
            return;
          }
          resolve({
            status: 'cancelled',
            reason: cancelStep
              ? `Onboarding was closed during step "${cancelStep}".`
              : 'Facebook Login for Business popup was closed before completing authorization.',
            currentStep: cancelStep,
          });
        },
        {
          config_id: options.configId,
          response_type: 'code',
          override_default_response_type: true,
          extras: {
            setup: {},
            sessionInfoVersion: '3',
          },
        }
      );
    } catch (err) {
      settled = true;
      cleanup();
      reject(
        err instanceof Error
          ? err
          : new Error('Unable to launch Meta Embedded Signup login popup.')
      );
    }
  });
}
