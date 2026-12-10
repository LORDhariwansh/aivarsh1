import React, { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  Building2,
  CheckCircle2,
  ExternalLink,
  Hash,
  Loader2,
  MessageSquare,
  Phone,
  RefreshCw,
  ShieldCheck,
  Unplug,
} from 'lucide-react';
import { LegalPageLayout, LegalSection } from '../components/ui/LegalPageLayout';
import {
  API_BASE_URL,
  DEFAULT_META_APP_ID,
  DEFAULT_META_CONFIG_ID,
  DEFAULT_META_GRAPH_API_VERSION,
  launchEmbeddedSignupFlow,
  loadMetaFacebookSdk,
} from '../lib/metaEmbeddedSignup';

const SAFE_TENANT_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const SESSION_STORAGE_PREFIX = 'aivarsh_wa_tenant_session:';

type IntegrationStatus = 'active' | 'pending_waba_binding' | 'revoked' | 'error';

interface IntegrationSummary {
  integrationId: string;
  tenantId: string;
  tenantName?: string;
  status: IntegrationStatus;
  onboardingMethod?: 'oauth' | 'embedded_signup';
  businessName?: string;
  businessPortfolioId?: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  webhookSubscribed: boolean;
  tokenType?: string;
  expiresAt?: string;
  updatedAt?: string;
}

interface EmbeddedSignupInitPayload {
  success: boolean;
  tenantId: string;
  connected: boolean;
  integration: IntegrationSummary | null;
  embeddedSignup?: {
    appId: string;
    configId: string;
    graphApiVersion: string;
    stateToken: string;
    customerSessionToken: string;
  };
  error?: { code?: string; message?: string };
  requestId?: string;
}

interface EmbeddedSignupCompletePayload {
  success: boolean;
  connected: boolean;
  webhookSubscribed: boolean;
  integration?: IntegrationSummary;
  nextStateToken?: string;
  customerSessionToken?: string;
  warnings?: string[];
  error?: { code?: string; message?: string };
  requestId?: string;
}

interface BannerNotification {
  tone: 'success' | 'warning' | 'error' | 'info';
  title: string;
  message: string;
  requestId?: string;
}

function getStoredTenantSession(tenantId: string): string | null {
  try {
    return window.sessionStorage.getItem(`${SESSION_STORAGE_PREFIX}${tenantId}`);
  } catch {
    return null;
  }
}

function setStoredTenantSession(tenantId: string, token: string): void {
  try {
    window.sessionStorage.setItem(`${SESSION_STORAGE_PREFIX}${tenantId}`, token);
  } catch {
    // Ignore storage quota / private mode restrictions
  }
}

function formatIsoDate(iso?: string): string {
  if (!iso) return 'Not applicable / Long-lived system token';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
}

