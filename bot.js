/**
 * Prayer-cycle bot (Discord, Node).
 *
 * Two 12-hour cycles a day starting 6:30 AM and 6:30 PM (America/Chicago by default).
 * Five prayers per cycle, offset from the cycle start: 6:30, 12:10, 4:10, 5:10, 5:30.
 * Each prayer's window runs until the next one begins; the 5th runs to the next cycle.
 * Miss a window and that cycle is void until the next cycle starts.
 * At each prayer time the bot joins the enabled voice channel, plays prayer.ogg, and leaves.
 *
 * Env: DISCORD_TOKEN (required), STATE_FILE, BOT_TZ, AUDIO_FILE
 */
const fs = require('node:fs');
const path = require('node:path');
const { DateTime } = require('luxon');
const {
  Client, GatewayIntentBits, SlashCommandBuilder, PermissionFlagsBits, MessageFlags,
} = require('discord.js');
const {
  joinVoiceChannel, createAudioPlayer, createAudioResource, entersState,
  AudioPlayerStatus, VoiceConnectionStatus, NoSubscriberBehavior, getVoiceConnection,
} = require('@discordjs/voice');

const TZ = process.env.BOT_TZ || 'America/Chicago';
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'state.json');
const AUDIO_FILE = process.env.AUDIO_FILE || path.join(__dirname, 'prayer.ogg');

const NAMES = ['1st', '2nd', '3rd', '4th', '5th'];
const OFFSETS = [0, 340, 580, 640, 660]; // minutes after cycle start
const CYCLE_LEN = 720;
const CYCLE_STARTS = [[6, 30], [18, 30]];

// ------------------------------------------------------------------ state
let state = { lastCheck: null, users: {}, voice: {} };

function loadState() {
  try {
    state = { ...state, ...JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) };
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('could not read state:', e);
  }
  state.users ||= {};
  state.voice ||= {};
}

function saveState() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (e) {
    console.error('could not save state:', e);
  }
}

// ------------------------------------------------------------------ time helpers
const nowTz = () => DateTime.now().setZone(TZ);

function cycleStartsAround(now) {
  const out = [];
  for (const d of [-1, 0, 1]) {
    const day = now.plus({ days: d }).startOf('day');
    for (const [hour, minute] of CYCLE_STARTS) out.push(day.set({ hour, minute }));
  }
  return out.sort((a, b) => a.toMillis() - b.toMillis());
}
const currentCycle = (now) => cycleStartsAround(now).filter((s) => s <= now).pop();
const nextCycle = (now) => cycleStartsAround(now).find((s) => s > now);
const prayerTime = (start, i) => start.plus({ minutes: OFFSETS[i] });
const windowEnd = (start, i) => start.plus({ minutes: i < 4 ? OFFSETS[i + 1] : CYCLE_LEN });
function currentPrayerIndex(start, now) {
  let idx = 0;
  for (let i = 0; i < 5; i++) if (prayerTime(start, i) <= now) idx = i;
  return idx;
}
// Discord timestamp: renders in each viewer's own timezone
const fmt = (dt) => `<t:${Math.floor(dt.toSeconds())}:t>`;

function timesMessage(now) {
  const day = now.startOf('day');
  const a = day.set({ hour: CYCLE_STARTS[0][0], minute: CYCLE_STARTS[0][1] });
  const b = day.set({ hour: CYCLE_STARTS[1][0], minute: CYCLE_STARTS[1][1] });
  const lines = ['Miracle of Prayer, Islam Prayer Times:'];
  NAMES.forEach((n, i) => lines.push(`- ${n}, ${fmt(prayerTime(a, i))} or ${fmt(prayerTime(b, i))}`));
  lines.push('-# If you miss ANY of these prayer times, you will need to wait until the next CRDG day and start over (12 hour cycles)');
  return lines.join('\n');
}

// ------------------------------------------------------------------ user records
function getRec(user, start) {
  const key = start.toISO();
  user.cycles[key] ||= { done: [false, false, false, false, false], failedNotified: false };
  const keys = Object.keys(user.cycles).sort();
  if (keys.length > 20) keys.slice(0, -20).forEach((k) => delete user.cycles[k]);
  return user.cycles[key];
}
const trackedIn = (user, start) => DateTime.fromISO(user.trackFrom) <= start;
function firstMissed(rec, curIdx) {
  for (let j = 0; j < curIdx; j++) if (!rec.done[j]) return j;
  return null;
}

