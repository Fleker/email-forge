export type BuiltInCategoryId =
  | 'inbox'
  | 'two_factor'
  | 'orders'
  | 'travel'
  | 'bills'
  | 'finance'
  | 'tasks'
  | 'events'
  | 'notifications'
  | 'fundraisers'
  | 'newsletters'
  | 'promotions';

export type CategoryId = BuiltInCategoryId | string;

export type CategoryViewTemplate =
  | 'unified_inbox'
  | 'two_factor_vault'
  | 'orders_tracker'
  | 'travel_itinerary'
  | 'bills_ledger'
  | 'finance_ledger'
  | 'tasks_list'
  | 'events_agenda'
  | 'notifications_rollup'
  | 'fundraisers_deck'
  | 'newsletters_reader'
  | 'promotions_deals'
  | 'custom_cards';

export interface GmailAccount {
  id: string;
  email: string;
  label: string;
  color: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  lastHistoryId?: string;
  isDemo?: boolean;
}

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export interface SyncProgress {
  accountsCompleted: number;
  accountsTotal: number;
  pagesFetched: number;
  messagesFetched: number;
  messagesTotal: number;
  phase?: 'listing' | 'fetching' | 'retrying';
  currentAccount?: string;
}

export interface OfflineEmailMutation {
  id: string;
  accountId: string;
  kind: 'archive' | 'archiveBatch' | 'star' | 'unstar' | 'markRead';
  emailIds: string[];
  queuedAt: string;
}

export interface InlineImageRef {
  contentId: string;
  mimeType: string;
  attachmentId?: string;
  dataUrl?: string;
}

export interface RawEmailMessage {
  id: string;
  threadId: string;
  accountId: string;
  accountEmail: string;
  fromName: string;
  fromEmail: string;
  toEmail: string;
  subject: string;
  snippet: string;
  bodyText: string;
  bodyHtml: string;
  icsContent?: string;
  inlineImages?: InlineImageRef[];
  timestamp: string;
  unread: boolean;
  starred: boolean;
  archived: boolean;
  labels: string[];
  headers: Record<string, string>;
}

export type OrderDeliveryStatus =
  | 'Ordered'
  | 'Shipped'
  | 'Out for Delivery'
  | 'Ready for Pickup'
  | 'Delivered';

export interface OrderMetadata {
  merchant: string;
  orderNumber: string;
  carrier: 'UPS' | 'FedEx' | 'USPS' | 'Amazon' | 'DHL' | 'Other';
  trackingNumber?: string;
  trackingUrl?: string;
  status: OrderDeliveryStatus;
  estimatedDelivery?: string;
  totalAmount?: string;
  itemsSummary: string;
}

export interface NotificationMetadata {
  source: 'GitHub' | 'GitLab' | 'CI/CD' | 'Cloud' | 'Security' | 'Google Voice' | 'Trakt' | 'System';
  repoOrProject: string;
  kind: 'PR' | 'Issue' | 'CI' | 'Release' | 'Mention' | 'Alert' | 'SMS' | 'Social';
  referenceId?: string;
  statusBadge: string;
  actionUrl?: string;
  senderContact?: string;
  parsedMessage?: string;
  githubReason?: string;
}

export interface NewsletterMetadata {
  publication: string;
  author: string;
  estimatedReadMinutes: number;
  unsubscribeUrl?: string;
  oneClickUnsubscribe?: boolean;
  keyTakeaways: string[];
}

export interface TwoFactorMetadata {
  serviceName: string;
  code: string;
  magicLinkUrl?: string;
  expiresInMinutes?: number;
}

export type BillPaymentStatus = 'Due Soon' | 'Overdue' | 'Autopay Scheduled' | 'Paid';

export interface BillMetadata {
  billerName: string;
  billType:
    | 'Credit Card'
    | 'Utility'
    | 'Subscription'
    | 'Invoice'
    | 'PayPal Payment'
    | 'Bank Transfer';
  accountLast4?: string;
  amountDue: string;
  amountNumeric: number;
  dueDate: string;
  minimumPayment?: string;
  autopay: boolean;
  status: BillPaymentStatus;
  payUrl?: string;
}

export type EventRsvpStatus = 'Needs Action' | 'Accepted' | 'Tentative' | 'Declined';

