import { WebSocketServer } from 'ws';
import { getPlayer, upsertPlayer, saveIfFinished, getAllPlayers, todayKey } from './playerStore.js';

const STATES = ['correct', 'present', 'absent'];
const ROWS = 6;
const COLS = 5;

const rooms = new Map(); // instanceId -> Map<discordId, { ws, displayName, avatarHash, streak, rows, guesses, typingCol, gameOver }>
let roomsDate = todayKey(); // the day those boards belong to

// Guess colors only, never letters, this is what gets shown in everyone else's sidebar
function sanitizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, ROWS).map((row) =>
    Array.isArray(row) ? row.slice(0, COLS).map((state) => (STATES.includes(state) ? state : null)) : []
  );
}

// Actual guessed words, only ever sent back to the player who made them, to rebuild their own board
function sanitizeGuesses(guesses) {
  if (!Array.isArray(guesses)) return [];
  return guesses
    .slice(0, ROWS)
    .map((g) => (typeof g === 'string' ? g.toLowerCase() : ''))
    .filter((g) => new RegExp(`^[a-z]{${COLS}}$`).test(g));
}

// How many letters are filled in the row being typed right now, never which letters
function sanitizeTypingCol(typingCol) {
  const n = Number(typingCol);
  return Number.isInteger(n) && n >= 0 && n <= COLS ? n : 0;
}

// Discord avatar hashes are a 32-char hex string, optionally "a_"-prefixed for animated ones
function sanitizeAvatarHash(hash) {
  return typeof hash === 'string' && /^a?_?[0-9a-f]{32}$/i.test(hash) ? hash : null;
}

function sanitizeGuildId(guildId) {
  return typeof guildId === 'string' && /^\d{15,25}$/.test(guildId) ? guildId : null;
}

function broadcast(instanceId, message, exceptWs) {
  broadcastEach(instanceId, () => message, exceptWs);
}

// Per-recipient, since what a client may see of a board depends on whether it finished today
function broadcastEach(instanceId, buildMessage, exceptWs) {
  const room = rooms.get(instanceId);
  if (!room) return;
  let sent = 0;
  let type = null;
  for (const viewer of room.values()) {
    if (viewer.ws === exceptWs || viewer.ws.readyState !== viewer.ws.OPEN) continue;
    const message = buildMessage(viewer);
    type = message.type;
    viewer.ws.send(JSON.stringify(message));
    sent++;
  }
  console.log(`[gameBridge] broadcast ${type} in room ${instanceId} -> ${sent} other client(s)`);
}

// Letters only go to a finished viewer, and only for boards that are finished themselves
function revealedGuesses(viewer, target) {
  return viewer.gameOver && target.gameOver ? target.guesses ?? [] : null;
}

// Everyone currently connected to this room, plus everyone who's played today but isn't connected right now
function rosterPayload(instanceId, viewerDiscordId) {
  const room = rooms.get(instanceId);
  const viewer = room?.get(viewerDiscordId) ?? { gameOver: false };
  const seen = new Set([viewerDiscordId]);
  const players = [];

  if (room) {
    for (const [discordId, player] of room) {
      if (seen.has(discordId)) continue;
      seen.add(discordId);
      players.push({
        discordId,
        displayName: player.displayName,
        avatarHash: player.avatarHash,
        streak: player.streak,
        rows: player.rows,
        guesses: revealedGuesses(viewer, player),
        typingCol: player.typingCol,
        active: true,
        gameOver: Boolean(player.gameOver),
        won: Boolean(player.won),
      });
    }
  }

  for (const [discordId, record] of getAllPlayers()) {
    if (seen.has(discordId)) continue;
    seen.add(discordId);
    players.push({
      discordId,
      displayName: record.displayName,
      avatarHash: record.avatarHash,
      streak: record.streak,
      rows: record.rows ?? [],
      guesses: revealedGuesses(viewer, record),
      typingCol: 0,
      active: false,
      gameOver: Boolean(record.gameOver),
      won: Boolean(record.won),
    });
  }

  return players;
}

