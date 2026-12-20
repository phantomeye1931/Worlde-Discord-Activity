import fs from 'fs';
import { GAME_CSS_PATH, avatarHtml, enqueueRender, escapeHtml, getBrowser } from './renderResultImage.js';

// Layered on top of game.css, 880x495 is exactly 16:9 like the result images
const STATS_CSS = `
.stats-page { width: 880px; height: 495px; padding: 2rem; display: grid; grid-template-columns: 210px 1fr; gap: 1rem; background: var(--color-bg); }
.stats-page .player { padding: 1.25rem 1rem; gap: 0.9rem; min-width: 0; }
.stats-page .player-avatar { width: 150px; height: 150px; flex-shrink: 0; font-size: 3.5rem; }
.stats-page .result-avatar-fallback { width: 100%; height: 100%; display: flex; align-items: center; justify-content: center; }
.stats-name { font-size: 1.05rem; line-height: 1.3; font-weight: 700; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex-shrink: 0; }
.stats-rank { text-align: center; }
.stats-rank b { display: block; font-size: 1.7rem; line-height: 1.2; margin-bottom: 0.2rem; }
.stats-label { font-size: 0.75rem; color: var(--color-border-active); }
.stats-hero { margin-top: auto; align-self: stretch; padding-top: 1.1rem; border-top: 1px solid var(--color-border); text-align: center; }
.stats-hero b { display: block; font-size: 3.4rem; line-height: 1; }
.stats-hero .stats-label { display: block; margin-top: 0.6rem; font-size: 0.85rem; }
.stats-main { display: flex; flex-direction: column; gap: 1rem; min-width: 0; }
.stats-row { display: grid; grid-template-columns: repeat(4, 1fr); gap: 1rem; }
.stats-item { border: 1px solid var(--color-border); padding: 0.8rem 0.4rem; text-align: center; white-space: nowrap; }
.stats-item b { display: block; font-size: 1.5rem; line-height: 1.2; margin-bottom: 0.25rem; }
.stats-graph { flex: 1; border: 1px solid var(--color-border); padding: 1rem 1.25rem; display: flex; flex-direction: column; justify-content: space-between; }
.stats-line { display: flex; align-items: center; gap: 0.6rem; height: 38px; }
.stats-line .tile { flex: 0 0 38px; height: 38px; font-size: 1.1rem; }
.stats-track { flex: 1; display: flex; align-items: center; gap: 0.6rem; margin-right: 2.6rem; }
.stats-bar { flex-shrink: 0; height: 26px; background: var(--color-key-bg); }
.stats-bar.is-latest { background: var(--color-correct); }
.stats-count { font-size: 0.95rem; font-weight: 700; }
`;

function statHtml(value, label) {
  return `<div class="stats-item"><b>${escapeHtml(value ?? '-')}</b><span class="stats-label">${label}</span></div>`;
}

function barHtml(count, guesses, max, isLatest) {
  const width = max > 0 ? (count / max) * 100 : 0;
  return `<div class="stats-line">
    <div class="tile${isLatest ? ' is-correct' : ''}">${guesses}</div>
    <div class="stats-track">
      <div class="stats-bar${isLatest ? ' is-latest' : ''}" style="width: ${width}%"></div>
      <span class="stats-count">${count}</span>
    </div>
  </div>`;
}

function buildHtml(stats) {
  const max = Math.max(...stats.solves);
  const rank = stats.rank
    ? `<div class="stats-rank"><b>#${escapeHtml(stats.rank)}</b><span class="stats-label">Server rank</span></div>`
    : '';

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>${fs.readFileSync(GAME_CSS_PATH, 'utf8')}
${STATS_CSS}</style>
</head>
<body>
<div id="statsPage" class="stats-page">
  <div class="player">
    ${avatarHtml(stats.discordId, stats.displayName, stats.avatarHash, stats.guildId, stats.guildAvatarHash, 512)}
    <div class="stats-name">${escapeHtml(stats.displayName ?? 'Unknown player')}</div>
    ${rank}
    <div class="stats-hero"><b>${escapeHtml(stats.average ?? '-')}</b><span class="stats-label">average score</span></div>
  </div>
  <div class="stats-main">
    <div class="stats-row">
      ${statHtml(stats.games, 'games played')}
      ${statHtml(stats.participation === null ? null : `${stats.participation}%`, 'participation')}
      ${statHtml(stats.streak, 'day streak')}
      ${statHtml(stats.recentAverage, '30 day average')}
    </div>
    <div class="stats-graph">${stats.solves.map((n, i) => barHtml(n, i + 1, max, i + 1 === stats.lastScore)).join('')}</div>
  </div>
</div>
</body>
</html>`;
}

// Renders a player's all-time stats. The bot keeps those, so every number comes from the caller
export function renderStatsImage(stats) {
  return enqueueRender(async () => {
    const browser = await getBrowser();
    const page = await browser.newPage();
    try {
      await page.setViewport({ width: 1000, height: 700, deviceScaleFactor: 2 });
      await page.setContent(buildHtml(stats), { waitUntil: 'networkidle0' });
      const element = await page.$('#statsPage');
      return await element.screenshot({ type: 'png' });
    } finally {
      await page.close();
    }
  });
}
