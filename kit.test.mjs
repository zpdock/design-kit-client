/**
 * kit.test.mjs — `node --test` for kit.mjs against a stub HTTP server started here.
 *
 * Each case spawns kit.mjs as a child process in a fresh temp folder (the way the seller's
 * agent runs it), so the exit code, stdout and stderr are the real ones. After every run the
 * helper checks that the fake key appears in no output and in no file under `.kit/`.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const KIT = fileURLToPath(new URL('./kit.mjs', import.meta.url));
const KEY = 'fake-kit-key-for-tests-0000';
const DESIGN = 'valentine-initials-tree';
const BASE = `/v1/kit/designs/${DESIGN}`;
/** An opaque attachment sheet id, as the server mints it: the client must never write it under `.kit/`. */
const SHEET_TOKEN = 'att.5f0c1d2e3a4b59687a8b9c0d1e2f3a4b';
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('fake png body')]);

const STATUS = {
    design: DESIGN,
    next: { state: 'waiting_owner', step: { id: 'skeleton', kind: 'skeleton', status: 'todo', attempts: 0 }, gate: { id: 'plan', by: 'owner', at: 'before', what: 'approve the plan' } },
    steps: [{ id: 'skeleton', kind: 'skeleton', status: 'todo', attempts: 0 }],
    approvals: [],
    ledger: [],
    totals: { pictures: 0, costUsd: 0 },
};
const PLAN = {
    design: DESIGN,
    steps: [{ id: 'skeleton', kind: 'skeleton', runs_on: ['server'], depends_on: [], gate: { id: 'plan', by: 'owner', at: 'before', what: 'approve the plan' }, check: null }],
    counts: { chatgptSends: 1, serverPictures: 4, serverUsd: 0.02, pictureCap: 12 },
};
const step = (id, kind, extra = {}) => ({ id, kind, runs_on: ['client', 'server'], status: 'running', attempts: 1, ...extra });
const CHATGPT = {
    state: 'step',
    step: step('chatgpt-send.tree', 'chatgpt-send', { picture: 'tree' }),
    task: {
        kind: 'chatgpt-send',
        picture: 'tree',
        prompt: 'A filled prompt line one.\nLine two, verbatim.',
        attachments: [{ name: 'rich-dog-labrador.png', sheet: SHEET_TOKEN }],
        upload: { step: 'chatgpt-send.tree', name: 'tree.png', type: 'image/png', square: true, minSide: 1024 },
    },
};
const MEASURE = {
    state: 'step',
    step: step('measure.tree', 'measure', { picture: 'tree', regions: ['heart', 'ground'] }),
    task: {
        kind: 'measure',
        picture: 'tree',
        sheet: 'grid.tree',
        size: { width: 2048, height: 2048 },
        regions: [{ id: 'heart', what: 'the inside of the carved heart' }, { id: 'ground', what: 'the strip for the names line' }],
        submit: { step: 'measure.tree', type: 'application/json', shape: 'regions' },
    },
};

// --- the stub server --------------------------------------------------------------------

const stub = { requests: [], reply: () => ({ status: 200, json: {} }), url: '' };
let server;

before(async () => {
    server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
            const record = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
            stub.requests.push(record);
            const answer = stub.reply(record);
            if (answer.bytes) {
                res.writeHead(answer.status, { 'content-type': answer.type ?? 'image/png' });
                res.end(answer.bytes);
            } else if (answer.text !== undefined) {
                res.writeHead(answer.status, { 'content-type': 'text/html' });
                res.end(answer.text);
            } else {
                res.writeHead(answer.status, { 'content-type': 'application/json; charset=utf-8', ...answer.headers });
                res.end(JSON.stringify(answer.json));
            }
        });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    stub.url = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((resolve) => server.close(resolve)));

let cwd;
beforeEach(() => {
    stub.requests = [];
    stub.reply = () => ({ status: 200, json: STATUS });
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'kit-client-test-'));
});
afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));

function walk(dir) {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]));
}

/** Runs kit.mjs in `cwd`; asserts the key leaked nowhere. `env` values set to undefined are removed. */
function run(args, { env = {}, dir = cwd } = {}) {
    const childEnv = { ...process.env, ZPDOCK_URL: stub.url, ZPDOCK_KIT_KEY: KEY, ...env };
    for (const [name, value] of Object.entries(childEnv)) if (value === undefined) delete childEnv[name];
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [KIT, ...args], { cwd: dir, env: childEnv });
        let out = '';
        let err = '';
        child.stdout.on('data', (data) => (out += data));
        child.stderr.on('data', (data) => (err += data));
        child.on('close', (code) => {
            assert.ok(!out.includes(KEY) && !err.includes(KEY), 'the key must not reach stdout or stderr');
            for (const file of walk(path.join(dir, '.kit'))) assert.ok(!fs.readFileSync(file).includes(KEY), `the key must not be in ${file}`);
            resolve({ code, out, err });
        });
    });
}

