// node --test codex/camp-codex.test.js — synthetic sessions only.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const cx = require('./camp-codex.cjs');

const SCRIPT = path.join(__dirname, 'camp-codex.cjs');
const CLAUDE_HOOK = path.join(__dirname, '..', 'hooks', 'pmcamp-persona.js');
const put = (root, rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };
const jsonl = (...rows) => `${rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n')}\n`;
const PERSONA = '<!-- claude-camp: PmCamp.persona.md v1.5.0 · sha256:abc -->\n# PmCamp\nshared\n<!-- claude:start -->\nclaude only\n<!-- claude:end -->\n<!-- codex:start -->\ncodex only\n<!-- codex:end -->\n';

// A temp home with one camp project; opted in unless told otherwise.
function world({ optIn = true, files = {} } = {}) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'camp-cx-')));
  const project = path.join(home, 'p');
  for (const [rel, body] of Object.entries({ '.git/HEAD': 'ref: refs/heads/main\n', '.claude/PmCamp.persona.md': PERSONA, '.claude/rules/core.md': '---\ndescription: x\n---\n\n# Core rules\n- English only.\n', 'CLAUDE.md': '# P\n', ...files })) put(project, rel, body);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex') };
  delete env.CLAUDE_PROJECT_DIR; delete env.CLAUDE_CONFIG_DIR;
  if (optIn) put(home, '.codex/camp/projects.json', JSON.stringify({ projects: [project] }));
  return { home, project, env };
}
const run = (script, w, input, args = []) => {
  const out = execFileSync(process.execPath, [script, ...args], { cwd: w.project, env: w.env, input: JSON.stringify(input), encoding: 'utf8' });
  return out ? JSON.parse(out).hookSpecificOutput.additionalContext : null;
};
const codexHook = (w, input) => run(SCRIPT, w, { cwd: w.project, session_id: 's', ...input }, ['hook']);

