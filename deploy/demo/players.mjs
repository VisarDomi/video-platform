#!/usr/bin/env node
// Writes the demo's scenario (packages/simulator/scenarios/demo.json) and its download lists
// (deploy/demo/download-lists.json) from one seed, so the demo looks like a deployment's day:
//
// - Three broadcaster sites, about 40 made-up tennis players each, every player streaming a
//   few sessions a day (20 to 90 minutes) at seeded times, so 5 to 10 are live on a site at
//   any moment.
// - The account on the account-gated site (ts-live) follows about 12 players; about 5 of them
//   start on the PC's download list, and a few players on each of the other sites. Only
//   listed players are recorded.
// - A few players stream on two sites under different handles; a few change their handle
//   mid-scenario, so the alias registry and the lists' renames have work to do.
// - The faults a real site throws, attached to some players' sessions.
//
// Run after building the simulator (it uses the engine's own day plan):
//   npm run build -w simulator && node deploy/demo/players.mjs
// The output is committed; running it again with the same seed writes the same files.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailySessions } from '../../packages/simulator/dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SEED = 'demo-players-1';
const PER_SITE = 40;
const DAILY = { sessions: [4, 6], minutes: [20, 90] };

// ---- deterministic choices ----------------------------------------------------------------------

const hash = (...parts) => createHash('sha256').update([SEED, ...parts].join('\u001f')).digest();
const unit = (...parts) => hash(...parts).readUIntBE(0, 6) / 2 ** 48;
const pick = (list, ...parts) => list[Math.floor(unit(...parts) * list.length)];

// ---- made-up names --------------------------------------------------------------------------------
// Common first names with invented surnames, paired by seed: no name belongs to a real player.

const FIRST = ['ilvo', 'mara', 'tessa', 'joren', 'kalle', 'odile', 'rafe', 'nika', 'bram', 'sela', 'teo', 'ines',
    'lio', 'vera', 'anouk', 'pim', 'roza', 'aurel', 'dana', 'emil', 'freya', 'gil', 'hana', 'ivo', 'jules', 'kira',
    'lenz', 'mila', 'nils', 'oda', 'paz', 'quin', 'rhea', 'sten', 'tove', 'ugo', 'vali', 'wren', 'xana', 'yuri'];
const LAST = ['brennick', 'talvane', 'ostrava', 'kelmore', 'dravik', 'pellmont', 'sorvane', 'quillon', 'hedrow', 'marlek',
    'vintra', 'castell', 'brodane', 'ferrow', 'lindqvar', 'okenwy', 'rastelle', 'tormund', 'vellaine', 'zarkov',
    'ambry', 'corvell', 'dunmere', 'ellard', 'fennick', 'gallivane', 'harvolle', 'istvane', 'jarrow', 'kessling',
    'lorane', 'mavrik', 'norvell', 'orsini', 'praxley', 'quarrin', 'rowden', 'selvig', 'trevane', 'ulrin',
    'varnelle', 'wexmarren', 'yarrow', 'zelinke', 'abernal', 'bastow', 'cendrin', 'delvaux', 'emberly', 'falvrenne',
    'grevolin', 'holloran', 'invorren', 'jessavre', 'kavanir', 'lethmoravi', 'morvant', 'nettleby', 'oakhurst', 'penrow', 'brisvane', 'tolmerin', 'skarvelle', 'dovrane', 'amberlin', 'kolvaine',
    'quenby', 'ravello', 'stanmere', 'tillard', 'umbrell', 'vossberg', 'whitlow', 'yelland', 'zandor', 'ashgrove',
    'birchall', 'callovir', 'dremont', 'esterly', 'fairbrook', 'gorvane', 'hallister', 'ivenco', 'jardell', 'kirvelle',
    'lowmere', 'marquelin', 'novalle', 'orwick', 'pendry', 'quarvelle', 'rendavik', 'sarkany', 'thornby', 'uvarelle',
    'vandrel', 'wickmore', 'yorvane', 'zubrane', 'aldane', 'brightwell', 'coravik', 'denholt', 'evardine', 'faravel',
    'glenrow', 'hartvig', 'ilkova', 'joubard', 'kestrell', 'larvane', 'mendrow', 'nyvrande', 'ottravel', 'pradovik'];

