import { Injectable, inject, signal, computed } from '@angular/core';
import {
  CategorizedEmail,
  CategoryId,
  GmailAccount,
  InlineImageRef,
  OAuthClientConfig,
  OfflineEmailMutation,
  OutboundEmailRequest,
  RawEmailMessage,
  SentEmailRecord,
  SyncProgress,
} from '../models/mail.model';
import { CategoryRegistryService } from './category-registry.service';

const ACCOUNTS_STORAGE_KEY = 'mail_forge_accounts';
const OAUTH_CONFIG_STORAGE_KEY = 'mail_forge_oauth_config';
const MESSAGES_CACHE_STORAGE_KEY = 'mail_forge_messages_cache';
const OFFLINE_QUEUE_STORAGE_KEY = 'mail_forge_offline_queue';

const ACCOUNT_PALETTE = [
  '#2563eb',
  '#7c3aed',
  '#059669',
  '#d97706',
  '#dc2626',
  '#0891b2',
];

@Injectable({
  providedIn: 'root',
})
export class GmailApiService {
  private readonly categoryRegistry = inject(CategoryRegistryService);

  readonly oauthConfig = signal<OAuthClientConfig>(this.loadOAuthConfig());
  readonly accounts = signal<GmailAccount[]>(this.loadAccounts());
  readonly rawMessages = signal<RawEmailMessage[]>(this.loadCachedMessages());
  readonly sentMessages = signal<SentEmailRecord[]>([]);
  readonly offlineQueue = signal<OfflineEmailMutation[]>(this.loadOfflineQueue());
  readonly pendingOfflineActionsCount = computed(() => this.offlineQueue().length);
  readonly isSyncing = signal<boolean>(false);
  readonly syncProgress = signal<SyncProgress | null>(null);
  readonly lastSyncTime = signal<string | null>(null);
  readonly syncError = signal<string | null>(null);
  private readonly resolvingInlineIds = new Set<string>();
  /** Configurable pacing/backoff timings (overridable in unit tests). */
  retryBaseDelayMs = 400;
  batchPacingMs = 120;

  readonly categorizedEmails = computed<CategorizedEmail[]>(() => {
    // Re-evaluate whenever rawMessages or custom category plugins change
    this.categoryRegistry.plugins();
    return this.rawMessages()
      .filter((msg) => !msg.archived)
      .sort(
        (a, b) =>
          new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
      )
      .map((msg) => this.categoryRegistry.categorize(msg));
  });

  saveOAuthConfig(config: OAuthClientConfig): void {
    const normalized: OAuthClientConfig = {
      clientId: config.clientId.trim(),
      clientSecret: config.clientSecret.trim(),
      redirectUri:
        config.redirectUri.trim() || window.location.origin + window.location.pathname,
    };
    this.oauthConfig.set(normalized);
    try {
      localStorage.setItem(OAUTH_CONFIG_STORAGE_KEY, JSON.stringify(normalized));
    } catch {
      // Ignore storage error
    }
  }

  buildGoogleOAuthUrl(loginHint?: string): string {
    const cfg = this.oauthConfig();
    const defaultRedirect =
      typeof window !== 'undefined'
        ? window.location.origin + window.location.pathname
        : 'http://localhost:4205/';
    const params = new URLSearchParams({
      client_id: cfg.clientId,
      redirect_uri: cfg.redirectUri || defaultRedirect,
      response_type: 'code',
      scope:
        'https://www.googleapis.com/auth/gmail.modify https://www.googleapis.com/auth/userinfo.email',
      access_type: 'offline',
      prompt: 'consent',
      include_granted_scopes: 'true',
    });
    if (loginHint) {
      params.set('login_hint', loginHint);
    }
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
  }

  async handleOAuthCallbackIfPresent(): Promise<GmailAccount | null> {
    const params = new URLSearchParams(window.location.search);
    const code = params.get('code');
    if (!code) return null;

    // Clean URL query params immediately so refresh doesn't re-submit code
    window.history.replaceState({}, document.title, window.location.pathname);
    return this.exchangeCodeForAccount(code);
  }