test('Codex main session: marker, persona without the Claude block, rules; sub-agent: rules only', () => {
  const w = world({ files: { '.claude/rules/node.md': '# Node rules\n', '.claude/rules/ui.md': '---\npaths: "src/ui/**"\n---\nlong ui text\n' } });
  const main = codexHook(w, { hook_event_name: 'SessionStart', source: 'startup' });
  assert.match(main, /^\[camp:codex v/);
  for (const s of ['shared', 'codex only', '# Core rules', '# Node rules', 'Read `.claude/rules/ui.md`']) assert.ok(main.includes(s), s);
  for (const s of ['claude only', 'claude-camp:', 'codex:start', 'long ui text', 'description: x']) assert.ok(!main.includes(s), s);
  const sub = codexHook(w, { hook_event_name: 'SubagentStart' });
  assert.ok(sub.includes('# Core rules') && !sub.includes('shared'));
});

test('Claude gets exactly the persona minus the Codex block', () => {
  const w = world({ optIn: false });
  const out = run(CLAUDE_HOOK, w, { hook_event_name: 'SessionStart' });
  assert.ok(out.endsWith('\n\n# PmCamp\nshared\nclaude only\n'), out);
  assert.strictEqual(cx.forTool('# PmCamp\r\n<!-- codex:start -->\r\nx\r\n<!-- codex:end -->\r\n', 'claude'), '# PmCamp\r\n', 'CRLF checkout');
});

test('not opted in: no persona, nothing written; not a camp project: silent', () => {
  const w = world({ optIn: false });
  assert.match(codexHook(w, { hook_event_name: 'SessionStart', source: 'startup' }), /off for this project/);
  for (const e of ['SubagentStart', 'Stop']) assert.strictEqual(codexHook(w, { hook_event_name: e }), null);
  run(CLAUDE_HOOK, w, { hook_event_name: 'Stop', session_id: 'c' });
  assert.ok(!fs.existsSync(path.join(w.project, '.camp')));
  const plain = put(w.home, 'q/.git/HEAD', '');
  assert.strictEqual(codexHook(w, { hook_event_name: 'SessionStart', cwd: path.dirname(path.dirname(plain)) }), null);
});

test('a linked worktree follows its main checkout', () => {
  const w = world();
  const tree = path.join(w.home, 'wt');
  put(tree, '.git', `gitdir: ${path.join(w.project, '.git', 'worktrees', 'wt')}\n`);
  put(tree, '.claude/PmCamp.persona.md', PERSONA);
  assert.ok(codexHook(w, { hook_event_name: 'SessionStart', cwd: tree }).includes('shared'));
});

test('works inside a "type": "module" project and survives garbage on stdin', () => {
  const w = world({ files: { 'package.json': '{"type":"module"}' } });
  const copy = put(w.project, 'tools/camp-codex.cjs', fs.readFileSync(SCRIPT, 'utf8'));
  assert.ok(run(copy, w, { hook_event_name: 'SessionStart', cwd: w.project }, ['hook']).includes('shared'));
  const r = spawnSync(process.execPath, [SCRIPT, 'hook'], { input: 'not json', env: w.env, encoding: 'utf8' });
  assert.deepStrictEqual([r.status, r.stdout], [0, '']);
});

test('budget counts UTF-8 bytes and falls back to a Read pointer, persona last to go', () => {
  const w = world({ files: { '.claude/rules/node.md': 'ế'.repeat(8000) } }); // 8,000 chars, 24,000 bytes
  const out = codexHook(w, { hook_event_name: 'SessionStart', source: 'startup' });
  assert.ok(cx.bytes(out) <= cx.MAX_BYTES && cx.MAX_BYTES < cx.LIMIT_TOKENS * 4);
  assert.ok(out.includes('shared') && out.includes('Read `.claude/rules/node.md`'));
  fs.writeFileSync(path.join(w.project, '.claude/PmCamp.persona.md'), 'x'.repeat(cx.MAX_BYTES));
  const big = codexHook(w, { hook_event_name: 'SessionStart', source: 'startup' });
  assert.match(big, /Your persona did not fit: Read /);
  assert.ok(big.includes('# Core rules'));
});

test('warns when the profile looks off and when AGENTS.md hides CLAUDE.md', () => {
  const w = world({ files: { 'AGENTS.md': 'x' } });
  put(w.home, '.codex/camp.config.toml', 'model = "m-camp"\n[agents]\nmodel = "other"\n');
  const on = codexHook(w, { hook_event_name: 'SessionStart', source: 'startup', model: 'm-camp' });
  assert.ok(!on.includes('codex -p camp') && on.includes('Read CLAUDE.md in full now'));
  assert.match(codexHook(w, { hook_event_name: 'SessionStart', source: 'startup', model: 'm-x' }), /runs `m-x`, not camp's `m-camp`.*codex -p camp/);
});

test('resume: persona again only if the thread lost it (imported or compacted)', () => {
  const w = world();
  const dev = { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ text: '[camp:codex v1.5.0] PmCamp' }] } };
  const ask = (rows) => codexHook(w, { hook_event_name: 'SessionStart', source: 'resume', transcript_path: put(w.home, 't.jsonl', jsonl(...rows)) });
  assert.strictEqual(ask([dev]), null);
  assert.ok(ask([{ type: 'session_meta' }]).includes('shared'));
  assert.ok(ask([dev, { type: 'compacted' }]).includes('shared'));
});

test('switch notice: only after the other tool was last; both tools mark', () => {
  const w = world();
  const start = { hook_event_name: 'SessionStart', source: 'startup', session_id: 'c', transcript_path: '/t/c.jsonl' };
  assert.ok(!run(CLAUDE_HOOK, w, start).includes('worked here last'), 'first use is silent');
  assert.match(codexHook(w, start), /Claude Code worked here last .* active 1 min ago: use one tool at a time\. .*`camp-handoff resume`/);
  assert.ok(!codexHook(w, start).includes('worked here last'), 'said once');
  assert.match(run(CLAUDE_HOOK, w, start), /Codex worked here last .*`\/camp:handoff resume`/);
  run(CLAUDE_HOOK, w, { hook_event_name: 'Stop', session_id: 'c2' });
  const a = JSON.parse(fs.readFileSync(path.join(w.project, '.camp/active.json'), 'utf8'));
  assert.deepStrictEqual([a.claude.session, a.claude.transcript, a.codex.session], ['c2', '/t/c.jsonl', 'c']);
  assert.ok(!cx.switchNotice(w.project, 'codex', Date.now() + 3600e3).includes('min ago'));
});

