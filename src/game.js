import $ from 'jquery';
import { DiscordSDK } from '@discord/embedded-app-sdk';
import { VALID_WORDS } from './words.js';

// Baked in at build time by build.js, not passed by Discord at runtime
const clientId = DISCORD_CLIENT_ID;

const ROWS = 6;
const COLS = 5;
const WIN_MESSAGES = ['Cheater.', 'Magnificent', 'Impressive', 'Splendid', 'Great', 'Phew'];
const RANK = { absent: 0, present: 1, correct: 2 };
const VALID_WORD_SET = new Set(VALID_WORDS);

let answer = null;
let wordleNumber = null;
let puzzleDate = null; // the UTC day that word is for
let serverDate = null; // the server's current day, ahead of puzzleDate once midnight UTC goes by
let tooLate = false; // midnight went by mid-game, so this one doesn't count
let row = 0;
let col = 0;
let gameOver = false;
let won = false;
let accessToken = null;
let instanceId = null;
let guildId = null;
let displayName = null;
let avatarHash = null;
let gameSocket = null;
let pendingSelfState = null; // self_state can arrive before /api/word resolves

const myRows = []; // states only, this is what other players see of my board
const myGuesses = []; // actual words, only ever sent back to rebuild my own board on rejoin

const $streakValues = $('.streak-value');
const $playersList = $('#playersList');
const $loadingScreen = $('#loadingScreen');

const $rows = $('.board-row');
const $keyboard = $('.keyboard');
const $keys = $('.key');
const $toastLayer = $('#toastLayer');
const $resultBar = $('#resultBar');
const $resultText = $('#resultText');
const $copyButton = $('#copyButton');

// Bump this string on every JS edit, if it doesn't match on screen the bundle is stale
$('#versionJs').text('JS v1.5');

function tileAt(r, c) {
  return $rows.eq(r).children().eq(c);
}

function keyAt(letter) {
  return $(`.key[data-key="${letter}"]`);
}

function ordinal(n) {
  return ['', '1st', '2nd', '3rd', '4th', '5th'][n];
}

/* Toasts */

const TOAST_MS = 1600;
const RESULT_TOAST_MS = 2600;
const NOTICE_TOAST_MS = 6000;

// Floated over the board, the top strip sits behind Discord's own overlay on some devices
function showToast(text, duration = TOAST_MS) {
  if (!text) return null;

  const $toast = $('<div class="toast"></div>').text(text);
  $toastLayer.append($toast);
  requestAnimationFrame(() => $toast.addClass('is-visible'));

  if (duration > 0) {
    setTimeout(() => {
      $toast.removeClass('is-visible');
      setTimeout(() => $toast.remove(), 200);
    }, duration);
  }

  return $toast;
}

let $status = null;

// Loading and error lines, which stay up until something replaces them
function setStatus(text) {
  if ($status) $status.remove();
  $status = showToast(text, 0);
}

/* Board */

function shakeRow() {
  const $row = $rows.eq(row);
  $row.addClass('is-shake');
  setTimeout(() => $row.removeClass('is-shake'), 400);
}

function addLetter(letter) {
  if (gameOver || !answer || col >= COLS) return;
  tileAt(row, col)
    .text(letter)
    .addClass('is-filled')
    .attr('aria-label', `${ordinal(col + 1)} letter, ${letter.toUpperCase()}`);
  col++;
  sendBoardUpdate();
}

function removeLetter() {
  if (gameOver || !answer || col <= 0) return;
  col--;
  tileAt(row, col)
    .text('')
    .removeClass('is-filled')
    .attr('aria-label', 'empty');
  sendBoardUpdate();
}

function currentGuess() {
  let guess = '';
  for (let c = 0; c < COLS; c++) guess += tileAt(row, c).text().toLowerCase();
  return guess;
}

function evaluateGuess(guess) {
  const result = new Array(COLS).fill('absent');
  const answerLetters = answer.split('');
  const guessLetters = guess.toUpperCase().split('');

  for (let i = 0; i < COLS; i++) {
    if (guessLetters[i] === answerLetters[i]) {
      result[i] = 'correct';
      answerLetters[i] = null;
      guessLetters[i] = null;
    }
  }

  for (let i = 0; i < COLS; i++) {
    if (guessLetters[i] == null) continue;
    const idx = answerLetters.indexOf(guessLetters[i]);
    if (idx !== -1) {
      result[i] = 'present';
      answerLetters[idx] = null;
    }
  }

  return result;
}

