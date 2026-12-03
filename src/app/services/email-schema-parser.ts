import {
  BillMetadata,
  EmailActionHint,
  EventMetadata,
  OrderMetadata,
  PromotionMetadata,
  TravelBookingKind,
  TravelBookingStatus,
  TravelMetadata,
} from '../models/mail.model';

export interface SchemaEntity {
  '@type': string;
  [key: string]: unknown;
}

export interface ParsedIcsEvent {
  summary?: string;
  startTime?: string;
  endTime?: string;
  location?: string;
  organizer?: string;
  status?: string;
  method?: string;
  url?: string;
}

export function sanitizeHttpUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore non-URL strings
  }
  return undefined;
}

function normalizeSchemaType(rawType: unknown): string {
  if (Array.isArray(rawType)) {
    return normalizeSchemaType(rawType[0]);
  }
  if (typeof rawType !== 'string') return '';
  const stripped = rawType
    .trim()
    .replace(/^https?:\/\/(?:www\.)?schema\.org\//i, '')
    .replace(/^schema:/i, '');
  return stripped;
}

function asString(val: unknown): string | undefined {
  if (typeof val === 'string') {
    const trimmed = val.trim();
    return trimmed || undefined;
  }
  if (typeof val === 'number' && !Number.isNaN(val)) {
    return String(val);
  }
  if (Array.isArray(val)) {
    return asString(val[0]);
  }
  if (val && typeof val === 'object') {
    const rec = val as Record<string, unknown>;
    return asString(rec['name']) || asString(rec['value']) || asString(rec['@value']);
  }
  return undefined;
}

function asRecord(val: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(val)) {
    return asRecord(val[0]);
  }
  if (val && typeof val === 'object') {
    return val as Record<string, unknown>;
  }
  return undefined;
}

function formatIsoOrDateString(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  // Format ISO-8601 timestamps cleanly; leave already human-readable strings as-is
  if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?/.test(trimmed)) {
    const hasTime = /T\d{2}:\d{2}/.test(trimmed);
    const parsed = new Date(trimmed);
    if (!Number.isNaN(parsed.getTime())) {
      try {
        return hasTime
          ? parsed.toLocaleString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              hour: 'numeric',
              minute: '2-digit',
            })
          : parsed.toLocaleDateString('en-US', {
              weekday: 'short',
              month: 'short',
              day: 'numeric',
              year: 'numeric',
              timeZone: 'UTC',
            });
      } catch {
        return trimmed;
      }
    }
  }
  return trimmed;
}

