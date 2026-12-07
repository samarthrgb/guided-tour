# @guided-tour-s4marth/core

Framework-agnostic runtime for a data-driven product-tour system. This is the
low-level engine — **most apps should use
[`@guided-tour-s4marth/react`](https://www.npmjs.com/package/@guided-tour-s4marth/react)**,
which wraps this with a `TourProvider` + `useTour()`.

Use `core` directly if you're integrating with a non-React app or building your
own bindings.

## Install

```bash
npm i @guided-tour-s4marth/core driver.js
```

Import driver.js's CSS once in your app entry: `import 'driver.js/dist/driver.css'`.

## What's inside

- **`playTour(opts)`** — plays a tour: runs each step's prepare path, resolves the
  target, animates the spotlight (single persistent driver.js instance), handles
  next/skip/close, emits telemetry.
- **Locator + signature targeting** (`locator.ts`) — `buildLocator(el)` (capture),
  `resolveLocator(loc)` (runtime, with self-heal), `encode/decodeLocator`,
  `getXPath`, `signatureMatches`, `waitForLocator`. A locator is encoded into a
  step's `anchorId` as `loc:<json>`; resolution tries `testid → domId → xpath`,
  then self-heals to a unique element matching the signature.
- **`parseTour` / `parseTours`** — zod-validate tour data.
- **`isTourEligible`** — evaluate route/role/version/flag conditions.
- **`SeenStore`** adapters + **telemetry** (`setTelemetryHandler`).

## Minimal usage

```ts
import { parseTours, playTour } from '@guided-tour-s4marth/core';
import 'driver.js/dist/driver.css';

const tours = parseTours(await fetch('/api/tours').then(r => r.json()));
await playTour({
  tour: tours[0],
  navigate: route => router.push(route),
  onComplete: () => markSeen(tours[0].id),
});
```

A step with no `anchorId` renders as a centered modal. A missing target waits about
3 s (6 s after a page change, up to 15 s while `isBusy()` says the app is still
loading), then shows the step's `fallbackBody` as a centered card that moves onto
the target if it appears; a step with no fallback is skipped. If every step is
missing, `onUnavailable` fires and the tour isn't marked complete.

### Steps the person acts on

`advance: 'interaction'` with a `gate` waits for the person, with no time limit:

- `gate.click`: a click on the target (a click into a text field or a native select
  does not count; a select counts on change).
- `gate.input`: the target is a field; a Next button turns on once it has text, and
  Enter works too.
- `gate.route.param`: an address parameter changes (settles for 0.6 s first).
- `gate.route.match`, or `gate.route.pattern` (`/briefs/$briefId`) with `not`
  (`['/briefs/new']`): the person opens a matching address. With no `anchorId` the
  card is centered with no dim, so the page stays usable.
- `gate.appear`: an element shows up.

Every such step shows "Skip step" unless `allowSkip: false`.

### Behaviour

- A click on the dim does nothing. Esc closes a menu or dialog the app has open
  first, then ends the tour. ✕ and "Skip tour" always end it.
- Menus and dialogs a step's `prepare` opened are closed when the tour moves past
  them or ends; an opener that is already open is not clicked again; a picker a
  stray click closed is opened again.
- Leaving the step's page pauses the tour with "Back to the tour" and "End tour".
- Back returns to the last step that was shown.

## License

MIT
