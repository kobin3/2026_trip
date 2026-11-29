#!/usr/bin/env node
'use strict';

/**
 * Regenerates games/index.html as a static snapshot of the same gallery the
 * server renders at /games/ (titles, icons, "latest update" dates, sorted by
 * newest first). Useful when the page is opened directly from disk.
 *
 * Usage: node build-games-index.js
 */

const fs = require('node:fs');
const path = require('node:path');
const { renderGamesGallery } = require('./server');

(async () => {
  const html = await renderGamesGallery();
  if (!html) {
    console.error('Could not read the games folder.');
    process.exit(1);
  }

  const target = path.join(__dirname, 'games', 'index.html');
  let previous = '';
  try {
    previous = fs.readFileSync(target, 'utf8');
  } catch {
    /* first run */
  }

  if (previous === html) {
    console.log('games/index.html is already up to date.');
    return;
  }

  fs.writeFileSync(target, html, 'utf8');
  console.log('Updated games/index.html');
})().catch((error) => {
  console.error(`Failed to build games/index.html: ${error.message}`);
  process.exit(1);
});