// ------------------------------------------------------------------ voice
const voiceBusy = new Set();

async function playInVoice(client, guildId, channelId) {
  if (voiceBusy.has(guildId)) return;
  voiceBusy.add(guildId);
  let connection;
  try {
    let channel;
    try {
      channel = await client.channels.fetch(channelId);
    } catch (e) {
      if (e.code === 10003 || e.code === 50001) { // deleted channel, or no access to it
        console.error(`voice: saved channel ${channelId} is gone or not visible; clearing it. Re-run /enable pray in the voice channel.`);
        if (state.voice[guildId] === channelId) { delete state.voice[guildId]; saveState(); }
        return;
      }
      throw e;
    }
    if (!channel || !channel.members) return;
    if (![...channel.members.values()].some((m) => !m.user.bot)) return; // nobody in the call

    console.log(`voice: joining ${channel.name} (audio exists=${fs.existsSync(AUDIO_FILE)})`);
    connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
    });
    connection.on('stateChange', (o, n) => console.log(`voice connection: ${o.status} -> ${n.status}`));
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);

    const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    player.on('error', (e) => console.error('player error:', e));
    connection.subscribe(player);
    player.play(createAudioResource(AUDIO_FILE));
    await entersState(player, AudioPlayerStatus.Playing, 10_000);
    console.log('voice: playing');
    await entersState(player, AudioPlayerStatus.Idle, 120_000);
    console.log('voice: finished');
  } catch (e) {
    console.error(`voice playback failed in guild ${guildId}:`, e);
  } finally {
    try { (connection || getVoiceConnection(guildId))?.destroy(); } catch {}
    voiceBusy.delete(guildId);
  }
}

function playAllVoice(client) {
  for (const [gid, cid] of Object.entries(state.voice)) playInVoice(client, gid, cid);
}

// ------------------------------------------------------------------ scheduler
function tick(client) {
  const now = nowTz();
  let last = state.lastCheck ? DateTime.fromISO(state.lastCheck).setZone(TZ) : now.minus({ seconds: 20 });
  if (now.diff(last, 'minutes').minutes > 10) last = now.minus({ seconds: 20 }); // no replay after downtime

  for (const s of cycleStartsAround(now)) {
    for (let i = 0; i < 5; i++) {
      const t = prayerTime(s, i);
      if (last < t && t <= now) playAllVoice(client); // audio only, no text
      const c = windowEnd(s, i);
      if (last < c && c <= now) {
        for (const u of Object.values(state.users)) {
          if (!trackedIn(u, s)) continue;
          const rec = getRec(u, s);
          if (!rec.done[i] && !rec.failedNotified) rec.failedNotified = true; // silent; /status shows it
        }
      }
    }
  }
  state.lastCheck = now.toISO();
  saveState();
}

// ------------------------------------------------------------------ commands
const featureOption = (o) => o.setName('feature').setDescription('What to change').setRequired(true)
  .addChoices({ name: 'pray', value: 'pray' });

const commands = [
  new SlashCommandBuilder().setName('enable')
    .setDescription('Enable a feature. /enable pray plays the reminder audio in your voice call')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(featureOption),
  new SlashCommandBuilder().setName('disable')
    .setDescription('Disable a feature. /disable pray stops the voice reminders')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addStringOption(featureOption),
  new SlashCommandBuilder().setName('testpray')
    .setDescription('Play the reminder audio right now to test it')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild),
  new SlashCommandBuilder().setName('times').setDescription('Post the prayer times (shown in everyone\'s local time)'),
  new SlashCommandBuilder().setName('join').setDescription('Start tracking your prayers'),
  new SlashCommandBuilder().setName('leave').setDescription('Stop tracking'),
  new SlashCommandBuilder().setName('prayed').setDescription('Mark the currently open prayer as done'),
  new SlashCommandBuilder().setName('status').setDescription('Show your progress this cycle'),
].map((c) => c.toJSON());

const EPH = { flags: MessageFlags.Ephemeral };

