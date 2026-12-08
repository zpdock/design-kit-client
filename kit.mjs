#!/usr/bin/env node
/**
 * kit.mjs — the seller's client of the ZP Dock design kit (`/v1/kit/designs/:id/*`).
 *
 * One file, Node >= 20, no dependency: it must keep working when this folder is copied
 * into an empty directory (build chunk `design-kit`, B5). It holds no prompt and no rule of
 * the art process; every step it shows comes from the server as data.
 *
 * The URL and the kit key come from the environment only (`ZPDOCK_URL`, `ZPDOCK_KIT_KEY`).
 * The key goes into the `Authorization` header and nowhere else: it is never printed and
 * never written under `./.kit/`.
 *
 * `./.kit/` holds: `design` (the design id from the last accepted brief), `responses/`
 * (every answer as `<n>-<verb>.json`: status code and body), `sheets/` (fetched sheets),
 * `attachments/` (the files a `chatgpt-send` step attaches, fetched by `next` as sheets).
 *
 * Exit codes: 0 ok (waiting on the owner is ok: it is the normal stop before a gate) ·
 * 1 usage (bad arguments, no key, no design id) · 2 refused (a 4xx with a code, a refused
 * result, a failed step, a step this client cannot do) · 3 transport (unreachable, timeout,
 * 401, 5xx, kit switched off, an answer that is not the kit's).
 *
 * The seller codes (a seller's own key, its licence, its allowance) only add wording: a 403, 402,
 * 409 or 429 is still a refusal (2), a 401 or a 503 still transport (3). A client that never learned
 * them keeps working; this one says what the seller or the agent should do next.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const EXIT = { ok: 0, usage: 1, refused: 2, transport: 3 };
const DEFAULT_URL = 'http://127.0.0.1:3001';
const TIMEOUT_MS = 300_000;
const DESIGN_ID = /^[a-z0-9][a-z0-9-]{2,62}$/;
const STEP_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** An attachment name becomes a file under `.kit/attachments/`: one plain segment, no separator. */
const ATTACHMENT_NAME = /^[A-Za-z0-9._-]{1,128}$/;
/** The kit's own error codes are snake_case (`kit.errors.ts`); Nest's default 404 is "Not Found". */
const KIT_CODE = /^[a-z][a-z0-9_]*$/;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const USAGE = `usage: node kit.mjs <verb> [args] [--design <id>]
  templates                                 the designs the server can build, each with an example brief
  example <template> [--out <file>]         print a template's example brief and save it (default .kit/examples/<template>.json)
  brief <file.json>                         submit the brief (remembers its id)
  plan                                      the steps, gates and counts before any spend
  approve <gate> yes|no [note] [--pick <id>] answer the gate that waits on the seller
  next                                      the next step, or running / waiting_owner / failed / done
  retry <step>                              run a failed step again — only when the seller says so
  reopen <step>                             run a finished measure/build/gates/look step and what follows again — only when the seller says so;
                                            reopen generate-object.<picture> draws a new round: it SPENDS pictures, then a new pick and measure
  submit <step> <file.png | file.json | json> hand back a client step's result
  sheet <id> [--out <file>]                 fetch a sheet (PNG) to look at or show
  status                                    every step, the approvals, the ledger
environment: ZPDOCK_URL (default ${DEFAULT_URL}), ZPDOCK_KIT_KEY (required)`;

class Stop extends Error {
    constructor(exitCode, message) {
        super(message);
        this.exitCode = exitCode;
    }
}
const usage = (message) => new Stop(EXIT.usage, `${message}\n${USAGE}`);

/**
 * What to do next after a refusal with one of these codes, printed in place of the generic
 * "stop" line. The codes and their meanings are the wire's (contract §1.3, §3.1, §4.1); the
 * wording is this client's. None of them is worth retrying on the agent's own decision.
 */
