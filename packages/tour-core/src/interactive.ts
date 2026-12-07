// ─── Interactive step renderer ──────────────────────────────────────────────
// Purpose-built for action-gated steps (e.g. "open this dropdown and select a
// dataset"). Unlike the presentational driver.js path, this:
//   • renders our OWN spotlight (dim + cutout + ring) that does NOT block clicks,
//     so the user can actually operate the highlighted control,
//   • positions a tooltip with Floating UI and keeps it + the spotlight glued to
//     the target on scroll / resize / layout change,
//   • advances ONLY on the step's declared signal (route param / target click /
//     element appears / timeout) — never on a stray click,
//   • offers ✕/Esc to abandon (no Next — the action is the way forward).
//
// The spotlight + tooltip are a SINGLE persistent overlay reused across
// consecutive interaction steps, so they smoothly SLIDE / RESIZE from one target
// to the next instead of popping. The player calls teardownInteractiveOverlay()
// when it leaves interactive mode (a presentational step) or the tour ends.

import { computePosition, autoUpdate, offset, flip, shift, type Placement } from '@floating-ui/dom';
import { decodeLocator, resolveLocator } from './locator.js';
import type { Step, ThemeOverrides } from './schema.js';

export type InteractiveAction = 'next' | 'skip';

function overlayRgba(color: string | undefined, opacity: number): string {
  let r = 11, g = 18, b = 32; // default #0b1220
  const hex = (color ?? '').replace('#', '');
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    r = parseInt(hex.slice(0, 2), 16); g = parseInt(hex.slice(2, 4), 16); b = parseInt(hex.slice(4, 6), 16);
  } else if (/^[0-9a-f]{3}$/i.test(hex)) {
    r = parseInt(hex[0]! + hex[0]!, 16); g = parseInt(hex[1]! + hex[1]!, 16); b = parseInt(hex[2]! + hex[2]!, 16);
  }
  return `rgba(${r}, ${g}, ${b}, ${opacity})`;
}

const setStyle = (el: HTMLElement, s: Partial<CSSStyleDeclaration>) => Object.assign(el.style, s);

// A field the person types into: clicking into it is not "doing the step".
function isTextEntry(el: Element | null): boolean {
  if (!el) return false;
  if (el instanceof HTMLTextAreaElement) return true;
  if (el instanceof HTMLElement && el.isContentEditable) return true;
  if (!(el instanceof HTMLInputElement)) return false;
  return !['button', 'submit', 'reset', 'checkbox', 'radio', 'file', 'image', 'range', 'color'].includes(el.type);
}

function textFieldsIn(el: Element): HTMLElement[] {
  const all = [el, ...Array.from(el.querySelectorAll('input, textarea, [contenteditable="true"]'))];
  return all.filter(isTextEntry) as HTMLElement[];
}

// The address begins like `pattern` (`$name` = any one segment).
function startsLike(pattern: string, pathname: string): boolean {
  const want = pattern.split('/').filter(Boolean);
  const have = pathname.split('/').filter(Boolean);
  return have.length >= want.length && want.every((w, k) => w.startsWith('$') || w === have[k]);
}

const EASE = 'cubic-bezier(0.16, 1, 0.3, 1)';
const SPOTLIGHT_SLIDE = `top .3s ${EASE}, left .3s ${EASE}, width .3s ${EASE}, height .3s ${EASE}, opacity .2s ease`;
const TIP_SLIDE = `top .3s ${EASE}, left .3s ${EASE}, opacity .2s ease`;

// ── Persistent overlay (shared across interaction steps) ──────────────────────
interface Overlay {
  spotlight: HTMLElement;
  tip: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  hint: HTMLElement;
  nextUp: HTMLElement;
  prog: HTMLElement;
  skip: HTMLButtonElement;
  close: HTMLButtonElement;
  skipStep: HTMLButtonElement;
  next: HTMLButtonElement;
  live: HTMLElement;
  calm: boolean;
  element: Element | null;
  /** The target as it is on the page now, for when the page re-renders it. */
  resolve: (() => Element | null) | null;
  placement: Placement;
  pad: number;
  stopAutoUpdate: (() => void) | null;
}
let overlay: Overlay | null = null;
let stepCleanups: Array<() => void> = [];

