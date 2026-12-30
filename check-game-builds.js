#!/usr/bin/env node
'use strict';

/**
 * Report whether each published web build in games/ came from the latest main
 * branch of its source repo.
 *
 * Sources:
 *   - repos under http://localhost:3000/vibecode (Gitea API, auth taken from
 *     GITEA_TOKEN or ~/.git-credentials)
 *   - a few local-only git repos
 *   - source folders that are not git repos (reported as NO-GIT)
 *
 * Usage: node check-game-builds.js [--json] [--verbose]
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = __dirname;
const GAMES_DIR = path.join(ROOT, 'games');
const SOURCE_ROOT =
  process.env.VIBECODE_ROOT || path.join(os.homedir(), 'Documents', 'vibecode');
const GITEA_URL = (process.env.GITEA_URL || 'http://localhost:3000').replace(/\/+$/, '');
const API = `${GITEA_URL}/api/v1`;
const BARE_ROOT = path.join(
  SOURCE_ROOT,
  'Gitea',
  'data',
  'git',
  'repositories',
);
const CLOCK_SLACK_MS = 30 * 1000;
const JSON_OUT = process.argv.includes('--json');
const VERBOSE = process.argv.includes('--verbose');

// game folder -> where its source lives
const GAMES = {
  '001-word-garden': { gitea: 'vibecode/casual-001-word-garden' },
  '002-brainy-bingo': { gitea: 'vibecode/casual-002-brainy-bingo' },
  '003-memory-jar': { gitea: 'vibecode/casual-003-memory-jar' },
  '004-ramwong': { gitea: 'vibecode/casual-004-ramwong' },
  '005-senior-detective': { gitea: 'vibecode/casual-005-senior-detective' },
  '006-colorever': { gitea: 'vibecode/casual-006-colorever' },
  '007-screwdom-3d': { gitea: 'vibecode/casual-007-screwdom-3d' },
  '008-cubeaway-3d': { gitea: 'vibecode/casual-008-cubeaway-3d' },
  '009-nut-and-bolt': { gitea: 'vibecode/009-nut-and-bolt' },
  '2d-animation-in-3d': { localGit: '2d/2d-simulation' },
  'adventure-p2p': { noGit: '2d/adventure-p2p' },
  'air-hockey-arcade': { noGit: '3d/air-hockey-arcade' },
  'board-games': { noGit: 'board-game/party-boxs' },
  'bomber-man': { noGit: '3d/bomber-man' },
  'car-hockey': { noGit: '3d/car-hockey-arcade' },
  dixit: { noGit: 'board-game/dixit' },
  'flip-and-jump': { localGit: 'casual/flip-and-jump' },
  'food-truck': { gitea: 'vibecode/casual-food-truck' },
  guild: { empty: true },
  Incangold: { noGit: 'board-game/Incangold' },
  'inn-management': { noGit: '3d/inn-management' },
  'jump-and-jump': { localGit: 'casual/jump-and-jump' },
  petanque: { noGit: '3d/Petanque' },
  'slave-3d-offline': { noGit: '3d/slave' },
  'slave-offline': { noGit: 'board-game/slave-offline' },
  sort: { gitea: 'vibecode/casual-sort' },
  'water-sort': { gitea: 'vibecode/casual-water-sort' },
};

function authHeaders() {
  if (process.env.GITEA_TOKEN) {
    return { Authorization: `token ${process.env.GITEA_TOKEN}` };
  }
  try {
    const file = path.join(os.homedir(), '.git-credentials');
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const match = line.match(/^https?:\/\/([^@]+)@(?:localhost(?::3000|%3a3000))\b/i);
      if (!match) continue;
      const [user, ...rest] = match[1].split(':');
      const pass = rest.join(':');
      return {
        Authorization:
          'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64'),
      };
    }
  } catch {
    /* no stored credential */
  }
  return {};
}

const AUTH = authHeaders();

async function apiGet(pathname) {
  const res = await fetch(`${API}${pathname}`, { headers: AUTH });
  if (!res.ok) {
    const error = new Error(`Gitea API ${res.status} ${res.statusText}: ${pathname}`);
    error.status = res.status;
    throw error;
  }
  return res.json();
}

function apiCommits(repo, sha, limit = 200) {
  return apiGet(
    `/repos/${repo}/commits?sha=${encodeURIComponent(sha)}&limit=${limit}&stat=false`,
  );
}

function commitInfo(raw) {
  return {
    sha: raw.sha,
    created: raw.created,
    ms: Date.parse(raw.created),
    tree: raw.commit?.tree?.sha || null,
    subject: (raw.commit?.message || '').split(/\r?\n/)[0],
  };
}