function formatAddress(val: unknown): string | undefined {
  if (typeof val === 'string') return val.trim() || undefined;
  const rec = asRecord(val);
  if (!rec) return undefined;
  const parts = [
    asString(rec['name']),
    asString(rec['streetAddress']),
    asString(rec['addressLocality']),
    asString(rec['addressRegion']),
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function flattenJsonLd(input: unknown, out: SchemaEntity[]): void {
  if (!input) return;
  if (Array.isArray(input)) {
    for (const item of input) {
      flattenJsonLd(item, out);
    }
    return;
  }
  if (typeof input !== 'object') return;
  const rec = input as Record<string, unknown>;
  if (Array.isArray(rec['@graph'])) {
    flattenJsonLd(rec['@graph'], out);
  }
  const type = normalizeSchemaType(rec['@type']);
  if (type) {
    out.push({ ...rec, '@type': type });
  }
}

function readMicrodataValue(el: Element): unknown {
  if (el.hasAttribute('itemscope')) {
    return parseMicrodataScope(el);
  }
  const tag = el.tagName.toUpperCase();
  if (tag === 'META') {
    return el.getAttribute('content')?.trim() || '';
  }
  if (tag === 'LINK' || tag === 'A' || tag === 'AREA') {
    return el.getAttribute('href')?.trim() || el.textContent?.trim() || '';
  }
  if (tag === 'IMG' || tag === 'AUDIO' || tag === 'VIDEO' || tag === 'SOURCE' || tag === 'IFRAME') {
    return el.getAttribute('src')?.trim() || '';
  }
  if (tag === 'TIME') {
    return el.getAttribute('datetime')?.trim() || el.textContent?.trim() || '';
  }
  if (tag === 'DATA' || tag === 'METER') {
    return el.getAttribute('value')?.trim() || el.textContent?.trim() || '';
  }
  return el.textContent?.replace(/\s+/g, ' ').trim() || '';
}

function parseMicrodataScope(scopeEl: Element): SchemaEntity {
  const entity: SchemaEntity = {
    '@type': normalizeSchemaType(scopeEl.getAttribute('itemtype') || ''),
  };

  const walkChildren = (parent: Element) => {
    for (const child of Array.from(parent.children)) {
      const propAttr = child.getAttribute('itemprop');
      if (propAttr) {
        const value = readMicrodataValue(child);
        for (const propName of propAttr.split(/\s+/).filter(Boolean)) {
          if (propName in entity) {
            const prev = entity[propName];
            entity[propName] = Array.isArray(prev) ? [...prev, value] : [prev, value];
          } else {
            entity[propName] = value;
          }
        }
      }
      // Do not descend into nested itemscope elements — they were parsed as their own object
      if (!child.hasAttribute('itemscope')) {
        walkChildren(child);
      }
    }
  };

  walkChildren(scopeEl);
  return entity;
}

/**
 * Extracts all Schema.org entities from an email's HTML body, supporting both
 * `<script type="application/ld+json">` (including `@graph`) and HTML Microdata
 * (`itemscope` / `itemtype` / `itemprop`).
 */
export function extractSchemaOrgEntities(html: string): SchemaEntity[] {
  if (!html) return [];
  const entities: SchemaEntity[] = [];

  // 1. JSON-LD blocks
  const jsonLdRegex =
    /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  while ((match = jsonLdRegex.exec(html)) !== null) {
    const rawJson = match[1]
      .replace(/^\s*<!--/, '')
      .replace(/-->\s*$/, '')
      .trim();
    if (!rawJson) continue;
    try {
      const parsed = JSON.parse(rawJson);
      flattenJsonLd(parsed, entities);
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }

  // 2. HTML Microdata (only parse DOM when itemtype is present for speed)
  if (/itemtype\s*=/i.test(html) && typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const scopes = Array.from(doc.querySelectorAll('[itemscope][itemtype]'));
      for (const scope of scopes) {
        // Only collect top-level microdata scopes (nested scopes are attached as properties)
        const parentScope = scope.parentElement?.closest('[itemscope]');
        if (parentScope && scope.hasAttribute('itemprop')) {
          continue;
        }
        const parsed = parseMicrodataScope(scope);
        if (parsed['@type']) {
          entities.push(parsed);
        }
      }
    } catch {
      // Ignore DOMParser failures
    }
  }

  return entities;
}

export function extractOrderSchema(html: string): Partial<OrderMetadata> | null {
  const entities = extractSchemaOrgEntities(html);
  const node = entities.find((e) =>
    /^(Order|ParcelDelivery)$/i.test(e['@type'])
  );
  if (!node) return null;

  const seller = asRecord(node['seller']) || asRecord(node['provider']) || asRecord(node['carrier']);
  const partOfOrder = asRecord(node['partOfOrder']);
  const acceptedOffer = asRecord(node['acceptedOffer']);
  const itemOffered = asRecord(acceptedOffer?.['itemOffered']);
  const itemShipped = asRecord(node['itemShipped']);
  const priceStr = asString(node['price']);

  return {
    merchant: asString(seller?.['name']) || asString(asRecord(partOfOrder?.['merchant'])?.['name']),
    orderNumber: asString(node['orderNumber']) || asString(partOfOrder?.['orderNumber']),
    trackingNumber: asString(node['trackingNumber']),
    trackingUrl: sanitizeHttpUrl(node['trackingUrl']),
    estimatedDelivery: formatIsoOrDateString(
      asString(node['expectedArrivalUntil']) || asString(node['expectedArrivalFrom'])
    ),
    totalAmount: priceStr
      ? priceStr.startsWith('$')
        ? priceStr
        : `$${priceStr}`
      : undefined,
    itemsSummary: asString(itemOffered?.['name']) || asString(itemShipped?.['name']),
  };
}

export function extractInvoiceSchema(html: string): Partial<BillMetadata> | null {
  const entities = extractSchemaOrgEntities(html);
  const node = entities.find((e) => /^Invoice$/i.test(e['@type']));
  if (!node) return null;

  const provider = asRecord(node['provider']) || asRecord(node['broker']);
  const totalDue = asRecord(node['totalPaymentDue']);
  const minDue = asRecord(node['minimumPaymentDue']);
  const rawPrice =
    asString(totalDue?.['price']) ||
    asString(totalDue?.['value']) ||
    asString(node['totalPaymentDue']);
  const numeric = rawPrice ? parseFloat(rawPrice.replace(/[^0-9.]/g, '')) || 0 : 0;
  const minPrice =
    asString(minDue?.['price']) ||
    asString(minDue?.['value']) ||
    asString(node['minimumPaymentDue']);
  const accountId = asString(node['accountId']);
  const paymentStatus = asString(node['paymentStatus']) || '';
  const dueDate = formatIsoOrDateString(asString(node['paymentDueDate']) || asString(node['paymentDue']));

  return {
    billerName: asString(provider?.['name']),
    billType: 'Invoice',
    accountLast4: accountId ? accountId.replace(/\D/g, '').slice(-4) || undefined : undefined,
    amountDue: rawPrice ? (rawPrice.startsWith('$') ? rawPrice : `$${numeric.toFixed(2)}`) : undefined,
    amountNumeric: numeric > 0 ? numeric : undefined,
    dueDate,
    minimumPayment: minPrice ? (minPrice.startsWith('$') ? minPrice : `$${minPrice}`) : undefined,
    status: /PaymentComplete/i.test(paymentStatus)
      ? 'Paid'
      : /PaymentPastDue/i.test(paymentStatus)
      ? 'Overdue'
      : /PaymentAutomaticallyApplied/i.test(paymentStatus)
      ? 'Autopay Scheduled'
      : undefined,
    payUrl: sanitizeHttpUrl(node['url']),
  };
}

export function extractEventSchema(html: string): Partial<EventMetadata> | null {
  const entities = extractSchemaOrgEntities(html);
  const node = entities.find((e) =>
    /^(Event|EventReservation|FoodEstablishmentReservation|MusicEvent|TheaterEvent|ScreeningEvent|SocialEvent|BusinessEvent)$/i.test(
      e['@type']
    )
  );
  if (!node) return null;

  const isDining = /^FoodEstablishmentReservation$/i.test(node['@type']);
  const resFor = asRecord(node['reservationFor']);
  const target = resFor || node;
  const locationRec = asRecord(target['location']) || asRecord(target['address']);
  const locAddress = formatAddress(locationRec?.['address'] || target['address']);
  const locName = asString(locationRec?.['name']) || asString(target['location']);
  const location =
    locName && locAddress && !locAddress.toLowerCase().includes(locName.toLowerCase())
      ? `${locName} — ${locAddress}`
      : locName || locAddress;

  const ticket = asRecord(node['reservedTicket']);
  const seat = asRecord(ticket?.['ticketedSeat']);
  const seatParts = [
    asString(seat?.['seatSection']) ? `Sec ${asString(seat?.['seatSection'])}` : undefined,
    asString(seat?.['seatRow']) ? `Row ${asString(seat?.['seatRow'])}` : undefined,
    asString(seat?.['seatNumber']) ? `Seat ${asString(seat?.['seatNumber'])}` : undefined,
  ].filter(Boolean);
  const seatInfo = seatParts.length > 0 ? seatParts.join(' · ') : undefined;

  const rawParty = asString(node['partySize']);
  const partySize = rawParty ? parseInt(rawParty, 10) || undefined : undefined;

  const resStatus = asString(node['reservationStatus']) || '';
  const rsvpStatus = /ReservationConfirmed/i.test(resStatus)
    ? 'Accepted'
    : /ReservationCancelled/i.test(resStatus)
    ? 'Declined'
    : undefined;

  const organizer =
    asString(asRecord(target['organizer'])?.['name']) ||
    asString(asRecord(node['provider'])?.['name']) ||
    (isDining ? asString(resFor?.['name']) : undefined);

  const eventTitle = isDining
    ? asString(resFor?.['name'])
      ? `Dinner at ${asString(resFor?.['name'])}`
      : undefined
    : asString(target['name']);

  return {
    eventTitle,
    organizer,
    startTime: formatIsoOrDateString(
      asString(node['startTime']) || asString(target['startDate']) || asString(node['startDate'])
    ),
    endTime: formatIsoOrDateString(asString(node['endTime']) || asString(target['endDate'])),
    location,
    meetingUrl: sanitizeHttpUrl(node['url'] || target['url']),
    seatInfo,
    partySize,
    reservationNumber: asString(node['reservationNumber']),
    rsvpStatus,
  };
}

export function extractTravelSchema(html: string): Partial<TravelMetadata> | null {
  const entities = extractSchemaOrgEntities(html);
  const node = entities.find((e) =>
    /^(FlightReservation|LodgingReservation|RentalCarReservation|TrainReservation|BusReservation)$/i.test(
      e['@type']
    )
  );
  if (!node) return null;

  const type = node['@type'];
  const resFor = asRecord(node['reservationFor']);
  const resStatus = asString(node['reservationStatus']) || '';
  const status: TravelBookingStatus = /Cancel/i.test(resStatus)
    ? 'Canceled'
    : 'Confirmed';
  const confirmationCode = asString(node['reservationNumber']);
  const checkinUrl = sanitizeHttpUrl(
    node['checkinUrl'] ||
      node['modifyReservationUrl'] ||
      node['url'] ||
      asRecord(node['potentialAction'])?.['target']
  );

  if (/^FlightReservation$/i.test(type)) {
    const airline = asRecord(resFor?.['airline']) || asRecord(node['provider']);
    const depAirport = asRecord(resFor?.['departureAirport']);
    const arrAirport = asRecord(resFor?.['arrivalAirport']);
    const iataAirline = asString(airline?.['iataCode']);
    const flightNum = asString(resFor?.['flightNumber']);
    const flightOrTrainNumber =
      iataAirline && flightNum && !flightNum.toUpperCase().startsWith(iataAirline.toUpperCase())
        ? `${iataAirline} ${flightNum}`
        : flightNum;

    const depCode = asString(depAirport?.['iataCode']) || asString(depAirport?.['name']);
    const arrCode = asString(arrAirport?.['iataCode']) || asString(arrAirport?.['name']);

    return {
      kind: 'Flight',
      provider: asString(airline?.['name']) || 'Airline',
      confirmationCode,
      origin: depCode,
      destination: arrCode,
      departureTime: formatIsoOrDateString(asString(resFor?.['departureTime'])),
      arrivalTime: formatIsoOrDateString(asString(resFor?.['arrivalTime'])),
      flightOrTrainNumber,
      seatOrRoom: asString(node['airplaneSeat'])
        ? `Seat ${asString(node['airplaneSeat'])}`
        : undefined,
      boardingGroup: asString(node['boardingGroup']),
      checkinUrl,
      status,
    };
  }

  if (/^LodgingReservation$/i.test(type)) {
    const hotelName = asString(resFor?.['name']) || asString(asRecord(node['provider'])?.['name']);
    const address = formatAddress(resFor?.['address']);
    return {
      kind: 'Hotel',
      provider: hotelName || 'Hotel',
      confirmationCode,
      destination: address || hotelName,
      departureTime: formatIsoOrDateString(asString(node['checkinTime']) || asString(node['checkinDate'])),
      arrivalTime: formatIsoOrDateString(asString(node['checkoutTime']) || asString(node['checkoutDate'])),
      seatOrRoom: asString(node['lodgingUnitDescription']) || asString(node['lodgingUnitType']),
      checkinUrl,
      status,
    };
  }

  if (/^RentalCarReservation$/i.test(type)) {
    const provider =
      asString(asRecord(node['provider'])?.['name']) ||
      asString(asRecord(resFor?.['brand'])?.['name']) ||
      'Car Rental';
    const pickup = asRecord(node['pickupLocation']);
    const dropoff = asRecord(node['dropoffLocation']);
    return {
      kind: 'Car Rental',
      provider,
      confirmationCode,
      origin: asString(pickup?.['name']) || formatAddress(pickup?.['address']),
      destination: asString(dropoff?.['name']) || formatAddress(dropoff?.['address']),
      departureTime: formatIsoOrDateString(asString(node['pickupTime'])),
      arrivalTime: formatIsoOrDateString(asString(node['dropoffTime'])),
      seatOrRoom: asString(resFor?.['name']) || asString(resFor?.['model']),
      checkinUrl,
      status,
    };
  }

  const kind: TravelBookingKind = /^BusReservation$/i.test(type) ? 'Bus' : 'Train';
  const depStation = asRecord(resFor?.['departureStation']) || asRecord(resFor?.['departureBusStop']);
  const arrStation = asRecord(resFor?.['arrivalStation']) || asRecord(resFor?.['arrivalBusStop']);
  const seat = asRecord(asRecord(node['reservedTicket'])?.['ticketedSeat']);
  return {
    kind,
    provider:
      asString(asRecord(resFor?.['provider'])?.['name']) ||
      asString(asRecord(node['provider'])?.['name']) ||
      kind,
    confirmationCode,
    origin: asString(depStation?.['name']),
    destination: asString(arrStation?.['name']),
    departureTime: formatIsoOrDateString(asString(resFor?.['departureTime'])),
    arrivalTime: formatIsoOrDateString(asString(resFor?.['arrivalTime'])),
    flightOrTrainNumber: asString(resFor?.['trainNumber']) || asString(resFor?.['busNumber']),
    seatOrRoom: asString(seat?.['seatNumber']) ? `Seat ${asString(seat?.['seatNumber'])}` : undefined,
    checkinUrl,
    status,
  };
}

export function extractDiscountOfferSchema(html: string): Partial<PromotionMetadata> | null {
  const entities = extractSchemaOrgEntities(html);
  const offer = entities.find((e) => /^DiscountOffer$/i.test(e['@type']));
  const card = entities.find((e) => /^PromotionCard$/i.test(e['@type']));
  if (!offer && !card) return null;

  const expiresRaw = asString(offer?.['availabilityEnds']);
  const expiresFormatted = formatIsoOrDateString(expiresRaw);

  return {
    offerHighlight: asString(offer?.['description'])?.toUpperCase() || asString(card?.['headline']),
    promoCode: asString(offer?.['discountCode'])?.toUpperCase(),
    expiresNote: expiresFormatted ? `Ends ${expiresFormatted}` : undefined,
    shopUrl: sanitizeHttpUrl(card?.['url'] || offer?.['url']),
  };
}

export function extractEmailActionSchema(html: string): EmailActionHint | null {
  const entities = extractSchemaOrgEntities(html);
  for (const entity of entities) {
    const potential = entity['potentialAction'];
    const actions = Array.isArray(potential) ? potential : potential ? [potential] : [];
    for (const rawAct of actions) {
      const act = asRecord(rawAct);
      if (!act) continue;
      const actType = normalizeSchemaType(act['@type']);
      if (
        actType !== 'ViewAction' &&
        actType !== 'ConfirmAction' &&
        actType !== 'RsvpAction' &&
        actType !== 'SaveAction'
      ) {
        continue;
      }
      const targetRec = asRecord(act['target']);
      const url = sanitizeHttpUrl(
        act['url'] ||
          (typeof act['target'] === 'string' ? act['target'] : undefined) ||
          targetRec?.['urlTemplate'] ||
          targetRec?.['url']
      );
      if (!url) continue;
      const label =
        asString(act['name']) ||
        (actType === 'ConfirmAction'
          ? 'Confirm'
          : actType === 'RsvpAction'
          ? 'RSVP'
          : actType === 'SaveAction'
          ? 'Save'
          : 'Open Action');
      return {
        label,
        url,
        actionType: actType,
      };
    }
  }
  return null;
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, ' ')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\')
    .trim();
}

function formatIcsTimestamp(raw: string): string {
  const clean = raw.trim();
  const dtMatch = clean.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?/);
  if (!dtMatch) return clean;
  const [, y, m, d, hh, mm, ss, z] = dtMatch;
  if (hh && mm) {
    const iso = `${y}-${m}-${d}T${hh}:${mm}:${ss || '00'}${z || ''}`;
    return formatIsoOrDateString(iso) || clean;
  }
  return formatIsoOrDateString(`${y}-${m}-${d}`) || clean;
}