function person(n) {
    // Each surname once; first names may repeat across people.
    return { first: pick(FIRST, 'first', n), last: LAST[n] };
}

// Each site has its own handle style.
const HANDLES = {
    'ts-live': (p) => `${p.first}.${p.last}`,
    'ladder-live': (p) => `${p.last}_tennis`,
    'fmp4-live': (p) => `${cap(p.first)}${cap(p.last)}`,
};
const RENAMED = {
    'ts-live': (p) => `${p.first}.${p.last}.official`,
    'ladder-live': (p) => `${p.last}_${p.first}`,
    'fmp4-live': (p) => `${cap(p.first)}${cap(p.last)}Live`,
};

// ---- players and sites ------------------------------------------------------------------------------

const SITES = ['ts-live', 'ladder-live', 'fmp4-live'];
// People on two sites (under each site's own handle style): [site, site] for these people.
const CROSS = [['ts-live', 'ladder-live'], ['ts-live', 'ladder-live'], ['ts-live', 'fmp4-live'],
    ['ts-live', 'fmp4-live'], ['ladder-live', 'fmp4-live']];

// Surnames are the scarce part: three sites of 40, less the people on two sites.
const needed = PER_SITE * SITES.length - CROSS.length;
const people = [];
if (new Set(LAST).size < needed) throw new Error(`${needed} players need as many surnames; LAST has ${new Set(LAST).size}`);
for (let n = 0; people.length < needed; n++) people.push(person(n));

const roster = Object.fromEntries(SITES.map((site) => [site, []]));
let next = 0;
CROSS.forEach((sites) => {
    const p = people[next++];
    for (const site of sites) roster[site].push({ person: p, cross: sites });
});
for (const site of SITES) {
    while (roster[site].length < PER_SITE) roster[site].push({ person: people[next++], cross: null });
}

function channelId(site, i) {
    if (site === 'ts-live') return `acct-${hash('id', site, i).toString('hex').slice(0, 10)}`;
    const base = site === 'ladder-live' ? 10_000_000 : 300_000;
    return String(base + Math.floor(unit('id', site, i) * 9 * base));
}

// Live at `t` ms from the epoch.
function liveAt(site, id, t) {
    const day = Math.floor(t / 86_400_000);
    return [day - 1, day].some((d) => dailySessions(SEED, site, id, DAILY, d).some((s) => s.startMs <= t && t < s.endMs));
}

// ---- faults (session-scoped: every session of that player repeats them) -----------------------------

const FAULTS = {
    'ts-live': [
        [{ type: 'playlistStatus', scope: 'session', at: '5m', until: '5m20s', status: 503 },
            { type: 'restart', scope: 'session', at: '12m', value: 0 },
            { type: 'damage', scope: 'session', at: '18m', until: '18m10s', kind: 'single-frame', every: 3 }],
        [{ type: 'skip', scope: 'session', at: '8m', count: 4 }],
        [{ type: 'codecChange', scope: 'session', at: '15m', until: '16m' }],
    ],
    'ladder-live': [
        [{ type: 'restart', scope: 'session', at: '10m', value: 1 }, { type: 'paid', scope: 'session', at: '16m', until: '17m' }],
        [{ type: 'stalePlaylist', scope: 'session', at: '6m', until: '6m30s' }],
    ],
    'fmp4-live': [
        [{ type: 'edgeOutage', scope: 'session', edge: 'b', at: '4m', until: '6m', status: 403 },
            { type: 'edgeOutage', scope: 'session', edge: 'a', at: '15m', until: '15m30s', status: 404 },
            { type: 'damage', scope: 'session', at: '9m', until: '9m30s', kind: 'zero-size-sample', every: 2 }],
        [{ type: 'showState', scope: 'session', at: '12m', until: '12m45s', state: 'group' },
            { type: 'segmentStatus', scope: 'session', at: '17m', until: '18m', status: 429, ratio: 0.3 }],
    ],
};
const RENAME_AT = ['40m', '1h30m', '3h'];

