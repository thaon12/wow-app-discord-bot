/**
 * bench-schedule.js
 *
 * /bench: posts the "Bench and absences" embed (Week | Tue/Thu |
 * Mon/Wed) and keeps it updated from the Precision Forever Organizer sheet.
 * The bot edits the same message on every update instead of posting a new one.
 *
 *   /bench post                 posts the embed in the channel you run it in
 *                                  (removes the old one if it was posted elsewhere)
 *   /bench frequency hours:24   how often it updates, 1 to 168 hours
 *   /bench refresh              updates it right now
 *   /bench embed title:... subheader:... footer:...
 *                               changes any of the three; type "reset" to go
 *                               back to the default (or remove the subheader)
 * Type \n in the text to start a new line.
 *
 * GMs and Officers can run it. Settings are saved per server in
 * bench-config.json (next to this file, gitignored) so they survive restarts.
 *
 * Reads columns AC (week line) and AD (special note, shown as typed under the
 * names) of the Bench-Tue and Bench-Wed tabs, which already hold each
 * week's line, e.g. "12/8 - 12/14    Dante One (absent)    **(volunteer)**".
 * Weeks are matched between the two tabs by their date range. Weeks that have
 * already ended are hidden, and the next 4 weeks are shown.
 *
 * .env settings (the tabs' "Publish to web" CSV links, kept out of GitHub):
 *   SCHEDULE_TUE_CSV_URL  Bench-Tue link
 *   SCHEDULE_WED_CSV_URL  Bench-Wed link
 *
 * Needs Node 18 or newer (uses the built-in fetch).
 */

const fs = require('fs');
const path = require('path');
const { EmbedBuilder, SlashCommandBuilder, MessageFlags } = require('discord.js');

const TUE_URL = process.env.SCHEDULE_TUE_CSV_URL;
const WED_URL = process.env.SCHEDULE_WED_CSV_URL;

const CONFIG_FILE = path.join(__dirname, 'bench-config.json');
const DEFAULT_HOURS = 24;
const DEFAULT_TITLE = 'Bench and absences';
const DEFAULT_FOOTER = 'Last updated';
const LINE_COLUMN = 28; // column AC
const NOTE_COLUMN = 29; // column AD, special note shown under the names
const MAX_WEEKS = 4;
const BLANK = '\u200b';
// Discord doesn't allow setting the space between columns, so the Tue/Thu
// and Mon/Wed columns get indented with em spaces. The zero-width space in front keeps
// Discord from trimming them off.
const COLUMN_GAP = '\u200b\u2003\u2003';
const HOUR_MS = 60 * 60 * 1000;
const WEEK_PATTERN = /^\d{1,2}\/\d{1,2}\s*-\s*\d{1,2}\/\d{1,2}$/;

// ─── Config ──────────────────────────────────────────────────────────────────

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('Could not read bench-config.json:', err);
    return {};
  }
}

