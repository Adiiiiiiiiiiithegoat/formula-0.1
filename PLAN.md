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
- [ ] Re-check the README's Hard AI lap times after the centreline spacing fix

## Feedback round
- [x] PS4/PS5 controller support for driving (R2/L2/stick, Triangle reset, Options pause)
- [ ] Test the controller on a real pad, then commit
- [ ] Controller navigation in menus
- [ ] Fix the map bugs (need specifics: which track, what happens)
- [ ] Rework car handling to feel more like an F1 car

## Release
- [x] Live on GitHub Pages with README, screenshots and licence credits
- [x] Live on Vercel (formula-0-1.vercel.app), auto-deploys from main