  async exchangeCodeForAccount(code: string): Promise<GmailAccount> {
    const cfg = this.oauthConfig();
    if (!cfg.clientId || !cfg.clientSecret) {
      throw new Error('Configure OAuth Client ID and Client Secret first.');
    }

    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        redirect_uri:
          cfg.redirectUri || window.location.origin + window.location.pathname,
        grant_type: 'authorization_code',
      }),
    });

    if (!tokenRes.ok) {
      const errText = await tokenRes.text();
      throw new Error(`OAuth token exchange failed: ${errText}`);
    }

    const tokenData = await tokenRes.json();
    const accessToken: string = tokenData.access_token;
    const refreshToken: string | undefined = tokenData.refresh_token;
    const expiresIn: number = tokenData.expires_in || 3600;

    // Fetch Gmail profile to get email address & historyId
    const profileRes = await fetch(
      'https://gmail.googleapis.com/gmail/v1/users/me/profile',
      {
        headers: { Authorization: `Bearer ${accessToken}` },
      }
    );
    if (!profileRes.ok) {
      throw new Error('Failed to fetch Gmail profile after authentication.');
    }
    const profile = await profileRes.json();
    const email: string = profile.emailAddress;

    const existing = this.accounts().find(
      (a) => a.email.toLowerCase() === email.toLowerCase()
    );
    const color =
      existing?.color ||
      ACCOUNT_PALETTE[this.accounts().length % ACCOUNT_PALETTE.length];

    const account: GmailAccount = {
      id: existing?.id || `acct_${email.replace(/[^a-z0-9]/gi, '_').toLowerCase()}`,
      email,
      label: existing?.label || email.split('@')[0],
      color,
      accessToken,
      refreshToken: refreshToken || existing?.refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      lastHistoryId: profile.historyId,
      isDemo: false,
    };

    this.upsertAccount(account);
    this.isSyncing.set(true);
    this.syncError.set(null);
    this.syncProgress.set({
      accountsCompleted: 0,
      accountsTotal: 1,
      pagesFetched: 0,
      messagesFetched: 0,
      messagesTotal: 0,
      phase: 'listing',
      currentAccount: account.label,
    });
    try {
      await this.syncAccountMessages(account);
      this.lastSyncTime.set(new Date().toLocaleTimeString());
    } finally {
      this.isSyncing.set(false);
      this.syncProgress.set(null);
    }
    return account;
  }

  upsertAccount(account: GmailAccount): void {
    const updated = [
      ...this.accounts().filter((a) => a.id !== account.id),
      account,
    ];
    this.accounts.set(updated);
    this.saveAccounts(updated);
  }

  removeAccount(accountId: string): void {
    const updated = this.accounts().filter((a) => a.id !== accountId);
    this.accounts.set(updated);
    this.saveAccounts(updated);

    const remainingMessages = this.rawMessages().filter(
      (m) => m.accountId !== accountId
    );
    this.rawMessages.set(remainingMessages);
    this.saveCachedMessages(remainingMessages);
  }

  async ensureValidAccessToken(
    account: GmailAccount,
    forceRefresh = false
  ): Promise<string> {
    if (account.isDemo) {
      return 'demo-token';
    }
    const latest =
      this.accounts().find((a) => a.id === account.id) || account;
    if (
      !forceRefresh &&
      latest.accessToken &&
      latest.expiresAt &&
      Date.now() < latest.expiresAt - 60_000
    ) {
      return latest.accessToken;
    }

    if (!latest.refreshToken) {
      throw new Error(
        `Missing refresh token for ${latest.email}. Re-connect with prompt=consent.`
      );
    }

    const cfg = this.oauthConfig();
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: latest.refreshToken,
        grant_type: 'refresh_token',
      }),
    });

    if (!res.ok) {
      throw new Error(`Token refresh failed for ${latest.email}`);
    }

    const data = await res.json();
    const updatedAccount: GmailAccount = {
      ...latest,
      accessToken: data.access_token,
      expiresAt: Date.now() + (data.expires_in || 3600) * 1000,
    };
    this.upsertAccount(updatedAccount);
    return updatedAccount.accessToken!;
  }

  async syncAllAccounts(): Promise<void> {
    this.isSyncing.set(true);
    this.syncError.set(null);
    const liveAccounts = this.accounts().filter((a) => !a.isDemo);
    this.syncProgress.set({
      accountsCompleted: 0,
      accountsTotal: liveAccounts.length,
      pagesFetched: 0,
      messagesFetched: 0,
      messagesTotal: 0,
      phase: 'listing',
    });

    const errors: string[] = [];
    try {
      // Flush any offline-queued archives/stars/reads to Gmail before pulling fresh state
      if (this.offlineQueue().length > 0) {
        await this.flushOfflineQueue();
      }

      // Sync accounts sequentially so multiple accounts sharing one GCP OAuth client
      // never pile up simultaneous bursts against Gmail's per-second rate limits.
      for (const acct of liveAccounts) {
        this.syncProgress.update((p) =>
          p ? { ...p, phase: 'listing', currentAccount: acct.label } : p
        );
        try {
          await this.syncAccountMessages(acct);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${acct.email}: ${msg}`);
        } finally {
          this.syncProgress.update((p) =>
            p ? { ...p, accountsCompleted: p.accountsCompleted + 1 } : p
          );
        }
      }
      if (errors.length > 0) {
        this.syncError.set(errors.join('; '));
      }
      this.lastSyncTime.set(new Date().toLocaleTimeString());
    } finally {
      this.isSyncing.set(false);
      this.syncProgress.set(null);
    }
  }

  async syncAccountMessages(account: GmailAccount): Promise<void> {
    if (account.isDemo) return;

    const allRefs: Array<{ id: string; threadId: string }> = [];
    const seenIds = new Set<string>();
    const unreadIds = new Set<string>();

    const addPageRefs = (
      pageRefs: Array<{ id: string; threadId: string }>,
      markAsUnread: boolean
    ): number => {
      let newlyDiscovered = 0;
      for (const ref of pageRefs) {
        if (!ref?.id) continue;
        if (markAsUnread) {
          unreadIds.add(ref.id);
        }
        if (!seenIds.has(ref.id)) {
          seenIds.add(ref.id);
          allRefs.push(ref);
          newlyDiscovered++;
        }
      }
      return newlyDiscovered;
    };

    // 1A. Full unbounded pagination of ALL unread inbox messages (even buried years back)
    //     Uses Gmail's authoritative labelIds index with maxResults=500 per page.
    let unreadPageToken: string | undefined;
    do {
      const params = new URLSearchParams();
      params.append('labelIds', 'INBOX');
      params.append('labelIds', 'UNREAD');
      params.set('maxResults', '500');
      if (unreadPageToken) {
        params.set('pageToken', unreadPageToken);
      }

      const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?${params.toString()}`;
      const listRes = await this.authorizedFetchWithRetry(listUrl, {}, account);
      if (!listRes.ok) {
        throw new Error(
          `Failed to list unread inbox messages for ${account.email} (HTTP ${listRes.status})`
        );
      }

      const listData = await listRes.json();
      const pageRefs: Array<{ id: string; threadId: string }> =
        listData.messages || [];
      const newlyDiscovered = addPageRefs(pageRefs, true);

      unreadPageToken = listData.nextPageToken || undefined;
      this.syncProgress.update((p) =>
        p
          ? {
              ...p,
              phase: 'listing',
              pagesFetched: p.pagesFetched + 1,
              messagesTotal: p.messagesTotal + newlyDiscovered,
            }
          : p
      );
    } while (unreadPageToken);

    // 1B. Also fetch recent INBOX messages (including READ emails still sitting in your real inbox)
    //     so read inbox emails and messages expanded in Mail Forge never disappear on sync.
    const recentParams = new URLSearchParams();
    recentParams.append('labelIds', 'INBOX');
    recentParams.set('maxResults', '500');
    const recentUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?${recentParams.toString()}`;
    const recentRes = await this.authorizedFetchWithRetry(recentUrl, {}, account);
    if (recentRes.ok) {
      const recentData = await recentRes.json();
      const recentRefs: Array<{ id: string; threadId: string }> =
        recentData.messages || [];
      const newlyDiscovered = addPageRefs(recentRefs, false);
      this.syncProgress.update((p) =>
        p
          ? {
              ...p,
              pagesFetched: p.pagesFetched + 1,
              messagesTotal: p.messagesTotal + newlyDiscovered,
            }
          : p
      );
    }

    // 2. Reuse cached immutable payloads for already-synced messages while refreshing read/unread flags
    const existingById = new Map<string, RawEmailMessage>();
    for (const msg of this.rawMessages()) {
      if (msg.accountId === account.id) {
        existingById.set(msg.id, msg);
      }
    }

    const resolvedById = new Map<string, RawEmailMessage>();
    const refsToFetch: Array<{ id: string; threadId: string }> = [];
    for (const ref of allRefs) {
      const cached = existingById.get(ref.id);
      if (cached) {
        resolvedById.set(ref.id, {
          ...cached,
          unread: unreadIds.has(ref.id),
          archived: false,
        });
      } else {
        refsToFetch.push(ref);
      }
    }

    if (resolvedById.size > 0) {
      this.syncProgress.update((p) =>
        p ? { ...p, messagesFetched: p.messagesFetched + resolvedById.size } : p
      );
    }

    // Helper to merge incrementally fetched messages into live UI state
    const flushAccountState = (pruneRemoved: boolean) => {
      this.rawMessages.update((current) => {
        const otherAccountMessages = current.filter(
          (m) => m.accountId !== account.id
        );
        if (pruneRemoved) {
          return [...otherAccountMessages, ...Array.from(resolvedById.values())];
        }
        const mergedForAcct = new Map<string, RawEmailMessage>();
        for (const msg of current) {
          if (msg.accountId === account.id) {
            mergedForAcct.set(msg.id, msg);
          }
        }
        for (const [id, msg] of resolvedById.entries()) {
          mergedForAcct.set(id, msg);
        }
        return [...otherAccountMessages, ...Array.from(mergedForAcct.values())];
      });
    };

    // 3. Fetch missing full message payloads in quota-safe batches with live UI streaming
    const FETCH_BATCH_SIZE = 6;
    const failedRefs: Array<{ id: string; threadId: string }> = [];

    this.syncProgress.update((p) => (p ? { ...p, phase: 'fetching' } : p));

    for (let i = 0; i < refsToFetch.length; i += FETCH_BATCH_SIZE) {
      const batch = refsToFetch.slice(i, i + FETCH_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (ref) => {
          try {
            const msgRes = await this.authorizedFetchWithRetry(
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=full`,
              {},
              account
            );
            if (msgRes.status === 404) {
              return { ref, message: null, permanentMiss: true };
            }
            if (!msgRes.ok) {
              return { ref, message: null, permanentMiss: false };
            }
            const msgJson = await msgRes.json();
            return {
              ref,
              message: this.parseGmailApiMessage(msgJson, account),
              permanentMiss: false,
            };
          } catch {
            return { ref, message: null, permanentMiss: false };
          }
        })
      );

      let batchSucceeded = 0;
      for (const item of batchResults) {
        if (item.message) {
          resolvedById.set(item.message.id, item.message);
          batchSucceeded++;
        } else if (!item.permanentMiss) {
          failedRefs.push(item.ref);
        }
      }

      this.syncProgress.update((p) =>
        p ? { ...p, messagesFetched: p.messagesFetched + batchSucceeded } : p
      );

      if (batchSucceeded > 0) {
        flushAccountState(false);
      }

      if (i + FETCH_BATCH_SIZE < refsToFetch.length && this.batchPacingMs > 0) {
        await this.delay(this.batchPacingMs);
      }
    }

    // 4. Automatic slower second-chance recovery pass for any transient/rate-limited failures
    const stillFailed: Array<{ id: string; threadId: string }> = [];
    if (failedRefs.length > 0) {
      this.syncProgress.update((p) => (p ? { ...p, phase: 'retrying' } : p));
      if (this.retryBaseDelayMs > 0) {
        await this.delay(Math.min(this.retryBaseDelayMs * 2, 1500));
      }

      const RECOVERY_BATCH_SIZE = 2;
      for (let i = 0; i < failedRefs.length; i += RECOVERY_BATCH_SIZE) {
        const batch = failedRefs.slice(i, i + RECOVERY_BATCH_SIZE);
        const results = await Promise.all(
          batch.map(async (ref) => {
            try {
              const msgRes = await this.authorizedFetchWithRetry(
                `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=full`,
                {},
                account,
                5
              );
              if (msgRes.status === 404) {
                return { ref, message: null, permanentMiss: true };
              }
              if (!msgRes.ok) {
                return { ref, message: null, permanentMiss: false };
              }
              const msgJson = await msgRes.json();
              return {
                ref,
                message: this.parseGmailApiMessage(msgJson, account),
                permanentMiss: false,
              };
            } catch {
              return { ref, message: null, permanentMiss: false };
            }
          })
        );

        let recovered = 0;
        for (const item of results) {
          if (item.message) {
            resolvedById.set(item.message.id, item.message);
            recovered++;
          } else if (!item.permanentMiss) {
            stillFailed.push(item.ref);
          }
        }

        if (recovered > 0) {
          this.syncProgress.update((p) =>
            p ? { ...p, messagesFetched: p.messagesFetched + recovered } : p
          );
          flushAccountState(false);
        }

        if (i + RECOVERY_BATCH_SIZE < failedRefs.length && this.batchPacingMs > 0) {
          await this.delay(this.batchPacingMs * 2);
        }
      }
    }

    // 5. Final atomic prune & persist (only prune after full listing succeeded)
    flushAccountState(true);
    this.saveCachedMessages(this.rawMessages());

    if (stillFailed.length > 0) {
      throw new Error(
        `Synced ${resolvedById.size} messages, but ${stillFailed.length} message(s) could not be fetched after retries`
      );
    }
  }

  private async authorizedFetchWithRetry(
    url: string,
    init: RequestInit,
    account: GmailAccount,
    maxRetries = 5
  ): Promise<Response> {
    let token = await this.ensureValidAccessToken(account);
    let refreshedOn401 = false;
    let attempt = 0;

    while (true) {
      let res: Response;
      try {
        res = await fetch(url, {
          ...init,
          headers: {
            ...(init.headers as Record<string, string> | undefined),
            Authorization: `Bearer ${token}`,
          },
        });
      } catch (err) {
        if (attempt < maxRetries) {
          await this.delay(this.computeBackoffMs(attempt));
          attempt++;
          continue;
        }
        throw err;
      }

      // Refresh access token once if it expired mid-sync
      if (res.status === 401 && !refreshedOn401 && account.refreshToken) {
        refreshedOn401 = true;
        token = await this.ensureValidAccessToken(account, true);
        continue;
      }

      const isTransientStatus =
        res.status === 429 ||
        res.status === 500 ||
        res.status === 502 ||
        res.status === 503 ||
        res.status === 504;

      let isRateLimited403 = false;
      if (res.status === 403 && attempt < maxRetries) {
        try {
          const clonedText = await res.clone().text();
          isRateLimited403 =
            /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|backendError/i.test(
              clonedText
            ) && !/dailyLimitExceeded/i.test(clonedText);
        } catch {
          isRateLimited403 = false;
        }
      }

      if ((isTransientStatus || isRateLimited403) && attempt < maxRetries) {
        const retryAfterHeader = res.headers.get('Retry-After');
        const retryAfterSec = retryAfterHeader ? Number(retryAfterHeader) : NaN;
        const waitMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(retryAfterSec * 1000, 10_000)
            : this.computeBackoffMs(attempt);
        await this.delay(waitMs);
        attempt++;
        continue;
      }

      return res;
    }
  }

  private computeBackoffMs(attempt: number): number {
    const base = this.retryBaseDelayMs * Math.pow(2, attempt);
    const jitter = Math.floor(Math.random() * Math.max(1, this.retryBaseDelayMs / 2));
    return Math.min(base + jitter, 8000);
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async fetchWithRetry(
    url: string,
    init: RequestInit,
    maxRetries = 4
  ): Promise<Response> {
    let attempt = 0;
    while (true) {
      const res = await fetch(url, init);
      if (
        (res.status === 429 || res.status === 503 || res.status === 500) &&
        attempt < maxRetries
      ) {
        await this.delay(this.computeBackoffMs(attempt));
        attempt++;
        continue;
      }
      return res;
    }
  }

  async archiveEmail(emailId: string): Promise<void> {
    const target = this.rawMessages().find((m) => m.id === emailId);
    if (!target) return;

    // Optimistic local state update
    const updated = this.rawMessages().map((m) =>
      m.id === emailId ? { ...m, archived: true, unread: false } : m
    );
    this.rawMessages.set(updated);
    this.saveCachedMessages(updated);

    const account = this.accounts().find((a) => a.id === target.accountId);
    if (account && !account.isDemo) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.enqueueOfflineMutation(account.id, 'archive', [target.id]);
        return;
      }
      try {
        await this.executeMutationOnGmail(account, 'archive', [target.id]);
      } catch (err) {
        console.error('Failed to sync archive to Gmail API; queuing for offline retry:', err);
        this.enqueueOfflineMutation(account.id, 'archive', [target.id]);
      }
    }
  }

  async archiveBatch(emailIds: string[]): Promise<void> {
    const idSet = new Set(emailIds);
    const targets = this.rawMessages().filter((m) => idSet.has(m.id));
    if (targets.length === 0) return;

    const updated = this.rawMessages().map((m) =>
      idSet.has(m.id) ? { ...m, archived: true, unread: false } : m
    );
    this.rawMessages.set(updated);
    this.saveCachedMessages(updated);

    // Group live messages by account for Gmail batchModify
    const byAccount = new Map<string, string[]>();
    for (const msg of targets) {
      const list = byAccount.get(msg.accountId) || [];
      list.push(msg.id);
      byAccount.set(msg.accountId, list);
    }

    for (const [accountId, ids] of byAccount.entries()) {
      const account = this.accounts().find((a) => a.id === accountId);
      if (account && !account.isDemo) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          this.enqueueOfflineMutation(account.id, 'archiveBatch', ids);
          continue;
        }
        try {
          await this.executeMutationOnGmail(account, 'archiveBatch', ids);
        } catch (err) {
          console.error('Failed batchArchive on Gmail API; queuing for offline retry:', err);
          this.enqueueOfflineMutation(account.id, 'archiveBatch', ids);
        }
      }
    }
  }

  async toggleStar(emailId: string): Promise<void> {
    const target = this.rawMessages().find((m) => m.id === emailId);
    if (!target) return;
    const nextStarred = !target.starred;
    const mutationKind = nextStarred ? 'star' : 'unstar';

    const updated = this.rawMessages().map((m) =>
      m.id === emailId ? { ...m, starred: nextStarred } : m
    );
    this.rawMessages.set(updated);
    this.saveCachedMessages(updated);

    const account = this.accounts().find((a) => a.id === target.accountId);
    if (account && !account.isDemo) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.enqueueOfflineMutation(account.id, mutationKind, [target.id]);
        return;
      }
      try {
        await this.executeMutationOnGmail(account, mutationKind, [target.id]);
      } catch (err) {
        console.error('Failed to toggle star on Gmail API; queuing for offline retry:', err);
        this.enqueueOfflineMutation(account.id, mutationKind, [target.id]);
      }
    }
  }

  async markAsRead(emailId: string): Promise<void> {
    const target = this.rawMessages().find((m) => m.id === emailId);
    if (!target || !target.unread) return;

    const updated = this.rawMessages().map((m) =>
      m.id === emailId ? { ...m, unread: false } : m
    );
    this.rawMessages.set(updated);
    this.saveCachedMessages(updated);

    const account = this.accounts().find((a) => a.id === target.accountId);
    if (account && !account.isDemo) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.enqueueOfflineMutation(account.id, 'markRead', [target.id]);
        return;
      }
      try {
        await this.executeMutationOnGmail(account, 'markRead', [target.id]);
      } catch (err) {
        console.error('Failed to mark read on Gmail API; queuing for offline retry:', err);
        this.enqueueOfflineMutation(account.id, 'markRead', [target.id]);
      }
    }
  }

  async flushOfflineQueue(): Promise<{ flushed: number; remaining: number }> {
    const current = this.offlineQueue();
    if (current.length === 0) {
      return { flushed: 0, remaining: 0 };
    }

    let flushed = 0;
    const remaining: OfflineEmailMutation[] = [];

    for (const item of current) {
      const account = this.accounts().find((a) => a.id === item.accountId);
      if (!account || account.isDemo) {
        continue;
      }
      try {
        await this.executeMutationOnGmail(account, item.kind, item.emailIds);
        flushed++;
      } catch {
        remaining.push(item);
      }
    }

    this.offlineQueue.set(remaining);
    this.saveOfflineQueue(remaining);
    return { flushed, remaining: remaining.length };
  }

  private async executeMutationOnGmail(
    account: GmailAccount,
    kind: OfflineEmailMutation['kind'],
    emailIds: string[]
  ): Promise<void> {
    if (kind === 'archiveBatch') {
      const res = await this.authorizedFetchWithRetry(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/batchModify',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ids: emailIds,
            removeLabelIds: ['INBOX', 'UNREAD'],
          }),
        },
        account
      );
      if (!res.ok) {
        throw new Error(`Gmail batchModify failed (HTTP ${res.status})`);
      }
      return;
    }

    const msgId = emailIds[0];
    if (!msgId) return;

    const bodyPayload =
      kind === 'archive'
        ? { removeLabelIds: ['INBOX', 'UNREAD'] }
        : kind === 'star'
        ? { addLabelIds: ['STARRED'] }
        : kind === 'unstar'
        ? { removeLabelIds: ['STARRED'] }
        : { removeLabelIds: ['UNREAD'] };

    const res = await this.authorizedFetchWithRetry(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msgId)}/modify`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      },
      account
    );
    if (!res.ok) {
      throw new Error(`Gmail modify failed (HTTP ${res.status})`);
    }
  }

  private enqueueOfflineMutation(
    accountId: string,
    kind: OfflineEmailMutation['kind'],
    emailIds: string[]
  ): void {
    const mutation: OfflineEmailMutation = {
      id: `mut_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      accountId,
      kind,
      emailIds,
      queuedAt: new Date().toISOString(),
    };
    const updated = [...this.offlineQueue(), mutation];
    this.offlineQueue.set(updated);
    this.saveOfflineQueue(updated);
    this.requestBackgroundSync();
  }

  private requestBackgroundSync(): void {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    navigator.serviceWorker.ready
      .then((reg) => {
        const syncMgr = (reg as ServiceWorkerRegistration & {
          sync?: { register: (tag: string) => Promise<void> };
        }).sync;
        return syncMgr?.register('mail-forge-offline-queue');
      })
      .catch(() => {
        // Background Sync not supported or permission unavailable
      });
  }

  private loadOfflineQueue(): OfflineEmailMutation[] {
    try {
      const raw = localStorage.getItem(OFFLINE_QUEUE_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveOfflineQueue(queue: OfflineEmailMutation[]): void {
    try {
      localStorage.setItem(OFFLINE_QUEUE_STORAGE_KEY, JSON.stringify(queue));
    } catch {
      // Ignore storage error
    }
  }

  async sendEmail(request: OutboundEmailRequest): Promise<SentEmailRecord> {
    const senderAccount =
      this.accounts().find((a) => a.id === request.fromAccountId) ||
      this.accounts()[0];
    if (!senderAccount) {
      throw new Error('No sender Gmail account available.');
    }

    const to = request.to.trim();
    if (!to) {
      throw new Error('Recipient email address is required.');
    }

    const cc = request.cc?.trim() || undefined;
    const subject = request.subject.trim() || '(No Subject)';
    let fullBody = request.body.trim();

    if (request.mode === 'reply' && request.originalEmail) {
      const orig = request.originalEmail.raw;
      const quotedLines = (orig.bodyText || orig.snippet)
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join('\r\n');
      fullBody = [
        fullBody,
        '',
        `On ${new Date(orig.timestamp).toLocaleString()}, ${orig.fromName} <${orig.fromEmail}> wrote:`,
        quotedLines,
      ].join('\r\n');
    } else if (request.mode === 'forward' && request.originalEmail) {
      const orig = request.originalEmail.raw;
      fullBody = [
        fullBody,
        '',
        '---------- Forwarded message ---------',
        `From: ${orig.fromName} <${orig.fromEmail}>`,
        `Date: ${new Date(orig.timestamp).toLocaleString()}`,
        `Subject: ${orig.subject}`,
        `To: ${orig.toEmail}`,
        '',
        orig.bodyText || orig.snippet,
      ].join('\r\n');
    }

    const sameAccountThreadId =
      request.mode === 'reply' &&
      request.originalEmail &&
      request.originalEmail.raw.accountId === senderAccount.id
        ? request.originalEmail.raw.threadId
        : undefined;

    if (!senderAccount.isDemo) {
      const token = await this.ensureValidAccessToken(senderAccount);
      const headerLines = [
        `To: ${to}`,
        `From: "${senderAccount.label}" <${senderAccount.email}>`,
      ];
      if (cc) {
        headerLines.push(`Cc: ${cc}`);
      }
      headerLines.push(`Subject: ${subject}`);
      if (request.mode === 'reply' && request.originalEmail) {
        const msgIdHeader =
          request.originalEmail.raw.headers['message-id'] ||
          `<${request.originalEmail.raw.id}@mail.gmail.com>`;
        headerLines.push(`In-Reply-To: ${msgIdHeader}`);
        headerLines.push(`References: ${msgIdHeader}`);
      }
      headerLines.push('Content-Type: text/plain; charset="UTF-8"');

      const rfc2822 = [...headerLines, '', fullBody].join('\r\n');
      const rawBase64Url = btoa(unescape(encodeURIComponent(rfc2822)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

      const payloadBody: Record<string, string> = { raw: rawBase64Url };
      if (sameAccountThreadId) {
        payloadBody['threadId'] = sameAccountThreadId;
      }

      const res = await fetch(
        'https://gmail.googleapis.com/gmail/v1/users/me/messages/send',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payloadBody),
        }
      );
      if (!res.ok) {
        throw new Error(`Gmail send failed: ${await res.text()}`);
      }
    }

    const record: SentEmailRecord = {
      id: `sent_${Date.now()}`,
      mode: request.mode,
      fromAccountId: senderAccount.id,
      fromEmail: senderAccount.email,
      to,
      cc,
      subject,
      body: fullBody,
      threadId: sameAccountThreadId,
      sentAt: new Date().toISOString(),
    };
    this.sentMessages.update((prev) => [record, ...prev]);
    return record;
  }

  async forwardEmail(
    email: CategorizedEmail,
    toAddress: string,
    note: string,
    fromAccountId?: string
  ): Promise<void> {
    const subject = email.raw.subject.toLowerCase().startsWith('fwd:')
      ? email.raw.subject
      : `Fwd: ${email.raw.subject}`;
    await this.sendEmail({
      mode: 'forward',
      fromAccountId: fromAccountId || email.raw.accountId,
      to: toAddress,
      subject,
      body: note,
      originalEmail: email,
    });
  }

  resetDemoData(): void {
    const demoAccounts = this.getDefaultDemoAccounts();
    const demoMessages = this.getDefaultDemoMessages();
    this.accounts.set(demoAccounts);
    this.rawMessages.set(demoMessages);
    this.saveAccounts(demoAccounts);
    this.saveCachedMessages(demoMessages);
  }

  parseGmailApiMessage(
    msgJson: Record<string, any>,
    account: GmailAccount
  ): RawEmailMessage {
    const payload = msgJson['payload'] || {};
    const rawHeaders: Array<{ name: string; value: string }> =
      payload.headers || [];
    const headers: Record<string, string> = {};
    for (const h of rawHeaders) {
      headers[h.name.toLowerCase()] = h.value;
    }

    const fromHeader = headers['from'] || 'Unknown';
    const { name: fromName, email: fromEmail } = this.parseAddress(fromHeader);
    const toEmail = headers['to'] || account.email;
    const subject = headers['subject'] || '(No Subject)';
    const internalDateMs = Number(msgJson['internalDate']) || Date.now();
    const labelIds: string[] = msgJson['labelIds'] || [];

    const { text, html, icsContent, inlineImages } = this.extractMimeBodies(payload);

    return {
      id: msgJson['id'],
      threadId: msgJson['threadId'] || msgJson['id'],
      accountId: account.id,
      accountEmail: account.email,
      fromName,
      fromEmail,
      toEmail,
      subject,
      snippet: msgJson['snippet'] || text.slice(0, 160),
      bodyText: text || msgJson['snippet'] || '',
      bodyHtml: html || '',
      icsContent: icsContent || undefined,
      inlineImages: inlineImages.length > 0 ? inlineImages : undefined,
      timestamp: new Date(internalDateMs).toISOString(),
      unread: labelIds.includes('UNREAD'),
      starred: labelIds.includes('STARRED'),
      archived: !labelIds.includes('INBOX'),
      labels: labelIds,
      headers,
    };
  }

  async resolveInlineImages(emailId: string): Promise<void> {
    if (this.resolvingInlineIds.has(emailId)) return;
    const msg = this.rawMessages().find((m) => m.id === emailId);
    if (!msg?.inlineImages?.length) return;

    const pending = msg.inlineImages.filter(
      (img) => img.attachmentId && !img.dataUrl
    );
    if (pending.length === 0) return;

    const account = this.accounts().find((a) => a.id === msg.accountId);
    if (!account || account.isDemo) return;

    this.resolvingInlineIds.add(emailId);
    try {
      const token = await this.ensureValidAccessToken(account);
      const resolvedMap = new Map<string, string>();

      await Promise.all(
        pending.map(async (img) => {
          try {
            const res = await this.fetchWithRetry(
              `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.id)}/attachments/${encodeURIComponent(img.attachmentId!)}`,
              { headers: { Authorization: `Bearer ${token}` } }
            );
            if (!res.ok) return;
            const json = await res.json();
            if (json?.data) {
              const stdBase64 = this.toStandardBase64(json.data);
              resolvedMap.set(
                img.contentId,
                `data:${img.mimeType};base64,${stdBase64}`
              );
            }
          } catch {
            // Ignore individual inline image failures
          }
        })
      );

      if (resolvedMap.size === 0) return;

      this.rawMessages.update((list) =>
        list.map((m) => {
          if (m.id !== emailId) return m;
          const updatedHtml = this.replaceCidReferences(m.bodyHtml, resolvedMap);
          const updatedImages = m.inlineImages?.map((img) => {
            const url = resolvedMap.get(img.contentId);
            return url ? { ...img, dataUrl: url } : img;
          });
          return { ...m, bodyHtml: updatedHtml, inlineImages: updatedImages };
        })
      );
    } finally {
      this.resolvingInlineIds.delete(emailId);
    }
  }

  private parseAddress(raw: string): { name: string; email: string } {
    const angleMatch = raw.match(/^(.*?)\s*<([^>]+)>$/);
    if (angleMatch) {
      const name = angleMatch[1].replace(/^["']|["']$/g, '').trim();
      const email = angleMatch[2].trim();
      return { name: name || email.split('@')[0], email };
    }
    return { name: raw.trim(), email: raw.trim() };
  }

  private extractMimeBodies(payload: Record<string, any>): {
    text: string;
    html: string;
    icsContent: string;
    inlineImages: InlineImageRef[];
  } {
    let text = '';
    let html = '';
    let icsContent = '';
    const inlineImages: InlineImageRef[] = [];
    const immediateCidMap = new Map<string, string>();

    const walk = (part: Record<string, any>) => {
      if (!part) return;
      const mimeType: string = (part['mimeType'] || '').toLowerCase();
      const filename: string = (part['filename'] || '').toLowerCase();
      const data: string | undefined = part['body']?.['data'];
      const attachmentId: string | undefined = part['body']?.['attachmentId'];

      if (data && (mimeType === 'text/plain' || mimeType === 'text/html')) {
        const decoded = this.decodeBase64Url(data);
        if (mimeType === 'text/plain' && !text) {
          text = decoded;
        } else if (mimeType === 'text/html' && !html) {
          html = decoded;
        }
      } else if (
        data &&
        !icsContent &&
        (mimeType === 'text/calendar' ||
          mimeType === 'application/ics' ||
          filename.endsWith('.ics'))
      ) {
        icsContent = this.decodeBase64Url(data);
      } else if (mimeType.startsWith('image/')) {
        const partHeaders: Array<{ name: string; value: string }> =
          part['headers'] || [];
        const cidHeader = partHeaders.find(
          (h) => h.name.toLowerCase() === 'content-id'
        );
        const contentId = cidHeader?.value?.replace(/^[<\s]+|[>\s]+$/g, '');
        if (contentId) {
          if (data) {
            const dataUrl = `data:${mimeType};base64,${this.toStandardBase64(data)}`;
            immediateCidMap.set(contentId, dataUrl);
            inlineImages.push({ contentId, mimeType, dataUrl });
          } else if (attachmentId) {
            inlineImages.push({ contentId, mimeType, attachmentId });
          }
        }
      }

      const subParts: Array<Record<string, any>> = part['parts'] || [];
      for (const sub of subParts) {
        walk(sub);
      }
    };

    walk(payload);
    if (html && immediateCidMap.size > 0) {
      html = this.replaceCidReferences(html, immediateCidMap);
    }
    return { text, html, icsContent, inlineImages };
  }

  private replaceCidReferences(
    html: string,
    cidMap: Map<string, string>
  ): string {
    let result = html;
    for (const [cid, dataUrl] of cidMap.entries()) {
      const escaped = cid.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      result = result.replace(new RegExp(`cid:${escaped}`, 'gi'), dataUrl);
    }
    return result;
  }

  private toStandardBase64(input: string): string {
    const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4;
    return pad ? normalized + '='.repeat(4 - pad) : normalized;
  }

  private decodeBase64Url(input: string): string {
    try {
      const base64 = this.toStandardBase64(input);
      const binary = atob(base64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      }
      return decodeURIComponent(escape(binary));
    } catch {
      return '';
    }
  }

  private loadOAuthConfig(): OAuthClientConfig {
    try {
      const raw = localStorage.getItem(OAUTH_CONFIG_STORAGE_KEY);
      if (raw) {
        return JSON.parse(raw);
      }
    } catch {
      // Ignore
    }
    return {
      clientId: '',
      clientSecret: '',
      redirectUri:
        typeof window !== 'undefined'
          ? window.location.origin + window.location.pathname
          : 'http://localhost:4205/',
    };
  }

  private loadAccounts(): GmailAccount[] {
    try {
      const raw = localStorage.getItem(ACCOUNTS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // Ignore
    }
    return this.getDefaultDemoAccounts();
  }

  private saveAccounts(accounts: GmailAccount[]): void {
    try {
      localStorage.setItem(ACCOUNTS_STORAGE_KEY, JSON.stringify(accounts));
    } catch {
      // Ignore
    }
  }

  private loadCachedMessages(): RawEmailMessage[] {
    try {
      const raw = localStorage.getItem(MESSAGES_CACHE_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed;
        }
      }
    } catch {
      // Ignore
    }
    return this.getDefaultDemoMessages();
  }

  private saveCachedMessages(messages: RawEmailMessage[]): void {
    try {
      localStorage.setItem(MESSAGES_CACHE_STORAGE_KEY, JSON.stringify(messages));
      return;
    } catch {
      // Full cache exceeded localStorage quota — fall back to stripping re-fetchable
      // inline base64 image payloads first, then keeping the newest slice that fits.
    }

    const strippedImages = messages.map((msg) => {
      if (!msg.inlineImages?.some((img) => img.attachmentId && img.dataUrl)) {
        return msg;
      }
      return {
        ...msg,
        inlineImages: msg.inlineImages.map((img) =>
          img.attachmentId ? { ...img, dataUrl: undefined } : img
        ),
      };
    });

    try {
      localStorage.setItem(
        MESSAGES_CACHE_STORAGE_KEY,
        JSON.stringify(strippedImages)
      );
      return;
    } catch {
      // Still exceeds ~5MB browser quota; cache the most recent messages that fit
    }

    const sorted = [...strippedImages].sort(
      (a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()
    );
    let limit = Math.floor(sorted.length * 0.6);
    while (limit >= 20) {
      try {
        localStorage.setItem(
          MESSAGES_CACHE_STORAGE_KEY,
          JSON.stringify(sorted.slice(0, limit))
        );
        return;
      } catch {
        limit = Math.floor(limit * 0.6);
      }
    }
  }

  private getDefaultDemoAccounts(): GmailAccount[] {
    return [
      {
        id: 'acct_personal',
        email: 'nick.personal@gmail.com',
        label: 'Personal',
        color: '#2563eb',
        isDemo: true,
      },
      {
        id: 'acct_dev',
        email: 'fleker.dev@gmail.com',
        label: 'Dev & OSS',
        color: '#7c3aed',
        isDemo: true,
      },
      {
        id: 'acct_commerce',
        email: 'nick.shopping@gmail.com',
        label: 'Orders & Bills',
        color: '#059669',
        isDemo: true,
      },
    ];
  }

  private getDefaultDemoMessages(): RawEmailMessage[] {
    return [
      // 1. 2FA Codes
      {
        id: 'msg_2fa_1',
        threadId: 'th_2fa_1',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'GitHub',
        fromEmail: 'noreply@github.com',
        toEmail: 'fleker.dev@gmail.com',
        subject: '[GitHub] Your two-factor authentication code is 849204',
        snippet: 'Your GitHub verification code is 849204. This code expires in 10 minutes.',
        bodyText:
          'Hey fleker!\n\nA sign-in attempt requires further verification. Your verification code is: 849204\n\nThis code expires in 10 minutes.\nhttps://github.com/settings/security',
        bodyHtml: '',
        timestamp: '2026-11-16T17:01:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_2fa_2',
        threadId: 'th_2fa_2',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Chase Fraud & Security',
        fromEmail: 'no-reply@alertsp.chase.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Your Chase temporary identification code',
        snippet: 'Your one-time passcode is 391048. It expires in 5 minutes.',
        bodyText:
          'Your one-time passcode is: 391048\nPlease enter this security code to verify your identity. This code expires in 5 minutes.',
        bodyHtml: '',
        timestamp: '2026-11-16T16:54:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_2fa_gvoice',
        threadId: 'th_2fa_gvoice',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: '22000',
        fromEmail: '15551234567.22000.abc99@txt.voice.google.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'New text message from 22000',
        snippet: 'G-593821 is your Google verification code.',
        bodyText:
          '<https://voice.google.com>\nG-593821 is your Google verification code.\n\nTo respond to this text message, reply to this email or visit Google Voice.\nYOUR ACCOUNT\nGoogle LLC\n1600 Amphitheatre Pkwy\nMountain View CA 94043 USA',
        bodyHtml: '',
        timestamp: '2026-11-16T16:58:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },

      // 2. Orders & Packages
      {
        id: 'msg_order_1',
        threadId: 'th_order_1',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Amazon.com',
        fromEmail: 'shipment-tracking@amazon.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Out for delivery today: Keychron Q1 Pro Wireless Custom Mechanical Keyboard',
        snippet: 'Your package with Keychron Q1 Pro is out for delivery today with Amazon Logistics TBA31094829104.',
        bodyText:
          'Order #114-8920411-3819402\nItem: Keychron Q1 Pro Wireless Custom Mechanical Keyboard\nStatus: Out for delivery\nArriving: Today by 8 PM\nTracking number: TBA31094829104\nTotal: $199.00',
        bodyHtml: '',
        timestamp: '2026-11-16T15:30:00Z',
        unread: true,
        starred: true,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'STARRED'],
        headers: {},
      },
      {
        id: 'msg_order_2',
        threadId: 'th_order_2',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'B&H Photo Video',
        fromEmail: 'ord-status@bhphotovideo.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Your B&H Order #1094827158 Has Shipped!',
        snippet: 'Good news! Your order has shipped via UPS tracking 1Z999AA10123456784. Arriving Thursday, Nov 19.',
        bodyText:
          'Order #1094827158\nItem: Elgato Stream Deck MK.2 & Sony 64GB SDXC UHS-II Card\nCarrier: UPS\nTracking number: 1Z999AA10123456784\nEstimated delivery: Thursday, Nov 19\nTotal: $184.95',
        bodyHtml: `<script type="application/ld+json">{"@context":"http://schema.org","@type":"Order","seller":{"name":"B&H Photo Video"},"orderNumber":"1094827158","price":"184.95","acceptedOffer":[{"itemOffered":{"name":"Elgato Stream Deck MK.2 + Sony 64GB UHS-II"}}]}</script>`,
        timestamp: '2026-11-16T13:15:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_order_3',
        threadId: 'th_order_3',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Apple Store',
        fromEmail: 'no_reply@email.apple.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Your order W1294810293 has been delivered',
        snippet: 'Your package was delivered to your front desk/reception. Item: USB-C Woven Charge Cable (2m).',
        bodyText:
          'Order #W1294810293\nItem: 240W USB-C Charge Cable (2 m)\nStatus: Delivered\nCarrier: FedEx\nTracking number: 789102938471\nTotal: $29.00',
        bodyHtml: '',
        timestamp: '2026-11-15T21:10:00Z',
        unread: false,
        starred: false,
        archived: false,
        labels: ['INBOX'],
        headers: {},
      },
      {
        id: 'msg_order_target',
        threadId: 'th_order_target',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Target',
        fromEmail: 'orders@oe.target.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'We got your order #9012837465123',
        snippet: 'Thanks for shopping at Target! Your items are being prepared for Drive Up.',
        bodyText:
          'We got your order!\nOrder #9012837465123\nItem: Good & Gather Cold Brew Coffee + Household Essentials\nTotal: $46.82\nEstimated delivery: Ready for pickup today',
        bodyHtml: '',
        timestamp: '2026-11-16T14:45:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_order_usps_informed',
        threadId: 'th_order_usps',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'USPS Informed Delivery',
        fromEmail: 'USPSInformeddelivery@email.informeddelivery.usps.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Your Daily Digest',
        snippet: 'You have 2 mailpieces and 1 package arriving today. Tracking: 9400111899223847102934.',
        bodyText:
          'USPS Informed Delivery Daily Digest\nYou have 2 mailpieces and 1 package arriving today.\nPackage tracking: 9400111899223847102934\nView your dashboard at https://informeddelivery.usps.com/',
        bodyHtml:
          `<div style="font-family:Inter,sans-serif;">
            <p><strong>USPS® Informed Delivery Daily Digest</strong></p>
            <p>You have <strong>2 mailpieces</strong> and <strong>1 package</strong> arriving today.</p>
            <img alt="USPS Mailpiece Scan Preview" src="data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='420' height='130' viewBox='0 0 420 130'%3E%3Crect width='420' height='130' rx='8' fill='%23f1f5f9' stroke='%23cbd5e1'/%3E%3Crect x='20' y='20' width='120' height='12' rx='4' fill='%2394a3b8'/%3E%3Crect x='20' y='38' width='90' height='8' rx='3' fill='%23cbd5e1'/%3E%3Crect x='345' y='18' width='52' height='36' rx='4' fill='%231d4ed8'/%3E%3Ctext x='371' y='40' text-anchor='middle' fill='white' font-family='sans-serif' font-size='11' font-weight='700'%3EUSPS%3C/text%3E%3Crect x='130' y='74' width='160' height='12' rx='4' fill='%23475569'/%3E%3Crect x='130' y='92' width='120' height='8' rx='3' fill='%2394a3b8'/%3E%3C/svg%3E" style="border-radius:8px;margin:8px 0;" />
            <p>Package Tracking: <code>9400111899223847102934</code></p>
          </div>`,
        timestamp: '2026-11-16T12:30:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {
          'list-unsubscribe': '<https://informeddelivery.usps.com/unsubscribe>',
        },
      },

      // 2b. Travel & Trips
      {
        id: 'msg_travel_delta',
        threadId: 'th_travel_delta',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Delta Air Lines',
        fromEmail: 'DeltaAirLines@t.delta.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Time to check in for Flight DL 412 (JFK → SFO) — Confirmation #K9M4TP',
        snippet: 'Check-in is now open for Delta Flight 412 from JFK to SFO. Seat 14A, Group Main 1.',
        bodyText:
          'Check-in is now open for your flight to San Francisco!\nConfirmation Code: K9M4TP\nFlight: DL 412\nRoute: JFK -> SFO\nSeat: 14A\nBoarding Group: Main 1\nCheck in online: https://www.delta.com/checkin',
        bodyHtml:
          `<script type="application/ld+json">{"@context":"http://schema.org","@type":"FlightReservation","reservationNumber":"K9M4TP","reservationStatus":"http://schema.org/ReservationConfirmed","airplaneSeat":"14A","boardingGroup":"Main 1","checkinUrl":"https://www.delta.com/checkin","reservationFor":{"@type":"Flight","flightNumber":"412","airline":{"@type":"Airline","name":"Delta Air Lines","iataCode":"DL"},"departureAirport":{"@type":"Airport","iataCode":"JFK"},"arrivalAirport":{"@type":"Airport","iataCode":"SFO"},"departureTime":"2026-12-12T08:30:00-05:00","arrivalTime":"2026-12-12T12:05:00-08:00"},"potentialAction":{"@type":"ViewAction","name":"Check In Online","target":"https://www.delta.com/checkin"}}</script>`,
        timestamp: '2026-11-16T15:10:00Z',
        unread: true,
        starred: true,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'STARRED'],
        headers: {},
      },
      {
        id: 'msg_travel_marriott',
        threadId: 'th_travel_marriott',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Marriott Bonvoy',
        fromEmail: 'reservations@marriott.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Reservation Confirmed: San Francisco Marriott Marquis (#84920144)',
        snippet: 'Your stay in San Francisco from Dec 12 to Dec 15 is confirmed.',
        bodyText:
          'Reservation Confirmed\nHotel: San Francisco Marriott Marquis\nConfirmation #84920144\nCheck-In: Dec 12, 2026\nCheck-Out: Dec 15, 2026\nRoom: King Deluxe City View',
        bodyHtml:
          `<div itemscope itemtype="http://schema.org/LodgingReservation"><meta itemprop="reservationNumber" content="84920144" /><meta itemprop="reservationStatus" content="http://schema.org/ReservationConfirmed" /><meta itemprop="checkinTime" content="2026-12-12" /><meta itemprop="checkoutTime" content="2026-12-15" /><span itemprop="lodgingUnitDescription">King Deluxe City View</span><div itemprop="reservationFor" itemscope itemtype="http://schema.org/LodgingBusiness"><span itemprop="name">San Francisco Marriott Marquis</span><div itemprop="address" itemscope itemtype="http://schema.org/PostalAddress"><span itemprop="addressLocality">San Francisco</span>, <span itemprop="addressRegion">CA</span></div></div></div>`,
        timestamp: '2026-11-16T11:50:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },

      // 3. Bills & Statements
      {
        id: 'msg_bill_1',
        threadId: 'th_bill_1',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Chase Sapphire Reserve',
        fromEmail: 'no.reply.alerts@chase.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Your credit card statement is ready for account ending in 4821',
        snippet: 'Statement balance: $1,428.50. Payment due date: Nov 24, 2026. Minimum payment due: $40.00.',
        bodyText:
          'Your monthly credit card statement is ready for account ending in 4821.\nStatement Balance: $1,428.50\nMinimum Payment Due: $40.00\nPayment Due Date: Nov 24, 2026\nAutopay is off. Please review and schedule your payment at https://secure.chase.com',
        bodyHtml: '',
        timestamp: '2026-11-16T12:00:00Z',
        unread: true,
        starred: true,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'STARRED'],
        headers: {},
      },
      {
        id: 'msg_bill_2',
        threadId: 'th_bill_2',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Con Edison',
        fromEmail: 'myaccount@coned.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Your Con Edison electric bill is ready — Autopay scheduled',
        snippet: 'Total amount due: $114.20 for account ending in 9012. Autopay scheduled for Nov 22, 2026.',
        bodyText:
          'Your monthly electric utility bill is ready for account ending in 9012.\nAmount Due: $114.20\nDue Date: Nov 22, 2026\nAutopay is enrolled and will automatically deduct on the due date.\nhttps://www.coned.com/en/accounts-billing',
        bodyHtml: '',
        timestamp: '2026-11-15T18:45:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_bill_3',
        threadId: 'th_bill_3',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'American Express',
        fromEmail: 'AmericanExpress@welcome.americanexpress.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Payment Reminder: Payment due soon for Gold Card ending in 3009',
        snippet: 'Your statement balance of $642.10 is due on Nov 19, 2026. Minimum payment due: $35.00.',
        bodyText:
          'Account ending in 3009\nAmount Due: $642.10\nMinimum Payment: $35.00\nDue Date: Nov 19, 2026\nAutopay is off. Pay online at https://global.americanexpress.com/dashboard',
        bodyHtml: '',
        timestamp: '2026-11-15T14:20:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_bill_paypal',
        threadId: 'th_bill_paypal',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'service@paypal.com',
        fromEmail: 'service@paypal.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Receipt for your payment to DigitalOcean',
        snippet: 'You sent a payment of $24.00 USD to DigitalOcean LLC.',
        bodyText:
          'Receipt for your payment to DigitalOcean\nAmount: $24.00 USD\nPayment Date: Nov 16, 2026\nView transaction details at https://www.paypal.com/myaccount/summary',
        bodyHtml: '',
        timestamp: '2026-11-16T11:20:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_bill_trumark',
        threadId: 'th_bill_trumark',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'TruMark Financial Credit Union',
        fromEmail: 'alerts@trumarkonline.org',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'External Transfer Completed — Account ending in 7742',
        snippet: 'Your TruMark Financial transfer of $350.00 has been processed.',
        bodyText:
          'TruMark Financial Credit Union\nExternal transfer completed for account ending in 7742.\nTransfer Amount: $350.00\nTransfer Date: Nov 16, 2026\nhttps://www.trumarkonline.org/',
        bodyHtml: '',
        timestamp: '2026-11-16T10:15:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },

      // 3b. Finance & Zelle
      {
        id: 'msg_finance_zelle_in',
        threadId: 'th_fin_zelle_in',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Chase Zelle Alerts',
        fromEmail: 'no.reply.alerts@chase.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Sam Carter sent you $85.00 with Zelle',
        snippet: 'Sam Carter sent you $85.00 with Zelle. Deposited into checking ending in 4102.',
        bodyText:
          'Sam Carter sent you $85.00 with Zelle®.\nMemo: Dinner split\nDeposited into checking account ending in 4102.\nhttps://secure.chase.com/',
        bodyHtml: '',
        timestamp: '2026-11-16T13:40:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_finance_zelle_out',
        threadId: 'th_fin_zelle_out',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'TruMark Financial Credit Union',
        fromEmail: 'alerts@trumarkonline.org',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'You sent $120.00 to Maria Gomez with Zelle',
        snippet: 'Your Zelle payment of $120.00 to Maria Gomez has been sent.',
        bodyText:
          'You sent $120.00 to Maria Gomez with Zelle from account ending in 7742.\nhttps://www.trumarkonline.org/',
        bodyHtml: '',
        timestamp: '2026-11-16T09:30:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },

      // 3c. Tasks & Developer Actions
      {
        id: 'msg_task_google_dev',
        threadId: 'th_task_gdev',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'Google Play Developer Support',
        fromEmail: 'googleplay-developer-support@google.com',
        toEmail: 'fleker.dev@gmail.com',
        subject: 'Action Required: Update your app target API level before Dec 15, 2026',
        snippet: 'Google Developer Action required in Google Play Console to keep your app compliant.',
        bodyText:
          'Google Developer Action Required\nYour Android app requires an updated Data Safety declaration and Target API level 35 update in Google Play Console.\nDeadline: Dec 15, 2026\nReview details: https://play.google.com/console/',
        bodyHtml: '',
        timestamp: '2026-11-16T15:15:00Z',
        unread: true,
        starred: true,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'STARRED'],
        headers: {
          'list-unsubscribe': '<https://play.google.com/console/email-preferences>',
        },
      },
      {
        id: 'msg_task_docusign',
        threadId: 'th_task_docusign',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'DocuSign',
        fromEmail: 'dse_na2@docusign.net',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Please Review and Sign: Annual HOA Lease Renewal Addendum',
        snippet: 'Your signature is requested by Nov 25, 2026.',
        bodyText:
          'Please review and sign the attached document via DocuSign.\nComplete by Nov 25, 2026.\nhttps://demo.docusign.net/signing/12345',
        bodyHtml: '',
        timestamp: '2026-11-16T11:10:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },

      // 4. Events & Invitations
      {
        id: 'msg_event_1',
        threadId: 'th_event_1',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Elena Vance',
        fromEmail: 'elena.vance@writersguild.org',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Invitation: Sci-Fi Worldbuilding & Map-Forge Sync @ Wed Nov 18, 2026 7pm - 8pm (EST)',
        snippet: 'You have been invited to Sci-Fi Worldbuilding & Map-Forge Sync. Join with Google Meet.',
        bodyText:
          'When: Wed Nov 18, 2026 7:00pm – 8:00pm EST\nWhere: https://meet.google.com/kqx-vbnm-pqr\nOrganizer: Elena Vance\nNotes: Reviewing Libertopolis map districts and BYM chapter outline.',
        bodyHtml: '',
        timestamp: '2026-11-16T14:10:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: { 'content-type': 'text/calendar; charset="UTF-8"; method=REQUEST' },
      },
      {
        id: 'msg_event_2',
        threadId: 'th_event_2',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'Luma Events',
        fromEmail: 'support@lu.ma',
        toEmail: 'fleker.dev@gmail.com',
        subject: 'Invitation: NYC Local-First & Obsidian Plugin Builders Night @ Thu Nov 19, 2026 6:30pm',
        snippet: 'RSVP confirmed for NYC Local-First & Obsidian Plugin Builders Night in SoHo, NYC.',
        bodyText:
          'When: Thu Nov 19, 2026 6:30pm – 9:00pm EST\nWhere: Betaworks Studios, 29 Little West 12th St, New York, NY\nLink: https://lu.ma/nyc-obsidian-builders\nBring a 3-minute demo of your favorite plugin or local tool!',
        bodyHtml: '',
        timestamp: '2026-11-15T19:00:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },

      // 5. Notifications (GitHub, CI/CD)
      {
        id: 'msg_notif_1',
        threadId: 'th_notif_1',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'maya-lin (via GitHub)',
        fromEmail: 'notifications@github.com',
        toEmail: 'fleker.dev@gmail.com',
        subject: '[fleker/feedly-for-obsidian] feat: Add tag frontmatter mapping for unread articles (#42)',
        snippet: '@maya-lin requested your review on PR #42 in fleker/feedly-for-obsidian.',
        bodyText:
          '@maya-lin requested your review on: fleker/feedly-for-obsidian#42\nAdds custom YAML frontmatter tag arrays when syncing saved Feedly boards.\nView Pull Request: https://github.com/fleker/feedly-for-obsidian/pull/42',
        bodyHtml: '',
        timestamp: '2026-11-16T16:20:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: { 'x-github-sender': 'maya-lin' },
      },
      {
        id: 'msg_notif_2',
        threadId: 'th_notif_2',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'GitHub Actions',
        fromEmail: 'notifications@github.com',
        toEmail: 'fleker.dev@gmail.com',
        subject: '[fleker/feedly-for-obsidian] Run failed: Release Build & Unit Tests - main (#41)',
        snippet: 'Workflow Release Build & Unit Tests failed on branch main.',
        bodyText:
          'Run failed for workflow: Release Build & Unit Tests on main (#41).\nhttps://github.com/fleker/feedly-for-obsidian/actions/runs/918273645',
        bodyHtml: '',
        timestamp: '2026-11-16T15:05:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: { 'x-github-sender': 'github-actions[bot]' },
      },
      {
        id: 'msg_notif_3',
        threadId: 'th_notif_3',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'dev-dan (via GitHub)',
        fromEmail: 'notifications@github.com',
        toEmail: 'fleker.dev@gmail.com',
        subject: '[fleker/novel-forge] Support Gemini 4 Carbon thinking level presets (#19)',
        snippet: 'Merged #19 into main. @fleker mentioned in commit.',
        bodyText:
          'Pull request #19 merged into main.\nhttps://github.com/fleker/novel-forge/pull/19',
        bodyHtml: '',
        timestamp: '2026-11-16T11:40:00Z',
        unread: false,
        starred: false,
        archived: false,
        labels: ['INBOX'],
        headers: { 'x-github-sender': 'dev-dan' },
      },
      {
        id: 'msg_notif_gvoice',
        threadId: 'th_notif_gvoice',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Jordan (SMS)',
        fromEmail: '15551234567.15559876543.sms1@txt.voice.google.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'New text message from Jordan (555) 987-6543',
        snippet: 'Hey! Running 10 minutes late to the coffee shop, grab us a table?',
        bodyText:
          '<https://voice.google.com>\nHey! Running 10 minutes late to the coffee shop, grab us a table?\n\nTo respond to this text message, reply to this email or visit Google Voice.\nYOUR ACCOUNT\nGoogle LLC\n1600 Amphitheatre Pkwy\nMountain View CA 94043 USA',
        bodyHtml: '',
        timestamp: '2026-11-16T16:05:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
      {
        id: 'msg_notif_trakt',
        threadId: 'th_notif_trakt',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Trakt',
        fromEmail: 'notifications@trakt.tv',
        toEmail: 'nick.personal@gmail.com',
        subject: 'cinephile_sam reacted to your comment on Severance S2E10',
        snippet: 'cinephile_sam reacted with 🔥 to your comment on Severance.',
        bodyText:
          'cinephile_sam reacted to your comment on Severance S2E10:\n"That finale twist in the severed floor completely reframed season 1!"\n\nView comment: https://trakt.tv/comments/984721',
        bodyHtml: '',
        timestamp: '2026-11-16T15:50:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {
          'list-unsubscribe': '<https://trakt.tv/settings/notifications>',
        },
      },

      // 6. Newsletters
      {
        id: 'msg_fundraiser_pappas',
        threadId: 'th_fund_pappas',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Team Pappas',
        fromEmail: 'info@chrispappas.org',
        toEmail: 'nick.personal@gmail.com',
        subject: 'End-of-month deadline tonight — can you chip in $15?',
        snippet: 'Our FEC deadline is tonight at midnight. Chip in $5, $15, or $25 to support Chris Pappas.',
        bodyText:
          'Hi Nick,\n\nOur end-of-month deadline is tonight at midnight and we need grassroots donors like you to help us hit our fundraising goal.\n\nCan you chip in $5, $15, or $25 right now?\nhttps://secure.actblue.com/donate/team-pappas-eom\n\nPaid for by Chris Pappas for Congress.',
        bodyHtml: '',
        timestamp: '2026-11-16T10:45:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {
          'list-unsubscribe': '<https://chrispappas.org/unsubscribe>',
        },
      },

      // 6b. Newsletters
      {
        id: 'msg_news_1',
        threadId: 'th_news_1',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'ByteByteGo Newsletter',
        fromEmail: 'bytebytego@substack.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'How Discord Stores Trillions of Messages & Why IMAP Struggles at Scale',
        snippet: 'Deep dive into modern message storage engines, JMAP vs IMAP protocol overhead, and stateless edge caching.',
        bodyText:
          'Legacy email protocols like IMAP (RFC 3501) were designed in 1986 for stateful folder synchronization over persistent TCP sockets.\n\n• When an account has dozens of labels, IMAP clients replicate full message bodies across multiple local mbox files.\n• Modern stateless APIs like the Gmail REST API and JMAP separate lightweight thread metadata queries from lazy MIME body fetching.\n• By storing only recent metadata and delegating full-text search to server-side indices, client memory drops by over 95%.\n\nRead the full architectural breakdown and diagrams on Substack.',
        bodyHtml:
          `<div style="font-family:Inter,sans-serif;color:#1e293b;">
            <img alt="Message Architecture Diagram" src="data:image/svg+xml;utf8,%3Csvg xmlns='http://www.w3.org/2000/svg' width='640' height='140' viewBox='0 0 640 140'%3E%3Crect width='640' height='140' rx='12' fill='%23eff6ff'/%3E%3Crect x='28' y='38' width='160' height='64' rx='10' fill='%232563eb'/%3E%3Ctext x='108' y='75' text-anchor='middle' fill='white' font-family='sans-serif' font-size='15' font-weight='700'%3EGmail REST API%3C/text%3E%3Cpath d='M196 70 L256 70' stroke='%232563eb' stroke-width='3'/%3E%3Crect x='264' y='38' width='160' height='64' rx='10' fill='%230f172a'/%3E%3Ctext x='344' y='75' text-anchor='middle' fill='white' font-family='sans-serif' font-size='15' font-weight='700'%3EMail Forge Engine%3C/text%3E%3Cpath d='M432 70 L492 70' stroke='%232563eb' stroke-width='3'/%3E%3Crect x='500' y='38' width='112' height='64' rx='10' fill='%23059669'/%3E%3Ctext x='556' y='75' text-anchor='middle' fill='white' font-family='sans-serif' font-size='14' font-weight='700'%3ECategory UIs%3C/text%3E%3C/svg%3E" style="border-radius:10px;margin-bottom:14px;" />
            <p>Legacy email protocols like <strong>IMAP (RFC 3501)</strong> were designed in 1986 for stateful folder synchronization over persistent TCP sockets.</p>
            <ul>
              <li>When an account has dozens of labels, IMAP clients replicate full message bodies across multiple local mbox files.</li>
              <li>Modern stateless APIs like the <strong>Gmail REST API</strong> and <strong>JMAP</strong> separate lightweight thread metadata queries from lazy MIME body fetching.</li>
              <li>By delegating full-text search to server-side indices, client memory drops by over <strong>95%</strong>.</li>
            </ul>
            <p><a href="https://bytebytego.substack.com">Read the full architectural breakdown on Substack →</a></p>
          </div>`,
        timestamp: '2026-11-16T11:00:00Z',
        unread: true,
        starred: true,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'STARRED'],
        headers: {
          'list-unsubscribe': '<https://bytebytego.substack.com/action/disable_email>',
        },
      },
      {
        id: 'msg_news_2',
        threadId: 'th_news_2',
        accountId: 'acct_dev',
        accountEmail: 'fleker.dev@gmail.com',
        fromName: 'The Pragmatic Engineer',
        fromEmail: 'pragmaticengineer@substack.com',
        toEmail: 'fleker.dev@gmail.com',
        subject: 'Building Personal Software & Specialized Developer Tools in 2026',
        snippet: 'Why engineers are replacing bloated general-purpose desktop apps with custom workflow-tailored tools.',
        bodyText:
          'General-purpose desktop software has to serve 100 million users with every legacy edge case enabled.\n\n• Custom personal tools only need to implement the 20% of workflows you actually execute every day.\n• Category-specific UIs turn unstructured streams into actionable dashboards—like turning raw billing emails into a live payment ledger.\n• With Angular Signals and stateless REST APIs, a weekend prototype can outperform legacy native clients on startup latency.',
        bodyHtml: '',
        timestamp: '2026-11-15T16:00:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {
          'list-unsubscribe': '<https://newsletter.pragmaticengineer.com/unsubscribe>',
        },
      },

      // 6c. Marketing & Promotions
      {
        id: 'msg_promo_bestbuy',
        threadId: 'th_promo_bb',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Best Buy Deals',
        fromEmail: 'deals@emailinfo.bestbuy.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Flash Sale: 30% Off Noise-Canceling Headphones — Ends Tonight!',
        snippet: 'Save up to 30% off top headphones. Use code AUDIO30 at checkout before midnight.',
        bodyText:
          'Flash Sale — Ends Tonight!\nSave 30% off select headphones and studio monitors.\nUse code AUDIO30 at checkout.\nShop now: https://www.bestbuy.com/site/deals',
        bodyHtml: '',
        timestamp: '2026-11-16T09:15:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
        headers: {
          'list-unsubscribe': '<https://www.bestbuy.com/unsubscribe>',
        },
      },
      {
        id: 'msg_promo_target',
        threadId: 'th_promo_target',
        accountId: 'acct_commerce',
        accountEmail: 'nick.shopping@gmail.com',
        fromName: 'Target Weekly Ad',
        fromEmail: 'targetnews@em.target.com',
        toEmail: 'nick.shopping@gmail.com',
        subject: 'Save 25% on Home & Kitchen Essentials this weekend',
        snippet: 'Shop Target Circle member exclusive offers with free shipping over $35.',
        bodyText:
          'Member Exclusive Deals!\nSave 25% on Home & Kitchen Essentials this weekend + free shipping.\nhttps://www.target.com/c/top-deals',
        bodyHtml: '',
        timestamp: '2026-11-15T17:30:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
        headers: {
          'list-unsubscribe': '<https://www.target.com/unsubscribe>',
        },
      },

      // 7. Direct / Human Inbox
      {
        id: 'msg_inbox_1',
        threadId: 'th_inbox_1',
        accountId: 'acct_personal',
        accountEmail: 'nick.personal@gmail.com',
        fromName: 'Alex Rivera',
        fromEmail: 'alex.rivera@gmail.com',
        toEmail: 'nick.personal@gmail.com',
        subject: 'Tried out the Libertopolis export in Map-Forge!',
        snippet: 'Hey Nick — the new district lore drawer and SVG export worked great for our tabletop campaign.',
        bodyText:
          'Hey Nick,\n\nJust wanted to let you know I tried out the latest Map-Forge build last night. The district population modal and lore drawer worked super smoothly.\n\nAre you free this weekend to grab coffee in Brooklyn?\n\nBest,\nAlex',
        bodyHtml: '',
        timestamp: '2026-11-16T16:40:00Z',
        unread: true,
        starred: true,
        archived: false,
        labels: ['INBOX', 'UNREAD', 'STARRED'],
        headers: {},
      },
    ];
  }
}
