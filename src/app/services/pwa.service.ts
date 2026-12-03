import { Injectable, signal } from '@angular/core';
import { CategorizedEmail, CategoryId } from '../models/mail.model';

const PWA_PREFS_STORAGE_KEY = 'mail_forge_pwa_prefs';

export type PwaLaunchIntent =
  | {
      type: 'compose';
      to?: string;
      cc?: string;
      subject?: string;
      body?: string;
    }
  | {
      type: 'category';
      categoryId: CategoryId;
    };

interface BeforeInstallPromptEvent extends Event {
  readonly platforms: string[];
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
  prompt(): Promise<void>;
}

interface NavigatorWithPwaApis extends Navigator {
  windowControlsOverlay?: EventTarget & {
    readonly visible: boolean;
  };
  standalone?: boolean;
}

interface PwaPrefs {
  notificationsEnabled: boolean;
  autoSyncEnabled: boolean;
  mailtoRegistered: boolean;
}

export interface PwaInitCallbacks {
  onNavigateCategory?: (categoryId: CategoryId) => void;
  onOnlineReconnect?: () => void;
  onPeriodicSync?: () => void;
}

export function parseLaunchIntent(search: string): PwaLaunchIntent | null {
  if (!search) return null;
  const params = new URLSearchParams(search);

  // Never intercept OAuth2 authorization callbacks
  if (params.has('code')) {
    return null;
  }

  // 1. mailto: protocol handler (?mailto=mailto:alice@example.com?subject=Hi&body=Hello)
  const rawMailto = params.get('mailto');
  if (rawMailto) {
    const stripped = rawMailto.replace(/^mailto:/i, '');
    const [rawToPart, rawQueryPart] = stripped.split('?');
    const to = decodeSafe(rawToPart || '').trim();
    const mailtoParams = new URLSearchParams(rawQueryPart || '');
    return {
      type: 'compose',
      to: to || undefined,
      cc: mailtoParams.get('cc') || undefined,
      subject: mailtoParams.get('subject') || undefined,
      body: mailtoParams.get('body') || undefined,
    };
  }

  // 2. Web Share Target (?share_title=...&share_text=...&share_url=...)
  const shareTitle = params.get('share_title')?.trim() || '';
  const shareText = params.get('share_text')?.trim() || '';
  const shareUrl = params.get('share_url')?.trim() || '';
  if (shareTitle || shareText || shareUrl) {
    return {
      type: 'compose',
      subject: shareTitle || 'Shared link',
      body: [shareText, shareUrl].filter(Boolean).join('\n\n'),
    };
  }

  // 3. App shortcut: compose
  if (params.get('action') === 'compose') {
    return { type: 'compose' };
  }

  // 4. App shortcut or notification click: category deep link
  const category = params.get('category')?.trim();
  if (category) {
    return { type: 'category', categoryId: category };
  }

  return null;
}

function decodeSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

@Injectable({
  providedIn: 'root',
})
export class PwaService {
  private deferredInstallPrompt: BeforeInstallPromptEvent | null = null;
  private swRegistration: ServiceWorkerRegistration | null = null;
  private waitingWorker: ServiceWorker | null = null;
  private initialized = false;
  private reloadOnControllerChange = false;

  private readonly initialPrefs = this.loadPrefs();

