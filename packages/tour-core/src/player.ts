import { driver } from 'driver.js';
import type { DriveStep } from 'driver.js';
import type { Tour, Step, ThemeOverrides } from './schema.js';
import { resolveAnchor, type AnchorMetaMap } from './resolver.js';
import { decodeLocator, resolveLocator, resolveXPath, waitForLocator, type TourLocator } from './locator.js';
import { showInteractiveStep, teardownInteractiveOverlay, repointInteractiveOverlay } from './interactive.js';
import { emit } from './telemetry.js';

// Resolve a step's target RIGHT NOW without emitting telemetry — used to check if
// it's already rendered (so we can show instantly instead of waiting).
function resolveNow(anchorId: string): Element | null {
  const loc = decodeLocator(anchorId);
  if (loc) return resolveLocator(loc).el;
  try {
    return document.querySelector(`[data-tour="${CSS.escape(anchorId)}"]`);
  } catch {
    return null;
  }
}

// When a target isn't rendered yet (its section is still loading), walk UP its
// xpath to the nearest ancestor that IS present — so the tour can point at that
// section ("data is coming here") and snap to the exact element once it loads.
function nearestRenderedAncestor(xpath: string): Element | null {
  let parts = xpath.split('/');
  for (let i = 0; i < 6 && parts.length > 1; i++) {
    parts = parts.slice(0, -1);
    const candidate = parts.join('/');
    if (!candidate || candidate === '/' || candidate === '//') break;
    const el = resolveXPath(candidate);
    if (el) {
      const tag = el.tagName.toLowerCase();
      return tag === 'body' || tag === 'html' ? null : el; // too broad to be a "section"
    }
  }
  return null;
}

// An element can be in the DOM but not yet "laid out": zero-size box, display:none,
// visibility:hidden, or mid-load/animation. Showing a step on it would place the
// spotlight/tooltip at the top-left corner (rect is {0,0,0,0}), so we must wait.
function isLaidOut(el: Element): boolean {
  const r = el.getBoundingClientRect();
  if (r.width <= 1 || r.height <= 1) return false;
  const cs = window.getComputedStyle(el as HTMLElement);
  return cs.visibility !== 'hidden' && cs.display !== 'none';
}

// Resolve once the element actually has a visible box (or time out). Uses a
// ResizeObserver for instant reaction plus a slow interval as a backstop (a
// display:none → block flip doesn't always fire ResizeObserver).
function waitForVisible(el: Element, timeoutMs: number): Promise<boolean> {
  if (isLaidOut(el)) return Promise.resolve(true);
  return new Promise<boolean>(resolve => {
    let done = false;
    let ro: ResizeObserver | null = null;
    const tick = () => { if (isLaidOut(el)) finish(true); };
    const iv = setInterval(tick, 100);
    const to = setTimeout(() => finish(false), timeoutMs);
    function finish(v: boolean): void {
      if (done) return;
      done = true;
      try { ro?.disconnect(); } catch { /* ignore */ }
      clearInterval(iv);
      clearTimeout(to);
      resolve(v);
    }
    try { ro = new ResizeObserver(tick); ro.observe(el); } catch { /* ignore */ }
    tick();
  });
}

export interface PlayerOptions {
  tour: Tour;
  anchorMeta?: AnchorMetaMap;
  theme?: ThemeOverrides;
  onComplete?: () => void;
  onSkip?: (stepIndex: number) => void;
  /** Fired with the 0-based index of each step as it's shown. */
  onStepChange?: (stepIndex: number) => void;
  /** No step could be shown (all anchored targets missing). The caller should
   *  NOT mark the tour seen so it can show once the UI is fixed. */
  onUnavailable?: (missingAnchors: string[]) => void;
  navigate?: (route: string) => void | Promise<void>;
  waitForElement?: (selector: string, timeoutMs?: number) => Promise<Element | null>;
  /** Restore the app mode/context the tour was recorded in (e.g. experience) BEFORE
   *  it plays. The host owns the semantics; the library just passes tour.context.
   *  Should be idempotent and may return a Promise (e.g. to await a transition). */
  applyContext?: (context: Record<string, unknown>) => void | Promise<void>;
  /** True while the app is still loading data (e.g. requests in flight). A step
   *  whose target is not on the page yet keeps waiting while this is true, up to
   *  MAX_WAIT_MS, instead of falling back early. */
  isBusy?: () => boolean;
}

// How long a step waits for its target: longer right after a page change.
const WAIT_MS = 3000;
const WAIT_AFTER_NAV_MS = 6000;
const MAX_WAIT_MS = 15000;
// A fallback card keeps watching this long for its target, and moves onto it.
const LATE_TARGET_MS = 15000;

// Things the app opens (menus, dialogs, listboxes, popovers). Used to know what a
// prepare click opened, so it can be closed again when the tour moves past it.
const POPUP_SELECTOR =
  '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[aria-modal="true"],[data-radix-popper-content-wrapper]';

// driver.js marks the element it highlights as expanded; that says nothing about the app.
function isExpanded(el: Element): boolean {
  return el.getAttribute('aria-expanded') === 'true' && el.getAttribute('aria-controls') !== 'driver-popover-content';
}

