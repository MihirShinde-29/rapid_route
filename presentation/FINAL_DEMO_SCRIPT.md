# Dispatch: final critique demo script

Group Rapid Route. Talk: 8 minutes, hard cap 10. Followed by Q&A.

| Part | Time |
|---|---|
| Overview and feature demo (video) | about 2.5 min |
| Challenge 1: traffic that makes way for emergency units | about 2.5 min |
| Challenge 2: a living city at a playable frame rate | about 2.5 min |
| Spare | about 0.5 min |

Play the demo as a recorded video and talk over it. Keep the live site open in another tab for questions.

## Recording setup

- Live site in Chrome, maximised, F11 for full screen, other tabs closed. Graphics **high**, volume about 80%.
- Record the **whole screen**, not the window: open drop-down lists are separate pop-ups that a window recording (Xbox Game Bar, Win+Alt+R) misses.
  - Snipping Tool: **Win+Shift+R**, choose full screen, turn sound on (speaker icon), Start. Clips go to `Videos\Screen Recordings`.
  - Or OBS Studio: Sources, +, Display Capture; keep Desktop Audio on; Start Recording.
- Speed keys: **1** = 1×, **2** = 2×, **3** = 5×, **4** = 20×, **5** = 60×, **6** = 300×.
- Record at **5×** (key 3), and at **2×** (key 2) for ride-alongs. Use 60× (key 5) to skip waiting, and cut those parts later.
- Aim for about 2 min 30 s of finished video.

Record in three sessions, each set up for its shots, rather than one long take.

**Session A: Dispatcher shift (shots 1–7 and 11)**

1. Console (F12): `localStorage.removeItem('dispatch.tutorialDone')`, then reload, so the tutorial shows.
2. Shot 1: before starting, drag to rotate and scroll to zoom over the city for 10 s.
3. Shot 2: Dispatcher, AM rush, Normal, Clear, then **Start shift** (the page reloads at 7:00).
4. Shots 3–5 in one take, on a **crash or fire call** (they need two units). If the first calls are medical or crime, send a unit with Enter at 5× and cut that part out; start recording the take at the chime of a crash or fire.
   1. Click the call in the list (the Enter/Tab tip appears). It shows "0/2".
   2. Press **2** for 2×.
   3. Press **Enter** to send the fastest unit. Enter then moves to the most urgent waiting call, so click the crash or fire again and press **Enter** for the second unit.
   4. Press **F** at once to ride along. Stay until cars pull over and a junction is held (about 20 s).
   5. **Esc**, click the call, and show "1/2" or "2/2 arrived" as the units reach it. Then **3** for 5×.
5. Shot 6: when a call is off screen, click its arrow at the map edge; the camera moves there.
6. Shot 7: press **C** to cycle the coverage map, then C until it is off.
7. Shot 11: press **End shift**; on the call map, hover over 2 or 3 calls.

Calls are random. If a two-unit or off-screen call is slow to come, record it in Session B instead.

**Session B: Sandbox, PM rush (shots 8 and 10)**

Sandbox lets you place calls; the nearest unit goes by itself.

1. Sandbox, PM rush, Clear, then Start (16:30).
2. Shot 10: open **Tools ▾**, choose **Fire call**, press **Place on map**, click a building. Zoom in and record the fire and the engines arriving; speed up (key 5) until it is out; record the charred building.
3. Shot 8: at 60× (key 5) run to about 18:15, then back to 5× (key 3). Zoom in on a street and record from about 18:20 to 18:50: the lanterns come on one by one and people walk by.

**Session C: Weather (shot 9)**

In the same Sandbox, zoom in on a busy street. Press **W** for rain (umbrellas, about 5 s), then **W** again for fog (about 5 s).

**Joining the clips**

Open Clipchamp (built into Windows 11), drag in the clips, and order them A1, A2, A3–5, A6, A7, B8, C9, B10, A11. Trim each to the shot list lengths, speed slow parts 2–4× (right-click, Speed), and export at 1080p. Give the voice-over live during the talk.

## Shot list

| # | Length | On screen | Voice-over |
|---|---|---|---|
| 1 | 10 s | The city from above at the AM rush, traffic moving | "This is Dispatch: a city with live traffic, and you run its emergency dispatch centre." |
| 2 | 15 s | Shift menu: mode, shift, difficulty, weather; press Start shift | "You pick the shift, the difficulty and the weather." |
| 3–5 | 50 s | A crash or fire call comes in with a chime; click it ("0/2"); the unit list sorted by arrival time; 2×, Enter, click the call again, Enter, then F to ride along; cars pulling over ahead; back to the call showing the units arriving | "Calls come in live. The fastest free unit is at the top, and Enter sends it. Crashes and fires need two units, so I send a second one the same way. With the siren on, traffic pulls over and junctions are held for the unit." (Leads into challenge 1.) |
| 6 | 10 s | An off-screen call: the edge arrow; click it; the camera moves there | "Calls off screen are never lost." |
| 7 | 10 s | Coverage map (C) | "The coverage map shows where your units can reach in time." |
| 8 | 20 s | Dusk into night: lanterns coming on one by one, people walking, parked cars | "The city runs on its own: people and parked cars follow the time of day, and the street lights come on at dusk." |
| 9 | 10 s | Rain (people with umbrellas), then fog | "Weather slows the traffic and empties the streets." |
| 10 | 10 s | A building on fire, then charred after | "Fires leave their mark." |
| 11 | 15 s | End-of-shift call map; hover over a call | "At the end, every call on the map: in time, late or missed." |

## Material to capture for the challenge slides

**Challenge 1: traffic that makes way**

- The same street with a unit passing, normal view and Boids view (press B: yield reach, held junctions, steering arrows), side by side. In Sandbox, place a medical call far from a station (Tools ▾), ride along (F), record 10 s, press B, record 10 s more.
- A junction held for a unit.
- Evidence: all five playtesters noticed cars pulling over.

**Challenge 2: performance** (answers the instructor's feedback on reusing resources)

- The FPS and draw-call readout (top right of the map), before and after: a screenshot with Win+Shift+S. The before/after comparison images are made from the old and new builds under the same test setup.
- Numbers already measured (headless Chrome, our laptop):
  - shared instanced models for repeated props: overview 65 to 75 FPS, street level 80 to 92 FPS, triangles per frame 5.6 M to 4.6 M;
  - 1.5× resolution cap on 2× screens: overview about 45 to 68 FPS;
  - automatic graphics step-down after 5 s under 40 FPS.
- A screenshot of the step-down note on the map.
