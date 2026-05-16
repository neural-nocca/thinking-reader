# Thinking Reader

A local Node.js server that extracts, archives, and displays **thinking blocks** from [Claude Code](https://docs.anthropic.com/en/docs/claude-code) JSONL session files.

## What it does

Claude Code stores conversation sessions as JSONL files in `~/.claude/projects/`. Each assistant message may contain `thinking` blocks — internal reasoning that Claude uses before responding. This tool:

- Scans all JSONL session files and extracts thinking blocks
- Archives them in a local JSON file with deduplication
- Provides a REST API and web UI to browse by date/model
- Streams new thinking blocks in real-time via WebSocket

## Setup

```bash
npm install
node server.js
```

Open `http://localhost:3303` in your browser.

### Environment variables (optional)

| Variable | Default | Description |
|----------|---------|-------------|
| `WSL_USER` | _(empty)_ | WSL username for scanning `\\wsl.localhost\Ubuntu\home\<user>\.claude\projects` |

## API

| Endpoint | Description |
|----------|-------------|
| `GET /health` | Server status, archive count, scan dirs |
| `GET /api/history` | Thinking count per date |
| `GET /api/date/:date` | All thinking blocks for a date (YYYY-MM-DD) |
| `GET /api/model/:model` | Filter by model name |
| `GET /api/stats` | Total count, models, date range |
| `GET /api/archive` | Full archive dump |
| `GET /api/live` | Last 20 blocks from the most recent session |
| `GET /api/rebuild` | Re-scan all files and update archive |
| `ws://localhost:3303` | WebSocket — pushes new blocks in real-time |

## Silent startup (Windows)

`start.vbs` launches the server in the background without a visible console window. Add it to Windows Task Scheduler or Startup folder for auto-start.

## Security

- Binds to `127.0.0.1` only (not accessible from network)
- CORS restricted to localhost origin
- Path traversal protection on static files
- WebSocket origin verification

See the [security hardening commit](https://github.com/neural-nocca/thinking-reader/commit/4b08b5d) for details.

## License

[GPLv3](LICENSE.md)