function runStepCleanups(): void {
  stepCleanups.forEach(fn => { try { fn(); } catch { /* ignore */ } });
  stepCleanups = [];
}

// Position the spotlight + tooltip on the overlay's current element. The CSS
// transitions on both make every move (incl. re-pointing) slide/resize smoothly.
function positionOverlay(ov: Overlay): void {
  if (!ov.element) return;
  if (!ov.element.isConnected) {
    const again = ov.resolve?.();
    if (again) ov.element = again;
  }
  const r = ov.element.getBoundingClientRect();
  if (ov.element === document.body || !ov.element.isConnected || r.width <= 1 || r.height <= 1) {
    // No target (or gone for a moment): the card waits in the middle, never in a corner.
    setStyle(ov.spotlight, { opacity: '0' });
    setStyle(ov.tip, {
      left: `${Math.max(8, (window.innerWidth - ov.tip.offsetWidth) / 2)}px`,
      top: `${Math.max(8, (window.innerHeight - ov.tip.offsetHeight) / 2)}px`,
    });
    return;
  }
  ov.spotlight.style.opacity = '1';
  setStyle(ov.spotlight, {
    top: `${r.top - ov.pad}px`, left: `${r.left - ov.pad}px`,
    width: `${r.width + ov.pad * 2}px`, height: `${r.height + ov.pad * 2}px`,
  });
  void computePosition(ov.element, ov.tip, {
    // crossAxis keeps the card on screen beside an element taller than the viewport
    placement: ov.placement, strategy: 'fixed', middleware: [offset(12), flip(), shift({ padding: 8, crossAxis: true })],
  }).then(({ x, y }) => setStyle(ov.tip, { left: `${x}px`, top: `${y}px` }));
}

// Glue the overlay to a (new) element — scrolls it into view and keeps the
// spotlight/tooltip tracking it. Re-pointing animates via the CSS transitions.
function trackTarget(ov: Overlay, element: Element): void {
  ov.stopAutoUpdate?.();
  ov.element = element;
  if (element !== document.body) {
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: ov.calm ? 'auto' : 'smooth' });
  }
  ov.stopAutoUpdate = autoUpdate(element, ov.tip, () => positionOverlay(ov));
}

/** Slide the live interactive overlay onto a new element (the "snap" once a
 *  loading target finishes rendering). No-op if no overlay is active. */
export function repointInteractiveOverlay(element: Element): void {
  if (overlay) trackTarget(overlay, element);
}

/** Remove the interactive overlay (called when the tour leaves interactive mode
 *  — i.e. a presentational step takes over — or the tour ends). Fades out. */
export function teardownInteractiveOverlay(): void {
  runStepCleanups();
  if (!overlay) return;
  const { spotlight, tip, stopAutoUpdate } = overlay;
  stopAutoUpdate?.();
  setStyle(spotlight, { opacity: '0' });
  setStyle(tip, { opacity: '0', transform: 'translateY(4px) scale(0.98)' });
  setTimeout(() => { spotlight.remove(); tip.remove(); }, 200);
  overlay = null;
}