const responses = () => (fs.existsSync(path.join(cwd, '.kit', 'responses')) ? fs.readdirSync(path.join(cwd, '.kit', 'responses')).sort() : []);
const saved = (name) => JSON.parse(fs.readFileSync(path.join(cwd, '.kit', 'responses', name), 'utf8'));
const remember = () => {
    fs.mkdirSync(path.join(cwd, '.kit'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.kit', 'design'), `${DESIGN}\n`);
};
const last = () => stub.requests.at(-1);
const jsonBody = (record) => JSON.parse(record.body.toString('utf8'));
const writeBrief = (brief = { id: DESIGN, title: 'Tree' }) => {
    fs.writeFileSync(path.join(cwd, 'brief.json'), JSON.stringify(brief));
    return brief;
};

// --- verbs ------------------------------------------------------------------------------

/** What `GET /v1/kit/templates` answers (slice `kit-brief-teach`): a name, a title, the products and one example brief per template. */
const TEMPLATES = {
    templates: [
        { name: 'valentine-initials-tree', title: 'Tree', products: ['canvas', 'mug'], example: { id: 'valentine-initials-tree', title: 'Tree', builder_config: 'valentine-initials-tree', texts: [{ id: 'date-est', region: 'date-band' }] } },
        { name: 'sisters-winter-pines', title: 'Sisters', products: ['ornament'], example: { id: 'sisters-winter-pines', title: 'Sisters', builder_config: 'sisters-winter-pines', texts: [] } },
    ],
};

describe('templates and example', () => {
    it('templates GETs the list, names each with its products and points at example (0)', async () => {
        stub.reply = () => ({ status: 200, json: TEMPLATES });
        const { code, out } = await run(['templates']);
        assert.equal(code, 0);
        assert.equal(last().method, 'GET');
        assert.equal(last().url, '/v1/kit/templates');
        assert.match(out, /valentine-initials-tree — Tree \(products: canvas, mug\)/);
        assert.match(out, /sisters-winter-pines — Sisters \(products: ornament\)/);
        assert.match(out, /then: node kit\.mjs example <template>/);
        assert.ok(!fs.existsSync(path.join(cwd, '.kit', 'design')), 'listing templates remembers no design');
    });

    it('example prints the brief, saves it under .kit/examples or --out, and says what to change (0)', async () => {
        stub.reply = () => ({ status: 200, json: TEMPLATES });
        const { code, out } = await run(['example', 'valentine-initials-tree']);
        assert.equal(code, 0);
        const file = path.join(cwd, '.kit', 'examples', 'valentine-initials-tree.json');
        assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), TEMPLATES.templates[0].example);
        assert.match(out, /"builder_config": "valentine-initials-tree"/);
        assert.match(out, /set "id" to a new design id/);
        assert.equal((await run(['example', 'sisters-winter-pines', '--out', 'brief.json'])).code, 0);
        assert.equal(JSON.parse(fs.readFileSync(path.join(cwd, 'brief.json'), 'utf8')).builder_config, 'sisters-winter-pines');
    });

    it('an unknown template exits 2 and lists the names; a bad or missing name is usage (1) with no request', async () => {
        stub.reply = () => ({ status: 200, json: TEMPLATES });
        const unknown = await run(['example', 'valentine-tree']);
        assert.equal(unknown.code, 2);
        assert.match(unknown.out, /no template valentine-tree; the templates are: valentine-initials-tree, sisters-winter-pines/);
        stub.requests = [];
        assert.equal((await run(['example'])).code, 1);
        assert.equal((await run(['example', '../x'])).code, 1);
        assert.equal((await run(['templates', 'extra'])).code, 1);
        assert.equal(stub.requests.length, 0);
    });

    it('a server without the route (404, no kit code) is transport (3)', async () => {
        stub.reply = () => ({ status: 404, json: { statusCode: 404, message: 'Cannot GET /v1/kit/templates', error: 'Not Found' } });
        assert.equal((await run(['templates'])).code, 3);
        assert.equal((await run(['example', 'valentine-initials-tree'])).code, 3);
    });
});