const REFUSAL_HINTS = {
    kit_not_entitled: 'stop: the kit key is valid, but its account may not use the kit — the account\'s ZP Personalize licence is not active, or the account is blocked. Tell the seller; do not retry and do not ask for another key.',
    design_id_taken: 'stop: this design id belongs to another account. Ask the seller for another id, change "id" in the brief, then node kit.mjs brief <file> again.',
    seller_allowance: 'stop: the seller\'s allowance of new designs for this month (UTC) is used. Tell the seller; a new design can start when the month turns. Designs already started can go on.',
    invalid_request: 'stop: the server refused the form of the request (an id, a step, a gate or a body). Check the command against the usage; tell the seller if it was right.',
};

/** The wait a `429 rate_limited` asks for: the body's `retryAfter`, else the `Retry-After` header. */
function retryAfterOf(body, header) {
    for (const value of [body?.retryAfter, header]) {
        const seconds = Number(value);
        if (value !== null && value !== undefined && value !== '' && Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    }
    return null;
}

/** The value saved records and printed lines show instead of an attachment's sheet id. */
const REDACTED = '[redacted]';

/** Replaces every secret in a text: as is, URL-encoded, and as escaped inside a JSON string. */
function redact(text, secrets) {
    let out = String(text);
    for (const secret of secrets) {
        if (!secret) continue;
        for (const form of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]) out = out.split(form).join(REDACTED);
    }
    return out;
}

/** The sheet ids of a `chatgpt-send` task's attachments in an answer: never written under `.kit/`. */
const attachmentSheets = (body) => (Array.isArray(body?.task?.attachments) ? body.task.attachments.map((item) => item?.sheet).filter((sheet) => typeof sheet === 'string' && sheet) : []);

/**
 * Writes one record under `.kit/responses/`. An attachment's sheet id is a server secret
 * that lets whoever holds it fetch the file while the step runs, so it is redacted from
 * every record (the `next` answer that hands it out, the fetch's route, an error echoing it).
 */
function saveResponse(kitDir, verb, record, secrets = []) {
    const dir = path.join(kitDir, 'responses');
    fs.mkdirSync(dir, { recursive: true });
    const taken = fs.readdirSync(dir).map((name) => Number.parseInt(name, 10)).filter(Number.isFinite);
    const n = String((taken.length ? Math.max(...taken) : 0) + 1).padStart(4, '0');
    const text = redact(JSON.stringify({ verb, ...record }, null, 2), [...secrets, ...attachmentSheets(record.body)]);
    fs.writeFileSync(path.join(dir, `${n}-${verb}.json`), `${text}
`);
}

