import 'dotenv/config';
import express from 'express';
import { ANSWERS } from './src/words.js';
import { initBotBridge, reportGameFinished, reportPlayerMoved, requestStreak } from './src/botBridge.js';
import { initGameBridge } from './src/gameBridge.js';
import { getAllPlayersForDate, getPlayer, getWordleNumber, loadToday, setWordleNumber, todayKey } from './src/playerStore.js';
import { renderResultsImage, renderPlayerImage } from './src/renderResultImage.js';
import { renderStatsImage } from './src/renderStatsImage.js';

const app = express();
app.use(express.json());
// The Activity always opens the root URL, serve the game there instead of looking for index.html
app.use(express.static('public', { index: 'game.html' }));

// Resolving a Discord access_token to a user id via Discord's API on every call would get rate-limited fast
const discordIdCache = new Map(); // access_token -> { discordId, expiresAt }
const DISCORD_ID_CACHE_MS = 5 * 60 * 1000;

// Never trust a client-supplied discord id, it's trivially spoofable and would let one player corrupt another's streak
async function resolveDiscordId(accessToken) {
  const cached = discordIdCache.get(accessToken);
  if (cached && cached.expiresAt > Date.now()) return cached.discordId;

  const response = await fetch('https://discord.com/api/users/@me', {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!response.ok) return null;

  const { id } = await response.json();
  discordIdCache.set(accessToken, { discordId: id, expiresAt: Date.now() + DISCORD_ID_CACHE_MS });
  return id;
}

// A guild-specific avatar, null if the member has none set (falls back to their global avatar elsewhere)
async function resolveGuildAvatar(accessToken, guildId) {
  try {
    const response = await fetch(`https://discord.com/api/users/@me/guilds/${guildId}/member`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!response.ok) return null;

    const member = await response.json();
    return typeof member.avatar === 'string' ? member.avatar : null;
  } catch (err) {
    console.error('Failed to resolve guild avatar', err);
    return null;
  }
}

function bearerToken(req) {
  const header = req.get('authorization') ?? '';
  return header.startsWith('Bearer ') ? header.slice(7) : null;
}

// Exchange the OAuth2 code the frontend got from Discord for an access token
app.post('/api/token', async (req, res) => {
  const response = await fetch('https://discord.com/api/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.DISCORD_CLIENT_ID,
      client_secret: process.env.DISCORD_CLIENT_SECRET,
      grant_type: 'authorization_code',
      code: req.body.code,
    }),
  });

  const data = await response.json();
  res.send({ access_token: data.access_token });
});

// Wordle No. 0 was June 19th 2021, only used to label a day NYT didn't answer for
const WORDLE_EPOCH_MS = Date.UTC(2021, 5, 19);

function wordleNumberFor(date) {
  return Math.round((Date.parse(`${date}T00:00:00Z`) - WORDLE_EPOCH_MS) / 86400000);
}

// Today's official NYT Wordle solution, with a random fallback if NYT is unreachable
app.get('/api/word', async (req, res) => {
  const date = todayKey(); // The client sends this back with its board, so a game can't end up under another day

  try {
    const response = await fetch(`https://www.nytimes.com/svc/wordle/v2/${date}.json`);
    if (!response.ok) throw new Error(`NYT responded with ${response.status}`);
    const data = await response.json();
    if (typeof data.days_since_launch === 'number') {
      void setWordleNumber(date, data.days_since_launch);
    }
    // Only NYT's own number gets persisted, a derived one would mislabel the result images
    res.send({
      date,
      word: data.solution.toUpperCase(),
      wordleNumber: typeof data.days_since_launch === 'number' ? data.days_since_launch : wordleNumberFor(date),
    });
  } catch (err) {
    console.error('Failed to fetch NYT Wordle word, falling back to random', err);
    const word = ANSWERS[Math.floor(Math.random() * ANSWERS.length)].toUpperCase();
    res.send({ date, word, wordleNumber: wordleNumberFor(date) });
  }
});

