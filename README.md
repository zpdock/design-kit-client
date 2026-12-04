# ZP Dock design kit — client

The seller's side of the ZP Dock design kit: a single-file Node client (`kit.mjs`) and the
agent skill (`SKILL.md`) that drives it. The server holds the process — plan, prompts, checks,
builder, publish; this client only passes the brief, hands back the steps that run on the
seller's side, fetches sheets to look at, and carries the seller's approvals.

## Requirements

- Node 20 or later. No dependencies.
- A ZP Dock kit server and a kit key, given by environment only:
  - `ZPDOCK_URL` — the server (default `http://127.0.0.1:3001`);
  - `ZPDOCK_KIT_KEY` — the seller's key. Never pass it as an argument or write it in a file.
- For steps that run in the browser: repoflock-bot connected to your agent.

## Use

```sh
node kit.mjs brief brief.json
node kit.mjs plan
node kit.mjs next
node kit.mjs approve <gate> yes|no [note] [--pick <candidate>]
node kit.mjs status
```

`SKILL.md` is the full loop for an agent. `./.kit/` (created next to the script) keeps the
design id, every server answer and the fetched sheets.

## Tests

```sh
node --test
```

## License

MIT — see `LICENSE`.