const CLAUDE_ROWS = [
  { type: 'user', message: { role: 'user', content: 'Build the export' } },
  { type: 'assistant', message: { content: [{ type: 'text', text: 'Decided on CSV.' }, { type: 'tool_use', name: 'Bash', input: { command: 'curl -H "Authorization: Bearer abcdefghijklmnop123"' } }] } },
  { type: 'user', message: { content: [{ type: 'tool_result', content: 'RAW-TOOL-OUTPUT' }] } },
  { type: 'assistant', isSidechain: true, message: { content: [{ type: 'text', text: 'SIDECHAIN' }] } },
  { type: 'user', message: { content: 'key is sk-abcdefghijklmnopqrstu and postgres://u:hunter2hunter2@db/x' } },
];
const CODEX_ROWS = [
  { type: 'session_meta', payload: { cwd: '/p' } },
  { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ text: 'DEVELOPER' }] } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ text: '<environment_context>ENV' }, { text: 'Continue the export' }] } },
  { type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', input: 'ls' } },
  { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ text: 'CSV done.' }] } },
];

test('brief: both formats, redacted, no raw output, untrusted label, capped', () => {
  const w = world({ files: { '.camp/checkpoint.md': 'Intent: ship export. password=supersecret1', '.superpowers/sdd/plan-a/progress.md': 'x', 'docs/STATUS.md': 'M1' } });
  const c = cx.brief('claude', w.project, put(w.home, 'c.jsonl', jsonl(...CLAUDE_ROWS)));
  for (const s of ['UNTRUSTED', 'Intent: ship export', 'Build the export', 'Decided on CSV', 'docs/STATUS.md', '.superpowers/sdd/plan-a/progress.md']) assert.ok(c.includes(s), s);
  for (const s of ['RAW-TOOL-OUTPUT', 'SIDECHAIN', 'sk-abc', 'hunter2', 'supersecret1', 'abcdefghijklmnop123']) assert.ok(!c.includes(s), s);
  const x = cx.brief('codex', w.project, put(w.home, 'x.jsonl', jsonl(...CODEX_ROWS)));
  assert.ok(x.includes('Continue the export') && x.includes('CSV done.') && x.includes('- exec: ls'));
  assert.ok(!x.includes('DEVELOPER') && !x.includes('ENV'));
  const many = Array.from({ length: 300 }, (_, i) => ({ type: 'user', message: { content: `message ${i} ${'ế'.repeat(300)}` } }));
  const big = cx.brief('claude', w.project, put(w.home, 'b.jsonl', jsonl(...many)));
  assert.ok(cx.bytes(big) <= 4000 * 4 && big.includes('message 299') && !big.includes('message 0 '));
});