function upgradeKey(letter, state) {
  const $key = keyAt(letter);
  const current = ['correct', 'present', 'absent'].find((s) => $key.hasClass(`is-${s}`));
  if (current && RANK[current] >= RANK[state]) return;
  $key.removeClass('is-absent is-present is-correct').addClass(`is-${state}`);
}

// Slightly faded and unclickable once today's game is over, there's nothing left to type
function lockKeyboard() {
  $keyboard.addClass('is-disabled');
  $keys.prop('disabled', true);
}

const STAGGER = 150;
const FLIP_DURATION = 500;
const FLIP_HALF = FLIP_DURATION / 2;

function submitGuess() {
  if (gameOver || !answer) return;
  if (col < COLS) {
    shakeRow();
    showToast('Not enough letters');
    return;
  }

  const activeRow = row;
  const guess = currentGuess();

  if (!VALID_WORD_SET.has(guess)) {
    shakeRow();
    showToast('Not in word list');
    return;
  }

  const states = evaluateGuess(guess);
  myRows[activeRow] = states;
  myGuesses[activeRow] = guess;
  row++;
  col = 0;

  const isWin = guess.toUpperCase() === answer;
  const isLoss = !isWin && activeRow === ROWS - 1;
  if (isWin || isLoss) {
    gameOver = true;
    won = isWin;
  }

  sendBoardUpdate();

  states.forEach((state, c) => {
    const letter = guess[c];
    const $tile = tileAt(activeRow, c);
    setTimeout(() => {
      $tile.addClass('is-flip');
      setTimeout(() => {
        $tile
          .removeClass('is-filled')
          .addClass(`is-${state}`)
          .attr('aria-label', `${ordinal(c + 1)} letter, ${letter.toUpperCase()}, ${state}`);
        upgradeKey(letter, state);
      }, FLIP_HALF);
      setTimeout(() => $tile.removeClass('is-flip'), FLIP_DURATION);
    }, c * STAGGER);
  });

  if (!isWin && !isLoss) return;

  const totalDelay = (COLS - 1) * STAGGER + FLIP_DURATION;
  lockKeyboard();
  setTimeout(() => {
    showToast(isWin ? WIN_MESSAGES[activeRow] : `The word was ${answer}`, RESULT_TOAST_MS);
    showResult();
  }, totalDelay);
  reportGameFinished(isWin ? activeRow + 1 : ROWS, isWin);
}

function handleKey(key) {
  if (key === 'enter') {
    submitGuess();
  } else if (key === 'backspace') {
    removeLetter();
  } else if (/^[a-z]$/.test(key)) {
    addLetter(key);
  }
}

$keys.on('click', function () {
  handleKey($(this).data('key'));
});

$(document).on('keydown', (event) => {
  if (event.key === 'Enter') {
    handleKey('enter');
  } else if (event.key === 'Backspace') {
    handleKey('backspace');
  } else if (/^[a-zA-Z]$/.test(event.key)) {
    handleKey(event.key.toLowerCase());
  }
});

/* Result bar */

const SHARE_EMOJI = { correct: '🟩', present: '🟨', absent: '⬛' };

function scoreLabel(solved, guessCount) {
  return `${solved ? guessCount : 'X'}/${ROWS}`;
}

// Exactly what Wordle's own share button produces, dark-theme squares since that's the only theme here
function buildShareText() {
  const number = wordleNumber == null ? '' : ` ${wordleNumber.toLocaleString('en-US')}`;
  const grid = myRows
    .map((states) => states.map((state) => SHARE_EMOJI[state]).join(''))
    .join('\n');

  return `Wordle${number} ${scoreLabel(won, myRows.length)}\n\n${grid}`;
}

// The Activity iframe doesn't always get clipboard-write permission, execCommand still works there
async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Falls through to the textarea below
  }

  const $textarea = $('<textarea readonly></textarea>')
    .val(text)
    .css({ position: 'fixed', top: 0, opacity: 0, userSelect: 'text' }); // body sets user-select: none
  $('body').append($textarea);

  try {
    $textarea[0].select();
    $textarea[0].setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch (err) {
    console.error('Failed to copy result', err);
    return false;
  } finally {
    $textarea.remove();
  }
}

