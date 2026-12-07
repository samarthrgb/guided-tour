# Changelog

## 0.3.0

Released with `@guided-tour-s4marth/react` and `@guided-tour-s4marth/recorder` 0.3.0.

Added
- `isBusy` player option: a missing target keeps waiting while the app is loading.
- `gate.input` (typing steps with Next), `gate.route.pattern` and `gate.route.not`.
- "Skip step" on steps the person acts on (`allowSkip: false` hides it).
- A step that waits on the page with no `anchorId` (centered card, no dim).
- Pause and resume when the person leaves the step's page.

Changed
- One bounded wait per step instead of up to twice the timeout; a fallback card
  moves onto its target when it appears.
- `gate.appear` no longer times out after two minutes.
- A click on the dim no longer ends the tour; Esc closes the app's open menu first.
- Menus and dialogs opened by `prepare` are closed when the tour moves on or ends,
  and an already open opener is not clicked again.
- Back skips steps that were never shown; the counter counts only shown steps.
- The target is followed when the page re-renders it; a card never lands in a corner.
- Reduced motion is respected everywhere; the action card is a labelled dialog and
  announces each step.

Fixed
- ✕, Skip tour and Esc work while the tour is between steps, and the tour no longer
  comes back after being closed there.
