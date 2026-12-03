import { Injectable, signal, computed } from '@angular/core';
import {
  BillMetadata,
  BillPaymentStatus,
  CategorizedEmail,
  CategoryId,
  CategoryPlugin,
  CustomCategoryRule,
  EventMetadata,
  FinanceDirection,
  FinanceMetadata,
  FundraiserMetadata,
  NewsletterMetadata,
  NotificationMetadata,
  OrderDeliveryStatus,
  OrderMetadata,
  PromotionMetadata,
  RawEmailMessage,
  TaskMetadata,
  TaskPriority,
  TravelBookingKind,
  TravelBookingStatus,
  TravelMetadata,
  TwoFactorMetadata,
} from '../models/mail.model';
import {
  extractDiscountOfferSchema,
  extractEmailActionSchema,
  extractEventSchema,
  extractInvoiceSchema,
  extractOrderSchema,
  extractTravelSchema,
  parseIcsCalendar,
} from './email-schema-parser';

const CUSTOM_CATEGORIES_STORAGE_KEY = 'mail_forge_custom_categories';

// Broad catch-all categories that should yield to any matching specific/actionable category
const BROAD_FALLBACK_CATEGORIES = new Set<CategoryId>(['newsletters', 'promotions']);

@Injectable({
  providedIn: 'root',
})
export class CategoryRegistryService {
  private readonly builtInPlugins: CategoryPlugin[] = [
    this.createTwoFactorPlugin(),
    this.createOrdersPlugin(),
    this.createTravelPlugin(),
    this.createBillsPlugin(),
    this.createFinancePlugin(),
    this.createTasksPlugin(),
    this.createEventsPlugin(),
    this.createNotificationsPlugin(),
    this.createFundraisersPlugin(),
    this.createNewslettersPlugin(),
    this.createPromotionsPlugin(),
  ];

  readonly customRules = signal<CustomCategoryRule[]>(this.loadCustomRules());

  readonly plugins = computed<CategoryPlugin[]>(() => {
    const dynamicPlugins = this.customRules().map((rule) =>
      this.createCustomRulePlugin(rule)
    );
    return [...this.builtInPlugins, ...dynamicPlugins].sort(
      (a, b) => b.priority - a.priority
    );
  });

  getMatchingCategories(raw: RawEmailMessage): CategoryId[] {
    return this.plugins()
      .filter((plugin) => plugin.match(raw))
      .map((plugin) => plugin.id);
  }

  categorize(raw: RawEmailMessage): CategorizedEmail {
    const primaryAction = extractEmailActionSchema(raw.bodyHtml) || undefined;
    const matched = this.plugins().filter((plugin) => plugin.match(raw));
    if (matched.length === 0) {
      return {
        raw,
        categoryId: 'inbox',
        primaryAction,
      };
    }

    const winner = this.resolveWinningPlugin(raw, matched);
    return {
      raw,
      categoryId: winner.id,
      primaryAction,
      ...winner.enrich(raw),
    };
  }

  private resolveWinningPlugin(
    raw: RawEmailMessage,
    matchedPlugins: CategoryPlugin[]
  ): CategoryPlugin {
    if (matchedPlugins.length === 1) {
      return matchedPlugins[0];
    }

    // 1. Always bias specific/actionable non-newsletter categories over broad catch-alls
    //    (e.g. Travel, Events, Orders, Bills, Tasks, Notifications, Fundraisers, Custom Rules beat Newsletters/Promotions)
    const specificMatches = matchedPlugins.filter(
      (p) => !BROAD_FALLBACK_CATEGORIES.has(p.id)
    );
    const candidates = specificMatches.length > 0 ? specificMatches : matchedPlugins;
    if (candidates.length === 1) {
      return candidates[0];
    }

    // 2. Time-sensitive 2FA verification codes always take top priority
    const twoFactor = candidates.find((p) => p.id === 'two_factor');
    if (twoFactor) {
      return twoFactor;
    }

    // 3. Bias Travel when an email is a flight/hotel/car/rail booking (even if it says "Order/Receipt")
    const travelPlugin = candidates.find((p) => p.id === 'travel');
    if (
      travelPlugin &&
      !this.hasPhysicalShipmentSignal(raw) &&
      !this.isCalendarInvite(raw)
    ) {
      return travelPlugin;
    }

    // 4. Bias Events when an email is clearly a calendar invite or event/ticket reservation
    //    that also happens to trigger order/bill/finance/task keywords (e.g. "Eventbrite Order #123"
    //    or "Invitation: Monthly Statement Review")
    const eventsPlugin = candidates.find((p) => p.id === 'events');
    if (eventsPlugin) {
      if (this.isCalendarInvite(raw)) {
        return eventsPlugin;
      }
      if (this.isEventTicketOrVenueEmail(raw) && !this.hasPhysicalShipmentSignal(raw)) {
        return eventsPlugin;
      }
    }

    return candidates[0];
  }

