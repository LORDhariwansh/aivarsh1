import {
  ConfigError,
  getMetaOAuthConfig,
  type EnvSource,
  type MetaOAuthConfig,
} from '../../../lib/config.js';
import {
  applyRateLimit,
  errorResponse,
  initRequestContext,
  jsonResponse,
  methodNotAllowedResponse,
  type ResponseContext,
} from '../../../lib/http.js';
import {
  discoverWabaIdFromToken,
  exchangeOAuthCodeForToken,
  fetchPhoneNumberStatus,
  fetchWabaDetails,
  fetchWabaPhoneNumbers,
  MetaOAuthExchangeError,
  revokeMetaTokenPermissions,
  subscribeAppToWaba,
  triggerSmbAppDataSync,
  unsubscribeAppFromWaba,
  type FetchLike,
} from '../../../lib/meta/whatsapp.js';
import { type RateLimitStore } from '../../../lib/rateLimit.js';
import {
  buildTenantSessionCookieHeader,
  createSignedOAuthState,
  createSignedTenantSessionToken,
  isValidMetaNumericId,
  isValidTenantId,
  parseCookieValue,
  PayloadTooLargeError,
  readRawBodyWithLimit,
  TENANT_SESSION_COOKIE_NAME,
  verifyOAuthState,
  verifySignedTenantSessionToken,
} from '../../../lib/security.js';
import {
  IntegrationCoexistenceProtectionError,
  IntegrationOwnershipConflictError,
  PersistenceUnavailableError,
  resolvePostgresPersistence,
  type BackendPersistence,
  type CoexistenceStatus,
  type EmbeddedSignupRequestedMode,
  type EmbeddedSignupVersion,
  type OnboardingMethod,
} from '../../../lib/storage.js';

export interface EmbeddedSignupHandlerDeps {
  env?: EnvSource;
  fetchImpl?: FetchLike;
  persistence?: BackendPersistence;
  rateLimitStore?: RateLimitStore;
  nowMs?: number;
}

interface EmbeddedSignupPostBody {
  tenantId?: unknown;
  code?: unknown;
  state?: unknown;
  wabaId?: unknown;
  messagingAccountIds?: unknown;
  phoneNumberId?: unknown;
  businessPortfolioId?: unknown;
  onboardingEvent?: unknown;
  requestedMode?: unknown;
  sdkVersion?: unknown;
  configId?: unknown;
  isOnBizApp?: unknown;
  syncHistoryConsent?: unknown;
}

interface EmbeddedSignupPatchBody {
  tenantId?: unknown;
  action?: unknown;
  consent?: unknown;
}

const DEFAULT_EMBEDDED_SIGNUP_CONFIG_ID = '1827275585242119';
const MAX_BODY_BYTES = 16 * 1024;
const MAX_CODE_LENGTH = 2048;
const SYNC_WINDOW_MS = 24 * 60 * 60 * 1000;

function extractValidMetaIdArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (isValidMetaNumericId(trimmed)) {
        ids.push(trimmed);
      }
    }
  }
  return ids;
}

function evaluateCoexistenceVerification(params: {
  verifiedByMeta: boolean;
  timedOut?: boolean;
  isOnBizApp?: boolean;
  platformType?: string;
  onboardingEvent?: string;
  requestedMode?: EmbeddedSignupRequestedMode;
  clientCoexistenceHint: boolean;
}): {
  onboardingMethod: OnboardingMethod;
  coexistenceConfirmed: boolean;
  coexistenceStatus: CoexistenceStatus;
} {
  // Never assume Coexistence without Meta Graph API confirmation.
  // If verification cannot be completed (timeout / Graph API error), mark pending_verification.
  if (!params.verifiedByMeta) {
    const hintedCoexistence =
      params.clientCoexistenceHint || params.requestedMode === 'coexistence';
    return {
      onboardingMethod: hintedCoexistence ? 'coexistence' : 'embedded_signup',
      coexistenceConfirmed: false,
      coexistenceStatus: 'pending_verification',
    };
  }

  // Standard Cloud API FINISH / FINISH_ONLY_WABA without Meta is_on_biz_app=true
  // MUST NOT be marked as Coexistence.
  if (params.isOnBizApp === true) {
    if (!params.platformType || params.platformType === 'CLOUD_API') {
      return {
        onboardingMethod: 'coexistence',
        coexistenceConfirmed: true,
        coexistenceStatus: 'active',
      };
    }
    return {
      onboardingMethod: 'coexistence',
      coexistenceConfirmed: false,
      coexistenceStatus: 'pending_verification',
    };
  }

  // Meta returned is_on_biz_app=false (or platform_type=NOT_APPLICABLE): number is Standard Cloud API only.
  return {
    onboardingMethod: 'embedded_signup',
    coexistenceConfirmed: false,
    coexistenceStatus: 'not_applicable',
  };
}

function extractPresentedSessionToken(request: Request): string | null {
  const headerToken = request.headers.get('x-tenant-session')?.trim();
  if (headerToken) return headerToken;

  const authHeader = request.headers.get('authorization')?.trim();
  if (authHeader) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader);
    if (match?.[1]) return match[1].trim();
  }

  return parseCookieValue(request.headers.get('cookie'), TENANT_SESSION_COOKIE_NAME);
}

function validateApprovedBrowserOrigin(ctx: ResponseContext): Response | null {
  const origin = ctx.request.headers.get('origin');
  if (origin && !ctx.config.allowedOrigins.has(origin)) {
    return errorResponse(
      ctx,
      403,
      'ORIGIN_NOT_ALLOWED',
      'Request origin is not authorized for AI VARSH WhatsApp integration.'
    );
  }
  return null;
}