export interface EventMetadata {
  eventTitle: string;
  organizer: string;
  startTime: string;
  endTime?: string;
  location: string;
  meetingUrl?: string;
  isVirtual: boolean;
  rsvpStatus: EventRsvpStatus;
  seatInfo?: string;
  partySize?: number;
  reservationNumber?: string;
  calendarMethod?: string;
}

export type TravelBookingKind =
  | 'Flight'
  | 'Hotel'
  | 'Car Rental'
  | 'Train'
  | 'Bus'
  | 'Trip';

export type TravelBookingStatus =
  | 'Confirmed'
  | 'Check-In Open'
  | 'Delayed'
  | 'Canceled';

export interface TravelMetadata {
  kind: TravelBookingKind;
  provider: string;
  confirmationCode?: string;
  origin?: string;
  destination?: string;
  departureTime?: string;
  arrivalTime?: string;
  flightOrTrainNumber?: string;
  seatOrRoom?: string;
  boardingGroup?: string;
  checkinUrl?: string;
  status: TravelBookingStatus;
}

export interface EmailActionHint {
  label: string;
  url: string;
  actionType: 'ViewAction' | 'ConfirmAction' | 'RsvpAction' | 'SaveAction';
}

export type FinanceDirection = 'Incoming' | 'Outgoing' | 'Alert';

export interface FinanceMetadata {
  institution: string;
  transactionType:
    | 'Zelle'
    | 'Deposit'
    | 'Transfer'
    | 'Investment'
    | 'Account Alert';
  counterparty?: string;
  amount?: string;
  amountNumeric: number;
  direction: FinanceDirection;
  accountLast4?: string;
  actionUrl?: string;
}

export type TaskPriority = 'Urgent' | 'High' | 'Normal';

export interface TaskMetadata {
  source: string;
  actionType: 'Developer Action' | 'Signature' | 'Review' | 'Compliance' | 'Task';
  deadline?: string;
  priority: TaskPriority;
  actionUrl?: string;
}

export interface FundraiserMetadata {
  organization: string;
  campaignType: 'Political Campaign' | 'PAC / Party' | 'Nonprofit / Charity';
  suggestedAmounts: string[];
  deadlineNote?: string;
  donateUrl?: string;
  unsubscribeUrl?: string;
}

export interface PromotionMetadata {
  brand: string;
  offerHighlight?: string;
  promoCode?: string;
  expiresNote?: string;
  shopUrl?: string;
  unsubscribeUrl?: string;
  oneClickUnsubscribe?: boolean;
}

export interface CategorizedEmail {
  raw: RawEmailMessage;
  categoryId: CategoryId;
  primaryAction?: EmailActionHint;
  orderMeta?: OrderMetadata;
  travelMeta?: TravelMetadata;
  notificationMeta?: NotificationMetadata;
  newsletterMeta?: NewsletterMetadata;
  promotionMeta?: PromotionMetadata;
  fundraiserMeta?: FundraiserMetadata;
  twoFactorMeta?: TwoFactorMetadata;
  billMeta?: BillMetadata;
  financeMeta?: FinanceMetadata;
  taskMeta?: TaskMetadata;
  eventMeta?: EventMetadata;
  customMeta?: Record<string, string>;
}

export interface CustomCategoryRule {
  id: string;
  label: string;
  icon: string;
  badgeColor: string;
  description: string;
  senderKeywords: string[];
  subjectKeywords: string[];
  bodyKeywords: string[];
  extractRegex?: string;
  extractLabel?: string;
}

export interface CategoryPlugin {
  id: CategoryId;
  label: string;
  icon: string;
  badgeColor: string;
  description: string;
  priority: number;
  viewTemplate: CategoryViewTemplate;
  isCustom?: boolean;
  customRule?: CustomCategoryRule;
  match: (email: RawEmailMessage) => boolean;
  enrich: (email: RawEmailMessage) => Partial<CategorizedEmail>;
}

export type ComposeMode = 'new' | 'reply' | 'forward';

export interface OutboundEmailRequest {
  mode: ComposeMode;
  fromAccountId: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  originalEmail?: CategorizedEmail;
}

export interface SentEmailRecord {
  id: string;
  mode: ComposeMode;
  fromAccountId: string;
  fromEmail: string;
  to: string;
  cc?: string;
  subject: string;
  body: string;
  threadId?: string;
  sentAt: string;
}

