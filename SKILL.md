---
name: design-kit-client
description: Make a personalised print design with the ZP Dock design kit. Use when the seller asks to make, continue or check a design through the kit. The server decides every step; this skill only says how to run the client, do the two client step kinds with repoflock-bot, and pass the seller's decisions.
---

# Design kit client

`kit.mjs` (in this folder) talks to the design kit on the server. The server holds the process:
the plan, the prompts, the checks, the builder and the publish. You hold the browser
(repoflock-bot), your eyes, and the seller's yes or no. Do only what a step hands you.

## Setup

- Node 20 or later. Run every command from this folder: `node kit.mjs <verb> ...`.
- The seller sets `ZPDOCK_KIT_KEY` (and `ZPDOCK_URL` if the server is not the local dock) in the
  environment. Never ask for the key in chat, never pass it as an argument, never write it in a
  file, never print it.
- `.kit/` is the client's memory: `design` (the design id), `responses/` (every answer of the
  server), `sheets/` (sheets you fetched). Do not edit it.

## The loop

1. `node kit.mjs brief brief.json` — the brief the seller and you wrote from a template's example
   (below, "Writing the brief"). A refusal lists paths and, where there is a choice, the allowed
   values: fix those fields with the seller and send it again.
   A picture is drawn by the server's generator by default (leave `made_by` out). Write
   `"made_by": "chatgpt"` on an `object-alpha` picture only when the seller asks to draw it in
   their own ChatGPT; that brings back the `chatgpt-send` step below. A backdrop cannot take it yet.
2. `node kit.mjs plan` — show the seller the steps and the counts before anything is spent:
   `chatgptSends` (the ChatGPT sends you will make), `serverPictures` and `serverUsd` (the server
   pictures of the first round and their expected cost), `pictureCap` (the most pictures this
   design may take). The `allowance:` line, when the server sends one, is what is left of the
   seller's monthly allowance of server pictures and new designs.
3. `node kit.mjs next` — it names the gate that waits (first the plan). Ask the seller, then
   `node kit.mjs approve <gate> yes|no [note]`.
4. Repeat `node kit.mjs next` and do what it answers:
   - `state: step` with kind `chatgpt-send` or `measure` — do the step (below), then `submit`.
   - `state: running` — the server is working. Wait a minute, then `next` again.
   - `state: waiting_owner` — fetch each sheet it names, show them to the seller, pass the answer
     with `approve`. For a pick gate (a server round of the tree or the backdrop: `candidates.<picture>`)
     add `--pick <candidate>` with the candidate the seller chose, or answer `no` for another round.
     A figure round (a person) also names `recolour.<picture>.<candidate>`: that candidate in every
     skin and hair colour; show it beside the candidates. A line `c1 touches: top` says the
     candidate's picture reaches that edge of its frame: tell the seller before they pick.
     A line `c2 dropped: <reason>` says the server made that candidate, it was paid for, and it
     was dropped (it failed the picture check, or its skin and hair could not be recoloured): tell
     the seller, with the reason as printed. It is not on the `candidates:` line and cannot be
     picked; when the seller wants more to choose from, answer `no` for another round.
   - `state: done` — tell the seller; `node kit.mjs status` shows the published revision.
5. `node kit.mjs status` at any time shows every step, the approvals and the spend.

Asking `next` twice, or approving the same answer twice, changes nothing. It is safe after an
interruption.

## Writing the brief

Never write a brief from nothing: the server builds only the designs it has a template for, and
a brief must name one and use its ids.

1. `node kit.mjs templates` — the templates this server builds, each with its title and products.
   Pick the one the seller wants. If none fits, tell the seller; the kit cannot build another.
2. `node kit.mjs example <template> --out brief.json` — that template's example brief, printed and
   saved. It is a complete brief the server accepts and builds.
3. Edit it with the seller:
   - set `id` to a new design id the seller agrees (lower case, digits and `-`) and `title`;
   - keep `builder_config` as it is: it names the template;
   - keep every picture, region and text id, kind and style, and every field id: they match the
     template's builder;
   - change what the seller's customers see: field `label`, `placeholder`, `default`, choice
     labels, a text's `max` (never above the example's), and `products` (only ones the example lists).
   - `made_by: "chatgpt"` on an `object-alpha` picture only when the seller asks (step 1 of the loop).
4. `node kit.mjs brief brief.json`. A refusal names each path and what is allowed there (the
   template names, the picture ids with their kinds, the region ids, the text ids). Fix those and
   send once more; if it is refused again, show the seller the lines and stop.

The brief is checked against its template when you send it, before the plan: a brief the server
accepts is one it can build.

## A `chatgpt-send` step

`next` fetches the files to attach from the server into `./.kit/attachments/`, then prints the
picture, each file's full path on an `attach:` line, the prompt between two lines of dashes, and
the name and kind of picture to hand back.

1. Use only the files on the `attach:` lines, in `./.kit/attachments/`. If `next` exits 2 or 3
   instead (an attachment was not fetched, or the server serves none), no prompt is printed: stop
   and tell the seller what it printed. Do not make, search for or substitute a file.