async function issueSessionAndState(
  persistence: BackendPersistence,
  oauthConfig: MetaOAuthConfig,
  tenantId: string,
  nowMs: number
): Promise<{ stateToken: string; customerSessionToken: string }> {
  const stateToken = createSignedOAuthState(oauthConfig.oauthStateSecret, {
    tenantId,
    ttlMs: 15 * 60 * 1000,
    nowMs,
  });

  // Record state nonce if storage supports pre-registration (verifyOAuthState also prevents replay on POST)
  const parts = stateToken.split('.');
  if (parts[1] && persistence.recordIssuedState) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        nonce?: string;
        exp?: number;
      };
      if (payload.nonce && payload.exp) {
        await persistence.recordIssuedState(payload.nonce, tenantId, payload.exp);
      }
    } catch {
      // Non-fatal: verifyOAuthState still enforces HMAC signature + single-use consumption on POST
    }
  }

  const customerSessionToken = createSignedTenantSessionToken(oauthConfig.oauthStateSecret, {
    tenantId,
    nowMs,
  });

  return { stateToken, customerSessionToken };
}

function resolvePersistenceOrError(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  deps: EmbeddedSignupHandlerDeps
): { ok: true; persistence: BackendPersistence } | { ok: false; response: Response } {
  try {
    const persistence =
      deps.persistence ??
      resolvePostgresPersistence({
        databaseUrl: oauthConfig.databaseUrl,
        tokenEncryptionKey: oauthConfig.tokenEncryptionKey,
        requireDatabase: true,
        requireEncryptionKey: true,
      });
    return { ok: true, persistence };
  } catch (err) {
    const code = err instanceof PersistenceUnavailableError ? err.code : 'PERSISTENCE_UNAVAILABLE';
    return {
      ok: false,
      response: errorResponse(
        ctx,
        503,
        code,
        'Database storage or token encryption key is not configured.'
      ),
    };
  }
}

async function handleGetStatusAndInit(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const url = new URL(ctx.request.url);
  const tenantId = url.searchParams.get('tenantId')?.trim() || 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  const presentedSession = extractPresentedSessionToken(ctx.request);
  if (presentedSession) {
    const sessionCheck = verifySignedTenantSessionToken(presentedSession, oauthConfig.oauthStateSecret, {
      expectedTenantId: tenantId,
      nowMs: deps.nowMs,
    });
    if (!sessionCheck.valid && sessionCheck.reason === 'tenant_authorization_mismatch') {
      return errorResponse(
        ctx,
        403,
        'TENANT_AUTHORIZATION_MISMATCH',
        'Your session authorization does not grant access to this customer workspace.'
      );
    }
  }

  const nowMs = deps.nowMs ?? Date.now();
  const integration = persistence.getIntegrationSummary
    ? await persistence.getIntegrationSummary(tenantId)
    : null;
  const { stateToken, customerSessionToken } = await issueSessionAndState(
    persistence,
    oauthConfig,
    tenantId,
    nowMs
  );

  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;
  const cookieHeader = buildTenantSessionCookieHeader(customerSessionToken, { isHttps });

  const standardConfigId = oauthConfig.metaOAuthConfigId ?? DEFAULT_EMBEDDED_SIGNUP_CONFIG_ID;
  const coexistenceConfigId =
    oauthConfig.metaCoexistenceConfigId ??
    oauthConfig.metaOAuthConfigId ??
    DEFAULT_EMBEDDED_SIGNUP_CONFIG_ID;
  const activeConfigId =
    oauthConfig.metaEmbeddedSignupMode === 'coexistence'
      ? coexistenceConfigId
      : standardConfigId;

  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      connected: integration?.status === 'active',
      integration,
      embeddedSignup: {
        appId: oauthConfig.metaAppId,
        configId: activeConfigId,
        standardConfigId,
        coexistenceConfigId,
        defaultMode: oauthConfig.metaEmbeddedSignupMode,
        defaultVersion: oauthConfig.metaEmbeddedSignupVersion,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        stateToken,
        customerSessionToken,
      },
      requestId: ctx.requestId,
    },
    { 'Set-Cookie': cookieHeader }
  );
}

