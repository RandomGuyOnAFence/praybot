"""
Prayer-cycle bot (Discord).

Rules implemented (America/Chicago by default):
  * Two 12-hour cycles per day, starting 6:30 AM and 6:30 PM.
  * Five prayers per cycle at offsets from the cycle start:
      1st 6:30, 2nd 12:10, 3rd 4:10, 4th 5:10, 5th 5:30  (AM-start cycle = AM/PM times,
      PM-start cycle = PM/AM times)
  * A prayer's window opens at its time and closes when the next prayer begins
    (the 5th closes when the next cycle starts).
  * Miss any prayer -> that cycle is void; you wait for the next cycle and start over.

Voice reminders: needs ffmpeg installed on the machine running the bot, plus
prayer.ogg next to bot.py (override with AUDIO_FILE). The bot needs Connect + Speak
permissions in the voice channel.

Setup:
  pip install -r requirements.txt
  export DISCORD_TOKEN=your-bot-token
  python bot.py
Then in Discord: /setchannel (once, admin), everyone runs /join, and an admin
sits in the voice channel and runs `/enable pray` (`/testpray` to try it).
"""
import asyncio
import json
import os
from datetime import datetime, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

import discord
from discord import app_commands
from discord.ext import commands, tasks

TZ = ZoneInfo(os.getenv("BOT_TZ", "America/Chicago"))
STATE_FILE = Path(os.getenv("STATE_FILE", "state.json"))
AUDIO_FILE = Path(os.getenv("AUDIO_FILE", Path(__file__).with_name("prayer.ogg")))

NAMES = ["1st", "2nd", "3rd", "4th", "5th"]
# Minutes after cycle start: 6:30 -> 12:10 -> 4:10 -> 5:10 -> 5:30
OFFSETS = [0, 340, 580, 640, 660]
CYCLE_LEN = 720  # 12 hours
CYCLE_STARTS = [(6, 30), (18, 30)]

# ---------------------------------------------------------------- state
state = {"channel": None, "last_check": None, "users": {}, "voice": {}}


def load_state():
    global state
    if STATE_FILE.exists():
        state = json.loads(STATE_FILE.read_text())
    state.setdefault("voice", {})  # {guild_id: voice_channel_id}


def save_state():
    STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
    STATE_FILE.write_text(json.dumps(state, indent=2))


# ---------------------------------------------------------------- time helpers
def cycle_starts_around(now):
    out = []
    for d in (-1, 0, 1):
        day = (now + timedelta(days=d)).replace(hour=0, minute=0, second=0, microsecond=0)
        for h, m in CYCLE_STARTS:
            out.append(day.replace(hour=h, minute=m))
    return sorted(out)


def current_cycle(now):
    return max(s for s in cycle_starts_around(now) if s <= now)


def next_cycle(now):
    return min(s for s in cycle_starts_around(now) if s > now)


def prayer_time(start, i):
    return start + timedelta(minutes=OFFSETS[i])


def window_end(start, i):
    return start + timedelta(minutes=OFFSETS[i + 1] if i < 4 else CYCLE_LEN)


def current_prayer_index(start, now):
    return max(i for i in range(5) if prayer_time(start, i) <= now)


def fmt(dt):
    # Discord timestamp: renders in each viewer's own timezone
    return f"<t:{int(dt.timestamp())}:t>"


def times_message(now):
    day = now.replace(hour=0, minute=0, second=0, microsecond=0)
    a = day.replace(hour=CYCLE_STARTS[0][0], minute=CYCLE_STARTS[0][1])
    b = day.replace(hour=CYCLE_STARTS[1][0], minute=CYCLE_STARTS[1][1])
    lines = ["Miracle of Prayer, Islam Prayer Times:"]
    for i, name in enumerate(NAMES):
        lines.append(f"- {name}, {fmt(prayer_time(a, i))} or {fmt(prayer_time(b, i))}")
    lines.append("-# If you miss ANY of these prayer times, you will need to wait until the next "
                 "CRDG day and start over (12 hour cycles)")
    return "\n".join(lines)


# ---------------------------------------------------------------- user records
def get_user(uid):
    return state["users"].get(str(uid))


def get_rec(user, start):
    key = start.isoformat()
    rec = user["cycles"].setdefault(key, {"done": [False] * 5, "failed_notified": False})
    if len(user["cycles"]) > 20:
        for k in sorted(user["cycles"])[:-20]:
            del user["cycles"][k]
    return rec