// On screen for real: not hidden away (aria-hidden, invisible, faded out) by the app.
function isShown(el: Element): boolean {
  if (el.closest('[aria-hidden="true"],[inert]')) return false;
  const r = el.getBoundingClientRect();
  if (r.width <= 1 || r.height <= 1) return false;
  for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
    const cs = window.getComputedStyle(n);
    if (cs.visibility === 'hidden' || cs.display === 'none' || cs.opacity === '0') return false;
  }
  return true;
}

function isTourNode(el: Element): boolean {
  return !!el.closest('.driver-popover, [data-tour-interactive]');
}

function openPopups(): Element[] {
  return Array.from(document.querySelectorAll(POPUP_SELECTOR)).filter(el => !isTourNode(el) && isShown(el));
}

// A route as the tour knows it (`$name` for any one segment) against a pathname.
function routeMatches(route: string, pathname: string): boolean {
  const want = route.split('?')[0]!.split('/').filter(Boolean);
  const have = pathname.split('/').filter(Boolean);
  return want.length === have.length && want.every((w, k) => w.startsWith('$') || w === have[k]);
}

// Shown when the person leaves the page a step is on: go back to it, or end.
function showAwayChip(onResume: () => void, onEnd: () => void): () => void {
  const chip = document.createElement('div');
  chip.setAttribute('data-tour-interactive', '');
  chip.setAttribute('role', 'dialog');
  chip.setAttribute('aria-label', 'Tour paused');
  Object.assign(chip.style, {
    position: 'fixed', left: '50%', bottom: '24px', transform: 'translateX(-50%)', zIndex: '100001',
    display: 'flex', alignItems: 'center', gap: '12px', padding: '10px 14px',
    background: 'var(--tour-bg, #ffffff)', color: 'var(--tour-text, #0f172a)',
    border: '1px solid var(--tour-border, rgba(15,23,42,0.08))', borderRadius: 'var(--tour-radius, 14px)',
    boxShadow: 'var(--tour-shadow, 0 16px 40px rgba(2,6,23,0.28))',
    fontFamily: 'var(--tour-font, system-ui, sans-serif)', fontSize: '13px',
  } as Partial<CSSStyleDeclaration>);
  const text = document.createElement('span');
  text.textContent = 'The tour is paused here.';
  const resume = document.createElement('button');
  resume.type = 'button';
  resume.textContent = 'Back to the tour';
  Object.assign(resume.style, {
    font: 'inherit', fontSize: '12px', fontWeight: '600', cursor: 'pointer', padding: '6px 12px',
    borderRadius: 'calc(var(--tour-radius, 14px) * 0.5)', border: '1px solid var(--tour-next-bg, #ffffff)',
    background: 'var(--tour-next-bg, #ffffff)', color: 'var(--tour-next-text, #0f172a)',
  } as Partial<CSSStyleDeclaration>);
  const end = document.createElement('button');
  end.type = 'button';
  end.textContent = 'End tour';
  Object.assign(end.style, {
    font: 'inherit', fontSize: '12px', cursor: 'pointer', border: 'none', background: 'transparent',
    color: 'var(--tour-muted, #64748b)', textDecoration: 'underline',
  } as Partial<CSSStyleDeclaration>);
  resume.onclick = onResume;
  end.onclick = onEnd;
  chip.append(text, resume, end);
  document.body.appendChild(chip);
  return () => chip.remove();
}

