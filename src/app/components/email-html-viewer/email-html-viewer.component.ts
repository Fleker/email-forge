import {
  Component,
  computed,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import { CommonModule } from '@angular/common';
import { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import { MatButtonModule } from '@angular/material/button';
import { MatIconModule } from '@angular/material/icon';
import { RawEmailMessage } from '../../models/mail.model';
import { GmailApiService } from '../../services/gmail-api.service';

const BLOCKED_TAGS = new Set([
  'script',
  'noscript',
  'iframe',
  'object',
  'embed',
  'applet',
  'base',
  'form',
]);

const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'poster']);

export function hasVisibleHtmlContent(rawHtml: string): boolean {
  if (!rawHtml || !rawHtml.trim()) return false;
  if (typeof DOMParser === 'undefined') {
    return rawHtml.replace(/<script[\s\S]*?<\/script>/gi, '').trim().length > 0;
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');
  doc.querySelectorAll('script, style, noscript, meta, link, title').forEach((el) =>
    el.remove()
  );
  const hasText = (doc.body?.textContent || '').trim().length > 0;
  const hasMedia = Boolean(doc.body?.querySelector('img, svg, table, hr'));
  return hasText || hasMedia;
}

export function sanitizeEmailHtml(rawHtml: string): string {
  if (!rawHtml || !rawHtml.trim()) return '';

  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, 'text/html');

  // Remove executable or dangerous tags
  for (const tag of BLOCKED_TAGS) {
    doc.querySelectorAll(tag).forEach((el) => el.remove());
  }

  // Remove meta refresh tags
  doc.querySelectorAll('meta').forEach((meta) => {
    const httpEquiv = (meta.getAttribute('http-equiv') || '').toLowerCase();
    if (httpEquiv === 'refresh') {
      meta.remove();
    }
  });

  // Sanitize style blocks against remote @import or legacy expression()
  const collectedStyles: string[] = [];
  doc.querySelectorAll('style').forEach((styleEl) => {
    const css = (styleEl.textContent || '')
      .replace(/@import\b[^;]*;?/gi, '')
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/javascript\s*:/gi, '');
    if (css.trim()) {
      collectedStyles.push(css);
    }
    styleEl.remove();
  });

  // Walk all body elements to strip inline event handlers & unsafe URLs
  const allElements = doc.body ? Array.from(doc.body.querySelectorAll('*')) : [];
  for (const el of allElements) {
    const attrs = Array.from(el.attributes);
    for (const attr of attrs) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();

      if (name.startsWith('on') || name === 'srcdoc' || name === 'formaction') {
        el.removeAttribute(attr.name);
        continue;
      }

      if (URL_ATTRS.has(name)) {
        const lowerVal = val.replace(/\s+/g, '').toLowerCase();
        const isSafe =
          lowerVal.startsWith('https://') ||
          lowerVal.startsWith('http://') ||
          lowerVal.startsWith('mailto:') ||
          lowerVal.startsWith('tel:') ||
          lowerVal.startsWith('#') ||
          lowerVal.startsWith('cid:') ||
          lowerVal.startsWith('data:image/');
        if (!isSafe && lowerVal !== '') {
          el.removeAttribute(attr.name);
        }
      }

      if (name === 'style' && /javascript\s*:|expression\s*\(/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }

    if (el.tagName.toLowerCase() === 'a') {
      el.setAttribute('target', '_blank');
      el.setAttribute('rel', 'noopener noreferrer');
    }

    if (el.tagName.toLowerCase() === 'img') {
      el.setAttribute('referrerpolicy', 'no-referrer');
    }
  }

  const bodyContent = doc.body ? doc.body.innerHTML : '';
  const extraStyles = collectedStyles.join('\n');

  return `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src https: http: data: blob:; style-src 'unsafe-inline'; font-src https: data:;">
  <style>
    html, body {
      margin: 0;
      padding: 4px 2px;
      font-family: Inter, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
      font-size: 14.5px;
      line-height: 1.65;
      color: #1e293b;
      background: #ffffff;
      overflow-wrap: anywhere;
    }
    img {
      max-width: 100%;
      height: auto;
    }
    table {
      max-width: 100%;
    }
    pre {
      white-space: pre-wrap;
      overflow-x: auto;
    }
    a {
      color: #2563eb;
    }
  </style>
  ${extraStyles ? `<style>${extraStyles}</style>` : ''}
</head>
<body>${bodyContent}</body>
</html>`;
}

