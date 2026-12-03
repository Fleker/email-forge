import {
  Component,
  computed,
  effect,
  ElementRef,
  HostListener,
  inject,
  OnDestroy,
  OnInit,
  signal,
  ViewChild,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { MatToolbarModule } from '@angular/material/toolbar';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { MatCardModule } from '@angular/material/card';
import { MatChipsModule } from '@angular/material/chips';
import { MatBadgeModule } from '@angular/material/badge';
import { MatFormFieldModule } from '@angular/material/form-field';
import { MatInputModule } from '@angular/material/input';
import { MatExpansionModule } from '@angular/material/expansion';
import { MatTooltipModule } from '@angular/material/tooltip';
import { MatDividerModule } from '@angular/material/divider';
import { MatSnackBar, MatSnackBarModule } from '@angular/material/snack-bar';
import {
  CategorizedEmail,
  CategoryId,
  CategoryViewTemplate,
  ComposeMode,
  CustomCategoryRule,
  EventRsvpStatus,
  GmailAccount,
  OrderDeliveryStatus,
} from './models/mail.model';
import { CategoryRegistryService } from './services/category-registry.service';
import { GmailApiService } from './services/gmail-api.service';
import { PwaLaunchIntent, PwaService } from './services/pwa.service';
import { EmailHtmlViewerComponent } from './components/email-html-viewer/email-html-viewer.component';

export interface NotificationRepoGroup {
  repoOrProject: string;
  items: CategorizedEmail[];
  unreadCount: number;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    MatToolbarModule,
    MatButtonModule,
    MatIconModule,
    MatCardModule,
    MatChipsModule,
    MatBadgeModule,
    MatFormFieldModule,
    MatInputModule,
    MatExpansionModule,
    MatTooltipModule,
    MatDividerModule,
    MatSnackBarModule,
    EmailHtmlViewerComponent,
  ],
  templateUrl: './app.component.html',
  styleUrl: './app.component.scss',
})
export class AppComponent implements OnInit, OnDestroy {
  readonly gmailService = inject(GmailApiService);
  readonly categoryRegistry = inject(CategoryRegistryService);
  readonly pwaService = inject(PwaService);
  private readonly snackBar = inject(MatSnackBar);

  @ViewChild('searchInput') searchInputRef?: ElementRef<HTMLInputElement>;
  private autoSyncIntervalId: ReturnType<typeof setInterval> | null = null;

  // Navigation & filter state
  readonly selectedAccountId = signal<string>('all');
  readonly selectedCategoryId = signal<CategoryId>('all');
  readonly searchQuery = signal<string>('');
  readonly selectedEmailId = signal<string | null>(null);
  readonly expandedEmailIds = signal<Set<string>>(new Set());

  // Modals state
  readonly showOAuthModal = signal<boolean>(false);
  readonly showAddCategoryModal = signal<boolean>(false);
  readonly showComposeModal = signal<boolean>(false);
  readonly showPwaModal = signal<boolean>(false);
  readonly composeMode = signal<ComposeMode>('new');
  readonly forwardingEmail = signal<CategorizedEmail | null>(null);

  // Unified Compose / Reply / Forward fields
  readonly composeFromAccountId = signal<string>('');
  readonly forwardTo = signal<string>('');
  readonly composeCc = signal<string>('');
  readonly composeSubject = signal<string>('');
  readonly forwardNote = signal<string>('');
  readonly forwardArchiveAfter = signal<boolean>(true);

  // OAuth form fields
  readonly oauthClientId = signal<string>('');
  readonly oauthClientSecret = signal<string>('');
  readonly oauthRedirectUri = signal<string>('');
  readonly oauthLoginHint = signal<string>('');

  // New Custom Category form fields
  readonly newCatLabel = signal<string>('');
  readonly newCatIcon = signal<string>('bookmark');
  readonly newCatColor = signal<string>('#6366f1');
  readonly newCatDescription = signal<string>('');
  readonly newCatSenders = signal<string>('');
  readonly newCatSubjects = signal<string>('');
  readonly newCatBodies = signal<string>('');
  readonly newCatRegex = signal<string>('');
  readonly newCatRegexLabel = signal<string>('Reference');

  // Local RSVP state overrides for events
  readonly rsvpOverrides = signal<Record<string, EventRsvpStatus>>({});

