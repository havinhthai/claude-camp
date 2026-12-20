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
const read = (f) => fs.readFileSync(f, 'utf8');
const sealed = () => ({ refused: 9, readable: [], ports: [] });
const deny = (d) => `${JSON.stringify(d)} = "deny"\n`;
const USER = {
  'config.toml': 'model = "mine" # keep\n\n[mcp_servers.x]\ncommand = "uvx"\nargs = ["a", "b"]\nnote = """one\n\n\n\ntwo"""\n',
  'hooks.json': `${JSON.stringify({ hooks: { SessionStart: [{ matcher: 'startup', hooks: [{ type: 'command', command: 'theirs' }] }] } }, null, 2)}\n`,
  'AGENTS.md': '# My own rules\n\nBe nice.\n',
};
function world(files = USER) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'camp-setup-')));
  const project = path.join(home, 'p');
  put(project, '.claude/PmCamp.persona.md', '# PmCamp\n');
  execFileSync('git', ['init', '-q'], { cwd: project });
  for (const [rel, body] of Object.entries(files)) put(home, `.codex/${rel}`, body);
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude'), CAMP_AGENTS_HOME: path.join(home, '.agents') };
  const snap = () => { const o = {}; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.name === 'backups' || e.name === '.git') continue; e.isDirectory() ? walk(f) : o[path.relative(home, f).replace(/\\/g, '/')] = fs.readFileSync(f, 'utf8'); } }; walk(home); return o; };
  return { home, project, env, snap, p: setup.places(env) };
}
const install = (w, opts) => { const t = setup.installPlan(w.project, w.env, opts); if (t.plan.length) setup.apply(t, w.env, ok); return t; };
const list = (w, op, ...dirs) => { if (op === 'add') dirs.forEach((d) => fs.mkdirSync(d, { recursive: true })); const t = setup.confidentialPlan(op, dirs, w.env); if (t.plan.length) setup.apply(t, w.env, ok); return t; };
const crg = () => '2.3.3';
const barrier = (w, on = true, opts = {}) => { const t = setup.barrierPlan(on, w.env, { crg, ...opts }); if (t.plan.length) setup.apply(t, w.env, ok); return t; };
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
  assert.strictEqual(read(w.p.config), `project_doc_fallback_filenames = ["CLAUDE.md"]\n${USER['config.toml']}`, 'no read barrier unless asked for');
  assert.strictEqual(fs.readFileSync(w.p.profile, 'utf8'), `model = "gpt-6.3-astra"
model_reasoning_effort = "high"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[agents]
default_subagent_model = "gpt-6.2-sol"
default_subagent_reasoning_effort = "medium"

[features.network_proxy]
enabled = true
allow_local_binding = true

[sandbox_workspace_write]
network_access = true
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
  assert.ok(!read(w.p.config).includes('mcp-search'));
  const status = () => setup.status(w.project, w.env, { list: async () => [], sandbox: sealed });
  assert.match(await status(), /✅ claude-mem search \(all projects\) is off/);
  fs.writeFileSync(w.p.profile, setup.tomlDelete(fs.readFileSync(w.p.profile, 'utf8'), table, 'enabled')); // claude-mem added after camp looks the same
  assert.match(await status(), /⚠️ claude-mem search can read every project/);
  list(w, 'add', path.join(w.home, 'client')); barrier(w); // now plain codex loses it too
  assert.strictEqual(setup.locate(read(w.p.config), table, 'enabled').value, 'false');
  assert.match(await status(), /✅ claude-mem search \(all projects\) is off in every Codex session/);
  remove(w);
  assert.ok(!fs.existsSync(w.p.profile));
  assert.strictEqual(read(w.p.config), mem);
});

test('a script edited after install is flagged, never overwritten or deleted without --force', async () => {
  const w = world();
  install(w);
  fs.appendFileSync(w.p.script, '// my change\n');
  assert.ok(install(w).notes.some((n) => /local edits — kept/.test(n)));
  assert.match(await setup.status(w.project, w.env, { list: async () => [], sandbox: sealed }), /camp-codex\.cjs: CHANGED since camp wrote it/);
  remove(w);
  assert.ok(fs.existsSync(w.p.script));
  install(w, { force: true });
  assert.strictEqual(setup.copyState(...setup.shipped(w.p).copies[0]), 'current');
});

test('camp\'s block in AGENTS.md: the user\'s edits survive every update, --force replaces them, an old text of camp\'s is updated', async () => {
  const w = world();
  install(w);
  const shipped = read(w.p.agents), mine = shipped.replace('If this project', 'Only for software work. If this project');
  const agents = async () => (await setup.status(w.project, w.env, { list: async () => [] })).split('\n').find((l) => l.includes(w.p.agents));
  assert.strictEqual(await agents(), undefined);
  fs.writeFileSync(w.p.agents, mine);
  assert.match(await agents(), /your edits/);
  assert.ok(install(w).notes.some((n) => n.includes(w.p.agents) && n.includes('--force')));
  barrier(w); list(w, 'add', path.join(w.home, 'secret')); barrier(w, false);
  assert.strictEqual(read(w.p.agents), mine, 'kept by install, barrier and confidential');
  install(w, { force: true });
  assert.strictEqual(read(w.p.agents), shipped);

  const old = '<!-- claude-camp:start -->\nOlder text.\n<!-- claude-camp:end -->\n';
  fs.writeFileSync(w.p.agents, old);
  fs.writeFileSync(w.p.state, JSON.stringify({ ...JSON.parse(read(w.p.state)), block: old.trim() }));
  install(w);
  assert.ok(!read(w.p.agents).includes('Older text.'), 'camp\'s own earlier text is not an edit');

  fs.writeFileSync(w.p.agents, mine);
  assert.ok(remove(w).notes.some((n) => n.includes(w.p.agents) && n.includes('backup')));
  assert.strictEqual(read(w.p.agents), USER['AGENTS.md']);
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
  assert.strictEqual(read(w.p.config), 'project_doc_fallback_filenames = ["TEAM.md"]\n');
});

test('status reads the approval from Codex, and spots a profile-only approval', async () => {
  const w = world();
  install(w);
  const hook = (event, trustStatus) => ({ key: `${w.p.hooks}:${event}:0:0`, eventName: event, source: 'user', command: `node "${w.p.script}" hook`, currentHash: 'sha256:9', trustStatus });
  const ask = (s) => setup.status(w.project, w.env, { list: async () => ['sessionStart', 'subagentStart', 'stop'].map((e) => hook(e, s)), sandbox: sealed });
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
  assert.deepStrictEqual(cx.registry(w.env), { projects: [], declined: [w.project], confidential: [] });
  assert.ok(!cx.optedIn(w.project, w.env));
  install(w);
  assert.deepStrictEqual(cx.registry(w.env), { projects: [w.project], declined: [], confidential: [] });
  remove(w, { projectOnly: true });
  assert.ok(!cx.optedIn(w.project, w.env) && fs.existsSync(w.p.script));
});

test('TOML edits keep comments, other tables and look-alike keys', () => {
  const t = '# top\n[a]\nmodel = "x" # why\n\n[a.b]\nk = 1\n';
  assert.strictEqual(setup.tomlSet(t, '', 'model', '"m"'), `model = "m"\n${t}`);
  assert.strictEqual(setup.locate(t, 'a', 'model').value, '"x"');
  assert.strictEqual(setup.locate(t, '', 'model').hit, -1);
  assert.strictEqual(setup.tomlDelete(t, 'a.b', 'k'), '# top\n[a]\nmodel = "x" # why\n');
  assert.strictEqual(setup.tomlDelete(setup.tomlSet(t, 'z', 'q', '1'), 'z', 'q'), t);
  const odd = '"C:\\\\a=b (c)|d"'; // a path as a key: =, regex characters, the separator
  assert.strictEqual(setup.locate(setup.tomlSet(t, 'z', odd, '"deny"'), 'z', odd).value, '"deny"');
});

test('confidential folders: denied with their worktrees, network off, opt-in ended; undone on removal', { timeout: 60000 }, () => {
  const w = world(), all = path.join(w.home, 'clients'), client = path.join(all, 'a'), tree = path.join(w.home, 'client-hotfix');
  fs.mkdirSync(client, { recursive: true });
  const git = (...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: client });
  git('init', '-q'); git('commit', '-qm', 'x', '--allow-empty'); git('worktree', 'add', '-q', tree);
  assert.ok(list(w, 'add', client).notes.some((n) => /only records your choice/.test(n)), 'before install: just the list');
  assert.deepStrictEqual([fs.existsSync(w.p.config) && read(w.p.config), cx.registry(w.env).confidential], [USER['config.toml'], [client]]);
  assert.ok(install(w).notes.some((n) => /barrier is off, so Codex CAN read/.test(n)));
  assert.ok(!read(w.p.config).includes(client));
  barrier(w);
  for (const d of [client, tree]) assert.ok(read(w.p.config).includes(deny(d)), d);
  const keys = setup.barrier(w.env, { projects: [], confidential: [all] }).map(([, k]) => k);
  for (const d of [all, tree]) assert.ok(keys.includes(JSON.stringify(d)), 'a folder of repos: their worktrees too');
  assert.ok(!/network/.test(read(w.p.profile)));
  list(w, 'remove', client);
  assert.ok(!read(w.p.config).includes('client') && read(w.p.profile).includes('allow_local_binding'));
  assert.ok(list(w, 'add', w.project).notes.some((n) => /was opted into Codex/.test(n)));
  assert.ok(!cx.optedIn(w.project, w.env));
  assert.throws(() => setup.installPlan(w.project, w.env), /on your confidential list/);
  const typed = path.join(w.home, 'P'); // same folder where letter case doesn't count
  if (fs.existsSync(typed)) assert.throws(() => setup.installPlan(typed, w.env), /on your confidential list/);
  for (const bad of [w.home, path.dirname(w.home), path.join(w.home, 'nope')]) assert.throws(() => setup.confidentialPlan('add', [bad], w.env), bad);
  assert.ok(remove(w).notes.some((n) => n.includes('takes the read barrier away') && n.includes(w.project)));
  assert.strictEqual(read(w.p.config), USER['config.toml']);
});

test('barrier on: sandbox_mode, which cancels it, leaves the profile unless the user wrote it', () => {
  for (const theirs of [false, true]) {
    const w = world();
    put(w.home, '.codex/camp.config.toml', 'sandbox_mode = "workspace-write"\n\n[sandbox_workspace_write]\nnetwork_access = true\n');
    if (!theirs) put(w.home, '.codex/camp/state.json', JSON.stringify({ version: '1.5.0', fallback: false, profile: { '|sandbox_mode': '"workspace-write"', 'sandbox_workspace_write|network_access': 'true' } }));
    const before = read(w.p.profile);
    install(w);
    if (!theirs) assert.ok(read(w.p.profile).startsWith('sandbox_mode = "workspace-write"'), before); // an update alone changes nothing here
    assert.strictEqual(barrier(w).notes.some((n) => /Your own `sandbox_mode`.*cancels/.test(n)), theirs);
    assert.strictEqual(/sandbox_mode/.test(read(w.p.profile)), theirs);
  }
});

test('the user\'s own permission profile is kept, and the note says the barrier is off', () => {
  const w = world({ 'config.toml': 'default_permissions = "mine"\n' });
  install(w);
  assert.ok(barrier(w).notes.some((n) => /kept your default_permissions = "mine", so camp's read barrier is OFF/.test(n)));
  assert.match(read(w.p.config), /^default_permissions = "mine"$/m);
});

test('status reports what the probe could reach, not what the settings say', async () => {
  const w = world();
  const ask = (sandbox) => setup.status(w.project, w.env, { list: async () => [], sandbox, crg });
  install(w);
  assert.match(await ask(() => assert.fail('nothing to prove')), /· read barrier: OFF \(you were never asked\)/);
  barrier(w, false);
  assert.match(await ask(sealed), /· read barrier: OFF \(your choice\)/);
  barrier(w);
  const dev = await ask((args, _, __, ports) => ({ refused: 9, readable: [], ports: args.length ? ports : [] }));
  assert.match(dev, /✅ plain `codex`: tried to read the 9 denied places that exist here, every one refused\n✅ plain `codex`: local ports are unreachable/);
  assert.match(dev, /✅ `codex -p camp`: local ports are reachable \(for dev servers/);
  assert.match(dev, /⚠️ MCP servers run outside Codex's sandbox.*: x\./);
  list(w, 'add', path.join(w.home, 'client'));
  const leak = await ask((args, _, __, ports) => ({ refused: 9, readable: args.length ? ['/secret'] : [], ports }));
  assert.match(leak, /⚠️ `codex -p camp`: CAN READ \/secret/);
  assert.match(leak, /⚠️ plain `codex`: local ports are reachable \(claude-mem's worker too/);
  assert.match(await ask(() => { throw new Error('unknown flag'); }), /⚠️ plain `codex`: read barrier NOT proven \(unknown flag\)/);
  assert.match(await ask(() => ({ refused: 0, readable: [], ports: [] })), /CAN READ everything, no deny entry is active/);
  fs.mkdirSync(path.join(w.home, '.codex/x'), { recursive: true });
  fs.writeFileSync(w.p.config, read(w.p.config).replace(deny(path.join(w.home, '.claude')), ''));
  const drift = await ask(sealed);
  assert.match(drift, /⚠️ read barrier: 1 entries missing or changed/);
  assert.match(drift, /⚠️ unknown in .*: x\. If Codex keeps/);
});

test('barrier on, then off, gives back the exact configuration; logins denied; MCP servers handled', () => {
  const mcp = '[mcp_servers.graph]\ncommand = "uvx" # latest\nargs = ["code-review-graph", "serve", "--tools", "a"]\n\n[mcp_servers.mem]\ncommand = "npx"\nargs = ["-y", "@agentmemory/mcp"]\n\n[mcp_servers.mem.env]\nURL = "x"\n\n[mcp_servers.other]\ncommand = "o"\n';
  const w = world({ 'config.toml': mcp });
  install(w);
  const before = w.snap(), t = barrier(w), on = read(w.p.config), at = (table, key) => setup.locate(on, table, key).value;
  assert.ok(t.notes.some((n) => n === setup.BARRIER), 'the cost comes with the diff');
  for (const d of ['.claude', '.claude-mem', '.codex/sessions', '.codex/*.sqlite*', '.zsh_history', '.ssh', '.aws', '.config/gh', '.gnupg', '.docker', '.kube', '.npmrc', '.netrc', '.git-credentials']) assert.ok(on.includes(deny(path.join(w.home, d))), d);
  for (const d of ['.codex', '.codex/camp', '.codex/skills', '.agents']) assert.ok(!on.includes(deny(path.join(w.home, d))), d);
  assert.deepStrictEqual([at('mcp_servers.graph', 'command'), at('mcp_servers.graph', 'args'), at('mcp_servers.mem', 'enabled'), at('mcp_servers.other', 'enabled')],
    ['"codex"', '["sandbox", "-P", "camp", "--", "code-review-graph", "serve", "--tools", "a"]', 'false', null]);
  assert.strictEqual(at('mcp_servers.graph', 'env_vars'), '["CODEX_HOME"]');
  assert.deepStrictEqual(barrier(w).plan, [], 'stable');
  assert.ok(barrier(w, true, { crg: () => '2.4.0' }).notes.some((n) => /is now 2\.4\.0; the barrier was set up with 2\.3\.3/.test(n)));
  barrier(w, false);
  const after = w.snap(), reg = '.codex/camp/projects.json', state = '.codex/camp/state.json';
  for (const o of [before, after]) { delete o[reg]; delete o[state]; }
  assert.deepStrictEqual(after, before);
  barrier(w); remove(w);
  assert.strictEqual(read(w.p.config), mcp, 'removing camp with the barrier on restores it too');
});

test('a code-review-graph that can\'t run inside the barrier is switched off, not left outside', () => {
  for (const [args, version] of [['["code-review-graph", "serve"]', () => null], ['[\n  "code-review-graph", "serve"\n]', crg]]) {
    const text = `[mcp_servers.g]\ncommand = "code-review-graph"\nargs = ${args}\n`, w = world({ 'config.toml': text });
    install(w);
    assert.ok(barrier(w, true, { crg: version }).notes.some((n) => /code-review-graph is off in Codex/.test(n)));
    assert.strictEqual(setup.locate(read(w.p.config), 'mcp_servers.g', 'enabled').value, 'false');
    barrier(w, false);
    assert.ok(read(w.p.config).endsWith(text));
  }
});

test('signed commits: the key folder stays readable, for SSH and GPG, also when one repo signs', () => {
  for (const [format, folder, other] of [['ssh', '.ssh', '.gnupg'], ['openpgp', '.gnupg', '.ssh']]) {
    const w = world();
    install(w);
    for (const kv of [['commit.gpgsign', 'true'], ['gpg.format', format]]) execFileSync('git', ['config', ...kv], { cwd: w.project });
    assert.ok(barrier(w).notes.some((n) => n.includes(`~/${folder} stays readable`)));
    const config = read(w.p.config);
    assert.ok(!config.includes(deny(path.join(w.home, folder))) && config.includes(deny(path.join(w.home, other))), format);
  }
});

test('the barrier question: costs first, No by default, Yes asks for folders and shows the diff', async () => {
  const w = world(), said = [];
  install(w);
  fs.mkdirSync(path.join(w.home, 'client'));
  const ask = (...answers) => setup.askBarrier(w.env, async (q) => { said.push(q); return answers.shift(); }, { crg, check: ok });
  assert.match(await setup.askBarrier(w.env, null), /You haven't answered this yet, so it is off/);
  assert.strictEqual(cx.registry(w.env).barrier, undefined);
  assert.match(await ask(''), /Read barrier: off/);
  assert.strictEqual(cx.registry(w.env).barrier, false);
  for (const cost of ['No command Codex runs gets internet, not even one you approve, in every project', 'blocks local dev servers', 'MCP servers run outside the barrier']) assert.ok(said[0].includes(cost), cost);
  assert.match(await ask('y', '~/client', 'n'), /Nothing changed/);
  assert.ok(said.at(-1).includes(`+ ${deny(path.join(w.home, 'client')).trim()}`));
  assert.ok(!read(w.p.config).includes('default_permissions'));
  assert.match(await ask('y', `~/client, `, 'yes'), /Read barrier: on\. Backup/);
  assert.ok(read(w.p.config).includes(deny(path.join(w.home, 'client'))) && cx.registry(w.env).barrier);
});

test('status: a changed code-review-graph and an unprotected confidential list are warnings', async () => {
  const w = world({ 'config.toml': '[mcp_servers.g]\ncommand = "uvx"\nargs = ["code-review-graph", "serve"]\n' });
  let graph = 'refused';
  const ask = (v) => setup.status(w.project, w.env, { list: async () => [], sandbox: sealed, crg: () => v, inside: async () => graph });
  install(w); barrier(w);
  assert.match(await ask('2.3.3'), /✅ code-review-graph: started inside the sandbox, refused a denied folder/);
  graph = 'does not start';
  assert.match(await ask('2.3.3'), /⚠️ code-review-graph inside the sandbox: does not start/);
  assert.match(await ask('2.4.0'), /⚠️ code-review-graph is 2\.4\.0; the barrier was set up with 2\.3\.3/);
  assert.ok(!/MCP servers run outside/.test(await ask('2.3.3')));
  barrier(w, false); list(w, 'add', path.join(w.home, 'client'));
  assert.match(await ask('2.3.3'), /⚠️ The read barrier is off, so Codex CAN read/);
});