function buildOverlay(theme: ThemeOverrides, calm: boolean): Overlay {
  const radius = theme.stageRadius ?? 6;

  const spotlight = document.createElement('div');
  spotlight.setAttribute('data-tour-interactive', '');
  setStyle(spotlight, {
    position: 'fixed', zIndex: '100000', pointerEvents: 'none', borderRadius: `${radius}px`, opacity: '0',
    boxShadow: `0 0 0 9999px ${overlayRgba(theme.overlayColor, theme.overlayOpacity ?? 0.55)}`,
    border: `2px solid var(--tour-primary, ${theme.primaryColor ?? '#6366f1'})`,
    transition: 'opacity .2s ease',
  });
  document.body.appendChild(spotlight);

  const tip = document.createElement('div');
  tip.setAttribute('data-tour-interactive', '');
  setStyle(tip, {
    position: 'fixed', top: '0', left: '0', zIndex: '100001', maxWidth: '320px', opacity: '0',
    background: 'var(--tour-bg, #ffffff)', color: 'var(--tour-text, #0f172a)',
    borderRadius: 'var(--tour-radius, 14px)', border: '1px solid var(--tour-border, rgba(15,23,42,0.08))',
    boxShadow: 'var(--tour-shadow, 0 16px 40px rgba(2,6,23,0.28), 0 2px 8px rgba(2,6,23,0.12))',
    // extra top padding so the title clears the top-right counter + ✕
    padding: '14px 16px 12px', fontFamily: 'var(--tour-font, system-ui, -apple-system, sans-serif)', fontSize: '13px',
    transition: 'opacity .2s ease',
  });

  const btnBase: Partial<CSSStyleDeclaration> = {
    fontFamily: 'inherit', cursor: 'pointer', border: 'none', background: 'transparent',
    color: 'var(--tour-muted, #94a3b8)',
  };

  // ── Top row: step counter + ✕, pinned to the top-right (small + quiet) ──
  const topRow = document.createElement('div');
  setStyle(topRow, { display: 'flex', alignItems: 'baseline', gap: '10px', marginBottom: '6px' });
  tip.setAttribute('role', 'dialog');
  const prog = document.createElement('span');
  setStyle(prog, { fontSize: '10px', fontWeight: '600', letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--tour-muted, #94a3b8)' });
  const close = document.createElement('button');
  close.textContent = '✕';
  close.title = 'Exit tour';
  close.setAttribute('aria-label', 'Exit tour');
  setStyle(close, { ...btnBase, fontSize: '13px', lineHeight: '1', padding: '0 2px' });
  const title = document.createElement('div');
  setStyle(title, { flex: '1', fontSize: '15px', fontWeight: '650', lineHeight: '1.35', color: 'var(--tour-text, #0f172a)' });
  setStyle(prog, { whiteSpace: 'nowrap' });
  topRow.append(title, prog, close);

  const body = document.createElement('div');
  setStyle(body, { fontSize: '13px', lineHeight: '1.55', color: 'var(--tour-muted, #64748b)' });

  const hint = document.createElement('div');
  setStyle(hint, { fontSize: '11px', fontWeight: '600', color: 'var(--tour-primary, #6366f1)', marginTop: '8px' });

  // "Next: <upcoming step>" — sets expectations even though there's no Next
  // button on an interaction step (you advance by doing the action).
  const nextUp = document.createElement('div');
  setStyle(nextUp, { fontSize: '11px', color: 'var(--tour-muted, #94a3b8)', marginTop: '6px' });

  // ── Footer: "Skip tour" bottom-left; "Skip step" and, for typing, Next on the right ──
  const footer = document.createElement('div');
  setStyle(footer, { display: 'flex', alignItems: 'center', justifyContent: 'flex-start', gap: '12px', marginTop: '14px' });
  const skip = document.createElement('button');
  skip.textContent = 'Skip tour';
  skip.title = 'Exit the tour';
  setStyle(skip, { ...btnBase, fontSize: '12px', fontWeight: '500', padding: '2px 0', textDecoration: 'underline', textUnderlineOffset: '2px', marginRight: 'auto' });
  const skipStep = document.createElement('button');
  skipStep.textContent = 'Skip step';
  skipStep.title = 'Go on without doing this step';
  setStyle(skipStep, { ...btnBase, fontSize: '12px', fontWeight: '500', padding: '2px 0' });
  const next = document.createElement('button');
  next.textContent = 'Next';
  setStyle(next, {
    ...btnBase, fontSize: '11.5px', fontWeight: '600', padding: '6px 12px',
    borderRadius: 'calc(var(--tour-radius, 14px) * 0.5)',
    background: 'var(--tour-next-bg, #ffffff)', color: 'var(--tour-next-text, #0f172a)',
    border: '1px solid var(--tour-next-bg, #ffffff)',
  });
  footer.append(skip, skipStep, next);

  // Announces each step to screen readers without moving focus off the page.
  const live = document.createElement('div');
  live.setAttribute('aria-live', 'polite');
  setStyle(live, { position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' });

  tip.append(topRow, body, hint, nextUp, footer, live);
  document.body.appendChild(tip);

  return {
    spotlight, tip, title, body, hint, nextUp, prog, skip, close, skipStep, next, live,
    calm, element: null, resolve: null, placement: 'bottom', pad: 8, stopAutoUpdate: null,
  };
}

export function showInteractiveStep(opts: {
  element: Element;
  step: Step;
  stepNumber: number;
  totalVisible: number;
  theme: ThemeOverrides;
  nextTitle?: string | undefined;
  /** The target as it is on the page now, for when the page re-renders it. */
  resolveTarget?: () => Element | null;
  /** ✕ and Skip tour: the player ends the tour (also while it waits between steps). */
  onExit: () => void;
  calm?: boolean;
}): Promise<InteractiveAction> {
  const { step, stepNumber, totalVisible, theme, nextTitle, resolveTarget, onExit, calm = false } = opts;
  let element = opts.element;
  const gate = step.gate ?? {};
  const PAD = theme.stagePadding ?? 4;

  // Drop the PREVIOUS step's gate listeners, but keep the overlay DOM so it can
  // animate to this step's target.
  runStepCleanups();

  const created = !overlay;
  if (!overlay) overlay = buildOverlay(theme, calm);
  const ov = overlay;

  // The target as it is now: the page may have re-rendered it since the step began.
  const current = (): Element => {
    if (element.isConnected) return element;
    const again = resolveTarget?.();
    if (again) { element = again; trackTarget(ov, again); }
    return element;
  };

  return new Promise<InteractiveAction>(resolve => {
    let settled = false;
    const finish = (a: InteractiveAction) => {
      if (settled) return;
      settled = true;
      runStepCleanups();
      resolve(a); // overlay persists; the player tears it down when leaving interactive mode
    };

    // A step on a field the person types in gets a Next button, enabled once filled.
    // A picker with a search box inside is still a pick: choosing an option moves on.
    const typing = !!gate.input || isTextEntry(element);
    // With no text box to read (a custom field), Next is never held back.
    const filled = () => {
      const fields = textFieldsIn(current());
      return !fields.length || fields.some(f =>
        f instanceof HTMLInputElement || f instanceof HTMLTextAreaElement ? f.value.trim() !== '' : (f.textContent ?? '').trim() !== '');
    };

    // ── Content ──
    ov.title.textContent = step.title;
    ov.body.textContent = step.body || '';
    ov.body.style.display = step.body ? 'block' : 'none';
    const hintText = typing
      ? 'Type, then press Next'
      : gate.click
        ? 'Click the highlighted item to continue'
        : gate.route?.param
          ? 'Make your selection to continue'
          : gate.route?.match || gate.route?.pattern
            ? 'Open the one you want to continue'
            : gate.appear
              ? 'The tour continues on its own once ready'
              : '';
    ov.hint.textContent = hintText;
    ov.hint.style.display = hintText ? 'block' : 'none';
    ov.nextUp.textContent = nextTitle ? `Next: ${nextTitle}` : '';
    ov.nextUp.style.display = nextTitle ? 'block' : 'none';
    ov.prog.textContent = `${stepNumber} of ${totalVisible}`;
    ov.tip.setAttribute('aria-label', step.title);
    ov.live.textContent = `Step ${stepNumber} of ${totalVisible}: ${step.title}`;
    ov.skip.onclick = onExit;
    ov.close.onclick = onExit;
    ov.skipStep.style.display = step.allowSkip === false ? 'none' : 'inline-block';
    ov.skipStep.onclick = () => finish('next');
    ov.next.style.display = typing ? 'inline-block' : 'none';
    const syncNext = () => {
      const ready = filled();
      ov.next.disabled = !ready;
      ov.next.style.opacity = ready ? '1' : '0.45';
      ov.next.style.cursor = ready ? 'pointer' : 'default';
    };
    syncNext();
    ov.next.onclick = () => { if (filled()) finish('next'); };

    // ── Position (animated) ──
    ov.resolve = resolveTarget ?? null;
    ov.placement = step.placement && step.placement !== 'auto' ? (step.placement as Placement) : 'bottom';
    ov.pad = PAD;
    trackTarget(ov, element);

    // First appearance: fade in AT the target (no slide-from-corner). Subsequent
    // steps reuse the overlay, so enable the slide/resize transition then.
    requestAnimationFrame(() => {
      ov.spotlight.style.opacity = element === document.body ? '0' : '1';
      ov.tip.style.opacity = '1';
      ov.tip.style.transform = 'none';
      if (created && !calm) requestAnimationFrame(() => {
        ov.spotlight.style.transition = SPOTLIGHT_SLIDE;
        ov.tip.style.transition = TIP_SLIDE;
      });
    });

    if (typing) {
      const onInput = (e: Event) => { if (current().contains(e.target as Node)) syncNext(); };
      const onEnter = (e: KeyboardEvent) => {
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement && current().contains(e.target) && filled()) {
          e.preventDefault();
          e.stopPropagation();
          finish('next');
        }
      };
      document.addEventListener('input', onInput, true);
      document.addEventListener('keydown', onEnter, true);
      stepCleanups.push(() => {
        document.removeEventListener('input', onInput, true);
        document.removeEventListener('keydown', onEnter, true);
      });
    }

    // ── Advance controller — ONLY the declared signal advances the step ──
    // Route gate: advance when a query param changes (a "selection") OR when the
    // path reaches `match` (a "navigation"). Both watch the same history events.
    if (gate.route?.param || gate.route?.match || gate.route?.pattern) {
      const param = gate.route.param;
      const match = gate.route.match;
      const pattern = gate.route.pattern;
      const notThese = gate.route.not ?? [];
      const onItem = (p: string) => !!pattern && startsLike(pattern, p) && !notThese.some(n => startsLike(n, p));
      const readParam = () => (param ? new URLSearchParams(window.location.search).get(param) : null);
      const baseParam = readParam();
      const basePath = window.location.pathname;
      // A param a field writes as the person types settles before it counts.
      let settleTimer: ReturnType<typeof setTimeout> | null = null;
      stepCleanups.push(() => { if (settleTimer) clearTimeout(settleTimer); });
      const check = () => {
        if (param) {
          const cur = readParam();
          if (cur != null && cur !== baseParam) {
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(() => {
              const typingNow = isTextEntry(document.activeElement) && current().contains(document.activeElement);
              const now = readParam();
              if (!typingNow && now != null && now !== baseParam) finish('next');
            }, 600);
            return;
          }
        }
        if (match) { const p = window.location.pathname; if (p !== basePath && (p === match || p.startsWith(match) || p.includes(match))) return finish('next'); }
        if (pattern) { const p = window.location.pathname; if (p !== basePath && onItem(p)) return finish('next'); }
      };
      const origPush = history.pushState.bind(history);
      const origReplace = history.replaceState.bind(history);
      history.pushState = (...a: Parameters<typeof history.pushState>) => { origPush(...a); check(); };
      history.replaceState = (...a: Parameters<typeof history.replaceState>) => { origReplace(...a); check(); };
      window.addEventListener('popstate', check);
      stepCleanups.push(() => {
        history.pushState = origPush;
        history.replaceState = origReplace;
        window.removeEventListener('popstate', check);
      });
      // Navigation step but we're ALREADY on the destination → nothing to do; advance.
      if ((match && !param && (basePath === match || basePath.startsWith(match) || basePath.includes(match))) || onItem(basePath)) {
        const t = setTimeout(() => finish('next'), 500);
        stepCleanups.push(() => clearTimeout(t));
      }
    }
    if (gate.click) {
      // A click into a text field is typing, and a native select picks on change.
      const onClick = (e: Event) => {
        const t = e.target as Element | null;
        if (!t || !current().contains(t) || isTextEntry(t) || t.closest('select')) return;
        finish('next');
      };
      const onChange = (e: Event) => {
        const t = e.target as Element | null;
        if (t instanceof HTMLSelectElement && current().contains(t)) finish('next');
      };
      document.addEventListener('click', onClick, true);
      document.addEventListener('change', onChange, true);
      stepCleanups.push(() => {
        document.removeEventListener('click', onClick, true);
        document.removeEventListener('change', onChange, true);
      });
    }
    if (gate.appear) {
      // No time limit: the step waits for as long as the person takes.
      const loc = decodeLocator(gate.appear);
      if (loc) {
        const t = setInterval(() => { if (resolveLocator(loc).el) finish('next'); }, 250);
        stepCleanups.push(() => clearInterval(t));
      }
    }
    if (gate.timeoutMs != null) {
      const t = setTimeout(() => finish('next'), gate.timeoutMs);
      stepCleanups.push(() => clearTimeout(t));
    }
  });
}
