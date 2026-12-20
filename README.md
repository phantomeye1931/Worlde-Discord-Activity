# GLaDOS Wordle
The daily Wordle as a Discord Activity, with everyone's boards side by side and a live bridge back to the [GLaDOS bot](https://github.com/snowy-shack/GLaDOS-Discord-Bot).

The word is the real NYT solution for the day, so a `4/6` here means the same thing as a `4/6` anywhere else. Players watch each other type in real time, as colors only. Letters stay hidden until you have both finished.

# Install
```bash
npm install

npm run build # Bundles src/game.js into public/dist/
npm run start # Builds, then serves on PORT (3001 by default)
```

Copy `.env.example` to `.env` and fill it in first. The Discord application needs its Activity URL mapping pointed at this server.

| Variable                | Required | What it does                                                                     |
|-------------------------|----------|----------------------------------------------------------------------------------|
| `DISCORD_CLIENT_ID`     | Yes      | Baked into the client bundle at build time, so rebuild after changing it         |
| `DISCORD_CLIENT_SECRET` | Yes      | Used to trade the Activity's OAuth2 code for an access token                      |
| `WORDLE_WS_TOKEN`       | Yes      | Shared secret the bot authenticates with on `/ws/bot`                             |
| `WORDLE_IMAGE_TOKEN`    | No       | Image endpoints only, for a beta bot that must not take over the bridge           |
| `PORT`                  | No       | Defaults to 3001                                                                  |
| `PUPPETEER_EXECUTABLE_PATH` | No   | Only needed when Puppeteer's bundled Chromium isn't available                     |

# How it works
`server.js` is one Express app with two WebSocket servers hanging off the same HTTP server, dispatched by path on upgrade.

`/ws/game` is the player bridge. Every client authenticates with its Discord access token, which the server resolves to a user id itself. A client-supplied id would let anyone corrupt someone else's streak. After that the client sends a `board_update` on every keystroke, and the server fans out a `player_update` to everyone else in the room.

What that update contains depends on who is receiving it. Colors and the count of letters typed so far go to everyone. Actual letters go out only to players who have finished their own game, and only for boards that are also finished. Finish your game and the server resends your roster with the letters filled in.

`/ws/bot` is the bot bridge. GLaDOS connects with `WORDLE_WS_TOKEN` and gets `game_finished` and `player_moved` events pushed to it. It answers `get_streak` requests. Only one bot holds the bridge at a time, the latest to authenticate wins, which is why a beta bot should get `WORDLE_IMAGE_TOKEN` instead.

Today's games live in memory and get written to `data/YYYY-MM-DD.json` whenever someone finishes, so a restart mid-day picks up where it left off.

The day rolls over at midnight UTC. `/api/word` says which day its word is for, and the client sends that date along with its board, so a game only ever counts for its own day. At midnight the server clears the boards of everyone who's still connected and sends them a `new_day`. Clients without any guesses switch to the new word by themselves. A game that's already going can be finished, but isn't saved or reported to the bot, and the new Wordle is there after reopening.

Puppeteer renders the shareable result images by screenshotting a page built from `public/game.css`, which is why they look like the game instead of like a separate chart. `API.md` documents the image endpoints and `/api/results`.

# Version strings
The bot sidebar in-game shows `HTML v1.6 / CSS v1.8 / JS v1.5`. Each one is bumped by hand in its own file, and they're there to catch a stale cache. If the numbers on screen don't match the numbers in the source, Discord is serving an old build.

The stylesheet and script are linked as `game.css?v=1.8` and `dist/game.js?v=1.5`, so bump those queries alongside the matching version string or Discord keeps serving the old file.

# Changelog

## Release 1.3.0 - December 20th 2026
### Changes
- The stats image puts the total and 30 day averages side by side, shows the longest streak and has a flame next to the current one
- Players without enough games for a server rank now see the minimum in its place

## Release 1.2.0 - December 20th 2026
### Changes
- New `/api/stats-image` endpoint, which draws a player's stats and solve graph in the game's style for `/wordle stats`

## Release 1.1.5 - December 20th 2026
### Changes
- The loading spinner is round again

## Release 1.1.4 - December 20th 2026
### Fixes
- A dropped connection no longer messes up a half-typed word. Discord drops idle connections after about two minutes, after which the next letter landed in the first box
- Guesses made while the connection is down are kept and sent once it's back, also after a server restart
- A finished game is reported again if that failed the first time, and never counts twice
- An old connection closing late no longer disconnects the player's new one

## Release 1.1.3 - December 20th 2026
### Changes
- No more rounded corners: the result bar, buttons, keys, messages, avatars and player cards are all square. The result images use the same stylesheet, so they are too
- The keyboard keeps its colors once you've finished and is only slightly transparent
### Fixes
- A game that ran past midnight UTC was saved as the new day's game, so its player couldn't play that day's Wordle. It can still be finished, but doesn't count for stats or streaks, and the game says so
- Opening the game before midnight and starting after it gives you the new word instead of yesterday's
- Yesterday's boards no longer stay in the players list after midnight, and having finished yesterday no longer reveals today's word there

## Release 1.1.2 - December 20th 2026
### Fixes
- The round buttons in the top corners no longer cover the first row of the board on phones and in narrow windows. Where there's no room next to the board, it now starts below them

## Release 1.1.1 - December 19th 2026
### Fixes
- Reopening a finished game could show no result and leave the keyboard usable, because Discord paired the new page with the old cached script. The script now has a `?v=` cache-bust, like the stylesheet

## Release 1.1.0 - December 19th 2026
### Changes
- Finishing today's game reveals the letters behind every other finished board in the sidebar. Games still in progress stay colors-only, so nobody gets spoiled
- Each player card now shows their score once they're done, `4/6` or `X/6`
- The keyboard greys out and stops responding once you've finished
- New `Copy result` button, which copies the same text Wordle's own share button produces, down to the comma in the puzzle number
- Toasts like `Splendid` now float over the middle of the board instead of the top of the screen, where Discord's overlay was covering them on some devices. The final score also stays on screen in a bar under the board, so it can't be missed
- The players list is two columns wide on desktop, and on mobile it slides in as a drawer instead of disappearing. The bot sidebar does the same
- `/api/word` returns the NYT puzzle number alongside the solution

## Earlier - November 2026
Everything before this release shipped unversioned over two days in November.
- Initial bridge: WebSocket protocol, streak endpoints, merged Activity auth
- Live multiplayer board sync and persistent daily results
- Guess color rows included in the finished-game report to the bot
- Loading-phase errors surfaced in the UI instead of only in the console
- `/api/results-image` and `/api/player-image`, always rendered 16:9, with an image-only API token
- Grid columns picked to fill the 16:9 frame, guild avatars, and score sorting
- `/api/results`, returning a day's raw results as JSON
- PiP layout for windows under 400px tall, and a `?v=` cache-bust on the stylesheet