  registerCustomCategory(rule: CustomCategoryRule): void {
    const sanitizedId = rule.id
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '_');
    const normalized: CustomCategoryRule = {
      ...rule,
      id: sanitizedId || `custom_${Date.now()}`,
      senderKeywords: rule.senderKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean),
      subjectKeywords: rule.subjectKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean),
      bodyKeywords: rule.bodyKeywords.map((k) => k.trim().toLowerCase()).filter(Boolean),
    };

    const updated = [
      ...this.customRules().filter((r) => r.id !== normalized.id),
      normalized,
    ];
    this.customRules.set(updated);
    this.saveCustomRules(updated);
  }

  removeCustomCategory(id: CategoryId): void {
    const updated = this.customRules().filter((r) => r.id !== id);
    this.customRules.set(updated);
    this.saveCustomRules(updated);
  }

  getPlugin(id: CategoryId): CategoryPlugin | undefined {
    return this.plugins().find((p) => p.id === id);
  }

  private loadCustomRules(): CustomCategoryRule[] {
    try {
      const raw = localStorage.getItem(CUSTOM_CATEGORIES_STORAGE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveCustomRules(rules: CustomCategoryRule[]): void {
    try {
      localStorage.setItem(CUSTOM_CATEGORIES_STORAGE_KEY, JSON.stringify(rules));
    } catch {
      // Ignore storage quota errors in restricted environments
    }
  }

  private createCustomRulePlugin(rule: CustomCategoryRule): CategoryPlugin {
    return {
      id: rule.id,
      label: rule.label,
      icon: rule.icon || 'label',
      badgeColor: rule.badgeColor || '#6366f1',
      description: rule.description || 'Custom user-defined email category',
      priority: 75,
      viewTemplate: 'custom_cards',
      isCustom: true,
      customRule: rule,
      match: (email: RawEmailMessage) => {
        const senderHaystack = `${email.fromName} ${email.fromEmail}`.toLowerCase();
        const subjectHaystack = email.subject.toLowerCase();
        const bodyHaystack = `${email.snippet} ${email.bodyText}`.toLowerCase();

        const senderHit =
          rule.senderKeywords.length > 0 &&
          rule.senderKeywords.some((kw) => senderHaystack.includes(kw));
        const subjectHit =
          rule.subjectKeywords.length > 0 &&
          rule.subjectKeywords.some((kw) => subjectHaystack.includes(kw));
        const bodyHit =
          rule.bodyKeywords.length > 0 &&
          rule.bodyKeywords.some((kw) => bodyHaystack.includes(kw));

        return senderHit || subjectHit || bodyHit;
      },
      enrich: (email: RawEmailMessage) => {
        const customMeta: Record<string, string> = {};
        if (rule.extractRegex) {
          try {
            const regex = new RegExp(rule.extractRegex, 'i');
            const match = `${email.subject}\n${email.bodyText}`.match(regex);
            if (match) {
              customMeta[rule.extractLabel || 'Extracted'] = match[1] || match[0];
            }
          } catch {
            // Invalid user regex ignored gracefully
          }
        }
        return { customMeta };
      },
    };
  }

  private createTwoFactorPlugin(): CategoryPlugin {
    return {
      id: 'two_factor',
      label: '2FA & Codes',
      icon: 'key',
      badgeColor: '#dc2626',
      description: 'Verification codes, OTP tokens, and magic sign-in links',
      priority: 100,
      viewTemplate: 'two_factor_vault',
      match: (email: RawEmailMessage) => {
        if (this.isGoogleVoiceEmail(email)) {
          const parsedSms = this.parseGoogleVoiceEmail(email);
          const smsText = parsedSms.message;
          if (!smsText) return false;
          const hasSmsOtpKeyword =
            /\b(verification code|security code|login code|log-in code|sign-in code|sign in code|one-time passcode|one-time code|one time code|passcode|otp|two-factor|2fa|authentication code|auth code|confirmation code|access code|temporary code|verification pin|verify your|confirm your sign-in|do not share|don't share)\b/i.test(
              smsText
            ) || /\b(?:code|pin|otp)\s*(?:is|:)\s*(?:G-)?\d{4,8}\b/i.test(smsText)
            || /\bG-\d{6}\b/.test(smsText);
          const hasSmsCode = Boolean(this.extractTwoFactorCode(smsText, true));
          return hasSmsOtpKeyword && hasSmsCode;
        }

        const combined = `${email.subject} ${email.snippet} ${email.bodyText}`;
        const hasKeyword =
          /\b(verification code|security code|login code|one-time passcode|one-time code|two-factor|2fa|sign-in code|authentication code|verify your identity|confirm your sign-in)\b/i.test(
            combined
          );
        const hasCode = Boolean(this.extractTwoFactorCode(combined, false));
        return hasKeyword && hasCode;
      },
      enrich: (email: RawEmailMessage) => {
        const isGVoice = this.isGoogleVoiceEmail(email);
        const parsedSms = isGVoice ? this.parseGoogleVoiceEmail(email) : null;
        const combined = isGVoice
          ? parsedSms!.message
          : `${email.subject}\n${email.bodyText || email.snippet}`;
        const code = this.extractTwoFactorCode(combined, isGVoice) || '------';
        const expMatch = combined.match(/expires?\s+in\s+(\d+)\s*minutes?/i);
        const urlMatch = combined.match(/https?:\/\/[^\s"'<>]+/i);

        let serviceName = this.cleanSenderBrand(email.fromName, email.fromEmail);
        if (isGVoice) {
          const detectedService = this.detectSmsTwoFactorService(
            parsedSms!.message,
            parsedSms!.contact
          );
          serviceName = detectedService
            ? `${detectedService} (Google Voice)`
            : `Google Voice (${parsedSms!.contact})`;
        }

        const twoFactorMeta: TwoFactorMetadata = {
          serviceName,
          code,
          magicLinkUrl: urlMatch ? urlMatch[0] : undefined,
          expiresInMinutes: expMatch ? parseInt(expMatch[1], 10) : 10,
        };
        return { twoFactorMeta };
      },
    };
  }

  private createOrdersPlugin(): CategoryPlugin {
    return {
      id: 'orders',
      label: 'Orders & Packages',
      icon: 'local_shipping',
      badgeColor: '#0284c7',
      description: 'Order confirmations, shipment tracking, and delivery status',
      priority: 90,
      viewTemplate: 'orders_tracker',
      match: (email: RawEmailMessage) => {
        if (extractOrderSchema(email.bodyHtml)) {
          return true;
        }
        const fromEmail = email.fromEmail.toLowerCase();
        const fromName = email.fromName.toLowerCase();
        const subject = email.subject.toLowerCase();
        const combined = `${email.subject} ${email.snippet}`.toLowerCase();

        const isUspsInformedDelivery =
          fromEmail.includes('informeddelivery.usps.com') ||
          fromName.includes('informed delivery') ||
          /\b(usps\s+informed\s+delivery|informed delivery daily digest)\b/i.test(
            `${email.fromName} ${email.subject} ${email.snippet}`
          );
        if (isUspsInformedDelivery) {
          return true;
        }

        const isTargetOrder =
          fromEmail.includes('oe.target.com') ||
          fromEmail.includes('orders@target.com') ||
          (fromEmail.includes('target.com') &&
            !fromEmail.includes('em.target.com') &&
            /\b(order|pickup|drive up|on its way|arriving|shipped|delivered|receipt|target circle 360|shipt)\b/i.test(
              combined
            ));
        if (isTargetOrder) {
          return true;
        }

        const fullText = `${email.subject} ${email.snippet} ${email.bodyText}`;
        const isPokemonCenter =
          fromEmail.includes('pokemoncenter.com') ||
          /pok[eé]mon\s*center/i.test(email.fromName);
        const isRedRiderLegLamps =
          fromEmail.includes('redriderleglamps.com') ||
          /red\s*rider\s*leg\s*lamps?/i.test(email.fromName);
        if (
          (isPokemonCenter || isRedRiderLegLamps) &&
          /\b(order\s*#\s*[a-z0-9-]+|order\s+(?:number|id)\s*[:#]?\s*[a-z0-9-]+|order confirmation|order confirmed|order received|thank(?:s| you) for your (?:order|purchase)|pre-?order|shipping confirmation|shipping update|shipment|tracking|has shipped|is on (?:its|the) way|out for delivery|delivered|fulfilled|receipt)\b/i.test(
            fullText
          )
        ) {
          return true;
        }

        const orderSubjectPattern =
          /\b(order confirmed|order confirmation|order received|order\s*#[a-z0-9-]{4,}|we got your order|thanks for your order|thank(?:s| you) for your purchase|your order|pre-?order confirmation|has shipped|shipping confirmation|shipping update|on its way|on the way|ready for pickup|ready for drive up|out for delivery|delivered|shipment|tracking number|package from|dispatch confirmation)\b/i;
        const trackingIdPattern = /\b(1Z[A-Z0-9]{16}|TBA\d{10,15})\b/;
        return orderSubjectPattern.test(subject) || trackingIdPattern.test(combined);
      },
      enrich: (email: RawEmailMessage) => {
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
        const fromEmail = email.fromEmail.toLowerCase();
        const fromName = email.fromName.toLowerCase();
        const isUspsInformedDelivery =
          fromEmail.includes('informeddelivery.usps.com') ||
          fromName.includes('informed delivery') ||
          /\b(usps\s+informed\s+delivery|informed delivery daily digest)\b/i.test(
            `${email.fromName} ${email.subject} ${email.snippet}`
          );
        const isPokemonCenter =
          fromEmail.includes('pokemoncenter.com') ||
          /pok[eé]mon\s*center/i.test(email.fromName);
        const isRedRiderLegLamps =
          fromEmail.includes('redriderleglamps.com') ||
          /red\s*rider\s*leg\s*lamps?/i.test(email.fromName);
        const jsonLdOrder = extractOrderSchema(email.bodyHtml);

        const orderNumMatch =
          combined.match(
            /\border\s*(?:confirmation\s*)?(?:#|number|id)\s*[:#]?\s*((?=[A-Z0-9-]*\d)[A-Z0-9-]{4,24})/i
          ) ||
          combined.match(/\border\s+((?=[A-Z0-9-]*\d)[A-Z0-9-]{5,24})\b/i) ||
          combined.match(/#(\d{3}-\d{7}-\d{7}|(?=[A-Z0-9-]*\d)[A-Z0-9-]{4,18})/);
        const upsMatch = combined.match(/\b(1Z[A-Z0-9]{16})\b/);
        const amazonMatch = combined.match(/\b(TBA\d{10,15})\b/);
        const uspsTrackingMatch = combined.match(/\b(9[2-5]\d{18,20})\b/);
        const genericTrackingMatch = combined.match(
          /tracking\s*(?:#|number|id)?\s*[:#]?\s*([A-Z0-9]{9,24})\b/i
        );

        let carrier: OrderMetadata['carrier'] = 'Other';
        let trackingNumber = jsonLdOrder?.trackingNumber;
        if (upsMatch) {
          carrier = 'UPS';
          trackingNumber = upsMatch[1];
        } else if (amazonMatch) {
          carrier = 'Amazon';
          trackingNumber = amazonMatch[1];
        } else if (isUspsInformedDelivery || uspsTrackingMatch) {
          carrier = 'USPS';
          trackingNumber =
            trackingNumber || uspsTrackingMatch?.[1] || genericTrackingMatch?.[1];
        } else if (/\bfedex\b/i.test(combined)) {
          carrier = 'FedEx';
          trackingNumber = trackingNumber || genericTrackingMatch?.[1];
        } else if (/\busps\b/i.test(combined)) {
          carrier = 'USPS';
          trackingNumber = trackingNumber || genericTrackingMatch?.[1];
        } else if (/\bdhl\b/i.test(combined)) {
          carrier = 'DHL';
          trackingNumber = trackingNumber || genericTrackingMatch?.[1];
        } else if (genericTrackingMatch) {
          trackingNumber = genericTrackingMatch[1];
        }

        let status: OrderDeliveryStatus = 'Ordered';
        if (/\bdelivered\b/i.test(email.subject) || /\bhas been delivered\b/i.test(combined)) {
          status = 'Delivered';
        } else if (/\b(ready for pickup|ready for drive up|order pickup is ready)\b/i.test(combined)) {
          status = 'Ready for Pickup';
        } else if (
          /\bout for delivery\b/i.test(combined) ||
          (isUspsInformedDelivery &&
            /\b(daily digest|arriving today|mailpieces?|coming to your mailbox)\b/i.test(combined))
        ) {
          status = 'Out for Delivery';
        } else if (
          /\b(shipped|in transit|on the way|on its way|dispatched|expected delivery|arriving soon)\b/i.test(
            combined
          ) ||
          trackingNumber ||
          isUspsInformedDelivery
        ) {
          status = 'Shipped';
        }

        const etaMatch = combined.match(
          /\b(?:arriving|estimated delivery|expected delivery|delivers?)\b\s*(?:by|on|:)?\s*([A-Za-z]+(?:,\s*[A-Za-z]+\s+\d{1,2})?|\b(?:Today|Tomorrow)\b)/i
        );
        const totalMatch = combined.match(/(?:total|amount)\s*:?\s*(\$\d[\d,]*\.\d{2})/i) ||
          combined.match(/(\$\d[\d,]*\.\d{2})/);
        const itemMatch = combined.match(/(?:item|product|contents?)\s*:?\s*([^\n\r.]{4,70})/i);

        let uspsSummary: string | undefined;
        if (isUspsInformedDelivery) {
          const mailMatch = combined.match(/(\d+)\s+mailpieces?/i);
          const pkgMatch = combined.match(/(\d+)\s+packages?/i);
          const parts: string[] = [];
          if (mailMatch) {
            const count = Number(mailMatch[1]);
            parts.push(`${count} mailpiece${count === 1 ? '' : 's'}`);
          }
          if (pkgMatch) {
            const count = Number(pkgMatch[1]);
            parts.push(`${count} package${count === 1 ? '' : 's'}`);
          }
          uspsSummary =
            parts.length > 0
              ? `Informed Delivery: ${parts.join(' & ')} arriving`
              : `Informed Delivery — ${email.subject}`;
        }

        const defaultMerchant = isUspsInformedDelivery
          ? 'USPS Informed Delivery'
          : fromEmail.includes('target.com')
          ? 'Target'
          : isPokemonCenter
          ? 'Pokémon Center'
          : isRedRiderLegLamps
          ? 'Red Rider Leg Lamps'
          : this.cleanSenderBrand(email.fromName, email.fromEmail);

        const defaultOrderNumber = isUspsInformedDelivery
          ? trackingNumber
            ? trackingNumber.slice(-10)
            : 'USPS-DIGEST'
          : `ORD-${email.id.slice(-6).toUpperCase()}`;

        const orderMeta: OrderMetadata = {
          merchant: jsonLdOrder?.merchant || defaultMerchant,
          orderNumber:
            jsonLdOrder?.orderNumber ||
            (orderNumMatch ? orderNumMatch[1] : defaultOrderNumber),
          carrier,
          trackingNumber,
          trackingUrl:
            jsonLdOrder?.trackingUrl ||
            this.buildCarrierTrackingUrl(carrier, trackingNumber) ||
            (isUspsInformedDelivery ? 'https://informeddelivery.usps.com/' : undefined),
          status,
          estimatedDelivery:
            jsonLdOrder?.estimatedDelivery ||
            (etaMatch
              ? etaMatch[1].trim()
              : status === 'Delivered'
              ? 'Delivered'
              : status === 'Ready for Pickup'
              ? 'Ready for Store Pickup / Drive Up'
              : isUspsInformedDelivery
              ? 'Arriving Today'
              : 'In Transit'),
          totalAmount: jsonLdOrder?.totalAmount || (totalMatch ? totalMatch[1] : undefined),
          itemsSummary:
            jsonLdOrder?.itemsSummary ||
            uspsSummary ||
            (itemMatch ? itemMatch[1].trim() : email.subject),
        };
        return { orderMeta };
      },
    };
  }

  private createTravelPlugin(): CategoryPlugin {
    return {
      id: 'travel',
      label: 'Travel & Trips',
      icon: 'flight_takeoff',
      badgeColor: '#0891b2',
      description: 'Flights, boarding passes, hotels, car rentals, and train reservations',
      priority: 88,
      viewTemplate: 'travel_itinerary',
      match: (email: RawEmailMessage) => {
        if (extractTravelSchema(email.bodyHtml)) {
          return true;
        }

        const fromEmail = email.fromEmail.toLowerCase();
        const combined = `${email.subject} ${email.snippet} ${email.bodyText}`;

        const isTravelProvider =
          fromEmail.includes('delta.com') ||
          fromEmail.includes('united.com') ||
          fromEmail.includes('aa.com') ||
          fromEmail.includes('southwest.com') ||
          fromEmail.includes('jetblue.com') ||
          fromEmail.includes('alaskaair.com') ||
          fromEmail.includes('spirit.com') ||
          fromEmail.includes('flyfrontier.com') ||
          fromEmail.includes('britishairways.com') ||
          fromEmail.includes('lufthansa.com') ||
          fromEmail.includes('aircanada.com') ||
          fromEmail.includes('marriott.com') ||
          fromEmail.includes('hilton.com') ||
          fromEmail.includes('hyatt.com') ||
          fromEmail.includes('ihg.com') ||
          fromEmail.includes('airbnb.com') ||
          fromEmail.includes('vrbo.com') ||
          fromEmail.includes('booking.com') ||
          fromEmail.includes('expedia.com') ||
          fromEmail.includes('hotels.com') ||
          fromEmail.includes('kayak.com') ||
          fromEmail.includes('tripit.com') ||
          fromEmail.includes('hertz.com') ||
          fromEmail.includes('enterprise.com') ||
          fromEmail.includes('avis.com') ||
          fromEmail.includes('budget.com') ||
          fromEmail.includes('nationalcar.com') ||
          fromEmail.includes('sixt.com') ||
          fromEmail.includes('amtrak.com') ||
          fromEmail.includes('eurostar.com') ||
          fromEmail.includes('gobrightline.com') ||
          fromEmail.includes('greyhound.com');

        const hasBookingSignal =
          /\b(itinerary|confirmation\s*(?:code|number|#)|record locator|pnr|boarding pass|check-?in (?:is )?(?:now )?open|time to check in|flight\s+#?[A-Z]{0,2}\d{2,4}|gate\s+[A-Z]?\d+|your (?:trip|flight|stay|reservation|booking)|reservation confirmed|booking confirmed|check-?in date|check-?out date|e-?ticket|rental confirmation|pickup location)\b/i.test(
            combined
          );

        const isPureTravelPromo =
          /\b(earn bonus miles|bonus points|apply for the|credit card offer|flash sale|% off flights|book your next getaway|fares starting at|escape to|limited[- ]time offer|promo code)\b/i.test(
            combined
          ) && !/\b(confirmation\s*(?:code|number|#)|record locator|pnr|boarding pass|check-?in (?:is )?(?:now )?open|your itinerary|reservation confirmed)\b/i.test(combined);

        if (isPureTravelPromo) {
          return false;
        }

        if (isTravelProvider && hasBookingSignal) {
          return true;
        }

        return /\b(flight confirmation|boarding pass|time to check in|check-?in (?:is )?now open|flight itinerary|hotel reservation|hotel confirmation|your stay at|airbnb reservation|car rental confirmation|amtrak e-?ticket|train ticket|travel itinerary|trip confirmation)\b/i.test(
          email.subject
        );
      },
      enrich: (email: RawEmailMessage) => {
        const schema = extractTravelSchema(email.bodyHtml);
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
        const fromEmail = email.fromEmail.toLowerCase();

        let kind: TravelBookingKind = schema?.kind || 'Trip';
        if (!schema?.kind) {
          if (
            /\b(flight|airline|boarding pass|gate|airport|airways|delta|united|american airlines|southwest|jetblue|alaska air)\b/i.test(
              `${email.fromName} ${combined}`
            )
          ) {
            kind = 'Flight';
          } else if (
            /\b(hotel|resort|inn|suites|marriott|hilton|hyatt|ihg|airbnb|vrbo|check-?out|room|stay at)\b/i.test(
              `${email.fromName} ${combined}`
            )
          ) {
            kind = 'Hotel';
          } else if (
            /\b(rental car|car rental|hertz|enterprise|avis|budget|national|sixt|pickup location)\b/i.test(
              `${email.fromName} ${combined}`
            )
          ) {
            kind = 'Car Rental';
          } else if (
            /\b(amtrak|train|rail|eurostar|brightline|station)\b/i.test(
              `${email.fromName} ${combined}`
            )
          ) {
            kind = 'Train';
          } else if (/\b(greyhound|bus|coach)\b/i.test(`${email.fromName} ${combined}`)) {
            kind = 'Bus';
          }
        }

        const pnrMatch =
          combined.match(
            /\b(?:confirmation|record locator|pnr|booking|reservation)\s*(?:code|number|#|id)?\s*[:#]\s*([A-Z0-9]{5,12})\b/i
          ) ||
          combined.match(
            /\b(?:confirmation|record locator|pnr)\s+(?:code|number)\s+([A-Z0-9]{5,12})\b/i
          ) ||
          combined.match(
            /\b(?:confirmation|record locator|pnr|booking|reservation)\s*(?:#|code|number)?\s*[:#]?\s*((?=[A-Z0-9]*\d)[A-Z0-9]{5,12})\b/i
          );
        const rawPnr = pnrMatch?.[1]?.toUpperCase();
        const confirmationCode =
          schema?.confirmationCode ||
          (rawPnr && !/^(NUMBER|STATUS|EMAIL|HOTEL|FLIGHT|CHECK|DATES|TOTAL|PRICE)$/i.test(rawPnr)
            ? rawPnr
            : undefined);

        const routeMatch =
          combined.match(/\b([A-Z]{3})\s*(?:->|→|–|-|to)\s*([A-Z]{3})\b/) ||
          combined.match(/\(([A-Z]{3})\)\s*(?:->|→|–|-|to)\s*[^(]{0,30}\(([A-Z]{3})\)/);
        const flightNumMatch = combined.match(
          /\b(?:flight|train)\s*#?\s*([A-Z]{2}\s*\d{1,4}|\d{2,4})\b/i
        );
        const seatMatch =
          combined.match(/\bseat\s*[:#]?\s*(\d{1,2}[A-K])\b/i) ||
          combined.match(/\broom\s*(?:type)?\s*[:#]?\s*([^\n\r,]{3,42})/i);
        const boardingMatch = combined.match(
          /\b(?:boarding\s+)?(?:group|zone)\s*[:#]?\s*([A-Z0-9]{1,8})\b/i
        );
        const depMatch = combined.match(
          /\b(?:departs?|departure|check-?in(?:\s+date)?|pick-?up)\s*[:#]?\s*([^\n\r]{4,48})/i
        );
        const arrMatch = combined.match(
          /\b(?:arrives?|arrival|check-?out(?:\s+date)?|drop-?off)\s*[:#]?\s*([^\n\r]{4,48})/i
        );

        let status: TravelBookingStatus = schema?.status || 'Confirmed';
        if (/\b(check-?in (?:is )?(?:now )?open|time to check in|ready to check in|boarding pass ready)\b/i.test(combined)) {
          status = 'Check-In Open';
        } else if (/\b(flight delayed|delay notice|is delayed)\b/i.test(combined)) {
          status = 'Delayed';
        } else if (/\b(flight cance|reservation cance|booking cance|trip cance)\b/i.test(combined)) {
          status = 'Canceled';
        }

        const primaryAction = extractEmailActionSchema(email.bodyHtml);
        const allUrls = Array.from(
          `${combined}\n${email.bodyHtml}`.matchAll(/https?:\/\/[^\s"'<>]+/gi),
          (m) => m[0]
        );
        const checkinUrl =
          schema?.checkinUrl ||
          primaryAction?.url ||
          allUrls.find((u) => /check-?in|manage|itinerary|reservation|trip|boarding/i.test(u)) ||
          allUrls.find((u) => !/unsubscribe|optout|preferences/i.test(u));

        const defaultProvider = fromEmail.includes('delta.com')
          ? 'Delta Air Lines'
          : fromEmail.includes('united.com')
          ? 'United Airlines'
          : fromEmail.includes('aa.com')
          ? 'American Airlines'
          : fromEmail.includes('marriott.com')
          ? 'Marriott'
          : fromEmail.includes('hilton.com')
          ? 'Hilton'
          : fromEmail.includes('airbnb.com')
          ? 'Airbnb'
          : fromEmail.includes('amtrak.com')
          ? 'Amtrak'
          : this.cleanSenderBrand(email.fromName, email.fromEmail);

        const travelMeta: TravelMetadata = {
          kind,
          provider: schema?.provider || defaultProvider,
          confirmationCode,
          origin: schema?.origin || routeMatch?.[1],
          destination: schema?.destination || routeMatch?.[2],
          departureTime: schema?.departureTime || depMatch?.[1]?.trim(),
          arrivalTime: schema?.arrivalTime || arrMatch?.[1]?.trim(),
          flightOrTrainNumber: schema?.flightOrTrainNumber || flightNumMatch?.[1]?.trim(),
          seatOrRoom:
            schema?.seatOrRoom ||
            (seatMatch
              ? /^\d{1,2}[A-K]$/i.test(seatMatch[1])
                ? `Seat ${seatMatch[1].toUpperCase()}`
                : seatMatch[1].trim()
              : undefined),
          boardingGroup: schema?.boardingGroup || boardingMatch?.[1]?.toUpperCase(),
          checkinUrl,
          status,
        };
        return { travelMeta };
      },
    };
  }

  private createBillsPlugin(): CategoryPlugin {
    return {
      id: 'bills',
      label: 'Bills & Statements',
      icon: 'receipt_long',
      badgeColor: '#059669',
      description: 'Credit card statements, utility bills, PayPal payments, and TruMark transfers',
      priority: 85,
      viewTemplate: 'bills_ledger',
      match: (email: RawEmailMessage) => {
        if (extractInvoiceSchema(email.bodyHtml)) {
          return true;
        }
        const combined = `${email.subject} ${email.snippet} ${email.bodyText}`;
        if (/\bzelle\b/i.test(combined)) {
          return false;
        }
        const fromEmail = email.fromEmail.toLowerCase();
        const fromName = email.fromName.toLowerCase();

        const isPayPalSender =
          fromEmail.includes('paypal.com') || fromName.includes('paypal');
        const isPayPalPayment =
          (isPayPalSender &&
            /\b(receipt for your payment|you sent a payment|you paid|automatic payment|preapproved payment|payment to|authorized a payment|money sent|invoice|paid \$|usd)\b/i.test(
              combined
            )) ||
          /\b(receipt for your payment|paypal payment|you sent a payment)\b/i.test(
            email.subject
          );
        if (isPayPalPayment) {
          return true;
        }

        const isTruMark =
          fromEmail.includes('trumark') ||
          fromName.includes('trumark') ||
          /\btrumark\b/i.test(`${email.subject} ${email.snippet}`);
        const isTruMarkTransfer =
          isTruMark &&
          /\b(transfer|external transfer|internal transfer|bill pay|payment|withdrawal|ach|scheduled transfer|funds transfer)\b/i.test(
            combined
          );
        if (isTruMarkTransfer) {
          return true;
        }

        return /\b(statement is ready|payment due|bill is ready|amount due|minimum payment|autopay scheduled|credit card statement|monthly statement|upcoming payment|utility bill|invoice due)\b/i.test(
          combined
        );
      },
      enrich: (email: RawEmailMessage) => {
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
        const fromEmail = email.fromEmail.toLowerCase();
        const fromName = email.fromName.toLowerCase();
        const isPayPal =
          fromEmail.includes('paypal.com') ||
          fromName.includes('paypal') ||
          /\bpaypal\b/i.test(email.subject);
        const isTruMark =
          fromEmail.includes('trumark') ||
          fromName.includes('trumark') ||
          /\btrumark\b/i.test(combined);

        const amountMatch =
          combined.match(
            /(?:amount due|statement balance|new balance|total due|payment amount|transfer amount|amount|you sent|you paid)\s*:?\s*\$(\d[\d,]*\.\d{2})/i
          ) ||
          combined.match(/\$(\d[\d,]*\.\d{2})/) ||
          combined.match(/\b(\d[\d,]*\.\d{2})\s*USD\b/i);
        const dueMatch = combined.match(
          /(?:due date|payment due|due on|due by|scheduled for|transfer date|payment date|processed on)\s*:?\s*([A-Za-z]+\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\/\d{1,2}\/\d{2,4})/i
        );
        const minMatch = combined.match(/minimum payment\s*(?:due)?\s*:?\s*(\$\d[\d,]*\.\d{2})/i);
        const last4Match = combined.match(/(?:ending in|account|card)\s*(?:\.{2,}|x+|\*|-)?\s*(\d{4})\b/i);
        const autopay =
          /\b(autopay|automatic payment|auto-pay|scheduled transfer|recurring transfer)\b/i.test(
            combined
          ) && !/\bautopay is off\b/i.test(combined);

        let status: BillPaymentStatus = 'Due Soon';
        if (
          /\b(payment received|thank you for your payment|paid in full|receipt for your payment|you sent a payment|you paid|payment completed|transfer completed|transfer processed|has been processed|has been completed)\b/i.test(
            combined
          )
        ) {
          status = 'Paid';
        } else if (/\b(past due|overdue|late)\b/i.test(combined)) {
          status = 'Overdue';
        } else if (autopay) {
          status = 'Autopay Scheduled';
        }

        let billType: BillMetadata['billType'] = 'Credit Card';
        if (isPayPal) {
          billType = 'PayPal Payment';
        } else if (isTruMark) {
          billType = 'Bank Transfer';
        } else if (/\b(electric|water|gas|internet|fios|fiber|con edison|utility)\b/i.test(combined)) {
          billType = 'Utility';
        } else if (/\b(invoice)\b/i.test(combined)) {
          billType = 'Invoice';
        } else if (/\b(subscription|membership|cloud)\b/i.test(combined)) {
          billType = 'Subscription';
        }

        let billerName = this.cleanSenderBrand(email.fromName, email.fromEmail);
        if (isPayPal) {
          const recipientMatch = combined.match(
            /(?:payment to|paid)\s+([A-Za-z0-9][A-Za-z0-9 &.,'-]{1,40}?)(?:\s+(?:of|for|on|\$)|\n|\r|$)/i
          );
          billerName = recipientMatch
            ? `PayPal — ${recipientMatch[1].trim()}`
            : 'PayPal';
        } else if (isTruMark) {
          billerName = 'TruMark Financial';
        }

        const schemaInvoice = extractInvoiceSchema(email.bodyHtml);
        const rawAmount = amountMatch ? amountMatch[1] : '0.00';
        const numeric =
          schemaInvoice?.amountNumeric ?? (parseFloat(rawAmount.replace(/,/g, '')) || 0);
        const urlMatch = combined.match(/https?:\/\/[^\s"'<>]+/i);

        const billMeta: BillMetadata = {
          billerName: schemaInvoice?.billerName || billerName,
          billType: schemaInvoice?.billType && billType === 'Credit Card' ? schemaInvoice.billType : billType,
          accountLast4: schemaInvoice?.accountLast4 || (last4Match ? last4Match[1] : undefined),
          amountDue: schemaInvoice?.amountDue || `$${rawAmount}`,
          amountNumeric: numeric,
          dueDate:
            schemaInvoice?.dueDate ||
            (dueMatch
              ? dueMatch[1]
              : status === 'Paid'
              ? 'Completed'
              : 'Upcoming'),
          minimumPayment: schemaInvoice?.minimumPayment || (minMatch ? minMatch[1] : undefined),
          autopay: schemaInvoice?.status === 'Autopay Scheduled' || autopay,
          status: schemaInvoice?.status || status,
          payUrl: schemaInvoice?.payUrl || (urlMatch ? urlMatch[0] : undefined),
        };
        return { billMeta };
      },
    };
  }

  private createFinancePlugin(): CategoryPlugin {
    return {
      id: 'finance',
      label: 'Finance',
      icon: 'account_balance',
      badgeColor: '#0d9488',
      description: 'Zelle payments, direct deposits, bank transfers, and investment alerts',
      priority: 84,
      viewTemplate: 'finance_ledger',
      match: (email: RawEmailMessage) => {
        const fromEmail = email.fromEmail.toLowerCase();
        const fromName = email.fromName.toLowerCase();
        const combined = `${email.fromName} ${email.subject} ${email.snippet} ${email.bodyText}`;

        // Robinhood updates & digests belong in Newsletters
        if (fromEmail.includes('robinhood.com') || fromName.includes('robinhood')) {
          return false;
        }

        if (fromEmail.includes('zellepay.com') || /\bzelle\b/i.test(combined)) {
          return true;
        }

        if (
          /\b(direct deposit|wire transfer|ach credit|ach deposit|funds deposited|deposit posted|trade confirmation|dividend paid|tax document|form 1099)\b/i.test(
            combined
          )
        ) {
          return true;
        }

        const isFinancePlatform =
          fromEmail.includes('venmo.com') ||
          fromEmail.includes('cash.app') ||
          fromEmail.includes('vanguard.com') ||
          fromEmail.includes('fidelity.com') ||
          fromEmail.includes('schwab.com') ||
          fromEmail.includes('etrade.com') ||
          fromEmail.includes('wealthfront.com') ||
          fromEmail.includes('betterment.com') ||
          fromEmail.includes('creditkarma.com');

        return (
          isFinancePlatform &&
          /\b(paid you|you paid|sent you|received|deposited|transfer|dividend|trade|statement|balance|credit score)\b/i.test(
            combined
          )
        );
      },
      enrich: (email: RawEmailMessage) => {
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
        const fromEmail = email.fromEmail.toLowerCase();

        const isZelle =
          fromEmail.includes('zellepay.com') || /\bzelle\b/i.test(combined);
        let transactionType: FinanceMetadata['transactionType'] = 'Account Alert';
        if (isZelle) {
          transactionType = 'Zelle';
        } else if (/\b(trade|dividend|brokerage|shares|portfolio|vanguard|fidelity|schwab|robinhood)\b/i.test(combined)) {
          transactionType = 'Investment';
        } else if (/\b(direct deposit|deposited|deposit posted|ach credit)\b/i.test(combined)) {
          transactionType = 'Deposit';
        } else if (/\b(transfer|venmo|cash app|wire)\b/i.test(combined)) {
          transactionType = 'Transfer';
        }

        let direction: FinanceDirection = 'Alert';
        if (
          /\b(sent you|paid you|you received|received \$|direct deposit|funds deposited|deposited|credited|dividend paid)\b/i.test(
            combined
          )
        ) {
          direction = 'Incoming';
        } else if (
          /\b(you sent|you paid|payment sent|sent \$|withdrawal|debited)\b/i.test(
            combined
          )
        ) {
          direction = 'Outgoing';
        }

        const amountMatch = combined.match(/\$(\d[\d,]*\.\d{2})/);
        const rawAmount = amountMatch ? amountMatch[1] : undefined;
        const amountNumeric = rawAmount
          ? parseFloat(rawAmount.replace(/,/g, '')) || 0
          : 0;

        const last4Match = combined.match(
          /(?:ending in|account|card)\s*(?:\.{2,}|x+|\*|-)?\s*(\d{4})\b/i
        );
        const urlMatch = combined.match(/https?:\/\/[^\s"'<>]+/i);

        const incomingCounterparty = combined.match(
          /(?:^|\n|\s)([A-Z][A-Za-z.'-]+(?:\s+[A-Z][A-Za-z.'-]+){0,2})\s+(?:sent you|paid you)\b/
        );
        const outgoingCounterparty = combined.match(
          /(?:sent(?:\s+\$[\d,]+\.\d{2})?\s+to|paid(?:\s+\$[\d,]+\.\d{2})?\s+to|payment to)\s+([A-Z][A-Za-z0-9 &.'-]{1,36}?)(?:\s+(?:with|via|using|on|for|\$)|[.,\n\r]|$)/i
        );
        const fromCounterparty = combined.match(
          /received\s+\$[\d,]+\.\d{2}\s+from\s+([A-Z][A-Za-z0-9 &.'-]{1,36}?)(?:\s+(?:with|via|using|on)|[.,\n\r]|$)/i
        );

        const counterparty =
          incomingCounterparty?.[1]?.trim() ||
          fromCounterparty?.[1]?.trim() ||
          outgoingCounterparty?.[1]?.trim();

        const financeMeta: FinanceMetadata = {
          institution: this.cleanSenderBrand(email.fromName, email.fromEmail),
          transactionType,
          counterparty,
          amount: rawAmount ? `$${rawAmount}` : undefined,
          amountNumeric,
          direction,
          accountLast4: last4Match ? last4Match[1] : undefined,
          actionUrl: urlMatch ? urlMatch[0] : undefined,
        };
        return { financeMeta };
      },
    };
  }

  private createTasksPlugin(): CategoryPlugin {
    return {
      id: 'tasks',
      label: 'Tasks & Actions',
      icon: 'task_alt',
      badgeColor: '#ea580c',
      description: 'Google Developer Actions, signature requests, and action-required tasks',
      priority: 82,
      viewTemplate: 'tasks_list',
      match: (email: RawEmailMessage) => {
        const fromEmail = email.fromEmail.toLowerCase();
        const fromName = email.fromName.toLowerCase();
        if (
          email.headers['x-github-sender'] ||
          email.headers['x-gitlab-project'] ||
          fromEmail.includes('notifications@github.com') ||
          fromEmail.includes('gitlab.com') ||
          this.isGoogleVoiceEmail(email)
        ) {
          return false;
        }

        const combined = `${email.fromName} ${email.subject} ${email.snippet} ${email.bodyText}`;

        const isGoogleDevSender =
          fromEmail.includes('googleplay-developer-support@google.com') ||
          fromEmail.includes('play-developer-support@google.com') ||
          fromEmail.includes('noreply-play-console@google.com') ||
          fromEmail.includes('cloudplatform-noreply@google.com') ||
          fromEmail.includes('firebase-noreply@google.com') ||
          fromEmail.includes('chromewebstore') ||
          fromEmail.includes('google-developer') ||
          (fromEmail.endsWith('@google.com') &&
            /\b(developer|play console|cloud console|firebase|chrome web store|actions on google|oauth verification|api key|policy update|target api|data safety)\b/i.test(
              combined
            ));

        const isGoogleDevAction =
          isGoogleDevSender &&
          /\b(action required|action needed|developer action|required action|policy|deadline|complete by|verify|declaration|update required|target api|review|suspension|enforcement|compliance|migration)\b/i.test(
            combined
          );
        if (
          isGoogleDevAction ||
          /\b(google developer action|google play console.*action|actions on google.*action)\b/i.test(
            combined
          )
        ) {
          return true;
        }

        const isSignaturePlatform =
          fromEmail.includes('docusign.') ||
          fromEmail.includes('hellosign.com') ||
          fromEmail.includes('dropboxsign.com') ||
          fromEmail.includes('pandadoc.com') ||
          fromEmail.includes('adobesign.com');
        if (
          isSignaturePlatform ||
          /\b(please review and sign|signature requested|ready for your signature|docusign)\b/i.test(
            `${email.subject} ${email.snippet}`
          )
        ) {
          return true;
        }

        const isTaskTool =
          fromEmail.includes('todoist.com') ||
          fromEmail.includes('asana.com') ||
          fromEmail.includes('trello.com') ||
          fromEmail.includes('atlassian.net') ||
          fromEmail.includes('notion.so') ||
          fromEmail.includes('clickup.com') ||
          fromEmail.includes('monday.com');
        if (
          isTaskTool &&
          /\b(assigned|task|due|mention|action|review|ticket|issue)\b/i.test(combined)
        ) {
          return true;
        }

        const isActionSubject =
          /\b(action required|action needed|required action|response required|your action is needed|approval required|task assigned|assigned to you)\b/i.test(
            email.subject
          );
        const isFundraiserOrPromo =
          /\b(chip in|donate|fundrais|actblue|winred|% off|promo code|flash sale)\b/i.test(
            combined
          );

        return isActionSubject && !isFundraiserOrPromo;
      },
      enrich: (email: RawEmailMessage) => {
        const fromEmail = email.fromEmail.toLowerCase();
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;

        let actionType: TaskMetadata['actionType'] = 'Task';
        if (
          fromEmail.endsWith('@google.com') ||
          /\b(google developer|play console|cloud console|chrome web store|firebase|oauth verification|target api)\b/i.test(
            combined
          )
        ) {
          actionType = 'Developer Action';
        } else if (
          /\b(docusign|hellosign|signature|sign document|review and sign)\b/i.test(
            combined
          )
        ) {
          actionType = 'Signature';
        } else if (/\b(policy|compliance|declaration|verification|audit)\b/i.test(combined)) {
          actionType = 'Compliance';
        } else if (/\b(review|approval)\b/i.test(combined)) {
          actionType = 'Review';
        }

        const deadlineMatch = combined.match(
          /(?:deadline|complete by|action required by|due by|due on|before|by)\s*:?\s*([A-Za-z]+\s+\d{1,2}(?:,\s*\d{4})?|\d{1,2}\/\d{1,2}\/\d{2,4})/i
        );

        let priority: TaskPriority = 'Normal';
        if (
          /\b(urgent|immediate|final notice|suspension|suspended|expires? in|deadline)\b/i.test(
            combined
          )
        ) {
          priority = 'Urgent';
        } else if (
          actionType === 'Developer Action' ||
          actionType === 'Signature' ||
          /\b(action required|action needed|approval required)\b/i.test(combined)
        ) {
          priority = 'High';
        }

        let source = this.cleanSenderBrand(email.fromName, email.fromEmail);
        if (/\bgoogle play\b|play-console|play-developer/i.test(`${email.fromName} ${fromEmail} ${email.subject}`)) {
          source = 'Google Play Console';
        } else if (/\bgoogle cloud\b|cloudplatform/i.test(`${email.fromName} ${fromEmail} ${email.subject}`)) {
          source = 'Google Cloud';
        } else if (/\bfirebase\b/i.test(`${email.fromName} ${fromEmail}`)) {
          source = 'Firebase';
        } else if (/\bgoogle\b/i.test(`${email.fromName} ${fromEmail}`) && actionType === 'Developer Action') {
          source = 'Google Developer';
        }

        const primaryAction = extractEmailActionSchema(email.bodyHtml);
        const urlMatch = combined.match(/https?:\/\/[^\s"'<>]+/i);

        const taskMeta: TaskMetadata = {
          source,
          actionType,
          deadline: deadlineMatch ? deadlineMatch[1].trim() : undefined,
          priority,
          actionUrl: primaryAction?.url || (urlMatch ? urlMatch[0] : undefined),
        };
        return { taskMeta };
      },
    };
  }

  private createEventsPlugin(): CategoryPlugin {
    return {
      id: 'events',
      label: 'Events & Invites',
      icon: 'event',
      badgeColor: '#7c3aed',
      description: 'Calendar invitations, RSVPs, Luma/Eventbrite tickets, webinars, and reservations',
      priority: 80,
      viewTemplate: 'events_agenda',
      match: (email: RawEmailMessage) => {
        if (this.isCalendarInvite(email) || this.isEventTicketOrVenueEmail(email)) {
          return true;
        }

        const from = email.fromEmail.toLowerCase();
        const combined = `${email.subject}\n${email.snippet}\n${email.bodyText}`;

        const isWebinarPlatform =
          from.includes('zoom.us') ||
          from.includes('webex.com') ||
          from.includes('gotowebinar.com') ||
          from.includes('crowdcast.io') ||
          from.includes('streamyard.com') ||
          from.includes('demio.com') ||
          from.includes('livestorm.co');
        const isBillingNotice =
          /\b(invoice|amount due|statement balance|receipt for your payment|payment due)\b/i.test(
            combined
          );
        if (
          isWebinarPlatform &&
          !isBillingNotice &&
          /\b(webinar|meeting|invited|registered|join|starts|reminder|calendar|passcode)\b/i.test(
            combined
          )
        ) {
          return true;
        }

        // Unambiguous event-invitation / RSVP / reminder subject lines (even from newsletter senders)
        if (
          /\b(you(?:'|’)re invited|you are invited|save the date|event invitation|event reminder|calendar invite|rsvp\s*(?:now|today|by|for|requested|confirmed|:)|webinar invitation|webinar reminder)\b/i.test(
            email.subject
          )
        ) {
          return true;
        }

        const hasDateOrTime =
          /\b(?:when|date)\s*:/i.test(combined) ||
          /\b(?:mon|tue|wed|thu|fri|sat|sun|monday|tuesday|wednesday|thursday|friday|saturday|sunday)[a-z.,]*\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z.]*\s+\d{1,2}\b/i.test(
            combined
          ) ||
          /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z.]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?\s*(?:at|@|,|-)?\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(
            combined
          ) ||
          /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:est|edt|cst|cdt|mst|mdt|pst|pdt|utc|gmt)?\b/i.test(
            combined
          );

        const hasCalendarOrEventAction =
          /\b(add to (?:your |google |apple |outlook )?calendar|download (?:\.ics|ics)|rsvp\s*(?:now|here|today|yes|no|for|:)|register (?:now|today|here|for free)|join (?:the )?(?:webinar|meeting|livestream|event)|doors open)\b/i.test(
            combined
          ) ||
          /(?:meet\.google\.com\/[a-z-]+|zoom\.us\/[jw]\/\d+|teams\.microsoft\.com\/l\/meetup-join|lu\.ma\/[^\s"'<>]+|eventbrite\.com\/e\/[^\s"'<>]+|partiful\.com\/e\/[^\s"'<>]+)/i.test(
            `${combined}\n${email.bodyHtml}`
          );

        const hasEventTopicInSubject =
          /\b(webinar|workshop|meetup|town hall|live q&a|panel discussion|fireside chat|listening party|watch party|join us (?:for|on|at|live)|upcoming events?|events? (?:this week|this weekend|near you)|live event|in-person event|virtual event|concert|live show)\b/i.test(
            email.subject
          );

        if (hasEventTopicInSubject && (hasDateOrTime || hasCalendarOrEventAction || /\b(rsvp|register|tickets?|venue|where\s*:)\b/i.test(combined))) {
          return true;
        }

        return hasCalendarOrEventAction && hasDateOrTime;
      },
      enrich: (email: RawEmailMessage) => {
        const schemaEvent = extractEventSchema(email.bodyHtml);
        const icsEvent = parseIcsCalendar(email.icsContent || email.bodyText || '');
        const primaryAction = extractEmailActionSchema(email.bodyHtml);
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
        const combinedWithHtml = `${combined}\n${email.bodyHtml}`;
        const cleanedSubject = email.subject
          .replace(/^(invitation|updated invitation|cancell?ed event|accepted|tentative|declined):\s*/i, '')
          .replace(
            /\s*@\s*(?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d)[\s\S]*$/i,
            ''
          )
          .trim();

        const subjectWhenMatch = email.subject.match(
          /@\s*((?:mon|tue|wed|thu|fri|sat|sun|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\d)[^()]+?)(?:\s*\([^)]+\))?$/i
        );
        const bodyWhenMatch = combined.match(/(?:when|date)\s*:\s*([^\n\r]+)/i);
        const inlineWhenMatch = combined.match(
          /\b((?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z.,]*\s+)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z.]*\s+\d{1,2}(?:st|nd|rd|th)?(?:,\s*\d{4})?(?:\s*(?:at|@|,)?\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)(?:\s*(?:est|edt|cst|cdt|mst|mdt|pst|pdt|utc|gmt))?)?)/i
        );
        const whereMatch = combined.match(/(?:where|location|venue)\s*:\s*([^\n\r]+)/i);
        const meetMatch = combinedWithHtml.match(
          /https?:\/\/(?:meet\.google\.com\/[a-z-]+|[^\s"'<>]*zoom\.us\/[jw]\/[^\s"'<>]+|teams\.microsoft\.com\/l\/meetup-join[^\s"'<>]+|lu\.ma\/[^\s"'<>]+|(?:www\.)?eventbrite\.com\/e\/[^\s"'<>]+|(?:www\.)?partiful\.com\/e\/[^\s"'<>]+|(?:www\.)?ticketmaster\.com\/[^\s"'<>]+|calendly\.com\/[^\s"'<>]+)/i
        );

        const location =
          schemaEvent?.location ||
          icsEvent?.location ||
          (whereMatch
            ? whereMatch[1].trim()
            : meetMatch
            ? meetMatch[0]
            : 'Online / See Invite');

        const isAccepted =
          /^accepted:/i.test(email.subject) ||
          /\b(you(?:'|’)re registered|registration confirmed|rsvp confirmed|your tickets? (?:are|for)|ticket confirmation|reservation confirmed)\b/i.test(
            combined
          );
        const isDeclined =
          /^declined:/i.test(email.subject) ||
          icsEvent?.status === 'CANCELLED' ||
          icsEvent?.method === 'CANCEL';

        const meetingUrl =
          meetMatch?.[0] ||
          icsEvent?.url ||
          schemaEvent?.meetingUrl ||
          primaryAction?.url;

        const eventMeta: EventMetadata = {
          eventTitle:
            schemaEvent?.eventTitle ||
            icsEvent?.summary ||
            cleanedSubject ||
            email.subject,
          organizer:
            schemaEvent?.organizer ||
            icsEvent?.organizer ||
            email.fromName ||
            email.fromEmail,
          startTime:
            schemaEvent?.startTime ||
            icsEvent?.startTime ||
            (subjectWhenMatch
              ? subjectWhenMatch[1].trim()
              : bodyWhenMatch
              ? bodyWhenMatch[1].trim()
              : inlineWhenMatch
              ? inlineWhenMatch[1].trim()
              : 'Upcoming'),
          endTime: schemaEvent?.endTime || icsEvent?.endTime,
          location,
          meetingUrl,
          isVirtual: Boolean(
            (meetingUrl && /meet\.google|zoom\.us|teams\.microsoft/i.test(meetingUrl)) ||
              /\b(meet\.google|zoom\.us|teams\.microsoft|webinar|virtual|online|livestream|listening party)\b/i.test(
                `${location} ${email.subject}`
              )
          ),
          rsvpStatus:
            schemaEvent?.rsvpStatus ||
            (isDeclined
              ? 'Declined'
              : isAccepted
              ? 'Accepted'
              : /^tentative:/i.test(email.subject)
              ? 'Tentative'
              : 'Needs Action'),
          seatInfo: schemaEvent?.seatInfo,
          partySize: schemaEvent?.partySize,
          reservationNumber: schemaEvent?.reservationNumber,
          calendarMethod: icsEvent?.method,
        };
        return { eventMeta };
      },
    };
  }

  private createNotificationsPlugin(): CategoryPlugin {
    return {
      id: 'notifications',
      label: 'Notifications',
      icon: 'notifications_active',
      badgeColor: '#d97706',
      description: 'GitHub PRs, Issues, CI/CD runs, Google Voice texts, Trakt activity, and service alerts',
      priority: 70,
      viewTemplate: 'notifications_rollup',
      match: (email: RawEmailMessage) => {
        if (this.isGoogleVoiceEmail(email) || this.isTraktNotification(email)) {
          return true;
        }
        const from = email.fromEmail.toLowerCase();
        const combined = `${email.subject} ${email.snippet}`;
        const hasGhHeader = Boolean(email.headers['x-github-sender'] || email.headers['x-gitlab-project']);
        const isDevSender =
          from.includes('notifications@github.com') ||
          from.includes('noreply@github.com') ||
          from.includes('gitlab.com') ||
          from.includes('bitbucket.org') ||
          from.includes('sentry.io') ||
          from.includes('vercel.com') ||
          from.includes('circleci.com') ||
          from.includes('linear.app') ||
          from.includes('pagerduty.com') ||
          from.includes('datadoghq.com') ||
          from.includes('dependabot');
        const isCollabAlertSender =
          from.includes('comments-noreply@docs.google.com') ||
          from.includes('drive-shares-dm-noreply@google.com') ||
          from.includes('drive-shares-noreply@google.com') ||
          from.includes('notifications@figma.com') ||
          from.includes('notification@slack.com') ||
          from.includes('notifications@discord.com');
        const isNonPromoCollabAlert =
          isCollabAlertSender &&
          !/\b(% off|flash sale|special offer|newsletter|weekly digest)\b/i.test(combined);
        const hasRepoBracket = /^\[(?:Re:\s*)?[\w.-]+\/[\w.-]+\]/i.test(email.subject);
        return hasGhHeader || isDevSender || isNonPromoCollabAlert || hasRepoBracket;
      },
      enrich: (email: RawEmailMessage) => {
        if (this.isGoogleVoiceEmail(email)) {
          const parsed = this.parseGoogleVoiceEmail(email);
          const notificationMeta: NotificationMetadata = {
            source: 'Google Voice',
            repoOrProject: 'Google Voice',
            kind: 'SMS',
            statusBadge:
              parsed.messageType === 'Voicemail'
                ? 'Voicemail'
                : parsed.messageType === 'Missed Call'
                ? 'Missed Call'
                : 'Text Message',
            senderContact: parsed.contact,
            parsedMessage: parsed.message,
            actionUrl: 'https://voice.google.com/',
          };
          return { notificationMeta };
        }

        if (this.isTraktNotification(email)) {
          const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
          let statusBadge = 'Trakt Update';
          if (/\b(reacted|reaction|liked)\b/i.test(combined)) {
            statusBadge = 'Reaction';
          } else if (/\b(replied|reply)\b/i.test(combined)) {
            statusBadge = 'Reply';
          } else if (/\b(mentioned)\b/i.test(combined)) {
            statusBadge = 'Mentioned';
          } else if (/\b(comment|commented|shout)\b/i.test(combined)) {
            statusBadge = 'Comment';
          }

          const actorMatch = combined.match(
            /(?:^|\n)(@?[\w.-]{2,32})\s+(?:reacted|liked|replied|commented|mentioned|left a comment)/i
          );
          const urlMatch = combined.match(/https?:\/\/(?:[\w.-]+\.)?trakt\.tv\/[^\s"'<>]+/i);

          const notificationMeta: NotificationMetadata = {
            source: 'Trakt',
            repoOrProject: 'Trakt',
            kind: 'Social',
            statusBadge,
            senderContact: actorMatch ? actorMatch[1] : undefined,
            parsedMessage: email.subject,
            actionUrl: urlMatch ? urlMatch[0] : 'https://trakt.tv/',
          };
          return { notificationMeta };
        }

        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}`;
        const repoMatch = email.subject.match(/\[([\w.-]+\/[\w.-]+)\]/);
        const refMatch = email.subject.match(/\(#(\d+)\)|#(\d+)/);
        const primaryAction = extractEmailActionSchema(email.bodyHtml);
        const urlMatch = combined.match(/https?:\/\/(?:github\.com|gitlab\.com|[^\s"'<>]+)\/[^\s"'<>]+/i);
        const githubReason = email.headers['x-github-reason']?.trim();

        let kind: NotificationMetadata['kind'] = 'Alert';
        let statusBadge = 'Update';
        if (
          githubReason === 'review_requested' ||
          /\b(pull request|pr|review requested|merged)\b/i.test(combined) ||
          /\/pull\//i.test(combined)
        ) {
          kind = 'PR';
          statusBadge = /\bmerged\b/i.test(combined)
            ? 'Merged'
            : githubReason === 'review_requested' || /\breview requested\b/i.test(combined)
            ? 'Review Requested'
            : 'PR Active';
        } else if (
          githubReason === 'ci_activity' ||
          /\b(workflow|ci|build|run failed|checks failed|pipeline)\b/i.test(combined)
        ) {
          kind = 'CI';
          statusBadge = /\bfailed\b/i.test(combined) ? 'CI Failed' : 'CI Passed';
        } else if (/\b(release|published|tag)\b/i.test(combined)) {
          kind = 'Release';
          statusBadge = 'New Release';
        } else if (
          githubReason === 'mention' ||
          githubReason === 'team_mention' ||
          /\b(mentioned you|@fleker)\b/i.test(combined)
        ) {
          kind = 'Mention';
          statusBadge = 'Mentioned';
        } else if (/\/issues\//i.test(combined) || /\bissue\b/i.test(combined)) {
          kind = 'Issue';
          statusBadge = 'Issue';
        }

        const from = email.fromEmail.toLowerCase();
        const source: NotificationMetadata['source'] = from.includes('github')
          ? 'GitHub'
          : from.includes('gitlab')
          ? 'GitLab'
          : kind === 'CI'
          ? 'CI/CD'
          : 'System';

        const notificationMeta: NotificationMetadata = {
          source,
          repoOrProject: repoMatch ? repoMatch[1] : this.cleanSenderBrand(email.fromName, email.fromEmail),
          kind,
          referenceId: refMatch ? `#${refMatch[1] || refMatch[2]}` : undefined,
          statusBadge,
          actionUrl: primaryAction?.url || (urlMatch ? urlMatch[0] : undefined),
          githubReason: githubReason || undefined,
        };
        return { notificationMeta };
      },
    };
  }

  private createFundraisersPlugin(): CategoryPlugin {
    return {
      id: 'fundraisers',
      label: 'Fundraisers',
      icon: 'volunteer_activism',
      badgeColor: '#be185d',
      description: 'Political campaigns, PACs, ActBlue/WinRed appeals, and fundraising drives',
      priority: 65,
      viewTemplate: 'fundraisers_deck',
      match: (email: RawEmailMessage) => {
        const from = `${email.fromName} ${email.fromEmail}`.toLowerCase();
        const combined = `${email.fromName} ${email.fromEmail} ${email.subject} ${email.snippet} ${email.bodyText} ${email.bodyHtml}`;

        const isPlatform =
          /\b(actblue|winred|ngpvan|actionnetwork|anedot|everyaction|bluestatedigital|dccc|dscc|dnc|nrcc|nrsc|rnc|emilyslist|moveon|indivisible)\b/i.test(
            combined
          );
        if (isPlatform) {
          return true;
        }

        const hasFecDisclaimer = /\bpaid for by\b/i.test(combined);
        const hasPoliticalSender =
          /\b(team\s+[a-z]{3,}|for congress|for senate|for governor|for president|victory fund|friends of\s+[a-z]{3,}|campaign hq|political action committee|\bpac\b)\b/i.test(
            from
          );
        const hasFundraisingAsk =
          /\b(chip in|pitch in|rush a donation|split a donation|match your donation|\d+x match|grassroots donor|fec deadline|end-of-quarter|end-of-month fundraising|fundraising goal|donate \$?\d+|contribute today|make a donation|support our campaign)\b/i.test(
            combined
          );

        return (
          hasFecDisclaimer ||
          (hasPoliticalSender &&
            /\b(donate|contribute|chip in|pitch in|fundrais|deadline|campaign|supporter|grassroots|election|goal|\$\d+)\b/i.test(
              combined
            )) ||
          hasFundraisingAsk
        );
      },
      enrich: (email: RawEmailMessage) => {
        const combined = `${email.subject}\n${email.bodyText}\n${email.snippet}\n${email.bodyHtml}`;
        const textOnly = `${email.subject}\n${email.bodyText || email.snippet}`;

        let campaignType: FundraiserMetadata['campaignType'] = 'Political Campaign';
        if (/\b(pac|victory fund|dccc|dscc|dnc|nrcc|nrsc|rnc|committee|party)\b/i.test(combined)) {
          campaignType = 'PAC / Party';
        } else if (
          !/\b(paid for by|fec|congress|senate|governor|president|actblue|winred|election|campaign)\b/i.test(
            combined
          )
        ) {
          campaignType = 'Nonprofit / Charity';
        }

        const amountMatches = Array.from(
          textOnly.matchAll(/\$([1-9]\d{0,2}(?:\.00)?)\b/g),
          (m) => `$${m[1]}`
        );
        const suggestedAmounts = Array.from(new Set(amountMatches)).slice(0, 4);

        const deadlineMatch = textOnly.match(
          /\b((?:end-of-(?:month|quarter)|fec|midnight|fundraising)\s+deadline(?:\s+tonight)?|before midnight|tonight at midnight)\b/i
        );

        const donateUrlMatch =
          combined.match(/https?:\/\/(?:secure\.)?(?:actblue\.com|winred\.com|anedot\.com)[^\s"'<>]+/i) ||
          combined.match(/https?:\/\/[^\s"'<>]*(?:donate|contribute|chip-in)[^\s"'<>]*/i);

        const unsubHeader = email.headers['list-unsubscribe'] || '';
        const unsubMatch =
          unsubHeader.match(/<(https?:\/\/[^>]+)>/i) ||
          textOnly.match(/https?:\/\/[^\s"'<>]*unsubscribe[^\s"'<>]*/i);

        const fundraiserMeta: FundraiserMetadata = {
          organization: this.cleanSenderBrand(email.fromName, email.fromEmail),
          campaignType,
          suggestedAmounts,
          deadlineNote: deadlineMatch ? deadlineMatch[1].trim() : undefined,
          donateUrl: donateUrlMatch ? donateUrlMatch[0] : undefined,
          unsubscribeUrl: unsubMatch ? unsubMatch[1] || unsubMatch[0] : undefined,
        };
        return { fundraiserMeta };
      },
    };
  }

  private createNewslettersPlugin(): CategoryPlugin {
    return {
      id: 'newsletters',
      label: 'Newsletters',
      icon: 'newspaper',
      badgeColor: '#2563eb',
      description: 'Substack, Medium, editorial digests, and long-form reading',
      priority: 62,
      viewTemplate: 'newsletters_reader',
      match: (email: RawEmailMessage) => {
        if (this.isKnownNewsletterPlatform(email)) {
          return true;
        }
        if (this.isPromotionalEmail(email)) {
          return false;
        }
        const hasUnsubscribe = Boolean(email.headers['list-unsubscribe']);
        const fromAndSubject = `${email.fromName} ${email.fromEmail} ${email.subject}`.toLowerCase();
        const isEditorialNewsletter =
          /\b(newsletter|digest|weekly|roundup|briefing|dispatch|edition|issue\s*#?\d+|journal|bulletin|essay)\b/i.test(
            fromAndSubject
          );
        return isEditorialNewsletter || hasUnsubscribe;
      },
      enrich: (email: RawEmailMessage) => {
        const text = email.bodyText || email.snippet;
        const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
        const estimatedReadMinutes = Math.max(1, Math.round(wordCount / 180));

        const unsubHeader = email.headers['list-unsubscribe'] || '';
        const unsubMatch = unsubHeader.match(/<(https?:\/\/[^>]+)>/i) ||
          text.match(/https?:\/\/[^\s"'<>]*unsubscribe[^\s"'<>]*/i);

        const sentences = text
          .split(/(?:[\n\r]+|(?<=[.!?])\s+)/)
          .map((s) => s.replace(/^[•*-]\s*/, '').trim())
          .filter((s) => s.length >= 28 && s.length <= 160)
          .slice(0, 3);

        const newsletterMeta: NewsletterMetadata = {
          publication: this.cleanSenderBrand(email.fromName, email.fromEmail),
          author: email.fromEmail,
          estimatedReadMinutes,
          unsubscribeUrl: unsubMatch ? unsubMatch[1] || unsubMatch[0] : undefined,
          oneClickUnsubscribe: /list-unsubscribe=one-click/i.test(
            email.headers['list-unsubscribe-post'] || ''
          ),
          keyTakeaways: sentences.length > 0 ? sentences : [email.snippet],
        };
        return { newsletterMeta };
      },
    };
  }

  private createPromotionsPlugin(): CategoryPlugin {
    return {
      id: 'promotions',
      label: 'Marketing & Promos',
      icon: 'local_offer',
      badgeColor: '#9333ea',
      description: 'Retail sales, discount codes, coupons, and commercial marketing blasts',
      priority: 55,
      viewTemplate: 'promotions_deals',
      match: (email: RawEmailMessage) =>
        Boolean(extractDiscountOfferSchema(email.bodyHtml)) || this.isPromotionalEmail(email),
      enrich: (email: RawEmailMessage) => {
        const schemaOffer = extractDiscountOfferSchema(email.bodyHtml);
        const textOnly = `${email.subject}\n${email.bodyText || email.snippet}`;
        const combined = `${textOnly}\n${email.bodyHtml}`;

        const offerMatch =
          textOnly.match(/\b((?:up to\s+)?\d{1,2}%\s*off)\b/i) ||
          textOnly.match(/\b(save\s+(?:up to\s+)?(?:\$\d[\d,]*|\d{1,2}%))(?=$|[\s.,!])/i) ||
          textOnly.match(/\b(earn\s+\d{1,2}%\s*cash\s*back)\b/i) ||
          textOnly.match(/\b(free shipping|buy one get one|bogo|flash sale|clearance|deal of the day)\b/i);

        const codeMatch = textOnly.match(
          /\b(?:promo code|coupon code|discount code|use code|enter code|code)\s*[:#]?\s*([A-Z0-9]{4,18})\b/i
        );
        const promoCode =
          schemaOffer?.promoCode ||
          (codeMatch && !/^(is|for|the|now|today|here|save|off|your)$/i.test(codeMatch[1])
            ? codeMatch[1].toUpperCase()
            : undefined);

        const expiresMatch = textOnly.match(
          /\b(ends tonight|expires tonight|today only|this weekend|limited[- ]time|ends\s+[A-Za-z]+\s+\d{1,2}|through\s+[A-Za-z]+)\b/i
        );

        const unsubHeader = email.headers['list-unsubscribe'] || '';
        const unsubMatch =
          unsubHeader.match(/<(https?:\/\/[^>]+)>/i) ||
          combined.match(/https?:\/\/[^\s"'<>]*unsubscribe[^\s"'<>]*/i);

        const allUrls = Array.from(
          combined.matchAll(/https?:\/\/[^\s"'<>]+/gi),
          (m) => m[0]
        );
        const shopUrl =
          schemaOffer?.shopUrl ||
          allUrls.find((u) => !/unsubscribe|optout|preferences/i.test(u));

        const promotionMeta: PromotionMetadata = {
          brand: this.cleanSenderBrand(email.fromName, email.fromEmail),
          offerHighlight:
            schemaOffer?.offerHighlight ||
            (offerMatch ? offerMatch[1].trim().toUpperCase() : undefined),
          promoCode,
          expiresNote:
            schemaOffer?.expiresNote ||
            (expiresMatch ? expiresMatch[1].trim() : undefined),
          shopUrl,
          unsubscribeUrl: unsubMatch ? unsubMatch[1] || unsubMatch[0] : undefined,
          oneClickUnsubscribe: /list-unsubscribe=one-click/i.test(
            email.headers['list-unsubscribe-post'] || ''
          ),
        };
        return { promotionMeta };
      },
    };
  }

  private isCalendarInvite(email: RawEmailMessage): boolean {
    if (email.icsContent) {
      return true;
    }
    const contentType = (email.headers['content-type'] || '').toLowerCase();
    if (contentType.includes('text/calendar')) {
      return true;
    }
    if (
      /BEGIN:VCALENDAR/i.test(email.bodyText) ||
      /BEGIN:VCALENDAR/i.test(email.bodyHtml)
    ) {
      return true;
    }
    const from = email.fromEmail.toLowerCase();
    return (
      /^(invitation|updated invitation|cancell?ed event|accepted|tentative|declined):/i.test(
        email.subject
      ) ||
      from.includes('calendar-notification@google.com') ||
      from.includes('calendar.google.com')
    );
  }

  private isEventTicketOrVenueEmail(email: RawEmailMessage): boolean {
    if (extractEventSchema(email.bodyHtml)) {
      return true;
    }
    const from = email.fromEmail.toLowerCase();
    const isEventPlatform =
      from.includes('lu.ma') ||
      from.includes('luma-mail.com') ||
      from.includes('eventbrite.com') ||
      from.includes('meetup.com') ||
      from.includes('partiful.com') ||
      from.includes('evite.com') ||
      from.includes('paperlesspost.com') ||
      from.includes('punchbowl.com') ||
      from.includes('splashthat.com') ||
      from.includes('hopin.com') ||
      from.includes('bizzabo.com') ||
      from.includes('cvent.com') ||
      from.includes('eventzilla.net') ||
      from.includes('humanitix.com') ||
      from.includes('tito.io') ||
      from.includes('pretix.eu') ||
      from.includes('ticketmaster.com') ||
      from.includes('livenation.com') ||
      from.includes('axs.com') ||
      from.includes('seatgeek.com') ||
      from.includes('stubhub.com') ||
      from.includes('dice.fm') ||
      from.includes('feverup.com') ||
      from.includes('fandango.com') ||
      from.includes('amctheatres.com') ||
      from.includes('regmovies.com') ||
      from.includes('atomtickets.com') ||
      from.includes('vividseats.com') ||
      from.includes('bandsintown.com') ||
      from.includes('songkick.com') ||
      from.includes('calendly.com') ||
      from.includes('cal.com') ||
      from.includes('savvycal.com') ||
      from.includes('doodle.com') ||
      from.includes('resy.com') ||
      from.includes('opentable.com') ||
      from.includes('exploretock.com');

    if (isEventPlatform) {
      return true;
    }

    return /\b(your tickets? (?:are|for)|ticket confirmation|e-?tickets? for|event registration|you(?:'|’)re registered for|registration confirmed|rsvp confirmed|reservation confirmed|your reservation at)\b/i.test(
      email.subject
    );
  }

  private hasPhysicalShipmentSignal(email: RawEmailMessage): boolean {
    const from = email.fromEmail.toLowerCase();
    const combined = `${email.subject} ${email.snippet} ${email.bodyText}`;
    return (
      from.includes('informeddelivery.usps.com') ||
      /\b(1Z[A-Z0-9]{16}|TBA\d{10,15}|9[2-5]\d{18,20})\b/.test(combined) ||
      /\b(has shipped|out for delivery|ready for pickup|ready for drive up|tracking number|package from|shipment tracking)\b/i.test(
        combined
      )
    );
  }

  private isKnownNewsletterPlatform(email: RawEmailMessage): boolean {
    const from = `${email.fromName} ${email.fromEmail}`.toLowerCase();
    return (
      from.includes('substack.com') ||
      from.includes('medium.com') ||
      from.includes('beehiiv.com') ||
      from.includes('buttondown.email') ||
      from.includes('ghost.io') ||
      from.includes('revue.email') ||
      from.includes('tldrnewsletter.com') ||
      from.includes('morningbrew.com') ||
      from.includes('stratechery.com') ||
      from.includes('readwise.io') ||
      from.includes('feedbin.com') ||
      from.includes('robinhood.com') ||
      from.includes('robinhood') ||
      from.includes('bandcamp.com') ||
      from.includes('bandcamp') ||
      from.includes('nextdoor.com') ||
      from.includes('nextdoor')
    );
  }

  private isPromotionalEmail(email: RawEmailMessage): boolean {
    if (email.labels.includes('CATEGORY_PROMOTIONS')) {
      return true;
    }
    if (extractDiscountOfferSchema(email.bodyHtml)) {
      return true;
    }

    const fromEmail = email.fromEmail.toLowerCase();
    const combined = `${email.subject} ${email.snippet} ${email.bodyText}`;

    const hasPromoPattern =
      /\b(?:\d{1,2}%\s*off|save\s+(?:up to\s+)?(?:\$\d+|\d{1,2}%)|promo code|coupon code|discount code|use code\s+[A-Z0-9]{4,}|flash sale|limited[- ]time offer|free shipping|shop now|shop the sale|clearance|black friday|cyber monday|exclusive offer|special offer|deal of the day|bogo|buy one get one|last chance to save|ends tonight|expires tonight|earn\s+\d{1,2}%\s*cash\s*back|redeem now|member exclusive|doorbuster|weekly ad|spring sale|summer sale|holiday sale)(?=$|[\s.,!?:;)])/i.test(
        combined
      );
    if (hasPromoPattern) {
      return true;
    }

    const hasMarketingSender =
      /^(deals|offers|promo|promotions|marketing|sales|store|shop|rewards|specials)@/i.test(
        fromEmail
      ) ||
      /@(?:em|email|emailinfo|e|mail|promo|offers|deals|marketing)\./i.test(fromEmail);
    const hasUnsubscribe = Boolean(email.headers['list-unsubscribe']);

    return (
      hasMarketingSender &&
      hasUnsubscribe &&
      /\b(sale|save|shop|deal|offer|off|discount|reward|cash back|new arrivals|gift|bonus)\b/i.test(
        combined
      )
    );
  }

  private buildCarrierTrackingUrl(
    carrier: OrderMetadata['carrier'],
    trackingNumber?: string
  ): string | undefined {
    if (!trackingNumber) return undefined;
    switch (carrier) {
      case 'UPS':
        return `https://www.ups.com/track?tracknum=${encodeURIComponent(trackingNumber)}`;
      case 'FedEx':
        return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(trackingNumber)}`;
      case 'USPS':
        return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(trackingNumber)}`;
      default:
        return `https://www.google.com/search?q=${encodeURIComponent(trackingNumber)}`;
    }
  }

  private isTraktNotification(email: RawEmailMessage): boolean {
    const fromEmail = email.fromEmail.toLowerCase();
    const fromName = email.fromName.toLowerCase();
    const isTrakt = fromEmail.includes('trakt.tv') || fromName.includes('trakt');
    if (!isTrakt) return false;
    const combined = `${email.subject} ${email.snippet} ${email.bodyText}`;
    if (/\b(% off|vip sale|discount|upgrade to vip|special offer)\b/i.test(combined)) {
      return false;
    }
    return (
      fromEmail.includes('notifications@trakt.tv') ||
      /\b(reacted|reaction|liked your comment|commented|replied to your comment|new reply|new comment|mentioned you|followed you|shout)\b/i.test(
        combined
      )
    );
  }

  private isGoogleVoiceEmail(email: RawEmailMessage): boolean {
    const fromEmail = email.fromEmail.toLowerCase();
    const fromName = email.fromName.toLowerCase();
    return (
      fromEmail.includes('txt.voice.google.com') ||
      fromEmail.includes('voice-noreply@google.com') ||
      fromEmail.includes('voice.google.com') ||
      (fromName.includes('google voice') &&
        /\b(text message|voicemail|missed call|group message)\b/i.test(email.subject)) ||
      /^new (?:text message|voicemail|group message) from\b/i.test(email.subject)
    );
  }

  private parseGoogleVoiceEmail(email: RawEmailMessage): {
    contact: string;
    message: string;
    messageType: 'SMS' | 'Voicemail' | 'Missed Call';
  } {
    let messageType: 'SMS' | 'Voicemail' | 'Missed Call' = 'SMS';
    if (/voicemail/i.test(email.subject)) {
      messageType = 'Voicemail';
    } else if (/missed call/i.test(email.subject)) {
      messageType = 'Missed Call';
    }

    const subjContact = email.subject.match(
      /^new (?:text message|voicemail|group message) from\s+(.+)$/i
    ) || email.subject.match(/^missed call from\s+(.+)$/i);
    const contact = (
      subjContact?.[1] ||
      email.fromName.replace(/\s*\(SMS\)$/i, '') ||
      email.fromEmail
    ).trim();

    const rawBody = (email.bodyText || email.snippet || '').replace(/\r\n/g, '\n');
    const cleanedLines: string[] = [];
    for (const rawLine of rawBody.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      if (
        /^to respond to this text message/i.test(line) ||
        /^to reply to this message/i.test(line) ||
        /^your account\b/i.test(line) ||
        /^help center\b/i.test(line) ||
        /^google llc\b/i.test(line) ||
        /^1600 amphitheatre\b/i.test(line) ||
        /^mountain view\b/i.test(line) ||
        /^you received this email because/i.test(line) ||
        /^<https?:\/\/voice\.google\.com/i.test(line) ||
        /^https?:\/\/voice\.google\.com\/?$/i.test(line)
      ) {
        break;
      }
      if (/^<https?:\/\/[^>]+>$/i.test(line)) continue;
      cleanedLines.push(line);
    }

    const message = cleanedLines.join(' ').trim() || email.snippet.trim();
    return { contact, message, messageType };
  }

  private extractTwoFactorCode(text: string, allowShortSmsPin: boolean): string | null {
    // Strip phone numbers so 4-digit phone suffixes aren't misread as OTPs
    const withoutPhones = text.replace(
      /(?:\+?1[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g,
      ' '
    );
    const gCodeMatch = withoutPhones.match(/\b(G-\d{6})\b/);
    if (gCodeMatch) return gCodeMatch[1];

    const labeledMatch = withoutPhones.match(
      /(?:code|passcode|otp|token|pin)\s*(?:is|:)?\s*\b(\d{6,8}|[A-Z0-9]{3}-[A-Z0-9]{3})\b/i
    );
    if (labeledMatch) return labeledMatch[1];

    const numericMatch = withoutPhones.match(/\b(\d{6,8}|[A-Z0-9]{3}-[A-Z0-9]{3})\b/);
    if (numericMatch) return numericMatch[1];

    if (allowShortSmsPin) {
      const shortMatch =
        withoutPhones.match(/(?:code|passcode|otp|pin)\s*(?:is|:)?\s*\b(\d{4,5})\b/i) ||
        withoutPhones.match(/\b(\d{4,5})\s+is\s+your\b/i);
      if (shortMatch) return shortMatch[1];
    }
    return null;
  }

  private detectSmsTwoFactorService(smsText: string, contact: string): string | null {
    const prefixMatch = smsText.match(/^([A-Za-z][A-Za-z0-9 &.'-]{1,24})\s*[:\-]\s/);
    if (prefixMatch && !/^(your|use|enter|code|otp|msg|alert|hi|hello)$/i.test(prefixMatch[1].trim())) {
      return prefixMatch[1].trim();
    }
    const isYourMatch = smsText.match(
      /\bis your ([A-Za-z][A-Za-z0-9 &.'-]{1,24}?)\s+(?:verification|security|login|sign-in|one-time|authentication|auth|confirmation|access)?\s*(?:code|passcode|otp|pin)\b/i
    );
    if (isYourMatch) return isYourMatch[1].trim();

    const yourBrandMatch = smsText.match(
      /\byour ([A-Za-z][A-Za-z0-9 &.'-]{1,24}?)\s+(?:verification|security|login|sign-in|one-time|authentication|auth|confirmation|access)?\s*(?:code|passcode|otp|pin)\b/i
    );
    if (yourBrandMatch) return yourBrandMatch[1].trim();

    if (/\bG-\d{6}\b/.test(smsText)) return 'Google';

    // Use contact if it's a readable name rather than a numeric short code or phone number
    if (/[a-zA-Z]{2,}/.test(contact) && !/google voice/i.test(contact)) {
      return contact;
    }
    return null;
  }

  private cleanSenderBrand(fromName: string, fromEmail: string): string {
    const cleaned = (fromName || '')
      .replace(/["'<>]/g, '')
      .replace(/\s*\(via .*\)$/i, '')
      .trim();
    if (cleaned) return cleaned;
    const domain = (fromEmail.split('@')[1] || fromEmail).split('.')[0];
    return domain ? domain.charAt(0).toUpperCase() + domain.slice(1) : 'Unknown';
  }
}