// Your streak + the server's streak, shown when a player's game page loads
app.get('/api/streak', async (req, res) => {
  const discordId = await resolveDiscordId(bearerToken(req) ?? '');
  if (!discordId) return res.status(401).send({ error: 'Invalid or missing access token' });

  const streak = await requestStreak(discordId);
  res.send(streak ?? { playerStreak: null, serverStreak: null });
});

const reportedOn = new Map(); // discordId -> day of their last reported game, the bot would add a repeat to the streak again

// The final board can still be on its way if the player's socket is reconnecting, and the bot draws its image from it
async function reportOnceBoardIsIn(discordId, guesses, finished, rows) {
  for (let i = 0; i < 10 && !getPlayer(discordId)?.gameOver; i++) await new Promise((r) => setTimeout(r, 1000));
  reportGameFinished(discordId, guesses, finished, rows);
}

// Reports a finished game to the bot; fire-and-forget, the browser doesn't wait on bot delivery
app.post('/api/game-finished', async (req, res) => {
  const discordId = await resolveDiscordId(bearerToken(req) ?? '');
  if (!discordId) return res.status(401).send({ error: 'Invalid or missing access token' });

  const { date, guesses, finished, rows } = req.body;
  const day = typeof date === 'string' ? date : todayKey();
  if (reportedOn.get(discordId) === day) return res.send({ ok: true, counted: true }); // A retry, the first one did arrive

  // Finished after midnight UTC, the bot would count it as today's game
  const counted = day === todayKey();
  if (counted) {
    reportedOn.set(discordId, day);
    void reportOnceBoardIsIn(discordId, guesses, finished, rows);
  }
  res.send({ ok: true, counted });
});

// Image endpoints accept the bot bridge token, or WORDLE_IMAGE_TOKEN: an image-only token for e.g. a beta bot,
// which must not get the bridge token since the last bot to authenticate on /ws/bot takes over the bridge
function isImageAuthorized(req) {
  const token = bearerToken(req);
  if (!token) return false;
  return [process.env.WORDLE_WS_TOKEN, process.env.WORDLE_IMAGE_TOKEN].some((t) => t && t === token);
}

// Bot-only: renders a shareable results image (see preview.png/preview2.png) for a given day
app.get('/api/results-image', async (req, res) => {
  if (!isImageAuthorized(req)) {
    return res.status(401).send({ error: 'Invalid or missing token' });
  }

  const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date
    : new Date().toISOString().slice(0, 10);
  const guildId = typeof req.query.guildId === 'string' ? req.query.guildId : null;

  try {
    const png = await renderResultsImage(date, guildId);
    res.set('Content-Type', 'image/png');
    res.send(png);
  } catch (err) {
    console.error('Failed to render results image', err);
    res.status(500).send({ error: 'Failed to render image' });
  }
});

// Bot-only: the raw results for a given day, the same records the results image is drawn from - so the bot
// can list who played without keeping its own copy. Guess counts only, never the words: today's would spoil the answer
app.get('/api/results', async (req, res) => {
  if (!isImageAuthorized(req)) {
    return res.status(401).send({ error: 'Invalid or missing token' });
  }

  const date = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date)
    ? req.query.date
    : new Date().toISOString().slice(0, 10);

  try {
    const players = [...(await getAllPlayersForDate(date))]
      .filter(([, record]) => (record.guesses?.length ?? 0) > 0)
      .map(([discordId, record]) => ({
        discordId,
        displayName: record.displayName ?? null,
        guesses: record.guesses.length,
        gameOver: Boolean(record.gameOver),
        won: Boolean(record.won),
      }));

    res.send({ date, wordleNumber: await getWordleNumber(date), players });
  } catch (err) {
    console.error('Failed to load results', err);
    res.status(500).send({ error: 'Failed to load results' });
  }
});

