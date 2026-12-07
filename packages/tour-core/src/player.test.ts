// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { playTour, type PlayerOptions } from './player.js';
import { parseTour } from './schema.js';

// jsdom lays nothing out: every element gets a box unless it is marked hidden.
beforeEach(() => {
  vi.useFakeTimers();
  globalThis.CSS ??= { escape: (v: string) => v.replace(/["\\]/g, '\\$&') } as typeof CSS;
  Element.prototype.getBoundingClientRect = function () {
    const hidden = (this as Element).closest?.('[data-hidden]');
    const size = hidden ? 0 : 40;
    return { x: 10, y: 10, top: 10, left: 10, width: size, height: size, right: 10 + size, bottom: 10 + size, toJSON: () => ({}) } as DOMRect;
  };
  Element.prototype.scrollIntoView = () => undefined;
  globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as unknown as typeof window.matchMedia;
});

afterEach(async () => {
  // End whatever tour is still running so it cannot reach into the next test.
  (document.querySelector('.driver-popover-close-btn') as HTMLElement | null)?.click();
  (document.querySelector('[data-tour-interactive] [aria-label="Exit tour"]') as HTMLElement | null)?.click();
  await vi.advanceTimersByTimeAsync(20000);
  vi.useRealTimers();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
});

type StepIn = Record<string, unknown>;
const tour = (steps: StepIn[]) =>
  parseTour({ id: 't', type: 'feature', steps: steps.map(s => ({ body: '', ...s })) });

function play(steps: StepIn[], extra: Partial<PlayerOptions> = {}) {
  const calls = { complete: 0, skip: [] as number[], steps: [] as number[] };
  const done = playTour({
    tour: tour(steps),
    onComplete: () => { calls.complete++; },
    onSkip: i => { calls.skip.push(i); },
    onStepChange: i => { calls.steps.push(i); },
    ...extra,
  });
  return { calls, done };
}

const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms);
const popover = () => document.querySelector('.driver-popover');
const title = () => document.querySelector('.driver-popover-title')?.textContent;
const click = (sel: string) => (document.querySelector(sel) as HTMLElement).click();

describe('playTour', () => {
  it('ends for good when closed while it waits for the next step', async () => {
    document.body.innerHTML = '<button data-tour="a">A</button>';
    const { calls, done } = play([{ anchorId: 'a', title: 'One' }, { anchorId: 'missing', title: 'Two', fallbackBody: 'x' }]);
    await tick(50);
    click('.driver-popover-next-btn');
    await tick(500);
    click('.driver-popover-close-btn');
    await tick(5000);
    await done;
    expect(calls.skip).toEqual([1]);
    expect(popover()).toBeNull();
  });

  it('does not end when the dim is clicked', async () => {
    document.body.innerHTML = '<button data-tour="a">A</button>';
    const { calls } = play([{ anchorId: 'a', title: 'One' }, { title: 'Two' }]);
    await tick(50);
    document.querySelector('.driver-overlay')?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick(50);
    expect(calls.skip).toEqual([]);
    expect(title()).toBe('One');
  });

  it('moves a fallback card onto its element once the element turns up', async () => {
    const { calls } = play([{ anchorId: 'late', title: 'Late', fallbackBody: 'Open it from the menu' }, { title: 'End' }]);
    await tick(3200);
    expect(document.querySelector('.driver-popover-description')?.textContent).toContain('Open it from the menu');
    document.body.insertAdjacentHTML('beforeend', '<button data-tour="late">Late</button>');
    await tick(400);
    expect(document.querySelector('[data-tour="late"]')?.classList.contains('driver-active-element')).toBe(true);
    expect(calls.steps).toEqual([0, 0]);
  });

  it('keeps waiting for a target while the app is busy', async () => {
    let busy = true;
    play([{ anchorId: 'slow', title: 'Slow' }], { isBusy: () => busy });
    await tick(5000);
    expect(popover()).toBeNull();
    document.body.insertAdjacentHTML('beforeend', '<button data-tour="slow">Slow</button>');
    busy = false;
    await tick(200);
    expect(title()).toBe('Slow');
  });

  it('opens a panel once and closes it when the tour moves past it', async () => {
    document.body.innerHTML = '<button data-tour="opener" aria-expanded="false">Menu</button><button data-tour="out">Out</button>';
    const opener = document.querySelector('[data-tour="opener"]') as HTMLButtonElement;
    const clicks = vi.fn();
    opener.addEventListener('click', () => {
      clicks();
      const open = opener.getAttribute('aria-expanded') === 'true';
      opener.setAttribute('aria-expanded', String(!open));
      if (open) document.getElementById('menu')?.remove();
      else document.body.insertAdjacentHTML('beforeend', '<div id="menu" role="menu"><button data-tour="item">Item</button></div>');
    });
    play([
      { anchorId: 'item', title: 'In the menu', prepare: [{ action: 'click', anchorId: 'opener' }] },
      { anchorId: 'item', title: 'Still in it', prepare: [{ action: 'click', anchorId: 'opener' }] },
      { anchorId: 'out', title: 'Outside' },
    ]);
    await tick(400);
    expect(title()).toBe('In the menu');
    click('.driver-popover-next-btn');
    await tick(400);
    expect(title()).toBe('Still in it');
    expect(clicks).toHaveBeenCalledTimes(1);
    click('.driver-popover-next-btn');
    await tick(400);
    expect(title()).toBe('Outside');
    expect(document.getElementById('menu')).toBeNull();
  });

  it('opens a panel from the button the step before pointed at', async () => {
    document.body.innerHTML = '<button data-tour="inbox">Inbox</button>';
    const inbox = document.querySelector('[data-tour="inbox"]') as HTMLButtonElement;
    inbox.addEventListener('click', () => {
      inbox.setAttribute('aria-expanded', 'true');
      document.body.insertAdjacentHTML('beforeend', '<div role="dialog"><ul data-tour="list">x</ul></div>');
    });
    play([
      { anchorId: 'inbox', title: 'Your inbox' },
      { anchorId: 'list', title: 'In it', prepare: [{ action: 'click', anchorId: 'inbox' }] },
    ]);
    await tick(100);
    click('.driver-popover-next-btn');
    await tick(1000);
    expect(title()).toBe('In it');
  });

  it('goes Back to the last step that was shown', async () => {
    document.body.innerHTML = '<button data-tour="a">A</button><button data-tour="c">C</button>';
    play([{ anchorId: 'a', title: 'One' }, { anchorId: 'gone', title: 'Two' }, { anchorId: 'c', title: 'Three' }]);
    await tick(50);
    click('.driver-popover-next-btn');
    await tick(3500);
    expect(title()).toBe('Three');
    expect(document.querySelector('.driver-popover-progress-text')?.textContent).toBe('2 of 2');
    click('.driver-popover-prev-btn');
    await tick(600);
    expect(title()).toBe('One');
  });

  it('pauses when the person leaves the page and resumes where it was', async () => {
    history.replaceState(null, '', '/here');
    document.body.innerHTML = '<button data-tour="a">A</button>';
    const navigate = vi.fn((to: string) => { history.pushState(null, '', to); });
    play([{ anchorId: 'a', title: 'One', route: '/here' }, { title: 'Two', route: '/here' }], { navigate });
    await tick(500);
    history.pushState(null, '', '/elsewhere');
    await tick(500);
    expect(popover()).toBeNull();
    const resume = Array.from(document.querySelectorAll('button')).find(b => b.textContent === 'Back to the tour')!;
    resume.click();
    await tick(1000);
    expect(navigate).toHaveBeenLastCalledWith('/here');
    expect(title()).toBe('One');
  });

  describe('a step the person acts on', () => {
    const tip = () => document.querySelector('[data-tour-interactive][role="dialog"]') as HTMLElement | null;
    const button = (label: string) =>
      Array.from(tip()?.querySelectorAll('button') ?? []).find(b => b.textContent === label) as HTMLButtonElement;

    it('does not take typing into a picker search as the pick', async () => {
      document.body.innerHTML = '<div data-tour="picker"><input id="search" /><button id="option">Retail</button></div>';
      play([
        { anchorId: 'picker', title: 'Pick one', advance: 'interaction', gate: { click: true } },
        { title: 'Done' },
      ]);
      await tick(50);
      click('#search');
      await tick(50);
      expect(tip()?.textContent).toContain('Pick one');
      click('#option');
      await tick(100);
      expect(title()).toBe('Done');
    });

    it('goes on from a field with Next once something is typed', async () => {
      document.body.innerHTML = '<input id="name" data-tour="name" />';
      const { calls } = play([
        { anchorId: 'name', title: 'Name it', advance: 'interaction', gate: { click: true } },
        { title: 'Done' },
      ]);
      await tick(50);
      click('#name');
      await tick(50);
      expect(tip()?.textContent).toContain('Name it');
      expect(button('Next').disabled).toBe(true);
      const input = document.getElementById('name') as HTMLInputElement;
      input.value = 'Churn';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      expect(button('Next').disabled).toBe(false);
      button('Next').click();
      await tick(100);
      expect(title()).toBe('Done');
      expect(calls.steps).toEqual([0, 1]);
    });

    it('keeps Enter in a typing step from reaching the page', async () => {
      document.body.innerHTML = '<form id="f"><input id="name" data-tour="name" /></form>';
      const submitted = vi.fn();
      document.getElementById('f')!.addEventListener('keydown', submitted);
      play([{ anchorId: 'name', title: 'Name it', advance: 'interaction', gate: { input: true } }, { title: 'Done' }]);
      await tick(50);
      const input = document.getElementById('name') as HTMLInputElement;
      input.value = 'Churn';
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await tick(100);
      expect(submitted).not.toHaveBeenCalled();
      expect(title()).toBe('Done');
    });

    it('opens the picker again when a stray click closes it', async () => {
      document.body.innerHTML = '<button data-tour="trigger">Pick</button>';
      const trigger = document.querySelector('[data-tour="trigger"]') as HTMLButtonElement;
      trigger.addEventListener('click', () => {
        document.body.insertAdjacentHTML('beforeend', '<div role="listbox" data-tour="panel"><button id="opt">A</button></div>');
      });
      play([
        { anchorId: 'panel', title: 'Pick one', advance: 'interaction', gate: { click: true }, prepare: [{ action: 'click', anchorId: 'trigger' }] },
        { title: 'Done' },
      ]);
      await tick(400);
      document.querySelector('[data-tour="panel"]')!.remove();
      await tick(1000);
      expect(document.querySelector('[data-tour="panel"]')).not.toBeNull();
      click('#opt');
      await tick(100);
      expect(title()).toBe('Done');
    });

    it('goes on when the highlighted button is clicked, or with Skip step', async () => {
      document.body.innerHTML = '<button data-tour="go">Go</button><button data-tour="again">Again</button>';
      play([
        { anchorId: 'go', title: 'Press it', advance: 'interaction', gate: { click: true } },
        { anchorId: 'again', title: 'Then this', advance: 'interaction', gate: { appear: 'loc:{}' } },
        { title: 'Done' },
      ]);
      await tick(50);
      click('[data-tour="go"]');
      await tick(100);
      expect(tip()?.textContent).toContain('Then this');
      button('Skip step').click();
      await tick(100);
      expect(title()).toBe('Done');
    });

    it('waits on the page, with nothing lit, for them to open one of their own', async () => {
      history.replaceState(null, '', '/briefs');
      play([
        { title: 'Open your brief', route: '/briefs', advance: 'interaction', allowSkip: false, gate: { route: { pattern: '/briefs/$briefId', not: ['/briefs/new'] } } },
        { title: 'Done', route: '/briefs/b1' },
      ], { navigate: (to: string) => { history.pushState(null, '', to); } });
      await tick(500);
      expect(tip()?.textContent).toContain('Open your brief');
      history.pushState(null, '', '/briefs/new');
      await tick(500);
      expect(title()).toBeUndefined();
      history.pushState(null, '', '/briefs');
      await tick(1000);
      expect(tip()?.textContent).toContain('Open your brief');
      history.pushState(null, '', '/briefs/b1');
      await tick(500);
      expect(title()).toBe('Done');
    });

    it('waits as long as it takes, and a required step cannot be skipped', async () => {
      document.body.innerHTML = '<button data-tour="go">Go</button>';
      play([
        { anchorId: 'go', title: 'Do it', advance: 'interaction', allowSkip: false, gate: { appear: 'loc:{"testid":"later"}' } },
        { title: 'Done' },
      ]);
      await tick(180000);
      expect(tip()?.textContent).toContain('Do it');
      expect(button('Skip step').style.display).toBe('none');
    });

    it('waits for an address choice to settle', async () => {
      document.body.innerHTML = '<input data-tour="q" />';
      play([
        { anchorId: 'q', title: 'Search', advance: 'interaction', gate: { route: { param: 'q' } } },
        { title: 'Done' },
      ]);
      await tick(50);
      history.replaceState(null, '', '?q=c');
      await tick(300);
      history.replaceState(null, '', '?q=ch');
      await tick(300);
      expect(title()).toBeUndefined();
      await tick(400);
      expect(title()).toBe('Done');
    });
  });
});
