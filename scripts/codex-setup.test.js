// node --test scripts/codex-setup.test.js — everything happens in a temp home; Codex itself is never started.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const setup = require('./codex-setup');
const cx = require('../codex/camp-codex.cjs');

const put = (root, rel, body) => { const f = path.join(root, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, body); return f; };
const ok = () => null;
const USER = {
  'config.toml': 'model = "mine" # keep\n\n[mcp_servers.x]\ncommand = "uvx"\nargs = ["a", "b"]\nnote = """one\n\n\n\ntwo"""\n',
  'hooks.json': `${JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'theirs' }] }] } }, null, 2)}\n`,
  'AGENTS.md': '# My own rules\n\nBe nice.\n',
};
function world(files = USER) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'camp-setup-')));
  const project = path.join(home, 'p');
  put(project, '.claude/PmCamp.persona.md', '# PmCamp\n');
  execFileSync('git', ['init', '-q'], { cwd: project });
  for (const [rel, body] of Object.entries(files)) put(home, `.codex/${rel}`, body);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CAMP_AGENTS_HOME: path.join(home, '.agents') };
  const snap = () => { const o = {}; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.name === 'backups' || e.name === '.git') continue; e.isDirectory() ? walk(f) : o[path.relative(home, f).replace(/\\/g, '/')] = fs.readFileSync(f, 'utf8'); } }; walk(home); return o; };
  return { home, project, env, snap, p: setup.places(env) };
}
const install = (w, opts) => { const t = setup.installPlan(w.project, w.env, opts); if (t.plan.length) setup.apply(t, w.env, ok); return t; };
const remove = (w, opts) => { const t = setup.removePlan(w.project, w.env, opts); if (t.plan.length) setup.apply(t, w.env, ok); return t; };

test('install, then remove, gives back the exact files that were there', () => {
  for (const files of [USER, {}]) {
    const w = world(files), before = w.snap();
    install(w);
    assert.notDeepStrictEqual(w.snap(), before);
    remove(w);
    assert.deepStrictEqual(w.snap(), before);
  }
});

test('golden: what install writes next to the user\'s own entries', () => {
  const w = world();
  install(w);
  assert.strictEqual(fs.readFileSync(w.p.config, 'utf8'), `project_doc_fallback_filenames = ["CLAUDE.md"]\n${USER['config.toml']}`);
  assert.strictEqual(fs.readFileSync(w.p.profile, 'utf8'), `model = "gpt-6.3-astra"
model_reasoning_effort = "high"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[sandbox_workspace_write]
network_access = true

[features.network_proxy]
enabled = true
allow_local_binding = true

[agents]
default_subagent_model = "gpt-6.2-sol"
default_subagent_reasoning_effort = "medium"
`);
  const { hooks } = JSON.parse(fs.readFileSync(w.p.hooks, 'utf8'));
  assert.deepStrictEqual([hooks.SessionStart.length, hooks.SessionStart[0].hooks[0].command, Object.keys(hooks)], [2, 'theirs', ['SessionStart', 'SubagentStart', 'Stop']]);
  for (const h of Object.values(hooks).flatMap((g) => g.at(-1).hooks)) assert.match(h.statusMessage, /^camp: /);
  assert.ok(fs.readFileSync(w.p.agents, 'utf8').startsWith('# My own rules\n\nBe nice.\n\n<!-- claude-camp:start -->\n'));
  const skill = fs.readFileSync(w.p.skill, 'utf8');
  assert.match(skill, /^---\n# claude-camp: camp-handoff v[\d.]+ · sha256:\w+\nname: camp-handoff\n/);
  assert.ok(!skill.includes('CLAUDE_PLUGIN_ROOT') && !skill.includes('disable-model-invocation') && skill.includes('/.codex/camp/camp-codex.cjs"'));
  for (const bad of ['danger-full-access', 'dangerously', 'yolo']) assert.ok(!JSON.stringify(w.snap()).toLowerCase().includes(bad), bad);
});

test('zero repo changes: git status stays clean, .camp/ excluded through info/exclude, once', () => {
  const w = world();
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '.'], { cwd: w.project });
  const status = () => execFileSync('git', ['status', '--short'], { cwd: w.project, encoding: 'utf8' });
  const before = status();
  install(w); install(w);
  put(w.project, '.camp/active.json', '{}');
  assert.strictEqual(status(), before);
  assert.strictEqual(fs.readFileSync(path.join(w.project, '.git/info/exclude'), 'utf8').match(/^\.camp\/$/gm).length, 1);
});

