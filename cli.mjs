#!/usr/bin/env node

// cc-time — When does Claude Code work? Hourly and daily activity heatmap.
// Zero dependencies. Reads ~/.claude/projects/ session transcripts.

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline';
import { createReadStream } from 'node:fs';

const CONCURRENCY = 8;

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  cyan: '\x1b[36m', blue: '\x1b[34m', purple: '\x1b[35m',
  orange: '\x1b[38;5;214m',
};

// Detect system timezone offset from UTC (hours)
function getLocalOffset() {
  const off = -new Date().getTimezoneOffset() / 60;
  return off;
}

const TZ_OFFSET = getLocalOffset(); // e.g. +9 for JST

function utcToLocal(utcHour) {
  return ((utcHour + TZ_OFFSET) % 24 + 24) % 24;
}

function localToUtc(localHour) {
  return ((localHour - TZ_OFFSET) % 24 + 24) % 24;
}

function bar(pct, width = 20, color = C.cyan) {
  const filled = Math.round(pct * width);
  return color + '█'.repeat(filled) + C.dim + '░'.repeat(width - filled) + C.reset;
}

function heatBlock(pct) {
  if (pct > 0.8) return C.yellow + '█' + C.reset;
  if (pct > 0.5) return C.cyan + '▓' + C.reset;
  if (pct > 0.2) return C.blue + '▒' + C.reset;
  if (pct > 0.05) return C.dim + '░' + C.reset;
  return C.dim + ' ' + C.reset;
}