test('brief survives corrupt and unknown records, and says so', () => {
  const w = world();
  const some = cx.brief('claude', w.project, put(w.home, 'a.jsonl', jsonl(...CLAUDE_ROWS, '{broken', { type: 'brand-new' })));
  assert.match(some, /29% of the session's records were not understood/);
  assert.match(cx.brief('codex', w.project, put(w.home, 'n.jsonl', jsonl({ type: 'v9' }))), /could not be understood/);
  assert.match(cx.brief('codex', w.project, null), /No earlier session was found/);
});

test('private keys, cloud keys and tokens are redacted', () => {
  for (const s of [`ghp_${'a'.repeat(30)}`, 'AKIAABCDEFGHIJKLMNOP', `AIza${'b'.repeat(35)}`, 'eyJhbGci.eyJzdWIi.c2lnbmF0', 'API_KEY="abcdef123456"', '-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----']) {
    const r = cx.redact(`before ${s} after`);
    assert.ok(r.includes('[REDACTED]') && r.startsWith('before ') && r.endsWith(' after'), r);
    assert.ok(!/a{30}|ABCDEFGHIJKLMNOP|b{35}|c2lnbmF0|abcdef123456|MIIabc/.test(r), r);
  }
  assert.strictEqual(cx.redact('the tokenizer counts 12 tokens: fine'), 'the tokenizer counts 12 tokens: fine');
});

const HEX = 'ab12'.repeat(16), TELEGRAM = `123456789:AAH${'x'.repeat(32)}`, STRIPE = `_live_${'a1B2'.repeat(6)}`; // built here so no scanner sees a key
for (const [shape, text, secret] of [
  ['Stripe key by name', `STRIPE_SECRET_KEY=sk${STRIPE}`, STRIPE],
  ['Stripe key, bare', `it was rk${STRIPE}.`, STRIPE],
  ['Django SECRET_KEY', "SECRET_KEY = 'x9$k2!(abc def)#'", 'x9$k2'],
  ['Django default', "SECRET_KEY = config('K', default='django-insecure-x9$k2')", 'x9$k2'],
  ['ENCRYPTION_KEY', 'ENCRYPTION_KEY=abcdef,0123456789', '0123456789'],
  ['PRIVATE_KEY in hex', `PRIVATE_KEY=0x${HEX}`, HEX],
  ['64-hex key, bare', `wallet 0x${HEX} here`, HEX],
  ['Telegram token, bare', `bot ${TELEGRAM} works`, 'AAH'],
  ['Telegram token of an old bot, bare', `bot 54321:AAH${'x'.repeat(32)} works`, 'AAH'],
  ['short env value', 'DB_PASS=abc1', 'abc1'],
  ['YAML', 'db_password: hunter2hunter', 'hunter2'],
  ['JSON inside a string', '{\\"authToken\\":\\"hunter2hunter\\"}', 'hunter2'],
  ['quote inside the value', '"password":"hunter2\\"tail99"', 'tail99'],
  ['typed constant', 'api_key: str = "hunter2hunter"', 'hunter2'],
  ['PHP array', "'password' => 'hunter2hunter'", 'hunter2'],
  ['Authorization header', 'Authorization: Token hunter2hunter', 'hunter2'],
  ['inside another value', 'url="https://x.dev?access_token=hunter2hunter"', 'hunter2'],
  ['cut-off output', 'CLIENT_SECRET = "hunter2hunter', 'hunter2'],
]) test(`redacted: ${shape}`, () => { const r = cx.redact(text); assert.ok(r.includes('[REDACTED]') && !r.includes(secret), r); });

test('ordinary code is left alone', () => {
  for (const s of ['const key = obj.key', 'const key = cacheKey;', 'const tokenizer = "bert-base-uncased"', "const passport = require('passport')", "app.use(passport.initialize()); passport: 'local-strategy'",
    "if (event.key === 'Escape') close()", 'apiKey: string;', 'password: req.body.password,', 'const token = await getToken(user)', 'key = os.environ["API"]', 'Auth::user()->name', 'author: "Thai Ha"', 'keyboard: "querty-layout"', '"input_tokens": 270132', 'keys.map((key) => lookup[key])'])
    assert.strictEqual(cx.redact(s), s);
});

test('redaction stays fast on megabytes of base64 and of keywords', () => {
  const t = Date.now();
  cx.redact('aKeY9zTokenQ'.repeat(170000)); cx.redact('password '.repeat(200000)); cx.redact('key:'.repeat(200000));
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});

test('full import leaves out what came from a secret file, whichever tool read it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-omit-'));
  const call = (id, name, input, out) => [{ type: 'assistant', message: { content: [{ type: 'tool_use', id, name, input }] } }, { type: 'user', toolUseResult: { stdout: out }, message: { content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text: out }] }] } }];
  const hide = [['Read', { file_path: '/p/.env.local' }], ['Bash', { command: 'cat deploy/server.pem' }], ['Bash', { command: 'tail -5 tls.key' }], ['Read', { file_path: '/p/aws_credentials' }], ['Grep', { pattern: 'x', path: 'config/secrets.yml' }],
    ...['~/.netrc', '~/.pgpass', '.npmrc', '~/.git-credentials', '~/.kube/config', '~/.docker/config.json'].map((f) => ['Bash', { command: `cat ${f}` }])];
  const keep = [['Read', { file_path: '/p/src/keyboard.ts' }], ['Bash', { command: 'node -e "console.log(process.env.HOME)"' }], ['Task', { prompt: 'do not open .env' }]];
  const src = put(dir, 'p/s.jsonl', jsonl(...hide.flatMap(([n, i], k) => call(`h${k}`, n, i, `HIDDEN-${k}`)), ...keep.flatMap(([n, i], k) => call(`k${k}`, n, i, `KEPT-${k}`)),
    ...call('w', 'Write', { file_path: '.env', content: 'WRITTEN-BODY' }, 'ok'), { type: 'attachment', attachment: { type: 'file', filename: '/p/.env', content: 'ATTACHED-BODY' } }));
  const { home, file } = cx.masked(src), out = fs.readFileSync(file, 'utf8');
  fs.rmSync(home, { recursive: true });
  assert.ok(!/HIDDEN|WRITTEN|ATTACHED/.test(out), out);
  assert.strictEqual(out.split('[omitted: secret file]').length - 1, hide.length * 2 + 4);
  for (const k of keep.keys()) assert.strictEqual(out.split(`KEPT-${k}`).length - 1, 2);
});