function showResult() {
  let headline = won ? WIN_MESSAGES[myRows.length - 1] : 'Out of guesses';
  if (tooLate) {
    headline = 'Too late';
    showToast('Too late to count, reopen for the new Wordle', NOTICE_TOAST_MS);
  }
  $resultText.text(`${headline} · ${scoreLabel(won, myRows.length)}`);
  $resultBar.prop('hidden', false);
}

$copyButton.on('click', () => {
  void copyToClipboard(buildShareText()).then((ok) => {
    showToast(ok ? 'Copied to clipboard' : "Couldn't copy, sorry");
  });
});

/* Sidebars */

const $botAvatarButton = $('#botAvatarButton');
const $botSidebar = $('#botSidebar');
const $playersButton = $('#playersButton');
const $playersSidebar = $('#playersSidebar');
const $drawerScrim = $('#drawerScrim');

// CSS keeps the scrim hidden above the mobile breakpoint, where neither sidebar is a drawer
function syncScrim() {
  $drawerScrim.toggleClass('is-visible', $playersSidebar.hasClass('is-open') || !$botSidebar.prop('hidden'));
}

function setBotSidebar(open) {
  $botSidebar.prop('hidden', !open);
  $botAvatarButton.attr('aria-expanded', String(open));
  syncScrim();
}

function setPlayersSidebar(open) {
  $playersSidebar.toggleClass('is-open', open);
  $playersButton.attr('aria-expanded', String(open));
  syncScrim();
}

$botAvatarButton.on('click', () => {
  const open = Boolean($botSidebar.prop('hidden'));
  setBotSidebar(open);
  if (open) setPlayersSidebar(false);
});

$playersButton.on('click', () => {
  const open = !$playersSidebar.hasClass('is-open');
  setPlayersSidebar(open);
  if (open) setBotSidebar(false);
});

$drawerScrim.on('click', () => {
  setBotSidebar(false);
  setPlayersSidebar(false);
});

$(document).on('keydown', (event) => {
  if (event.key !== 'Escape') return;
  setBotSidebar(false);
  setPlayersSidebar(false);
});

/* Other players */

const otherPlayers = new Map(); // discordId -> { $player, $streak, $score, active }

// Letters only arrive for boards the server is willing to reveal: finished games, once you're finished too
function buildMiniBoard(rows, typingCol, guesses) {
  const $board = $('<div class="player-board"></div>');
  const typingRow = rows.length; // the row they're currently typing into, if any
  for (let r = 0; r < ROWS; r++) {
    const row = rows[r] || [];
    const letters = guesses?.[r] ?? '';
    const $row = $('<div class="mini-row"></div>');
    for (let c = 0; c < COLS; c++) {
      const $tile = $('<div class="mini-tile"></div>');
      const state = row[c];
      if (['correct', 'present', 'absent'].includes(state)) {
        $tile.addClass(`is-${state}`);
        if (letters[c]) $tile.text(letters[c]);
      } else if (r === typingRow && c < typingCol) {
        $tile.addClass('is-typed'); // filled, but the color is still unknown to everyone else
      }
      $row.append($tile);
    }
    $board.append($row);
  }
  return $board;
}

function renderAvatar($avatar, discordId, name, avatarHash) {
  const letter = (name || '?').charAt(0).toUpperCase();
  $avatar.attr('title', name || 'Unknown player');
  if (!avatarHash) {
    $avatar.empty().text(letter);
    return;
  }
  // Low-res is plenty at 40px, no point pulling full-size avatars
  const $img = $('<img alt="" />').attr('src', `https://cdn.discordapp.com/avatars/${discordId}/${avatarHash}.png?size=64`);
  $img.on('error', () => $avatar.empty().text(letter));
  $avatar.empty().append($img);
}

function reorderPlayersList() {
  // Clear all existing players and dividers from the DOM
  $playersList.empty();

  const entries = Array.from(otherPlayers.values());
  entries.sort((a, b) => Number(b.active) - Number(a.active));

  entries.forEach((entry) => $playersList.append(entry.$player));
}