async function handleCompleteEmbeddedSignup(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  logger: { info: (e: string, m?: Record<string, unknown>) => void; warn: (e: string, m?: Record<string, unknown>) => void; error: (e: string, m?: Record<string, unknown>) => void },
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readRawBodyWithLimit(ctx.request, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return errorResponse(ctx, 413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit.');
    }
    return errorResponse(ctx, 400, 'INVALID_BODY', 'Unable to read request body.');
  }

  let body: EmbeddedSignupPostBody;
  try {
    const parsed = JSON.parse(rawBuffer.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorResponse(ctx, 400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    body = parsed as EmbeddedSignupPostBody;
  } catch {
    return errorResponse(ctx, 400, 'INVALID_JSON', 'Malformed JSON request body.');
  }

  const tenantId = typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  // Enforce customer-level session authorization matching tenantId
  const presentedSession = extractPresentedSessionToken(ctx.request);
  const sessionCheck = verifySignedTenantSessionToken(presentedSession, oauthConfig.oauthStateSecret, {
    expectedTenantId: tenantId,
    nowMs: deps.nowMs,
  });
  if (!sessionCheck.valid) {
    const isMismatch = sessionCheck.reason === 'tenant_authorization_mismatch';
    logger.warn('embedded_signup_session_rejected', { tenantId, reason: sessionCheck.reason });
    return errorResponse(
      ctx,
      isMismatch ? 403 : 401,
      isMismatch ? 'TENANT_AUTHORIZATION_MISMATCH' : 'MISSING_CUSTOMER_AUTHORIZATION',
      isMismatch
        ? 'Session token is not authorized for the requested workspace.'
        : 'Customer session authorization is missing or expired. Reload onboarding and try again.'
    );
  }

  const state = typeof body.state === 'string' ? body.state.trim() : '';
  if (!state) {
    return errorResponse(ctx, 400, 'MISSING_OAUTH_STATE', 'Missing Embedded Signup anti-CSRF state.');
  }

  const stateResult = await verifyOAuthState(state, oauthConfig.oauthStateSecret, {
    nowMs: deps.nowMs,
    requireCookieBinding: false,
    stateStore: persistence,
  });
  if (!stateResult.valid || !stateResult.payload) {
    logger.warn('embedded_signup_state_rejected', { tenantId, reason: stateResult.reason });
    return errorResponse(
      ctx,
      403,
      'INVALID_OAUTH_STATE',
      'Embedded Signup session state is invalid, expired, or has already been used.'
    );
  }

  if (stateResult.payload.tenantId !== tenantId) {
    logger.warn('embedded_signup_state_tenant_mismatch', {
      tenantId,
      stateTenantId: stateResult.payload.tenantId,
    });
    return errorResponse(
      ctx,
      403,
      'TENANT_AUTHORIZATION_MISMATCH',
      'OAuth state does not belong to the specified customer workspace.'
    );
  }

  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!code || code.length > MAX_CODE_LENGTH) {
    return errorResponse(
      ctx,
      400,
      'MISSING_AUTHORIZATION_CODE',
      'Missing or invalid Meta Embedded Signup authorization code.'
    );
  }

  const rawWabaId = typeof body.wabaId === 'string' ? body.wabaId.trim() : undefined;
  const messagingAccountIds = extractValidMetaIdArray(body.messagingAccountIds);
  const rawPhoneNumberId = typeof body.phoneNumberId === 'string' ? body.phoneNumberId.trim() : undefined;
  const rawBusinessPortfolioId =
    typeof body.businessPortfolioId === 'string' ? body.businessPortfolioId.trim() : undefined;
  const onboardingEvent =
    typeof body.onboardingEvent === 'string' ? body.onboardingEvent.trim() : undefined;
  const rawRequestedMode =
    typeof body.requestedMode === 'string' ? body.requestedMode.trim().toLowerCase() : undefined;
  if (
    rawRequestedMode !== undefined &&
    rawRequestedMode !== 'coexistence' &&
    rawRequestedMode !== 'standard'
  ) {
    return errorResponse(
      ctx,
      400,
      'UNSUPPORTED_EMBEDDED_SIGNUP_CONFIG',
      'Unsupported Embedded Signup onboarding mode. Expected "coexistence" or "standard".'
    );
  }
  const requestedMode: EmbeddedSignupRequestedMode | undefined =
    rawRequestedMode === 'coexistence' || rawRequestedMode === 'standard'
      ? rawRequestedMode
      : undefined;

  const rawSdkVersion =
    typeof body.sdkVersion === 'string' ? body.sdkVersion.trim().toLowerCase() : undefined;
  if (rawSdkVersion !== undefined && rawSdkVersion !== 'v5' && rawSdkVersion !== 'v4') {
    return errorResponse(
      ctx,
      400,
      'UNSUPPORTED_EMBEDDED_SIGNUP_CONFIG',
      'Unsupported Embedded Signup version. Expected "v5" or "v4".'
    );
  }
  const sdkVersion: EmbeddedSignupVersion =
    rawSdkVersion === 'v4'
      ? 'v4'
      : rawSdkVersion === 'v5'
      ? 'v5'
      : oauthConfig.metaEmbeddedSignupVersion;

  const rawConfigId = typeof body.configId === 'string' ? body.configId.trim() : undefined;
  if (body.configId !== undefined) {
    const allowedConfigIds = new Set<string>([
      oauthConfig.metaOAuthConfigId ?? DEFAULT_EMBEDDED_SIGNUP_CONFIG_ID,
      ...(oauthConfig.metaCoexistenceConfigId ? [oauthConfig.metaCoexistenceConfigId] : []),
    ]);
    if (!rawConfigId || !isValidMetaNumericId(rawConfigId) || !allowedConfigIds.has(rawConfigId)) {
      logger.warn('embedded_signup_unsupported_config_id', {
        tenantId,
        hasValidFormat: Boolean(rawConfigId && isValidMetaNumericId(rawConfigId)),
      });
      return errorResponse(
        ctx,
        400,
        'UNSUPPORTED_EMBEDDED_SIGNUP_CONFIG',
        'Invalid or unsupported Meta Embedded Signup configuration ID.'
      );
    }
  }

  // Only treat FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING (or explicit boolean hint when combined with Meta check)
  // as a coexistence hint — never misclassify standard FINISH / FINISH_ONLY_WABA as Coexistence.
  const clientIsOnBizApp = body.isOnBizApp === true;
  const syncHistoryConsent = body.syncHistoryConsent === true;
  const clientCoexistenceHint =
    onboardingEvent === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' || clientIsOnBizApp;

  if (
    (rawWabaId && !isValidMetaNumericId(rawWabaId)) ||
    (rawPhoneNumberId && !isValidMetaNumericId(rawPhoneNumberId)) ||
    (rawBusinessPortfolioId && !isValidMetaNumericId(rawBusinessPortfolioId))
  ) {
    return errorResponse(
      ctx,
      400,
      'INVALID_META_IDENTIFIER',
      'Supplied Meta WhatsApp Business or Portfolio ID has an invalid format.'
    );
  }

  // Enforce Section 11 Test 14 before touching Meta tokens or DB:
  // Standard Cloud API onboarding cannot overwrite an existing active, Meta-verified Coexistence integration.
  if (persistence.getIntegrationSummary) {
    const existingIntegration = await persistence.getIntegrationSummary(tenantId);
    const hasVerifiedCoexistence =
      existingIntegration &&
      existingIntegration.status === 'active' &&
      (existingIntegration.coexistenceConfirmed === true ||
        existingIntegration.coexistenceStatus === 'active' ||
        existingIntegration.coexistenceStatus === 'connected');
    if (
      hasVerifiedCoexistence &&
      (requestedMode === 'standard' ||
        (onboardingEvent !== undefined && onboardingEvent !== 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING'))
    ) {
      logger.warn('embedded_signup_coexistence_overwrite_blocked', {
        tenantId,
        requestedMode: requestedMode ?? 'unspecified',
        onboardingEvent: onboardingEvent ?? 'unspecified',
      });
      return errorResponse(
        ctx,
        409,
        'COEXISTENCE_OVERWRITE_BLOCKED',
        'This workspace already has an active verified WhatsApp Business App Coexistence connection. Disconnect Coexistence explicitly before connecting via Standard Cloud API.'
      );
    }
  }

  // Exchange authorization code server-side WITHOUT redirect_uri (per Meta Embedded Signup JS SDK spec)
  let tokenResult;
  try {
    tokenResult = await exchangeOAuthCodeForToken({
      code,
      appId: oauthConfig.metaAppId,
      appSecret: oauthConfig.metaAppSecret,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
  } catch (err) {
    if (err instanceof MetaOAuthExchangeError) {
      logger.error('embedded_signup_token_exchange_failed', {
        tenantId,
        statusCode: err.statusCode,
        metaErrorType: err.metaErrorType,
      });
      return errorResponse(
        ctx,
        502,
        'OAUTH_TOKEN_EXCHANGE_FAILED',
        'Meta rejected the authorization code exchange. Please restart WhatsApp Embedded Signup.'
      );
    }
    logger.error('embedded_signup_unexpected_exchange_error', { tenantId, error: err });
    return errorResponse(ctx, 500, 'INTERNAL_ERROR', 'Unexpected error during Meta token exchange.');
  }

  // Resolve Messaging/WABA ID from v3/v4 `waba_id`, v5 `messaging_account_ids`, or `debug_token`
  let resolvedWabaId = rawWabaId ?? messagingAccountIds[0];
  let grantedScopes: string[] | undefined;
  if (!resolvedWabaId) {
    const discovered = await discoverWabaIdFromToken({
      appId: oauthConfig.metaAppId,
      appSecret: oauthConfig.metaAppSecret,
      accessToken: tokenResult.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    if (discovered.wabaId) {
      resolvedWabaId = discovered.wabaId;
    }
    if (discovered.scopes.length > 0) {
      grantedScopes = discovered.scopes;
    }
  }

  const warnings: string[] = [];
  let businessName: string | undefined;
  let businessPortfolioId = rawBusinessPortfolioId;
  let resolvedPhoneNumberId = rawPhoneNumberId;
  let displayPhoneNumber: string | undefined;
  let webhookSubscribed = false;

  if (resolvedWabaId) {
    const [wabaDetails, phoneDetails, subResult] = await Promise.all([
      fetchWabaDetails({
        wabaId: resolvedWabaId,
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      }),
      fetchWabaPhoneNumbers({
        wabaId: resolvedWabaId,
        preferredPhoneNumberId: rawPhoneNumberId,
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      }),
      subscribeAppToWaba({
        wabaId: resolvedWabaId,
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      }),
    ]);

    businessPortfolioId = businessPortfolioId ?? wabaDetails.businessPortfolioId;
    resolvedPhoneNumberId = phoneDetails.phoneNumberId ?? resolvedPhoneNumberId;
    displayPhoneNumber = phoneDetails.displayPhoneNumber;
    businessName =
      phoneDetails.verifiedName ?? wabaDetails.name ?? wabaDetails.businessPortfolioName;
    webhookSubscribed = subResult.subscribed;

    if (!subResult.subscribed) {
      logger.warn('embedded_signup_webhook_subscribe_incomplete', {
        tenantId,
        wabaId: resolvedWabaId,
      });
      warnings.push(
        'WhatsApp account connected, but Meta webhook subscription did not confirm automatically. Verify webhook subscription in Meta App Dashboard.'
      );
    }

    if (
      rawPhoneNumberId &&
      phoneDetails.allPhoneNumberIds &&
      phoneDetails.allPhoneNumberIds.length > 0 &&
      !phoneDetails.allPhoneNumberIds.includes(rawPhoneNumberId)
    ) {
      logger.warn('embedded_signup_phone_waba_mismatch', {
        tenantId,
        wabaId: resolvedWabaId,
        phoneNumberId: rawPhoneNumberId,
      });
      return errorResponse(
        ctx,
        400,
        'PHONE_NUMBER_NOT_IN_WABA',
        'Supplied phone_number_id does not belong to the authorized WhatsApp Business Account.'
      );
    }

    if (!resolvedPhoneNumberId) {
      warnings.push(
        'WhatsApp Business Account authorized, but no active phone_number_id was returned yet.'
      );
    }
  } else {
    warnings.push(
      'Authorization token saved, but no WhatsApp Business Account ID was returned by Meta for this session.'
    );
  }

  const nowMs = deps.nowMs ?? Date.now();

  // Verify Coexistence status directly via Meta Graph API (`is_on_biz_app` + `platform_type`)
  // and NEVER register the existing Coexistence number via Cloud API `/register`.
  let coexistenceEval: ReturnType<typeof evaluateCoexistenceVerification> = {
    onboardingMethod: 'embedded_signup',
    coexistenceConfirmed: false,
    coexistenceStatus:
      requestedMode === 'coexistence' || clientCoexistenceHint
        ? 'pending_verification'
        : 'not_applicable',
  };
  let metaIsOnBizApp: boolean | undefined;
  let metaPlatformType: string | undefined;
  let metaVerifiedByGraph = false;
  let verificationTimedOut = false;

  if (resolvedPhoneNumberId) {
    const phoneStatus = await fetchPhoneNumberStatus({
      phoneNumberId: resolvedPhoneNumberId,
      accessToken: tokenResult.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    metaIsOnBizApp = phoneStatus.isOnBizApp;
    metaPlatformType = phoneStatus.platformType;
    metaVerifiedByGraph = phoneStatus.verifiedByMeta;
    verificationTimedOut = phoneStatus.timedOut === true;
    displayPhoneNumber = displayPhoneNumber ?? phoneStatus.displayPhoneNumber;
    businessName = businessName ?? phoneStatus.verifiedName;

    coexistenceEval = evaluateCoexistenceVerification({
      verifiedByMeta: phoneStatus.verifiedByMeta,
      timedOut: phoneStatus.timedOut,
      isOnBizApp: phoneStatus.isOnBizApp,
      platformType: phoneStatus.platformType,
      onboardingEvent,
      requestedMode,
      clientCoexistenceHint,
    });

    if (!phoneStatus.verifiedByMeta) {
      warnings.push(
        phoneStatus.timedOut
          ? 'Meta Graph API status verification timed out; Coexistence status is set to pending_verification until verification succeeds.'
          : `Meta Graph API status verification failed (${phoneStatus.errorMessage ?? 'unknown error'}); Coexistence status is pending_verification.`
      );
    } else if (
      (requestedMode === 'coexistence' || clientCoexistenceHint) &&
      !coexistenceEval.coexistenceConfirmed
    ) {
      warnings.push(
        coexistenceEval.coexistenceStatus === 'pending_verification'
          ? `Meta reported is_on_biz_app=true with platform_type=${metaPlatformType ?? 'unknown'}. Coexistence requires platform_type=CLOUD_API.`
          : `Meta did not confirm WhatsApp Business App Coexistence (event=${onboardingEvent ?? 'unknown'}, is_on_biz_app=${String(
              metaIsOnBizApp ?? false
            )}, platform_type=${metaPlatformType ?? 'NOT_APPLICABLE'}). Connected via Standard Cloud API only.`
      );
    }
  }

  let persistenceResult;
  try {
    persistenceResult = await persistence.saveIntegrationToken({
      provider: 'meta_whatsapp',
      tenantId,
      tokenType: tokenResult.tokenType,
      expiresInSeconds: tokenResult.expiresInSeconds,
      scopes: grantedScopes,
      businessPortfolioId,
      businessName,
      wabaId: resolvedWabaId,
      phoneNumberId: resolvedPhoneNumberId,
      displayPhoneNumber,
      webhookSubscribed,
      onboardingMethod: coexistenceEval.onboardingMethod,
      requestedOnboardingMode: requestedMode,
      embeddedSignupVersion: sdkVersion,
      protectExistingCoexistence: true,
      receivedAt: new Date(nowMs).toISOString(),
      accessToken: tokenResult.accessToken,
    });
  } catch (err) {
    if (
      err instanceof IntegrationOwnershipConflictError ||
      err instanceof IntegrationCoexistenceProtectionError
    ) {
      logger.warn('embedded_signup_conflict', {
        tenantId,
        code: err.code,
        wabaId: resolvedWabaId,
        phoneNumberId: resolvedPhoneNumberId,
      });
      return errorResponse(ctx, 409, err.code, err.message);
    }
    logger.error('embedded_signup_persistence_failed', { tenantId, error: err });
    return errorResponse(
      ctx,
      503,
      'TOKEN_PERSISTENCE_FAILED',
      'Authorization succeeded with Meta, but encrypted database storage failed.'
    );
  }

  const syncDeadlineAt =
    coexistenceEval.coexistenceConfirmed && resolvedPhoneNumberId
      ? new Date(nowMs + SYNC_WINDOW_MS).toISOString()
      : undefined;

  if (persistence.updateCoexistenceState) {
    await persistence.updateCoexistenceState(tenantId, {
      onboardingMethod: coexistenceEval.onboardingMethod,
      requestedOnboardingMode: requestedMode,
      embeddedSignupVersion: sdkVersion,
      coexistenceConfirmed: coexistenceEval.coexistenceConfirmed,
      coexistenceStatus: coexistenceEval.coexistenceStatus,
      isOnBizApp: metaIsOnBizApp,
      platformType: metaPlatformType,
      displayPhoneNumber,
      businessName,
      syncDeadlineAt,
    });
  }

  // Initiate SMB App Data API synchronization ONLY for Meta-confirmed Coexistence numbers
  if (
    coexistenceEval.coexistenceConfirmed &&
    resolvedPhoneNumberId &&
    persistence.recordSmbSyncAttempt
  ) {
    const syncIso = new Date(nowMs).toISOString();
    const contactsRes = await triggerSmbAppDataSync({
      phoneNumberId: resolvedPhoneNumberId,
      syncType: 'smb_app_state_sync',
      accessToken: tokenResult.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });

    if (!contactsRes.accepted) {
      warnings.push(
        `Contacts sync initiation was not accepted (${contactsRes.errorMessage ?? 'unknown error'}).`
      );
    }

    let historyStatus: 'declined' | 'requested' | 'failed' = syncHistoryConsent
      ? 'requested'
      : 'declined';
    let historyRequestId: string | undefined;
    let historyRequestedAt: string | undefined;
    let lastSyncError = contactsRes.accepted ? null : (contactsRes.errorMessage ?? null);

    if (syncHistoryConsent) {
      const historyRes = await triggerSmbAppDataSync({
        phoneNumberId: resolvedPhoneNumberId,
        syncType: 'history',
        accessToken: tokenResult.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      });
      if (historyRes.accepted && historyRes.requestId) {
        historyStatus = 'requested';
        historyRequestId = historyRes.requestId;
        historyRequestedAt = syncIso;
      } else {
        historyStatus = 'failed';
        lastSyncError = historyRes.errorMessage ?? lastSyncError;
        warnings.push(
          `Chat history sync was not accepted (${historyRes.errorMessage ?? 'unknown error'}).`
        );
      }
    }

    await persistence.recordSmbSyncAttempt(tenantId, {
      contactsSyncStatus: contactsRes.accepted ? 'requested' : 'failed',
      contactsSyncRequestId: contactsRes.requestId,
      contactsSyncRequestedAt: syncIso,
      historySyncConsented: syncHistoryConsent,
      historySyncStatus: historyStatus,
      historySyncRequestId: historyRequestId,
      historySyncRequestedAt: historyRequestedAt,
      lastSyncError,
    });
  }

  const latestSummary = persistence.getIntegrationSummary
    ? await persistence.getIntegrationSummary(tenantId)
    : null;

  logger.info('embedded_signup_completed', {
    tenantId,
    integrationId: persistenceResult.integrationId,
    integrationStatus: persistenceResult.status,
    onboardingMethod: coexistenceEval.onboardingMethod,
    coexistenceConfirmed: coexistenceEval.coexistenceConfirmed,
    hasWabaId: Boolean(persistenceResult.wabaId),
    hasPhoneNumberId: Boolean(persistenceResult.phoneNumberId),
    webhookSubscribed: Boolean(persistenceResult.webhookSubscribed),
  });

  const { stateToken: nextStateToken, customerSessionToken } = await issueSessionAndState(
    persistence,
    oauthConfig,
    tenantId,
    nowMs
  );
  const url = new URL(ctx.request.url);
  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;

  const coexistenceUnavailableReason =
    requestedMode === 'coexistence' &&
    !coexistenceEval.coexistenceConfirmed &&
    metaVerifiedByGraph
      ? `Meta completed ${
          onboardingEvent ?? 'standard'
        } flow without WhatsApp Business App Coexistence (is_on_biz_app=${String(
          metaIsOnBizApp ?? false
        )}, platform_type=${metaPlatformType ?? 'NOT_APPLICABLE'}).`
      : undefined;

  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      connected: persistenceResult.status === 'active',
      coexistenceConfirmed: coexistenceEval.coexistenceConfirmed,
      coexistenceStatus: coexistenceEval.coexistenceStatus,
      coexistenceOffered: coexistenceEval.coexistenceConfirmed,
      verificationTimedOut,
      ...(coexistenceUnavailableReason ? { coexistenceUnavailableReason } : {}),
      webhookSubscribed: Boolean(persistenceResult.webhookSubscribed),
      integration: latestSummary ?? {
        integrationId: persistenceResult.integrationId,
        tenantId,
        status: persistenceResult.status,
        onboardingMethod: coexistenceEval.onboardingMethod,
        requestedOnboardingMode: requestedMode,
        embeddedSignupVersion: sdkVersion,
        coexistenceConfirmed: coexistenceEval.coexistenceConfirmed,
        coexistenceStatus: coexistenceEval.coexistenceStatus,
        isOnBizApp: metaIsOnBizApp,
        platformType: metaPlatformType,
        businessName: persistenceResult.businessName,
        businessPortfolioId: persistenceResult.businessPortfolioId,
        wabaId: persistenceResult.wabaId,
        phoneNumberId: persistenceResult.phoneNumberId,
        displayPhoneNumber: persistenceResult.displayPhoneNumber,
        webhookSubscribed: Boolean(persistenceResult.webhookSubscribed),
        syncDeadlineAt,
        contactsSyncStatus: 'not_started',
        historySyncConsented: syncHistoryConsent,
        historySyncStatus: 'not_requested',
        historySyncProgress: 0,
        expiresAt: persistenceResult.expiresAt,
      },
      nextStateToken,
      customerSessionToken,
      warnings,
      requestId: ctx.requestId,
    },
    { 'Set-Cookie': buildTenantSessionCookieHeader(customerSessionToken, { isHttps }) }
  );
}

async function handlePatchAction(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  logger: {
    info: (e: string, m?: Record<string, unknown>) => void;
    warn: (e: string, m?: Record<string, unknown>) => void;
  },
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  let rawBuffer: Buffer;
  try {
    rawBuffer = await readRawBodyWithLimit(ctx.request, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return errorResponse(ctx, 413, 'PAYLOAD_TOO_LARGE', 'Request payload exceeds size limit.');
    }
    return errorResponse(ctx, 400, 'INVALID_BODY', 'Unable to read request body.');
  }

  let body: EmbeddedSignupPatchBody;
  try {
    const parsed = JSON.parse(rawBuffer.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return errorResponse(ctx, 400, 'INVALID_JSON', 'Request body must be a JSON object.');
    }
    body = parsed as EmbeddedSignupPatchBody;
  } catch {
    return errorResponse(ctx, 400, 'INVALID_JSON', 'Malformed JSON request body.');
  }

  const tenantId =
    typeof body.tenantId === 'string' && body.tenantId.trim() ? body.tenantId.trim() : 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  const presentedSession = extractPresentedSessionToken(ctx.request);
  const sessionCheck = verifySignedTenantSessionToken(
    presentedSession,
    oauthConfig.oauthStateSecret,
    { expectedTenantId: tenantId, nowMs: deps.nowMs }
  );
  if (!sessionCheck.valid) {
    const isMismatch = sessionCheck.reason === 'tenant_authorization_mismatch';
    return errorResponse(
      ctx,
      isMismatch ? 403 : 401,
      isMismatch ? 'TENANT_AUTHORIZATION_MISMATCH' : 'MISSING_CUSTOMER_AUTHORIZATION',
      isMismatch
        ? 'Your session authorization does not grant access to this workspace.'
        : 'Customer session authorization is required.'
    );
  }

  if (
    !persistence.getIntegrationSyncContext ||
    !persistence.updateCoexistenceState ||
    !persistence.recordSmbSyncAttempt
  ) {
    return errorResponse(
      ctx,
      503,
      'PERSISTENCE_UNAVAILABLE',
      'Coexistence synchronization persistence adapter is unavailable.'
    );
  }

  const syncCtx = await persistence.getIntegrationSyncContext(tenantId);
  if (!syncCtx || syncCtx.status === 'revoked' || !syncCtx.accessToken) {
    return errorResponse(
      ctx,
      404,
      'ACTIVE_INTEGRATION_REQUIRED',
      'No active WhatsApp integration found for this workspace.'
    );
  }
  if (!syncCtx.phoneNumberId) {
    return errorResponse(
      ctx,
      400,
      'MISSING_PHONE_NUMBER_ID',
      'Connect a WhatsApp phone_number_id before verifying Coexistence or syncing SMB data.'
    );
  }

  const nowMs = deps.nowMs ?? Date.now();
  const action = typeof body.action === 'string' ? body.action.trim() : '';

  if (action === 'verify_status') {
    const phoneStatus = await fetchPhoneNumberStatus({
      phoneNumberId: syncCtx.phoneNumberId,
      accessToken: syncCtx.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    if (!phoneStatus.verifiedByMeta) {
      await persistence.updateCoexistenceState(tenantId, {
        onboardingMethod: syncCtx.onboardingMethod,
        coexistenceConfirmed: false,
        coexistenceStatus: 'pending_verification',
        isOnBizApp: syncCtx.isOnBizApp,
        platformType: syncCtx.platformType,
      });
      return errorResponse(
        ctx,
        phoneStatus.timedOut ? 504 : 502,
        phoneStatus.timedOut ? 'META_VERIFICATION_TIMEOUT' : 'META_STATUS_VERIFICATION_FAILED',
        phoneStatus.errorMessage ?? 'Unable to verify phone number status with Meta Graph API.'
      );
    }

    const evalRes = evaluateCoexistenceVerification({
      verifiedByMeta: true,
      timedOut: false,
      isOnBizApp: phoneStatus.isOnBizApp,
      platformType: phoneStatus.platformType,
      requestedMode: syncCtx.onboardingMethod === 'coexistence' ? 'coexistence' : undefined,
      clientCoexistenceHint: syncCtx.onboardingMethod === 'coexistence',
    });

    const summary = await persistence.updateCoexistenceState(tenantId, {
      onboardingMethod: evalRes.onboardingMethod,
      coexistenceConfirmed: evalRes.coexistenceConfirmed,
      coexistenceStatus: evalRes.coexistenceStatus,
      isOnBizApp: phoneStatus.isOnBizApp,
      platformType: phoneStatus.platformType,
      displayPhoneNumber: phoneStatus.displayPhoneNumber,
      businessName: phoneStatus.verifiedName,
      syncDeadlineAt:
        evalRes.coexistenceConfirmed && !syncCtx.syncDeadlineAt
          ? new Date(nowMs + SYNC_WINDOW_MS).toISOString()
          : syncCtx.syncDeadlineAt,
    });

    logger.info('embedded_signup_status_verified', {
      tenantId,
      coexistenceConfirmed: evalRes.coexistenceConfirmed,
      isOnBizApp: phoneStatus.isOnBizApp,
      platformType: phoneStatus.platformType,
    });

    return jsonResponse(ctx, 200, {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      coexistenceConfirmed: evalRes.coexistenceConfirmed,
      integration: summary,
      requestId: ctx.requestId,
    });
  }

  if (action === 'sync_contacts' || action === 'sync_history') {
    if (!syncCtx.coexistenceConfirmed) {
      return errorResponse(
        ctx,
        400,
        'COEXISTENCE_NOT_CONFIRMED',
        'Meta must confirm Coexistence (is_on_biz_app=true) before initiating SMB synchronization.'
      );
    }

    if (syncCtx.syncDeadlineAt && nowMs > Date.parse(syncCtx.syncDeadlineAt)) {
      await persistence.recordSmbSyncAttempt(tenantId, {
        ...(action === 'sync_contacts'
          ? { contactsSyncStatus: 'expired' }
          : { historySyncStatus: 'expired' }),
        lastSyncError: 'Meta 24-hour Coexistence synchronization window has expired.',
      });
      return errorResponse(
        ctx,
        400,
        'SYNC_WINDOW_EXPIRED',
        'Meta requires Coexistence contacts and history sync within 24 hours of onboarding.'
      );
    }

    if (action === 'sync_history') {
      if (body.consent !== true) {
        return errorResponse(
          ctx,
          400,
          'HISTORY_SYNC_CONSENT_REQUIRED',
          'Explicit customer consent is required before importing WhatsApp chat history.'
        );
      }
      if (
        syncCtx.historySyncRequestId ||
        syncCtx.historySyncStatus === 'requested' ||
        syncCtx.historySyncStatus === 'in_progress' ||
        syncCtx.historySyncStatus === 'completed'
      ) {
        return errorResponse(
          ctx,
          409,
          'SYNC_ALREADY_REQUESTED',
          'History synchronization has already been requested for this onboarding session (Meta allows one request per cycle).'
        );
      }
    } else if (
      syncCtx.contactsSyncRequestId ||
      syncCtx.contactsSyncStatus === 'requested' ||
      syncCtx.contactsSyncStatus === 'in_progress' ||
      syncCtx.contactsSyncStatus === 'completed'
    ) {
      return errorResponse(
        ctx,
        409,
        'SYNC_ALREADY_REQUESTED',
        'Contacts synchronization has already been requested for this onboarding session (Meta allows one request per cycle).'
      );
    }

    const syncType = action === 'sync_contacts' ? 'smb_app_state_sync' : 'history';
    const syncRes = await triggerSmbAppDataSync({
      phoneNumberId: syncCtx.phoneNumberId,
      syncType,
      accessToken: syncCtx.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    const nowIso = new Date(nowMs).toISOString();

    if (!syncRes.accepted) {
      const isLimit = syncRes.errorCode === 2593107;
      const isExpired = syncRes.errorCode === 2593108;
      const updated = await persistence.recordSmbSyncAttempt(tenantId, {
        ...(action === 'sync_contacts'
          ? { contactsSyncStatus: isExpired ? 'expired' : 'failed' }
          : { historySyncConsented: true, historySyncStatus: isExpired ? 'expired' : 'failed' }),
        lastSyncError: syncRes.errorMessage ?? 'SMB data synchronization rejected by Meta',
      });
      logger.warn('embedded_signup_smb_sync_rejected', {
        tenantId,
        syncType,
        errorCode: syncRes.errorCode,
      });
      return jsonResponse(ctx, isLimit ? 409 : isExpired ? 400 : 502, {
        success: false,
        error: {
          code: isLimit
            ? 'META_SYNC_LIMIT_EXCEEDED'
            : isExpired
            ? 'SYNC_WINDOW_EXPIRED'
            : 'META_SYNC_FAILED',
          message: syncRes.errorMessage ?? 'Meta rejected SMB synchronization request.',
        },
        integration: updated,
        requestId: ctx.requestId,
      });
    }

    const updated = await persistence.recordSmbSyncAttempt(tenantId, {
      ...(action === 'sync_contacts'
        ? {
            contactsSyncStatus: 'requested',
            contactsSyncRequestId: syncRes.requestId,
            contactsSyncRequestedAt: nowIso,
          }
        : {
            historySyncConsented: true,
            historySyncStatus: 'requested',
            historySyncRequestId: syncRes.requestId,
            historySyncRequestedAt: nowIso,
          }),
      lastSyncError: null,
    });

    logger.info('embedded_signup_smb_sync_initiated', {
      tenantId,
      syncType,
      requestId: syncRes.requestId,
    });

    return jsonResponse(ctx, 200, {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      syncType,
      syncRequestId: syncRes.requestId,
      integration: updated,
      requestId: ctx.requestId,
    });
  }

  return errorResponse(ctx, 400, 'INVALID_ACTION', 'Unsupported action. Use verify_status, sync_contacts, or sync_history.');
}

async function handleDisconnect(
  ctx: ResponseContext,
  oauthConfig: MetaOAuthConfig,
  persistence: BackendPersistence,
  logger: { info: (e: string, m?: Record<string, unknown>) => void; warn: (e: string, m?: Record<string, unknown>) => void },
  deps: EmbeddedSignupHandlerDeps
): Promise<Response> {
  const originError = validateApprovedBrowserOrigin(ctx);
  if (originError) return originError;

  const url = new URL(ctx.request.url);
  const tenantId = url.searchParams.get('tenantId')?.trim() || 'default';
  if (!isValidTenantId(tenantId)) {
    return errorResponse(ctx, 400, 'INVALID_TENANT_ID', 'Invalid customer workspace identifier.');
  }

  const presentedSession = extractPresentedSessionToken(ctx.request);
  const sessionCheck = verifySignedTenantSessionToken(presentedSession, oauthConfig.oauthStateSecret, {
    expectedTenantId: tenantId,
    nowMs: deps.nowMs,
  });
  if (!sessionCheck.valid) {
    const isMismatch = sessionCheck.reason === 'tenant_authorization_mismatch';
    logger.warn('embedded_signup_disconnect_unauthorized', {
      tenantId,
      reason: sessionCheck.reason,
    });
    return errorResponse(
      ctx,
      isMismatch ? 403 : 401,
      isMismatch ? 'TENANT_AUTHORIZATION_MISMATCH' : 'MISSING_CUSTOMER_AUTHORIZATION',
      isMismatch
        ? 'Your session authorization does not grant permission to disconnect this workspace.'
        : 'Customer session authorization is required to disconnect WhatsApp Business.'
    );
  }

  if (!persistence.getRevocableIntegrationContext || !persistence.markIntegrationRevoked) {
    return errorResponse(
      ctx,
      503,
      'PERSISTENCE_UNAVAILABLE',
      'Database revocation adapter is unavailable.'
    );
  }

  const revocable = await persistence.getRevocableIntegrationContext(tenantId);
  if (!revocable) {
    return errorResponse(
      ctx,
      404,
      'INTEGRATION_NOT_FOUND',
      'No WhatsApp Business integration exists for this workspace.'
    );
  }

  let metaWebhookUnsubscribed = false;
  let metaPermissionsRevoked = false;

  if (revocable.accessToken) {
    if (revocable.wabaId) {
      const unsub = await unsubscribeAppFromWaba({
        wabaId: revocable.wabaId,
        accessToken: revocable.accessToken,
        graphApiVersion: oauthConfig.metaGraphApiVersion,
        fetchImpl: deps.fetchImpl,
      });
      metaWebhookUnsubscribed = unsub.unsubscribed;
    }

    const revoked = await revokeMetaTokenPermissions({
      accessToken: revocable.accessToken,
      graphApiVersion: oauthConfig.metaGraphApiVersion,
      fetchImpl: deps.fetchImpl,
    });
    metaPermissionsRevoked = revoked.revoked;
  }

  const updatedSummary = await persistence.markIntegrationRevoked(tenantId);
  const nowMs = deps.nowMs ?? Date.now();
  const { stateToken: nextStateToken, customerSessionToken } = await issueSessionAndState(
    persistence,
    oauthConfig,
    tenantId,
    nowMs
  );

  logger.info('embedded_signup_disconnected', {
    tenantId,
    integrationId: revocable.integrationId,
    metaWebhookUnsubscribed,
    metaPermissionsRevoked,
  });

  const isHttps = url.protocol === 'https:' || oauthConfig.isProduction;
  return jsonResponse(
    ctx,
    200,
    {
      success: true,
      service: 'AI VARSH WhatsApp Embedded Signup',
      tenantId,
      connected: false,
      disconnected: true,
      metaWebhookUnsubscribed,
      metaPermissionsRevoked,
      integration: updatedSummary,
      nextStateToken,
      customerSessionToken,
      requestId: ctx.requestId,
    },
    { 'Set-Cookie': buildTenantSessionCookieHeader(customerSessionToken, { isHttps }) }
  );
}

export async function handleEmbeddedSignup(
  request: Request,
  deps: EmbeddedSignupHandlerDeps = {}
): Promise<Response> {
  const env = deps.env ?? process.env;
  const init = initRequestContext(request, ['GET', 'POST', 'PATCH', 'DELETE'], env);
  if (!init.ok) return init.response;
  if (init.preflight) return init.preflight;

  const { ctx, logger } = init;

  if (
    request.method !== 'GET' &&
    request.method !== 'POST' &&
    request.method !== 'PATCH' &&
    request.method !== 'DELETE'
  ) {
    return methodNotAllowedResponse(ctx);
  }

  const policy =
    request.method === 'GET'
      ? { keyPrefix: 'embedded_signup_status', limit: 60, windowMs: 60_000 }
      : request.method === 'POST'
      ? { keyPrefix: 'embedded_signup_complete', limit: 15, windowMs: 60_000 }
      : request.method === 'PATCH'
      ? { keyPrefix: 'embedded_signup_sync', limit: 20, windowMs: 60_000 }
      : { keyPrefix: 'embedded_signup_disconnect', limit: 15, windowMs: 60_000 };

  const rateLimited = await applyRateLimit(ctx, policy, deps.rateLimitStore, deps.nowMs);
  if (rateLimited) return rateLimited;

  let oauthConfig: MetaOAuthConfig;
  try {
    oauthConfig = getMetaOAuthConfig(env);
  } catch (err) {
    const missingCount = err instanceof ConfigError ? err.missingKeys.length : 0;
    logger.error('embedded_signup_config_missing', { missingKeyCount: missingCount });
    return errorResponse(
      ctx,
      500,
      'SERVER_CONFIG_ERROR',
      'WhatsApp Embedded Signup service is not properly configured.'
    );
  }

  const persistenceRes = resolvePersistenceOrError(ctx, oauthConfig, deps);
  if (!persistenceRes.ok) {
    return persistenceRes.response;
  }

  if (request.method === 'GET') {
    return handleGetStatusAndInit(ctx, oauthConfig, persistenceRes.persistence, deps);
  }
  if (request.method === 'POST') {
    return handleCompleteEmbeddedSignup(ctx, oauthConfig, persistenceRes.persistence, logger, deps);
  }
  if (request.method === 'PATCH') {
    return handlePatchAction(ctx, oauthConfig, persistenceRes.persistence, logger, deps);
  }
  return handleDisconnect(ctx, oauthConfig, persistenceRes.persistence, logger, deps);
}

export default {
  async fetch(request: Request): Promise<Response> {
    return handleEmbeddedSignup(request);
  },
};