  readonly accounts = this.gmailService.accounts;
  readonly plugins = this.categoryRegistry.plugins;

  // Emails filtered by Account + Search Query (used to compute category badge counts)
  readonly accountAndSearchFilteredEmails = computed<CategorizedEmail[]>(() => {
    const acctId = this.selectedAccountId();
    const q = this.searchQuery().trim().toLowerCase();

    return this.gmailService.categorizedEmails().filter((item) => {
      if (acctId !== 'all' && item.raw.accountId !== acctId) {
        return false;
      }
      if (!q) return true;
      const haystack = [
        item.raw.subject,
        item.raw.fromName,
        item.raw.fromEmail,
        item.raw.snippet,
        item.raw.bodyText,
        item.orderMeta?.trackingNumber || '',
        item.orderMeta?.orderNumber || '',
        item.travelMeta?.provider || '',
        item.travelMeta?.confirmationCode || '',
        item.travelMeta?.origin || '',
        item.travelMeta?.destination || '',
        item.travelMeta?.flightOrTrainNumber || '',
        item.billMeta?.billerName || '',
        item.financeMeta?.institution || '',
        item.financeMeta?.counterparty || '',
        item.financeMeta?.transactionType || '',
        item.taskMeta?.source || '',
        item.taskMeta?.actionType || '',
        item.taskMeta?.deadline || '',
        item.fundraiserMeta?.organization || '',
        item.fundraiserMeta?.campaignType || '',
        item.promotionMeta?.brand || '',
        item.promotionMeta?.promoCode || '',
        item.promotionMeta?.offerHighlight || '',
        item.notificationMeta?.repoOrProject || '',
        item.twoFactorMeta?.code || '',
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  });

  // Emails in the currently selected category
  readonly activeEmails = computed<CategorizedEmail[]>(() => {
    const catId = this.selectedCategoryId();
    const list = this.accountAndSearchFilteredEmails();
    if (catId === 'all') {
      return list;
    }
    return list.filter((item) => item.categoryId === catId);
  });

  // Unread 2FA codes across the currently selected account filter (for top floating banner)
  readonly activeTwoFactorCodes = computed<CategorizedEmail[]>(() => {
    return this.accountAndSearchFilteredEmails().filter(
      (item) => item.categoryId === 'two_factor' && item.raw.unread
    );
  });

  // Category counts for left sidebar
  readonly categoryCounts = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = {
      all: 0,
      inbox: 0,
    };
    for (const plugin of this.plugins()) {
      counts[plugin.id] = 0;
    }
    for (const item of this.accountAndSearchFilteredEmails()) {
      counts['all'] = (counts['all'] || 0) + 1;
      counts[item.categoryId] = (counts[item.categoryId] || 0) + 1;
    }
    return counts;
  });

  // Unread counts per account for top switcher pills
  readonly accountCounts = computed<Record<string, number>>(() => {
    const counts: Record<string, number> = { all: 0 };
    for (const item of this.gmailService.categorizedEmails()) {
      counts['all'] = (counts['all'] || 0) + 1;
      counts[item.raw.accountId] = (counts[item.raw.accountId] || 0) + 1;
    }
    return counts;
  });

  // Active view template based on selected category
  readonly activeViewTemplate = computed<CategoryViewTemplate>(() => {
    const catId = this.selectedCategoryId();
    if (catId === 'all' || catId === 'inbox') {
      return 'unified_inbox';
    }
    const plugin = this.categoryRegistry.getPlugin(catId);
    return plugin?.viewTemplate || 'custom_cards';
  });

  // Whether every email currently visible in the active list is expanded
  readonly allVisibleExpanded = computed<boolean>(() => {
    const list = this.activeEmails();
    const expanded = this.expandedEmailIds();
    return list.length > 0 && list.every((item) => expanded.has(item.raw.id));
  });

  // Grouped notifications by repository/project
  readonly notificationGroups = computed<NotificationRepoGroup[]>(() => {
    const items = this.activeEmails().filter(
      (e) => e.categoryId === 'notifications'
    );
    const map = new Map<string, CategorizedEmail[]>();
    for (const item of items) {
      const repo = item.notificationMeta?.repoOrProject || 'General';
      const arr = map.get(repo) || [];
      arr.push(item);
      map.set(repo, arr);
    }
    return Array.from(map.entries()).map(([repoOrProject, groupItems]) => ({
      repoOrProject,
      items: groupItems,
      unreadCount: groupItems.filter((i) => i.raw.unread).length,
    }));
  });

  // Currently selected newsletter for the split reader pane
  readonly selectedNewsletter = computed<CategorizedEmail | null>(() => {
    const newsletters = this.activeEmails().filter(
      (e) => e.categoryId === 'newsletters'
    );
    if (newsletters.length === 0) return null;
    const currentId = this.selectedEmailId();
    return (
      newsletters.find((n) => n.raw.id === currentId) || newsletters[0]
    );
  });

  // Orders summary KPIs
  readonly ordersSummary = computed(() => {
    const orders = this.activeEmails().filter((e) => e.categoryId === 'orders');
    const inTransit = orders.filter(
      (o) =>
        o.orderMeta?.status === 'Ordered' || o.orderMeta?.status === 'Shipped'
    ).length;
    const outForDelivery = orders.filter(
      (o) =>
        o.orderMeta?.status === 'Out for Delivery' ||
        o.orderMeta?.status === 'Ready for Pickup'
    ).length;
    const delivered = orders.filter(
      (o) => o.orderMeta?.status === 'Delivered'
    ).length;
    return { total: orders.length, inTransit, outForDelivery, delivered };
  });

  // Bills summary KPIs
  readonly billsSummary = computed(() => {
    const bills = this.activeEmails().filter((e) => e.categoryId === 'bills');
    let totalDue = 0;
    let manualActionCount = 0;
    let autopayCount = 0;
    for (const b of bills) {
      const meta = b.billMeta;
      if (!meta || meta.status === 'Paid') continue;
      totalDue += meta.amountNumeric;
      if (meta.autopay) {
        autopayCount++;
      } else {
        manualActionCount++;
      }
    }
    return {
      totalDueFormatted: `$${totalDue.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`,
      manualActionCount,
      autopayCount,
    };
  });

  // Finance summary KPIs
  readonly financeSummary = computed(() => {
    const items = this.activeEmails().filter((e) => e.categoryId === 'finance');
    let incoming = 0;
    let outgoing = 0;
    for (const item of items) {
      const meta = item.financeMeta;
      if (!meta) continue;
      if (meta.direction === 'Incoming') {
        incoming += meta.amountNumeric;
      } else if (meta.direction === 'Outgoing') {
        outgoing += meta.amountNumeric;
      }
    }
    const fmt = (n: number) =>
      `$${n.toLocaleString('en-US', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
    return {
      totalCount: items.length,
      incomingFormatted: fmt(incoming),
      outgoingFormatted: fmt(outgoing),
    };
  });

  // Tasks summary KPIs
  readonly tasksSummary = computed(() => {
    const items = this.activeEmails().filter((e) => e.categoryId === 'tasks');
    const urgentCount = items.filter(
      (t) => t.taskMeta?.priority === 'Urgent' || Boolean(t.taskMeta?.deadline)
    ).length;
    const devActionCount = items.filter(
      (t) => t.taskMeta?.actionType === 'Developer Action'
    ).length;
    return {
      total: items.length,
      urgentCount,
      devActionCount,
    };
  });

  // Travel summary KPIs
  readonly travelSummary = computed(() => {
    const items = this.activeEmails().filter((e) => e.categoryId === 'travel');
    const flights = items.filter((t) => t.travelMeta?.kind === 'Flight').length;
    const staysAndGround = items.filter(
      (t) =>
        t.travelMeta?.kind === 'Hotel' ||
        t.travelMeta?.kind === 'Car Rental' ||
        t.travelMeta?.kind === 'Train' ||
        t.travelMeta?.kind === 'Bus'
    ).length;
    const checkInReady = items.filter(
      (t) => t.travelMeta?.status === 'Check-In Open'
    ).length;
    return {
      total: items.length,
      flights,
      staysAndGround,
      checkInReady,
    };
  });

  // Total unread count across all accounts (synced to OS app icon badge)
  readonly totalUnreadCount = computed<number>(() => {
    return this.gmailService
      .categorizedEmails()
      .filter((item) => item.raw.unread).length;
  });

  // Compact status dot indicator for the PWA toolbar button
  readonly pwaAlertIndicator = computed<'offline' | 'update' | 'queued' | null>(() => {
    if (!this.pwaService.isOnline()) return 'offline';
    if (this.pwaService.updateAvailable()) return 'update';
    if (this.gmailService.pendingOfflineActionsCount() > 0) return 'queued';
    return null;
  });

  constructor() {
    effect(() => {
      void this.pwaService.updateAppBadge(this.totalUnreadCount());
    });

    effect(() => {
      const enabled = this.pwaService.autoSyncEnabled();
      this.stopAutoSyncTimer();
      if (enabled && typeof window !== 'undefined' && !('__karma__' in window)) {
        this.autoSyncIntervalId = setInterval(() => {
          const hasLiveAccount = this.accounts().some((a) => !a.isDemo);
          if (
            hasLiveAccount &&
            this.pwaService.isOnline() &&
            document.visibilityState === 'visible' &&
            !this.gmailService.isSyncing()
          ) {
            void this.syncAllAccountsWithNotifications();
          }
        }, 5 * 60 * 1000);
      }
    });
  }

  async ngOnInit(): Promise<void> {
    const cfg = this.gmailService.oauthConfig();
    this.oauthClientId.set(cfg.clientId);
    this.oauthClientSecret.set(cfg.clientSecret);
    this.oauthRedirectUri.set(cfg.redirectUri);

    this.pwaService.init({
      onNavigateCategory: (categoryId) => this.selectCategory(categoryId),
      onOnlineReconnect: () => {
        void this.handleOnlineReconnect();
      },
      onPeriodicSync: () => {
        void this.syncAllAccountsWithNotifications();
      },
    });

    let handledOAuth = false;
    try {
      const connected = await this.gmailService.handleOAuthCallbackIfPresent();
      if (connected) {
        handledOAuth = true;
        this.notify(`Connected Gmail account ${connected.email}`);
      }
    } catch (err: unknown) {
      handledOAuth = true;
      const msg = err instanceof Error ? err.message : String(err);
      this.notify(`OAuth callback error: ${msg}`);
    }

    if (!handledOAuth) {
      const intent = this.pwaService.consumeLaunchIntent();
      if (intent) {
        this.applyLaunchIntent(intent);
      }
    }
  }

  ngOnDestroy(): void {
    this.stopAutoSyncTimer();
  }

  @HostListener('window:keydown', ['$event'])
  onGlobalKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      if (this.showPwaModal()) {
        this.closePwaModal();
        return;
      }
      if (this.showComposeModal() || this.forwardingEmail()) {
        this.closeForwardModal();
        return;
      }
      if (this.showAddCategoryModal()) {
        this.closeAddCategoryModal();
        return;
      }
      if (this.showOAuthModal()) {
        this.closeOAuthModal();
        return;
      }
      return;
    }

    if (event.ctrlKey || event.metaKey || event.altKey) return;

    const target = event.target as HTMLElement | null;
    const tag = target?.tagName?.toUpperCase();
    if (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      target?.isContentEditable
    ) {
      return;
    }

    if (
      this.showComposeModal() ||
      this.forwardingEmail() ||
      this.showAddCategoryModal() ||
      this.showOAuthModal() ||
      this.showPwaModal()
    ) {
      return;
    }

    if (event.key === '/') {
      event.preventDefault();
      this.searchInputRef?.nativeElement.focus();
    } else if (event.key.toLowerCase() === 'c') {
      event.preventDefault();
      this.openNewEmailModal();
    } else if (event.key.toLowerCase() === 'r') {
      event.preventDefault();
      if (!this.gmailService.isSyncing()) {
        void this.syncAllAccountsWithNotifications();
      }
    }
  }

  applyLaunchIntent(intent: PwaLaunchIntent): void {
    if (intent.type === 'compose') {
      this.openComposeWithPrefill(intent);
      return;
    }
    if (
      intent.categoryId === 'all' ||
      intent.categoryId === 'inbox' ||
      this.categoryRegistry.getPlugin(intent.categoryId)
    ) {
      this.selectCategory(intent.categoryId);
    }
  }

  async syncAllAccountsWithNotifications(): Promise<void> {
    const beforeIds = new Set(
      this.gmailService.categorizedEmails().map((item) => item.raw.id)
    );
    await this.gmailService.syncAllAccounts();
    const newArrivals = this.gmailService
      .categorizedEmails()
      .filter((item) => item.raw.unread && !beforeIds.has(item.raw.id));
    if (newArrivals.length > 0) {
      await this.pwaService.notifyNewArrivals(newArrivals);
    }
  }

  async handleOnlineReconnect(): Promise<void> {
    const result = await this.gmailService.flushOfflineQueue();
    if (result.flushed > 0) {
      this.notify(
        `Synced ${result.flushed} offline action${result.flushed === 1 ? '' : 's'} to Gmail`
      );
    }
  }

  // PWA & App Features Modal methods
  openPwaModal(): void {
    this.showPwaModal.set(true);
  }

  closePwaModal(): void {
    this.showPwaModal.set(false);
  }

  async installPwaApp(): Promise<void> {
    const outcome = await this.pwaService.promptInstall();
    if (outcome === 'accepted') {
      this.notify('Mail Forge installed as an app!');
    } else if (outcome === 'dismissed') {
      this.notify('App installation dismissed.');
    } else {
      this.notify('Use your browser install icon or menu to install Mail Forge.');
    }
  }

  async toggleDesktopNotifications(): Promise<void> {
    const res = await this.pwaService.toggleNotifications();
    this.notify(res.message);
  }

  async testDesktopNotification(): Promise<void> {
    const ok = await this.pwaService.sendTestNotification();
    this.notify(
      ok
        ? 'Sent a test desktop notification.'
        : 'Enable desktop notifications first to send a test.'
    );
  }

  registerMailtoProtocol(): void {
    const res = this.pwaService.registerMailtoHandler();
    this.notify(res.message);
  }

  toggleAutoSync(enabled: boolean): void {
    this.pwaService.setAutoSyncEnabled(enabled);
    this.notify(
      enabled
        ? 'Background auto-sync enabled (every 5 minutes).'
        : 'Background auto-sync paused.'
    );
  }

  async flushOfflineNow(): Promise<void> {
    const res = await this.gmailService.flushOfflineQueue();
    if (res.flushed > 0) {
      this.notify(
        `Synced ${res.flushed} queued action${res.flushed === 1 ? '' : 's'} to Gmail`
      );
    } else if (res.remaining > 0) {
      this.notify(
        `${res.remaining} action${res.remaining === 1 ? '' : 's'} still waiting for network`
      );
    } else {
      this.notify('Offline sync queue is empty.');
    }
  }

  async shareEmail(email: CategorizedEmail, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.pwaService.shareEmailNative(email);
  }

  private stopAutoSyncTimer(): void {
    if (this.autoSyncIntervalId !== null) {
      clearInterval(this.autoSyncIntervalId);
      this.autoSyncIntervalId = null;
    }
  }

  selectAccount(accountId: string): void {
    this.selectedAccountId.set(accountId);
  }

  onAccountPillsWheel(event: WheelEvent): void {
    const el = event.currentTarget as HTMLElement | null;
    if (!el || el.scrollWidth <= el.clientWidth) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      el.scrollLeft += event.deltaY;
      event.preventDefault();
    }
  }

  selectCategory(categoryId: CategoryId, event?: Event): void {
    event?.stopPropagation();
    this.selectedCategoryId.set(categoryId);
    this.selectedEmailId.set(null);
    this.expandedEmailIds.set(new Set());
  }

  isEmailExpanded(emailId: string): boolean {
    return this.expandedEmailIds().has(emailId);
  }

  toggleEmailExpanded(email: CategorizedEmail, event?: Event): void {
    event?.stopPropagation();
    const currentlyExpanded = this.expandedEmailIds().has(email.raw.id);
    this.expandedEmailIds.update((prev) => {
      const next = new Set(prev);
      if (currentlyExpanded) {
        next.delete(email.raw.id);
      } else {
        next.add(email.raw.id);
      }
      return next;
    });
    if (!currentlyExpanded && email.raw.unread) {
      this.gmailService.markAsRead(email.raw.id);
    }
  }

  expandAllVisible(): void {
    const next = new Set(this.expandedEmailIds());
    for (const item of this.activeEmails()) {
      next.add(item.raw.id);
    }
    this.expandedEmailIds.set(next);
  }

  collapseAllVisible(): void {
    const visibleIds = new Set(this.activeEmails().map((e) => e.raw.id));
    this.expandedEmailIds.update((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (!visibleIds.has(id)) next.add(id);
      }
      return next;
    });
  }

  toggleExpandAllVisible(): void {
    if (this.allVisibleExpanded()) {
      this.collapseAllVisible();
    } else {
      this.expandAllVisible();
    }
  }

  selectEmail(email: CategorizedEmail): void {
    this.selectedEmailId.set(email.raw.id);
    if (email.raw.unread) {
      this.gmailService.markAsRead(email.raw.id);
    }
  }

  getAccountForEmail(email: CategorizedEmail): GmailAccount | undefined {
    return this.accounts().find((a) => a.id === email.raw.accountId);
  }

  getPluginForCategory(categoryId: CategoryId) {
    return this.categoryRegistry.getPlugin(categoryId);
  }

  getNotificationGroupIcon(repoOrProject: string): string {
    if (repoOrProject === 'Google Voice') return 'sms';
    if (repoOrProject === 'Trakt') return 'movie';
    return 'folder_special';
  }

  getNotificationGroupArchiveLabel(repoOrProject: string): string {
    if (repoOrProject === 'Google Voice') return 'Archive Texts';
    if (repoOrProject === 'Trakt') return 'Archive Activity';
    return 'Archive Repo';
  }

  getTravelKindIcon(kind?: string): string {
    switch (kind) {
      case 'Flight':
        return 'flight';
      case 'Hotel':
        return 'hotel';
      case 'Car Rental':
        return 'directions_car';
      case 'Train':
        return 'train';
      case 'Bus':
        return 'directions_bus';
      default:
        return 'luggage';
    }
  }

  async copyConfirmationCode(code: string, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.writeToClipboard(code);
    this.notify(`Copied confirmation code ${code}`);
  }

  async copyCodeAndArchive(
    email: CategorizedEmail,
    event?: Event
  ): Promise<void> {
    event?.stopPropagation();
    const code = email.twoFactorMeta?.code || '';
    if (code && navigator.clipboard) {
      try {
        await navigator.clipboard.writeText(code);
      } catch {
        // Ignore clipboard errors in headless browser environments
      }
    }
    await this.gmailService.archiveEmail(email.raw.id);
    this.notify(
      `Copied 2FA code ${code} (${email.twoFactorMeta?.serviceName}) & archived`
    );
  }

  async copyTrackingNumber(trackingNumber: string, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.writeToClipboard(trackingNumber);
    this.notify(`Copied tracking number ${trackingNumber}`);
  }

  async copyPromoCode(promoCode: string, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.writeToClipboard(promoCode);
    this.notify(`Copied promo code ${promoCode}`);
  }

  buildExportableMessageJson(email: CategorizedEmail): string {
    return JSON.stringify(email, null, 2);
  }

  async copyEmailJson(email: CategorizedEmail, event?: Event): Promise<void> {
    event?.stopPropagation();
    const json = this.buildExportableMessageJson(email);
    await this.writeToClipboard(json);
    this.notify(`Copied message JSON to clipboard (${email.raw.id})`);
  }

  private async writeToClipboard(text: string): Promise<void> {
    if (navigator.clipboard?.writeText) {
      try {
        await navigator.clipboard.writeText(text);
        return;
      } catch {
        // Fallback below if clipboard API is unavailable or denied
      }
    }
    try {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    } catch {
      // Ignore in headless test environments
    }
  }

  async archiveEmail(email: CategorizedEmail, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.gmailService.archiveEmail(email.raw.id);
    this.notify(`Archived "${email.raw.subject.slice(0, 42)}"`);
  }

  async toggleStar(email: CategorizedEmail, event?: Event): Promise<void> {
    event?.stopPropagation();
    await this.gmailService.toggleStar(email.raw.id);
  }

  async archiveDeliveredOrders(): Promise<void> {
    const deliveredIds = this.activeEmails()
      .filter(
        (e) => e.categoryId === 'orders' && e.orderMeta?.status === 'Delivered'
      )
      .map((e) => e.raw.id);
    if (deliveredIds.length === 0) {
      this.notify('No delivered orders to archive');
      return;
    }
    await this.gmailService.archiveBatch(deliveredIds);
    this.notify(`Archived ${deliveredIds.length} delivered order(s)`);
  }

  async archiveRepoGroup(group: NotificationRepoGroup, event?: Event): Promise<void> {
    event?.stopPropagation();
    const ids = group.items.map((i) => i.raw.id);
    await this.gmailService.archiveBatch(ids);
    this.notify(
      `Archived ${ids.length} notification(s) from ${group.repoOrProject}`
    );
  }

  async archiveAllInCurrentCategory(): Promise<void> {
    const ids = this.activeEmails().map((e) => e.raw.id);
    if (ids.length === 0) return;
    await this.gmailService.archiveBatch(ids);
    this.notify(`Archived ${ids.length} message(s)`);
  }

  openNewEmailModal(): void {
    this.openComposeWithPrefill({});
  }

  private openComposeWithPrefill(prefill: {
    to?: string;
    cc?: string;
    subject?: string;
    body?: string;
  }): void {
    const activeAcct = this.selectedAccountId();
    const defaultFrom =
      activeAcct !== 'all'
        ? activeAcct
        : this.accounts()[0]?.id || '';
    this.composeMode.set('new');
    this.forwardingEmail.set(null);
    this.composeFromAccountId.set(defaultFrom);
    this.forwardTo.set(prefill.to || '');
    this.composeCc.set(prefill.cc || '');
    this.composeSubject.set(prefill.subject || '');
    this.forwardNote.set(prefill.body || '');
    this.forwardArchiveAfter.set(false);
    this.showComposeModal.set(true);
  }

  openReplyModal(email: CategorizedEmail, event?: Event): void {
    event?.stopPropagation();
    const subj = email.raw.subject.toLowerCase().startsWith('re:')
      ? email.raw.subject
      : `Re: ${email.raw.subject}`;
    this.composeMode.set('reply');
    this.forwardingEmail.set(email);
    this.composeFromAccountId.set(email.raw.accountId);
    this.forwardTo.set(email.raw.fromEmail);
    this.composeCc.set('');
    this.composeSubject.set(subj);
    this.forwardNote.set('');
    this.forwardArchiveAfter.set(true);
    this.showComposeModal.set(true);
  }

  openForwardModal(email: CategorizedEmail, event?: Event): void {
    event?.stopPropagation();
    const subj = email.raw.subject.toLowerCase().startsWith('fwd:')
      ? email.raw.subject
      : `Fwd: ${email.raw.subject}`;
    this.composeMode.set('forward');
    this.forwardingEmail.set(email);
    this.composeFromAccountId.set(email.raw.accountId);
    this.forwardTo.set('');
    this.composeCc.set('');
    this.composeSubject.set(subj);
    this.forwardNote.set('Thought you might find this interesting:');
    this.forwardArchiveAfter.set(true);
    this.showComposeModal.set(true);
  }

  closeForwardModal(): void {
    this.showComposeModal.set(false);
    this.forwardingEmail.set(null);
  }

  async submitForward(): Promise<void> {
    const mode = this.composeMode();
    const original = this.forwardingEmail() || undefined;
    const to = this.forwardTo().trim();
    if (!to) return;

    const fromAccountId =
      this.composeFromAccountId() ||
      original?.raw.accountId ||
      this.accounts()[0]?.id ||
      '';

    const subject =
      this.composeSubject().trim() ||
      (original ? `Fwd: ${original.raw.subject}` : '(No Subject)');

    try {
      const sent = await this.gmailService.sendEmail({
        mode,
        fromAccountId,
        to,
        cc: this.composeCc().trim() || undefined,
        subject,
        body: this.forwardNote(),
        originalEmail: original,
      });

      if (original && this.forwardArchiveAfter()) {
        await this.gmailService.archiveEmail(original.raw.id);
      }

      this.showComposeModal.set(false);
      this.forwardingEmail.set(null);

      const actionVerb =
        mode === 'reply'
          ? 'Replied'
          : mode === 'forward'
          ? 'Forwarded'
          : 'Sent email';
      this.notify(
        `${actionVerb} from ${sent.fromEmail} to ${to}${
          original && this.forwardArchiveAfter() ? ' & archived' : ''
        }`
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.notify(`Send failed: ${msg}`);
    }
  }

  async rsvpEvent(
    email: CategorizedEmail,
    status: EventRsvpStatus,
    archiveAfter = false
  ): Promise<void> {
    this.rsvpOverrides.update((prev) => ({
      ...prev,
      [email.raw.id]: status,
    }));
    await this.gmailService.markAsRead(email.raw.id);
    if (archiveAfter) {
      await this.gmailService.archiveEmail(email.raw.id);
    }
    this.notify(`RSVP "${status}" recorded for ${email.eventMeta?.eventTitle}`);
  }

  getEffectiveRsvp(email: CategorizedEmail): EventRsvpStatus {
    return (
      this.rsvpOverrides()[email.raw.id] ||
      email.eventMeta?.rsvpStatus ||
      'Needs Action'
    );
  }

  getOrderStepIndex(status?: OrderDeliveryStatus): number {
    switch (status) {
      case 'Ordered':
        return 1;
      case 'Shipped':
        return 2;
      case 'Out for Delivery':
      case 'Ready for Pickup':
        return 3;
      case 'Delivered':
        return 4;
      default:
        return 1;
    }
  }

  // OAuth Modal methods
  openOAuthModal(): void {
    const cfg = this.gmailService.oauthConfig();
    this.oauthClientId.set(cfg.clientId);
    this.oauthClientSecret.set(cfg.clientSecret);
    this.oauthRedirectUri.set(cfg.redirectUri);
    this.showOAuthModal.set(true);
  }

  closeOAuthModal(): void {
    this.showOAuthModal.set(false);
  }

  saveOAuthSettings(): void {
    this.gmailService.saveOAuthConfig({
      clientId: this.oauthClientId(),
      clientSecret: this.oauthClientSecret(),
      redirectUri: this.oauthRedirectUri(),
    });
    this.notify('Saved Gmail OAuth configuration');
  }

  startAddGmailAccount(): void {
    this.saveOAuthSettings();
    if (!this.oauthClientId().trim()) {
      this.notify('Enter your GCP OAuth Client ID first');
      return;
    }
    const url = this.gmailService.buildGoogleOAuthUrl(
      this.oauthLoginHint().trim() || undefined
    );
    window.location.href = url;
  }

  // Custom Category Modal methods
  openAddCategoryModal(): void {
    this.newCatLabel.set('');
    this.newCatIcon.set('bookmark');
    this.newCatColor.set('#6366f1');
    this.newCatDescription.set('');
    this.newCatSenders.set('');
    this.newCatSubjects.set('');
    this.newCatBodies.set('');
    this.newCatRegex.set('');
    this.newCatRegexLabel.set('Reference');
    this.showAddCategoryModal.set(true);
  }

  closeAddCategoryModal(): void {
    this.showAddCategoryModal.set(false);
  }

  saveCustomCategory(): void {
    const label = this.newCatLabel().trim();
    if (!label) return;

    const splitCsv = (val: string) =>
      val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

    const rule: CustomCategoryRule = {
      id: label.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
      label,
      icon: this.newCatIcon().trim() || 'bookmark',
      badgeColor: this.newCatColor() || '#6366f1',
      description:
        this.newCatDescription().trim() || `Custom category for ${label}`,
      senderKeywords: splitCsv(this.newCatSenders()),
      subjectKeywords: splitCsv(this.newCatSubjects()),
      bodyKeywords: splitCsv(this.newCatBodies()),
      extractRegex: this.newCatRegex().trim() || undefined,
      extractLabel: this.newCatRegexLabel().trim() || 'Extracted',
    };

    this.categoryRegistry.registerCustomCategory(rule);
    this.showAddCategoryModal.set(false);
    this.selectedCategoryId.set(rule.id);
    this.notify(`Added custom category "${rule.label}"`);
  }

  deleteCustomCategory(id: CategoryId, event?: Event): void {
    event?.stopPropagation();
    this.categoryRegistry.removeCustomCategory(id);
    if (this.selectedCategoryId() === id) {
      this.selectedCategoryId.set('all');
    }
    this.notify('Removed custom category');
  }

  private notify(message: string): void {
    this.snackBar.open(message, 'Dismiss', {
      duration: 3200,
      horizontalPosition: 'end',
      verticalPosition: 'bottom',
    });
  }
}
