import { TestBed } from '@angular/core/testing';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { AppComponent } from './app.component';
import { CategoryRegistryService } from './services/category-registry.service';
import { GmailApiService } from './services/gmail-api.service';
import { PwaService, parseLaunchIntent } from './services/pwa.service';
import { RawEmailMessage } from './models/mail.model';
import {
  hasVisibleHtmlContent,
  sanitizeEmailHtml,
} from './components/email-html-viewer/email-html-viewer.component';

describe('Mail Forge — AppComponent & CategoryRegistryService', () => {
  beforeEach(async () => {
    localStorage.clear();
    await TestBed.configureTestingModule({
      imports: [AppComponent],
      providers: [provideNoopAnimations()],
    }).compileComponents();
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('should create the Mail Forge app and render multi-account pills without a reset header button', () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    expect(compiled.querySelector('.brand-title')?.textContent).toContain('Mail Forge');
    expect(fixture.componentInstance.accounts().length).toBe(3);
    expect(compiled.querySelector('[aria-label="Reset demo data"]')).toBeNull();
  });

  it('should render the header inboxes bar with horizontal scrolling enabled', () => {
    const fixture = TestBed.createComponent(AppComponent);
    fixture.detectChanges();
    const compiled = fixture.nativeElement as HTMLElement;
    const pills = compiled.querySelector('.account-pills') as HTMLElement | null;
    expect(pills).toBeTruthy();
    const style = window.getComputedStyle(pills!);
    expect(style.overflowX).toBe('auto');
    expect(style.flexWrap).toBe('nowrap');
  });

  it('should categorize all 6 built-in categories and extract structured metadata', () => {
    const registry = TestBed.inject(CategoryRegistryService);
    const gmail = TestBed.inject(GmailApiService);
    const categorized = gmail.categorizedEmails();

    const twoFactor = categorized.find((e) => e.raw.id === 'msg_2fa_1');
    expect(twoFactor?.categoryId).toBe('two_factor');
    expect(twoFactor?.twoFactorMeta?.code).toBe('849204');
    expect(twoFactor?.twoFactorMeta?.serviceName).toBe('GitHub');

    const orderJsonLd = categorized.find((e) => e.raw.id === 'msg_order_2');
    expect(orderJsonLd?.categoryId).toBe('orders');
    expect(orderJsonLd?.orderMeta?.merchant).toBe('B&H Photo Video');
    expect(orderJsonLd?.orderMeta?.carrier).toBe('UPS');
    expect(orderJsonLd?.orderMeta?.trackingNumber).toBe('1Z999AA10123456784');
    expect(orderJsonLd?.orderMeta?.status).toBe('Shipped');

    const bill = categorized.find((e) => e.raw.id === 'msg_bill_1');
    expect(bill?.categoryId).toBe('bills');
    expect(bill?.billMeta?.amountDue).toBe('$1,428.50');
    expect(bill?.billMeta?.accountLast4).toBe('4821');
    expect(bill?.billMeta?.status).toBe('Due Soon');

    const event = categorized.find((e) => e.raw.id === 'msg_event_1');
    expect(event?.categoryId).toBe('events');
    expect(event?.eventMeta?.isVirtual).toBeTrue();
    expect(event?.eventMeta?.meetingUrl).toContain('meet.google.com');

    const notif = categorized.find((e) => e.raw.id === 'msg_notif_1');
    expect(notif?.categoryId).toBe('notifications');
    expect(notif?.notificationMeta?.repoOrProject).toBe('fleker/feedly-for-obsidian');
    expect(notif?.notificationMeta?.referenceId).toBe('#42');

    const newsletter = categorized.find((e) => e.raw.id === 'msg_news_1');
    expect(newsletter?.categoryId).toBe('newsletters');
    expect(newsletter?.newsletterMeta?.publication).toContain('ByteByteGo');
    expect(newsletter?.newsletterMeta?.unsubscribeUrl).toContain('substack.com');

    const direct = categorized.find((e) => e.raw.id === 'msg_inbox_1');
    expect(direct?.categoryId).toBe('inbox');
    expect(registry.plugins().length).toBeGreaterThanOrEqual(6);
  });

  it('should filter emails by account and search query', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    const totalCount = app.activeEmails().length;
    app.selectAccount('acct_dev');
    expect(app.activeEmails().length).toBeLessThan(totalCount);
    expect(app.activeEmails().every((e) => e.raw.accountId === 'acct_dev')).toBeTrue();

    app.selectAccount('all');
    app.searchQuery.set('1Z999AA10123456784');
    expect(app.activeEmails().length).toBe(1);
    expect(app.activeEmails()[0].raw.id).toBe('msg_order_2');
  });

  it('should switch to specialized category view templates', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;

    app.selectCategory('orders');
    expect(app.activeViewTemplate()).toBe('orders_tracker');
    expect(app.ordersSummary().total).toBe(5);

    app.selectCategory('notifications');
    expect(app.activeViewTemplate()).toBe('notifications_rollup');
    expect(app.notificationGroups().length).toBe(4);

    app.selectCategory('newsletters');
    expect(app.activeViewTemplate()).toBe('newsletters_reader');
    expect(app.selectedNewsletter()).toBeTruthy();

    app.selectCategory('bills');
    expect(app.activeViewTemplate()).toBe('bills_ledger');
    expect(app.billsSummary().manualActionCount).toBe(2);

    app.selectCategory('events');
    expect(app.activeViewTemplate()).toBe('events_agenda');

    app.selectCategory('two_factor');
    expect(app.activeViewTemplate()).toBe('two_factor_vault');
  });

  it('should give the newsletter list and newsletter viewer independent scroll containers', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    app.selectCategory('newsletters');
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    const viewport = compiled.querySelector('.category-viewport') as HTMLElement;
    const list = compiled.querySelector('.newsletter-list') as HTMLElement;
    const reader = compiled.querySelector('.newsletter-reader-pane') as HTMLElement;

    expect(viewport.classList.contains('split-scroll-viewport')).toBeTrue();
    expect(window.getComputedStyle(viewport).overflowY).toBe('hidden');
    expect(window.getComputedStyle(list).overflowY).toBe('auto');
    expect(window.getComputedStyle(reader).overflowY).toBe('auto');
  });

  it('should archive delivered orders and batch-archive notification repo groups', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;

    app.selectCategory('orders');
    expect(app.ordersSummary().delivered).toBe(1);
    await app.archiveDeliveredOrders();
    expect(app.ordersSummary().delivered).toBe(0);

    app.selectCategory('notifications');
    const feedlyGroup = app
      .notificationGroups()
      .find((g) => g.repoOrProject === 'fleker/feedly-for-obsidian')!;
    expect(feedlyGroup.items.length).toBe(2);
    await app.archiveRepoGroup(feedlyGroup);
    expect(
      app
        .notificationGroups()
        .find((g) => g.repoOrProject === 'fleker/feedly-for-obsidian')
    ).toBeUndefined();
  });

  it('should forward a newsletter and archive it when forwardArchiveAfter is enabled', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;

    app.selectCategory('newsletters');
    const nl = app.selectedNewsletter()!;
    app.openForwardModal(nl);
    app.forwardTo.set('teammate@example.com');
    app.forwardNote.set('Great read on IMAP vs JMAP!');
    app.forwardArchiveAfter.set(true);

    await app.submitForward();
    expect(app.forwardingEmail()).toBeNull();
    expect(app.activeEmails().some((e) => e.raw.id === nl.raw.id)).toBeFalse();
  });

  it('should compose a new email using any available account as sender', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const gmail = TestBed.inject(GmailApiService);

    app.openNewEmailModal();
    expect(app.showComposeModal()).toBeTrue();
    expect(app.composeMode()).toBe('new');

    // Switch sender to the second account (fleker.dev@gmail.com)
    app.composeFromAccountId.set('acct_dev');
    app.forwardTo.set('collaborator@example.com');
    app.composeCc.set('team@example.com');
    app.composeSubject.set('Launching Email Forge');
    app.forwardNote.set('Here is the static web app link!');

    await app.submitForward();

    expect(app.showComposeModal()).toBeFalse();
    expect(gmail.sentMessages().length).toBe(1);
    expect(gmail.sentMessages()[0].fromAccountId).toBe('acct_dev');
    expect(gmail.sentMessages()[0].fromEmail).toBe('fleker.dev@gmail.com');
    expect(gmail.sentMessages()[0].to).toBe('collaborator@example.com');
    expect(gmail.sentMessages()[0].cc).toBe('team@example.com');
    expect(gmail.sentMessages()[0].subject).toBe('Launching Email Forge');
  });

  it('should reply to an email, quote original text, and allow selecting sender account', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const gmail = TestBed.inject(GmailApiService);

    const directMsg = app
      .activeEmails()
      .find((e) => e.raw.id === 'msg_inbox_1')!;
    app.openReplyModal(directMsg);

    expect(app.composeMode()).toBe('reply');
    expect(app.forwardTo()).toBe('alex.rivera@gmail.com');
    expect(app.composeSubject()).toBe(
      'Re: Tried out the Libertopolis export in Map-Forge!'
    );
    expect(app.composeFromAccountId()).toBe('acct_personal');

    app.forwardNote.set('Sunday morning in Brooklyn works great!');
    app.forwardArchiveAfter.set(true);
    await app.submitForward();

    expect(gmail.sentMessages().length).toBe(1);
    expect(gmail.sentMessages()[0].mode).toBe('reply');
    expect(gmail.sentMessages()[0].threadId).toBe('th_inbox_1');
    expect(gmail.sentMessages()[0].body).toContain(
      'Sunday morning in Brooklyn works great!'
    );
    expect(gmail.sentMessages()[0].body).toContain(
      'Alex Rivera <alex.rivera@gmail.com> wrote:'
    );
    expect(
      app.activeEmails().some((e) => e.raw.id === 'msg_inbox_1')
    ).toBeFalse();
  });

  it('should register a custom category rule dynamically and extract regex metadata', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;

    app.openAddCategoryModal();
    app.newCatLabel.set('Tabletop & Lore');
    app.newCatIcon.set('map');
    app.newCatSubjects.set('Libertopolis, Map-Forge');
    app.newCatRegex.set('(Map-Forge)');
    app.newCatRegexLabel.set('Project');
    app.saveCustomCategory();

    expect(app.selectedCategoryId()).toBe('tabletop_lore');
    expect(app.activeEmails().length).toBe(1);
    expect(app.activeEmails()[0].customMeta?.['Project']).toBe('Map-Forge');
  });

  it('should parse raw Gmail API message payloads with base64url bodies', () => {
    const gmail = TestBed.inject(GmailApiService);
    const rawBody = btoa('Your verification code is 774123');
    const parsed: RawEmailMessage = gmail.parseGmailApiMessage(
      {
        id: 'gmail_101',
        threadId: 'th_101',
        internalDate: String(Date.now()),
        labelIds: ['INBOX', 'UNREAD'],
        snippet: 'Your verification code is 774123',
        payload: {
          headers: [
            { name: 'From', value: '"Stripe Security" <support@stripe.com>' },
            { name: 'To', value: 'nick.personal@gmail.com' },
            { name: 'Subject', value: 'Stripe verification code: 774123' },
          ],
          mimeType: 'text/plain',
          body: { data: rawBody },
        },
      },
      gmail.accounts()[0]
    );

    expect(parsed.fromName).toBe('Stripe Security');
    expect(parsed.fromEmail).toBe('support@stripe.com');
    expect(parsed.bodyText).toContain('774123');
  });

  it('should paginate all unread emails and recent inbox emails across multiple pages and accounts in one sync', async () => {
    const gmail = TestBed.inject(GmailApiService);
    gmail.retryBaseDelayMs = 1;
    gmail.batchPacingMs = 0;

    const liveAccounts = [
      {
        id: 'acct_live_1',
        email: 'first@gmail.com',
        label: 'First',
        color: '#2563eb',
        accessToken: 'token-1',
        expiresAt: Date.now() + 3600_000,
        isDemo: false,
      },
      {
        id: 'acct_live_2',
        email: 'second@gmail.com',
        label: 'Second',
        color: '#7c3aed',
        accessToken: 'token-2',
        expiresAt: Date.now() + 3600_000,
        isDemo: false,
      },
    ];
    gmail.accounts.set(liveAccounts);
    gmail.rawMessages.set([]);

    const fetchSpy = spyOn(window, 'fetch').and.callFake(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string>)?.['Authorization'];

        // Account 1: 2 pages of unread emails + 1 recent INBOX query containing a read email
        if (auth === 'Bearer token-1' && url.includes('/messages?')) {
          expect(url).toContain('labelIds=INBOX');
          if (url.includes('labelIds=UNREAD')) {
            if (!url.includes('pageToken=')) {
              return new Response(
                JSON.stringify({
                  messages: [
                    { id: 'a1_m1', threadId: 't1' },
                    { id: 'a1_m2', threadId: 't2' },
                  ],
                  nextPageToken: 'page_2_token',
                }),
                { status: 200 }
              );
            }
            expect(url).toContain('pageToken=page_2_token');
            return new Response(
              JSON.stringify({
                messages: [
                  { id: 'a1_m2', threadId: 't2' },
                  { id: 'a1_m3_old_unread', threadId: 't3' },
                ],
              }),
              { status: 200 }
            );
          }
          // Recent INBOX list (includes read inbox message a1_m4_read)
          return new Response(
            JSON.stringify({
              messages: [
                { id: 'a1_m1', threadId: 't1' },
                { id: 'a1_m4_read', threadId: 't4r' },
              ],
            }),
            { status: 200 }
          );
        }

        // Account 2: 2 pages of unread emails + recent INBOX list
        if (auth === 'Bearer token-2' && url.includes('/messages?')) {
          if (url.includes('labelIds=UNREAD')) {
            if (!url.includes('pageToken=')) {
              return new Response(
                JSON.stringify({
                  messages: [{ id: 'a2_m1', threadId: 't4' }],
                  nextPageToken: 'acct2_page2',
                }),
                { status: 200 }
              );
            }
            return new Response(
              JSON.stringify({
                messages: [{ id: 'a2_m2', threadId: 't5' }],
              }),
              { status: 200 }
            );
          }
          return new Response(
            JSON.stringify({ messages: [{ id: 'a2_m1', threadId: 't4' }] }),
            { status: 200 }
          );
        }

        // Individual message payload fetches
        const idMatch = url.match(/\/messages\/([^?]+)\?format=full/);
        const msgId = idMatch ? decodeURIComponent(idMatch[1]) : 'unknown';
        const isReadMsg = msgId === 'a1_m4_read';
        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `th_${msgId}`,
            internalDate: String(Date.now()),
            labelIds: isReadMsg ? ['INBOX'] : ['INBOX', 'UNREAD'],
            snippet: `Body for ${msgId}`,
            payload: {
              headers: [
                { name: 'From', value: 'Sender <sender@example.com>' },
                { name: 'To', value: auth === 'Bearer token-1' ? 'first@gmail.com' : 'second@gmail.com' },
                { name: 'Subject', value: `Message ${msgId}` },
              ],
              mimeType: 'text/plain',
              body: { data: btoa(`Full text for ${msgId}`) },
            },
          }),
          { status: 200 }
        );
      }
    );

    await gmail.syncAllAccounts();

    const syncedIds = gmail.rawMessages().map((m) => m.id).sort();
    expect(syncedIds).toEqual([
      'a1_m1',
      'a1_m2',
      'a1_m3_old_unread',
      'a1_m4_read',
      'a2_m1',
      'a2_m2',
    ]);
    expect(gmail.rawMessages().find((m) => m.id === 'a1_m4_read')?.unread).toBeFalse();
    expect(gmail.rawMessages().find((m) => m.id === 'a1_m3_old_unread')?.unread).toBeTrue();
    expect(gmail.isSyncing()).toBeFalse();
    expect(gmail.syncProgress()).toBeNull();
    expect(gmail.syncError()).toBeNull();

    // Second sync should reuse cached message bodies without re-fetching format=full
    fetchSpy.calls.reset();
    await gmail.syncAllAccounts();
    const fullBodyFetchesOnResync = fetchSpy.calls
      .allArgs()
      .map((a) => String(a[0]))
      .filter((u) => u.includes('format=full'));
    expect(fullBodyFetchesOnResync.length).toBe(0);
    expect(gmail.rawMessages().length).toBe(6);
  });

  it('should recover from Gmail 403 userRateLimitExceeded, 429, and 401 token expiry in a single sync', async () => {
    const gmail = TestBed.inject(GmailApiService);
    gmail.retryBaseDelayMs = 1;
    gmail.batchPacingMs = 0;
    gmail.saveOAuthConfig({
      clientId: 'cid',
      clientSecret: 'csec',
      redirectUri: 'http://localhost:4205/',
    });
    gmail.accounts.set([
      {
        id: 'acct_rate',
        email: 'heavy@gmail.com',
        label: 'Heavy',
        color: '#2563eb',
        accessToken: 'stale-token',
        refreshToken: 'refresh-xyz',
        expiresAt: Date.now() + 3600_000,
        isDemo: false,
      },
    ]);
    gmail.rawMessages.set([]);

    const attempts = new Map<string, number>();

    spyOn(window, 'fetch').and.callFake(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const auth = (init?.headers as Record<string, string>)?.['Authorization'];

        // OAuth token refresh endpoint
        if (url.includes('oauth2.googleapis.com/token')) {
          return new Response(
            JSON.stringify({ access_token: 'fresh-token', expires_in: 3600 }),
            { status: 200 }
          );
        }

        if (url.includes('/messages?')) {
          if (url.includes('labelIds=UNREAD')) {
            return new Response(
              JSON.stringify({
                messages: [
                  { id: 'm_403', threadId: 't1' },
                  { id: 'm_429', threadId: 't2' },
                  { id: 'm_401', threadId: 't3' },
                ],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ messages: [] }), { status: 200 });
        }

        const idMatch = url.match(/\/messages\/([^?]+)\?format=full/);
        const msgId = idMatch ? decodeURIComponent(idMatch[1]) : 'unknown';
        const count = (attempts.get(msgId) || 0) + 1;
        attempts.set(msgId, count);

        // Simulate Gmail 403 userRateLimitExceeded on first 2 tries
        if (msgId === 'm_403' && count <= 2) {
          return new Response(
            JSON.stringify({
              error: {
                code: 403,
                errors: [{ reason: 'userRateLimitExceeded' }],
              },
            }),
            { status: 403 }
          );
        }

        // Simulate HTTP 429 on first 2 tries
        if (msgId === 'm_429' && count <= 2) {
          return new Response('Rate Limit Exceeded', { status: 429 });
        }

        // Simulate mid-sync 401 token expiry until refreshed
        if (msgId === 'm_401' && auth === 'Bearer stale-token') {
          return new Response('Unauthorized', { status: 401 });
        }

        return new Response(
          JSON.stringify({
            id: msgId,
            threadId: `th_${msgId}`,
            internalDate: String(Date.now()),
            labelIds: ['INBOX', 'UNREAD'],
            snippet: `Recovered ${msgId}`,
            payload: {
              headers: [
                { name: 'From', value: 'Sender <sender@example.com>' },
                { name: 'To', value: 'heavy@gmail.com' },
                { name: 'Subject', value: `Recovered ${msgId}` },
              ],
              mimeType: 'text/plain',
              body: { data: btoa(`Recovered body ${msgId}`) },
            },
          }),
          { status: 200 }
        );
      }
    );

    await gmail.syncAllAccounts();

    expect(gmail.syncError()).toBeNull();
    expect(gmail.rawMessages().map((m) => m.id).sort()).toEqual([
      'm_401',
      'm_403',
      'm_429',
    ]);
  });

  it('should sanitize email HTML, strip scripts/handlers, preserve images, and rewrite inline cid parts', () => {
    const dirtyHtml = `
      <div>
        <script>alert('xss')</script>
        <img src="https://example.com/photo.png" onerror="evil()" alt="Photo">
        <a href="https://example.com/article">Read</a>
        <a href="javascript:alert(1)">Bad Link</a>
      </div>
    `;
    const clean = sanitizeEmailHtml(dirtyHtml);
    expect(clean).not.toContain('<script>');
    expect(clean).not.toContain('onerror');
    expect(clean).not.toContain('javascript:');
    expect(clean).toContain('https://example.com/photo.png');
    expect(clean).toContain('target="_blank"');
    expect(clean).toContain('rel="noopener noreferrer"');

    // Script-only JSON-LD HTML should NOT count as renderable HTML
    const jsonLdOnly = `<script type="application/ld+json">{"@type":"Order"}</script>`;
    expect(hasVisibleHtmlContent(jsonLdOnly)).toBeFalse();
    expect(hasVisibleHtmlContent('<p>Hello <img src="https://example.com/a.png"></p>')).toBeTrue();

    // Gmail inline cid: image extraction
    const gmail = TestBed.inject(GmailApiService);
    const parsed = gmail.parseGmailApiMessage(
      {
        id: 'msg_cid_1',
        threadId: 'th_cid_1',
        internalDate: String(Date.now()),
        labelIds: ['INBOX', 'UNREAD'],
        snippet: 'Inline image email',
        payload: {
          headers: [
            { name: 'From', value: 'USPS Informed Delivery <USPSInformeddelivery@email.informeddelivery.usps.com>' },
            { name: 'To', value: 'nick.personal@gmail.com' },
            { name: 'Subject', value: 'Your Daily Digest' },
          ],
          mimeType: 'multipart/related',
          parts: [
            {
              mimeType: 'text/html',
              body: { data: btoa('<p>Mailpiece:</p><img src="cid:scan001@usps">') },
            },
            {
              mimeType: 'image/png',
              headers: [{ name: 'Content-ID', value: '<scan001@usps>' }],
              body: { data: btoa('fake-png-bytes') },
            },
          ],
        },
      },
      gmail.accounts()[0]
    );

    expect(parsed.bodyHtml).toContain('data:image/png;base64,');
    expect(parsed.bodyHtml).not.toContain('cid:scan001@usps');

    // Verify newsletter viewer renders iframe for HTML newsletter
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    app.selectCategory('newsletters');
    fixture.detectChanges();
    const iframe = (fixture.nativeElement as HTMLElement).querySelector(
      'iframe.email-html-frame'
    );
    expect(iframe).toBeTruthy();
  });

  it('should collapse emails in list views by default and allow expanding individually or all at once', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    const compiled = fixture.nativeElement as HTMLElement;
    expect(app.activeEmails().length).toBeGreaterThan(0);
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(0);

    // Click first collapsed row to expand
    const firstRow = compiled.querySelector('.email-collapsed-row') as HTMLElement;
    expect(firstRow).toBeTruthy();
    firstRow.click();
    fixture.detectChanges();
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(1);

    // Click again to collapse
    firstRow.click();
    fixture.detectChanges();
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(0);

    // Expand All then Collapse All
    app.toggleExpandAllVisible();
    fixture.detectChanges();
    expect(app.allVisibleExpanded()).toBeTrue();
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(
      app.activeEmails().length
    );

    app.toggleExpandAllVisible();
    fixture.detectChanges();
    expect(app.allVisibleExpanded()).toBeFalse();
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(0);

    // Works in category list views (e.g., orders) and resets on category switch
    app.selectCategory('orders');
    fixture.detectChanges();
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(0);
    app.toggleEmailExpanded(app.activeEmails()[0]);
    fixture.detectChanges();
    expect(compiled.querySelectorAll('.email-expanded-body').length).toBe(1);
    expect(app.activeEmails()[0].raw.unread).toBeFalse();
  });

  it('should export message JSON to clipboard for tests and GitHub issues', async () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    const target = app.activeEmails().find((e) => e.raw.id === 'msg_order_2')!;
    const json = app.buildExportableMessageJson(target);
    const parsed = JSON.parse(json);

    expect(parsed.categoryId).toBe('orders');
    expect(parsed.raw.id).toBe('msg_order_2');
    expect(parsed.raw.subject).toContain('B&H Order');
    expect(parsed.orderMeta.trackingNumber).toBe('1Z999AA10123456784');

    let copiedText = '';
    spyOn(navigator.clipboard, 'writeText').and.callFake(async (text: string) => {
      copiedText = text;
    });

    await app.copyEmailJson(target);
    expect(copiedText).toBe(json);

    // Expanding a card should show the Copy JSON action button
    app.toggleEmailExpanded(target);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).toContain('Copy JSON');
  });

  it('should classify Target orders and Drive Up pickups as orders while ignoring Target promos', () => {
    const registry = TestBed.inject(CategoryRegistryService);
    const baseMsg: RawEmailMessage = {
      id: 'target_1',
      threadId: 'th_t1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Target',
      fromEmail: 'orders@oe.target.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'We got your order #9012837465123',
      snippet: 'Thanks for your Target order.',
      bodyText: 'Order #9012837465123\nTotal: $46.82',
      bodyHtml: '',
      timestamp: '2026-11-16T14:45:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    };

    const confirmed = registry.categorize(baseMsg);
    expect(confirmed.categoryId).toBe('orders');
    expect(confirmed.orderMeta?.merchant).toBe('Target');
    expect(confirmed.orderMeta?.orderNumber).toBe('9012837465123');

    const pickup = registry.categorize({
      ...baseMsg,
      id: 'target_2',
      subject: 'Ready for pickup!',
      snippet: 'Your Target Drive Up order is ready at the store.',
      bodyText: 'Your order is ready for Drive Up at Brooklyn Atlantic Ave.',
    });
    expect(pickup.categoryId).toBe('orders');
    expect(pickup.orderMeta?.status).toBe('Ready for Pickup');

    const shipped = registry.categorize({
      ...baseMsg,
      id: 'target_3',
      subject: 'On its way! Arriving tomorrow',
      snippet: 'Your Target package is on its way.',
      bodyText: 'Carrier: FedEx\nTracking number: 771122334455',
    });
    expect(shipped.categoryId).toBe('orders');
    expect(shipped.orderMeta?.status).toBe('Shipped');

    const targetPromo = registry.categorize({
      ...baseMsg,
      id: 'target_promo',
      fromEmail: 'targetnews@em.target.com',
      subject: 'Save 25% on patio furniture this weekend!',
      snippet: 'Shop Target Circle deals and save big.',
      bodyText: 'Shop now and save 25% off patio furniture.',
      headers: { 'list-unsubscribe': '<https://target.com/unsub>' },
    });
    expect(targetPromo.categoryId).not.toBe('orders');
  });

  it('should classify USPS Informed Delivery daily digests as Orders & Packages', () => {
    const registry = TestBed.inject(CategoryRegistryService);
    const digest = registry.categorize({
      id: 'usps_1',
      threadId: 'th_u1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'USPS Informed Delivery',
      fromEmail: 'USPSInformeddelivery@email.informeddelivery.usps.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Your Daily Digest',
      snippet: 'You have 3 mailpieces and 1 package arriving today.',
      bodyText: 'You have 3 mailpieces and 1 package arriving today. Tracking 9400111899223847102934.',
      bodyHtml: '',
      timestamp: '2026-11-16T12:30:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {
        'list-unsubscribe': '<https://informeddelivery.usps.com/unsubscribe>',
      },
    });

    expect(digest.categoryId).toBe('orders');
    expect(digest.orderMeta?.merchant).toBe('USPS Informed Delivery');
    expect(digest.orderMeta?.carrier).toBe('USPS');
    expect(digest.orderMeta?.trackingNumber).toBe('9400111899223847102934');
    expect(digest.orderMeta?.status).toBe('Out for Delivery');
    expect(digest.orderMeta?.estimatedDelivery?.toLowerCase()).toBe('today');
    expect(digest.orderMeta?.itemsSummary).toContain('3 mailpieces & 1 package');

    const mailOnlyDigest = registry.categorize({
      id: 'usps_2',
      threadId: 'th_u2',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'USPS Informed Delivery',
      fromEmail: 'USPSInformeddelivery@email.informeddelivery.usps.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Your Daily Digest',
      snippet: 'There are 2 mailpieces coming to your mailbox soon.',
      bodyText: 'There are 2 mailpieces coming to your mailbox soon.',
      bodyHtml: '',
      timestamp: '2026-11-16T12:30:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(mailOnlyDigest.categoryId).toBe('orders');
    expect(mailOnlyDigest.orderMeta?.trackingUrl).toBe(
      'https://informeddelivery.usps.com/'
    );
  });

  it('should detect 2FA codes inside Google Voice SMS emails while ignoring non-OTP texts', () => {
    const registry = TestBed.inject(CategoryRegistryService);

    const gCode = registry.categorize({
      id: 'gv_2fa_1',
      threadId: 'th_gv1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: '22000',
      fromEmail: '15551234567.22000.xyz@txt.voice.google.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'New text message from 22000',
      snippet: 'G-593821 is your Google verification code.',
      bodyText:
        '<https://voice.google.com>\nG-593821 is your Google verification code.\n\nTo respond to this text message, reply to this email or visit Google Voice.\nGoogle LLC 1600 Amphitheatre Pkwy Mountain View CA 94043 USA',
      bodyHtml: '',
      timestamp: '2026-11-16T16:58:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(gCode.categoryId).toBe('two_factor');
    expect(gCode.twoFactorMeta?.code).toBe('G-593821');
    expect(gCode.twoFactorMeta?.serviceName).toBe('Google (Google Voice)');

    const bankSms = registry.categorize({
      id: 'gv_2fa_2',
      threadId: 'th_gv2',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: '72166',
      fromEmail: 'voice-noreply@google.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'New text message from 72166',
      snippet: 'Venmo: Your one-time code is 482910. Do not share.',
      bodyText:
        'Venmo: Your one-time code is 482910. Do not share.\n\nTo respond to this text message, reply to this email or visit Google Voice.\nMountain View CA 94043',
      bodyHtml: '',
      timestamp: '2026-11-16T16:59:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(bankSms.categoryId).toBe('two_factor');
    expect(bankSms.twoFactorMeta?.code).toBe('482910');
    expect(bankSms.twoFactorMeta?.serviceName).toBe('Venmo (Google Voice)');

    // Normal Google Voice text with phone number & ZIP footer must NOT match 2FA
    const normalSms = registry.categorize({
      id: 'gv_normal',
      threadId: 'th_gvn',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: '(555) 234-5678',
      fromEmail: '15551234567.15552345678.abc@txt.voice.google.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'New text message from (555) 234-5678',
      snippet: 'Hey are we still on for dinner at 7pm? Call me at 555-234-5678.',
      bodyText:
        'Hey are we still on for dinner at 7pm? Call me at 555-234-5678.\n\nTo respond to this text message, reply to this email or visit Google Voice.\nMountain View CA 94043',
      bodyHtml: '',
      timestamp: '2026-11-16T16:30:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(normalSms.categoryId).not.toBe('two_factor');
  });

  it('should classify and parse Google Voice text messages as notifications', () => {
    const registry = TestBed.inject(CategoryRegistryService);
    const sms = registry.categorize({
      id: 'gv_sms_1',
      threadId: 'th_gvsms1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Jordan (SMS)',
      fromEmail: '15551234567.15559876543.sms1@txt.voice.google.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'New text message from Jordan (555) 987-6543',
      snippet: 'Hey! Running 10 minutes late to the coffee shop.',
      bodyText:
        '<https://voice.google.com>\nHey! Running 10 minutes late to the coffee shop.\n\nTo respond to this text message, reply to this email or visit Google Voice.\nYOUR ACCOUNT\nGoogle LLC\n1600 Amphitheatre Pkwy\nMountain View CA 94043 USA',
      bodyHtml: '',
      timestamp: '2026-11-16T16:05:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });

    expect(sms.categoryId).toBe('notifications');
    expect(sms.notificationMeta?.source).toBe('Google Voice');
    expect(sms.notificationMeta?.kind).toBe('SMS');
    expect(sms.notificationMeta?.statusBadge).toBe('Text Message');
    expect(sms.notificationMeta?.senderContact).toBe('Jordan (555) 987-6543');
    expect(sms.notificationMeta?.parsedMessage).toBe(
      'Hey! Running 10 minutes late to the coffee shop.'
    );
    expect(sms.notificationMeta?.parsedMessage).not.toContain('Amphitheatre');

    const voicemail = registry.categorize({
      id: 'gv_vm_1',
      threadId: 'th_gvvm1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Google Voice',
      fromEmail: 'voice-noreply@google.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'New voicemail from Dentist Office (555) 444-3333',
      snippet: 'Hi Nick, calling to confirm your appointment on Thursday.',
      bodyText:
        'Hi Nick, calling to confirm your appointment on Thursday.\n\nTo respond to this text message, reply to this email or visit Google Voice.',
      bodyHtml: '',
      timestamp: '2026-11-16T15:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(voicemail.categoryId).toBe('notifications');
    expect(voicemail.notificationMeta?.statusBadge).toBe('Voicemail');
    expect(voicemail.notificationMeta?.senderContact).toBe(
      'Dentist Office (555) 444-3333'
    );
  });

  it('should classify Trakt reactions and comments as notifications', () => {
    const registry = TestBed.inject(CategoryRegistryService);
    const reaction = registry.categorize({
      id: 'trakt_1',
      threadId: 'th_tr1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Trakt',
      fromEmail: 'notifications@trakt.tv',
      toEmail: 'nick.personal@gmail.com',
      subject: 'cinephile_sam reacted to your comment on Severance S2E10',
      snippet: 'cinephile_sam reacted to your comment.',
      bodyText: 'cinephile_sam reacted to your comment.\nhttps://trakt.tv/comments/984721',
      bodyHtml: '',
      timestamp: '2026-11-16T15:50:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {
        'list-unsubscribe': '<https://trakt.tv/settings/notifications>',
      },
    });

    expect(reaction.categoryId).toBe('notifications');
    expect(reaction.notificationMeta?.source).toBe('Trakt');
    expect(reaction.notificationMeta?.repoOrProject).toBe('Trakt');
    expect(reaction.notificationMeta?.kind).toBe('Social');
    expect(reaction.notificationMeta?.statusBadge).toBe('Reaction');
    expect(reaction.notificationMeta?.senderContact).toBe('cinephile_sam');
    expect(reaction.notificationMeta?.actionUrl).toBe('https://trakt.tv/comments/984721');

    const reply = registry.categorize({
      id: 'trakt_2',
      threadId: 'th_tr2',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Trakt',
      fromEmail: 'noreply@trakt.tv',
      toEmail: 'nick.personal@gmail.com',
      subject: 'scifi_fan replied to your comment on Dune: Part Two',
      snippet: 'scifi_fan replied to your comment.',
      bodyText: 'scifi_fan replied to your comment on Dune: Part Two.',
      bodyHtml: '',
      timestamp: '2026-11-16T15:55:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(reply.categoryId).toBe('notifications');
    expect(reply.notificationMeta?.statusBadge).toBe('Reply');
  });

  it('should classify PayPal payments and TruMark transfers as bills', () => {
    const registry = TestBed.inject(CategoryRegistryService);

    const paypal = registry.categorize({
      id: 'pp_1',
      threadId: 'th_pp1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'service@paypal.com',
      fromEmail: 'service@paypal.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Receipt for your payment to DigitalOcean',
      snippet: 'You sent a payment of $24.00 USD to DigitalOcean.',
      bodyText: 'Receipt for your payment to DigitalOcean\nAmount: $24.00 USD\nPayment Date: Nov 16, 2026',
      bodyHtml: '',
      timestamp: '2026-11-16T11:20:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(paypal.categoryId).toBe('bills');
    expect(paypal.billMeta?.billType).toBe('PayPal Payment');
    expect(paypal.billMeta?.billerName).toBe('PayPal — DigitalOcean');
    expect(paypal.billMeta?.amountDue).toBe('$24.00');
    expect(paypal.billMeta?.status).toBe('Paid');

    const trumark = registry.categorize({
      id: 'tm_1',
      threadId: 'th_tm1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'TruMark Financial Credit Union',
      fromEmail: 'alerts@trumarkonline.org',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'External Transfer Completed — Account ending in 7742',
      snippet: 'Your TruMark Financial transfer of $350.00 has been processed.',
      bodyText: 'Transfer Amount: $350.00\nTransfer Date: Nov 16, 2026\nAccount ending in 7742',
      bodyHtml: '',
      timestamp: '2026-11-16T10:15:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(trumark.categoryId).toBe('bills');
    expect(trumark.billMeta?.billType).toBe('Bank Transfer');
    expect(trumark.billMeta?.billerName).toBe('TruMark Financial');
    expect(trumark.billMeta?.amountDue).toBe('$350.00');
    expect(trumark.billMeta?.accountLast4).toBe('7742');
    expect(trumark.billMeta?.status).toBe('Paid');

    // PayPal promotional emails should NOT be categorized as bills
    const paypalPromo = registry.categorize({
      id: 'pp_promo',
      threadId: 'th_ppp',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'PayPal',
      fromEmail: 'paypal@mail.paypal.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Earn 3% cash back this holiday season',
      snippet: 'Activate your special offer today.',
      bodyText: 'Earn 3% cash back when you shop this holiday season.',
      bodyHtml: '',
      timestamp: '2026-11-16T10:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'list-unsubscribe': '<https://paypal.com/unsub>' },
    });
    expect(paypalPromo.categoryId).not.toBe('bills');
  });

  it('should classify Zelle payments in the Finance category and compute incoming/outgoing totals', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const registry = TestBed.inject(CategoryRegistryService);

    app.selectCategory('finance');
    expect(app.activeViewTemplate()).toBe('finance_ledger');
    expect(app.financeSummary().totalCount).toBe(2);
    expect(app.financeSummary().incomingFormatted).toBe('$85.00');
    expect(app.financeSummary().outgoingFormatted).toBe('$120.00');

    const zelleIn = app.activeEmails().find((e) => e.raw.id === 'msg_finance_zelle_in')!;
    expect(zelleIn.financeMeta?.transactionType).toBe('Zelle');
    expect(zelleIn.financeMeta?.direction).toBe('Incoming');
    expect(zelleIn.financeMeta?.counterparty).toBe('Sam Carter');
    expect(zelleIn.financeMeta?.amount).toBe('$85.00');

    // Zelle sent through TruMark should go to Finance (not Bills)
    const zelleOut = app.activeEmails().find((e) => e.raw.id === 'msg_finance_zelle_out')!;
    expect(zelleOut.categoryId).toBe('finance');
    expect(zelleOut.financeMeta?.transactionType).toBe('Zelle');
    expect(zelleOut.financeMeta?.direction).toBe('Outgoing');
    expect(zelleOut.financeMeta?.counterparty).toBe('Maria Gomez');

    // Direct deposit also matches Finance
    const deposit = registry.categorize({
      id: 'fin_dd_1',
      threadId: 'th_dd1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Ally Bank',
      fromEmail: 'alerts@ally.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Direct deposit received: $2,450.00',
      snippet: 'A direct deposit of $2,450.00 was posted to your account.',
      bodyText: 'Direct deposit of $2,450.00 posted to account ending in 8811.',
      bodyHtml: '',
      timestamp: '2026-11-16T08:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(deposit.categoryId).toBe('finance');
    expect(deposit.financeMeta?.transactionType).toBe('Deposit');
    expect(deposit.financeMeta?.direction).toBe('Incoming');
  });

  it('should classify Google Developer Actions and action-required emails into the Tasks category', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const registry = TestBed.inject(CategoryRegistryService);

    app.selectCategory('tasks');
    expect(app.activeViewTemplate()).toBe('tasks_list');
    expect(app.tasksSummary().total).toBe(2);
    expect(app.tasksSummary().devActionCount).toBe(1);

    const gDev = app.activeEmails().find((e) => e.raw.id === 'msg_task_google_dev')!;
    expect(gDev.categoryId).toBe('tasks');
    expect(gDev.taskMeta?.source).toBe('Google Play Console');
    expect(gDev.taskMeta?.actionType).toBe('Developer Action');
    expect(gDev.taskMeta?.deadline).toBe('Dec 15, 2026');
    expect(gDev.taskMeta?.priority).toBe('Urgent');

    const docusign = app.activeEmails().find((e) => e.raw.id === 'msg_task_docusign')!;
    expect(docusign.categoryId).toBe('tasks');
    expect(docusign.taskMeta?.actionType).toBe('Signature');
    expect(docusign.taskMeta?.deadline).toBe('Nov 25, 2026');

    const cloudAction = registry.categorize({
      id: 'gcloud_action_1',
      threadId: 'th_gca1',
      accountId: 'acct_dev',
      accountEmail: 'fleker.dev@gmail.com',
      fromName: 'Google Cloud',
      fromEmail: 'cloudplatform-noreply@google.com',
      toEmail: 'fleker.dev@gmail.com',
      subject: '[Action Required] Complete OAuth verification for Mail Forge',
      snippet: 'Your Google Cloud project requires verification before Jan 10, 2027.',
      bodyText: 'Action required: Complete OAuth verification before Jan 10, 2027.',
      bodyHtml: '',
      timestamp: '2026-11-16T10:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(cloudAction.categoryId).toBe('tasks');
    expect(cloudAction.taskMeta?.source).toBe('Google Cloud');
    expect(cloudAction.taskMeta?.actionType).toBe('Developer Action');
  });

  it('should classify political fundraiser emails like Team Pappas into the Fundraisers category', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const registry = TestBed.inject(CategoryRegistryService);

    app.selectCategory('fundraisers');
    expect(app.activeViewTemplate()).toBe('fundraisers_deck');
    expect(app.activeEmails().length).toBe(1);

    const pappas = app.activeEmails()[0];
    expect(pappas.categoryId).toBe('fundraisers');
    expect(pappas.fundraiserMeta?.organization).toBe('Team Pappas');
    expect(pappas.fundraiserMeta?.campaignType).toBe('Political Campaign');
    expect(pappas.fundraiserMeta?.suggestedAmounts).toEqual(['$15', '$5', '$25']);
    expect(pappas.fundraiserMeta?.donateUrl).toContain('actblue.com');
    expect(pappas.fundraiserMeta?.unsubscribeUrl).toContain('chrispappas.org');

    const pacEmail = registry.categorize({
      id: 'fund_pac_1',
      threadId: 'th_fpac1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Granite Victory Fund',
      fromEmail: 'alerts@granitevictory.org',
      toEmail: 'nick.personal@gmail.com',
      subject: '3x match active before midnight!',
      snippet: 'Rush a donation of $10 before our FEC deadline.',
      bodyText: 'Rush a donation of $10 today! Paid for by Granite Victory Fund PAC.',
      bodyHtml: '',
      timestamp: '2026-11-16T09:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'list-unsubscribe': '<https://granitevictory.org/unsub>' },
    });
    expect(pacEmail.categoryId).toBe('fundraisers');
    expect(pacEmail.fundraiserMeta?.campaignType).toBe('PAC / Party');
  });

  it('should separate editorial Newsletters from Marketing Promotions', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const registry = TestBed.inject(CategoryRegistryService);

    app.selectCategory('newsletters');
    expect(app.activeViewTemplate()).toBe('newsletters_reader');
    expect(app.activeEmails().map((e) => e.raw.id)).toEqual([
      'msg_news_1',
      'msg_news_2',
    ]);

    app.selectCategory('promotions');
    expect(app.activeViewTemplate()).toBe('promotions_deals');
    expect(app.activeEmails().length).toBe(2);

    const bestBuy = app.activeEmails().find((e) => e.raw.id === 'msg_promo_bestbuy')!;
    expect(bestBuy.categoryId).toBe('promotions');
    expect(bestBuy.promotionMeta?.brand).toBe('Best Buy Deals');
    expect(bestBuy.promotionMeta?.offerHighlight).toBe('30% OFF');
    expect(bestBuy.promotionMeta?.promoCode).toBe('AUDIO30');
    expect(bestBuy.promotionMeta?.expiresNote?.toLowerCase()).toContain('ends tonight');

    const targetPromo = app.activeEmails().find((e) => e.raw.id === 'msg_promo_target')!;
    expect(targetPromo.categoryId).toBe('promotions');
    expect(targetPromo.promotionMeta?.offerHighlight).toBe('SAVE 25%');

    // A generic marketing email without Gmail CATEGORY_PROMOTIONS label still classifies as promotions
    const unlabeledPromo = registry.categorize({
      id: 'promo_unlabeled',
      threadId: 'th_pu',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'REI Co-op',
      fromEmail: 'offers@notices.rei.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Limited-time offer: 20% off one full-price item',
      snippet: 'Use promo code GEAR20 to save 20% off today.',
      bodyText: 'Members save 20% off one full-price item. Promo code: GEAR20.',
      bodyHtml: '',
      timestamp: '2026-11-16T08:30:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'list-unsubscribe': '<https://rei.com/unsub>' },
    });
    expect(unlabeledPromo.categoryId).toBe('promotions');
    expect(unlabeledPromo.promotionMeta?.promoCode).toBe('GEAR20');
  });

  it('should classify Robinhood, Bandcamp, and Nextdoor emails as Newsletters', () => {
    const registry = TestBed.inject(CategoryRegistryService);

    const robinhood = registry.categorize({
      id: 'nl_robinhood',
      threadId: 'th_rh',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Robinhood Snacks',
      fromEmail: 'snacks@robinhood.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Daily market briefing: tech earnings & dividend watch',
      snippet: 'Markets opened higher today as traders weighed quarterly statements.',
      bodyText:
        'Markets opened higher today as traders weighed quarterly dividend reports and trading volume.',
      bodyHtml: '',
      timestamp: '2026-12-03T12:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      headers: { 'list-unsubscribe': '<https://robinhood.com/unsubscribe>' },
    });
    expect(robinhood.categoryId).toBe('newsletters');
    expect(robinhood.newsletterMeta?.publication).toContain('Robinhood');

    const bandcamp = registry.categorize({
      id: 'nl_bandcamp',
      threadId: 'th_bc',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Bandcamp',
      fromEmail: 'noreply@bandcamp.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'New release from Synthwave Collective — Bandcamp Friday',
      snippet: 'Listen to the new album now on Bandcamp, limited-time offer on vinyl.',
      bodyText: 'Check out the latest release and Bandcamp Daily editorial feature.',
      bodyHtml: '',
      timestamp: '2026-12-03T11:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      headers: { 'list-unsubscribe': '<https://bandcamp.com/unsubscribe>' },
    });
    expect(bandcamp.categoryId).toBe('newsletters');
    expect(bandcamp.newsletterMeta?.publication).toBe('Bandcamp');

    const nextdoor = registry.categorize({
      id: 'nl_nextdoor',
      threadId: 'th_nd',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Nextdoor',
      fromEmail: 'reply@ss.email.nextdoor.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Top posts in your neighborhood today',
      snippet: 'Neighbors are discussing the new bakery opening on Main St.',
      bodyText: 'See top neighborhood discussions, local recommendations, and community posts.',
      bodyHtml: '',
      timestamp: '2026-12-03T10:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_SOCIAL'],
      headers: { 'list-unsubscribe': '<https://nextdoor.com/unsubscribe>' },
    });
    expect(nextdoor.categoryId).toBe('newsletters');
    expect(nextdoor.newsletterMeta?.publication).toBe('Nextdoor');
  });

  it('should classify Pokémon Center and Red Rider Leg Lamps order emails as Orders while excluding promos', () => {
    const registry = TestBed.inject(CategoryRegistryService);

    const pokemonOrder = registry.categorize({
      id: 'ord_pokemon_1',
      threadId: 'th_pk1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Pokémon Center',
      fromEmail: 'orders@pokemoncenter.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Order Confirmation #PC-98412045',
      snippet: 'Thank you for your Pokémon Center preorder!',
      bodyText:
        'Order #PC-98412045\nItem: Pikachu Sitting Cuties Plush + Booster Bundle\nTotal: $59.98',
      bodyHtml: '',
      timestamp: '2026-12-03T12:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(pokemonOrder.categoryId).toBe('orders');
    expect(pokemonOrder.orderMeta?.merchant).toBe('Pokémon Center');
    expect(pokemonOrder.orderMeta?.orderNumber).toBe('PC-98412045');

    const pokemonPromo = registry.categorize({
      id: 'promo_pokemon_1',
      threadId: 'th_pkp1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Pokémon Center',
      fromEmail: 'news@pokemoncenter.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'New Holiday Plush Collection — Shop Now!',
      snippet: 'Free shipping on orders over $20 for a limited time.',
      bodyText: 'Shop now and enjoy free shipping on our holiday plush collection.',
      bodyHtml: '',
      timestamp: '2026-12-03T11:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      headers: { 'list-unsubscribe': '<https://pokemoncenter.com/unsub>' },
    });
    expect(pokemonPromo.categoryId).toBe('promotions');

    const redRiderOrder = registry.categorize({
      id: 'ord_redrider_1',
      threadId: 'th_rr1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Red Rider Leg Lamps',
      fromEmail: 'orders@redriderleglamps.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Order #4821 confirmed — Thank you for your purchase!',
      snippet: 'We are getting your Major Award Leg Lamp ready to ship.',
      bodyText:
        'Order #4821\nItem: 45-Inch Full Size Major Award Leg Lamp\nCarrier: UPS\nTracking number: 1Z999AA10987654321\nTotal: $249.00',
      bodyHtml: '',
      timestamp: '2026-12-03T12:15:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(redRiderOrder.categoryId).toBe('orders');
    expect(redRiderOrder.orderMeta?.merchant).toBe('Red Rider Leg Lamps');
    expect(redRiderOrder.orderMeta?.orderNumber).toBe('4821');
    expect(redRiderOrder.orderMeta?.carrier).toBe('UPS');

    const redRiderPromo = registry.categorize({
      id: 'promo_redrider_1',
      threadId: 'th_rrp1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Red Rider Leg Lamps',
      fromEmail: 'deals@redriderleglamps.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Save 15% Off Holiday Leg Lamps!',
      snippet: 'Use code FRAGILE15 at checkout.',
      bodyText: 'Save 15% off all leg lamps this weekend. Use code FRAGILE15.',
      bodyHtml: '',
      timestamp: '2026-12-03T09:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      headers: { 'list-unsubscribe': '<https://redriderleglamps.com/unsub>' },
    });
    expect(redRiderPromo.categoryId).toBe('promotions');
  });

  it('should queue offline/failed Gmail mutations and flush them once reconnected', async () => {
    const gmail = TestBed.inject(GmailApiService);
    gmail.retryBaseDelayMs = 1;
    gmail.accounts.set([
      {
        id: 'acct_offline',
        email: 'offline@gmail.com',
        label: 'Offline',
        color: '#2563eb',
        accessToken: 'tok-off',
        expiresAt: Date.now() + 3600_000,
        isDemo: false,
      },
    ]);
    gmail.rawMessages.set([
      {
        id: 'off_m1',
        threadId: 'th_off1',
        accountId: 'acct_offline',
        accountEmail: 'offline@gmail.com',
        fromName: 'Alex',
        fromEmail: 'alex@example.com',
        toEmail: 'offline@gmail.com',
        subject: 'Offline triage test',
        snippet: 'Hello offline world',
        bodyText: 'Hello offline world',
        bodyHtml: '',
        timestamp: '2026-12-03T12:00:00Z',
        unread: true,
        starred: false,
        archived: false,
        labels: ['INBOX', 'UNREAD'],
        headers: {},
      },
    ]);

    let isNetworkUp = false;
    const replayedUrls: string[] = [];
    spyOn(window, 'fetch').and.callFake(async (input: RequestInfo | URL) => {
      if (!isNetworkUp) {
        throw new TypeError('Failed to fetch');
      }
      replayedUrls.push(String(input));
      return new Response(JSON.stringify({ id: 'off_m1' }), { status: 200 });
    });

    await gmail.archiveEmail('off_m1');
    expect(gmail.rawMessages()[0].archived).toBeTrue();
    expect(gmail.pendingOfflineActionsCount()).toBe(1);

    // Network comes back online -> flush replays queued mutation
    isNetworkUp = true;
    const result = await gmail.flushOfflineQueue();
    expect(result).toEqual({ flushed: 1, remaining: 0 });
    expect(gmail.pendingOfflineActionsCount()).toBe(0);
    expect(replayedUrls.some((u) => u.includes('/messages/off_m1/modify'))).toBeTrue();
  });

  it('should parse PWA launch intents (mailto, share target, shortcuts) without interfering with OAuth', () => {
    // OAuth callback ?code=... must never be intercepted
    expect(parseLaunchIntent('?code=4/0Abcd&scope=gmail')).toBeNull();

    // mailto: protocol handler
    const mailtoIntent = parseLaunchIntent(
      '?mailto=' +
        encodeURIComponent(
          'mailto:alice@example.com?subject=Hello%20Forge&cc=bob@example.com&body=Line%201'
        )
    );
    expect(mailtoIntent).toEqual({
      type: 'compose',
      to: 'alice@example.com',
      cc: 'bob@example.com',
      subject: 'Hello Forge',
      body: 'Line 1',
    });

    // Web Share Target
    const shareIntent = parseLaunchIntent(
      '?share_title=Cool%20Post&share_text=Check%20this%20out&share_url=https%3A%2F%2Fexample.com'
    );
    expect(shareIntent).toEqual({
      type: 'compose',
      subject: 'Cool Post',
      body: 'Check this out\n\nhttps://example.com',
    });

    // App shortcuts
    expect(parseLaunchIntent('?action=compose')).toEqual({ type: 'compose' });
    expect(parseLaunchIntent('?category=two_factor')).toEqual({
      type: 'category',
      categoryId: 'two_factor',
    });
  });

  it('should update OS app badge count and persist PWA preferences', async () => {
    const pwa = TestBed.inject(PwaService);
    let badgeArg: number | undefined;
    let cleared = false;

    const origSet = navigator.setAppBadge;
    const origClear = navigator.clearAppBadge;
    navigator.setAppBadge = async (n?: number) => {
      badgeArg = n;
    };
    navigator.clearAppBadge = async () => {
      cleared = true;
    };

    try {
      await pwa.updateAppBadge(7);
      expect(pwa.lastBadgeCount()).toBe(7);
      expect(badgeArg).toBe(7);

      await pwa.updateAppBadge(0);
      expect(pwa.lastBadgeCount()).toBe(0);
      expect(cleared).toBeTrue();
    } finally {
      navigator.setAppBadge = origSet;
      navigator.clearAppBadge = origClear;
    }

    pwa.setAutoSyncEnabled(true);
    expect(pwa.autoSyncEnabled()).toBeTrue();
    expect(JSON.parse(localStorage.getItem('mail_forge_pwa_prefs') || '{}').autoSyncEnabled).toBeTrue();
  });

  it('should apply mailto and category shortcut launch intents in AppComponent', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    app.applyLaunchIntent({
      type: 'compose',
      to: 'team@mailforge.dev',
      cc: 'ops@mailforge.dev',
      subject: 'PWA Mailto Test',
      body: 'Launched via protocol handler',
    });

    expect(app.showComposeModal()).toBeTrue();
    expect(app.forwardTo()).toBe('team@mailforge.dev');
    expect(app.composeCc()).toBe('ops@mailforge.dev');
    expect(app.composeSubject()).toBe('PWA Mailto Test');
    expect(app.forwardNote()).toBe('Launched via protocol handler');

    app.closeForwardModal();
    app.applyLaunchIntent({ type: 'category', categoryId: 'orders' });
    expect(app.selectedCategoryId()).toBe('orders');
    expect(app.activeViewTemplate()).toBe('orders_tracker');
  });

  it('should handle global keyboard shortcuts and ignore them inside text inputs', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    fixture.detectChanges();

    // Typing 'c' inside search input must NOT open compose modal
    const inputEl = fixture.nativeElement.querySelector(
      'input[aria-label="Search emails"]'
    ) as HTMLInputElement;
    inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true }));
    expect(app.showComposeModal()).toBeFalse();

    // Pressing 'c' on window opens compose modal, 'Escape' closes it
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'c' }));
    expect(app.showComposeModal()).toBeTrue();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(app.showComposeModal()).toBeFalse();

    // Opening PWA modal and closing with Escape
    app.openPwaModal();
    expect(app.showPwaModal()).toBeTrue();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(app.showPwaModal()).toBeFalse();
  });

  it('should render PWA offline/update banners, PWA modal, and sync unread count to app badge', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const pwa = TestBed.inject(PwaService);
    fixture.detectChanges();

    expect(pwa.lastBadgeCount()).toBe(app.totalUnreadCount());

    pwa.isOnline.set(false);
    pwa.updateAvailable.set(true);
    app.openPwaModal();
    fixture.detectChanges();

    const hostText = (fixture.nativeElement as HTMLElement).textContent || '';
    expect(hostText).toContain('Offline mode');
    expect(hostText).toContain('Reload to Update');
    expect(hostText).toContain('App & PWA Features');
    expect(hostText).toContain('Standalone App Mode');
    expect(hostText).toContain('Keyboard Shortcuts');

    pwa.isOnline.set(true);
    pwa.updateAvailable.set(false);
  });

  it('should bias non-newsletter categories like Events when an email matches multiple categories', () => {
    const registry = TestBed.inject(CategoryRegistryService);

    // 1. Newsletter platform (Bandcamp) sending an explicit live listening-party event invite
    const bandcampEvent: RawEmailMessage = {
      id: 'ev_bc_party',
      threadId: 'th_ev_bc',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Bandcamp',
      fromEmail: 'noreply@bandcamp.com',
      toEmail: 'nick.personal@gmail.com',
      subject: "You're invited: Synthwave Collective Listening Party — RSVP for Thu Dec 10 at 8:00 PM",
      snippet: 'RSVP now and add to your calendar to join the live listening party.',
      bodyText: 'Join us on Thu, Dec 10 at 8:00 PM EST. RSVP now or add to Google Calendar.',
      bodyHtml: '',
      timestamp: '2026-12-03T14:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      headers: { 'list-unsubscribe': '<https://bandcamp.com/unsubscribe>' },
    };
    const bcMatches = registry.getMatchingCategories(bandcampEvent);
    expect(bcMatches).toContain('events');
    expect(bcMatches).toContain('newsletters');
    const bcCategorized = registry.categorize(bandcampEvent);
    expect(bcCategorized.categoryId).toBe('events');
    expect(bcCategorized.eventMeta?.isVirtual).toBeTrue();

    // 2. Eventbrite ticket email with "Order Confirmation #..." overlaps Orders + Events + Newsletters -> Events wins
    const eventbriteTicket: RawEmailMessage = {
      id: 'ev_eb_order',
      threadId: 'th_ev_eb',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Eventbrite',
      fromEmail: 'orders@order.eventbrite.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Order Confirmation #99120481 — Your Tickets for NYC Angular Meetup',
      snippet: 'Your tickets are ready for NYC Angular Meetup on Dec 14, 2026 at 6:30 PM.',
      bodyText:
        'Order #99120481\nYour tickets for NYC Angular Meetup\nDate: Dec 14, 2026 at 6:30 PM\nVenue: Civic Hall NYC\nhttps://www.eventbrite.com/e/nyc-angular-meetup',
      bodyHtml: '',
      timestamp: '2026-12-03T14:15:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'list-unsubscribe': '<https://eventbrite.com/unsub>' },
    };
    const ebMatches = registry.getMatchingCategories(eventbriteTicket);
    expect(ebMatches).toContain('orders');
    expect(ebMatches).toContain('events');
    const ebCategorized = registry.categorize(eventbriteTicket);
    expect(ebCategorized.categoryId).toBe('events');
    expect(ebCategorized.eventMeta?.rsvpStatus).toBe('Accepted');
    expect(ebCategorized.eventMeta?.location).toBe('Civic Hall NYC');

    // 3. Calendar invite referencing "Monthly Statement" overlaps Bills + Events -> Events wins
    const billingMeeting: RawEmailMessage = {
      id: 'ev_cal_bill',
      threadId: 'th_ev_cal',
      accountId: 'acct_dev',
      accountEmail: 'fleker.dev@gmail.com',
      fromName: 'Finance Team',
      fromEmail: 'finance@company.com',
      toEmail: 'fleker.dev@gmail.com',
      subject: 'Invitation: Monthly Statement & Invoice Due Review @ Wed Dec 9, 2026 2pm - 3pm (EST)',
      snippet: 'Reviewing monthly statement and upcoming payment timeline.',
      bodyText: 'When: Wed Dec 9, 2026 2:00pm - 3:00pm EST\nWhere: https://meet.google.com/abc-defg-hij',
      bodyHtml: '',
      timestamp: '2026-12-03T14:20:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'content-type': 'text/calendar; method=REQUEST' },
    };
    expect(registry.getMatchingCategories(billingMeeting)).toContain('bills');
    expect(registry.categorize(billingMeeting).categoryId).toBe('events');

    // 4. Luma (luma-mail.com) & Zoom webinar with List-Unsubscribe -> Events; Zoom invoice -> Bills
    const lumaMail = registry.categorize({
      id: 'ev_luma_mail',
      threadId: 'th_ev_luma',
      accountId: 'acct_dev',
      accountEmail: 'fleker.dev@gmail.com',
      fromName: 'Luma',
      fromEmail: 'calendar@luma-mail.com',
      toEmail: 'fleker.dev@gmail.com',
      subject: "You're registered for Local-First AI Demo Night",
      snippet: 'See you Thursday, Dec 11 at 6:30 PM.',
      bodyText: 'Location: Betaworks NYC\nhttps://lu.ma/local-first-ai',
      bodyHtml: '',
      timestamp: '2026-12-03T14:30:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'list-unsubscribe': '<https://lu.ma/unsub>' },
    });
    expect(lumaMail.categoryId).toBe('events');
    expect(lumaMail.eventMeta?.rsvpStatus).toBe('Accepted');

    const zoomInvoice = registry.categorize({
      id: 'bill_zoom',
      threadId: 'th_bill_zoom',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Zoom Billing',
      fromEmail: 'billing@zoom.us',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Your Zoom invoice due — $15.99',
      snippet: 'Invoice due on Dec 20, 2026. Amount due: $15.99.',
      bodyText: 'Monthly subscription invoice due: $15.99. Due Date: Dec 20, 2026.',
      bodyHtml: '',
      timestamp: '2026-12-03T14:35:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(zoomInvoice.categoryId).toBe('bills');

    // 5. 2FA code from an event platform still stays in two_factor (security beats Events)
    const eventbriteOtp = registry.categorize({
      id: 'otp_eb',
      threadId: 'th_otp_eb',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Eventbrite Security',
      fromEmail: 'noreply@eventbrite.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Your Eventbrite verification code is 582914',
      snippet: 'Enter verification code 582914 to sign in.',
      bodyText: 'Your one-time verification code is 582914.',
      bodyHtml: '',
      timestamp: '2026-12-03T14:40:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(eventbriteOtp.categoryId).toBe('two_factor');

    // 6. Google Docs comment notification with List-Unsubscribe -> Notifications (not Newsletters)
    const docsComment = registry.categorize({
      id: 'notif_gdocs',
      threadId: 'th_notif_gdocs',
      accountId: 'acct_dev',
      accountEmail: 'fleker.dev@gmail.com',
      fromName: 'Sam (Google Docs)',
      fromEmail: 'comments-noreply@docs.google.com',
      toEmail: 'fleker.dev@gmail.com',
      subject: 'Sam mentioned you in "Q4 Roadmap"',
      snippet: '@fleker can you review the PWA architecture section?',
      bodyText: 'Sam mentioned you in a comment on Q4 Roadmap.',
      bodyHtml: '',
      timestamp: '2026-12-03T14:45:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: { 'list-unsubscribe': '<https://docs.google.com/unsub>' },
    });
    expect(docsComment.categoryId).toBe('notifications');
  });

  it('should classify Travel bookings from JSON-LD, Microdata, and text signals and compute travelSummary', () => {
    const fixture = TestBed.createComponent(AppComponent);
    const app = fixture.componentInstance;
    const registry = TestBed.inject(CategoryRegistryService);

    app.selectCategory('travel');
    expect(app.activeViewTemplate()).toBe('travel_itinerary');
    expect(app.travelSummary().total).toBe(2);
    expect(app.travelSummary().flights).toBe(1);
    expect(app.travelSummary().staysAndGround).toBe(1);
    expect(app.travelSummary().checkInReady).toBe(1);

    const delta = app.activeEmails().find((e) => e.raw.id === 'msg_travel_delta')!;
    expect(delta.travelMeta?.kind).toBe('Flight');
    expect(delta.travelMeta?.provider).toBe('Delta Air Lines');
    expect(delta.travelMeta?.confirmationCode).toBe('K9M4TP');
    expect(delta.travelMeta?.origin).toBe('JFK');
    expect(delta.travelMeta?.destination).toBe('SFO');
    expect(delta.travelMeta?.flightOrTrainNumber).toBe('DL 412');
    expect(delta.travelMeta?.seatOrRoom).toBe('Seat 14A');
    expect(delta.travelMeta?.boardingGroup).toBe('Main 1');
    expect(delta.travelMeta?.status).toBe('Check-In Open');
    expect(delta.primaryAction?.label).toBe('Check In Online');

    const marriott = app.activeEmails().find((e) => e.raw.id === 'msg_travel_marriott')!;
    expect(marriott.travelMeta?.kind).toBe('Hotel');
    expect(marriott.travelMeta?.provider).toBe('San Francisco Marriott Marquis');
    expect(marriott.travelMeta?.confirmationCode).toBe('84920144');
    expect(marriott.travelMeta?.seatOrRoom).toBe('King Deluxe City View');
    expect(marriott.travelMeta?.destination).toContain('San Francisco, CA');

    // Amtrak train itinerary also matches Travel
    const amtrak = registry.categorize({
      id: 'tr_amtrak_1',
      threadId: 'th_am1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Amtrak',
      fromEmail: 'eticket@amtrak.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Amtrak eTicket & Reservation Confirmation #A7F91C',
      snippet: 'Northeast Regional Train 174 departs NYP to BOS.',
      bodyText: 'Confirmation #A7F91C\nTrain 174\nNYP -> BOS\nDeparture: Dec 18 at 9:05 AM',
      bodyHtml: '',
      timestamp: '2026-12-03T15:00:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(amtrak.categoryId).toBe('travel');
    expect(amtrak.travelMeta?.kind).toBe('Train');
    expect(amtrak.travelMeta?.confirmationCode).toBe('A7F91C');
    expect(amtrak.travelMeta?.origin).toBe('NYP');
    expect(amtrak.travelMeta?.destination).toBe('BOS');

    // Travel airline credit-card/miles promo must NOT be misclassified as Travel booking
    const deltaPromo = registry.categorize({
      id: 'promo_delta_1',
      threadId: 'th_pdelta1',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Delta SkyMiles',
      fromEmail: 'delta@t.delta.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Earn bonus miles on your next getaway!',
      snippet: 'Limited-time offer: earn 60,000 bonus miles.',
      bodyText: 'Book your next getaway with fares starting at $99.',
      bodyHtml: '',
      timestamp: '2026-12-03T15:05:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD', 'CATEGORY_PROMOTIONS'],
      headers: { 'list-unsubscribe': '<https://delta.com/unsub>' },
    });
    expect(deltaPromo.categoryId).not.toBe('travel');
  });

  it('should extract MIME iCalendar parts, Microdata Event/Invoice/DiscountOffer schemas, and GitHub/RFC8058 headers', () => {
    const gmail = TestBed.inject(GmailApiService);
    const registry = TestBed.inject(CategoryRegistryService);

    // 1. MIME text/calendar (.ics) extraction + cancellation detection
    const icsRaw = [
      'BEGIN:VCALENDAR',
      'METHOD:CANCEL',
      'BEGIN:VEVENT',
      'SUMMARY:Architecture Sync',
      'DTSTART:20261215T180000Z',
      'LOCATION:Zoom Room B',
      'ORGANIZER;CN="Maya Lin":mailto:maya@example.com',
      'STATUS:CANCELLED',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const parsedIcsMsg = gmail.parseGmailApiMessage(
      {
        id: 'msg_ics_part',
        threadId: 'th_ics',
        internalDate: String(Date.now()),
        labelIds: ['INBOX', 'UNREAD'],
        snippet: 'Event cancelled',
        payload: {
          headers: [
            { name: 'From', value: 'Maya Lin <maya@example.com>' },
            { name: 'To', value: 'fleker.dev@gmail.com' },
            { name: 'Subject', value: 'Canceled event: Architecture Sync' },
          ],
          mimeType: 'multipart/mixed',
          parts: [
            { mimeType: 'text/plain', body: { data: btoa('This meeting has been canceled.') } },
            { mimeType: 'text/calendar', body: { data: btoa(icsRaw) } },
          ],
        },
      },
      gmail.accounts()[0]
    );

    expect(parsedIcsMsg.icsContent).toContain('BEGIN:VCALENDAR');
    const categorizedIcs = registry.categorize(parsedIcsMsg);
    expect(categorizedIcs.categoryId).toBe('events');
    expect(categorizedIcs.eventMeta?.eventTitle).toBe('Architecture Sync');
    expect(categorizedIcs.eventMeta?.location).toBe('Zoom Room B');
    expect(categorizedIcs.eventMeta?.organizer).toBe('Maya Lin');
    expect(categorizedIcs.eventMeta?.rsvpStatus).toBe('Declined');
    expect(categorizedIcs.eventMeta?.calendarMethod).toBe('CANCEL');

    // 2. EventReservation Microdata with ticketed seat
    const concertTicket = registry.categorize({
      id: 'ev_ticket_microdata',
      threadId: 'th_tk',
      accountId: 'acct_personal',
      accountEmail: 'nick.personal@gmail.com',
      fromName: 'Ticketmaster',
      fromEmail: 'orders@ticketmaster.com',
      toEmail: 'nick.personal@gmail.com',
      subject: 'Order Confirmation #TM-44109 — Your Tickets for Brooklyn Steel',
      snippet: 'Your mobile tickets are ready.',
      bodyText: 'Your tickets are ready!',
      bodyHtml: `<div itemscope itemtype="http://schema.org/EventReservation"><meta itemprop="reservationNumber" content="TM-44109" /><meta itemprop="reservationStatus" content="http://schema.org/ReservationConfirmed" /><div itemprop="reservationFor" itemscope itemtype="http://schema.org/MusicEvent"><span itemprop="name">M83 Live in Concert</span><time itemprop="startDate" datetime="2026-12-20T20:00:00">Dec 20</time><div itemprop="location" itemscope itemtype="http://schema.org/Place"><span itemprop="name">Brooklyn Steel</span></div></div><div itemprop="reservedTicket" itemscope itemtype="http://schema.org/Ticket"><div itemprop="ticketedSeat" itemscope itemtype="http://schema.org/Seat"><span itemprop="seatSection">GA</span><span itemprop="seatRow">2</span><span itemprop="seatNumber">14</span></div></div></div>`,
      timestamp: '2026-12-03T15:15:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(concertTicket.categoryId).toBe('events');
    expect(concertTicket.eventMeta?.eventTitle).toBe('M83 Live in Concert');
    expect(concertTicket.eventMeta?.seatInfo).toBe('Sec GA · Row 2 · Seat 14');
    expect(concertTicket.eventMeta?.reservationNumber).toBe('TM-44109');
    expect(concertTicket.eventMeta?.rsvpStatus).toBe('Accepted');

    // 3. Schema.org Invoice in Bills
    const schemaBill = registry.categorize({
      id: 'bill_schema_inv',
      threadId: 'th_bsi',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Cloud Billing',
      fromEmail: 'billing@example.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Monthly cloud usage notice',
      snippet: 'Statement summary attached.',
      bodyText: 'Please review your statement.',
      bodyHtml: `<script type="application/ld+json">{"@context":"http://schema.org","@type":"Invoice","accountId":"xxxx9921","paymentDueDate":"2026-12-28","paymentStatus":"http://schema.org/PaymentDue","provider":{"@type":"Organization","name":"CloudFlare"},"totalPaymentDue":{"@type":"PriceSpecification","price":"48.50"},"url":"https://dash.cloudflare.com/billing"}</script>`,
      timestamp: '2026-12-03T15:20:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {},
    });
    expect(schemaBill.categoryId).toBe('bills');
    expect(schemaBill.billMeta?.billerName).toBe('CloudFlare');
    expect(schemaBill.billMeta?.amountDue).toBe('$48.50');
    expect(schemaBill.billMeta?.accountLast4).toBe('9921');
    expect(schemaBill.billMeta?.payUrl).toBe('https://dash.cloudflare.com/billing');

    // 4. Schema.org DiscountOffer + RFC 8058 One-Click Unsubscribe in Promotions
    const schemaPromo = registry.categorize({
      id: 'promo_schema_1',
      threadId: 'th_ps1',
      accountId: 'acct_commerce',
      accountEmail: 'nick.shopping@gmail.com',
      fromName: 'Peak Design',
      fromEmail: 'hello@peakdesign.com',
      toEmail: 'nick.shopping@gmail.com',
      subject: 'Weekend Gear Drop',
      snippet: 'New camera cubes in stock.',
      bodyText: 'Check out our newest travel gear.',
      bodyHtml: `<script type="application/ld+json">[{"@type":"DiscountOffer","description":"20% off bundles","discountCode":"PACK20","availabilityEnds":"2026-12-10"},{"@type":"PromotionCard","headline":"Travel Line Sale","url":"https://www.peakdesign.com/collections/travel"}]</script>`,
      timestamp: '2026-12-03T15:25:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {
        'list-unsubscribe': '<https://peakdesign.com/unsub>',
        'list-unsubscribe-post': 'List-Unsubscribe=One-Click',
      },
    });
    expect(schemaPromo.categoryId).toBe('promotions');
    expect(schemaPromo.promotionMeta?.promoCode).toBe('PACK20');
    expect(schemaPromo.promotionMeta?.offerHighlight).toBe('20% OFF BUNDLES');
    expect(schemaPromo.promotionMeta?.oneClickUnsubscribe).toBeTrue();

    // 5. X-GitHub-Reason header populates Notification metadata
    const ghReview = registry.categorize({
      id: 'notif_gh_reason',
      threadId: 'th_ghr',
      accountId: 'acct_dev',
      accountEmail: 'fleker.dev@gmail.com',
      fromName: 'teammate (via GitHub)',
      fromEmail: 'notifications@github.com',
      toEmail: 'fleker.dev@gmail.com',
      subject: '[fleker/mail-forge] feat: Travel schema UI (#88)',
      snippet: 'Please take a look.',
      bodyText: 'https://github.com/fleker/mail-forge/pull/88',
      bodyHtml: '',
      timestamp: '2026-12-03T15:30:00Z',
      unread: true,
      starred: false,
      archived: false,
      labels: ['INBOX', 'UNREAD'],
      headers: {
        'x-github-sender': 'teammate',
        'x-github-reason': 'review_requested',
      },
    });
    expect(ghReview.categoryId).toBe('notifications');
    expect(ghReview.notificationMeta?.statusBadge).toBe('Review Requested');
    expect(ghReview.notificationMeta?.githubReason).toBe('review_requested');
  });
});