function reducedMotion(): boolean {
  try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

// The target once it is on the page with a real box, or null when the wait runs
// out. The wait extends while the host says it is busy, up to MAX_WAIT_MS.
async function waitForTarget(
  find: () => Element | null,
  baseMs: number,
  isBusy: (() => boolean) | undefined,
  stopped: () => boolean,
): Promise<Element | null> {
  const start = Date.now();
  for (;;) {
    const el = find();
    if (el && isLaidOut(el)) return el;
    if (stopped()) return null;
    const waited = Date.now() - start;
    if (waited >= MAX_WAIT_MS) return null;
    if (waited >= baseMs && !isBusy?.()) return null;
    await waitMs(100);
  }
}

/** What a prepare click opened: the opener, and the popup it brought up (if any). */
interface Opened {
  anchorId: string;
  opener: Element;
  container: Element | null;
}

function waitMs(ms: number): Promise<void> {
  return new Promise(r => setTimeout(r, ms));
}

async function runPrepare(
  step: Step,
  anchorMeta: AnchorMetaMap,
  waitForElement: PlayerOptions['waitForElement'],
  opened: Opened[],
  stopped: () => boolean,
): Promise<void> {
  if (!step.prepare?.length) return;

  for (const action of step.prepare) {
    if (stopped()) return;
    if (action.action === 'navigate') {
      // Navigation is handled centrally (ensureRoute) so Back can also return to
      // the right page; skip it here to avoid a redundant double-navigate.
      continue;
    } else if (action.action === 'click') {
      const find = () => resolveNow(action.anchorId) ?? resolveAnchor(action.anchorId, anchorMeta);
      const el = await waitForTarget(find, WAIT_MS, undefined, stopped);
      if (!el) continue;
      // Already open (by an earlier step or by the person): clicking would close it.
      const known = opened.find(o => o.anchorId === action.anchorId && o.opener.isConnected);
      if (isExpanded(el) || (known && (known.container?.isConnected ?? false))) continue;
      const before = new Set(openPopups());
      (el as HTMLElement).click();
      await waitMs(150);
      const container =
        openPopups().find(p => !before.has(p)) ??
        (el.getAttribute('aria-controls') ? document.getElementById(el.getAttribute('aria-controls')!) : null);
      opened.push({ anchorId: action.anchorId, opener: el, container });
    } else if (action.action === 'wait') {
      if (action.anchorId && waitForElement) {
        const selector = `[data-tour="${CSS.escape(action.anchorId)}"]`;
        await waitForElement(selector, action.timeoutMs);
      } else {
        await waitMs(action.timeoutMs ?? 300);
      }
    }
  }
}

// Close what the tour opened that the next target is not inside, innermost first.
// With no target (the tour ends) everything it opened is closed. A popup the tour
// cannot identify is left alone.
function closeOpened(opened: Opened[], target: Element | null): void {
  const keepInside: Element[] = target ? [target] : [];
  for (let k = opened.length - 1; k >= 0; k--) {
    const o = opened[k]!;
    const live = o.container?.isConnected ?? false;
    const holds = live && keepInside.some(t => o.container!.contains(t) || o.opener.contains(t));
    if (holds) {
      keepInside.push(o.opener);
      continue;
    }
    if (live) {
      if (isExpanded(o.opener)) (o.opener as HTMLElement).click();
      else {
        const at = (document.activeElement as HTMLElement | null) ?? document.body;
        at.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      }
    }
    opened.splice(k, 1);
  }
}

// The full polished stylesheet is static and driven by CSS variables with good
// defaults; a tour/provider theme only overrides the variables it sets. This is
// injected once (idempotent) so even an un-themed tour looks modern out of the box.
// Note: backdrop-filter: blur() is intentionally excluded — it blurs the cutout too.
const TOUR_STYLESHEET = `
.driver-popover {
  background: var(--tour-bg, #ffffff);
  color: var(--tour-text, #0f172a);
  font-family: var(--tour-font, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
  border-radius: var(--tour-radius, 14px);
  border: 1px solid var(--tour-border, rgba(15,23,42,0.08));
  box-shadow: var(--tour-shadow, 0 16px 40px rgba(2,6,23,0.28), 0 2px 8px rgba(2,6,23,0.12));
  padding: 18px 18px 14px;
  max-width: 340px;
  animation: tour-pop-in 0.24s cubic-bezier(0.16, 1, 0.3, 1) both;
}
.driver-popover-title {
  font-size: 15px; font-weight: 650; line-height: 1.35;
  color: var(--tour-text, #0f172a); margin: 0 0 6px;
  padding-right: 56px; /* clear the top-right counter + close icon */
}
.driver-popover-description {
  font-size: 13px; line-height: 1.55;
  color: var(--tour-muted, #64748b); margin: 0;
}
/* Fallback / slide image: skeleton reserves space + shimmers until the image
   decodes; the image fades in on load (onPopoverRender toggles .is-loaded). */
.driver-popover .tour-img-wrap {
  position: relative; width: 100%; min-height: 140px; max-height: 320px;
  margin: 0 0 10px; border-radius: 8px; overflow: hidden;
}
.driver-popover .tour-img-skel {
  position: absolute; inset: 0;
  background: linear-gradient(100deg, rgba(148,163,184,0.12) 30%, rgba(148,163,184,0.28) 50%, rgba(148,163,184,0.12) 70%);
  background-size: 200% 100%; animation: tour-img-shimmer 1.2s ease-in-out infinite;
}
.driver-popover .tour-img {
  display: block; width: 100%; max-height: 320px; object-fit: contain;
  border-radius: 8px; opacity: 0; transition: opacity 0.2s ease;
}
.driver-popover .tour-img-wrap.is-loaded { min-height: 0; }
.driver-popover .tour-img-wrap.is-loaded .tour-img-skel { display: none; }
.driver-popover .tour-img-wrap.is-loaded .tour-img { opacity: 1; }
@keyframes tour-img-shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
/* Counter + ✕ on the SAME top line (small + quiet). The .driver-popover prefix
   raises specificity so these beat driver.js's own (later-injected) defaults. */
.driver-popover .driver-popover-close-btn {
  top: 14px; right: 7px; padding: 0;
  color: var(--tour-muted, #94a3b8); transition: color 0.15s ease;
}
.driver-popover .driver-popover-close-btn:hover { color: var(--tour-text, #0f172a); }
.driver-popover .driver-popover-progress-text {
  position: absolute; top: 20px; right: 42px; margin: 0;
  font-size: 10px; font-weight: 600; letter-spacing: 0.06em; text-transform: uppercase;
  color: var(--tour-muted, #94a3b8);
}
.driver-popover .driver-popover-footer { margin-top: 18px; gap: 4px; }
.driver-popover .driver-popover-footer button {
  font-family: inherit; font-size: 11.5px; font-weight: 600; line-height: 1.35;
  border-radius: calc(var(--tour-radius, 14px) * 0.5);
  cursor: pointer; text-shadow: none;
  transition: background 0.15s ease, filter 0.15s ease, transform 0.06s ease;
}
.driver-popover .driver-popover-footer button:active { transform: translateY(0.5px); }
.driver-popover .driver-popover-footer button:focus-visible {
  outline: 2px solid var(--tour-primary, #6366f1); outline-offset: 2px;
}
/* Next — light/white surface button (stands out on the dark popover; no shift on hover). */
.driver-popover .driver-popover-next-btn, .driver-popover .driver-popover-done-btn {
  background: var(--tour-next-bg, #ffffff); color: var(--tour-next-text, #0f172a);
  border: 1px solid var(--tour-next-bg, #ffffff);
  padding: 6px 12px;
  max-width: 190px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
}
.driver-popover .driver-popover-next-btn:hover, .driver-popover .driver-popover-done-btn:hover {
  background: var(--tour-next-bg, #ffffff); color: var(--tour-next-text, #0f172a); filter: none;
}
/* Back — ghost: no fill, no border. */
.driver-popover .driver-popover-prev-btn {
  background: transparent; border: 1px solid transparent; color: var(--tour-muted, #64748b); padding: 6px 10px;
}
.driver-popover .driver-popover-prev-btn:hover { background: transparent; color: var(--tour-text, #0f172a); }
/* Skip tour — quiet text link, bottom-left, no fill. */
.driver-popover .driver-popover-skip-btn {
  margin-right: auto; background: transparent; border: none; cursor: pointer;
  color: var(--tour-muted, #94a3b8); font: inherit; font-size: 11.5px; font-weight: 500;
  padding: 6px 2px; text-decoration: underline; text-underline-offset: 2px;
}
.driver-popover .driver-popover-skip-btn:hover { background: transparent; color: var(--tour-text, #0f172a); }
.driver-popover-arrow-side-left.driver-popover-arrow { border-left-color: var(--tour-bg, #ffffff); }
.driver-popover-arrow-side-right.driver-popover-arrow { border-right-color: var(--tour-bg, #ffffff); }
.driver-popover-arrow-side-top.driver-popover-arrow { border-top-color: var(--tour-bg, #ffffff); }
.driver-popover-arrow-side-bottom.driver-popover-arrow { border-bottom-color: var(--tour-bg, #ffffff); }
/* Centered cards (floating "slides" + fallbacks) have no target: driver highlights
   a center "dummy" element with side "over" and still emits an arrow (arrow-none is
   only added when NO side fits). driver.css has no rule for arrow-side-over, so that
   stray triangle shows and reads as if the card is anchored to the previous element.
   Hide it so a targetless card is a clean, anchorless modal. */
.driver-popover-arrow-side-over.driver-popover-arrow { display: none !important; }
@keyframes tour-pop-in { from { opacity: 0; transform: translateY(6px) scale(0.98); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .driver-popover { animation: none; } .driver-popover .tour-img-skel { animation: none; } }
`;

function injectThemeStyle(theme: ThemeOverrides): void {
  let el = document.getElementById('__tour-theme__');
  if (!el) {
    el = document.createElement('style');
    el.id = '__tour-theme__';
    document.head.appendChild(el);
  }

  // Only the variables the theme overrides are emitted; everything else uses the
  // built-in defaults baked into TOUR_STYLESHEET via var() fallbacks.
  const vars: string[] = [];
  if (theme.popoverBg) vars.push(`--tour-bg:${theme.popoverBg}`);
  if (theme.textColor) vars.push(`--tour-text:${theme.textColor}`);
  if (theme.mutedColor) vars.push(`--tour-muted:${theme.mutedColor}`);
  if (theme.primaryColor) vars.push(`--tour-primary:${theme.primaryColor}`);
  if (theme.primaryTextColor) vars.push(`--tour-primary-text:${theme.primaryTextColor}`);
  if (theme.borderRadius) vars.push(`--tour-radius:${theme.borderRadius}`);
  if (theme.fontFamily) vars.push(`--tour-font:${theme.fontFamily}`);
  if (theme.shadow) vars.push(`--tour-shadow:${theme.shadow}`);

  el.textContent = `${vars.length ? `:root{${vars.join(';')}}` : ''}\n${TOUR_STYLESHEET}`;
}

// ─── Step rendering ─────────────────────────────────────────────────────────
// One driver.js instance is reused for the whole tour (see playTour). Calling
// highlight() on the same instance per step makes driver.js *animate* the
// spotlight sliding/scrolling from one element to the next, instead of the
// overlay vanishing and rebuilding (which a new instance per step would cause).

type StepAction = 'next' | 'prev' | 'skip' | 'reshow' | 'away';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

// driver.js renders popover.description via innerHTML, so we compose safe HTML:
// the (escaped) body text, optionally preceded by an image. The image is shown
// only on centered cards (floating/modal "slides" and fallbacks), not squeezed
// into an anchored popover beside a small element.
// Keep a button label readable — long step titles get truncated in "Next: …".
function truncate(s: string, max = 28): string {
  return s.length > max ? s.slice(0, max - 1).trimEnd() + '…' : s;
}

function buildPopover(
  step: Step,
  stepNumber: number,
  totalVisible: number,
  isLast: boolean,
  opts: { centered?: boolean; fallback?: boolean; nextTitle?: string | undefined; showBack?: boolean } = {},
): NonNullable<DriveStep['popover']> {
  type Side = 'top' | 'bottom' | 'left' | 'right';
  const side: Side | undefined =
    step.placement === 'auto' ? undefined : (step.placement as Side);

  const bodyText = opts.fallback ? step.fallbackBody ?? step.body : step.body;
  // Image (centered/fallback cards only) wrapped with a skeleton placeholder that
  // reserves space + shimmers while loading; onPopoverRender fades the image in and
  // repositions once it decodes (so the popover doesn't jump). See TOUR_STYLESHEET.
  const imgHtml = opts.centered && step.image
    ? `<div class="tour-img-wrap"><div class="tour-img-skel"></div>` +
      `<img class="tour-img" src="${escapeHtml(step.image)}" alt="" /></div>`
    : '';
  const description = imgHtml + (bodyText ? `<span>${escapeHtml(bodyText)}</span>` : '');

  // Descriptive Next CTA: "Next: <upcoming step>" (or Finish on the last step).
  // Truncate tighter here so the single-line CTA (capped + ellipsis in CSS) stays compact.
  // Strip a redundant leading "Next up:"/"Next:" so we never render "Next: Next up: …".
  const upcoming = opts.nextTitle?.replace(/^\s*next(\s+up)?\s*:?\s*/i, '').trim() || opts.nextTitle;
  const nextBtnText = isLast ? 'Finish' : upcoming ? `Next: ${truncate(upcoming, 20)}` : 'Next →';
  // Back only when the previous step is presentational too (never re-enter a
  // completed interaction step). ✕ exits; "Skip tour" is injected in onPopoverRender.
  const showButtons: NonNullable<DriveStep['popover']>['showButtons'] = opts.showBack
    ? ['previous', 'next', 'close']
    : ['next', 'close'];

  return {
    title: step.title,
    description,
    showButtons,
    showProgress: true,
    progressText: `${stepNumber} of ${totalVisible}`,
    nextBtnText,
    prevBtnText: 'Back',
    ...(side ? { side } : {}),
  };
}

// (Interaction steps are rendered by showInteractiveStep in ./interactive.ts —
// it owns the spotlight, tooltip, and the advance controller for the gate.)

// ─── Main ─────────────────────────────────────────────────────────────────────

export async function playTour(opts: PlayerOptions): Promise<void> {
  const { tour, anchorMeta = {}, theme, onComplete, onSkip, onStepChange, onUnavailable, navigate, waitForElement, applyContext, isBusy } = opts;

  // Always inject — the stylesheet carries the polished defaults, and any theme
  // (provider theme < tour.theme) just overrides the CSS variables it sets.
  const mergedTheme: ThemeOverrides = { ...theme, ...(tour.theme ?? {}) };
  injectThemeStyle(mergedTheme);
  const calm = reducedMotion();

  emit({ type: 'tour.started', tourId: tour.id });

  let skippedCount = 0;                // steps dropped because their target never came
  let shownCount = 0;                 // steps actually displayed
  const missingAnchors: string[] = []; // anchored steps whose target never resolved
  const shown: number[] = [];          // indices shown, in order: what Back walks
  const opened: Opened[] = [];         // what prepare clicks opened, still open

  // ── One persistent driver instance for the whole tour ──────────────────────
  // Reusing it lets driver.js animate the spotlight gliding between elements (and
  // smooth-scroll them into view) — the "shifting focus" feel — instead of the
  // overlay disappearing and popping back for each step.
  let currentResolve: ((a: StepAction) => void) | null = null;
  let torn = false;
  const settle = (action: StepAction) => {
    const resolve = currentResolve;
    currentResolve = null;
    resolve?.(action);
  };
  // ✕, Skip, Esc: end the tour, also while it is between steps (nothing awaited).
  const requestExit = () => {
    if (currentResolve) settle('skip');
    teardown();
  };

  // driver.js handles PRESENTATIONAL steps. Created lazily and reused across
  // consecutive presentational steps (so the spotlight animates between them);
  // destroyed when we hand off to an interaction step (rendered by our own
  // overlay) and recreated for the next presentational step.
  let driverObj: ReturnType<typeof driver> | null = null;
  const destroyDriver = () => {
    if (driverObj) { const d = driverObj; driverObj = null; d.destroy(); }
  };
  const getDriver = () => {
    if (driverObj) return driverObj;
    driverObj = driver({
      allowClose: true,
      // A click on the dim must not end the tour; Esc is handled below.
      overlayClickBehavior: () => undefined,
      allowKeyboardControl: false,
      overlayColor: mergedTheme.overlayColor ?? '#0b1220',
      overlayOpacity: mergedTheme.overlayOpacity ?? 0.55,
      stagePadding: mergedTheme.stagePadding ?? 4,
      stageRadius: mergedTheme.stageRadius ?? 6,
      animate: calm ? false : mergedTheme.animate ?? true,
      smoothScroll: !calm,
      ...(mergedTheme.popoverClass ? { popoverClass: mergedTheme.popoverClass } : {}),
      onNextClick: () => settle('next'),
      onPrevClick: () => settle('prev'),
      onCloseClick: () => requestExit(),
      onDestroyStarted: () => requestExit(),
      // Inject a visible "Skip tour" button alongside driver's ✕. We only build
      // the node here; the click is handled by a delegated document listener
      // (see below) because driver.js recreates the footer button nodes on every
      // re-render, which strips any listener attached directly to the button.
      onPopoverRender: popover => {
        // Fallback/slide image: fade in + reposition once it decodes, so the
        // popover is sized/centered correctly instead of jumping when the image
        // pops in. The skeleton (reserved space + shimmer) shows until then.
        const wrap = popover.wrapper?.querySelector('.tour-img-wrap');
        const img = wrap?.querySelector('.tour-img') as HTMLImageElement | null;
        if (wrap && img) {
          const done = () => {
            wrap.classList.add('is-loaded');
            driverObj?.refresh(); // re-center/re-place now that height is known
          };
          if (img.complete && img.naturalWidth > 0) done();
          else {
            img.addEventListener('load', done, { once: true });
            // On error, drop the skeleton so it doesn't shimmer forever.
            img.addEventListener('error', () => wrap.classList.add('is-loaded'), { once: true });
          }
        }

        if (popover.footerButtons?.querySelector('.driver-popover-skip-btn')) return;
        const skip = document.createElement('button');
        skip.type = 'button';
        skip.textContent = 'Skip tour';
        skip.className = 'driver-popover-skip-btn';
        popover.footerButtons?.prepend(skip);
      },
    });
    return driverObj;
  };
  const listeners: Array<() => void> = [];
  const teardown = () => {
    if (torn) return;
    torn = true;
    listeners.forEach(off => off());
    destroyDriver();
    teardownInteractiveOverlay();
    // Belt-and-suspenders: if driver left any DOM behind (stale instance, etc.),
    // physically remove its popover/overlay so the tour visibly ends.
    document.querySelectorAll('.driver-popover, .driver-overlay, svg.driver-overlay').forEach(n => n.remove());
    document.documentElement.classList.remove('driver-active', 'driver-fade');
    document.body.classList.remove('driver-active', 'driver-fade');
  };
  const listen = <K extends keyof DocumentEventMap>(type: K, fn: (e: DocumentEventMap[K]) => void, capture = false) => {
    document.addEventListener(type, fn, capture);
    listeners.push(() => document.removeEventListener(type, fn, capture));
  };

  // Delegated skip handler — survives driver recreating the button node. Capture
  // phase + stopPropagation so driver's own footer-click delegation never sees it.
  listen('click', (e: Event) => {
    const t = e.target as Element | null;
    if (!t || !t.closest?.('.driver-popover-skip-btn')) return;
    e.preventDefault();
    e.stopPropagation();
    requestExit();
  }, true);
  // Esc ends the tour, unless it is closing a menu or dialog the app has open:
  // then that closes, and a second Esc ends the tour.
  // Counted before the app reacts: by the time the event bubbles up here, the app may
  // already have closed its menu, and this Escape would end the tour too.
  let popupsAtEscape = 0;
  listen('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') popupsAtEscape = openPopups().length;
  }, true);
  listen('keydown', (e: KeyboardEvent) => {
    if (e.key !== 'Escape' || !e.isTrusted || popupsAtEscape) return;
    requestExit();
  });
  // Keep the spotlight on its element when a panel inside the page scrolls.
  let frame = 0;
  listen('scroll', () => {
    if (frame || !driverObj) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const lit = document.querySelector('.driver-active-element');
      if (!lit || isLaidOut(lit)) driverObj?.refresh();
    });
  }, true);

  const waitForAction = () => new Promise<StepAction>(resolve => { currentResolve = resolve; });

  // A step's effective route. Prefer the route captured on the step itself (the
  // page its element lived on at record time) — that makes a tour play correctly
  // from ANY starting page, and each step self-navigates to its own page. Fall
  // back to the nearest `navigate` prepare at/before the step for older tours that
  // predate per-step routes. Declarative either way, so BACK re-navigates too.
  const routeForStep = (idx: number): string | undefined => {
    for (let k = idx; k >= 0; k--) {
      const s = tour.steps[k];
      if (s?.route) return s.route;
      const nav = s?.prepare?.find(a => a.action === 'navigate');
      if (nav && nav.action === 'navigate') return nav.route;
    }
    return undefined;
  };
  let currentRoute: string | undefined; // last route we navigated to

  const stopped = () => torn;
  const exited = (at: number) => {
    closeOpened(opened, null);
    emit({ type: 'tour.skipped', tourId: tour.id, stepIndex: at });
    teardown();
    onSkip?.(at);
  };

  // Restore the app mode this tour was recorded in (experience, flags, …) BEFORE
  // anything navigates or renders — host-owned semantics, idempotent, may await a
  // transition animation. A tour recorded in the old experience thus replays there.
  if (applyContext && tour.context) await applyContext(tour.context as Record<string, unknown>);

  let i = 0;
  let reshow = false; // the same step again, now that its late target arrived
  while (i < tour.steps.length) {
    const step = tour.steps[i];
    if (!step) { i++; continue; }
    if (torn) return exited(i);

    // ── 1. Ensure we're on the right page, then run click/wait prepare ─────
    const wantRoute = routeForStep(i);
    let navigated = false;
    if (wantRoute && wantRoute !== currentRoute) {
      if (navigate) await navigate(wantRoute);
      currentRoute = wantRoute;
      navigated = true;
      await waitMs(300); // let React commit the new route before resolving the target
    }
    if (torn) return exited(i);
    if (!reshow) await runPrepare(step, anchorMeta, waitForElement, opened, stopped);
    reshow = false;
    if (torn) return exited(i);

    // ── 2 & 3. Resolve the element to show ─────────────────────────────────
    // Fast path: if the target is already rendered, show on it immediately (no
    // wait). If it's still loading, point at its nearest rendered ancestor (the
    // "section" — data is coming there) and remember to SNAP onto the exact
    // element once it appears. Only when neither is available do we wait.
    const locator = step.anchorId ? decodeLocator(step.anchorId) : null;
    const findTarget = () => (step.anchorId ? resolveNow(step.anchorId) : null);
    let element: Element | undefined;
    let renderFallback = false;
    let pendingTarget: TourLocator | null = null; // target still loading → snap when ready
    if (step.anchorId) {
      const hadNav = navigated || (step.prepare?.some(a => a.action === 'navigate') ?? false);
      // After an interactive step the user just triggered something that often
      // renders the next target async — wait longer rather than skip it.
      const prevInteractive = i > 0 && tour.steps[i - 1]?.advance === 'interaction';
      const timeout = hadNav || prevInteractive ? WAIT_AFTER_NAV_MS : WAIT_MS;

      const isInteractiveStep = step.advance === 'interaction';
      const hasFallback = !!(step.image || step.fallbackBody);

      let el = findTarget(); // a) already rendered?
      if (el && !isLaidOut(el)) el = null;
      if (!el && !isInteractiveStep && !hasFallback && locator?.xpath) {
        // b) (presentational, no-fallback only) loading → point at the nearest
        // present section, snap to the target later.
        const section = nearestRenderedAncestor(locator.xpath);
        if (section) { el = section; pendingTarget = locator; }
      }
      if (!el) {
        // c) wait for the target, once, for as long as the app is still loading.
        const found = await waitForTarget(findTarget, timeout, isBusy, stopped);
        if (torn) return exited(i);
        el = found ?? resolveAnchor(step.anchorId, anchorMeta, tour.id, i);
        if (el && !isLaidOut(el)) el = null;
      }
      if (!el) {
        // Target missing. If the step carries fallback content (alt text and/or
        // an image), render a centered card so the tour still teaches; else skip.
        missingAnchors.push(step.anchorId);
        if (hasFallback) renderFallback = true;
        else { skippedCount++; i++; continue; }
      } else {
        element = el;
      }
    }
    closeOpened(opened, element ?? null);

    if (shown[shown.length - 1] !== i) shown.push(i);
    const stepNumber = shown.length;
    const totalVisible = Math.max(stepNumber, tour.steps.length - skippedCount);
    const isLast = i === tour.steps.length - 1;
    const nextTitle = tour.steps[i + 1]?.title;
    // a step that waits on the page itself (open one of yours) has nothing to point at
    const interactive = step.advance === 'interaction' && !renderFallback && (!!element || !step.anchorId);
    // Back only when this step AND the previous shown one are presentational —
    // never re-enter a completed interaction step (re-arming its gate could trap the user).
    const prevShown = shown[shown.length - 2];
    const showBack = !interactive && prevShown !== undefined && tour.steps[prevShown]?.advance !== 'interaction';

    // ── 4. Emit telemetry + notify step change ─────────────────────────────
    onStepChange?.(i);
    const viewedEvent = step.anchorId
      ? { type: 'step.viewed' as const, tourId: tour.id, stepIndex: i, anchorId: step.anchorId }
      : { type: 'step.viewed' as const, tourId: tour.id, stepIndex: i };
    emit(viewedEvent);

    // ── 5. Show the step and wait for the user's action ───────────────────
    let action: StepAction;
    const watchers: Array<() => void> = [];
    const watch = (fn: () => void, ms: number) => { const t = setInterval(fn, ms); watchers.push(() => clearInterval(t)); };
    const watchAndSnap = (apply: (target: Element) => void) => {
      if (!pendingTarget) return;
      let active = true;
      watchers.push(() => { active = false; });
      void waitForLocator(pendingTarget, 8000).then(async target => {
        if (!target || !active || torn) return;
        if (!isLaidOut(target)) {
          const visible = await waitForVisible(target, 8000);
          if (!visible || !active || torn) return;
        }
        apply(target);
      });
    };
    // Leaving the step's page pauses the tour, unless it is onto the next step's page.
    const stepPath = window.location.pathname + window.location.search;
    const stepPathname = window.location.pathname;
    const nextRoute = i + 1 < tour.steps.length ? routeForStep(i + 1) : undefined;
    watch(() => {
      const here = window.location.pathname;
      if (here === stepPathname || !currentResolve) return;
      settle(!interactive && nextRoute && routeMatches(nextRoute, here) ? 'next' : 'away');
    }, 400);
    // A fallback card whose target turns up later moves onto it.
    if (renderFallback && step.anchorId) {
      let active = true;
      watchers.push(() => { active = false; });
      void waitForTarget(findTarget, LATE_TARGET_MS, undefined, () => !active || torn).then(target => {
        if (target && active && !torn) { reshow = true; settle('reshow'); }
      });
    }

    if (interactive) {
      const stepPromise = showInteractiveStep({
        element: element ?? document.body, step, stepNumber, totalVisible, theme: mergedTheme, nextTitle,
        resolveTarget: findTarget, onExit: requestExit, calm,
      });
      // The interactive overlay is up before driver goes, so the dim never drops out.
      destroyDriver();
      shownCount++;
      watchAndSnap(target => repointInteractiveOverlay(target));
      // A stray click closed what the step points into: open it again, and follow it.
      let reopening = false;
      watch(() => {
        if (element?.isConnected || reopening) return;
        const again = findTarget();
        if (again && isLaidOut(again)) {
          element = again;
          repointInteractiveOverlay(again);
          return;
        }
        reopening = true;
        void runPrepare(step, anchorMeta, waitForElement, opened, stopped).then(() => { reopening = false; });
      }, 400);
      action = await Promise.race([stepPromise, waitForAction()]);
    } else {
      // Presentational, floating (no target), or fallback (target missing) →
      // a driver.js popover; with no element it renders as a centered card.
      const centered = !element; // floating step or fallback → centered "slide"
      const popover = buildPopover(step, stepNumber, totalVisible, isLast, { centered, fallback: renderFallback, nextTitle, showBack });
      getDriver().highlight({ ...(element ? { element } : {}), popover });
      // Driver's dim is up before the interactive one fades, so the dim never drops out.
      teardownInteractiveOverlay();
      shownCount++;
      watchAndSnap(target => { element = target; getDriver().highlight({ element: target, popover }); });
      // The page re-rendered the element: follow the new one.
      if (element) {
        let centred = false;
        watch(() => {
          if (element?.isConnected && isLaidOut(element)) return;
          const again = findTarget();
          if (again && isLaidOut(again)) {
            element = again;
            centred = false;
            getDriver().highlight({ element: again, popover });
          } else if (!centred) {
            // The target is gone for a moment: the card waits in the middle, never in a corner.
            centred = true;
            getDriver().highlight({ popover });
          }
        }, 250);
      }
      action = await waitForAction();
    }
    watchers.forEach(stop => stop());
    currentResolve = null;

    if (action === 'skip' || torn) return exited(i);
    if (action === 'reshow') continue;
    if (action === 'away') {
      destroyDriver();
      teardownInteractiveOverlay();
      const choice = await new Promise<'resume' | 'back' | 'end'>(resolve => {
        let remove = () => undefined as void;
        const back = setInterval(() => { if (window.location.pathname === stepPathname || torn) done('back'); }, 400);
        function done(c: 'resume' | 'back' | 'end'): void { clearInterval(back); remove(); resolve(c); }
        remove = showAwayChip(() => done('resume'), () => done('end'));
        listeners.push(() => done('end'));
      });
      if (choice === 'end' || torn) return exited(i);
      if (choice === 'resume' && navigate) await navigate(stepPath);
      await waitMs(300);
      continue;
    }
    if (action === 'prev') {
      shown.pop();
      i = shown.pop() ?? 0; // Back — the previous step that was actually shown
      continue;
    }
    if (isLast) {
      closeOpened(opened, null);
      emit({ type: 'tour.completed', tourId: tour.id });
      teardown();
      onComplete?.();
      return;
    }
    i++; // action === 'next' — advance; the next highlight() animates the move
  }

  // Loop finished without the user skipping/completing mid-way.
  closeOpened(opened, null);
  teardown();
  if (shownCount === 0) {
    // Every anchored step's target was missing — nothing was shown. Do NOT
    // complete or mark seen; surface it so it can show once the UI is fixed.
    emit({ type: 'tour.unavailable', tourId: tour.id, missingAnchors });
    onUnavailable?.(missingAnchors);
    return;
  }

  emit({ type: 'tour.completed', tourId: tour.id });
  onComplete?.();
}
