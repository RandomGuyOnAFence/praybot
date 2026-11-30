# Prayer Cycle Bot

Discord bot for the "Miracle of Prayer" game. Two 12-hour cycles a day (starting
6:30 AM and 6:30 PM Central), five prayers per cycle. At each prayer time it joins
your voice channel, plays `prayer.ogg`, and leaves. Miss a window and your cycle is
void until the next one starts.

## Commands

| Command | Who | What |
|---|---|---|
| `/join`, `/leave` | everyone | start / stop tracking |
| `/prayed` | everyone | log the prayer that's currently open |
| `/status` | everyone | your progress this cycle |
| `/times` | everyone | post the prayer times (local time for each viewer) |
| `/enable pray` | admin | play the audio in the voice channel you're in |
| `/disable pray` | admin | stop the voice reminders |
| `/testpray` | admin | play the audio right now |

## Environment variables

| Name | Required | Default | Notes |
|---|---|---|---|
| `DISCORD_TOKEN` | yes | | bot token from the Discord developer portal |
| `STATE_FILE` | no | `state.json` | set to `/data/state.json` on Railway (volume) |
| `BOT_TZ` | no | `America/Chicago` | timezone cycles are anchored to |
| `AUDIO_FILE` | no | `prayer.ogg` | path to the reminder audio |

## Run locally

Needs ffmpeg and libopus installed on your machine.

    pip install -r requirements.txt
    export DISCORD_TOKEN=your-token
    python bot.py

## Deploy on Railway

1. Push this repo to GitHub.
2. Railway → New Project → Deploy from GitHub repo. It detects the `Dockerfile`.
3. Add a **Volume** to the service, mount path `/data`.
4. Variables: `DISCORD_TOKEN` = your token, `STATE_FILE` = `/data/state.json`.
5. Deploy. Check the logs for the bot logging in.

## Discord setup

- Developer portal → your app → Bot → copy the token.
- Invite with scopes `bot` and `applications.commands`, permissions **View Channels,
  Connect, Speak**.