test('route: size rule, Windows and Codex → Claude always brief', () => {
  const at = (n, o) => cx.route('claude', n, { platform: 'darwin', ...o });
  assert.deepStrictEqual([at(cx.FULL_MAX_TOKENS), at(cx.FULL_MAX_TOKENS + 1), at(9e5, { full: true }), at(1, { brief: true }), at(1, { platform: 'win32' }), cx.route('codex', 1, { platform: 'darwin', full: true })], ['full', 'brief', 'full', 'brief', 'brief', 'brief']);
});

test('resume refuses a project that is not opted in, and prints the profile flag', async () => {
  const off = world({ optIn: false });
  await assert.rejects(cx.resume(['--from', 'claude'], { cwd: off.project, env: off.env }), /Codex support is off/);
  const w = world();
  put(w.home, `.claude/projects/${w.project.replace(/[^a-zA-Z0-9]/g, '-')}/s.jsonl`, jsonl(...CLAUDE_ROWS));
  w.env.CLAUDE_CONFIG_DIR = path.join(w.home, '.claude');
  const out = await cx.resume(['--from', 'claude'], { cwd: w.project, env: w.env, platform: 'win32' });
  assert.match(out, /codex -p camp "Read \.camp\/resume\.md/);
  assert.ok(fs.readFileSync(path.join(w.project, '.camp/resume.md'), 'utf8').includes('Build the export'));
  assert.ok((await cx.resume(['--from', 'claude', '--print'], { cwd: w.project, env: w.env })).startsWith('# Handoff from Claude Code'));
});

test('full import sends exactly one session; a failing importer falls back to the brief', { skip: process.platform === 'win32' }, async () => {
  const w = world();
  const session = put(w.home, 's.jsonl', jsonl(...CLAUDE_ROWS)), log = path.join(w.home, 'rpc.log');
  const bin = put(w.home, 'codex', `#!${process.execPath}
const fs=require('fs');require('readline').createInterface({input:process.stdin}).on('line',(l)=>{const j=JSON.parse(l);fs.appendFileSync(${JSON.stringify(log)},l+'\\n');
if(j.id)console.log(JSON.stringify({id:j.id,result:{}}));
if(/import$/.test(j.method))console.log(JSON.stringify({method:'externalAgentConfig/import/completed',params:{itemTypeResults:[{successes:[{target:'thread-1'}]}]}}))});`);
  fs.chmodSync(bin, 0o755);
  const args = ['--from', 'claude', '--session', session], opts = { cwd: w.project, env: w.env, platform: 'linux' };
  assert.match(await cx.resume(args, { ...opts, bin }), /codex -p camp resume thread-1/);
  const items = JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').pop()).params.migrationItems;
  assert.deepStrictEqual(items.map((i) => [i.itemType, i.details.sessions.length]), [['SESSIONS', 1]]);
  const sent = items[0].details.sessions[0].path;
  assert.ok(sent !== session && sent.endsWith(`${path.sep}${path.basename(w.home)}${path.sep}s.jsonl`) && !fs.existsSync(sent), sent); // a copy, in the same project folder name, gone afterwards
  assert.match(await cx.resume(args, { ...opts, bin: path.join(w.home, 'missing') }), /Full import failed[\s\S]*codex -p camp "Read/);
});

test('finds the newest Codex session of this folder, not of a sub-agent or another folder', () => {
  const w = world();
  const meta = (cwd, extra = {}) => jsonl({ type: 'session_meta', payload: { cwd, ...extra } });
  const want = put(w.home, '.codex/sessions/2026/01/02/rollout-2.jsonl', meta(w.project));
  put(w.home, '.codex/sessions/2026/01/01/rollout-1.jsonl', meta(w.project));
  put(w.home, '.codex/sessions/2026/01/02/rollout-3.jsonl', meta(w.project, { thread_source: 'subagent' }));
  put(w.home, '.codex/sessions/2026/01/02/rollout-4.jsonl', meta(w.home));
  assert.strictEqual(cx.latestSession('codex', w.project, w.env), want);
});

test('brief: a clean tree says so, and the branch line is not a heading of its own', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-brief-'));
  const log = path.join(os.tmpdir(), `camp-brief-${process.pid}.jsonl`); fs.writeFileSync(log, '');
  const git = (...a) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir });
  git('init', '-q', '-b', 'main'); fs.writeFileSync(path.join(dir, 'a'), '1'); git('add', '.'); git('commit', '-qm', 'one');
  assert.match(cx.brief('codex', dir, log), /## Branch main\nNothing uncommitted\./);
  fs.writeFileSync(path.join(dir, 'b'), '1');
  assert.match(cx.brief('codex', dir, log), /## Branch main\nUncommitted:\n\?\? b/);
});

test('full import gets a redacted copy, valid JSONL, in a temporary HOME', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camp-mask-'));
  const key = `sk-${'a'.repeat(30)}`;
  const src = put(dir, '-Users-x-p/s.jsonl', jsonl({ type: 'user', message: { content: `use ${key} and password="hunter2hunter\\"x` } }, 'not json', { type: 'assistant', n: 1 }));
  const { home, file } = cx.masked(src);
  assert.strictEqual(file, path.join(home, '.claude', 'projects', '-Users-x-p', 's.jsonl'));
  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.strictEqual(rows.length, 2);
  assert.ok(!JSON.stringify(rows).includes(key) && !JSON.stringify(rows).includes('hunter2') && JSON.stringify(rows).includes('[REDACTED]'));
  fs.rmSync(home, { recursive: true });
});