// Players can stay connected past midnight UTC, but their boards are yesterday's from then on. Everyone starts over with an
// empty one, or those would pass for today's and having finished yesterday would reveal today's word
function rollOverRooms() {
  const today = todayKey();
  if (today === roomsDate) return;
  console.log(`[gameBridge] new day, clearing the boards of connected players (${roomsDate} -> ${today})`);
  roomsDate = today;

  for (const [instanceId, room] of rooms) {
    for (const player of room.values()) {
      Object.assign(player, { rows: [], guesses: [], typingCol: 0, gameOver: false, won: false });
    }
    broadcast(instanceId, { type: 'new_day', payload: { date: today } });
    for (const [discordId, { ws }] of room) {
      if (ws.readyState !== ws.OPEN) continue;
      ws.send(JSON.stringify({ type: 'roster', payload: { players: rosterPayload(instanceId, discordId) } }));
    }
  }
}

// noServer, dispatched manually in server.js alongside the bot bridge's wss, see botBridge.js for why
export function initGameBridge(resolveDiscordId, requestStreak, resolveGuildAvatar, onPlayerMoved) {
  const wss = new WebSocketServer({ noServer: true });

  // Every handler below checks this too, the timer is for telling clients about the new day right away
  setInterval(rollOverRooms, 1000);

  wss.on('connection', (ws) => {
    let discordId = null;
    let instanceId = null;

    console.log('[gameBridge] connection opened, awaiting auth');

    const authTimeout = setTimeout(() => {
      if (!discordId) {
        console.log('[gameBridge] auth timed out after 5s, closing');
        ws.close(4001, 'unauthorized');
      }
    }, 5000);

    // Without a handler, one malformed frame takes the whole server down. ws closes the connection itself
    ws.on('error', (err) => console.log(`[gameBridge] connection dropped: ${err.code}`));

    ws.on('message', async (raw) => {
      let envelope;
      try {
        envelope = JSON.parse(raw);
      } catch {
        console.log('[gameBridge] received non-JSON message, ignoring');
        return;
      }
      if (envelope === null || typeof envelope !== 'object') return;

      if (envelope.type === 'auth' && !discordId) {
        const resolvedId = await resolveDiscordId(envelope.payload?.accessToken ?? '').catch((err) => {
          console.error('[gameBridge] could not ask Discord who this is', err);
          return null;
        });
        const requestedInstanceId = envelope.payload?.instanceId;

        if (!resolvedId) {
          console.log('[gameBridge] auth rejected: could not resolve discord id from access token');
          ws.close(4001, 'unauthorized');
          return;
        }
        if (typeof requestedInstanceId !== 'string' || !requestedInstanceId) {
          console.log(`[gameBridge] auth rejected for ${resolvedId}: missing/invalid instanceId (${JSON.stringify(requestedInstanceId)})`);
          ws.close(4001, 'unauthorized');
          return;
        }

        clearTimeout(authTimeout);
        discordId = resolvedId;
        instanceId = requestedInstanceId;
        const displayName = String(envelope.payload?.displayName ?? '?').slice(0, 32);
        const avatarHash = sanitizeAvatarHash(envelope.payload?.avatarHash);
        const guildId = sanitizeGuildId(envelope.payload?.guildId);
        const guildAvatarHash = guildId
          ? sanitizeAvatarHash(await resolveGuildAvatar(envelope.payload?.accessToken ?? '', guildId))
          : null;

        const streakData = await requestStreak(discordId);
        const streak = typeof streakData?.playerStreak === 'number' ? streakData.playerStreak : null;

        rollOverRooms();

        // Rejoining mid-day: pick up exactly where this player left off, so their board isn't reset
        const persisted = getPlayer(discordId);
        const rows = persisted?.rows ?? [];
        const guesses = persisted?.guesses ?? [];
        const gameOver = persisted?.gameOver ?? false;
        const won = persisted?.won ?? false;

        if (!rooms.has(instanceId)) rooms.set(instanceId, new Map());
        rooms.get(instanceId).set(discordId, { ws, displayName, avatarHash, guildId, guildAvatarHash, streak, rows, guesses, typingCol: 0, gameOver, won });

        console.log(`[gameBridge] ${discordId} (${displayName}) joined room ${instanceId}, now ${rooms.get(instanceId).size} player(s) in room, restored ${rows.length} row(s)`);

        // Only this client gets the actual letters, needed to rebuild its own board, never broadcast
        ws.send(JSON.stringify({ type: 'self_state', payload: { date: roomsDate, guesses, gameOver, won } }));
        ws.send(JSON.stringify({ type: 'roster', payload: { players: rosterPayload(instanceId, discordId) } }));
        broadcastEach(instanceId, (viewer) => ({
          type: 'player_update',
          payload: {
            discordId,
            displayName,
            avatarHash,
            streak,
            rows,
            guesses: revealedGuesses(viewer, { gameOver, guesses }),
            typingCol: 0,
            active: true,
            gameOver,
            won,
          },
        }), ws);
        return;
      }

      if (envelope.type === 'board_update' && discordId) {
        rollOverRooms();

        const player = rooms.get(instanceId)?.get(discordId);
        if (!player) {
          console.log(`[gameBridge] board_update from ${discordId} but no player record in room ${instanceId}`);
          return;
        }

        // A game from before midnight UTC. It can still be finished, but it must not take the place of today's
        const date = envelope.payload?.date;
        if (typeof date === 'string' && date !== roomsDate) {
          console.log(`[gameBridge] ignoring board_update from ${discordId}, that's the game of ${date}`);
          ws.send(JSON.stringify({ type: 'new_day', payload: { date: roomsDate } }));
          return;
        }

        // Already solved (or lost) today, a client replaying/resubmitting a new guess can't overwrite that
        if (player.gameOver) {
          console.log(`[gameBridge] ignoring board_update from ${discordId}, already finished today`);
          return;
        }

        const previousRowCount = player.rows.length;
        player.rows = sanitizeRows(envelope.payload?.rows);
        player.typingCol = sanitizeTypingCol(envelope.payload?.typingCol);
        const gameOver = Boolean(envelope.payload?.gameOver);
        const won = Boolean(envelope.payload?.won);
        const guesses = sanitizeGuesses(envelope.payload?.guesses);

        console.log(`[gameBridge] board_update from ${discordId}: ${player.rows.length} completed row(s), typingCol=${player.typingCol}, gameOver=${gameOver}`);

        player.gameOver = gameOver; // locks out any further board_update for the rest of today
        player.won = won;
        player.guesses = guesses;

        if (player.rows.length > 0) {
          upsertPlayer(discordId, {
            displayName: player.displayName,
            avatarHash: player.avatarHash,
            guildId: player.guildId,
            guildAvatarHash: player.guildAvatarHash,
            streak: player.streak,
            rows: player.rows,
            guesses,
            gameOver,
            won,
          });
          if (gameOver) saveIfFinished(discordId);
          // A newly completed row, not just typing - the final row is covered by game_finished instead
          else if (player.rows.length > previousRowCount) onPlayerMoved?.(discordId, player.rows.length);
        }

        // Just finished, so every already-finished board is theirs to look at now
        if (gameOver) {
          ws.send(JSON.stringify({ type: 'roster', payload: { players: rosterPayload(instanceId, discordId) } }));
        }

        broadcastEach(instanceId, (viewer) => ({
          type: 'player_update',
          payload: {
            discordId,
            displayName: player.displayName,
            avatarHash: player.avatarHash,
            streak: player.streak,
            rows: player.rows,
            guesses: revealedGuesses(viewer, player),
            typingCol: player.typingCol,
            active: true,
            gameOver: player.gameOver,
            won: player.won,
          },
        }), ws);
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimeout);
      if (!discordId || !instanceId) {
        console.log('[gameBridge] connection closed before auth completed');
        return;
      }
      rollOverRooms();

      const room = rooms.get(instanceId);
      if (room?.get(discordId)?.ws !== ws) return; // They already reconnected, this is just the old connection going away
      room.delete(discordId);
      if (room.size === 0) rooms.delete(instanceId);
      console.log(`[gameBridge] ${discordId} left room ${instanceId}`);

      // Played at least one row today: keep them visible, just mark offline instead of removing
      const persisted = getPlayer(discordId);
      if (persisted && persisted.rows?.length > 0) {
        broadcastEach(instanceId, (viewer) => ({
          type: 'player_update',
          payload: {
            discordId,
            displayName: persisted.displayName,
            avatarHash: persisted.avatarHash,
            streak: persisted.streak,
            rows: persisted.rows,
            guesses: revealedGuesses(viewer, persisted),
            typingCol: 0,
            active: false,
            gameOver: Boolean(persisted.gameOver),
            won: Boolean(persisted.won),
          },
        }), ws);
      } else {
        broadcast(instanceId, { type: 'player_left', payload: { discordId } }, ws);
      }
    });
  });

  return wss;
}
