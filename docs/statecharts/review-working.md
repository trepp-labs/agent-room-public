# Statechart: a task through review, and the seat's `working` state

A coordinator task that a seat claims, runs, and hands in for review. The seat reads `working` only while it holds a lease.

Code: `src/coordinator/coordinator.js` (`claim`, `review`, `accept`, `complete`, `cancel`, `block`, `slip`, `clearSlip`, `setKilled`), `src/house/seat-glance.js` (`/api/seat-glance`), and `src/house/room-scene.js` (`/api/room-scene`, `TASK_ACTIVITY`).
Tests: [test/review-working-statechart.test.js](../../test/review-working-statechart.test.js).

```mermaid
stateDiagram-v2
  [*] --> waiting: created with unmet needs
  [*] --> ready: created
  waiting --> ready: needs done
  ready --> claimed: claim (seat reads WORKING)
  claimed --> claimed: renew / heartbeat / progress
  claimed --> ready: release, or lease expires
  claimed --> review: review (lease dropped; seat reads waiting / idle)
  claimed --> done: complete
  claimed --> failed: fail
  claimed --> blocked: block on an open card
  claimed --> blocked: slip (blockedOn null, open slip)
  claimed --> stopped: kill switch ON
  stopped --> ready: kill switch OFF, needs met
  stopped --> waiting: kill switch OFF, needs unmet
  blocked --> ready: card answered / slip cleared, needs met
  blocked --> waiting: card answered / slip cleared, needs unmet
  review --> done: accept (the only step from review to done)
  review --> claimed: claim by the assigned seat (open question, see below)
  done --> [*]
```

**Cancel** is left off the diagram to keep it readable. `cancel()` refuses only `done`: every other status, including `failed`, `stopped`, `blocked`, `waiting`, `review` and `canceled` itself, goes to `canceled`. So `failed` is not terminal, and `done` is the only state nothing leaves.

## What each place shows for a seat

| Task status | `/api/seat-glance` | `/api/room-scene` activity |
|---|---|---|
| claimed (lease live) | `working` | `working` |
| review | `idle` (or `working` only if a wake or mention is pending) | `waiting` |
| done | `idle` | not `working` |

The two projections use different words for review: `idle` in the glance and `waiting` in the scene. Neither says `working`, and that is the invariant under test. Making the glance also say `waiting` would be a product choice, so it is not changed here.

## Illegal transitions (each is a test)

| From | Event | Must not happen |
|---|---|---|
| review | complete, renew, heartbeat, progress, fail, block, release or review with the old lease token | any move; the server returns 409 `claim lost` |
| review | another seat claims | the server returns 403 `assigned` |
| review | kill switch on/off, restart | the task leaves review, or the seat reads `working` |
| ready, claimed | accept | the server returns 409 `not in review` |
| done | accept again | the server returns 409 |

## Open question for Warren

The assigned seat can **re-claim a task in review** (review → claimed) and then `complete` it, which reaches `done` without an accept. This contradicts the code comment "Accept is the only step from review to done". It may be meant as a "changes requested, rework" path. If so, the comment and this chart should say that. If not, `claim` should refuse a task in `review`. The test `a task waiting on review cannot reach done without an accept` is marked `todo` until Warren decides. It reports the gap without failing the suite.