function upsertOtherPlayer(player) {
  let entry = otherPlayers.get(player.discordId);

  if (!entry) { // Compute if empty
    const $player = $('<div class="player"></div>');
    const $topRow = $('<div class="player-info"></div>');
    const $avatar = $('<div class="player-avatar"></div>');
    renderAvatar($avatar, player.discordId, player.displayName, player.avatarHash);
    const $streak = $('<span class="player-streak"></span>');
    const $score = $('<span class="player-score"></span>');
    $topRow.append($avatar, $streak, $score);
    $player.append($topRow);

    // Removed $divider from entry object
    entry = { $player, $streak, $score, active: false };
    otherPlayers.set(player.discordId, entry);
  }

  entry.$streak.text(typeof player.streak === 'number' ? `\u{1F525}${player.streak}` : '');
  entry.$score.text(player.gameOver ? scoreLabel(player.won, player.rows.length) : '');
  entry.$player.find('.player-board').remove();
  entry.$player.append(buildMiniBoard(player.rows, player.typingCol, player.guesses));
  entry.active = Boolean(player.active);
  entry.$player.toggleClass('is-active', entry.active);
  reorderPlayersList();
}

function removeOtherPlayer(discordId) {
  const entry = otherPlayers.get(discordId);
  if (!entry) return;
  entry.$player.remove();
  otherPlayers.delete(discordId);
  reorderPlayersList();
}

/* Server sync */

function sendBoardUpdate() {
  if (tooLate) return; // Yesterday's board is of no use to anyone else

  if (!gameSocket || gameSocket.readyState !== WebSocket.OPEN) {
    console.log('[gameSocket] skipped board_update, socket not open (readyState:', gameSocket?.readyState, ')');
    return;
  }
  console.log('[gameSocket] sending board_update', { rows: myRows.length, typingCol: col, gameOver, won });
  gameSocket.send(JSON.stringify({
    type: 'board_update',
    payload: { date: puzzleDate, rows: myRows, typingCol: col, guesses: myGuesses, gameOver, won },
  }));
}

// Replays guesses the server remembers from before a rejoin, straight to final state, no animation
function applySelfState(state) {
  $rows.children().text('').removeClass('is-filled is-correct is-present is-absent').attr('aria-label', 'empty');
  myRows.length = 0;
  myGuesses.length = 0;

  state.guesses.forEach((guess, r) => {
    const states = evaluateGuess(guess);
    myRows[r] = states;
    myGuesses[r] = guess;
    states.forEach((state_, c) => {
      const letter = guess[c];
      tileAt(r, c)
        .text(letter)
        .addClass(`is-${state_}`)
        .attr('aria-label', `${ordinal(c + 1)} letter, ${letter.toUpperCase()}, ${state_}`);
      upgradeKey(letter, state_);
    });
  });

  row = state.guesses.length;
  col = 0;
  gameOver = state.gameOver;
  won = state.won;

  setStatus(null);
  if (gameOver) {
    lockKeyboard();
    showResult();
  }
}

async function loadPuzzle() {
  setStatus("Loading today's word...");
  const response = await fetch('/api/word');
  const { date, word, wordleNumber: number } = await response.json();
  puzzleDate = date;
  wordleNumber = typeof number === 'number' ? number : null;
  answer = word.toUpperCase();
  setStatus(null);
}

// Runs once the first word is in, and whenever the server mentions its day: on every (re)connect and at midnight UTC.
// After midnight a board without guesses moves on to the new word. A game that's already going can be finished, but doesn't count
async function syncDay() {
  if (!answer) return; // Still loading a word, its self_state gets picked up after that

  if (serverDate > puzzleDate && !gameOver) {
    if (myRows.length === 0) {
      const oldAnswer = answer;
      answer = null; // No guessing against the old word in the meantime
      await loadPuzzle().catch((err) => {
        console.error("Failed to load the new day's word", err);
        answer = oldAnswer;
        setStatus(null);
      });
    } else if (!tooLate) {
      tooLate = true;
      showToast("A new Wordle is out, this one won't count anymore", NOTICE_TOAST_MS);
    }
  }

  // Only onto the word it belongs to, around midnight the two can be a day apart
  const state = pendingSelfState;
  pendingSelfState = null;
  if (!state || state.date !== puzzleDate) return;

  if (state.guesses.length > myGuesses.length || (state.gameOver && !gameOver)) {
    applySelfState(state);
  } else if (myGuesses.length > state.guesses.length || col > 0) {
    sendBoardUpdate(); // Only the connection was gone, so this page knows more than the server: keep the board and catch it up
  }
}