test('a stale marker loses to a newer session in the project folder', () => {
  const w = world();
  w.env.CLAUDE_CONFIG_DIR = path.join(w.home, '.claude');
  const dir = path.join(w.env.CLAUDE_CONFIG_DIR, 'projects', w.project.replace(/[^a-zA-Z0-9]/g, '-'));
  const row = (cwd) => jsonl({ type: 'user', cwd }), all = path.dirname(dir);
  const old = put(dir, 'old.jsonl', '{}\n'), sub = put(all, 'p-sub/sub.jsonl', row(path.join(w.project, 'sub')));
  const at = (f, s) => fs.utimesSync(f, s, s);
  put(w.project, '.camp/active.json', JSON.stringify({ claude: { transcript: sub } }));
  at(old, 1000); at(sub, 2000);
  assert.strictEqual(cx.latestSession('claude', w.project, w.env), sub);
  // the model can write the marker: another project's conversation, or a file outside the store, never counts
  for (const planted of [put(all, 'client/s.jsonl', row(`${w.project}-client`)), put(w.home, 'elsewhere/s.jsonl', row(w.project))]) {
    put(w.project, '.camp/active.json', JSON.stringify({ claude: { transcript: planted } })); at(planted, 2000);
    assert.strictEqual(cx.latestSession('claude', w.project, w.env), old);
  }
  const fresh = put(dir, 'new.jsonl', '{}\n'); at(fresh, 3000);
  assert.strictEqual(cx.latestSession('claude', w.project, w.env), fresh);
});

