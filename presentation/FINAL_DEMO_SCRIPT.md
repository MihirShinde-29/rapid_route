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

- Live site in Chrome, window maximised, Graphics **high**, sound on (sirens and the call chime help).
- Clear the tutorial first if you want it in shot: console, `localStorage.removeItem('dispatch.tutorialDone')`.
- Start a shift: Dispatcher, AM rush, Normal, Clear.
- Record at 1× or 5×. Cut or speed up the waiting in editing (between calls, dusk coming on).
- Aim for about 2 min 30 s of finished video.

## Shot list

| # | Length | On screen | Voice-over |
|---|---|---|---|
| 1 | 10 s | The city from above at the AM rush, traffic moving | "This is Dispatch: a city with live traffic, and you run its emergency dispatch centre." |
| 2 | 15 s | Shift menu: mode, shift, difficulty, weather; press Start shift | "You pick the shift, the difficulty and the weather." |
| 3 | 20 s | A call comes in with a chime; click it; the unit list sorted by arrival time; press Enter | "Calls come in live. The fastest free unit is at the top, and Enter sends it." |
| 4 | 15 s | Press F to ride along behind the unit; cars pulling over ahead | "With the siren on, traffic pulls over and junctions are held for the unit." (Leads into challenge 1.) |
| 5 | 15 s | A crash or fire call showing "1/2 arrived"; send the second unit | "Crashes and fires need two units." |
| 6 | 10 s | An off-screen call: the edge arrow; click it; the camera moves there | "Calls off screen are never lost." |
| 7 | 10 s | Coverage map (C) | "The coverage map shows where your units can reach in time." |
| 8 | 20 s | Dusk into night: lanterns coming on one by one, people walking, parked cars | "The city runs on its own: people and parked cars follow the time of day, and the street lights come on at dusk." |
| 9 | 10 s | Rain (people with umbrellas), then fog | "Weather slows the traffic and empties the streets." |
| 10 | 10 s | A building on fire, then charred after | "Fires leave their mark." |
| 11 | 15 s | End-of-shift call map; hover over a call | "At the end, every call on the map: in time, late or missed." |

## Material to capture for the challenge slides

**Challenge 1: traffic that makes way**

- The same street with a unit passing, normal view and Boids view (press B: yield reach, held junctions, steering arrows), side by side.
- A junction held for a unit.
- Evidence: all five playtesters noticed cars pulling over.

**Challenge 2: performance** (answers the instructor's feedback on reusing resources)

- The FPS and draw-call readout (top right of the map), before and after.
- Numbers already measured (headless Chrome, our laptop):
  - shared instanced models for repeated props: overview 65 to 75 FPS, street level 80 to 92 FPS, triangles per frame 5.6 M to 4.6 M;
  - 1.5× resolution cap on 2× screens: overview about 45 to 68 FPS;
  - automatic graphics step-down after 5 s under 40 FPS.
- A screenshot of the step-down note on the map.