@Component({
  selector: 'app-email-html-viewer',
  standalone: true,
  imports: [CommonModule, MatButtonModule, MatIconModule],
  template: `
    <div class="email-viewer-shell">
      @if (hasRichHtml() && email().bodyText) {
        <div class="viewer-mode-bar">
          <button
            type="button"
            class="mode-pill"
            [class.active]="effectiveMode() === 'html'"
            (click)="preferredMode.set('html')"
          >
            <mat-icon>web</mat-icon>
            HTML & Images
          </button>
          <button
            type="button"
            class="mode-pill"
            [class.active]="effectiveMode() === 'text'"
            (click)="preferredMode.set('text')"
          >
            <mat-icon>notes</mat-icon>
            Plain Text
          </button>
        </div>
      }

      @if (effectiveMode() === 'html' && safeSrcDoc(); as srcDoc) {
        <iframe
          class="email-html-frame"
          [attr.title]="'Email content: ' + email().subject"
          [srcdoc]="srcDoc"
          sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
          referrerpolicy="no-referrer"
          [style.height.px]="frameHeight()"
          (load)="onFrameLoad($event)"
        ></iframe>
      } @else {
        <div class="plain-text-body">
          @for (para of plainParagraphs(); track $index) {
            <p>{{ para }}</p>
          }
        </div>
      }
    </div>
  `,
  styleUrl: './email-html-viewer.component.scss',
})
export class EmailHtmlViewerComponent {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly gmailService = inject(GmailApiService);

  readonly email = input.required<RawEmailMessage>();
  readonly preferredMode = signal<'html' | 'text'>('html');
  readonly frameHeight = signal<number>(180);

  readonly hasRichHtml = computed(() =>
    hasVisibleHtmlContent(this.email().bodyHtml)
  );

  readonly effectiveMode = computed<'html' | 'text'>(() => {
    if (!this.hasRichHtml()) return 'text';
    return this.preferredMode();
  });

  readonly sanitizedHtmlString = computed(() => {
    const html = this.email().bodyHtml;
    if (!this.hasRichHtml()) return '';
    return sanitizeEmailHtml(html);
  });

  readonly safeSrcDoc = computed<SafeHtml | null>(() => {
    const doc = this.sanitizedHtmlString();
    if (!doc) return null;
    return this.sanitizer.bypassSecurityTrustHtml(doc);
  });

  readonly plainParagraphs = computed<string[]>(() => {
    const raw = this.email().bodyText || this.email().snippet || '';
    return raw.split(/\n{2,}/).filter((p) => p.trim().length > 0);
  });

  constructor() {
    effect(() => {
      const msg = this.email();
      const hasUnresolvedCid = Boolean(
        msg.inlineImages?.some((img) => img.attachmentId && !img.dataUrl)
      );
      if (hasUnresolvedCid) {
        this.gmailService.resolveInlineImages(msg.id);
      }
    });
  }

  onFrameLoad(event: Event): void {
    const iframe = event.target as HTMLIFrameElement | null;
    if (!iframe) return;
    this.measureFrame(iframe);
  }

  private measureFrame(iframe: HTMLIFrameElement): void {
    try {
      const doc = iframe.contentDocument;
      if (!doc) return;

      const updateHeight = () => {
        const bodyH = doc.body?.scrollHeight || 0;
        const rootH = doc.documentElement?.scrollHeight || 0;
        const measured = Math.max(bodyH, rootH, 80);
        this.frameHeight.set(Math.min(measured + 20, 4000));
      };

      updateHeight();

      // Re-measure once images finish loading inside the iframe
      const images = Array.from(doc.querySelectorAll('img'));
      for (const img of images) {
        if (!img.complete) {
          img.addEventListener('load', updateHeight, { once: true });
          img.addEventListener('error', updateHeight, { once: true });
        }
      }
    } catch {
      this.frameHeight.set(360);
    }
  }
}