function saveConfig(config) {
  // Write to a temp file first, then rename, so a crash mid-write can't leave
  // a half-written config behind.
  const tmp = `${CONFIG_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2));
  fs.renameSync(tmp, CONFIG_FILE);
}

function updateGuildConfig(guildId, changes) {
  const config = loadConfig();
  config[guildId] = { ...config[guildId], ...changes };
  saveConfig(config);
  return config[guildId];
}

// ─── CSV ─────────────────────────────────────────────────────────────────────

// Small CSV parser that handles quoted cells with commas or line breaks.
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQuotes = false;
      else cell += ch;
    } else if (ch === '"') inQuotes = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

// ─── Dates ───────────────────────────────────────────────────────────────────

// Turns the end of "12/29 - 1/4" into a Date, picking the year closest to today
// so weeks that cross New Year work without a year in the sheet.
function weekEndDate(weekText, today = new Date()) {
  const end = weekText.split('-').pop().trim();
  const m = end.match(/^(\d{1,2})\/(\d{1,2})/);
  if (!m) return null;

  const month = Number(m[1]) - 1;
  const day = Number(m[2]);
  let best = null;
  for (const year of [today.getFullYear() - 1, today.getFullYear(), today.getFullYear() + 1]) {
    const d = new Date(year, month, day, 23, 59, 59);
    if (!best || Math.abs(d - today) < Math.abs(best - today)) best = d;
  }
  return best;
}

// ─── Data ────────────────────────────────────────────────────────────────────

// Splits "12/8 - 12/14    Dante One (absent)    **(volunteer)**" into the week
// and the names. The pieces are separated by tabs or runs of spaces.
function splitLine(line) {
  const parts = line.split(/\t+|\s{2,}/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length || !WEEK_PATTERN.test(parts[0])) return null;
  return { week: parts[0], names: parts.slice(1) };
}

// Returns the tab's weeks in sheet order, as { week, names }.
async function loadTab(url) {
  // Google serves published sheets from several cached copies, and they don't
  // all update at the same moment. A unique value on the end of the link and
  // a no-cache header ask for a fresh copy every time.
  const fresh = `${url}${url.includes('?') ? '&' : '?'}nocache=${Date.now()}`;
  const res = await fetch(fresh, { headers: { 'Cache-Control': 'no-cache', Pragma: 'no-cache' } });
  if (!res.ok) throw new Error(`Sheet fetch failed: ${res.status} ${res.statusText}`);
  const rows = parseCsv(await res.text());

  const seen = new Set();
  const weeks = [];
  for (const r of rows) {
    const parsed = splitLine(r[LINE_COLUMN] ?? '');
    if (!parsed || seen.has(parsed.week)) continue;
    seen.add(parsed.week);
    // The note shows as typed, so any formatting (like *italics*) comes from
    // the cell. Each line of the note becomes its own line in the embed.
    const noteLines = (r[NOTE_COLUMN] ?? '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    parsed.names.push(...noteLines);
    weeks.push(parsed);
  }
  return weeks;
}

async function loadWeeks() {
  const [tue, wed] = await Promise.all([loadTab(TUE_URL), loadTab(WED_URL)]);
  const tueByWeek = new Map(tue.map((w) => [w.week, w.names]));
  const wedByWeek = new Map(wed.map((w) => [w.week, w.names]));
  const now = new Date();

  // Use the Tuesday tab's week order, and add any Wednesday-only weeks after.
  const order = [...tueByWeek.keys(), ...[...wedByWeek.keys()].filter((wk) => !tueByWeek.has(wk))];

  return order
    .filter((wk) => {
      const end = weekEndDate(wk, now);
      return end && end >= now; // upcoming only
    })
    .slice(0, MAX_WEEKS)
    .map((wk) => ({
      week: wk,
      tue: tueByWeek.get(wk) ?? [],
      wed: wedByWeek.get(wk) ?? [],
    }));
}

// cfg holds the server's saved title, subheader and footer (see /bench embed).
function buildEmbed(weeks, cfg = {}) {
  const embed = new EmbedBuilder()
    .setTitle(cfg.title || DEFAULT_TITLE)
    .setColor(0x7f77dd)
    .setTimestamp();

  // The zero-width line at the top of the footer adds a little space between
  // the list and the footer.
  const footer = cfg.footer ?? DEFAULT_FOOTER;
  embed.setFooter({ text: `${BLANK}\n${footer || BLANK}` });

  if (!weeks.length) {
    return embed.setDescription('No upcoming weeks in the sheet.');
  }

  // Same idea under the subheader: an empty line before the list starts.
  if (cfg.subheader) embed.setDescription(`${cfg.subheader}\n${BLANK}`);

  const fields = [];
  weeks.forEach((w, i) => {
    const first = i === 0;
    fields.push(
      { name: first ? 'Week' : BLANK, value: w.week, inline: true },
      { name: first ? `${COLUMN_GAP}Tue/Thu` : BLANK, value: (w.tue.length ? w.tue : ['-']).map((n) => COLUMN_GAP + n).join('\n'), inline: true },
      { name: first ? `${COLUMN_GAP}Mon/Wed` : BLANK, value: (w.wed.length ? w.wed : ['-']).map((n) => COLUMN_GAP + n).join('\n'), inline: true },
    );
  });
  return embed.addFields(fields);
}

// ─── Message ─────────────────────────────────────────────────────────────────

async function fetchSavedMessage(client, cfg) {
  if (!cfg?.channelId || !cfg?.messageId) return null;
  try {
    const channel = await client.channels.fetch(cfg.channelId);
    return await channel.messages.fetch(cfg.messageId);
  } catch {
    return null;
  }
}

// Edits the saved message with fresh sheet data. Returns false if there's no
// saved message to edit (never posted, or it was deleted).
const refreshQueue = new Map(); // guildId -> promise of the last refresh

// Runs refreshes for a server one at a time, so a slow older refresh can't
// finish after a newer one and put old data back on the embed.
function refreshGuild(client, guildId) {
  const prev = refreshQueue.get(guildId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => doRefresh(client, guildId));
  refreshQueue.set(guildId, next);
  return next;
}

async function doRefresh(client, guildId) {
  const cfg = loadConfig()[guildId];
  const msg = await fetchSavedMessage(client, cfg);
  if (!msg) return false;

  const embed = buildEmbed(await loadWeeks(), cfg);
  await msg.edit({ embeds: [embed] });
  updateGuildConfig(guildId, { lastUpdated: Date.now() });
  console.log(`[bench] Updated schedule embed in guild ${guildId}`);
  return true;
}

// ─── Timer ───────────────────────────────────────────────────────────────────

const timers = new Map(); // guildId -> timeout

function scheduleNext(client, guildId) {
  clearTimeout(timers.get(guildId));

  const cfg = loadConfig()[guildId];
  if (!cfg?.messageId) return;

  const hours = cfg.frequencyHours ?? DEFAULT_HOURS;
  const last = cfg.lastUpdated ?? 0;
  const wait = Math.max(0, last + hours * HOUR_MS - Date.now());

  timers.set(
    guildId,
    setTimeout(async () => {
      try {
        const ok = await refreshGuild(client, guildId);
        if (!ok) {
          console.log(`[bench] Schedule message in guild ${guildId} is gone, stopping updates until /bench post`);
          return;
        }
      } catch (err) {
        console.error('[bench]', err);
        // Try again in an hour instead of waiting a full cycle.
        updateGuildConfig(guildId, { lastUpdated: Date.now() - (hours - 1) * HOUR_MS });
      }
      scheduleNext(client, guildId);
    }, wait),
  );
}

function attachBenchSchedule(client) {
  if (!TUE_URL || !WED_URL) {
    console.log('[bench] SCHEDULE_TUE_CSV_URL or SCHEDULE_WED_CSV_URL missing from .env, /bench won\'t be able to read the sheet');
  }
  client.once('ready', () => {
    // Pick up where each server left off. Anything overdue updates right away.
    for (const guildId of Object.keys(loadConfig())) scheduleNext(client, guildId);
  });
}

// ─── /bench ──────────────────────────────────────────────────────────────────

const benchCommand = new SlashCommandBuilder()
  .setName('bench')
  .setDescription('Bench and absences embed')
  .addSubcommand((sub) =>
    sub.setName('post').setDescription('Post the schedule in this channel'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('frequency')
      .setDescription('Set how often the schedule updates')
      .addIntegerOption((opt) =>
        opt
          .setName('hours')
          .setDescription('Hours between updates (1 to 168)')
          .setMinValue(1)
          .setMaxValue(168)
          .setRequired(true),
      ),
  )
  .addSubcommand((sub) =>
    sub.setName('refresh').setDescription('Update the schedule now'),
  )
  .addSubcommand((sub) =>
    sub
      .setName('embed')
      .setDescription('Change the title, subheader or footer (fill in any of them)')
      .addStringOption((opt) =>
        opt.setName('title').setDescription('New title, or "reset"').setMaxLength(256),
      )
      .addStringOption((opt) =>
        opt.setName('subheader').setDescription('Text under the title, or "reset" to remove it').setMaxLength(1000),
      )
      .addStringOption((opt) =>
        opt.setName('footer').setDescription('New footer, or "reset"').setMaxLength(200),
      ),
  );

async function handleBenchCommand(interaction) {
  const member = interaction.member;
  const isGM = process.env.GM_ROLE_ID && member.roles.cache.has(process.env.GM_ROLE_ID);
  const isOfficer = process.env.OFFICER_ROLE_ID && member.roles.cache.has(process.env.OFFICER_ROLE_ID);
  if (!isGM && !isOfficer) {
    await interaction.reply({ content: '❌ Only GMs and Officers can run this command.', flags: MessageFlags.Ephemeral });
    return;
  }

  if (!TUE_URL || !WED_URL) {
    await interaction.reply({
      content: '❌ The sheet links are missing. Add SCHEDULE_TUE_CSV_URL and SCHEDULE_WED_CSV_URL to the bot\'s .env and restart it.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const { client, guildId } = interaction;
  const sub = interaction.options.getSubcommand();

  // Reading the sheet can take a few seconds, so acknowledge first.
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    if (sub === 'post') {
      const embed = buildEmbed(await loadWeeks(), loadConfig()[guildId]);
      const old = await fetchSavedMessage(client, loadConfig()[guildId]);
      const msg = await interaction.channel.send({ embeds: [embed] });
      if (old) await old.delete().catch(() => {});

      const cfg = updateGuildConfig(guildId, {
        channelId: msg.channelId,
        messageId: msg.id,
        lastUpdated: Date.now(),
      });
      scheduleNext(client, guildId);
      await interaction.editReply(
        `✅ Schedule posted. It updates every **${cfg.frequencyHours ?? DEFAULT_HOURS}** hours.` +
          (old ? ' The old one was removed.' : ''),
      );
      return;
    }

    if (sub === 'frequency') {
      const hours = interaction.options.getInteger('hours', true);
      const cfg = updateGuildConfig(guildId, { frequencyHours: hours });
      scheduleNext(client, guildId);
      await interaction.editReply(
        cfg.messageId
          ? `✅ The schedule now updates every **${hours}** hours.`
          : `✅ Saved: every **${hours}** hours. Run \`/bench post\` in a channel to start it.`,
      );
      return;
    }

    if (sub === 'embed') {
      const defaults = { title: `"${DEFAULT_TITLE}"`, subheader: 'removed', footer: `"${DEFAULT_FOOTER}"` };
      const labels = { title: 'Title', subheader: 'Subheader', footer: 'Footer' };
      const changes = {};
      const notes = [];

      for (const key of ['title', 'subheader', 'footer']) {
        const raw = interaction.options.getString(key);
        if (raw === null) continue; // not filled in, leave it as is
        // Typing \n in the text makes a new line.
        const text = raw.replace(/\\n/g, '\n').trim();
        if (!text || text.toLowerCase() === 'reset') {
          changes[key] = null;
          notes.push(key === 'subheader' ? 'Subheader removed' : `${labels[key]} reset to ${defaults[key]}`);
        } else {
          changes[key] = text;
          notes.push(`${labels[key]} set`);
        }
      }

      if (!notes.length) {
        await interaction.editReply('Fill in at least one of `title`, `subheader` or `footer`.');
        return;
      }

      updateGuildConfig(guildId, changes);
      const ok = await refreshGuild(client, guildId);
      if (ok) scheduleNext(client, guildId);
      const note = `✅ ${notes.join(', ')}.`;
      await interaction.editReply(ok ? note : `${note} It'll show once you run \`/bench post\`.`);
      return;
    }

    if (sub === 'refresh') {
      const ok = await refreshGuild(client, guildId);
      if (!ok) {
        await interaction.editReply('❌ No schedule is posted yet, or it was deleted. Run `/bench post` in a channel first.');
        return;
      }
      scheduleNext(client, guildId); // restart the countdown from now
      await interaction.editReply('✅ Schedule updated.');
    }
  } catch (err) {
    console.error('[bench]', err);
    await interaction.editReply("❌ Couldn't read the sheet. Check the bot's logs with `pm2 logs discord-bot`.");
  }
}

module.exports = { attachBenchSchedule, benchCommand, handleBenchCommand, loadWeeks, buildEmbed };