  readonly isOnline = signal<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine !== false : true
  );
  readonly canInstall = signal<boolean>(false);
  readonly isInstalled = signal<boolean>(this.detectStandaloneMode());
  readonly updateAvailable = signal<boolean>(false);
  readonly serviceWorkerActive = signal<boolean>(false);
  readonly isWindowControlsOverlayVisible = signal<boolean>(this.detectWcoVisible());
  readonly notificationPermission = signal<NotificationPermission | 'unsupported'>(
    this.detectNotificationPermission()
  );
  readonly notificationsEnabled = signal<boolean>(
    this.initialPrefs.notificationsEnabled
  );
  readonly autoSyncEnabled = signal<boolean>(this.initialPrefs.autoSyncEnabled);
  readonly mailtoRegistered = signal<boolean>(this.initialPrefs.mailtoRegistered);
  readonly lastBadgeCount = signal<number>(0);

  readonly supportsBadging =
    typeof navigator !== 'undefined' &&
    typeof (navigator as NavigatorWithPwaApis).setAppBadge === 'function';
  readonly supportsNotifications =
    typeof window !== 'undefined' && 'Notification' in window;
  readonly supportsProtocolHandler =
    typeof navigator !== 'undefined' &&
    typeof (navigator as NavigatorWithPwaApis).registerProtocolHandler === 'function';
  readonly supportsNativeShare =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  init(callbacks: PwaInitCallbacks = {}): void {
    if (this.initialized || typeof window === 'undefined') return;
    this.initialized = true;

    window.addEventListener('online', () => {
      this.isOnline.set(true);
      callbacks.onOnlineReconnect?.();
    });

    window.addEventListener('offline', () => {
      this.isOnline.set(false);
    });

    window.addEventListener('beforeinstallprompt', (event: Event) => {
      event.preventDefault();
      this.deferredInstallPrompt = event as BeforeInstallPromptEvent;
      this.canInstall.set(true);
    });

    window.addEventListener('appinstalled', () => {
      this.deferredInstallPrompt = null;
      this.canInstall.set(false);
      this.isInstalled.set(true);
    });

    const wco = (navigator as NavigatorWithPwaApis).windowControlsOverlay;
    if (wco) {
      this.isWindowControlsOverlayVisible.set(Boolean(wco.visible));
      wco.addEventListener('geometrychange', () => {
        this.isWindowControlsOverlayVisible.set(Boolean(wco.visible));
      });
    }

    this.registerServiceWorker(callbacks);
  }

  consumeLaunchIntent(): PwaLaunchIntent | null {
    if (typeof window === 'undefined') return null;
    const intent = parseLaunchIntent(window.location.search);
    if (intent) {
      window.history.replaceState({}, document.title, window.location.pathname);
    }
    return intent;
  }

  async promptInstall(): Promise<'accepted' | 'dismissed' | 'unavailable'> {
    if (!this.deferredInstallPrompt) {
      return 'unavailable';
    }
    const promptEvent = this.deferredInstallPrompt;
    this.deferredInstallPrompt = null;
    this.canInstall.set(false);

    await promptEvent.prompt();
    const { outcome } = await promptEvent.userChoice;
    if (outcome === 'accepted') {
      this.isInstalled.set(true);
    }
    return outcome;
  }

  applyUpdate(): void {
    if (!this.waitingWorker) return;
    this.reloadOnControllerChange = true;
    this.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
  }

  async updateAppBadge(unreadCount: number): Promise<void> {
    const normalized = Math.max(0, Math.floor(unreadCount));
    this.lastBadgeCount.set(normalized);
    if (typeof navigator === 'undefined') return;
    const nav = navigator as NavigatorWithPwaApis;
    try {
      if (normalized > 0 && typeof nav.setAppBadge === 'function') {
        await nav.setAppBadge(normalized);
      } else if (normalized === 0 && typeof nav.clearAppBadge === 'function') {
        await nav.clearAppBadge();
      }
    } catch {
      // Badging API may throw if document is not in a secure/permitted context
    }
  }

  async toggleNotifications(): Promise<{ enabled: boolean; message: string }> {
    if (!this.supportsNotifications) {
      return {
        enabled: false,
        message: 'Desktop notifications are not supported in this browser.',
      };
    }

    if (this.notificationsEnabled()) {
      this.notificationsEnabled.set(false);
      this.persistPrefs();
      return { enabled: false, message: 'Desktop notifications paused.' };
    }

    let perm = Notification.permission;
    if (perm === 'default') {
      perm = await Notification.requestPermission();
    }
    this.notificationPermission.set(perm);

    if (perm !== 'granted') {
      this.notificationsEnabled.set(false);
      this.persistPrefs();
      return {
        enabled: false,
        message: 'Notification permission was denied by the browser.',
      };
    }

    this.notificationsEnabled.set(true);
    this.persistPrefs();
    return {
      enabled: true,
      message: 'Desktop notifications enabled for 2FA codes & urgent arrivals.',
    };
  }

  async sendTestNotification(): Promise<boolean> {
    if (!this.supportsNotifications) return false;
    if (Notification.permission !== 'granted') {
      const result = await this.toggleNotifications();
      if (!result.enabled) return false;
    }
    await this.showOsNotification(
      'Mail Forge Notifications Active',
      'New 2FA codes and urgent tasks will alert you right here.',
      'two_factor'
    );
    return true;
  }

  async notifyNewArrivals(newEmails: CategorizedEmail[]): Promise<void> {
    if (
      !this.notificationsEnabled() ||
      !this.supportsNotifications ||
      Notification.permission !== 'granted' ||
      newEmails.length === 0
    ) {
      return;
    }

    const unreadNew = newEmails.filter((e) => e.raw.unread);
    if (unreadNew.length === 0) return;

    const newTwoFactor = unreadNew.filter((e) => e.categoryId === 'two_factor');
    if (newTwoFactor.length > 0) {
      const latest = newTwoFactor[0];
      const code = latest.twoFactorMeta?.code || '';
      const svc = latest.twoFactorMeta?.serviceName || latest.raw.fromName;
      await this.showOsNotification(
        `2FA Code: ${code} (${svc})`,
        `${latest.raw.subject} — ${latest.raw.accountEmail}`,
        'two_factor'
      );
      return;
    }

    const urgentTasks = unreadNew.filter(
      (e) => e.categoryId === 'tasks' && e.taskMeta?.priority === 'Urgent'
    );
    if (urgentTasks.length > 0) {
      const top = urgentTasks[0];
      await this.showOsNotification(
        `Action Required: ${top.taskMeta?.source || top.raw.fromName}`,
        top.raw.subject,
        'tasks'
      );
      return;
    }

    const directMessages = unreadNew.filter((e) => e.categoryId === 'inbox');
    if (directMessages.length > 0) {
      const first = directMessages[0];
      const title =
        directMessages.length === 1
          ? `New email from ${first.raw.fromName}`
          : `${directMessages.length} new direct emails`;
      await this.showOsNotification(title, first.raw.subject, 'inbox');
    }
  }

  registerMailtoHandler(): { ok: boolean; message: string } {
    if (!this.supportsProtocolHandler) {
      return {
        ok: false,
        message: 'Protocol handler registration is not supported in this browser.',
      };
    }
    try {
      const handlerUrl = new URL('./?mailto=%s', document.baseURI).href;
      (navigator as NavigatorWithPwaApis).registerProtocolHandler!(
        'mailto',
        handlerUrl
      );
      this.mailtoRegistered.set(true);
      this.persistPrefs();
      return {
        ok: true,
        message: 'Requested OS registration for mailto: links in Mail Forge.',
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: `Could not register mailto: handler (${msg})`,
      };
    }
  }

  async shareEmailNative(email: CategorizedEmail): Promise<boolean> {
    if (!this.supportsNativeShare) return false;
    try {
      const url =
        email.primaryAction?.url ||
        email.travelMeta?.checkinUrl ||
        email.newsletterMeta?.unsubscribeUrl ||
        email.orderMeta?.trackingUrl ||
        email.taskMeta?.actionUrl ||
        email.notificationMeta?.actionUrl;
      await navigator.share({
        title: email.raw.subject,
        text: `${email.raw.fromName}: ${email.raw.snippet}`,
        ...(url ? { url } : {}),
      });
      return true;
    } catch {
      return false;
    }
  }

  setAutoSyncEnabled(enabled: boolean): void {
    this.autoSyncEnabled.set(enabled);
    this.persistPrefs();
    if (enabled && this.swRegistration) {
      this.tryRegisterPeriodicSync(this.swRegistration);
    }
  }

  private async showOsNotification(
    title: string,
    body: string,
    categoryId: CategoryId
  ): Promise<void> {
    const iconUrl = new URL('assets/icons/icon-192.png', document.baseURI).href;
    const options: NotificationOptions = {
      body,
      icon: iconUrl,
      badge: iconUrl,
      tag: `mail-forge-${categoryId}`,
      data: { categoryId },
    };

    try {
      if (this.swRegistration?.showNotification) {
        await this.swRegistration.showNotification(title, options);
        return;
      }
      new Notification(title, options);
    } catch {
      // Ignore notification failures in restricted contexts
    }
  }

  private registerServiceWorker(callbacks: PwaInitCallbacks): void {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    // Skip SW registration inside Karma test runner
    if (typeof window !== 'undefined' && '__karma__' in window) {
      return;
    }

    const swUrl = new URL('sw.js', document.baseURI).href;
    const scopeUrl = new URL('./', document.baseURI).href;

    navigator.serviceWorker
      .register(swUrl, { scope: scopeUrl })
      .then((reg) => {
        this.swRegistration = reg;
        this.serviceWorkerActive.set(Boolean(reg.active));

        if (reg.waiting) {
          this.waitingWorker = reg.waiting;
          this.updateAvailable.set(true);
        }

        reg.addEventListener('updatefound', () => {
          const installing = reg.installing;
          if (!installing) return;
          installing.addEventListener('statechange', () => {
            if (installing.state === 'installed' && navigator.serviceWorker.controller) {
              this.waitingWorker = installing;
              this.updateAvailable.set(true);
            } else if (installing.state === 'activated') {
              this.serviceWorkerActive.set(true);
            }
          });
        });

        if (this.autoSyncEnabled()) {
          this.tryRegisterPeriodicSync(reg);
        }
      })
      .catch(() => {
        // Ignore registration error on unsupported origins
      });

    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (this.reloadOnControllerChange) {
        window.location.reload();
      }
    });

    navigator.serviceWorker.addEventListener('message', (event: MessageEvent) => {
      const data = event.data || {};
      if (data.type === 'NAVIGATE_CATEGORY' && data.categoryId) {
        callbacks.onNavigateCategory?.(data.categoryId);
      } else if (data.type === 'FLUSH_OFFLINE_QUEUE') {
        callbacks.onOnlineReconnect?.();
      } else if (data.type === 'PERIODIC_SYNC') {
        callbacks.onPeriodicSync?.();
      }
    });
  }

  private tryRegisterPeriodicSync(reg: ServiceWorkerRegistration): void {
    const periodicSync = (reg as ServiceWorkerRegistration & {
      periodicSync?: {
        register: (tag: string, options: { minInterval: number }) => Promise<void>;
      };
    }).periodicSync;
    if (!periodicSync) return;
    periodicSync
      .register('mail-forge-sync', { minInterval: 15 * 60 * 1000 })
      .catch(() => {
        // Periodic Background Sync requires installed PWA + browser engagement
      });
  }

  private detectStandaloneMode(): boolean {
    if (typeof window === 'undefined') return false;
    const nav = navigator as NavigatorWithPwaApis;
    return Boolean(
      nav.standalone ||
        window.matchMedia?.('(display-mode: standalone)').matches ||
        window.matchMedia?.('(display-mode: window-controls-overlay)').matches
    );
  }

  private detectWcoVisible(): boolean {
    if (typeof navigator === 'undefined') return false;
    return Boolean((navigator as NavigatorWithPwaApis).windowControlsOverlay?.visible);
  }

  private detectNotificationPermission(): NotificationPermission | 'unsupported' {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      return 'unsupported';
    }
    return Notification.permission;
  }

  private loadPrefs(): PwaPrefs {
    try {
      const raw = localStorage.getItem(PWA_PREFS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        return {
          notificationsEnabled: Boolean(parsed.notificationsEnabled),
          autoSyncEnabled: Boolean(parsed.autoSyncEnabled),
          mailtoRegistered: Boolean(parsed.mailtoRegistered),
        };
      }
    } catch {
      // Ignore storage error
    }
    return {
      notificationsEnabled: false,
      autoSyncEnabled: false,
      mailtoRegistered: false,
    };
  }

  private persistPrefs(): void {
    try {
      const prefs: PwaPrefs = {
        notificationsEnabled: this.notificationsEnabled(),
        autoSyncEnabled: this.autoSyncEnabled(),
        mailtoRegistered: this.mailtoRegistered(),
      };
      localStorage.setItem(PWA_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Ignore storage error
    }
  }
}
