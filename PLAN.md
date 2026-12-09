# Formula 0.1: plan

## Game
- [x] Time Trial mode with saved best laps and a live delta
- [x] Grand Prix weekend: practice, qualifying with a live ghost, lights-out start, race, podium
- [x] Seven real circuits at 1:1 scale from OpenStreetMap, with SRTM elevation
- [x] Twenty pure-pursuit AI cars on three difficulty levels, no rubber-banding
- [x] Procedural Web Audio engine sound
- [x] Speed-reactive racing line and live minimap

## Racing line rework
- [x] Finish and commit the driven racing line and runoff shoulder in js/track.js (uncommitted)
- [x] Commit test-track.mjs once the geometry check passes on all seven circuits
- [x] Re-check the README's Hard AI lap times after the centreline spacing fix

## Feedback round
- [x] PS4/PS5 controller support for driving (R2/L2/stick, Triangle reset, Options pause)
- [ ] Test the controller on a real pad, then commit
- [ ] Controller navigation in menus
- [x] Real banking: Zandvoort Hugenholtz 19° and Arie Luyendijk 18°, in mesh and physics
- [x] Car pitches and rolls with gradient and banking
- [x] Eau Rouge/Raidillon steepened to a real ~17% (SRTM flattened it to 12%)
- [x] Chase camera follows the road height, so climbs and crests read properly
- [ ] Any remaining terrain oddities (need specifics: which track, what looks wrong)
- [x] F1-shaped physics: traction then power-limited accel, downforce braking and grip
- [ ] Playtest the new handling; tune from feedback
- [x] Auto-reset after 5 s driving the wrong way

## Racing line v2
- [x] racingLine.js solver + speed limits from real physics, 2 m resample
- [x] F1-style chevron dashes, coloured per frame from the car's speed
- [x] Debug f01.place(lapMetres, kmh) and Node test incl. scripted lap on all 7 tracks
- [x] Screenshot-check the five Spa scenarios
- [x] Switch the AI onto the new line (Hard now ~1% off real pole)

## Real surroundings
- [x] Build script: OSM buildings, woods, scrub, water, sand, sea per circuit (Overpass)
- [x] Render them in scenery.js, themed props as fallback
- [x] Node check: no buildings on the road, track not in the sea
- [x] Build data for all seven circuits
- [ ] Look at each circuit in the browser and tune colours/density

## Release
- [x] Live on GitHub Pages with README, screenshots and licence credits
- [x] Live on Vercel (formula-0-1.vercel.app), auto-deploys from main