function newestBefore(commits, builtAtMs) {
  const eligible = commits.filter((c) => c.ms <= builtAtMs + CLOCK_SLACK_MS);
  if (eligible.length) {
    return eligible.reduce((a, b) => (b.ms > a.ms ? b : a));
  }
  return commits.reduce((a, b) => (b.ms < a.ms ? b : a));
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

const SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', 'build', 'dist', '.preview']);
const BUILD_OUTPUT_SKIP_DIRS = new Set(['.git', '.godot', 'node_modules', '.preview']);

function walkFiles(dir, accept, maxDepth = 6, skipDirs = SKIP_DIRS) {
  const out = [];
  const visit = (current, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) visit(full, depth + 1);
      } else if (entry.isFile() && accept(entry.name, full)) {
        out.push(full);
      }
    }
  };
  visit(dir, 0);
  return out;
}

function newestSourceMtime(dir) {
  let best = { ms: 0, file: null };
  for (const file of walkFiles(dir, () => true)) {
    try {
      const st = fs.statSync(file);
      if (st.mtimeMs > best.ms) {
        best = { ms: st.mtimeMs, file: path.relative(dir, file) };
      }
    } catch {
      /* ignore */
    }
  }
  return best;
}

function comparePublishedArtifact(gameDir, sourceDir) {
  const published = path.join(gameDir, 'index.pck');
  if (!fs.existsSync(published)) return 'no-pck';
  if (!fs.existsSync(sourceDir)) return 'n/a';
  const publishedHash = sha256(published);
  const candidates = walkFiles(
    sourceDir,
    (name) => name === 'index.pck',
    6,
    BUILD_OUTPUT_SKIP_DIRS,
  );
  if (!candidates.length) return 'no-source-build';
  return candidates.some((candidate) => sha256(candidate) === publishedHash)
    ? 'match'
    : 'differs';
}

function readBuildInfo(gameDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(gameDir, 'build-info.json'), 'utf8'));
  } catch {
    return null;
  }
}

function publishedBuildTime(gameDir, buildInfo) {
  if (buildInfo?.builtAt) {
    const ms = Date.parse(buildInfo.builtAt);
    if (Number.isFinite(ms)) return { ms, from: 'build-info.json' };
  }
  let best = null;
  for (const name of ['index.pck', 'index.wasm', 'index.html']) {
    try {
      const st = fs.statSync(path.join(gameDir, name));
      if (st.isFile() && (!best || st.mtimeMs > best.ms)) {
        best = { ms: st.mtimeMs, from: `mtime(${name})` };
      }
    } catch {
      /* missing */
    }
  }
  return best;
}

function shortSha(sha) {
  return sha ? sha.slice(0, 7) : '-------';
}

function formatTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const GAME_FILE_RE =
  /\.(gd|gdshader|tscn|tres|godot|js|ts|css|html|json|cs|svg|png|jpg|jpeg|webp|ogg|mp3|wav|ttf|otf)$/i;