describe('brief', () => {
    it('PUTs the brief as JSON with the bearer key and remembers the design id', async () => {
        const brief = writeBrief();
        stub.reply = () => ({ status: 201, json: STATUS });
        const { code, out } = await run(['brief', 'brief.json']);
        assert.equal(code, 0);
        assert.equal(last().method, 'PUT');
        assert.equal(last().url, `${BASE}/brief`);
        assert.equal(last().headers.authorization, `Bearer ${KEY}`);
        assert.match(last().headers['content-type'], /^application\/json/);
        assert.deepEqual(jsonBody(last()), brief);
        assert.equal(fs.readFileSync(path.join(cwd, '.kit', 'design'), 'utf8').trim(), DESIGN);
        assert.deepEqual(responses(), ['0001-brief.json']);
        assert.equal(saved('0001-brief.json').status, 201);
        assert.deepEqual(saved('0001-brief.json').body, STATUS);
        assert.match(out, /accepted \(new\)/);
    });

    it('a refused brief exits 2, lists the paths and remembers nothing', async () => {
        writeBrief();
        stub.reply = () => ({ status: 422, json: { error: 'invalid_brief', message: 'The brief does not validate', errors: [{ path: '$.fields[0].max', message: 'must be at most 60' }] } });
        const { code, out } = await run(['brief', 'brief.json']);
        assert.equal(code, 2);
        assert.match(out, /invalid_brief/);
        assert.match(out, /\$\.fields\[0\]\.max/);
        assert.ok(!fs.existsSync(path.join(cwd, '.kit', 'design')));
        assert.equal(saved('0001-brief.json').status, 422);
    });

    it('a brief without an id, or a --design that differs, is usage (1) and sends nothing', async () => {
        writeBrief({ title: 'no id' });
        assert.equal((await run(['brief', 'brief.json'])).code, 1);
        writeBrief();
        assert.equal((await run(['brief', 'brief.json', '--design', 'another-design'])).code, 1);
        assert.equal((await run(['brief', 'missing.json'])).code, 1);
        assert.equal(stub.requests.length, 0);
    });
});

describe('plan, status and the remembered design id', () => {
    it('plan GETs the plan of the remembered design and prints the counts', async () => {
        remember();
        stub.reply = () => ({ status: 200, json: PLAN });
        const { code, out } = await run(['plan']);
        assert.equal(code, 0);
        assert.equal(last().method, 'GET');
        assert.equal(last().url, `${BASE}/plan`);
        assert.equal(last().headers.authorization, `Bearer ${KEY}`);
        assert.match(out, /chatgptSends=1/);
        assert.match(out, /serverPictures=4/);
        assert.match(out, /serverUsd=0\.02/);
        assert.match(out, /pictureCap=12/);
        assert.match(out, /gate plan \(before\)/);
        assert.doesNotMatch(out, /^allowance:/m, 'a server before the allowance sends none, and none is printed');
        assert.deepEqual(responses(), ['0001-plan.json']);
    });

    it('plan prints the seller allowance, or that the key is not limited', async () => {
        remember();
        const allowance = { pictures: { limit: 60, used: 6, left: 54 }, designs: { limit: 10, used: 1, left: 9 }, period_ends: '2027-01-01T00:00:00.000Z' };
        stub.reply = () => ({ status: 200, json: { ...PLAN, allowance } });
        const limited = await run(['plan']);
        assert.equal(limited.code, 0);
        assert.match(limited.out, /allowance: pictures 54 left of 60, designs 9 left of 10 this month \(until 2027-01-01T00:00:00\.000Z\)/);
        stub.reply = () => ({ status: 200, json: { ...PLAN, allowance: null } });
        const unlimited = await run(['plan']);
        assert.equal(unlimited.code, 0);
        assert.match(unlimited.out, /allowance: not limited/);
    });

    it('--design overrides the remembered id; no id at all is usage (1)', async () => {
        assert.equal((await run(['plan'])).code, 1);
        assert.equal(stub.requests.length, 0);
        stub.reply = () => ({ status: 200, json: PLAN });
        assert.equal((await run(['plan', '--design', 'other-design'])).code, 0);
        assert.equal(last().url, '/v1/kit/designs/other-design/plan');
    });

    it('status GETs status and numbers saved responses in order', async () => {
        remember();
        stub.reply = () => ({ status: 200, json: { ...STATUS, published: { revision: 3, hash: 'abc' } } });
        const first = await run(['status']);
        const second = await run(['status']);
        assert.equal(first.code, 0);
        assert.equal(second.code, 0);
        assert.equal(last().method, 'GET');
        assert.equal(last().url, `${BASE}/status`);
        assert.match(first.out, /published: revision 3/);
        assert.deepEqual(responses(), ['0001-status.json', '0002-status.json']);
    });
});

describe('approve', () => {
    it('POSTs gate, yes and the note', async () => {
        remember();
        const { code } = await run(['approve', 'plan', 'yes', 'looks', 'good']);
        assert.equal(code, 0);
        assert.equal(last().method, 'POST');
        assert.equal(last().url, `${BASE}/approvals`);
        assert.deepEqual(jsonBody(last()), { gate: 'plan', yes: true, note: 'looks good' });
    });

    it('passes a pick, and a no without a note', async () => {
        remember();
        await run(['approve', 'backdrop-pick', 'yes', '--pick', 'c2']);
        assert.deepEqual(jsonBody(last()), { gate: 'backdrop-pick', yes: true, pick: 'c2' });
        await run(['approve', 'tree-look', 'no']);
        assert.deepEqual(jsonBody(last()), { gate: 'tree-look', yes: false });
    });

    it('a refused answer exits 2; a bad yes/no is usage (1)', async () => {
        remember();
        stub.reply = () => ({ status: 409, json: { error: 'gate_closed', message: 'This gate was already answered the other way', gate: 'plan', yes: true } });
        const refused = await run(['approve', 'plan', 'no']);
        assert.equal(refused.code, 2);
        assert.match(refused.out, /gate_closed/);
        const count = stub.requests.length;
        assert.equal((await run(['approve', 'plan', 'maybe'])).code, 1);
        assert.equal(stub.requests.length, count);
    });
});