// ---- the account's follows and the download lists -----------------------------------------------------

// Players live a minute in, first, so the demo records from the start; then the rest, by seed.
function ranked(site, channels) {
    const early = (c) => (liveAt(site, c.id, 60_000) ? 0 : 1);
    return [...channels].sort((a, b) => early(a) - early(b) || unit('rank', site, a.id) - unit('rank', site, b.id));
}

const sites = {};
const lists = {};
for (const site of SITES) {
    const channels = roster[site].map((entry, i) => ({ id: channelId(site, i), name: HANDLES[site](entry.person), entry }));
    const order = ranked(site, channels);
    const listedCount = site === 'ts-live' ? 5 : 3;
    // ts-live: the account follows 12, the first 5 of them listed (live ones first). Other
    // sites: a few listed. Cross-site players are always among the followed and listed ones on
    // ts-live, so their two handles both show up in the demo's lists.
    const crossFirst = [...order.filter((c) => c.entry.cross), ...order.filter((c) => !c.entry.cross)];
    const followed = site === 'ts-live' ? [...order.slice(0, 3), ...crossFirst.filter((c) => !order.slice(0, 3).includes(c))].slice(0, 12) : [];
    const listed = site === 'ts-live' ? followed.slice(0, listedCount) : [...order.slice(0, 2), ...crossFirst.filter((c) => !order.slice(0, 2).includes(c))].slice(0, listedCount);
    // Faults go to listed players (they are recorded), renames to one listed and one other.
    const faulted = new Map(FAULTS[site].map((faults, i) => [listed[i].id, faults]));
    const renamed = new Map([[listed[listed.length - 1].id, RENAME_AT[0]], [order[order.length - 1].id, RENAME_AT[SITES.indexOf(site) % 2 + 1]]]);
    sites[site] = channels.map((c) => ({
        id: c.id, name: c.name,
        ...(site === 'fmp4-live' ? { obfuscated: unit('obfuscated', c.id) < 0.5 } : {}),
        schedule: { daily: DAILY },
        ...(renamed.has(c.id) ? { renames: [{ at: renamed.get(c.id), name: RENAMED[site](c.entry.person) }] } : {}),
        ...(faulted.has(c.id) ? { faults: faulted.get(c.id) } : {}),
    }));
    lists[site] = listed.map((c) => ({ id: c.id, name: c.name }));
    if (site === 'ts-live') sites.follows = followed.map((c) => c.id);
}

