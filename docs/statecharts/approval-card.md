# Statechart: the yes/no approval card

A yes/no card that a seat opens in a sitting (a one-seat chat), and that Warren answers. It is a pick, never an approval of a gate: it cannot spend, contact or share.

Code: `src/coordinator/coordinator.js` (`openCard`, `answerCard`), `src/api/sitting-cards.js` (the sitting routes), `src/ui/sitting-card.js` (the painted card), and `src/ui/app.js` (`paintSitting`, the `card` event).
Tests: [test/approval-card-statechart.test.js](../../test/approval-card-statechart.test.js).

## The stored card

```mermaid
stateDiagram-v2
  [*] --> open: seat opens a card in a live sitting (POST /api/chats/:id/cards)
  open --> open: any room activity (see list)
  open --> answered: Warren picks yes or no
  answered --> answered: the same pick again (repeat, no change)
  answered --> [*]
  note right of open
    Only Warren's own answer leaves open.
    Archiving the sitting hides the card and refuses answers (409),
    but the card stays open and comes back on restore.
  end note
```

**Legal events in `open`, none of which may change the card:**

- an agent posts in the room
- a wake is queued
- another card opens in the sitting or the room
- Warren answers a different card
- Warren skips or un-skips another inbox row
- the kill switch goes on and off
- another thread is archived and restored
- the room restarts

**Illegal transitions (each is a test):**

| From | Event | Must not happen |
|---|---|---|
| open | any room activity above | leaves `open`, drops out of the sitting list, or stops waiting in the inbox |
| open | an agent answers (`by: claude`) | anything but 403 |
| open | an answer while the sitting is archived | anything but 409, and the card must stay open |
| answered | a different pick | the answer changes. The server returns 409. |
| answered | any room activity | the status or answer changes |

## The painted card (UI)

```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> answering: Warren clicks Yes or No (root.dataset.busy = 1)
  answering --> answering: a repaint (card event or room post) replaces the article
  answering --> idle: the answer settles, ok or failed (busy cleared ALWAYS)
  answering --> answering: a click on any card is refused while busy
```

**Bug found while mapping this, and fixed in the same PR:** `onAnswer` repaints the sitting, and so does the `card` event. Either repaint detaches the clicked article. The `finally` block returned early for a detached article, before it cleared `root.dataset.busy`. The lock stayed set, so after the first answer every later Yes/No in every sitting did nothing until a reload. A room post that repainted during an answer had the same effect: the pending card was killed. The lock is now cleared whatever happened to the article.