describe('retry', () => {
    it('POSTs the step retry route with no body, and points at next', async () => {
        remember();
        const { code, out } = await run(['retry', 'generate-backdrop.backdrop']);
        assert.equal(code, 0);
        assert.equal(last().method, 'POST');
        assert.equal(last().url, `${BASE}/steps/generate-backdrop.backdrop/retry`);
        assert.match(out, /retry of generate-backdrop\.backdrop: back to todo/);
        assert.match(out, /then: node kit\.mjs next/);
    });

    it('a step that is not failed exits 2; no or a bad step id is usage (1) with no request', async () => {
        remember();
        stub.reply = () => ({ status: 409, json: { error: 'step_not_failed', message: 'Only a failed step can be retried', step: 'skeleton', status: 'running' } });
        const refused = await run(['retry', 'skeleton']);
        assert.equal(refused.code, 2);
        assert.match(refused.out, /step_not_failed/);
        const count = stub.requests.length;
        assert.equal((await run(['retry'])).code, 1);
        assert.equal((await run(['retry', 'Bad Step'])).code, 1);
        assert.equal(stub.requests.length, count);
    });
});

describe('reopen', () => {
    it('POSTs the step reopen route with no body, and points at next', async () => {
        remember();
        const { code, out } = await run(['reopen', 'build']);
        assert.equal(code, 0);
        assert.equal(last().method, 'POST');
        assert.equal(last().url, `${BASE}/steps/build/reopen`);
        assert.match(out, /reopen of build: it and the steps after it are back to todo/);
        assert.match(out, /then: node kit\.mjs next/);
    });

    it('a refused reopen exits 2; no or a bad step id is usage (1) with no request', async () => {
        remember();
        stub.reply = () => ({ status: 409, json: { error: 'step_not_reopenable', message: 'Only a generate-object, measure, build, gates or look step can be reopened', step: 'skeleton' } });
        const refused = await run(['reopen', 'skeleton']);
        assert.equal(refused.code, 2);
        assert.match(refused.out, /step_not_reopenable/);
        const count = stub.requests.length;
        assert.equal((await run(['reopen'])).code, 1);
        assert.equal((await run(['reopen', 'Bad Step'])).code, 1);
        assert.equal(stub.requests.length, count);
    });
});