async function handle(client, i) {
  const name = i.commandName;
  const uid = i.user.id;

  if (name === 'enable') {
    const vc = i.member?.voice?.channel;
    if (!vc) return i.reply({ content: 'Join the voice channel you want reminders in, then run `/enable pray` again.', ...EPH });
    state.voice[i.guildId] = vc.id;
    saveState();
    return i.reply({
      content: `🔔 Prayer audio enabled. At each prayer time I'll join **${vc.name}** (if anyone's in it), play the reminder, and leave.`,
      ...EPH,
    });
  }
  if (name === 'disable') {
    delete state.voice[i.guildId];
    saveState();
    return i.reply({ content: 'Prayer audio disabled.', ...EPH });
  }
  if (name === 'testpray') {
    const cid = i.member?.voice?.channel?.id || state.voice[i.guildId];
    if (!cid) return i.reply({ content: 'Join a voice channel and run `/enable pray` first.', ...EPH });
    playInVoice(client, i.guildId, cid);
    return i.reply({ content: 'Playing…', ...EPH });
  }
  if (name === 'times') return i.reply(timesMessage(nowTz()));

  if (name === 'join') {
    const now = nowTz();
    const cur = currentCycle(now);
    const start = currentPrayerIndex(cur, now) === 0 ? cur : nextCycle(now);
    state.users[uid] ||= { trackFrom: start.toISO(), cycles: {} };
    saveState();
    return i.reply({ content: `You're in. Tracking starts at ${fmt(start)}.`, ...EPH });
  }
  if (name === 'leave') {
    delete state.users[uid];
    saveState();
    return i.reply({ content: 'Removed.', ...EPH });
  }

  // /prayed and /status need a joined user
  const u = state.users[uid];
  if (!u) return i.reply({ content: 'Use `/join` first.', ...EPH });
  const now = nowTz();
  const s = currentCycle(now);
  if (!trackedIn(u, s)) {
    return i.reply({ content: `Tracking starts at ${fmt(DateTime.fromISO(u.trackFrom).setZone(TZ))}.`, ...EPH });
  }
  const rec = getRec(u, s);
  const idx = currentPrayerIndex(s, now);
  const missed = firstMissed(rec, idx);

  if (name === 'prayed') {
    if (missed !== null) {
      return i.reply({ content: `You missed the ${NAMES[missed]} prayer. This cycle is void — start over at ${fmt(nextCycle(now))}.`, ...EPH });
    }
    if (rec.done[idx]) {
      return i.reply({
        content: idx < 4
          ? `${NAMES[idx]} prayer already logged. Next: ${NAMES[idx + 1]} at ${fmt(prayerTime(s, idx + 1))}.`
          : "Already logged — that's the last one this cycle.",
        ...EPH,
      });
    }
    rec.done[idx] = true;
    saveState();
    return i.reply(rec.done.every(Boolean)
      ? `✅ <@${uid}> completed all 5 prayers this cycle!`
      : `✅ <@${uid}> logged the ${NAMES[idx]} prayer. Next: ${NAMES[idx + 1]} at ${fmt(prayerTime(s, idx + 1))}.`);
  }

  if (name === 'status') {
    const lines = NAMES.map((n, j) => {
      const mark = rec.done[j] ? '✅' : j < idx ? '❌' : j === idx ? '⏳' : '▫️';
      return `${mark} ${n} — ${fmt(prayerTime(s, j))}`;
    });
    lines.push(missed !== null
      ? `\nCycle void. Restart at ${fmt(nextCycle(now))}.`
      : `\nCurrent window closes at ${fmt(windowEnd(s, idx))}.`);
    return i.reply({ content: lines.join('\n'), ...EPH });
  }
}

// ------------------------------------------------------------------ main
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });

client.once('clientReady', async () => {
  loadState();
  await client.application.commands.set(commands);
  console.log(`logged in as ${client.user.tag}; ${commands.length} commands registered; tz=${TZ}`);
  tick(client);
  setInterval(() => { try { tick(client); } catch (e) { console.error('tick failed:', e); } }, 20_000);
});

client.on('interactionCreate', async (i) => {
  if (!i.isChatInputCommand()) return;
  try {
    await handle(client, i);
  } catch (e) {
    console.error(`command ${i.commandName} failed:`, e);
    if (!i.replied && !i.deferred) i.reply({ content: 'Something went wrong.', ...EPH }).catch(() => {});
  }
});

process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

if (require.main === module) {
  if (!process.env.DISCORD_TOKEN) { console.error('DISCORD_TOKEN is not set'); process.exit(1); }
  client.login(process.env.DISCORD_TOKEN);
}

module.exports = { timesMessage, cycleStartsAround, prayerTime, currentCycle, currentPrayerIndex, nowTz, playInVoice };