2. `bot_status` — repoflock-bot is connected.
3. `bot_importFile` with each `attach:` path (the seller approves the path on a card).
4. `page_openTab` on `https://chatgpt.com/`, then `page_getPageInfo` to find the composer.
5. `page_listFiles`, then `page_attachFile` for each imported attachment.
6. `page_fillInput` (or `page_typeText`) with the prompt **exactly as printed** — every line,
   nothing added, nothing removed, nothing reworded.
7. `page_clickElement` on the send button. The seller approves the send on the bot's card.
8. `page_startMonitor` and `page_awaitMonitor` (or `page_waitForElement`) until the picture is
   there. Check with `page_screenshot` if unsure.
9. `page_captureDownload` on the picture's download control; save it under the name `next` gave.
   `bot_listMedia` / `bot_fetchMedia` bring the captured file into this folder if it landed in the
   bot's media store.
10. `node kit.mjs submit <step> <file.png>`.

Hand back the picture exactly as downloaded.

## A `measure` step

`next` prints a sheet id, the picture's size and the regions to read, each with what it means.

1. `node kit.mjs sheet <sheet>` and look at the saved PNG: the picture on a labelled grid.
2. For each region, read its box off the grid labels, in the picture's own pixels: `x`, `y` of the
   top-left corner, `w`, `h`.
3. Submit them in the shape `next` printed, as inline JSON or a `.json` file:
   `node kit.mjs submit <step> '{"regions":[{"id":"...","x":0,"y":0,"w":0,"h":0}]}'`.

## Showing the seller

`node kit.mjs sheet <id>` saves the sheet under `.kit/sheets/` (or `--out <file>`). Show it to the
seller and pass their words: `approve <gate> yes` or `approve <gate> no "<their note>"`. Never
answer a gate for the seller.

## When to stop and tell the seller

These are stops, not problems to solve. Say what the client printed and wait for the seller:

- **Exit 2, refused**: the server refused a brief, an answer or a result, a step failed, or a
  step cannot be done (an attachment the server would not serve, a step kind this client does not know). If the line
  says `redo`, the step stays open: you may do the step again once (a new send, a new reading of
  the grid) and submit the new result. If it is refused again, stop.
- **`state: failed`**: tell the seller the reason. If it says `retry`, the seller may ask you to run
  `next` once more; that starts the step again.
  `node kit.mjs retry <step>` runs a failed step again: run it only when the seller tells you to in words, never on your own decision.
  If it says `a reason a rerun does not change`, the same step would fail the same way: tell the
  seller, and do not ask for a retry unless they say something has changed.
- **Going back to a finished step**: `node kit.mjs reopen <step>` sends a finished `measure`,
  `build`, `gates` or `look` step, and every step after it that depends on it, back to todo, so
  `next` runs them again (a new measure, a rebuild); it makes no picture and costs nothing. Run it
  only when the seller tells you to in words, never on your own decision — the same rule as `retry`.
  `node kit.mjs reopen generate-object.<picture>` is the one reopen that **spends**: `next` draws
  a new round of that picture (and of any picture drawn after it), paid like any round and
  counted against the picture cap. The old pick no longer counts: the new round waits on its
  `<picture>-pick` gate for the seller's pick, and the picture's `measure` is asked for again.
  Same rule, only on the seller's words — and say before you run it that it costs pictures.
- **`waiting_owner`**: the seller decides. It is not an error; it is your cue to ask.
- **Exit 3, transport**: the server is unreachable, switched off, or refused the key. There is no
  local way to go on.
- **Exit 1, usage**: the command was wrong; read the usage line it printed.

The seller's key, licence and allowance have their own codes. The client prints one line saying
what to do; in short:

- `401 invalid_kit_key` (exit 3) — the key is missing, mistyped, revoked or not a kit key. Ask the
  seller to check `ZPDOCK_KIT_KEY`, or to create a kit key on the portal's Kit keys page and set
  it. Never ask for the key in chat.
- `429 rate_limited` (exit 2) — too many refused keys from this address. Wait the seconds it
  prints, have the seller check the key, then run the command once more. Do not loop.
- `403 kit_not_entitled` (exit 2) — the key is fine, but the account may not use the kit: its ZP
  Personalize licence is not active, or the account is blocked. Tell the seller; do not retry.
- `409 design_id_taken` (exit 2) — another account owns this design id. Agree a new id with the
  seller, change `id` in the brief, send the brief again.
- `402 seller_allowance` (exit 2) — this month's allowance of new designs is used. Tell the seller;
  a design already started can go on.
- `state: failed` with reason `seller_allowance` (exit 2) — this month's allowance of server
  pictures is used; nothing was spent. Tell the seller; `retry` only on their words, after the
  month turns.
- `503 owner_check_unavailable` (exit 3) — the server could not check who owns the id; nothing
  was spent. Send the same brief again in a few minutes; tell the seller if it keeps failing.
- `invalid_request` (exit 2) — the request's form was refused (an id, step, gate or body). Check
  the command; tell the seller if it was right.

Never work around a refusal or a stop: no editing a picture, no removing a background by script,
no making a picture another way, no retry loops beyond what `next` offers, no other route than
the client's.