function formatHour(h) {
  const ampm = h < 12 ? 'am' : 'pm';
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${h12}${ampm}`;
}

async function analyzeFile(filePath) {
  const hourCounts = new Array(24).fill(0);
  const dayCounts = new Array(7).fill(0); // 0=Sun

  const rl = createInterface({
    input: createReadStream(filePath),
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line || !line.includes('"timestamp"')) continue;

    let data;
    try { data = JSON.parse(line); } catch { continue; }

    const ts = data.timestamp;
    if (!ts) continue;

    // Parse ISO timestamp
    const m = String(ts).match(/(\d{4}-\d{2}-\d{2}T(\d{2}):\d{2})/);
    if (!m) continue;

    const utcHour = parseInt(m[2], 10);
    const localHour = ((utcHour + TZ_OFFSET) % 24 + 24) % 24;
    hourCounts[localHour]++;

    // Day of week (UTC-based for simplicity, close enough)
    const dateStr = m[1].slice(0, 10);
    const d = new Date(dateStr + 'T12:00:00Z');
    const dow = d.getDay(); // 0=Sun
    dayCounts[dow]++;
  }

  return { hourCounts, dayCounts };
}

async function scan() {
  const projectsDir = join(homedir(), '.claude', 'projects');
  let projectDirs;
  try { projectDirs = await readdir(projectsDir); } catch { return null; }

  const tasks = [];
  for (const pd of projectDirs) {
    const pp = join(projectsDir, pd);
    const ps = await stat(pp).catch(() => null);
    if (!ps?.isDirectory()) continue;
    const files = await readdir(pp).catch(() => []);
    for (const f of files) {
      if (f.endsWith('.jsonl')) tasks.push(join(pp, f));
    }
    for (const f of files) {
      const sp = join(pp, f, 'subagents');
      const ss = await stat(sp).catch(() => null);
      if (!ss?.isDirectory()) continue;
      const sfs = await readdir(sp).catch(() => []);
      for (const sf of sfs) {
        if (sf.endsWith('.jsonl')) tasks.push(join(sp, sf));
      }
    }
  }

  const globalHours = new Array(24).fill(0);
  const globalDays = new Array(7).fill(0);

  for (let i = 0; i < tasks.length; i += CONCURRENCY) {
    const batch = tasks.slice(i, i + CONCURRENCY);
    const results = await Promise.all(batch.map(async p => {
      const st = await stat(p).catch(() => null);
      if (!st || st.size < 100) return null;
      return analyzeFile(p).catch(() => null);
    }));

    for (const r of results) {
      if (!r) continue;
      for (let h = 0; h < 24; h++) globalHours[h] += r.hourCounts[h];
      for (let d = 0; d < 7; d++) globalDays[d] += r.dayCounts[d];
    }
  }

  const total = globalHours.reduce((s, v) => s + v, 0);
  const peakHour = globalHours.indexOf(Math.max(...globalHours));
  const quietHour = globalHours.indexOf(Math.min(...globalHours));
  const peakDay = globalDays.indexOf(Math.max(...globalDays));

  // Session counts per hour (count unique sessions that had any activity in that hour)
  // For now we use event counts as a proxy

  return {
    hourCounts: globalHours,
    dayCounts: globalDays,
    total,
    peakHour, // local
    quietHour, // local
    peakDay,
    tzOffset: TZ_OFFSET,
  };
}

const jsonMode = process.argv.includes('--json');
const tzName = process.argv.find(a => a.startsWith('--tz='))?.slice(5) || null;

if (!jsonMode) process.stdout.write(`  ${C.dim}Scanning timestamps...${C.reset}\r`);

const data = await scan();
if (!data) {
  console.error('Could not read ~/.claude/projects/');
  process.exit(1);
}

const { hourCounts, dayCounts, total, peakHour, quietHour, peakDay, tzOffset } = data;
const tzLabel = tzOffset >= 0 ? `UTC+${tzOffset}` : `UTC${tzOffset}`;

if (jsonMode) {
  const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  console.log(JSON.stringify({
    version: '1.0.0',
    timezone: tzLabel,
    totalEvents: total,
    peakHour: { hour: peakHour, count: hourCounts[peakHour] },
    quietHour: { hour: quietHour, count: hourCounts[quietHour] },
    peakDay: { day: DAY_NAMES[peakDay], count: dayCounts[peakDay] },
    byHour: hourCounts.map((count, h) => ({ hour: h, count })),
    byDay: dayCounts.map((count, d) => ({ day: DAY_NAMES[d], count })),
  }, null, 2));
  process.exit(0);
}

// ── Display ──────────────────────────────────────────────────────

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const maxHour = Math.max(...hourCounts);
const maxDay = Math.max(...dayCounts);

console.log(`\n  ${C.bold}${C.cyan}cc-time — Activity Heatmap${C.reset}`);
console.log(`  ${'═'.repeat(38)}`);

console.log(`\n  ${C.bold}▸ Overview${C.reset}`);
console.log(`    Timezone:      ${C.dim}${tzLabel}${C.reset}`);
console.log(`    Total events:  ${C.bold}${total.toLocaleString()}${C.reset}`);
console.log(`    Peak hour:     ${C.yellow}${C.bold}${formatHour(peakHour)}${C.reset} ${C.dim}(${(hourCounts[peakHour]/total*100).toFixed(1)}% of activity)${C.reset}`);
console.log(`    Quiet hour:    ${C.dim}${formatHour(quietHour)} (${(hourCounts[quietHour]/total*100).toFixed(1)}%)${C.reset}`);
console.log(`    Busiest day:   ${C.green}${C.bold}${DAY_NAMES[peakDay]}${C.reset} ${C.dim}(${(dayCounts[peakDay]/dayCounts.reduce((a,b)=>a+b,0)*100).toFixed(1)}% of weekly activity)${C.reset}`);

// Hourly bar chart (condensed to fit 80 cols)
console.log(`\n  ${C.bold}▸ Activity by hour${C.reset}`);
// Group into 4 bands: night (0-5), morning (6-11), afternoon (12-17), evening (18-23)
const bands = [
  { label: 'Night   00–05', hours: [0,1,2,3,4,5] },
  { label: 'Morning 06–11', hours: [6,7,8,9,10,11] },
  { label: 'Afternoon12–17', hours: [12,13,14,15,16,17] },
  { label: 'Evening 18–23', hours: [18,19,20,21,22,23] },
];

for (let h = 0; h < 24; h++) {
  const pct = maxHour > 0 ? hourCounts[h] / maxHour : 0;
  const block = bar(pct, 12);
  const isPeak = h === peakHour;
  const label = `${String(h).padStart(2, '0')}:00`;
  const count = hourCounts[h].toLocaleString().padStart(8);
  const peakMark = isPeak ? ` ${C.yellow}← peak${C.reset}` : '';
  console.log(`    ${C.dim}${label}${C.reset}  ${block}  ${C.dim}${count}${C.reset}${peakMark}`);
}

// Day of week
console.log(`\n  ${C.bold}▸ Activity by day of week${C.reset}`);
const totalDays = dayCounts.reduce((a, b) => a + b, 0);
for (let d = 0; d < 7; d++) {
  const pct = maxDay > 0 ? dayCounts[d] / maxDay : 0;
  const isToday = new Date().getDay() === d;
  const isPeakDay = d === peakDay;
  const color = isPeakDay ? C.yellow : C.cyan;
  const b = bar(pct, 16, color);
  const pctStr = (dayCounts[d] / totalDays * 100).toFixed(1) + '%';
  const mark = isPeakDay ? ` ${C.yellow}← busiest${C.reset}` : '';
  console.log(`    ${C.dim}${DAY_NAMES[d]}${C.reset}  ${b}  ${C.dim}${pctStr.padStart(6)}${C.reset}${mark}`);
}

// Heatmap mini-grid (24h × 7 days)
// Just show a simple summary
console.log(`\n  ${C.bold}▸ Night owl or early bird?${C.reset}`);
const nightCount = [0,1,2,3,4,5].reduce((s,h) => s + hourCounts[h], 0);
const morningCount = [6,7,8,9,10,11].reduce((s,h) => s + hourCounts[h], 0);
const afternoonCount = [12,13,14,15,16,17].reduce((s,h) => s + hourCounts[h], 0);
const eveningCount = [18,19,20,21,22,23].reduce((s,h) => s + hourCounts[h], 0);

const slots = [
  { label: 'Night    (00–05)', count: nightCount, color: C.purple },
  { label: 'Morning  (06–11)', count: morningCount, color: C.green },
  { label: 'Afternoon(12–17)', count: afternoonCount, color: C.yellow },
  { label: 'Evening  (18–23)', count: eveningCount, color: C.cyan },
];
const maxSlot = Math.max(...slots.map(s => s.count));
for (const { label, count, color } of slots) {
  const b = bar(count / maxSlot, 14, color);
  console.log(`    ${color}${label}${C.reset}  ${b}  ${C.dim}${(count/total*100).toFixed(1)}%${C.reset}`);
}

const topSlot = slots.reduce((a, b) => a.count > b.count ? a : b);
console.log(`\n    ${C.dim}Verdict: ${C.reset}${topSlot.color}${C.bold}${topSlot.label.split('(')[0].trim()}${C.reset} ${C.dim}is when Claude works most (${(topSlot.count/total*100).toFixed(1)}%)${C.reset}`);

console.log();
console.log(`  ${C.dim}─── Share ───${C.reset}`);
console.log(`  ${C.dim}Peak activity: ${formatHour(peakHour)} (${tzLabel}). Busiest day: ${DAY_NAMES[peakDay]}.`);
console.log(`  ${C.dim}Claude Code activity across ${total.toLocaleString()} events. #ClaudeCode${C.reset}`);
console.log();