function connectGameSocket() {
  const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const url = `${protocol}//${location.host}/ws/game`;
  console.log('[gameSocket] connecting to', url);
  gameSocket = new WebSocket(url);

  gameSocket.addEventListener('open', () => {
    console.log('[gameSocket] open, sending auth', { instanceId, displayName, hasAvatar: !!avatarHash });
    gameSocket.send(JSON.stringify({ type: 'auth', payload: { accessToken, instanceId, guildId, displayName, avatarHash } }));
  });

  gameSocket.addEventListener('error', (event) => {
    console.error('[gameSocket] error', event);
  });

  gameSocket.addEventListener('message', (event) => {
    let envelope;
    try {
      envelope = JSON.parse(event.data);
    } catch {
      console.error('[gameSocket] received non-JSON message', event.data);
      return;
    }

    console.log('[gameSocket] received', envelope.type, envelope.payload);

    if (envelope.type === 'roster') {
      // Always the complete list, so anyone who isn't on it is gone, like yesterday's players after midnight
      const ids = new Set(envelope.payload.players.map((player) => player.discordId));
      [...otherPlayers.keys()].filter((id) => !ids.has(id)).forEach(removeOtherPlayer);
      envelope.payload.players.forEach(upsertOtherPlayer);
    } else if (envelope.type === 'player_update') {
      upsertOtherPlayer(envelope.payload);
    } else if (envelope.type === 'player_left') {
      removeOtherPlayer(envelope.payload.discordId);
    } else if (envelope.type === 'self_state') {
      pendingSelfState = envelope.payload;
      serverDate = envelope.payload.date;
      void syncDay();
    } else if (envelope.type === 'new_day') {
      serverDate = envelope.payload.date;
      void syncDay();
    }
  });

  // Discord Activities can suspend the tab, just reconnect and let roster resync
  gameSocket.addEventListener('close', (event) => {
    console.log('[gameSocket] closed', { code: event.code, reason: event.reason }, 'reconnecting in 3s');
    setTimeout(connectGameSocket, 3000);
  });
}

function reportGameFinished(guesses, finished) {
  fetch('/api/game-finished', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ date: puzzleDate, guesses, finished, rows: myRows }),
  })
    .then((res) => res.json())
    .then(({ counted }) => {
      if (counted !== false || tooLate) return;
      tooLate = true; // Finished right at midnight, before hearing about the new day
      if (!$resultBar.prop('hidden')) showResult();
    })
    .catch((err) => {
      console.error('Failed to report finished game, retrying in 3s', err);
      setTimeout(() => reportGameFinished(guesses, finished), 3000); // The server only counts it once
    });
}

function loadStreaks() {
  fetch('/api/streak', { headers: { Authorization: `Bearer ${accessToken}` } })
    .then((res) => res.json())
    .then(({ playerStreak, serverStreak }) => {
      $streakValues.eq(0).text(playerStreak ?? '?');
      $streakValues.eq(1).text(serverStreak ?? '?');
    })
    .catch((err) => {
      console.error('Failed to load streaks', err);
      setStatus(`Error: ${err.message}`);
    });
}

async function main() {
  const discordSdk = new DiscordSDK(clientId);

  await discordSdk.ready();

  const { code } = await discordSdk.commands.authorize({
    client_id: clientId,
    response_type: 'code',
    state: '',
    prompt: 'none',
    scope: ['identify', 'guilds', 'guilds.members.read', 'rpc.activities.write'],
  });

  const tokenResponse = await fetch('/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  ({ access_token: accessToken } = await tokenResponse.json());

  const auth = await discordSdk.commands.authenticate({ access_token: accessToken });
  instanceId = discordSdk.instanceId;
  guildId = discordSdk.guildId;
  displayName = auth.user.global_name || auth.user.username;
  avatarHash = auth.user.avatar;

  // The "Playing GLaDOS" headline itself is fixed to the app's registered name, this just adds the line under it
  discordSdk.commands.setActivity({ activity: { type: 0, details: 'Playing Wordle' } })
    .catch((err) => {
      console.error('Failed to set activity presence', err);
      setStatus(`Error: ${err.message}`);
    });

  loadStreaks();
  connectGameSocket();

  await loadPuzzle();
  await syncDay();

  $loadingScreen.prop('hidden', true);
}

main().catch((err) => {
  console.error('Failed to start game', err);
  setStatus(`Error: ${err.message}`);
  $loadingScreen.prop('hidden', true);
});