describe('next', () => {
    /** `next` answers `task`; the style sheet answers `sheetAnswer`. */
    const chatgptServer = (task, sheetAnswer = { status: 200, bytes: PNG }) => {
        stub.reply = (record) => (record.url.startsWith(`${BASE}/sheets/`) ? sheetAnswer : { status: 200, json: { ...CHATGPT, task: { ...CHATGPT.task, ...task } } });
    };

    it('a chatgpt-send step fetches the attachment into .kit/attachments, records it and prints the prompt verbatim (0)', async () => {
        remember();
        chatgptServer({});
        const { code, out } = await run(['next']);
        assert.equal(code, 0);
        assert.deepEqual(stub.requests.map((r) => `${r.method} ${r.url}`), [`POST ${BASE}/next`, `GET ${BASE}/sheets/${SHEET_TOKEN}`]);
        const file = path.join(cwd, '.kit', 'attachments', 'rich-dog-labrador.png');
        assert.ok(fs.readFileSync(file).equals(PNG));
        assert.ok(out.includes(`attach: ${file}`));
        assert.ok(out.includes(CHATGPT.task.prompt));
        assert.match(out, /submit chatgpt-send\.tree/);
        const record = saved(responses().find((name) => name.endsWith('-attachment.json')));
        assert.equal(record.size, PNG.length);
        assert.equal(path.resolve(record.file), path.resolve(file));
        assert.equal(record.body, undefined);
    });

    it('a refused attachment fetch exits 2 as a sheet would, an unreachable one 3; no prompt is shown', async () => {
        remember();
        chatgptServer({}, { status: 404, json: { error: 'sheet_not_found', message: 'No such sheet for this design', sheet: SHEET_TOKEN } });
        const refusedRun = await run(['next']);
        assert.equal(refusedRun.code, 2);
        assert.match(refusedRun.out, /rich-dog-labrador\.png was not fetched/);
        assert.match(refusedRun.out, /sheet_not_found/);
        assert.ok(!refusedRun.out.includes(SHEET_TOKEN), 'the refusal line does not echo the sheet id');
        assert.ok(!refusedRun.out.includes(CHATGPT.task.prompt));
        assert.ok(!fs.existsSync(path.join(cwd, '.kit', 'attachments')));
        chatgptServer({}, { status: 500, json: { error: 'internal' } });
        const broken = await run(['next']);
        assert.equal(broken.code, 3);
        assert.match(broken.err, /attachment rich-dog-labrador\.png was not fetched/);
        assert.ok(!broken.err.includes(SHEET_TOKEN));
    });

    it('a hostile attachment name is refused (2) and nothing is fetched or written outside .kit', async () => {
        remember();
        for (const name of ['../x.png', '..', 'a/b.png', 'a\\b.png']) {
            chatgptServer({ attachments: [{ name, sheet: SHEET_TOKEN }] });
            stub.requests = [];
            const { code, out } = await run(['next']);
            assert.equal(code, 2, name);
            assert.match(out, /refused an unsafe attachment name/);
            assert.equal(stub.requests.length, 1, 'only next was asked');
            assert.ok(!fs.existsSync(path.join(cwd, 'x.png')) && !fs.existsSync(path.join(cwd, '.kit', 'x.png')));
            assert.ok(!fs.existsSync(path.join(cwd, '.kit', 'attachments')));
        }
    });

    it('treats the sheet id as opaque and writes it nowhere under .kit (the next answer, the fetch record, a refusal)', async () => {
        remember();
        const odd = 'Opaque+Token/with spaces';
        chatgptServer({ attachments: [{ name: 'rich-dog-labrador.png', sheet: odd }] });
        assert.equal((await run(['next'])).code, 0);
        assert.equal(last().url, `${BASE}/sheets/${encodeURIComponent(odd)}`);
        chatgptServer({});
        const { code, out } = await run(['next']);
        assert.equal(code, 0);
        assert.ok(!out.includes(SHEET_TOKEN));
        chatgptServer({}, { status: 404, json: { error: 'sheet_not_found', message: 'No such sheet for this design', sheet: SHEET_TOKEN } });
        assert.equal((await run(['next'])).code, 2);
        const files = walk(path.join(cwd, '.kit'));
        for (const file of files) {
            const text = fs.readFileSync(file, 'utf8');
            assert.ok(!text.includes(SHEET_TOKEN) && !text.includes(odd) && !text.includes(encodeURIComponent(odd)), `the sheet id must not be in ${file}`);
        }
        const record = saved(responses().filter((name) => name.endsWith('-attachment.json')).at(-1));
        assert.equal(record.name, 'rich-dog-labrador.png');
        assert.equal(record.size, PNG.length);
        assert.match(record.route, /\/sheets\/\[redacted\]$/);
        const answer = saved(responses().find((name) => name.endsWith('-next.json')));
        assert.equal(answer.body.task.attachments[0].sheet, '[redacted]');
        assert.equal(answer.body.task.attachments[0].name, 'rich-dog-labrador.png');
    });

    it('an older server that sends bare attachment names exits 2 with a clear line', async () => {
        remember();
        chatgptServer({ attachments: ['rich-dog-labrador.png'] });
        const { code, out } = await run(['next']);
        assert.equal(code, 2);
        assert.match(out, /serves no sheet for it \(an older kit server\)/);
        assert.equal(stub.requests.length, 1);
    });

    it('a measure step names the sheet, the regions and the submit shape', async () => {
        remember();
        stub.reply = () => ({ status: 200, json: MEASURE });
        const { code, out } = await run(['next']);
        assert.equal(code, 0);
        assert.match(out, /sheet grid\.tree/);
        assert.match(out, /heart — the inside of the carved heart/);
        assert.match(out, /submit measure\.tree '\{"regions":\[\{"id":"heart"/);
    });

    it('waiting_owner, running and done exit 0; failed and an unknown step kind exit 2', async () => {
        remember();
        const waiting = { state: 'waiting_owner', step: step('generate-backdrop', 'generate-backdrop'), gate: { id: 'backdrop-pick', at: 'after', what: 'pick one' }, sheets: ['candidates.backdrop'], candidates: ['c1', 'c2'] };
        stub.reply = () => ({ status: 200, json: waiting });
        const shown = await run(['next']);
        assert.equal(shown.code, 0);
        assert.match(shown.out, /candidates\.backdrop/);
        assert.match(shown.out, /approve backdrop-pick yes\|no \[note\] \[--pick <candidate>\]/);
        stub.reply = () => ({ status: 200, json: { state: 'running', step: step('build', 'build') } });
        assert.equal((await run(['next'])).code, 0);
        stub.reply = () => ({ status: 200, json: { state: 'done' } });
        assert.equal((await run(['next'])).code, 0);
        stub.reply = () => ({ status: 200, json: { state: 'failed', step: step('build', 'build'), reason: 'build_failed', message: 'The build failed', retry: true } });
        const failed = await run(['next']);
        assert.equal(failed.code, 2);
        assert.match(failed.out, /build_failed/);
        // A deterministic failure is worded as such, not as "no retry left" (kit-run-recover F).
        stub.reply = () => ({ status: 200, json: { state: 'failed', step: step('gates', 'gates'), reason: 'validator_errors', message: 'The validator reported errors', retry: false, deterministic: true } });
        const fixed = await run(['next']);
        assert.equal(fixed.code, 2);
        assert.match(fixed.out, /a reason a rerun does not change/);
        assert.doesNotMatch(fixed.out, /no retry left/);
        stub.reply = () => ({ status: 200, json: { state: 'failed', step: step('build', 'build'), reason: 'build_failed', message: 'The build failed', retry: false } });
        assert.match((await run(['next'])).out, /no retry left/);
        stub.reply = () => ({ status: 200, json: { state: 'step', step: step('paint', 'paint') } });
        assert.equal((await run(['next'])).code, 2);
    });

    it('a step failed on the seller allowance says the month is used and asks for no retry', async () => {
        remember();
        stub.reply = () => ({ status: 200, json: { state: 'failed', step: step('generate-object.tree', 'generate-object'), reason: 'seller_allowance', message: 'The seller allowance of pictures is used', retry: false } });
        const { code, out } = await run(['next']);
        assert.equal(code, 2);
        assert.match(out, /seller_allowance/);
        assert.match(out, /allowance of server pictures for this month \(UTC\) is used; no picture was made/);
        assert.doesNotMatch(out, /no retry left/);
    });

    it('a generate-object round (the default tree, K7) waits, then shows its candidates and pick like a backdrop round', async () => {
        remember();
        stub.reply = () => ({ status: 200, json: { state: 'running', step: step('generate-object.tree', 'generate-object') } });
        const running = await run(['next']);
        assert.equal(running.code, 0);
        assert.match(running.out, /state: running generate-object\.tree \(generate-object, attempt 1\) — the server is working/);
        const waiting = { state: 'waiting_owner', step: step('generate-object.tree', 'generate-object'), gate: { id: 'tree-pick', at: 'after', what: 'pick one tree candidate, or ask for another round' }, sheets: ['candidates.tree'], candidates: ['c1', 'c2'] };
        stub.reply = () => ({ status: 200, json: waiting });
        const shown = await run(['next']);
        assert.equal(shown.code, 0);
        assert.match(shown.out, /sheet: candidates\.tree/);
        assert.match(shown.out, /candidates: c1, c2/);
        assert.match(shown.out, /approve tree-pick yes\|no \[note\] \[--pick <candidate>\]/);
        assert.doesNotMatch(shown.out, /touches/);
    });

    it('a figure round (kit-figures) prints its recolour sheets and which candidate touches an edge', async () => {
        remember();
        const waiting = {
            state: 'waiting_owner',
            step: step('generate-object.a', 'generate-object'),
            gate: { id: 'a-pick', at: 'after', what: 'pick one a candidate, or ask for another round' },
            sheets: ['candidates.a', 'recolour.a.c1', 'recolour.a.c2'],
            candidates: ['c1', 'c2'],
            touches: { c1: ['top', 'left'] },
        };
        stub.reply = () => ({ status: 200, json: waiting });
        const shown = await run(['next']);
        assert.equal(shown.code, 0);
        for (const sheet of waiting.sheets) assert.match(shown.out, new RegExp(`sheet: ${sheet.replace(/\./g, '\\.')}  \\(node kit\\.mjs sheet ${sheet.replace(/\./g, '\\.')}\\)`));
        assert.match(shown.out, /candidates: c1, c2\nc1 touches: top, left\n/);
        assert.doesNotMatch(shown.out, /c2 touches/);
        assert.doesNotMatch(shown.out, /dropped/);
    });

    it('a round that dropped a candidate (kit-couple) prints it with the server sentence, and offers only the kept ones', async () => {
        remember();
        const reason = 'the skin and hair could not be recoloured cleanly, so this candidate could not take every skin tone and hair colour';
        const waiting = {
            state: 'waiting_owner',
            step: step('generate-object.p2-long', 'generate-object'),
            gate: { id: 'p2-long-pick', at: 'after', what: 'pick one p2-long candidate, or ask for another round' },
            sheets: ['candidates.p2-long', 'recolour.p2-long.c1'],
            candidates: ['c1'],
            dropped: { c2: reason },
        };
        stub.reply = () => ({ status: 200, json: waiting });
        const shown = await run(['next']);
        assert.equal(shown.code, 0);
        assert.match(shown.out, /candidates: c1\nc2 dropped: the skin and hair could not be recoloured cleanly/);
        assert.match(shown.out, /approve p2-long-pick yes\|no \[note\] \[--pick <candidate>\]/);
    });
});

describe('submit', () => {
    it('a PNG file goes up raw as image/png', async () => {
        remember();
        fs.writeFileSync(path.join(cwd, 'tree.png'), PNG);
        stub.reply = () => ({ status: 200, json: { accepted: true, step: 'chatgpt-send.tree', replay: false, next: { state: 'waiting_owner', step: step('chatgpt-send.tree', 'chatgpt-send'), gate: { id: 'tree-look' } } } });
        const { code, out } = await run(['submit', 'chatgpt-send.tree', 'tree.png']);
        assert.equal(code, 0);
        assert.equal(last().method, 'PUT');
        assert.equal(last().url, `${BASE}/results/chatgpt-send.tree`);
        assert.equal(last().headers['content-type'], 'image/png');
        assert.ok(last().body.equals(PNG));
        assert.match(out, /accepted/);
        assert.match(out, /gate tree-look/);
    });

    it('a JSON file and inline JSON go up as application/json', async () => {
        remember();
        const regions = { regions: [{ id: 'heart', x: 1, y: 2, w: 3, h: 4 }] };
        fs.writeFileSync(path.join(cwd, 'regions.json'), JSON.stringify(regions));
        stub.reply = () => ({ status: 200, json: { accepted: true, step: 'measure.tree', replay: true, next: { state: 'running', step: step('build', 'build') } } });
        const fromFile = await run(['submit', 'measure.tree', 'regions.json']);
        assert.equal(fromFile.code, 0);
        assert.match(last().headers['content-type'], /^application\/json/);
        assert.deepEqual(jsonBody(last()), regions);
        assert.match(fromFile.out, /replay/);
        assert.equal((await run(['submit', 'measure.tree', JSON.stringify(regions)])).code, 0);
        assert.deepEqual(jsonBody(last()), regions);
    });

    it('a refused result exits 2 with the refusals and redo', async () => {
        remember();
        stub.reply = () => ({ status: 422, json: { error: 'result_refused', message: 'redo', step: 'measure.tree', refusals: [{ code: 'region_outside', reason: 'the region leaves the picture', region: 'heart' }], redo: true } });
        const { code, out } = await run(['submit', 'measure.tree', '{"regions":[]}']);
        assert.equal(code, 2);
        assert.match(out, /region_outside \(heart\)/);
        assert.match(out, /redo:/);
        assert.equal(saved(responses()[0]).status, 422);
    });

    it('a missing file, bad JSON or a missing argument is usage (1) and sends nothing', async () => {
        remember();
        assert.equal((await run(['submit', 'measure.tree', 'nope.png'])).code, 1);
        assert.equal((await run(['submit', 'measure.tree', '{not json'])).code, 1);
        assert.equal((await run(['submit', 'measure.tree'])).code, 1);
        assert.equal(stub.requests.length, 0);
    });
});

describe('sheet', () => {
    it('writes the PNG to .kit/sheets and saves only the path and size', async () => {
        remember();
        stub.reply = () => ({ status: 200, bytes: PNG });
        const { code } = await run(['sheet', 'grid.tree']);
        assert.equal(code, 0);
        assert.equal(last().method, 'GET');
        assert.equal(last().url, `${BASE}/sheets/grid.tree`);
        const file = path.join(cwd, '.kit', 'sheets', 'grid.tree.png');
        assert.ok(fs.readFileSync(file).equals(PNG));
        const record = saved('0001-sheet.json');
        assert.equal(record.status, 200);
        assert.equal(record.size, PNG.length);
        assert.equal(path.resolve(record.file), path.resolve(file));
        assert.equal(record.body, undefined);
    });

    it('--out puts it elsewhere; an unknown sheet exits 2', async () => {
        remember();
        stub.reply = () => ({ status: 200, bytes: PNG });
        assert.equal((await run(['sheet', 'contact-sheet', '--out', 'look.png'])).code, 0);
        assert.ok(fs.readFileSync(path.join(cwd, 'look.png')).equals(PNG));
        stub.reply = () => ({ status: 404, json: { error: 'sheet_not_found', message: 'No such sheet for this design', sheet: 'x' } });
        assert.equal((await run(['sheet', 'x'])).code, 2);
    });
});

// --- exit codes -------------------------------------------------------------------------

describe('usage and transport', () => {
    it('no verb, an unknown verb or an unknown flag is 1; --help is 0; no key is 1 and sends nothing', async () => {
        assert.equal((await run([])).code, 1);
        assert.equal((await run(['publish'])).code, 1);
        assert.equal((await run(['status', '--force'])).code, 1);
        assert.equal((await run(['--help'])).code, 0);
        remember();
        const noKey = await run(['status'], { env: { ZPDOCK_KIT_KEY: undefined } });
        assert.equal(noKey.code, 1);
        assert.match(noKey.err, /ZPDOCK_KIT_KEY/);
        assert.equal(stub.requests.length, 0);
    });

    it('401, 5xx, 503 kit_disabled, a non-JSON answer and a 404 without a kit code are 3', async () => {
        remember();
        const cases = [
            { status: 401, json: { error: 'invalid_kit_key', message: 'Missing or invalid kit key' } },
            { status: 500, json: { statusCode: 500, message: 'Internal server error' } },
            { status: 501, json: { error: 'no_template', message: 'The kit has no prompt for this picture' } },
            { status: 503, json: { error: 'kit_disabled', message: 'The design kit is switched off' } },
            { status: 200, text: '<html>not the kit</html>' },
            { status: 404, json: { statusCode: 404, message: 'Cannot GET /v1/kit/designs/x/status', error: 'Not Found' } },
        ];
        for (const answer of cases) {
            stub.reply = () => answer;
            const { code, err } = await run(['status']);
            assert.equal(code, 3, `${answer.status} must be transport`);
            assert.ok(err.length > 0);
        }
        assert.equal(responses().length, cases.length, 'an answer that came back is saved even when it is a transport failure');
    });

    it('401 invalid_kit_key points at ZPDOCK_KIT_KEY and the portal Kit keys page (3)', async () => {
        remember();
        stub.reply = () => ({ status: 401, json: { error: 'invalid_kit_key', message: 'Missing or invalid kit key' } });
        const { code, err } = await run(['status']);
        assert.equal(code, 3);
        assert.match(err, /401 invalid_kit_key/);
        assert.match(err, /ZPDOCK_KIT_KEY/);
        assert.match(err, /Kit keys page/);
    });

    it('503 owner_check_unavailable says nothing was spent and to send the brief again later (3)', async () => {
        writeBrief();
        stub.reply = () => ({ status: 503, json: { error: 'owner_check_unavailable', message: 'The design owner could not be checked' } });
        const { code, err } = await run(['brief', 'brief.json']);
        assert.equal(code, 3);
        assert.match(err, /owner_check_unavailable/);
        assert.match(err, /spent nothing\. Send the same brief again/);
        assert.ok(!fs.existsSync(path.join(cwd, '.kit', 'design')));
    });

    it('with nothing listening every verb exits 3', async () => {
        const probe = http.createServer();
        await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
        const port = probe.address().port;
        await new Promise((resolve) => probe.close(resolve));
        remember();
        writeBrief();
        fs.writeFileSync(path.join(cwd, 'tree.png'), PNG);
        const env = { ZPDOCK_URL: `http://127.0.0.1:${port}` };
        const verbs = [['templates'], ['example', 'valentine-initials-tree'], ['brief', 'brief.json'], ['plan'], ['approve', 'plan', 'yes'], ['retry', 'skeleton'], ['reopen', 'build'], ['next'], ['submit', 'chatgpt-send.tree', 'tree.png'], ['submit', 'measure.tree', '{"regions":[]}'], ['sheet', 'grid.tree'], ['status']];
        for (const args of verbs) {
            const { code, err } = await run(args, { env });
            assert.equal(code, 3, `${args[0]} must exit 3 with the server down`);
            assert.match(err, /cannot reach/);
        }
        assert.equal(responses().length, 0);
    });
});

describe('seller refusals (2): one message each, no request changes', () => {
    const cases = [
        { name: '403 kit_not_entitled', verb: ['status'], answer: { status: 403, json: { error: 'kit_not_entitled', message: 'This account may not use the design kit' } }, say: /ZP Personalize licence is not active, or the account is blocked/ },
        { name: '409 design_id_taken', verb: ['brief', 'brief.json'], answer: { status: 409, json: { error: 'design_id_taken', message: 'This design id belongs to another account', design: DESIGN } }, say: /belongs to another account\. Ask the seller for another id/ },
        { name: '402 seller_allowance', verb: ['brief', 'brief.json'], answer: { status: 402, json: { error: 'seller_allowance', message: 'The seller allowance of designs is used' } }, say: /allowance of new designs for this month \(UTC\) is used/ },
        { name: '400 invalid_request', verb: ['status'], answer: { status: 400, json: { error: 'invalid_request', message: 'Bad Request' } }, say: /refused the form of the request/ },
        { name: '429 rate_limited (body)', verb: ['status'], answer: { status: 429, json: { error: 'rate_limited', message: 'Too many attempts', retryAfter: 840 } }, say: /Wait at least 840 seconds, check ZPDOCK_KIT_KEY/ },
        { name: '429 rate_limited (header only)', verb: ['status'], answer: { status: 429, headers: { 'retry-after': '120' }, json: { error: 'rate_limited', message: 'Too many attempts' } }, say: /Wait at least 120 seconds/ },
    ];
    for (const { name, verb, answer, say } of cases) {
        it(name, async () => {
            remember();
            writeBrief();
            stub.reply = () => answer;
            const { code, out } = await run(verb);
            assert.equal(code, 2);
            assert.match(out, new RegExp(`refused: ${answer.status} ${answer.json.error}`));
            assert.match(out, say);
            assert.doesNotMatch(out, /stop: tell the seller what was refused/, 'the code has its own line in place of the generic one');
            assert.equal(stub.requests.length, 1, 'the client does not retry');
        });
    }
});