def tracked_in(user, start):
    return datetime.fromisoformat(user["track_from"]) <= start


def first_missed(rec, cur_idx):
    """Index of the first closed window that was not completed, else None."""
    for j in range(cur_idx):
        if not rec["done"][j]:
            return j
    return None


# ---------------------------------------------------------------- bot
class PrayerBot(commands.Bot):
    def __init__(self):
        super().__init__(command_prefix=commands.when_mentioned, intents=discord.Intents.default())

    async def setup_hook(self):
        load_state()
        await self.tree.sync()
        tick.start()


bot = PrayerBot()


async def announce(text):
    cid = state.get("channel")
    if not cid:
        return
    ch = bot.get_channel(cid) or await bot.fetch_channel(cid)
    await ch.send(text)


_voice_locks = {}


async def play_in_voice(guild_id, channel_id):
    """Join the voice channel, play the reminder audio once, then leave."""
    lock = _voice_locks.setdefault(guild_id, asyncio.Lock())
    if lock.locked():
        return
    async with lock:
        try:
            channel = bot.get_channel(channel_id) or await bot.fetch_channel(channel_id)
            if not any(not m.bot for m in channel.members):
                return  # nobody in the call, don't bother joining
            vc = channel.guild.voice_client
            if vc is None:
                vc = await channel.connect()
            elif vc.channel.id != channel.id:
                await vc.move_to(channel)
            done = asyncio.Event()
            loop = asyncio.get_running_loop()
            vc.play(
                discord.FFmpegPCMAudio(str(AUDIO_FILE)),
                after=lambda err: loop.call_soon_threadsafe(done.set),
            )
            try:
                await asyncio.wait_for(done.wait(), timeout=120)
            finally:
                if vc.is_playing():
                    vc.stop()
                await vc.disconnect()
        except Exception as e:  # keep the scheduler alive no matter what
            print(f"voice playback failed in guild {guild_id}: {e!r}")


def play_all_voice():
    for gid, cid in list(state.get("voice", {}).items()):
        asyncio.create_task(play_in_voice(int(gid), cid))


@tasks.loop(seconds=20)
async def tick():
    now = datetime.now(TZ)
    last = datetime.fromisoformat(state["last_check"]) if state["last_check"] else now - timedelta(seconds=20)
    if now - last > timedelta(minutes=10):  # don't spam after downtime
        last = now - timedelta(seconds=20)

    for s in cycle_starts_around(now):
        for i in range(5):
            t = prayer_time(s, i)
            if last < t <= now:
                play_all_voice()  # audio only, no text
            c = window_end(s, i)
            if last < c <= now:
                for uid, u in state["users"].items():
                    if not tracked_in(u, s):
                        continue
                    rec = get_rec(u, s)
                    if not rec["done"][i] and not rec["failed_notified"]:
                        rec["failed_notified"] = True  # silent; /status shows the miss

    state["last_check"] = now.isoformat()
    save_state()


# ---------------------------------------------------------------- commands
@bot.tree.command(description="Set this channel for prayer reminders (admin)")
@app_commands.default_permissions(manage_guild=True)
async def setchannel(interaction: discord.Interaction):
    state["channel"] = interaction.channel_id
    save_state()
    await interaction.response.send_message("Reminders will post in this channel.")


FEATURES = [app_commands.Choice(name="pray", value="pray")]


@bot.tree.command(description="Enable a feature. `/enable pray` plays the reminder audio in your voice call")
@app_commands.describe(feature="What to enable")
@app_commands.choices(feature=FEATURES)
@app_commands.default_permissions(manage_guild=True)
async def enable(interaction: discord.Interaction, feature: app_commands.Choice[str]):
    voice = getattr(interaction.user, "voice", None)
    if not voice or not voice.channel:
        return await interaction.response.send_message(
            "Join the voice channel you want reminders in, then run `/enable pray` again.",
            ephemeral=True,
        )
    state["voice"][str(interaction.guild_id)] = voice.channel.id
    save_state()
    await interaction.response.send_message(
        f"🔔 Prayer audio enabled. At each prayer time I'll join **{voice.channel.name}** "
        f"(if anyone's in it), play the reminder, and leave.",
        ephemeral=True,
    )


@bot.tree.command(description="Disable a feature. `/disable pray` stops the voice reminders")
@app_commands.describe(feature="What to disable")
@app_commands.choices(feature=FEATURES)
@app_commands.default_permissions(manage_guild=True)
async def disable(interaction: discord.Interaction, feature: app_commands.Choice[str]):
    state["voice"].pop(str(interaction.guild_id), None)
    save_state()
    await interaction.response.send_message("Prayer audio disabled.")