/**
 * Parses an RFC 5545 iCalendar payload (`text/calendar` MIME part or inline VCALENDAR)
 * into structured event metadata.
 */
export function parseIcsCalendar(icsText: string): ParsedIcsEvent | null {
  if (!icsText || !/BEGIN:VCALENDAR/i.test(icsText)) {
    return null;
  }

  // RFC 5545 line unfolding: CRLF/LF followed by single space or horizontal tab
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  let inEvent = false;
  const result: ParsedIcsEvent = {};

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^BEGIN:VEVENT$/i.test(trimmed)) {
      inEvent = true;
      continue;
    }
    if (/^END:VEVENT$/i.test(trimmed)) {
      inEvent = false;
      continue;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx === -1) continue;
    const keyPart = trimmed.slice(0, colonIdx);
    const valPart = trimmed.slice(colonIdx + 1).trim();
    const [rawProp, ...paramParts] = keyPart.split(';');
    const prop = rawProp.toUpperCase();

    if (!inEvent && prop === 'METHOD') {
      result.method = valPart.toUpperCase();
      continue;
    }

    if (!inEvent) continue;

    switch (prop) {
      case 'SUMMARY':
        result.summary = unescapeIcsText(valPart);
        break;
      case 'DTSTART':
        result.startTime = formatIcsTimestamp(valPart);
        break;
      case 'DTEND':
        result.endTime = formatIcsTimestamp(valPart);
        break;
      case 'LOCATION':
        result.location = unescapeIcsText(valPart);
        break;
      case 'STATUS':
        result.status = valPart.toUpperCase();
        break;
      case 'URL':
        result.url = sanitizeHttpUrl(valPart);
        break;
      case 'ORGANIZER': {
        const cnParam = paramParts.find((p) => /^CN=/i.test(p));
        if (cnParam) {
          result.organizer = cnParam
            .replace(/^CN=/i, '')
            .replace(/^["']|["']$/g, '')
            .trim();
        } else {
          result.organizer = valPart.replace(/^mailto:/i, '').trim();
        }
        break;
      }
    }
  }

  return result.summary || result.startTime || result.location ? result : null;
}