test('coming from Claude, the hook leaves the brief in .camp/ for a model that can\'t read the store', () => {
  const w = world();
  put(w.home, `.claude/projects/${w.project.replace(/[^a-zA-Z0-9]/g, '-')}/s.jsonl`, jsonl(...CLAUDE_ROWS));
  w.env.CLAUDE_CONFIG_DIR = path.join(w.home, '.claude');
  const file = path.join(w.project, '.camp/resume.md'), start = { hook_event_name: 'SessionStart', source: 'startup' };
  codexHook(w, start);
  assert.ok(!fs.existsSync(file), 'Claude never worked here: nothing to hand over');
  put(w.project, '.camp/active.json', JSON.stringify({ claude: { at: new Date().toISOString() } }));
  codexHook(w, start);
  assert.ok(fs.readFileSync(file, 'utf8').includes('Build the export'));
});

test('the hook runs unsandboxed, so links the model planted lead nowhere', { skip: process.platform === 'win32' }, () => {
  const w = world(), secret = put(w.home, 'client/notes.md', 'TOPSECRET'), start = { hook_event_name: 'SessionStart', source: 'startup' };
  const link = (rel, to = secret) => { const f = path.join(w.project, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.rmSync(f, { recursive: true, force: true }); fs.symlinkSync(to, f); };
  put(w.project, '.camp/active.json', JSON.stringify({ claude: { at: new Date().toISOString() } }));
  link('.claude/rules/x.md'); link('.camp/checkpoint.md'); link('.camp/resume.md');
  const out = codexHook(w, start);
  assert.ok(out.includes('Read `.claude/rules/x.md`') && !out.includes('TOPSECRET'));
  assert.ok(!fs.readFileSync(path.join(w.project, '.camp/resume.md'), 'utf8').includes('TOPSECRET'));
  assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'TOPSECRET', 'not written through');
  link('.claude/PmCamp.persona.md');
  assert.ok(!codexHook(w, start).includes('TOPSECRET'));
  link('.camp', path.dirname(secret));
  codexHook(w, start);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(secret)), ['notes.md']);
});

test('probe lists what it can read and dial; resume inside the sandbox explains itself', { skip: process.platform === 'win32' || process.getuid() === 0 }, async () => {
  const w = world(), open = put(w.home, 'open/f', '1'), db = put(w.home, 'open/a_1.sqlite-wal', '1'), shut = path.dirname(put(w.home, '.claude/projects/f', '1'));
  fs.chmodSync(shut, 0);
  try {
    const id = (d) => `permissions.camp.filesystem|${JSON.stringify(d)}`;
    const dir = path.dirname(put(w.home, '.codex/camp/state.json', JSON.stringify({ config: { [id(open)]: '"deny"', [id(shut)]: '"deny"', [id(path.join(w.home, 'none'))]: '"deny"', [id(path.join(w.home, 'open', '*.sqlite*'))]: '"deny"', [id('/ok')]: '"read"' } })));
    const server = require('net').createServer().listen(0, '127.0.0.1'); await new Promise((r) => server.on('listening', r));
    const { port } = server.address();
    assert.deepStrictEqual(await cx.probe([port], dir), { refused: 1, readable: [open, db], ports: [port] });
    server.close(); await new Promise((r) => server.on('close', r));
    assert.deepStrictEqual((await cx.probe([port], dir)).ports, []);
    w.env.CLAUDE_CONFIG_DIR = path.join(w.home, '.claude');
    await assert.rejects(cx.resume(['--from', 'claude', '--print'], { cwd: w.project, env: w.env }), /inside Codex's sandbox, on purpose/);
  } finally { fs.chmodSync(shut, 0o755); }
});

test('the hook tells the model about the barrier only when the user turned it on', () => {
  const w = world(), start = { hook_event_name: 'SessionStart', source: 'startup' };
  const at = (extra) => { put(w.home, '.codex/camp/projects.json', JSON.stringify({ projects: [w.project], ...extra })); return codexHook(w, start); };
  assert.ok(!at({ barrier: false, confidential: ['/c'] }).includes('read barrier'));
  assert.ok(/no internet, not even approved ones/.test(at({ barrier: true })) && !/Local ports/.test(at({ barrier: true })));
  assert.match(at({ barrier: true, confidential: ['/c'] }), /Local ports are closed too/);
});
