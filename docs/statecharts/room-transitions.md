# Statechart: room transitions and the entrance

How the room moves between the menu (the house) and a room (an artifact or a circle), as it works on `main` today.

Code: `src/ui/doorway.js` (`atMenu`, `adeOf`, `entryFrom`, `bindDoorway`), `src/ui/stay.js` (the held scene), `src/ui/door-shut.js` (the line posted when the door shuts).
Tests: [test/room-door-statechart.test.js](../../test/room-door-statechart.test.js).

**Scope note.** The open wave PRs rewrite this area: #255 (crossing: themed doorway transitions in `src/ui/wave/crossing/transitions.js`), #262 (rooms) and #264 (stage, the living entrance). This chart and its tests cover `doorway.js` as merged. The entrance itself (the wave scene, `skipEntrance`) is mapped below but has no tests yet, because its code is changing under those PRs. Add the entrance tests after they merge.

## Places

```mermaid
stateDiagram-v2
  state "menu (#/, #/inbox)" as menu
  state "artifact (#/agents/:id)" as artifact
  state "circle (#/threads/:id)" as circle
  state "other (#/acp, #/brief, ...)" as other
  [*] --> menu
  menu --> artifact: DOOR plays (artifact)
  menu --> circle: DOOR plays (circle)
  artifact --> circle: no door
  circle --> artifact: no door
  artifact --> menu: no door
  circle --> menu: no door
  menu --> other: no door
  other --> menu: no door
```

## The door

```mermaid
stateDiagram-v2
  [*] --> closed
  closed --> swinging: click on [data-door] while on the menu, or a hash move menu to room
  swinging --> swinging: any second trigger within 780 ms (refused, no second door)
  swinging --> closed: 780 ms timer: overlay removed, is-doorway and data-door cleared, "The door is shut." posted
  note right of swinging
    A click sets `pending`, so the hash move that follows it
    does not play a second door.
  end note
```

## Illegal transitions (each is a test)

| From | Event | Must not happen |
|---|---|---|
| a room (artifact or circle) | move to another room | a door plays |
| any place | move back to the menu | a door plays |
| swinging | a second trigger within `DOOR_MS` | a second door |
| swinging | the timer fires | the `#doorway` overlay, `is-doorway` or `data-door` remains (a stuck door) |
| menu | a door click and its own hash move | two doors |

## Open question

`onClick` sets `pending = true` only for a door that opens here: `opensHere = nodeName !== 'A' || !target`. A link with a `target` never sets it. When a here-door's navigation is cancelled, for example by a handler that calls `preventDefault`, no hash move follows and `pending` stays set. The next real move from the menu into a room then plays no door. The test `a cancelled door click does not swallow the next real door` is marked `todo` until Warren decides who fixes it: #255, which replaces the doorway, or a follow-up once #255 lands. Not this PR.

## The entrance (mapped, tests pending #255, #262 and #264)

```mermaid
stateDiagram-v2
  [*] --> entrance: first load, skipEntrance = false
  [*] --> house: first load, skipEntrance = true
  entrance --> house: enter (click, key), the scene is served
  house --> entrance: Entrance button in a thread header
  entrance --> entrance: reduced motion: same states, no animation
```

The invariants to test once the wave lands:

- the entrance never traps focus;
- `skipEntrance` survives a reload (see `test/wave-settings-property.test.js` for the settings side);
- "a click enters the chat once" holds for the new crossing as well.