test('second install changes nothing, so the hook approval survives', () => {
  const w = world();
  install(w);
  assert.deepStrictEqual(setup.installPlan(w.project, w.env).plan, []);
  // another tool registers after camp: camp's entries must not move
  const doc = JSON.parse(fs.readFileSync(w.p.hooks, 'utf8'));
  doc.hooks.SessionStart.push({ hooks: [{ type: 'command', command: 'later' }] });
  fs.writeFileSync(w.p.hooks, `${JSON.stringify(doc, null, 2)}\n`);
  assert.deepStrictEqual(setup.installPlan(w.project, w.env).plan, []);
});

test('what Codex or the user added to the profile survives update and removal', () => {
  const w = world();
  install(w);
  const trust = '\n[projects."/x"]\ntrust_level = "trusted"\n\n[hooks.state."/h:stop:0:0"]\ntrusted_hash = "sha256:1"\n';
  fs.writeFileSync(w.p.profile, fs.readFileSync(w.p.profile, 'utf8').replace('"high"', '"low"') + trust);
  const t = install(w);
  assert.ok(t.notes.some((n) => /kept your model_reasoning_effort = "low"/.test(n)));
  assert.ok(remove(w).notes.some((n) => /still holds entries camp didn't write/.test(n)));
  assert.strictEqual(fs.readFileSync(w.p.profile, 'utf8'), `model_reasoning_effort = "low"\n${trust}`);
});

test('claude-mem search is turned off in the profile only, and status says when it is not', async () => {
  const mem = '[plugins."claude-mem@claude-mem-local"]\nenabled = true\n';
  const w = world({ 'config.toml': mem }), table = 'plugins."claude-mem@claude-mem-local".mcp_servers.mcp-search';
  install(w);
  assert.strictEqual(setup.locate(fs.readFileSync(w.p.profile, 'utf8'), table, 'enabled').value, 'false');
  assert.ok(fs.readFileSync(w.p.config, 'utf8').endsWith(mem));
  const status = () => setup.status(w.project, w.env, { list: async () => [] });
  assert.match(await status(), /✅ claude-mem search \(all projects\) is off/);
  fs.writeFileSync(w.p.profile, setup.tomlDelete(fs.readFileSync(w.p.profile, 'utf8'), table, 'enabled')); // claude-mem added after camp looks the same
  assert.match(await status(), /⚠️ claude-mem search can read every project/);
  install(w); remove(w);
  assert.ok(!fs.existsSync(w.p.profile));
});

test('a script edited after install is flagged, never overwritten or deleted without --force', async () => {
  const w = world();
  install(w);
  fs.appendFileSync(w.p.script, '// my change\n');
  assert.ok(install(w).notes.some((n) => /local edits — kept/.test(n)));
  assert.match(await setup.status(w.project, w.env, { list: async () => [] }), /camp-codex\.cjs: CHANGED since camp wrote it/);
  remove(w);
  assert.ok(fs.existsSync(w.p.script));
  install(w, { force: true });
  assert.strictEqual(setup.copyState(...setup.shipped(w.p).copies[0]), 'current');
});

test('a failing check puts everything back', () => {
  const w = world(), before = w.snap();
  assert.throws(() => setup.apply(setup.installPlan(w.project, w.env), w.env, () => 'bad key'), /rejects the new configuration: bad key[\s\S]*put back/);
  assert.deepStrictEqual(w.snap(), before);
  const backup = fs.readdirSync(path.join(w.home, '.codex/backups')).flatMap((d) => fs.readdirSync(path.join(w.home, '.codex/backups', d)).map((f) => f.replace(/^\d+-/, '')));
  for (const f of Object.keys(USER)) assert.ok(backup.includes(f), f);
});

test('broken hooks.json: refuses before writing anything', () => {
  const w = world({ 'hooks.json': '{ nope' }), before = w.snap();
  assert.throws(() => setup.installPlan(w.project, w.env));
  assert.deepStrictEqual(w.snap(), before);
});

test('existing fallback list is the user\'s: a note, no edit', () => {
  const w = world({ 'config.toml': 'project_doc_fallback_filenames = ["TEAM.md"]\n' });
  assert.ok(install(w).notes.some((n) => /already sets project_doc_fallback_filenames/.test(n)));
  assert.strictEqual(fs.readFileSync(w.p.config, 'utf8'), 'project_doc_fallback_filenames = ["TEAM.md"]\n');
});

test('status reads the approval from Codex, and spots a profile-only approval', async () => {
  const w = world();
  install(w);
  const hook = (event, trustStatus) => ({ key: `${w.p.hooks}:${event}:0:0`, eventName: event, source: 'user', command: `node "${w.p.script}" hook`, currentHash: 'sha256:9', trustStatus });
  const ask = (s) => setup.status(w.project, w.env, { list: async () => ['sessionStart', 'subagentStart', 'stop'].map((e) => hook(e, s)) });
  assert.match(await ask('trusted'), /✅ SessionStart hook: approved\n/);
  assert.match(await ask('untrusted'), /⚠️ SessionStart hook: NOT APPROVED/);
  fs.appendFileSync(w.p.profile, `\n[hooks.state.${JSON.stringify(hook('stop').key)}]\ntrusted_hash = "sha256:9"\n`);
  assert.match(await ask('untrusted'), /✅ Stop hook: approved, but only with `-p camp`/);
  assert.match(await ask('trusted'), /⚠️ the hook has never run here/);
  cx.markActive(w.project, 'codex', { session_id: 's' }, '1.5.0');
  assert.match(await ask('trusted'), /✅ hook last ran here .* \(v1\.5\.0\)/);
});

test('decline and per-project removal leave the repo and the other projects alone', async () => {
  const w = world({});
  await setup.main(['decline'], { project: w.project, env: w.env });
  assert.deepStrictEqual(cx.registry(w.env), { projects: [], declined: [w.project] });
  assert.ok(!cx.optedIn(w.project, w.env));
  install(w);
  assert.deepStrictEqual(cx.registry(w.env), { projects: [w.project], declined: [] });
  remove(w, { projectOnly: true });
  assert.ok(!cx.optedIn(w.project, w.env) && fs.existsSync(w.p.script));
});

test('TOML edits keep comments, other tables and look-alike keys', () => {
  const t = '# top\n[a]\nmodel = "x" # why\n\n[a.b]\nk = 1\n';
  assert.strictEqual(setup.tomlSet(t, '', 'model', '"m"'), '# top\nmodel = "m"\n\n[a]\nmodel = "x" # why\n\n[a.b]\nk = 1\n'.replace('# top\nmodel = "m"', 'model = "m"\n# top'));
  assert.strictEqual(setup.locate(t, 'a', 'model').value, '"x"');
  assert.strictEqual(setup.locate(t, '', 'model').hit, -1);
  assert.strictEqual(setup.tomlDelete(t, 'a.b', 'k'), '# top\n[a]\nmodel = "x" # why\n');
  assert.strictEqual(setup.tomlDelete(setup.tomlSet(t, 'z', 'q', '1'), 'z', 'q'), t);
});