function isGameContent(file) {
  const normalized = file.replace(/\\/g, '/');
  if (/^(README|docs\/|tools\/|\.gitignore$)/i.test(normalized)) return false;
  if (normalized === 'export_presets.cfg') return false;
  return GAME_FILE_RE.test(normalized);
}

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function gitBare(bareDir, args) {
  return execFileSync('git', ['--git-dir', bareDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function bareRepoFor(repo) {
  const [owner, name] = repo.split('/');
  const dir = path.join(BARE_ROOT, owner, `${name}.git`);
  return fs.existsSync(dir) ? dir : null;
}

function changedFilesFromBare(repo, builtSha, mainSha) {
  const bare = bareRepoFor(repo);
  if (!bare) return null;
  try {
    const out = gitBare(bare, ['diff', '--name-only', builtSha, mainSha]);
    return out ? out.split(/\r?\n/).filter(Boolean) : [];
  } catch {
    return null;
  }
}

async function checkGitea(gameDir, config, builtAt) {
  const repo = config.gitea;
  const buildInfo = readBuildInfo(gameDir);
  const mainList = (await apiCommits(repo, 'main')).map(commitInfo);
  if (!mainList.length) throw new Error('main branch has no commits');
  const main = mainList[0];

  let built = null;
  let via = '';
  if (buildInfo?.commit) {
    try {
      const raw = await apiCommits(repo, buildInfo.commit, 1);
      if (raw[0]) {
        built = commitInfo(raw[0]);
        via = 'build-info.commit';
      }
    } catch {
      /* fall through */
    }
  }
  if (!built && buildInfo?.branch) {
    try {
      const branchList = (await apiCommits(repo, buildInfo.branch)).map(commitInfo);
      if (branchList.length) {
        built = newestBefore(branchList, builtAt.ms);
        via = `branch ${buildInfo.branch}`;
      } else {
        built = await firstParentAtBuildTime(repo, builtAt.ms);
        via = 'main first-parent at build time';
      }
    } catch {
      // Branch may have been deleted after merge. The build at that point can
      // only contain what main had (follow main's first-parent history).
      built = await firstParentAtBuildTime(repo, builtAt.ms);
      via = 'main first-parent at build time';
    }
  }
  if (!built) {
    built = newestBefore(mainList, builtAt.ms);
    via = 'main history';
  }

  const sameTree = Boolean(built.tree && main.tree && built.tree === main.tree);
  const changed = sameTree
    ? []
    : changedFilesFromBare(repo, built.sha, main.sha) || [];
  const staleFiles = changed.filter(isGameContent);
  return {
    kind: 'gitea',
    status: sameTree ? 'up-to-date' : 'stale',
    source: repo,
    builtAt,
    buildInfo,
    built,
    via,
    main,
    changed,
    staleFiles,
    note: sameTree
      ? Date.parse(main.created) > builtAt.ms
        ? 'main has a later merge but the tree is identical'
        : 'HEAD == main'
      : staleFiles.length
        ? `${changed.length} file(s) differ (${staleFiles.length} game file(s))`
        : `${changed.length} file(s) differ (docs/tooling only)`,
  };
}

async function firstParentAtBuildTime(repo, builtAtMs) {
  let raw = (await apiCommits(repo, 'main', 1))[0];
  while (raw) {
    const commit = commitInfo(raw);
    if (commit.ms <= builtAtMs + CLOCK_SLACK_MS) return commit;
    const parent = raw.parents?.[0];
    if (!parent?.sha) return null;
    raw = (await apiCommits(repo, parent.sha, 1))[0];
  }
  return null;
}

function newestLocalBefore(commits, builtAtMs) {
  return newestBefore(commits, builtAtMs);
}

function checkLocalGit(gameDir, config, builtAt) {
  const source = path.join(SOURCE_ROOT, config.localGit);
  if (!fs.existsSync(source)) {
    return { kind: 'local', status: 'missing-source', source: config.localGit };
  }
  const buildInfo = readBuildInfo(gameDir);
  const dirty = git(source, ['status', '--porcelain']).length > 0;
  let branch = 'main';
  try {
    git(source, ['rev-parse', '--verify', 'main']);
  } catch {
    branch = 'HEAD';
  }
  const headRaw = git(source, ['log', '-1', '--format=%H%x09%cI%x09%T%x09%s', branch]);
  const [headSha, headDate, headTree, ...headSubject] = headRaw.split('\t');
  const head = {
    sha: headSha,
    created: headDate,
    ms: Date.parse(headDate),
    tree: headTree,
    subject: headSubject.join('\t'),
  };
  const commits = git(source, [
    'log',
    branch,
    '--format=%H%x09%ct%x09%T%x09%s',
    '-n',
    '200',
  ])
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, seconds, tree, ...subject] = line.split('\t');
      return {
        sha,
        ms: Number(seconds) * 1000,
        tree,
        subject: subject.join('\t'),
      };
    });

  const artifact = comparePublishedArtifact(gameDir, source);
  const newest = newestSourceMtime(source);
  const built = newestLocalBefore(commits, builtAt.ms);
  const sameTree = built.tree === head.tree;
  // A commit can be recorded after the export ran (e.g. the export output &
  // shell are committed afterwards). If the working tree is clean, every
  // source file predates the build, and the published pck equals the source
  // build output, the build is from the same content as HEAD.
  const builtFromWorkingTree =
    !sameTree &&
    !dirty &&
    artifact === 'match' &&
    newest.ms > 0 &&
    newest.ms <= builtAt.ms + CLOCK_SLACK_MS;
  const upToDate = sameTree || builtFromWorkingTree;
  const changed = sameTree
    ? []
    : git(source, ['diff', '--name-only', built.sha, head.sha])
        .split(/\r?\n/)
        .filter(Boolean);
  const staleFiles = changed.filter(isGameContent);
  return {
    kind: 'local',
    status: upToDate ? 'up-to-date' : 'stale',
    source: `local:${config.localGit}`,
    builtAt,
    buildInfo,
    built,
    via: 'local history',
    main: head,
    changed,
    staleFiles,
    dirty,
    artifact,
    note: sameTree
      ? 'HEAD == source main'
      : builtFromWorkingTree
        ? 'exported from the working tree that became HEAD (commit recorded after export)'
        : `${changed.length} file(s) differ (${staleFiles.length} game file(s))`,
  };
}

