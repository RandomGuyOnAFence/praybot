# Prayer Cycle Bot (Node)

Discord bot for the "Miracle of Prayer" cycle. Two 12-hour cycles a day (6:30 AM and
6:30 PM Central), five prayers per cycle. At each prayer time it joins your voice
channel, plays `prayer.ogg`, and leaves. Same stack as the summon and weather bots:
discord.js, @discordjs/voice, @discordjs/opus, prism-media, ffmpeg.

## Commands
| Command | Who | What |
|---|---|---|
| `/enable pray` | admin | play the audio in the voice channel you're sitting in |
| `/disable pray` | admin | stop voice reminders |
| `/testpray` | admin | play the audio right now |
| `/times` | everyone | post the prayer times (local time for each viewer) |
| `/join`, `/leave` | everyone | start / stop tracking |
| `/prayed` | everyone | log the prayer that's currently open |
| `/status` | everyone | your progress this cycle |

## Environment variables
| Name | Required | Default |
|---|---|---|
| `DISCORD_TOKEN` | yes | |
| `STATE_FILE` | no | `./state.json` (set `/data/state.json` on Railway with a volume at `/data`) |
| `BOT_TZ` | no | `America/Chicago` |
| `AUDIO_FILE` | no | `./prayer.ogg` |

## Run locally
Needs Node 20+ and ffmpeg.

    npm install
    DISCORD_TOKEN=your-token node bot.js

## Railway
Deploy from GitHub (uses the Dockerfile), attach a volume at `/data`, set `DISCORD_TOKEN`
and `STATE_FILE=/data/state.json`.

Invite with scopes `bot` + `applications.commands` and permissions View Channels, Connect, Speak.
