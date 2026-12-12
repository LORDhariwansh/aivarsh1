export const DEFAULT_META_APP_ID =
  import.meta.env?.VITE_META_APP_ID?.trim() || '1101283142266396';
export const DEFAULT_META_CONFIG_ID =
  import.meta.env?.VITE_META_CONFIG_ID?.trim() || '1827275585242119';
export const DEFAULT_META_GRAPH_API_VERSION =
  import.meta.env?.VITE_META_GRAPH_API_VERSION?.trim() || 'v26.0';
export const API_BASE_URL = (
  import.meta.env?.VITE_API_BASE_URL?.trim() || 'https://api.aivarsh.in'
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

export type EmbeddedSignupFeatureMode =
  | 'coexistence_v5'
  | 'coexistence_v4'
  | 'standard_v5'
  | 'standard_v4'
  | 'cloud_api_only_v5';

export type EmbeddedSignupRequestedMode = 'coexistence' | 'standard';
export type EmbeddedSignupVersion = 'v5' | 'v4';

export type EmbeddedSignupExtras =
  | {
      version: 'v5';
      setup?: Record<string, unknown>;
      features?: Array<{
        name: 'whatsapp_business_app_onboarding';
        enabled: boolean;
      }>;
    }
  | {
      version: 'v4';
      featureType?: 'whatsapp_business_app_onboarding';
      sessionInfoVersion: '3';
      setup?: Record<string, unknown>;
    };

export function resolveFeatureModeMeta(featureMode: EmbeddedSignupFeatureMode = 'coexistence_v5'): {
  requestedMode: EmbeddedSignupRequestedMode;
  sdkVersion: EmbeddedSignupVersion;
} {
  switch (featureMode) {
    case 'coexistence_v4':
      return { requestedMode: 'coexistence', sdkVersion: 'v4' };
    case 'standard_v4':
      return { requestedMode: 'standard', sdkVersion: 'v4' };
    case 'standard_v5':
    case 'cloud_api_only_v5':
      return { requestedMode: 'standard', sdkVersion: 'v5' };
    case 'coexistence_v5':
    default:
      return { requestedMode: 'coexistence', sdkVersion: 'v5' };
  }
}

export function buildEmbeddedSignupExtras(
  featureMode: EmbeddedSignupFeatureMode = 'coexistence_v5'
): EmbeddedSignupExtras {
  switch (featureMode) {
    case 'coexistence_v4':
      return {
        version: 'v4',
        featureType: 'whatsapp_business_app_onboarding',
        sessionInfoVersion: '3',
        setup: {},
      };
    case 'standard_v4':
      return {
        version: 'v4',
        sessionInfoVersion: '3',
        setup: {},
      };
    case 'standard_v5':
    case 'cloud_api_only_v5':
      return {
        version: 'v5',
        setup: {},
        features: [{ name: 'whatsapp_business_app_onboarding', enabled: false }],
      };
    case 'coexistence_v5':
    default:
      return {
        version: 'v5',
        setup: {},
      };
  }
}

interface FacebookLoginOptions {
  config_id: string;
  response_type: 'code';
  override_default_response_type: boolean;
  extras: EmbeddedSignupExtras;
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

export type EmbeddedSignupFinishEventName =
  | 'FINISH'
  | 'FINISH_ONLY_WABA'
  | 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING';

export interface EmbeddedSignupFinishMetadata {
  onboardingEvent?: EmbeddedSignupFinishEventName | string;
  wabaId?: string;
  messagingAccountIds?: string[];
  phoneNumberId?: string;
  businessPortfolioId?: string;
  isOnBizApp?: boolean;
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
      requestedMode: EmbeddedSignupRequestedMode;
      sdkVersion: EmbeddedSignupVersion;
      configId: string;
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

function sanitizeMetaIdList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    const clean = sanitizeMetaId(item);
    if (clean && !ids.includes(clean)) {
      ids.push(clean);
    }
  }
  return ids;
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
 * Parses and validates postMessage notifications emitted by Meta's WhatsApp Embedded Signup v4/v5 popup.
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
  const wrapperType = typeof record.type === 'string' ? record.type : '';
  const eventName =
    wrapperType === 'WA_EMBEDDED_SIGNUP'
      ? typeof record.event === 'string'
        ? record.event
        : ''
      : wrapperType;

  if (
    wrapperType !== 'WA_EMBEDDED_SIGNUP' &&
    wrapperType !== 'FINISH' &&
    wrapperType !== 'FINISH_ONLY_WABA' &&
    wrapperType !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' &&
    wrapperType !== 'CANCEL' &&
    wrapperType !== 'ERROR'
  ) {
    return null;
  }

  const data =
    record.data && typeof record.data === 'object' && !Array.isArray(record.data)
      ? (record.data as Record<string, unknown>)
      : {};

  if (
    eventName === 'FINISH' ||
    eventName === 'FINISH_ONLY_WABA' ||
    eventName === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
  ) {
    const messagingAccountIds = [
      ...sanitizeMetaIdList(data.messaging_account_ids),
      ...sanitizeMetaIdList(data.primary_waac_ids),
    ].filter((id, idx, arr) => arr.indexOf(id) === idx);

    const wabaId = sanitizeMetaId(data.waba_id) ?? messagingAccountIds[0];
    const isOnBizApp =
      typeof data.is_on_biz_app === 'boolean'
        ? data.is_on_biz_app
        : eventName === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'
        ? true
        : undefined;

    return {
      kind: 'finish',
      rawEvent: eventName,
      onboardingEvent: eventName,
      wabaId,
      ...(messagingAccountIds.length > 0 ? { messagingAccountIds } : {}),
      phoneNumberId: sanitizeMetaId(data.phone_number_id),
      businessPortfolioId: sanitizeMetaId(data.business_id),
      ...(isOnBizApp !== undefined ? { isOnBizApp } : {}),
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
 * Invokes FB.login synchronously in the user click gesture using Embedded Signup v4 or v5 extras
 * and correlates both the OAuth code and WA_EMBEDDED_SIGNUP session metadata.
 */
export function launchEmbeddedSignupFlow(options: {
  configId: string;
  featureMode?: EmbeddedSignupFeatureMode;
  onPhaseChange?: (
    phase: 'waiting_for_qr_pairing' | 'completing_onboarding',
    info?: { currentStep?: string; onboardingEvent?: string }
  ) => void;
  signal?: AbortSignal;
}): Promise<EmbeddedSignupLaunchResult> {
  const fb = typeof window !== 'undefined' ? window.FB : undefined;
  if (!fb) {
    return Promise.reject(
      new Error('Meta JavaScript SDK is still loading. Please wait a moment and try again.')
    );
  }

  const featureMode = options.featureMode ?? 'coexistence_v5';
  const { requestedMode, sdkVersion } = resolveFeatureModeMeta(featureMode);
  const extras = buildEmbeddedSignupExtras(featureMode);

  return new Promise<EmbeddedSignupLaunchResult>((resolve, reject) => {
    let finishMetadata: EmbeddedSignupFinishMetadata = {};
    let hasFinishEvent = false;
    let pendingAuthCode: string | undefined;
    let cancelStep: string | undefined;
    let sdkErrorMessage: string | undefined;
    let settled = false;
    let codeWaitTimer: number | undefined;

    const handleAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        status: 'cancelled',
        reason: 'Onboarding cancelled in AI VARSH before completing Meta setup.',
      });
    };

    const cleanup = () => {
      window.removeEventListener('message', handleWindowMessage);
      if (options.signal) {
        options.signal.removeEventListener('abort', handleAbort);
      }
      if (codeWaitTimer !== undefined) {
        window.clearTimeout(codeWaitTimer);
      }
    };

    if (options.signal) {
      if (options.signal.aborted) {
        handleAbort();
        return;
      }
      options.signal.addEventListener('abort', handleAbort, { once: true });
    }

    const resolveAuthorized = (code: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        status: 'authorized',
        code,
        requestedMode,
        sdkVersion,
        configId: options.configId,
        ...finishMetadata,
      });
    };

    const handleWindowMessage = (event: MessageEvent) => {
      const parsed = parseWhatsAppEmbeddedSignupMessage(event);
      if (!parsed) return;

      if (parsed.kind === 'finish') {
        finishMetadata = {
          onboardingEvent: parsed.onboardingEvent ?? finishMetadata.onboardingEvent,
          wabaId: parsed.wabaId ?? finishMetadata.wabaId,
          messagingAccountIds: parsed.messagingAccountIds ?? finishMetadata.messagingAccountIds,
          phoneNumberId: parsed.phoneNumberId ?? finishMetadata.phoneNumberId,
          businessPortfolioId: parsed.businessPortfolioId ?? finishMetadata.businessPortfolioId,
          isOnBizApp: parsed.isOnBizApp ?? finishMetadata.isOnBizApp,
        };
        hasFinishEvent = true;
        options.onPhaseChange?.('completing_onboarding', {
          onboardingEvent: parsed.onboardingEvent,
        });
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
    if (requestedMode === 'coexistence') {
      options.onPhaseChange?.('waiting_for_qr_pairing');
    }

    try {
      fb.login(
        (response: FacebookLoginStatusResponse) => {
          const code = response.authResponse?.code?.trim();
          if (code) {
            options.onPhaseChange?.('completing_onboarding');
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
          extras,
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