function checkNoGit(gameDir, config, builtAt) {
  const source = path.join(SOURCE_ROOT, config.noGit);
  const artifact = comparePublishedArtifact(gameDir, source);
  const notes = {
    match: 'published pck == current source build output',
    differs: 'published pck != current source build output',
    'no-source-build': 'no source build output on disk',
    'no-pck': 'no index.pck (HTML-only), cannot compare',
    'n/a': 'source/build file missing',
  };
  return {
    kind: 'no-git',
    status: 'no-git',
    source: `no-git:${config.noGit}`,
    builtAt,
    artifact,
    note: notes[artifact] || artifact,
  };
}

async function main() {
  const folders = fs
    .readdirSync(GAMES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  const rows = [];
  for (const name of folders) {
    const gameDir = path.join(GAMES_DIR, name);
    const config = GAMES[name];
    const buildInfo = readBuildInfo(gameDir);
    const builtAt = publishedBuildTime(gameDir, buildInfo);
    const row = { game: name, dir: gameDir };
    try {
      if (!config) {
        Object.assign(row, {
          kind: 'unmapped',
          status: 'unknown',
          source: 'unmapped',
          builtAt,
          note: 'not present in GAMES mapping',
        });
      } else if (config.empty) {
        Object.assign(row, {
          kind: 'empty',
          status: 'empty',
          source: '-',
          builtAt,
          note: 'empty folder',
        });
      } else if (!builtAt) {
        Object.assign(row, {
          kind: config.gitea ? 'gitea' : config.localGit ? 'local' : 'no-git',
          status: 'no-build',
          source: config.gitea || config.localGit || config.noGit,
          builtAt: null,
          note: 'no build-info.json / index.* files',
        });
      } else if (config.gitea) {
        Object.assign(row, await checkGitea(gameDir, config, builtAt));
      } else if (config.localGit) {
        Object.assign(row, checkLocalGit(gameDir, config, builtAt));
      } else if (config.noGit) {
        Object.assign(row, checkNoGit(gameDir, config, builtAt));
      }
    } catch (error) {
      Object.assign(row, {
        kind: config.gitea ? 'gitea' : config.localGit ? 'local' : 'no-git',
        status: 'error',
        source: config.gitea || config.localGit || config.noGit,
        builtAt,
        note: error.message,
      });
    }
    rows.push(row);
  }

  if (JSON_OUT) {
    console.log(JSON.stringify({ generatedAt: new Date().toISOString(), sourceRoot: SOURCE_ROOT, gitea: GITEA_URL, rows }, null, 2));
    return;
  }

  const header = ['Game', 'Kind', 'Built', 'Status', 'Source / detail'];
  const widths = [22, 6, 12, 12, 0];
  const pad = (value, width) => (width ? String(value).padEnd(width) : String(value));
  console.log(header.map((h, i) => pad(h, widths[i])).join(' '));
  console.log(widths.map((w, i) => (w ? '-'.repeat(w) : '-'.repeat(60))).join(' '));

  for (const row of rows) {
    let detail = row.source;
    if (row.kind === 'gitea' || row.kind === 'local') {
      const built = row.built
        ? `${shortSha(row.built.sha)} ${formatTime(row.built.ms)}`
        : '?';
      const head = row.main
        ? `${shortSha(row.main.sha)} ${formatTime(row.main.ms)}`
        : '?';
      detail = `${row.source} | built~${built} vs main ${head} | ${row.note}`;
      if (row.via) detail += ` [${row.via}]`;
      if (VERBOSE && row.changed?.length) {
        detail += `\n    changed: ${row.changed.slice(0, 8).join(', ')}${
          row.changed.length > 8 ? ', ...' : ''
        }`;
      }
    } else if (row.note) {
      detail = `${row.source} | ${row.note}`;
    }
    const builtLabel = row.builtAt ? formatTime(row.builtAt.ms) : '-';
    console.log(
      [pad(row.game, widths[0]), pad(row.kind, widths[1]), pad(builtLabel, widths[2]), pad(row.status, widths[3]), detail].join(' '),
    );
  }

  const count = (status) => rows.filter((row) => row.status === status).length;
  console.log('');
  console.log(
    `Summary: ${count('up-to-date')} up-to-date, ${count('stale')} stale, ${count('no-git')} no-git, ${count('empty')} empty, ${count('error')} error`,
  );
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exit(1);
});
