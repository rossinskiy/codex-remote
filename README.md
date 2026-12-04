# codex-remote

Run Codex CLI exactly as usual, and watch and drive the same chat from your phone.

`codex-remote` takes the same arguments as `codex`. It starts the real `codex` in a
pseudo terminal, so your terminal looks and behaves the same, and it streams that
session to a small web page that is protected by a password.

```powershell
codex-remote            # same as: codex
codex-remote --yolo     # same as: codex --yolo
codex-remote resume     # same as: codex resume
```

## What you get on the phone

- A list of every active Codex chat on your PC (one row per `codex-remote` window).
- A chat view: your messages, Codex replies, and one-line tool activity. Send messages from the page.
- A terminal view: the exact screen of that session, plus quick keys (Esc, arrows, Tab, Enter, y, n, Ctrl+C) for approval prompts. With **Fit to screen** on (the default on phones) Codex is redrawn at your phone's width so the text stays readable, and the PC window gets its real size back when you leave the terminal view or close the page.
- An account sheet that mirrors `codex-auth`. Switch account on the phone or with `codex-auth switch` on the PC, both stay in sync.
- Dark and light theme, works in a phone browser, no app to install.

## Install

Needs Node.js 18 or newer, plus Codex CLI and (optionally) [`codex-auth`](https://www.npmjs.com/package/@loongphy/codex-auth) on your PATH.

```powershell
git clone <this repository url>
cd codex-remote
npm install
npm install -g .
```

This adds the `codex-remote` command (a `.cmd` shim on Windows).

The first run asks you to choose a password for the web page. Change it later with:

```powershell
codex-remote --remote-passwd
```

## Open it on your phone

Run `codex-remote` once. It prints a line like `phone page http://192.168.x.x:7681`. Open that address on a phone connected to the same Wi-Fi and sign in. Windows may ask to allow Node.js through the firewall, allow it on private networks.

To reach it from anywhere, put the port behind something that gives you HTTPS:

- **Tailscale** (simplest): install it on the PC and the phone, then open `http://<pc tailscale name>:7681`.
- **Cloudflare Tunnel**: `cloudflared tunnel --url http://localhost:7681` and use the HTTPS address it prints. Set `"host": "127.0.0.1"` in the config so the port is not also open on your LAN.

Do not forward the port straight to the internet over plain HTTP: the password and everything you type would travel unencrypted.

## Commands

| Command | What it does |
| --- | --- |
| `codex-remote [codex args]` | Run codex, with the phone page enabled |
| `codex-remote --remote-off [codex args]` | Run plain codex, nothing is shared |
| `codex-remote --remote-passwd` | Set or change the web password |
| `codex-remote --remote-url` | Print the address of the phone page |
| `codex-remote --remote-stop` | Stop the background hub |

`codex-remote exec`, `login`, `mcp` and the other non-chat subcommands, or any run with piped input or output, go straight to `codex` unchanged.

## Accounts

The page calls `codex-auth list` and `codex-auth switch`, so it shows the same accounts and usage as the command line. The active account changes the file Codex reads at start, so a chat that is already open picks it up after a restart: use **Restart** in the chat header, which relaunches Codex and resumes the same conversation.

## Settings and files

Everything private lives outside the repository in `~/.codex-remote` (override with `CODEX_REMOTE_HOME`):

- `config.json`: port (default 7681), bind host (default `0.0.0.0`) and the password hash (scrypt).
- `local.token`: secret that only local wrappers can use to register chats with the hub.
- `web-sessions.json`: hashes of signed-in browser sessions.
- `hub.log`: server log.

## Security notes

Anyone who has the password can type into your Codex sessions, and with `--yolo` that means running commands on your PC. Pick a long password.

- The hub rate limits wrong passwords per address, and signs browsers in with an `HttpOnly`, `SameSite=Strict` cookie.
- Wrappers register only from the same machine and only with the local token.
- Chat content stays on your PC. Nothing is sent to any third party.

## How it works

```
terminal  <->  codex-remote (PTY)  <->  codex
                     |
                  hub (HTTP + WebSocket)  <->  phone page
                     |
        ~/.codex/sessions/*.jsonl  (read to build the chat view)
```

The terminal view is the raw PTY stream. The chat view is read from the rollout file that Codex itself writes, so it never changes what Codex does.

## Development

```powershell
npm test
```

Runs the hub, a wrapper around a fake `codex`, and a simulated phone, then checks login, mirroring, sending and the chat feed.

## License

MIT