function createClient({ base, key, kitDir, verb }) {
    return async function call(method, route, { json, bytes, binary = false, secrets = [] } = {}) {
        const shown = redact(route, secrets);
        const headers = { authorization: `Bearer ${key}`, accept: binary ? 'image/png, application/json' : 'application/json' };
        let body;
        if (json !== undefined) {
            headers['content-type'] = 'application/json';
            body = JSON.stringify(json);
        } else if (bytes !== undefined) {
            headers['content-type'] = 'image/png';
            body = bytes;
        }
        let response;
        try {
            response = await fetch(`${base}${route}`, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
        } catch (error) {
            const cause = error?.cause?.code ?? error?.cause?.message ?? error?.name ?? String(error);
            throw new Stop(EXIT.transport, `cannot reach the kit at ${base}: ${cause}. Stop and tell the seller; there is no way round the server.`);
        }
        const type = response.headers.get('content-type') ?? '';
        if (binary && response.status === 200 && type.startsWith('image/png')) {
            return { status: 200, type, bytes: Buffer.from(await response.arrayBuffer()) };
        }
        const text = await response.text();
        let parsed = null;
        try {
            parsed = text ? JSON.parse(text) : null;
        } catch {
            parsed = null;
        }
        saveResponse(kitDir, verb, { method, route, status: response.status, body: parsed ?? text.slice(0, 2000) }, secrets);
        const code = parsed?.error ? ` ${parsed.error}` : '';
        if (response.status === 401) {
            throw new Stop(
                EXIT.transport,
                `401${code}: the server refused the kit key — missing, mistyped, revoked, or not a kit key. Stop and tell the seller: check ZPDOCK_KIT_KEY, or create a kit key on the portal's Kit keys page and set it. Do not retry with the same key.`,
            );
        }
        if (response.status === 503 && parsed?.error === 'kit_disabled') throw new Stop(EXIT.transport, '503 kit_disabled: the design kit is switched off on this server. Stop and tell the seller.');
        if (response.status === 503 && parsed?.error === 'owner_check_unavailable') {
            throw new Stop(EXIT.transport, '503 owner_check_unavailable: the server could not check who owns this design id, so it took no new design and spent nothing. Send the same brief again in a few minutes; tell the seller if it keeps failing.');
        }
        if (response.status >= 500) throw new Stop(EXIT.transport, `${method} ${shown} answered ${response.status}${code}${parsed?.message ? `: ${parsed.message}` : ''}. Stop and tell the seller.`);
        if (parsed === null || typeof parsed !== 'object') throw new Stop(EXIT.transport, `${method} ${shown} answered ${response.status} without JSON: not the kit's answer.`);
        if (response.status === 404 && !KIT_CODE.test(String(parsed.error ?? ''))) throw new Stop(EXIT.transport, `${method} ${shown} answered 404 with no kit code: this server has no design kit routes.`);
        return { status: response.status, json: parsed, refused: response.status >= 400, retryAfter: response.headers.get('retry-after') };
    };
}

/** Prints a refusal (any 4xx with a code) and returns exit 2. */
function refused(result, out) {
    const body = result.json;
    out(`refused: ${result.status} ${body.error ?? 'error'}${body.message ? ` — ${Array.isArray(body.message) ? body.message.join('; ') : body.message}` : ''}`);
    for (const issue of body.errors ?? []) out(`  ${issue.path ?? ''}  ${issue.message ?? JSON.stringify(issue)}`);
    for (const issue of body.refusals ?? []) out(`  ${issue.code}${issue.region ? ` (${issue.region})` : ''}: ${issue.reason ?? ''}`);
    for (const name of ['gate', 'step', 'status', 'sheet', 'picture', 'expected']) if (body[name] !== undefined) out(`  ${name}: ${body[name]}`);
    if (body.redo) out('redo: the step stays open. Do the step again and submit the new result; tell the seller if it keeps being refused.');
    else if (body.error === 'rate_limited') {
        const seconds = retryAfterOf(body, result.retryAfter);
        out(`wait: too many refused kit keys from this address. Wait ${seconds === null ? 'a while' : `at least ${seconds} seconds`}, check ZPDOCK_KIT_KEY with the seller, then run the command once more. Do not loop on it.`);
    } else out(REFUSAL_HINTS[body.error] ?? 'stop: tell the seller what was refused; do not work around it.');
    return EXIT.refused;
}

const stepLine = (step) => `${step.id} (${step.kind}${step.attempts ? `, attempt ${step.attempts}` : ''})`;

/** One line for `next` inside another answer (brief, approve, submit, status). */
function nextSummary(next) {
    if (!next) return 'next: unknown';
    if (next.state === 'done') return 'next: done';
    const gate = next.gate ? ` gate ${next.gate.id}` : '';
    return `next: ${next.state} ${next.step ? stepLine(next.step) : ''}${gate}${next.reason ? ` reason ${next.reason}` : ''}`.trimEnd();
}

/**
 * Fetches every attachment of a `chatgpt-send` task through the sheet route into
 * `./.kit/attachments/<name>`. The name comes from the server but becomes a local file name,
 * so it must be one plain segment of `[A-Za-z0-9._-]` — a hostile name (`../x.png`) is
 * refused before anything is written. Returns the exit code: 0 when every file is on disk,
 * otherwise the code a failed `sheet` would give (2 refused, 3 transport, thrown as Stop).
 */
async function fetchAttachments(task, ctx) {
    const dir = path.join(ctx.kitDir, 'attachments');
    for (const item of task.attachments ?? []) {
        if (typeof item === 'string') {
            // A server older than the style-reference sheet sends bare names it does not serve.
            ctx.out(`attach: ${JSON.stringify(item)} — this server names the file but serves no sheet for it (an older kit server). Stop and tell the seller; do not make, find or substitute a file.`);
            return EXIT.refused;
        }
        const { name, sheet } = item ?? {};
        const file = typeof name === 'string' ? path.resolve(dir, name) : '';
        if (typeof name !== 'string' || !ATTACHMENT_NAME.test(name) || /^\.+$/.test(name) || path.dirname(file) !== path.resolve(dir)) {
            ctx.out(`attach: refused an unsafe attachment name ${JSON.stringify(name)}; nothing was written. Stop and tell the seller.`);
            return EXIT.refused;
        }
        // The sheet id is opaque (its form is the server's business) and secret: never printed, never saved.
        if (typeof sheet !== 'string' || !sheet || sheet.length > 256) {
            ctx.out(`attach: ${name} comes without a sheet to fetch it from. Stop and tell the seller.`);
            return EXIT.refused;
        }
        const secrets = [sheet];
        const route = `/v1/kit/designs/${ctx.design()}/sheets/${encodeURIComponent(sheet)}`;
        let result;
        try {
            result = await ctx.call('GET', route, { binary: true, secrets });
        } catch (error) {
            if (error instanceof Stop) throw new Stop(error.exitCode, `attachment ${name} was not fetched: ${redact(error.message, secrets)}`);
            throw error;
        }
        if (result.refused) {
            ctx.out(`attach: ${name} was not fetched; the send cannot go without it.`);
            return refused({ ...result, json: JSON.parse(redact(JSON.stringify(result.json), secrets)) }, ctx.out);
        }
        if (!result.bytes) throw new Stop(EXIT.transport, `attachment ${name}: the sheet answered 200 without a PNG`);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(file, result.bytes);
        saveResponse(ctx.kitDir, 'attachment', { method: 'GET', route, name, status: 200, contentType: result.type, file, size: result.bytes.length }, secrets);
        ctx.out(`attach: ${file} (${result.bytes.length} bytes)`);
    }
    return EXIT.ok;
}

async function printChatgpt(task, step, ctx) {
    const out = ctx.out;
    out(`state: step ${stepLine(step)}`);
    out(`picture: ${task.picture}`);
    const fetched = await fetchAttachments(task, ctx);
    if (fetched !== EXIT.ok) return fetched;
    out('prompt (type it exactly as given, between the lines):');
    out('-----');
    out(task.prompt);
    out('-----');
    const u = task.upload ?? {};
    out(`result: ${u.type ?? 'image/png'}${u.square ? ', square' : ''}${u.minSide ? `, at least ${u.minSide} px a side` : ''}; save the download as ${u.name ?? `${task.picture}.png`}`);
    out(`then: node kit.mjs submit ${u.step ?? step.id} <file.png>`);
    return EXIT.ok;
}

function printMeasure(task, step, out) {
    out(`state: step ${stepLine(step)}`);
    out(`picture: ${task.picture}  size: ${task.size?.width} x ${task.size?.height} px`);
    out(`sheet: ${task.sheet}  (node kit.mjs sheet ${task.sheet}, then look at it)`);
    out('regions to read off the grid, in the picture\'s pixels:');
    for (const region of task.regions ?? []) out(`  ${region.id} — ${region.what}`);
    const shape = { regions: (task.regions ?? []).map(({ id }) => ({ id, x: 0, y: 0, w: 0, h: 0 })) };
    out(`then: node kit.mjs submit ${task.submit?.step ?? step.id} '${JSON.stringify(shape)}'  (with the numbers you read)`);
    return EXIT.ok;
}

/** Prints what `next` answered; the exit code says whether the agent may go on. */
async function printNext(next, ctx) {
    const out = ctx.out;
    switch (next?.state) {
        case 'step':
            if (next.task?.kind === 'chatgpt-send') return printChatgpt(next.task, next.step, ctx);
            if (next.task?.kind === 'measure') return printMeasure(next.task, next.step, out);
            out(`state: step ${stepLine(next.step)} — this client knows no such step kind. Stop and tell the seller.`);
            return EXIT.refused;
        case 'running':
            out(`state: running ${stepLine(next.step)} — the server is working. Ask again with \`node kit.mjs next\` in a minute.`);
            return EXIT.ok;
        case 'ready':
            out(`state: ready ${stepLine(next.step)} — run \`node kit.mjs next\` to start it.`);
            return EXIT.ok;
        case 'waiting_owner': {
            out(`state: waiting_owner ${stepLine(next.step)}`);
            out(`gate: ${next.gate?.id} (${next.gate?.at}) — ${next.gate?.what}`);
            for (const sheet of next.sheets ?? []) out(`sheet: ${sheet}  (node kit.mjs sheet ${sheet})`);
            if (next.candidates?.length) out(`candidates: ${next.candidates.join(', ')}`);
            // A candidate whose picture reaches an edge of its frame: the seller decides at the pick (debt of 2026-12-03).
            for (const [candidate, edges] of Object.entries(next.touches ?? {})) out(`${candidate} touches: ${edges.join(', ')}`);
            // A candidate the round made, paid for and dropped (the server's fixed sentence): the seller is told, it is not a pick.
            for (const [candidate, reason] of Object.entries(next.dropped ?? {})) out(`${candidate} dropped: ${reason}`);
            const pick = next.candidates?.length ? ' [--pick <candidate>]' : '';
            out(`then: show the seller, and pass their answer: node kit.mjs approve ${next.gate?.id} yes|no [note]${pick}`);
            return EXIT.ok;
        }
        case 'failed':
            out(`state: failed ${stepLine(next.step)} — ${next.reason}${next.message ? `: ${next.message}` : ''}`);
            // A deterministic failure (the server's `deterministic`) is not out of retries: a rerun on the same inputs would fail the same way.
            // `seller_allowance` is the seller's month, not the step: no picture was made, and a retry before the month turns fails the same way.
            out(
                next.reason === 'seller_allowance'
                    ? `stop: the seller's allowance of server pictures for this month (UTC) is used; no picture was made and nothing was spent. Tell the seller; only if they say so in words, once the month has turned: node kit.mjs retry ${next.step?.id}`
                    : next.retry
                    ? 'retry: the next `node kit.mjs next` starts the step again. Tell the seller first.'
                    : next.deterministic
                      ? `not retried: the step failed for a reason a rerun does not change. Stop and tell the seller; only if they say so in words: node kit.mjs retry ${next.step?.id}`
                      : `no retry left. Stop and tell the seller; only if they say so in words: node kit.mjs retry ${next.step?.id}`,
            );
            return EXIT.refused;
        case 'done':
            out('state: done — the design is finished.');
            return EXIT.ok;
        default:
            out(`unknown answer from next: ${JSON.stringify(next)}. Stop and tell the seller.`);
            return EXIT.refused;
    }
}

function printStatus(status, out) {
    out(`design: ${status.design}`);
    for (const step of status.steps ?? []) out(`  ${String(step.status).padEnd(13)} ${step.id} (${step.kind})${step.attempts ? ` x${step.attempts}` : ''}`);
    out(`approvals: ${(status.approvals ?? []).map((a) => `${a.gate}=${a.yes ? 'yes' : 'no'}`).join(', ') || 'none'}`);
    if (status.totals) out(`spend: ${status.totals.pictures} picture(s), $${status.totals.costUsd} (${(status.ledger ?? []).length} ledger row(s))`);
    if (status.published) out(`published: revision ${status.published.revision}, hash ${status.published.hash}`);
    out(nextSummary(status.next));
}

function readResult(arg) {
    if (fs.existsSync(arg) && fs.statSync(arg).isFile()) {
        const bytes = fs.readFileSync(arg);
        if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return { bytes };
        if (/\.png$/i.test(arg)) throw usage(`${arg} is not a PNG file`);
        try {
            return { json: JSON.parse(bytes.toString('utf8')) };
        } catch {
            throw usage(`${arg} is neither a PNG nor JSON`);
        }
    }
    if (/\.(png|json)$/i.test(arg)) throw usage(`no such file: ${arg}`);
    try {
        return { json: JSON.parse(arg) };
    } catch {
        throw usage('the result must be a PNG file, a JSON file or inline JSON');
    }
}

/** `GET /v1/kit/templates`: every template with its example brief (slice `kit-brief-teach`). */
async function fetchTemplates(ctx) {
    const result = await ctx.call('GET', '/v1/kit/templates');
    if (result.refused) return { exit: refused(result, ctx.out) };
    const templates = Array.isArray(result.json.templates) ? result.json.templates : [];
    return { templates: templates.filter((template) => typeof template?.name === 'string' && DESIGN_ID.test(template.name)) };
}

const VERBS = {
    /** The templates a brief may name in `builder_config`: start every brief from one of their examples. */
    async templates({ args, ctx }) {
        if (args.length) throw usage('templates takes no argument');
        const { templates, exit } = await fetchTemplates(ctx);
        if (exit !== undefined) return exit;
        if (!templates.length) {
            ctx.out('this server lists no templates. Stop and tell the seller.');
            return EXIT.refused;
        }
        ctx.out('templates:');
        for (const template of templates) ctx.out(`  ${template.name} — ${template.title ?? ''} (products: ${(template.products ?? []).join(', ')})`);
        ctx.out('then: node kit.mjs example <template> --out brief.json');
        return EXIT.ok;
    },
    /** One template's example brief, printed and saved: the brief to start from, never a file to send unchanged. */
    async example({ args, ctx, values }) {
        if (args.length !== 1 || !DESIGN_ID.test(args[0])) throw usage('example takes one template name (see node kit.mjs templates)');
        const { templates, exit } = await fetchTemplates(ctx);
        if (exit !== undefined) return exit;
        const found = templates.find((template) => template.name === args[0]);
        if (!found?.example || typeof found.example !== 'object') {
            ctx.out(`no template ${args[0]}; the templates are: ${templates.map((template) => template.name).join(', ') || 'none'}`);
            return EXIT.refused;
        }
        const text = `${JSON.stringify(found.example, null, 2)}
`;
        const file = values.out ? path.resolve(ctx.cwd, values.out) : path.join(ctx.kitDir, 'examples', `${found.name}.json`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
        ctx.out(text.trimEnd());
        ctx.out(`example brief of ${found.name}: ${file}`);
        ctx.out(`then: set "id" to a new design id and "title" with the seller; keep "builder_config": "${found.name}" and the picture, region and text ids; change labels, choices, limits and defaults as the seller wants; then node kit.mjs brief <file>`);
        return EXIT.ok;
    },
    async brief({ args, ctx }) {
        if (args.length !== 1) throw usage('brief takes one file');
        let brief;
        try {
            brief = JSON.parse(fs.readFileSync(args[0], 'utf8'));
        } catch (error) {
            throw usage(`cannot read the brief ${args[0]}: ${error.code ?? error.message}`);
        }
        const id = brief?.id;
        if (typeof id !== 'string' || !DESIGN_ID.test(id)) throw usage('the brief needs an "id" matching ^[a-z0-9][a-z0-9-]{2,62}$');
        if (ctx.flagDesign && ctx.flagDesign !== id) throw usage(`--design ${ctx.flagDesign} differs from the brief's id ${id}`);
        const result = await ctx.call('PUT', `/v1/kit/designs/${id}/brief`, { json: brief });
        if (result.refused) return refused(result, ctx.out);
        fs.writeFileSync(path.join(ctx.kitDir, 'design'), `${id}\n`);
        ctx.out(`brief ${result.status === 201 ? 'accepted (new)' : 'accepted (same or replaced)'}: design ${id}`);
        printStatus(result.json, ctx.out);
        ctx.out('then: node kit.mjs plan');
        return EXIT.ok;
    },
    async plan({ args, ctx }) {
        if (args.length) throw usage('plan takes no argument');
        const result = await ctx.call('GET', `/v1/kit/designs/${ctx.design()}/plan`);
        if (result.refused) return refused(result, ctx.out);
        const plan = result.json;
        ctx.out(`plan of ${plan.design}:`);
        for (const step of plan.steps ?? []) {
            const gate = step.gate ? `  gate ${step.gate.id} (${step.gate.at}): ${step.gate.what}` : '';
            ctx.out(`  ${step.id}  [${(step.runs_on ?? []).join(' -> ')}]${gate}`);
        }
        ctx.out(`counts: ${Object.entries(plan.counts ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')}`);
        // Absent: a server before the per-seller allowance; null: a key the server does not limit.
        if (plan.allowance === null) ctx.out('allowance: not limited for this key');
        else if (plan.allowance && typeof plan.allowance === 'object') {
            const half = (name) => {
                const part = plan.allowance[name] ?? {};
                return `${name} ${part.left ?? '?'} left of ${part.limit ?? '?'}`;
            };
            ctx.out(`allowance: ${half('pictures')}, ${half('designs')} this month${plan.allowance.period_ends ? ` (until ${plan.allowance.period_ends})` : ''}`);
        }
        ctx.out('then: show the seller the plan, the counts and the allowance, then node kit.mjs next (it names the gate to answer)');
        return EXIT.ok;
    },
    async approve({ args, ctx, values }) {
        const [gate, answer, ...note] = args;
        if (!gate || !STEP_ID.test(gate)) throw usage('approve needs a gate id');
        if (answer !== 'yes' && answer !== 'no') throw usage('approve needs yes or no after the gate');
        const body = { gate, yes: answer === 'yes', ...(note.length ? { note: note.join(' ') } : {}), ...(values.pick ? { pick: values.pick } : {}) };
        const result = await ctx.call('POST', `/v1/kit/designs/${ctx.design()}/approvals`, { json: body });
        if (result.refused) return refused(result, ctx.out);
        ctx.out(`answered ${gate}: ${answer}${values.pick ? ` (pick ${values.pick})` : ''}`);
        printStatus(result.json, ctx.out);
        ctx.out('then: node kit.mjs next');
        return EXIT.ok;
    },
    async next({ args, ctx }) {
        if (args.length) throw usage('next takes no argument');
        const result = await ctx.call('POST', `/v1/kit/designs/${ctx.design()}/next`);
        if (result.refused) return refused(result, ctx.out);
        return printNext(result.json, ctx);
    },
    /** The owner's retry of a failed step: the server puts it back to todo; the next `next` starts it. */
    async retry({ args, ctx }) {
        if (args.length !== 1 || !STEP_ID.test(args[0])) throw usage('retry takes one step id');
        const [step] = args;
        const result = await ctx.call('POST', `/v1/kit/designs/${ctx.design()}/steps/${step}/retry`);
        if (result.refused) return refused(result, ctx.out);
        ctx.out(`retry of ${step}: back to todo`);
        printStatus(result.json, ctx.out);
        ctx.out('then: node kit.mjs next');
        return EXIT.ok;
    },
    /** The owner's reopen of a finished step: the server puts it and every step after it that depends on it back to todo. */
    async reopen({ args, ctx }) {
        if (args.length !== 1 || !STEP_ID.test(args[0])) throw usage('reopen takes one step id');
        const [step] = args;
        const result = await ctx.call('POST', `/v1/kit/designs/${ctx.design()}/steps/${step}/reopen`);
        if (result.refused) return refused(result, ctx.out);
        ctx.out(`reopen of ${step}: it and the steps after it are back to todo`);
        printStatus(result.json, ctx.out);
        ctx.out('then: node kit.mjs next');
        return EXIT.ok;
    },
    async submit({ args, ctx }) {
        if (args.length !== 2) throw usage('submit takes a step id and a result');
        const [step, arg] = args;
        if (!STEP_ID.test(step)) throw usage(`not a step id: ${step}`);
        const input = readResult(arg);
        const result = await ctx.call('PUT', `/v1/kit/designs/${ctx.design()}/results/${step}`, input);
        if (result.refused) return refused(result, ctx.out);
        ctx.out(`result of ${step} ${result.json.replay ? 'already accepted (replay, nothing changed)' : 'accepted'}`);
        ctx.out(nextSummary(result.json.next));
        ctx.out('then: node kit.mjs next');
        return EXIT.ok;
    },
    async sheet({ args, ctx, values }) {
        if (args.length !== 1 || !STEP_ID.test(args[0])) throw usage('sheet takes one sheet id');
        const id = args[0];
        const route = `/v1/kit/designs/${ctx.design()}/sheets/${id}`;
        const result = await ctx.call('GET', route, { binary: true });
        if (result.refused) return refused(result, ctx.out);
        if (!result.bytes) throw new Stop(EXIT.transport, `${route} answered 200 without a PNG`);
        const file = values.out ? path.resolve(ctx.cwd, values.out) : path.join(ctx.kitDir, 'sheets', `${id}.png`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, result.bytes);
        saveResponse(ctx.kitDir, 'sheet', { method: 'GET', route, status: 200, contentType: result.type, file, size: result.bytes.length });
        ctx.out(`sheet ${id}: ${file} (${result.bytes.length} bytes)`);
        ctx.out('then: look at it, or show it to the seller');
        return EXIT.ok;
    },
    async status({ args, ctx }) {
        if (args.length) throw usage('status takes no argument');
        const result = await ctx.call('GET', `/v1/kit/designs/${ctx.design()}/status`);
        if (result.refused) return refused(result, ctx.out);
        printStatus(result.json, ctx.out);
        return EXIT.ok;
    },
};

export async function main(argv = process.argv.slice(2), { env = process.env, cwd = process.cwd(), out = console.log } = {}) {
    let parsed;
    try {
        parsed = parseArgs({ args: argv, allowPositionals: true, strict: true, options: { design: { type: 'string' }, pick: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
    } catch (error) {
        throw usage(error.message);
    }
    const { values, positionals } = parsed;
    if (values.help) {
        out(USAGE);
        return EXIT.ok;
    }
    const [verb, ...args] = positionals;
    if (!verb || !Object.hasOwn(VERBS, verb)) throw usage(verb ? `unknown verb: ${verb}` : 'no verb');
    if (values.design !== undefined && !DESIGN_ID.test(values.design)) throw usage(`not a design id: ${values.design}`);
    const key = (env.ZPDOCK_KIT_KEY ?? '').trim();
    if (!key) throw usage('set ZPDOCK_KIT_KEY in the environment (the kit key); it is never taken as an argument');
    const base = String(env.ZPDOCK_URL || DEFAULT_URL).replace(/\/+$/, '');
    const kitDir = path.join(cwd, '.kit');
    fs.mkdirSync(kitDir, { recursive: true });
    const ctx = {
        cwd,
        kitDir,
        out,
        flagDesign: values.design,
        call: createClient({ base, key, kitDir, verb }),
        design() {
            if (values.design) return values.design;
            const file = path.join(kitDir, 'design');
            const id = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
            if (!DESIGN_ID.test(id)) throw usage('no design yet: run `node kit.mjs brief <file>` first, or pass --design <id>');
            return id;
        },
    };
    return VERBS[verb]({ args, ctx, values });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
    main().then(
        (code) => {
            process.exitCode = code;
        },
        (error) => {
            console.error(error instanceof Stop ? error.message : (error?.stack ?? String(error)));
            process.exitCode = error instanceof Stop ? error.exitCode : EXIT.usage;
        },
    );
}