@bot.tree.command(description="Play the reminder audio right now to test it")
@app_commands.default_permissions(manage_guild=True)
async def testpray(interaction: discord.Interaction):
    cid = state["voice"].get(str(interaction.guild_id))
    if not cid:
        return await interaction.response.send_message("Run `/enable pray` first.", ephemeral=True)
    asyncio.create_task(play_in_voice(interaction.guild_id, cid))
    await interaction.response.send_message("Playing…", ephemeral=True)


@bot.tree.command(description="Post the prayer times (shown in everyone's local time)")
async def times(interaction: discord.Interaction):
    await interaction.response.send_message(times_message(datetime.now(TZ)))


@bot.tree.command(description="Start tracking your prayers")
async def join(interaction: discord.Interaction):
    now = datetime.now(TZ)
    cur = current_cycle(now)
    start = cur if current_prayer_index(cur, now) == 0 else next_cycle(now)
    uid = str(interaction.user.id)
    if uid not in state["users"]:
        state["users"][uid] = {"track_from": start.isoformat(), "cycles": {}}
    save_state()
    await interaction.response.send_message(
        f"You're in. Tracking starts at {fmt(start)} ({start:%a %b %d}).", ephemeral=True
    )


@bot.tree.command(description="Stop tracking")
async def leave(interaction: discord.Interaction):
    state["users"].pop(str(interaction.user.id), None)
    save_state()
    await interaction.response.send_message("Removed.", ephemeral=True)


@bot.tree.command(description="Mark the currently open prayer as done")
async def prayed(interaction: discord.Interaction):
    u = get_user(interaction.user.id)
    if not u:
        return await interaction.response.send_message("Use `/join` first.", ephemeral=True)
    now = datetime.now(TZ)
    s = current_cycle(now)
    if not tracked_in(u, s):
        return await interaction.response.send_message(
            f"Tracking starts at {fmt(datetime.fromisoformat(u['track_from']))}.", ephemeral=True
        )
    rec = get_rec(u, s)
    i = current_prayer_index(s, now)
    missed = first_missed(rec, i)
    if missed is not None:
        return await interaction.response.send_message(
            f"You missed the {NAMES[missed]} prayer. This cycle is void — start over at "
            f"{fmt(next_cycle(now))}.",
            ephemeral=True,
        )
    if rec["done"][i]:
        return await interaction.response.send_message(
            f"{NAMES[i]} prayer already logged. Next: {NAMES[i + 1]} at {fmt(prayer_time(s, i + 1))}."
            if i < 4 else "Already logged — that's the last one this cycle.",
            ephemeral=True,
        )
    rec["done"][i] = True
    save_state()
    if all(rec["done"]):
        msg = f"✅ {interaction.user.mention} completed all 5 prayers this cycle!"
    else:
        msg = (f"✅ {interaction.user.mention} logged the {NAMES[i]} prayer. "
               f"Next: {NAMES[i + 1]} at {fmt(prayer_time(s, i + 1))}.")
    await interaction.response.send_message(msg)


@bot.tree.command(description="Show your progress this cycle")
async def status(interaction: discord.Interaction):
    u = get_user(interaction.user.id)
    if not u:
        return await interaction.response.send_message("Use `/join` first.", ephemeral=True)
    now = datetime.now(TZ)
    s = current_cycle(now)
    if not tracked_in(u, s):
        return await interaction.response.send_message(
            f"Tracking starts at {fmt(datetime.fromisoformat(u['track_from']))}.", ephemeral=True
        )
    rec = get_rec(u, s)
    i = current_prayer_index(s, now)
    lines = []
    for j in range(5):
        t = fmt(prayer_time(s, j))
        if rec["done"][j]:
            mark = "✅"
        elif j < i:
            mark = "❌"
        elif j == i:
            mark = "⏳"
        else:
            mark = "▫️"
        lines.append(f"{mark} {NAMES[j]} — {t}")
    void = first_missed(rec, i) is not None
    footer = f"\nCycle void. Restart at {fmt(next_cycle(now))}." if void else \
        f"\nCurrent window closes at {fmt(window_end(s, i))}."
    await interaction.response.send_message("\n".join(lines) + footer, ephemeral=True)


if __name__ == "__main__":
    bot.run(os.environ["DISCORD_TOKEN"])