export const WhatsAppConnectPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();

  const rawTenantId = searchParams.get('tenantId')?.trim();
  const initialTenant = rawTenantId && SAFE_TENANT_REGEX.test(rawTenantId) ? rawTenantId : 'default';

  const [tenantId, setTenantId] = useState<string>(initialTenant);
  const [tenantDraft, setTenantDraft] = useState<string>(initialTenant);

  const [integration, setIntegration] = useState<IntegrationSummary | null>(null);
  const [stateToken, setStateToken] = useState<string | null>(null);
  const [sessionToken, setSessionToken] = useState<string | null>(() =>
    getStoredTenantSession(initialTenant)
  );
  const [sdkConfig, setSdkConfig] = useState<{
    appId: string;
    configId: string;
    graphApiVersion: string;
  }>({
    appId: DEFAULT_META_APP_ID,
    configId: DEFAULT_META_CONFIG_ID,
    graphApiVersion: DEFAULT_META_GRAPH_API_VERSION,
  });

  const legacyStatus = searchParams.get('status');
  const legacyErrorCode = searchParams.get('code');
  const legacyRequestId = searchParams.get('requestId');

  const [isLoadingStatus, setIsLoadingStatus] = useState<boolean>(true);
  const [isSdkReady, setIsSdkReady] = useState<boolean>(false);
  const [sdkError, setSdkError] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [isDisconnecting, setIsDisconnecting] = useState<boolean>(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState<boolean>(false);
  const [banner, setBanner] = useState<BannerNotification | null>(() => {
    if (legacyStatus === 'error') {
      return {
        tone: legacyErrorCode === 'OAUTH_ACCESS_DENIED' ? 'warning' : 'error',
        title:
          legacyErrorCode === 'OAUTH_ACCESS_DENIED'
            ? 'Meta Authorization Cancelled'
            : 'Previous Authorization Not Completed',
        message:
          'You can connect directly using the Meta Embedded Signup button below without leaving this page.',
        requestId: legacyRequestId ?? undefined,
      };
    }
    if (legacyStatus === 'connected') {
      return {
        tone: 'success',
        title: 'Meta Authorization Completed',
        message: 'Encrypted WhatsApp credentials are stored on AI VARSH servers.',
        requestId: legacyRequestId ?? undefined,
      };
    }
    return null;
  });

  const applyFetchedPayload = useCallback(
    (targetTenantId: string, responseOk: boolean, status: number, data: EmbeddedSignupInitPayload) => {
      if (!responseOk || !data.success || !data.embeddedSignup) {
        if (status === 403) {
          try {
            window.sessionStorage.removeItem(`${SESSION_STORAGE_PREFIX}${targetTenantId}`);
          } catch {
            // ignore
          }
        }
        setBanner({
          tone: 'error',
          title: 'Unable to Load Integration Status',
          message:
            data.error?.message ||
            'Could not reach AI VARSH backend API. Please verify connectivity and retry.',
          requestId: data.requestId,
        });
        return;
      }

      setIntegration(data.integration);
      setStateToken(data.embeddedSignup.stateToken);
      setSessionToken(data.embeddedSignup.customerSessionToken);
      setStoredTenantSession(targetTenantId, data.embeddedSignup.customerSessionToken);
      setSdkConfig({
        appId: data.embeddedSignup.appId || DEFAULT_META_APP_ID,
        configId: data.embeddedSignup.configId || DEFAULT_META_CONFIG_ID,
        // Use Meta SDK dashboard version (v26.0) when explicitly configured for client JS SDK
        graphApiVersion: DEFAULT_META_GRAPH_API_VERSION,
      });
    },
    []
  );

  const loadStatusAsync = useCallback(
    async (targetTenantId: string, isCancelled?: () => boolean) => {
      try {
        const existingToken = getStoredTenantSession(targetTenantId);
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (existingToken) {
          headers['X-Tenant-Session'] = existingToken;
        }

        const response = await fetch(
          `${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup?tenantId=${encodeURIComponent(targetTenantId)}`,
          {
            method: 'GET',
            headers,
            credentials: 'include',
          }
        );

        const data = (await response.json()) as EmbeddedSignupInitPayload;
        if (isCancelled?.()) return;
        applyFetchedPayload(targetTenantId, response.ok, response.status, data);
      } catch {
        if (isCancelled?.()) return;
        setBanner({
          tone: 'error',
          title: 'API Connection Error',
          message: `Unable to reach ${API_BASE_URL} to initialize WhatsApp Embedded Signup.`,
        });
      } finally {
        if (!isCancelled?.()) {
          setIsLoadingStatus(false);
        }
      }
    },
    [applyFetchedPayload]
  );

  const fetchIntegrationStatus = useCallback(
    async (targetTenantId: string) => {
      setIsLoadingStatus(true);
      await loadStatusAsync(targetTenantId);
    },
    [loadStatusAsync]
  );

  useEffect(() => {
    let cancelled = false;
    void loadStatusAsync(tenantId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [tenantId, loadStatusAsync]);

  useEffect(() => {
    let active = true;
    loadMetaFacebookSdk(sdkConfig.appId, sdkConfig.graphApiVersion)
      .then(() => {
        if (active) {
          setSdkError(null);
          setIsSdkReady(true);
        }
      })
      .catch((err) => {
        if (active) {
          setIsSdkReady(false);
          setSdkError(err instanceof Error ? err.message : 'Unable to load Meta JS SDK.');
        }
      });
    return () => {
      active = false;
    };
  }, [sdkConfig.appId, sdkConfig.graphApiVersion]);

  const handleApplyTenant = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = tenantDraft.trim() || 'default';
    if (!SAFE_TENANT_REGEX.test(cleaned)) {
      setBanner({
        tone: 'error',
        title: 'Invalid Workspace ID',
        message: 'Workspace ID may contain only letters, numbers, hyphens, and underscores (1-64 chars).',
      });
      return;
    }
    setBanner(null);
    setConfirmDisconnect(false);
    setTenantId(cleaned);
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tenantId', cleaned);
      next.delete('status');
      next.delete('code');
      next.delete('requestId');
      return next;
    });
  };

  const handleConnectClick = () => {
    if (!stateToken || !sessionToken) {
      setBanner({
        tone: 'error',
        title: 'Onboarding Session Not Ready',
        message: 'Refreshing your secure session state now. Please click Connect again in a moment.',
      });
      void fetchIntegrationStatus(tenantId);
      return;
    }

    if (!isSdkReady) {
      setBanner({
        tone: 'error',
        title: 'Meta SDK Unavailable',
        message:
          sdkError ||
          'Meta Facebook JavaScript SDK is still loading or blocked by browser privacy extensions.',
      });
      return;
    }

    setBanner(null);
    setConfirmDisconnect(false);
    setIsConnecting(true);

    // Invoke FB.login synchronously inside click handler to satisfy popup blocker checks
    launchEmbeddedSignupFlow({ configId: sdkConfig.configId })
      .then(async (launchResult) => {
        if (launchResult.status === 'cancelled') {
          setBanner({
            tone: 'warning',
            title: 'WhatsApp Setup Cancelled',
            message: launchResult.reason,
          });
          setIsConnecting(false);
          return;
        }

        const res = await fetch(`${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
            'X-Tenant-Session': sessionToken,
          },
          credentials: 'include',
          body: JSON.stringify({
            tenantId,
            code: launchResult.code,
            state: stateToken,
            wabaId: launchResult.wabaId,
            phoneNumberId: launchResult.phoneNumberId,
            businessPortfolioId: launchResult.businessPortfolioId,
          }),
        });

        const data = (await res.json()) as EmbeddedSignupCompletePayload;
        if (!res.ok || !data.success || !data.integration) {
          setBanner({
            tone: 'error',
            title: 'Connection Failed',
            message:
              data.error?.message ||
              'Failed to exchange authorization code cleanly with Meta. Please try again.',
            requestId: data.requestId,
          });
          await fetchIntegrationStatus(tenantId);
          setIsConnecting(false);
          return;
        }

        setIntegration(data.integration);
        if (data.nextStateToken) {
          setStateToken(data.nextStateToken);
        }
        if (data.customerSessionToken) {
          setSessionToken(data.customerSessionToken);
          setStoredTenantSession(tenantId, data.customerSessionToken);
        }

        const warningText = data.warnings && data.warnings.length > 0 ? ` ${data.warnings[0]}` : '';
        setBanner({
          tone: data.connected && data.webhookSubscribed ? 'success' : 'warning',
          title: data.connected
            ? 'WhatsApp Business Connected'
            : 'Authorized — Phone Binding Required',
          message:
            (data.connected
              ? 'Your WhatsApp Business Account is connected, webhook-subscribed, and secured with encrypted server-side storage.'
              : 'Authorization succeeded and your token was saved securely.') + warningText,
          requestId: data.requestId,
        });
        setIsConnecting(false);
      })
      .catch((err) => {
        setBanner({
          tone: 'error',
          title: 'Embedded Signup Error',
          message: err instanceof Error ? err.message : 'Unexpected error launching Meta Embedded Signup.',
        });
        setIsConnecting(false);
      });
  };

  const handleDisconnect = async () => {
    if (!sessionToken) {
      setBanner({
        tone: 'error',
        title: 'Session Expired',
        message: 'Reload status before disconnecting this WhatsApp Business integration.',
      });
      return;
    }

    setIsDisconnecting(true);
    setBanner(null);
    try {
      const response = await fetch(
        `${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup?tenantId=${encodeURIComponent(tenantId)}`,
        {
          method: 'DELETE',
          headers: {
            Accept: 'application/json',
            'X-Tenant-Session': sessionToken,
          },
          credentials: 'include',
        }
      );

      const data = (await response.json()) as EmbeddedSignupCompletePayload & {
        metaWebhookUnsubscribed?: boolean;
        metaPermissionsRevoked?: boolean;
      };

      if (!response.ok || !data.success) {
        setBanner({
          tone: 'error',
          title: 'Disconnect Failed',
          message: data.error?.message || 'Unable to disconnect WhatsApp integration.',
          requestId: data.requestId,
        });
        return;
      }

      setIntegration(data.integration ?? null);
      if (data.nextStateToken) setStateToken(data.nextStateToken);
      if (data.customerSessionToken) {
        setSessionToken(data.customerSessionToken);
        setStoredTenantSession(tenantId, data.customerSessionToken);
      }
      setConfirmDisconnect(false);

      setBanner({
        tone: 'info',
        title: 'WhatsApp Disconnected',
        message: data.metaWebhookUnsubscribed
          ? 'Encrypted tokens cleared, webhook subscription removed from Meta, and automated replies stopped.'
          : 'Encrypted tokens revoked locally and automated replies stopped for this workspace.',
        requestId: data.requestId,
      });
    } catch {
      setBanner({
        tone: 'error',
        title: 'Disconnect Error',
        message: 'Network error while attempting to disconnect WhatsApp Business.',
      });
    } finally {
      setIsDisconnecting(false);
    }
  };

  const isConnected = integration?.status === 'active';
  const isPendingBinding = integration?.status === 'pending_waba_binding';
  const isRevoked = integration?.status === 'revoked';
  const hasDisconnectableRecord = isConnected || isPendingBinding;

  const fallbackOAuthStartUrl = `${API_BASE_URL}/api/v1/whatsapp-ai/oauth/start?tenantId=${encodeURIComponent(tenantId)}`;

  return (
    <LegalPageLayout
      eyebrow="WhatsApp Cloud API Onboarding"
      title={isConnected ? 'WhatsApp Business Connected' : 'Connect WhatsApp Business'}
      summary="Link your official Meta WhatsApp Business Account directly to AI VARSH using Facebook Login for Business Embedded Signup. All access tokens are exchanged server-side and encrypted at rest."
      lastUpdated="December 10, 2026"
      seoTitle="Connect WhatsApp Business | AI VARSH"
      seoDescription="Connect your WhatsApp Business Account to AI VARSH via Meta Embedded Signup for automated customer messaging and clinic workflows."
      canonicalPath="/whatsapp-connect"
    >
      {/* Customer Workspace Selector */}
      <div className="p-5 sm:p-6 rounded-2xl bg-surface/65 border border-white/[0.08] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <p className="text-xs font-mono uppercase tracking-wider text-lavender">
            Customer Workspace
          </p>
          <p className="text-sm text-text-secondary font-light mt-1">
            Active tenant ID:{' '}
            <span className="font-mono text-white font-medium">{tenantId}</span>
          </p>
        </div>
        <form onSubmit={handleApplyTenant} className="flex items-center gap-2">
          <input
            type="text"
            value={tenantDraft}
            onChange={(e) => setTenantDraft(e.target.value)}
            aria-label="Customer Workspace ID"
            placeholder="default"
            className="px-3.5 py-2 rounded-xl bg-black/40 border border-white/15 text-xs font-mono text-white focus:outline-none focus:border-violet-400/60 w-44 sm:w-52"
          />
          <button
            type="submit"
            className="px-3.5 py-2 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] border border-white/15 text-xs font-mono text-white transition-colors"
          >
            Load
          </button>
          <button
            type="button"
            onClick={() => void fetchIntegrationStatus(tenantId)}
            aria-label="Refresh integration status"
            title="Refresh integration status"
            className="p-2 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-text-secondary hover:text-white transition-colors"
          >
            <RefreshCw size={14} className={isLoadingStatus ? 'animate-spin' : ''} />
          </button>
        </form>
      </div>

      {/* Inline Status & Error Notification Banner */}
      {banner && (
        <div
          role="status"
          className={`p-5 rounded-2xl border flex items-start gap-3.5 ${
            banner.tone === 'success'
              ? 'bg-emerald-950/30 border-emerald-400/35 text-emerald-100'
              : banner.tone === 'warning'
              ? 'bg-amber-950/25 border-amber-400/35 text-amber-100'
              : banner.tone === 'error'
              ? 'bg-rose-950/30 border-rose-400/35 text-rose-100'
              : 'bg-surface/80 border-violet-400/30 text-white'
          }`}
        >
          {banner.tone === 'success' ? (
            <CheckCircle2 size={20} className="text-emerald-300 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle
              size={20}
              className={`shrink-0 mt-0.5 ${
                banner.tone === 'warning'
                  ? 'text-amber-300'
                  : banner.tone === 'error'
                  ? 'text-rose-300'
                  : 'text-lavender'
              }`}
            />
          )}
          <div className="flex-1 text-sm">
            <p className="font-display font-semibold">{banner.title}</p>
            <p className="text-text-secondary font-light mt-1 leading-relaxed">{banner.message}</p>
            {banner.requestId && (
              <p className="text-xs font-mono text-lavender mt-1.5">
                Request ID: {banner.requestId}
              </p>
            )}
          </div>
        </div>
      )}

      {/* Main Integration Status & Action Card */}
      <div
        className={`p-6 sm:p-8 rounded-2xl border transition-colors ${
          isConnected
            ? 'bg-emerald-950/20 border-emerald-400/30'
            : isPendingBinding
            ? 'bg-amber-950/15 border-amber-400/30'
            : 'bg-surface/80 border-violet-400/30'
        }`}
      >
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6 pb-6 border-b border-white/[0.08]">
          <div className="flex items-start gap-4">
            <div
              className={`w-12 h-12 rounded-xl flex items-center justify-center shrink-0 ${
                isConnected
                  ? 'bg-emerald-500/20 text-emerald-300'
                  : isPendingBinding
                  ? 'bg-amber-500/20 text-amber-300'
                  : 'bg-violet-600/25 text-lavender'
              }`}
            >
              {isLoadingStatus ? (
                <Loader2 size={22} className="animate-spin" />
              ) : isConnected ? (
                <CheckCircle2 size={22} />
              ) : (
                <MessageSquare size={22} />
              )}
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-xl font-display font-semibold text-white">
                  {isLoadingStatus
                    ? 'Checking Connection...'
                    : isConnected
                    ? integration?.businessName || 'WhatsApp Business Active'
                    : isPendingBinding
                    ? 'Authorized — Pending Phone Binding'
                    : isRevoked
                    ? 'WhatsApp Disconnected'
                    : 'No WhatsApp Account Connected'}
                </h2>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-mono uppercase tracking-wider border ${
                    isConnected
                      ? 'bg-emerald-500/15 border-emerald-400/35 text-emerald-300'
                      : isPendingBinding
                      ? 'bg-amber-500/15 border-amber-400/35 text-amber-300'
                      : isRevoked
                      ? 'bg-white/[0.06] border-white/15 text-text-secondary'
                      : 'bg-violet-500/15 border-violet-400/30 text-lavender'
                  }`}
                >
                  {isConnected
                    ? 'Connected'
                    : isPendingBinding
                    ? 'Pending Setup'
                    : isRevoked
                    ? 'Disconnected'
                    : 'Not Connected'}
                </span>
              </div>
              <p className="text-sm text-text-secondary font-light mt-1.5 max-w-2xl">
                {isConnected
                  ? 'Incoming WhatsApp messages to this business number route through AI VARSH webhook verification and Gemini automation.'
                  : 'Click Connect WhatsApp Business to select or create your Meta Business Portfolio, WhatsApp Business Account, and WhatsApp phone number.'}
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 shrink-0">
            <button
              type="button"
              onClick={handleConnectClick}
              disabled={isConnecting || isLoadingStatus || !isSdkReady || !stateToken}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-full bg-gradient-to-r from-violet-600 via-indigo-600 to-purple-600 hover:brightness-110 disabled:opacity-50 disabled:cursor-not-allowed text-xs font-mono font-semibold text-white shadow-violet-glow transition-all cursor-pointer"
            >
              {isConnecting ? (
                <>
                  <Loader2 size={14} className="animate-spin" />
                  <span>Connecting via Meta...</span>
                </>
              ) : (
                <>
                  <MessageSquare size={14} />
                  <span>
                    {isConnected ? 'Reconnect WhatsApp Business' : 'Connect WhatsApp Business'}
                  </span>
                  <ArrowRight size={14} />
                </>
              )}
            </button>

            {hasDisconnectableRecord && !confirmDisconnect && (
              <button
                type="button"
                onClick={() => setConfirmDisconnect(true)}
                disabled={isDisconnecting}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-full bg-rose-500/10 hover:bg-rose-500/20 border border-rose-400/30 text-xs font-mono text-rose-200 transition-colors cursor-pointer"
              >
                <Unplug size={13} />
                <span>Disconnect WhatsApp</span>
              </button>
            )}
          </div>
        </div>

        {/* Inline Disconnect Confirmation */}
        {confirmDisconnect && (
          <div className="mt-5 p-4 rounded-xl bg-rose-950/35 border border-rose-400/35 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-xs sm:text-sm text-rose-100">
              Disconnect WhatsApp Business for workspace{' '}
              <span className="font-mono font-semibold">{tenantId}</span>? This stops incoming
              automated replies, removes the Meta webhook subscription, and clears stored access
              tokens.
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmDisconnect(false)}
                disabled={isDisconnecting}
                className="px-3.5 py-1.5 rounded-full border border-white/15 text-xs font-mono text-text-secondary hover:text-white transition-colors"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                disabled={isDisconnecting}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-rose-600 hover:bg-rose-500 text-xs font-mono font-semibold text-white transition-colors cursor-pointer"
              >
                {isDisconnecting ? <Loader2 size={13} className="animate-spin" /> : <Unplug size={13} />}
                <span>{isDisconnecting ? 'Disconnecting...' : 'Confirm Disconnect'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Connected Account Details Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 mt-6">
          <div className="p-4 rounded-xl bg-black/30 border border-white/[0.07]">
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-lavender">
              <Building2 size={13} />
              <span>Connected Business Name</span>
            </div>
            <p className="text-sm font-medium text-white mt-2 break-words">
              {integration?.businessName || 'Not connected'}
            </p>
            {integration?.businessPortfolioId && (
              <p className="text-[11px] font-mono text-text-dim mt-1">
                Portfolio ID: {integration.businessPortfolioId}
              </p>
            )}
          </div>

          <div className="p-4 rounded-xl bg-black/30 border border-white/[0.07]">
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-lavender">
              <Hash size={13} />
              <span>WhatsApp Business Account ID</span>
            </div>
            <p className="text-sm font-mono text-white mt-2 break-all">
              {integration?.wabaId || '—'}
            </p>
            <p className="text-[11px] font-mono text-text-dim mt-1">
              Webhook:{' '}
              {integration?.webhookSubscribed ? 'Subscribed to app' : 'Pending subscription'}
            </p>
          </div>

          <div className="p-4 rounded-xl bg-black/30 border border-white/[0.07]">
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-lavender">
              <Phone size={13} />
              <span>Phone Number &amp; ID</span>
            </div>
            <p className="text-sm font-medium text-white mt-2">
              {integration?.displayPhoneNumber || 'Not assigned'}
            </p>
            <p className="text-[11px] font-mono text-text-dim mt-1 break-all">
              Phone Number ID: {integration?.phoneNumberId || '—'}
            </p>
          </div>
        </div>

        <div className="mt-4 pt-4 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-3 text-xs text-text-dim font-mono">
          <span>
            Meta App: {sdkConfig.appId} · Config: {sdkConfig.configId} · SDK:{' '}
            {sdkConfig.graphApiVersion}
          </span>
          <span>
            Token Expiry: {formatIsoDate(integration?.expiresAt)}
          </span>
        </div>

        {sdkError && (
          <div className="mt-4 p-3.5 rounded-xl bg-amber-950/20 border border-amber-400/25 text-xs text-amber-100 flex flex-wrap items-center justify-between gap-2">
            <span>{sdkError}</span>
            <a
              href={fallbackOAuthStartUrl}
              className="inline-flex items-center gap-1.5 text-lavender underline hover:text-white font-mono"
            >
              <span>Use Redirect OAuth Fallback</span>
              <ExternalLink size={12} />
            </a>
          </div>
        )}
      </div>

      <LegalSection number="01" title="How Meta Embedded Signup Works">
        <ul className="list-disc pl-5 space-y-2">
          <li>
            Clicking <span className="font-medium text-white">Connect WhatsApp Business</span>{' '}
            launches Meta&apos;s official Facebook Login for Business popup configured for AI VARSH.
          </li>
          <li>
            You authenticate directly with Meta, choose or create your Business Portfolio and
            WhatsApp Business Account (WABA), and verify your business phone number.
          </li>
          <li>
            Meta returns a short-lived authorization code to this page, which exchanges it
            strictly server-side on{' '}
            <span className="font-mono text-white">api.aivarsh.in</span> over HTTPS alongside
            single-use anti-CSRF state verification.
          </li>
          <li>
            Access tokens are encrypted with AES-256-GCM before storage in PostgreSQL and are never
            stored or exposed in frontend browser code.
          </li>
        </ul>
        <div className="pt-3 flex flex-wrap gap-3">
          <Link
            to="/support"
            className="inline-flex items-center gap-2 px-4 py-2 rounded-full bg-violet-600/25 border border-violet-400/40 text-xs font-mono text-white hover:bg-violet-600/40 transition-colors"
          >
            <ShieldCheck size={14} />
            <span>Contact Onboarding Support</span>
            <ArrowRight size={13} />
          </Link>
        </div>
      </LegalSection>
    </LegalPageLayout>
  );
};
