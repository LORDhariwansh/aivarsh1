import React, { useCallback, useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  AlertCircle,
  ArrowRight,
  Building2,
  CheckCircle2,
  Clock,
  Database,
  ExternalLink,
  Hash,
  Loader2,
  MessageSquare,
  Phone,
  RefreshCw,
  ShieldCheck,
  Smartphone,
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
type CoexistenceStatus =
  | 'not_applicable'
  | 'pending_verification'
  | 'connected'
  | 'offboarded'
  | 'disconnected'
  | 'unconfirmed';
type ContactsSyncStatus =
  | 'not_started'
  | 'requested'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'expired';
type HistorySyncStatus =
  | 'not_requested'
  | 'declined'
  | 'requested'
  | 'in_progress'
  | 'completed'
  | 'failed'
  | 'expired';

interface IntegrationSummary {
  integrationId: string;
  tenantId: string;
  tenantName?: string;
  status: IntegrationStatus;
  onboardingMethod?: 'oauth' | 'embedded_signup' | 'coexistence';
  coexistenceConfirmed?: boolean;
  coexistenceStatus?: CoexistenceStatus;
  isOnBizApp?: boolean;
  platformType?: string;
  businessName?: string;
  businessPortfolioId?: string;
  wabaId?: string;
  phoneNumberId?: string;
  displayPhoneNumber?: string;
  webhookSubscribed: boolean;
  syncDeadlineAt?: string;
  contactsSyncStatus?: ContactsSyncStatus;
  contactsSyncRequestId?: string;
  contactsSyncRequestedAt?: string;
  contactsSyncCompletedAt?: string;
  historySyncConsented?: boolean;
  historySyncStatus?: HistorySyncStatus;
  historySyncRequestId?: string;
  historySyncProgress?: number;
  historySyncPhase?: number;
  historySyncChunkOrder?: number;
  historySyncRequestedAt?: string;
  historySyncCompletedAt?: string;
  lastSyncError?: string;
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
  connected?: boolean;
  coexistenceConfirmed?: boolean;
  webhookSubscribed?: boolean;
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

function formatIsoDate(iso?: string, fallback = 'Not scheduled'): string {
  if (!iso) return fallback;
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  return new Date(ts).toLocaleString();
}

function formatSyncLabel(value?: string): string {
  if (!value) return 'Not Started';
  return value
    .split('_')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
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

  const [allowCoexistence, setAllowCoexistence] = useState<boolean>(true);
  const [syncHistoryConsent, setSyncHistoryConsent] = useState<boolean>(false);
  const [isLoadingStatus, setIsLoadingStatus] = useState<boolean>(true);
  const [isSdkReady, setIsSdkReady] = useState<boolean>(false);
  const [sdkError, setSdkError] = useState<string | null>(null);
  const [isConnecting, setIsConnecting] = useState<boolean>(false);
  const [isVerifyingStatus, setIsVerifyingStatus] = useState<boolean>(false);
  const [isRequestingSync, setIsRequestingSync] = useState<boolean>(false);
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
          'You can connect directly using the Meta Embedded Signup v5 button below without leaving this page.',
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
    (
      targetTenantId: string,
      responseOk: boolean,
      status: number,
      data: EmbeddedSignupInitPayload
    ) => {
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
        graphApiVersion: DEFAULT_META_GRAPH_API_VERSION,
      });
    },
    []
  );

  const fetchIntegrationStatus = useCallback(
    async (targetTenantId: string) => {
      setIsLoadingStatus(true);
      try {
        const existingToken = getStoredTenantSession(targetTenantId);
        const headers: Record<string, string> = { Accept: 'application/json' };
        if (existingToken) {
          headers['X-Tenant-Session'] = existingToken;
        }

        const response = await fetch(
          `${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup?tenantId=${encodeURIComponent(
            targetTenantId
          )}`,
          {
            method: 'GET',
            headers,
            credentials: 'include',
          }
        );

        const data = (await response.json()) as EmbeddedSignupInitPayload;
        applyFetchedPayload(targetTenantId, response.ok, response.status, data);
      } catch {
        setBanner({
          tone: 'error',
          title: 'API Connection Error',
          message: `Unable to reach ${API_BASE_URL} to initialize WhatsApp Embedded Signup.`,
        });
      } finally {
        setIsLoadingStatus(false);
      }
    },
    [applyFetchedPayload]
  );

  useEffect(() => {
    let cancelled = false;
    const existingToken = getStoredTenantSession(tenantId);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (existingToken) {
      headers['X-Tenant-Session'] = existingToken;
    }

    fetch(
      `${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup?tenantId=${encodeURIComponent(tenantId)}`,
      {
        method: 'GET',
        headers,
        credentials: 'include',
      }
    )
      .then(async (response) => {
        const data = (await response.json()) as EmbeddedSignupInitPayload;
        if (!cancelled) {
          applyFetchedPayload(tenantId, response.ok, response.status, data);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setBanner({
            tone: 'error',
            title: 'API Connection Error',
            message: `Unable to reach ${API_BASE_URL} to initialize WhatsApp Embedded Signup.`,
          });
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsLoadingStatus(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [tenantId, applyFetchedPayload]);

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
        message:
          'Workspace ID may contain only letters, numbers, hyphens, and underscores (1-64 chars).',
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

    // Launch Meta Embedded Signup v5 synchronously inside user click gesture
    launchEmbeddedSignupFlow({
      configId: sdkConfig.configId,
      featureMode: allowCoexistence ? 'coexistence_v5' : 'cloud_api_only_v5',
    })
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
            messagingAccountIds: launchResult.messagingAccountIds,
            phoneNumberId: launchResult.phoneNumberId,
            businessPortfolioId: launchResult.businessPortfolioId,
            onboardingEvent: launchResult.onboardingEvent,
            isOnBizApp: launchResult.isOnBizApp,
            syncHistoryConsent,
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
        const verifiedCoexistence = data.integration.coexistenceConfirmed === true;
        setBanner({
          tone:
            data.connected &&
            data.webhookSubscribed &&
            (!data.warnings || data.warnings.length === 0)
              ? 'success'
              : 'warning',
          title: verifiedCoexistence
            ? 'WhatsApp Business App Coexistence Connected'
            : data.connected
            ? 'WhatsApp Cloud API Connected'
            : 'Authorized — Phone Binding Required',
          message:
            (verifiedCoexistence
              ? 'Meta confirmed your phone number is active on both the WhatsApp Business app and Cloud API. Keep WhatsApp Business open on your phone while contacts/history sync finishes.'
              : 'Your WhatsApp credentials are connected and encrypted on AI VARSH servers.') +
            warningText,
          requestId: data.requestId,
        });
        setIsConnecting(false);
      })
      .catch((err) => {
        setBanner({
          tone: 'error',
          title: 'Embedded Signup Error',
          message:
            err instanceof Error ? err.message : 'Unexpected error launching Meta Embedded Signup.',
        });
        setIsConnecting(false);
      });
  };

  const handlePatchAction = async (
    action: 'verify_status' | 'sync_contacts' | 'sync_history',
    consent?: boolean
  ) => {
    if (!sessionToken) {
      setBanner({
        tone: 'error',
        title: 'Session Expired',
        message: 'Reload workspace status before requesting Meta verification or sync.',
      });
      return;
    }

    if (action === 'verify_status') {
      setIsVerifyingStatus(true);
    } else {
      setIsRequestingSync(true);
    }
    setBanner(null);

    try {
      const response = await fetch(`${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Tenant-Session': sessionToken,
        },
        credentials: 'include',
        body: JSON.stringify({
          tenantId,
          action,
          ...(consent !== undefined ? { consent } : {}),
        }),
      });

      const data = (await response.json()) as EmbeddedSignupCompletePayload & {
        syncRequestId?: string;
      };
      if (data.integration) {
        setIntegration(data.integration);
      }

      if (!response.ok || !data.success) {
        setBanner({
          tone: 'error',
          title: action === 'verify_status' ? 'Verification Failed' : 'Synchronization Rejected',
          message: data.error?.message || 'Unable to complete action with Meta Graph API.',
          requestId: data.requestId,
        });
        return;
      }

      if (action === 'verify_status') {
        const confirmed = data.integration?.coexistenceConfirmed === true;
        setBanner({
          tone: confirmed ? 'success' : 'info',
          title: confirmed ? 'Coexistence Confirmed by Meta' : 'Account Status Refreshed',
          message: confirmed
            ? `Meta confirmed is_on_biz_app=true and platform_type=${
                data.integration?.platformType ?? 'CLOUD_API'
              }.`
            : `Meta reported is_on_biz_app=${String(
                data.integration?.isOnBizApp ?? false
              )} and platform_type=${data.integration?.platformType ?? 'unknown'}.`,
          requestId: data.requestId,
        });
      } else {
        setBanner({
          tone: 'success',
          title:
            action === 'sync_history'
              ? 'Consented Chat History Sync Initiated'
              : 'Contacts Sync Initiated',
          message: `Meta accepted the sync job (Request ID: ${
            data.syncRequestId ?? 'recorded'
          }). Keep the WhatsApp Business app open on your phone while chunks stream in.`,
          requestId: data.requestId,
        });
      }
    } catch {
      setBanner({
        tone: 'error',
        title: 'Network Error',
        message: 'Unable to communicate with AI VARSH backend API.',
      });
    } finally {
      setIsVerifyingStatus(false);
      setIsRequestingSync(false);
    }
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
        `${API_BASE_URL}/api/v1/whatsapp-ai/embedded-signup?tenantId=${encodeURIComponent(
          tenantId
        )}`,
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
        title: 'AI VARSH Integration Disconnected',
        message:
          (data.metaWebhookUnsubscribed
            ? 'AI VARSH removed its webhook subscription and wiped stored tokens without altering your WhatsApp Business mobile app. '
            : 'Stored tokens were revoked locally without deleting your WhatsApp account. ') +
          'To unlink the Cloud API companion directly on your phone, open WhatsApp Business → Settings → Account → Business Platform → Disconnect.',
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
  const isCoexistenceConfirmed = integration?.coexistenceConfirmed === true;
  const isCoexistenceOffboarded = integration?.coexistenceStatus === 'offboarded';
  const hasDisconnectableRecord = isConnected || isPendingBinding;
  const showCoexistenceSyncCard =
    hasDisconnectableRecord &&
    (isCoexistenceConfirmed ||
      integration?.onboardingMethod === 'coexistence' ||
      integration?.coexistenceStatus === 'pending_verification' ||
      integration?.coexistenceStatus === 'unconfirmed' ||
      isCoexistenceOffboarded);

  const canTriggerContactsSync =
    isCoexistenceConfirmed &&
    !integration?.contactsSyncRequestId &&
    integration?.contactsSyncStatus !== 'completed' &&
    integration?.contactsSyncStatus !== 'expired';

  const canTriggerHistorySync =
    isCoexistenceConfirmed &&
    !integration?.historySyncRequestId &&
    integration?.historySyncStatus !== 'completed' &&
    integration?.historySyncStatus !== 'expired';

  const historyProgress = integration?.historySyncProgress ?? 0;
  const fallbackOAuthStartUrl = `${API_BASE_URL}/api/v1/whatsapp-ai/oauth/start?tenantId=${encodeURIComponent(
    tenantId
  )}`;

  return (
    <LegalPageLayout
      eyebrow="WhatsApp Coexistence & Cloud API"
      title={
        isConnected && isCoexistenceConfirmed
          ? 'WhatsApp Business App + AI VARSH Connected'
          : isConnected
          ? 'WhatsApp Cloud API Connected'
          : 'Connect Your Existing WhatsApp Business App'
      }
      summary="Connect your existing WhatsApp Business app phone number to AI VARSH using Meta Embedded Signup v5 — keep WhatsApp Business on your phone for normal 1:1 conversations without uninstalling or losing chats."
      lastUpdated="December 11, 2026"
      seoTitle="Connect WhatsApp Business App Coexistence | AI VARSH"
      seoDescription="Connect an existing WhatsApp Business app number to AI VARSH via Meta Coexistence without losing mobile app access, contacts, or 1:1 messaging."
      canonicalPath="/whatsapp-connect"
    >
      {/* Coexistence Explainer Callout */}
      <div className="p-5 sm:p-6 rounded-2xl bg-violet-950/25 border border-violet-400/25 flex items-start gap-4">
        <div className="w-10 h-10 rounded-xl bg-violet-600/25 text-lavender flex items-center justify-center shrink-0">
          <Smartphone size={20} />
        </div>
        <div className="text-sm text-text-secondary font-light leading-relaxed space-y-1.5">
          <p className="font-display font-semibold text-white">
            Keep Using WhatsApp Business Normally on Your Phone
          </p>
          <p>
            With Meta&apos;s <span className="text-white font-medium">WhatsApp Coexistence</span>{' '}
            (Embedded Signup v5), your clinic or team continues replying 1-on-1 from the WhatsApp
            Business mobile app without uninstalling it. Messages typed on your phone are mirrored as{' '}
            <span className="font-mono text-xs text-lavender">smb_message_echoes</span> and will
            never trigger automated AI reply loops.
          </p>
        </div>
      </div>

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
            className="px-3.5 py-2 rounded-xl bg-white/[0.07] hover:bg-white/[0.12] border border-white/15 text-xs font-mono text-white transition-colors cursor-pointer"
          >
            Load
          </button>
          <button
            type="button"
            onClick={() => void fetchIntegrationStatus(tenantId)}
            aria-label="Refresh integration status"
            title="Refresh integration status"
            className="p-2 rounded-xl bg-white/[0.05] hover:bg-white/[0.1] border border-white/10 text-text-secondary hover:text-white transition-colors cursor-pointer"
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
                {hasDisconnectableRecord && (
                  <span
                    className={`px-2.5 py-0.5 rounded-full text-[11px] font-mono uppercase tracking-wider border ${
                      isCoexistenceConfirmed
                        ? 'bg-violet-500/20 border-violet-400/40 text-lavender'
                        : isCoexistenceOffboarded
                        ? 'bg-amber-500/15 border-amber-400/35 text-amber-300'
                        : 'bg-white/[0.05] border-white/10 text-text-dim'
                    }`}
                  >
                    {isCoexistenceConfirmed
                      ? 'App + AI Coexistence Verified'
                      : isCoexistenceOffboarded
                      ? 'Coexistence Offboarded'
                      : integration?.coexistenceStatus === 'pending_verification'
                      ? 'Coexistence Pending'
                      : integration?.coexistenceStatus === 'unconfirmed'
                      ? 'Coexistence Unconfirmed'
                      : 'Cloud API Standard'}
                  </span>
                )}
              </div>
              <p className="text-sm text-text-secondary font-light mt-1.5 max-w-2xl">
                {isCoexistenceConfirmed
                  ? 'WhatsApp Business App and AI VARSH Cloud API are connected together. Mobile 1:1 replies are mirrored safely without AI reply loops.'
                  : isConnected
                  ? 'Incoming WhatsApp messages to this number route through AI VARSH webhook verification and Gemini automation.'
                  : 'Connect your existing WhatsApp Business mobile app number (v2.24.17+) or a Cloud API number using Meta Embedded Signup v5.'}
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
                  <span>Connecting via Meta v5...</span>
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

            {hasDisconnectableRecord && (
              <button
                type="button"
                onClick={() => void handlePatchAction('verify_status')}
                disabled={isVerifyingStatus}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-full bg-white/[0.06] hover:bg-white/[0.12] border border-white/15 text-xs font-mono text-white transition-colors cursor-pointer"
              >
                {isVerifyingStatus ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <RefreshCw size={13} />
                )}
                <span>Verify Coexistence Status</span>
              </button>
            )}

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

        {/* Onboarding Preferences & Consent Checkboxes */}
        <div className="mt-5 p-4 rounded-xl bg-black/25 border border-white/[0.07] space-y-2.5 text-xs text-text-secondary">
          <label className="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={allowCoexistence}
              onChange={(e) => setAllowCoexistence(e.target.checked)}
              className="mt-0.5 rounded border-white/25 bg-black/50 text-violet-500 focus:ring-violet-500"
            />
            <span>
              <span className="text-white font-medium">
                Connect existing WhatsApp Business App (Coexistence v5)
              </span>{' '}
              — Recommended so you keep normal 1:1 messaging on your mobile app. Uncheck only for a
              dedicated Cloud-API-only number.
            </span>
          </label>
          <label className="flex items-start gap-2.5 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={syncHistoryConsent}
              onChange={(e) => setSyncHistoryConsent(e.target.checked)}
              className="mt-0.5 rounded border-white/25 bg-black/50 text-violet-500 focus:ring-violet-500"
            />
            <span>
              <span className="text-white font-medium">
                I consent to import up to 6 months (180 days) of existing 1:1 WhatsApp chat history
              </span>{' '}
              (optional; contacts still sync separately via{' '}
              <span className="font-mono text-lavender">smb_app_state_sync</span> and historical
              messages never trigger AI replies).
            </span>
          </label>
        </div>

        {/* Inline Disconnect Confirmation */}
        {confirmDisconnect && (
          <div className="mt-5 p-4 rounded-xl bg-rose-950/35 border border-rose-400/35 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="text-xs sm:text-sm text-rose-100 space-y-1">
              <p>
                Disconnect AI VARSH from workspace{' '}
                <span className="font-mono font-semibold">{tenantId}</span>?
              </p>
              <p className="text-xs text-rose-200/80">
                This stops AI replies, unsubscribes our app webhooks, and clears encrypted tokens. It
                never deletes or deregisters your WhatsApp number or removes WhatsApp Business from
                your phone.
              </p>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setConfirmDisconnect(false)}
                disabled={isDisconnecting}
                className="px-3.5 py-1.5 rounded-full border border-white/15 text-xs font-mono text-text-secondary hover:text-white transition-colors cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleDisconnect()}
                disabled={isDisconnecting}
                className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-rose-600 hover:bg-rose-500 text-xs font-mono font-semibold text-white transition-colors cursor-pointer"
              >
                {isDisconnecting ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : (
                  <Unplug size={13} />
                )}
                <span>{isDisconnecting ? 'Disconnecting...' : 'Confirm Disconnect'}</span>
              </button>
            </div>
          </div>
        )}

        {/* Connected Account Details Grid */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mt-6">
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
              <span>WABA / Messaging Account</span>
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

          <div className="p-4 rounded-xl bg-black/30 border border-white/[0.07]">
            <div className="flex items-center gap-2 text-[11px] font-mono uppercase tracking-wider text-lavender">
              <Smartphone size={13} />
              <span>Meta Coexistence Flags</span>
            </div>
            <p className="text-sm font-mono text-white mt-2">
              is_on_biz_app:{' '}
              {integration?.isOnBizApp === undefined
                ? 'Unverified'
                : String(integration.isOnBizApp)}
            </p>
            <p className="text-[11px] font-mono text-text-dim mt-1">
              platform_type: {integration?.platformType || '—'}
            </p>
          </div>
        </div>

        {/* Synchronization Status Card */}
        {showCoexistenceSyncCard && (
          <div className="mt-5 p-5 rounded-xl bg-black/35 border border-white/[0.08] space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-sm font-display font-semibold text-white">
                <Database size={16} className="text-lavender" />
                <span>Coexistence Contacts &amp; History Synchronization</span>
              </div>
              {integration?.syncDeadlineAt && (
                <div className="flex items-center gap-1.5 text-xs font-mono text-amber-200/90">
                  <Clock size={13} />
                  <span>24h Sync Deadline: {formatIsoDate(integration.syncDeadlineAt)}</span>
                </div>
              )}
            </div>

            <p className="text-xs text-text-secondary font-light">
              Keep your <span className="text-white font-medium">WhatsApp Business app open</span>{' '}
              and connected to the internet on your phone while Meta delivers contacts and history
              chunks. Each sync type runs once within 24 hours of onboarding.
            </p>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {/* Contacts Sync */}
              <div className="p-4 rounded-xl bg-white/[0.02] border border-white/[0.06] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-mono uppercase tracking-wider text-lavender">
                    Contacts Sync (smb_app_state_sync)
                  </span>
                  <span className="text-xs font-mono text-white">
                    {formatSyncLabel(integration?.contactsSyncStatus)}
                  </span>
                </div>
                <p className="text-[11px] font-mono text-text-dim break-all">
                  Request ID: {integration?.contactsSyncRequestId || 'Pending initiation'}
                </p>
                {canTriggerContactsSync && (
                  <button
                    type="button"
                    disabled={isRequestingSync}
                    onClick={() => void handlePatchAction('sync_contacts')}
                    className="mt-1 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-violet-600/30 hover:bg-violet-600/50 border border-violet-400/40 text-xs font-mono text-white transition-colors cursor-pointer"
                  >
                    {isRequestingSync ? <Loader2 size={12} className="animate-spin" /> : null}
                    <span>Start Contacts Sync</span>
                  </button>
                )}
              </div>

              {/* History Sync */}
              <div className="p-4 rounded-xl bg-white/[0.02] border border-white/[0.06] space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-mono uppercase tracking-wider text-lavender">
                    History Sync (180-Day 1:1 Chats)
                  </span>
                  <span className="text-xs font-mono text-white">
                    {formatSyncLabel(integration?.historySyncStatus)} ({historyProgress}%)
                  </span>
                </div>
                <div className="w-full h-1.5 rounded-full bg-white/10 overflow-hidden">
                  <div
                    className="h-full bg-gradient-to-r from-violet-500 to-emerald-400 transition-all"
                    style={{ width: `${historyProgress}%` }}
                  />
                </div>
                <p className="text-[11px] font-mono text-text-dim break-all">
                  Request ID: {integration?.historySyncRequestId || 'Not initiated'}
                  {integration?.historySyncPhase !== undefined
                    ? ` · Phase ${integration.historySyncPhase} / Chunk ${
                        integration.historySyncChunkOrder ?? 0
                      }`
                    : ''}
                </p>
                {canTriggerHistorySync && (
                  <button
                    type="button"
                    disabled={isRequestingSync}
                    onClick={() => void handlePatchAction('sync_history', true)}
                    className="mt-1 inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-violet-600/30 hover:bg-violet-600/50 border border-violet-400/40 text-xs font-mono text-white transition-colors cursor-pointer"
                  >
                    {isRequestingSync ? <Loader2 size={12} className="animate-spin" /> : null}
                    <span>Consent &amp; Start History Sync</span>
                  </button>
                )}
              </div>
            </div>

            {integration?.lastSyncError && (
              <p className="text-xs font-mono text-amber-300">
                Latest Meta sync note: {integration.lastSyncError}
              </p>
            )}
          </div>
        )}

        <div className="mt-4 pt-4 border-t border-white/[0.06] flex flex-wrap items-center justify-between gap-3 text-xs text-text-dim font-mono">
          <span>
            Meta App: {sdkConfig.appId} · Config: {sdkConfig.configId} · Embedded Signup v5 (SDK{' '}
            {sdkConfig.graphApiVersion})
          </span>
          <span>
            Token Expiry:{' '}
            {formatIsoDate(integration?.expiresAt, 'Not applicable / Long-lived system token')}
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

      <LegalSection number="01" title="Coexistence Synchronization & Disconnect Rules">
        <ul className="list-disc pl-5 space-y-2">
          <li>
            Your WhatsApp Business mobile app stays active alongside AI VARSH Cloud API when
            Coexistence is verified (<span className="font-mono text-white">is_on_biz_app=true</span>{' '}
            and <span className="font-mono text-white">platform_type=CLOUD_API</span>).
          </li>
          <li>
            Outbound messages you send from the mobile app arrive as{' '}
            <span className="font-mono text-white">smb_message_echoes</span> and are logged without
            triggering AI replies, preventing automated reply loops.
          </li>
          <li>
            Chat history sync is strictly opt-in, runs once within 24 hours of onboarding, covers
            1:1 chats up to 180 days, and does not import group chats. Keep WhatsApp Business open on
            your phone until synchronization reaches 100%.
          </li>
          <li>
            Disconnecting AI VARSH never deletes or deregisters your phone number or mobile app. To
            completely unlink your phone from Business Platform, open{' '}
            <span className="text-white font-medium">
              WhatsApp Business → Settings → Account → Business Platform → Disconnect
            </span>
            .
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