// Bot-only: renders a single player's results image for today, blank board if they haven't guessed yet.
// displayName/avatarHash are only used as a fallback, when the player has no record for today at all
app.get('/api/player-image', async (req, res) => {
  if (!isImageAuthorized(req)) {
    return res.status(401).send({ error: 'Invalid or missing token' });
  }

  const discordId = typeof req.query.discordId === 'string' ? req.query.discordId : null;
  if (!discordId) return res.status(400).send({ error: 'Missing discordId' });
  const guildId = typeof req.query.guildId === 'string' ? req.query.guildId : null;

  try {
    const png = await renderPlayerImage(discordId, guildId, {
      displayName: typeof req.query.displayName === 'string' ? req.query.displayName : null,
      avatarHash: typeof req.query.avatarHash === 'string' ? req.query.avatarHash : null,
      guildAvatarHash: typeof req.query.guildAvatarHash === 'string' ? req.query.guildAvatarHash : null,
    });
    res.set('Content-Type', 'image/png');
    res.send(png);
  } catch (err) {
    console.error('Failed to render player image', err);
    res.status(500).send({ error: 'Failed to render image' });
  }
});

// A non-negative number from the query string, null when it's missing or anything else
function queryNumber(value) {
  return typeof value === 'string' && /^\d{1,9}(\.\d{1,4})?$/.test(value) ? Number(value) : null;
}

// Bot-only: renders a player's all-time stats. Those live with the bot, so it sends along every number
app.get('/api/stats-image', async (req, res) => {
  if (!isImageAuthorized(req)) {
    return res.status(401).send({ error: 'Invalid or missing token' });
  }

  const text = (key) => (typeof req.query[key] === 'string' ? req.query[key] : null);
  const discordId = text('discordId');
  if (!discordId) return res.status(400).send({ error: 'Missing discordId' });

  const solves = (text('solves') ?? '').split(',').map(queryNumber);
  if (solves.length !== 6 || !solves.every(Number.isInteger)) {
    return res.status(400).send({ error: 'solves must be 6 comma-separated counts' });
  }

  const decimals = (key, digits) => queryNumber(req.query[key])?.toFixed(digits) ?? null;

  try {
    const png = await renderStatsImage({
      discordId,
      solves,
      guildId: text('guildId'),
      displayName: text('displayName'),
      avatarHash: text('avatarHash'),
      guildAvatarHash: text('guildAvatarHash'),
      games: queryNumber(req.query.games),
      streak: queryNumber(req.query.streak),
      lastScore: queryNumber(req.query.lastScore),
      longestStreak: queryNumber(req.query.longestStreak),
      rank: queryNumber(req.query.rank),
      rankMinGames: queryNumber(req.query.rankMinGames),
      participation: decimals('participation', 1),
      average: decimals('average', 2),
      recentAverage: decimals('recentAverage', 2),
    });
    res.set('Content-Type', 'image/png');
    res.send(png);
  } catch (err) {
    console.error('Failed to render stats image', err);
    res.status(500).send({ error: 'Failed to render image' });
  }
});

// In case the process restarted mid-day, pick up wherever today's save file left off
await loadToday();

// Broken JSON, an oversized body or an odd header is the sender's mistake: answer it, but don't log it as our error
app.use((err, req, res, next) => {
  const status = err.status ?? err.statusCode;
  if (res.headersSent || !(status >= 400 && status < 500)) return next(err);
  res.status(status).send({ error: 'Invalid request' });
});

const port = process.env.PORT || 3001;
const httpServer = app.listen(port, () => console.log(`Listening on http://localhost:${port}`));

// Both wss instances are noServer: true, dispatch by path ourselves so they can share this one httpServer
const botWss = initBotBridge();
const gameWss = initGameBridge(resolveDiscordId, requestStreak, resolveGuildAvatar, reportPlayerMoved);

httpServer.on('upgrade', (req, socket, head) => {
  // Not new URL(): that throws on addresses like '//', which would take the whole server down
  const pathname = req.url.split('?')[0];

  if (pathname === '/ws/bot') {
    botWss.handleUpgrade(req, socket, head, (ws) => botWss.emit('connection', ws, req));
  } else if (pathname === '/ws/game') {
    gameWss.handleUpgrade(req, socket, head, (ws) => gameWss.emit('connection', ws, req));
  } else {
    socket.destroy();
  }
});
