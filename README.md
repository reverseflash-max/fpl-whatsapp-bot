# EVA-01: FPL live alerts for WhatsApp

A small Node.js bot that watches the official Fantasy Premier League live feed and posts goals, assists, VAR corrections, cards, full-time results and provisional bonus points into a WhatsApp group as they happen. If you load your mini-league, every alert mentions which managers own the player (with captain / vice / bench markers).

It runs on your own PC. No hosting, no paid APIs, no Twitter/X scraping.

## How it works

- **Data:** the public FPL API (`fantasy.premierleague.com/api`). Fixtures are polled about every 45 seconds while games are live, and every 10 minutes otherwise.
- **WhatsApp:** [Baileys](https://github.com/WhiskeySockets/Baileys), linked to a WhatsApp account as a "linked device" (like WhatsApp Web).
- **State:** `config.json` (settings, admins, league) and `state.json` (what has already been posted, so restarts don't re-post). Both are created locally and are git-ignored.

## Setup

1. Install Node.js 20+.
2. `npm install`
3. Copy `config.example.json` to `config.json`:
   - `phone`: the bot's WhatsApp number with country code, digits only.
   - `claimCode`: any secret word. The first person to send `!claim <code>` becomes admin, then the code is deleted.
4. `node bot.js`. It prints an 8-character pairing code. On the bot's phone, open WhatsApp → **Linked devices → Link a device → Link with phone number instead**, then enter the code.
5. Add the bot's number to your group. Send `!claim <code>`, then `!here` in the group, then `!league <league ID>` (the number in your mini-league URL).

On Windows, `start.cmd` runs the bot in a restart loop, `run-hidden.vbs` starts it without a window (useful for a Task Scheduler "at log on" task), and `stop.cmd` stops it.

## Commands

Everyone: `!ping`, `!test`, `!scores`, `!fixtures`, `!next`, `!deadline`, `!player <name>`, `!transfers`, `!captain`, `!table`, `!standings`, `!whoami`, `!help`

Admins: `!start`, `!stop`, `!here`, `!league <ID>`, `!teams`, `!removeteam <ID>`, `!admin add|remove <number>`, `!admins`, `!adminhelp`

Typos get a "did you mean" suggestion, and commands missing details explain what's needed.

## Never commit

`auth/` (your WhatsApp login keys: anyone with this folder can act as your WhatsApp account), `config.json`, `state.json`, `bot.log`. The `.gitignore` whitelists only the source files, so these stay local.

## Disclaimer

Baileys is an unofficial WhatsApp client. WhatsApp can restrict or ban numbers that use unofficial clients, so use a spare number. Not affiliated with the Premier League or Fantasy Premier League.