const scenario = {
    name: 'demo',
    description: 'Three tennis broadcaster sites, each with about 40 made-up players who stream a few sessions a day, so 5 to 10 are live at once; the account follows 12 players on the account-gated site; a few players stream on two sites under different handles and a few change handles; faults are attached to some players\' sessions (session-scoped, so every session repeats them). A file host serving prepared matches; two upload destinations with processing, removals, notices, cache windows, quotas and forced logouts. Generated by deploy/demo/players.mjs.',
    seed: SEED,
    epoch: null,
    segmentRetentionS: 120,
    sites: {
        'ts-live': {
            accounts: [{ username: 'demo', password: 'demo', accountId: 'acct-demo', follows: sites.follows }],
            streamTokenTtlS: 10,
            channels: sites['ts-live'],
            faults: [{ type: 'tokenRevoke', at: '40m' }],
        },
        'ladder-live': { channels: sites['ladder-live'] },
        'fmp4-live': {
            edges: ['a', 'b', 'c'],
            obfuscation: { keys: { k1: 'demo-key-one', k2: 'demo-key-two' }, keyId: 'k1' },
            channels: sites['fmp4-live'],
            faults: [{ type: 'obfuscationKey', at: '1h', keyId: 'k2' }],
        },
        'file-host': {
            albums: [{ id: 'day-one', title: 'Day one, full matches' }],
            files: [
                { id: 'm1a7Qx', name: `${cap(people[0].last)} v ${cap(people[7].last)}, full match.mp4`, album: 'day-one' },
                { id: 'm2b8Ry', name: `${cap(people[3].last)} v ${cap(people[11].last)}, full match.mp4`, album: 'day-one', at: '5m' },
                { id: 'm3c9Sz', name: 'Practice session.mp4' },
            ],
            signatureTtlS: 120,
            redirectHops: 1,
            faults: [
                { type: 'transferStall', at: '10m', until: '12m', mode: 'stall', afterBytes: 1048576, stallS: 90 },
                { type: 'transferStall', at: '20m', until: '21m', mode: 'cut', afterBytes: 4194304, file: 'm1a7Qx' },
                { type: 'etagChange', at: '40m', file: 'm3c9Sz' },
            ],
        },
        'form-host': {
            accounts: [{ username: 'demo', password: 'demo-password', displayName: 'Demo' }],
            processingS: 180,
            processingRules: [{ titleMatches: '\\bfail\\b', outcome: 'failed', recoverAfterS: 600 }],
            removals: [{ shorterThanS: 120, afterS: 1800, reason: 'too short' }],
            bannedWords: [{ word: 'Brandname', action: 'refuse' }, { word: 'Sponsor', action: 'replace-notice', replacement: 'partner' }],
            visibilityRules: [{ word: 'walkover', reason: 'incomplete match' }],
            faults: [
                { type: 'cacheWindow', at: '20m', until: '22m', path: '/upload-video/' },
                { type: 'chunkFault', at: '30m', until: '35m', mode: 'drop', ratio: 0.2 },
                { type: 'listStatus', at: '45m', until: '45m10s', status: 404 },
                { type: 'logout', at: '1h' },
            ],
        },
        'api-host': {
            accounts: [{ username: 'demo', password: 'demo-password' }],
            rotateRefreshTokens: true,
            accessTokenTtlS: 900,
            processingS: 120,
            minDurationS: 60,
            bannedWords: [{ word: 'Brandname' }],
            removals: [{ titleMatches: '\\breject me\\b', afterS: 600, kind: 'rejected', reason: 'rights holder' }],
            quota: { dailyUnits: 10000 },
            faults: [
                { type: 'uploadFault', at: '15m', until: '16m', mode: 'drop', ratio: 0.3 },
                { type: 'apiStatus', at: '25m', until: '25m30s', status: 503, api: 'videos' },
                { type: 'revokeTokens', at: '2h' },
            ],
        },
    },
};

function cap(word) {
    return word[0].toUpperCase() + word.slice(1);
}

// ---- the same players' numbers, for the reader ---------------------------------------------------------

const live = Object.fromEntries(SITES.map((site) => {
    const counts = [];
    for (let minute = 0; minute < 24 * 60; minute += 5) counts.push(sites[site].filter((c) => liveAt(site, c.id, minute * 60_000)).length);
    return [site, { min: Math.min(...counts), mean: +(counts.reduce((a, b) => a + b, 0) / counts.length).toFixed(1), max: Math.max(...counts) }];
}));

writeFileSync(path.join(ROOT, 'packages', 'simulator', 'scenarios', 'demo.json'), JSON.stringify(scenario, null, 2) + '\n');
writeFileSync(path.join(ROOT, 'deploy', 'demo', 'download-lists.json'), JSON.stringify({
    comment: 'The PC\'s download lists at the demo\'s first start (written by deploy/demo/players.mjs). Edits made later on the website or the phone stay.',
    lists,
}, null, 2) + '\n');
process.stdout.write(JSON.stringify({
    players: Object.fromEntries(SITES.map((site) => [site, sites[site].length])),
    followed: sites.follows.length,
    listed: Object.fromEntries(SITES.map((site) => [site, lists[site].map((c) => c.name)])),
    crossSite: CROSS.map((pair, i) => pair.map((site) => HANDLES[site](people[i]))),
    renames: Object.fromEntries(SITES.map((site) => [site, sites[site].filter((c) => c.renames).map((c) => `${c.name} -> ${c.renames[0].name} at ${c.renames[0].at}`)])),
    liveOverADay: live,
}, null, 2) + '\n');
