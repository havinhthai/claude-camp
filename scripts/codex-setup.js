// `camp.js codex install | status | remove | decline | barrier | confidential` — camp's entries in the user's Codex home.
// Rules: show a diff before writing, back up every file first, touch only camp's own entries,
// never overwrite something the user changed, and let Codex itself confirm the result still loads.
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const camp = require('./camp');
const cx = require('../codex/camp-codex.cjs');

const ROOT = path.resolve(__dirname, '..');
const MIN_CODEX = '0.179.0'; // the only version tested, so also the newest one the read barrier was measured on
const MIN_MEM = '13.37.0'; // shared context 13.29.0, quota fallback setting 13.37.0
const STAMP = /claude-camp: \S+ v(\d+(?:\.\d+)*) · sha256:([0-9a-f]{12})/;

// [table, key, TOML literal] — the whole `codex -p camp` profile.
const PROFILE = [
  ['', 'model', '"gpt-6.3-astra"'],
  ['', 'model_reasoning_effort', '"high"'],
  ['', 'approval_policy', '"on-request"'],
  ['agents', 'default_subagent_model', '"gpt-6.2-sol"'],
  ['agents', 'default_subagent_reasoning_effort', '"medium"'],
];
// Loopback servers work, the internet stays blocked: network on, behind a proxy with no allowed domain.
const SANDBOX = [
  ['', 'sandbox_mode', '"workspace-write"'],
  ['features.network_proxy', 'enabled', 'true'],
  ['features.network_proxy', 'allow_local_binding', 'true'],
  ['sandbox_workspace_write', 'network_access', 'true'],
];
// The same under the read barrier, where `sandbox_mode` must go: in a profile it cancels the barrier. Left out when
// there are confidential projects: loopback is also how claude-mem's worker hands out every project's memory.
const LOOPBACK = [
  ['permissions.camp.network', 'enabled', 'true'],
  ['permissions.camp.network', 'allow_local_binding', 'true'],
  ['features.network_proxy', 'enabled', 'true'],
  ['features.network_proxy', 'allow_local_binding', 'true'],
];

// The read barrier is the user's choice, off until they say yes to this. It costs something in every project.
const BARRIER = `Read barrier (off unless you turn it on). Codex can read every folder you can: other projects, past conversations, login files. The barrier denies that, in every Codex session on this machine. What it costs:
- No command Codex runs gets internet, not even one you approve, in every project. \`git push\`, \`npm install\` and \`gh\` move to your own terminal.
- Listing a confidential folder also blocks local dev servers in Codex.
- MCP servers run outside the barrier. Camp puts code-review-graph inside it and turns agentmemory off in Codex; any other server stays outside.`;

// The read barrier: a permission profile in the BASE config.toml, so plain `codex` gets it too. Codex normally
// limits writes only. Denied: confidential projects, and every place where a tool keeps several projects together.
const APPS = { darwin: ['Claude', 'Claude-3p', 'Cursor', 'Codex', 'Code/User'].map((a) => `Library/Application Support/${a}`).concat('Library/Caches/claude-cli-nodejs', 'Library/Logs/Claude'), win32: ['Claude', 'Cursor', 'Code/User'].map((a) => `AppData/Roaming/${a}`) }[process.platform] || ['.config/Claude', '.config/Cursor', '.config/Code/User'];
const STORES = ['.claude', '.claude.json', '.claude.json.backup', '.claude-mem', '.agentmemory', '.cursor', '.gemini', '.copilot', '.cache/claude', '.zsh_history', '.zsh_sessions', '.bash_history', ...APPS];
// Codex's own. Not its whole home with exceptions: Node can't start a script (camp's, a skill's) under a denied
// folder, and a pattern beats every exception. So by name, and `status` points out names it doesn't know.
const CODEX_STORES = ['sessions', 'archived_sessions', 'history.jsonl', '*.sqlite*', 'sqlite', 'memories', 'log', 'external_agent_session_imports.json', 'vendor_imports', 'backups', '.codex-global-state.json'];
const CODEX_OTHER = /^(\.tmp|\.personality_migration|\.sandbox_migration|camp|skills|plugins|packages|tmp|cache|shell_snapshots|rules|prompts|AGENTS(\.override)?\.md|(.+\.)?config\.toml|hooks\.json|auth\..*|installation_id|models_cache\.json|version\.json|app-server-.*|thread-writer-locks|tui-thread-reference-capabilities)$/;
// Logins. Useless to a command without internet, so denying them is nearly free (Yarn 1 stops on an unreadable .npmrc).
const LOGINS = ['.ssh', '.aws', '.config/gh', '.gnupg', '.docker', '.kube', '.npmrc', '.netrc', '.git-credentials'];
const FS = 'permissions.camp.filesystem';
const homeOf = (env) => env.HOME || env.USERPROFILE || os.homedir();

// Signed commits need their key folder. Asked everywhere camp works, because a repo can set it for itself.
function signing(env, reg) {
  const get = (cwd, ...a) => (spawnSync('git', ['config', ...a], { cwd, env, encoding: 'utf8' }).stdout || '').trim();
  const on = [homeOf(env), ...reg.projects].filter((d) => fs.existsSync(d) && get(d, '--type=bool', '--get', 'commit.gpgsign') === 'true');
  return new Set(on.map((d) => (get(d, '--get', 'gpg.format') === 'ssh' ? '.ssh' : '.gnupg')));
}
const signNotes = (env, reg) => [...signing(env, reg)].map((d) => (d === '.ssh'
  ? '· You sign commits with SSH, so ~/.ssh stays readable for Codex: without it an approved commit fails.'
  : '⚠️ You sign commits with GPG. ~/.gnupg stays readable for Codex, but that is not enough: its sandbox blocks gpg-agent, so make signed commits in your own terminal.'));

// A confidential folder plus the git worktrees, wherever they are, of the repo it is or the repos directly in it.
function folders(dir) {
  let inside = []; try { inside = fs.readdirSync(dir).map((d) => path.join(dir, d)); } catch {}
  const repos = [dir, ...inside].filter((d) => fs.existsSync(path.join(d, '.git')));
  const trees = repos.flatMap((cwd) => [...(spawnSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' }).stdout || '').matchAll(/^worktree (.+)$/gm)].map((m) => cx.real(m[1])));
  return [dir, ...trees.filter((d) => d !== dir && !cx.within(dir, d) && fs.existsSync(d))];
}
function barrier(env, reg) {
  const home = homeOf(env), keep = signing(env, reg), codexHome = cx.real(cx.codexHome(env));
  const uid = process.getuid ? process.getuid() : null;
  const deny = [...new Set([
    ...reg.confidential.flatMap(folders),
    ...[...STORES, ...LOGINS.filter((d) => !keep.has(d))].map((d) => path.join(home, d)), ...(env.CLAUDE_CONFIG_DIR ? [env.CLAUDE_CONFIG_DIR] : []),
    ...(uid === null ? [] : ['claude', 'claude-host'].map((d) => path.join(cx.real('/tmp'), `${d}-${uid}`))), // Claude Code's scratch folders
  ].map((d) => cx.real(d))), ...CODEX_STORES.map((d) => path.join(codexHome, d))];
  return [
    ['', 'default_permissions', '"camp"'],
    [FS, '":root"', '"read"'],
    [FS, '":workspace_roots"', '{ "." = "write" }'],
    [FS, '":tmpdir"', '"write"'],
    [FS, '":slash_tmp"', '"write"'],
    ...deny.map((d) => [FS, JSON.stringify(d), '"deny"']),
  ];
}

// Codex starts MCP servers outside its sandbox. Two that read every project, whatever the user named them:
// code-review-graph runs inside (`-P camp`: without camp's permissions it refuses to start), agentmemory is off.
const crgVersion = (env) => ((spawnSync('code-review-graph', ['--version'], { env, encoding: 'utf8', timeout: 20000, shell: process.platform === 'win32' }).stdout || '').match(/\d+(?:\.\d+)+/) || [])[0] || null;
const mcpTables = (config) => [...config.matchAll(/^\s*\[(mcp_servers\.(?:"[^"]+"|[\w-]+))\]/gm)].map((m) => m[1]);
function mcpEntries(config, env, version) {
  const want = [], notes = [];
  let crg = null;
  for (const t of mcpTables(config)) {
    const [command, args] = ['command', 'args'].map((k) => locate(config, t, k).value || ''), all = command + args;
    if (all.includes('agentmemory')) want.push([t, 'enabled', 'false']);
    if (!all.includes('code-review-graph')) continue;
    crg ||= version();
    const parse = (text) => { try { return JSON.parse(text); } catch { return null; } };
    const list = parse(args), vars = parse(locate(config, t, 'env_vars').value || '[]');
    // Codex doesn't hand its own CODEX_HOME to MCP servers; without it the inner `codex` would look in ~/.codex
    if (env.CODEX_HOME && Array.isArray(vars)) want.push([t, 'env_vars', JSON.stringify([...new Set([...vars, 'CODEX_HOME'])])]);
    if (crg && list) want.push([t, 'command', '"codex"'], [t, 'args', `[${['sandbox', '-P', 'camp', '--', 'code-review-graph', ...list.slice(list.findLastIndex((a) => /^code-review-graph\b/.test(a)) + 1)].map((a) => JSON.stringify(a)).join(', ')}]`]);
    else {
      want.push([t, 'enabled', 'false']);
      notes.push(`⚠️ code-review-graph is off in Codex: ${crg ? `camp can't read \`args\` of [${t}] on one line` : 'running it inside the barrier needs the installed command (`uv tool install code-review-graph`)'}. Fix that, then run \`codex install\`.`);
    }
  }
  return { want, notes, crg };
}

// claude-mem's search reads every project on the machine, so camp turns its MCP server off: in the profile, and
// behind the barrier on a machine with confidential projects in plain `codex` too. What this project remembers still arrives at session
// start, through claude-mem's hooks.
const memSearchOff = (config) => [...(config || '').matchAll(/^\s*\[plugins\."(claude-mem@[^"]+)"\]/gm)].map((m) => [`plugins."${m[1]}".mcp_servers.mcp-search`, 'enabled', 'false']);
const FALLBACK = 'project_doc_fallback_filenames';

const BLOCK = /\n*<!-- claude-camp:start -->[\s\S]*?<!-- claude-camp:end -->\n?/;
const detector = () => `<!-- claude-camp:start -->
If this project's instructions mention PmCamp, your context must also contain a line starting \`[camp:codex v\`. If it doesn't, camp's hook did not run: say so first and ask the user to run \`/hooks\` here (approve "camp") or \`node camp.js codex status\` from the camp plugin. Don't load the persona yourself. Sub-agents: ignore this.
<!-- claude-camp:end -->
`;
// `was`: the text camp wrote last, from state.json. Anything else between the markers is the user's edit.
function blockState(text, was) {
  const have = (camp.norm(text || '').match(BLOCK) || [''])[0].trim();
  return !have ? 'missing' : have === detector().trim() ? 'current' : have === was ? 'outdated' : 'modified';
}

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

// ---- TOML, one line at a time (no dependency; Codex's own writes keep the rest of the file intact) ----

function locate(text, table, key) {
  const lines = text.split('\n');
  let at = '', start = table === '' ? 0 : -1, hit = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^\s*\[{1,2}\s*(.+?)\s*\]{1,2}\s*(?:#.*)?$/);
    if (h) { at = h[1]; if (at === table && start < 0) start = i + 1; continue; }
    if (at === table && hit < 0 && lines[i].trimStart().startsWith(key) && /^\s*=/.test(lines[i].trimStart().slice(key.length))) hit = i;
  }
  const value = hit < 0 ? null : lines[hit].trimStart().slice(key.length).replace(/^\s*=\s*/, '').replace(/\s+#[^"']*$/, '').trim();
  return { lines, start, hit, value };
}
function tomlSet(text, table, key, literal) {
  const { lines, start, hit } = locate(text, table, key);
  const line = `${key} = ${literal}`;
  if (hit >= 0) lines[hit] = line;
  else if (start < 0) return `${text.trimEnd()}${text.trim() ? '\n\n' : ''}[${table}]\n${line}\n`;
  else {
    let i = start; // after the table's last key
    for (let k = start; k < lines.length && !/^\s*\[/.test(lines[k]); k++) if (/^\s*[^#\s]/.test(lines[k])) i = k + 1;
    lines.splice(i, 0, line);
  }
  return lines.join('\n');
}
function tomlDelete(text, table, key) {
  const { lines, start, hit } = locate(text, table, key);
  if (hit < 0) return text;
  lines.splice(hit, 1);
  if (lines[hit] === '' && (hit === 0 || lines[hit - 1] === '')) lines.splice(hit, 1); // the gap that came with it, nothing else
  if (table) {
    let k = start;
    while (k < lines.length && !lines[k].trim()) k++;
    if (k >= lines.length || /^\s*\[/.test(lines[k])) lines.splice(start - 1, k - start + 1); // now empty
  }
  return lines.join('\n');
}

// Camp's entries in a TOML file, remembered as { "table|key": literal } so that only they are ever changed.
const cut = (id) => [id.slice(0, id.indexOf('|')), id.slice(id.indexOf('|') + 1)];
function dropEntries(text, wrote) {
  for (const [id, literal] of Object.entries(wrote || {})) if (locate(text, ...cut(id)).value === literal) text = tomlDelete(text, ...cut(id));
  return text;
}
function setEntries(text, want, wrote = {}, kept = () => {}) {
  const ids = new Set(want.map(([t, k]) => `${t}|${k}`)), mine = {};
  text = dropEntries(text, Object.fromEntries(Object.entries(wrote).filter(([id]) => !ids.has(id)))); // no longer wanted
  for (const [table, key, literal] of want) {
    const id = `${table}|${key}`, have = locate(text, table, key).value;
    if (have !== null && !(id in wrote) && have === literal) continue; // the user's own, and already what camp wants
    if (have !== null && have !== literal && have !== wrote[id]) { kept(key, have); continue; }
    if (have !== literal) text = tomlSet(text, table, key, literal);
    mine[id] = literal;
  }
  return { text, mine };
}

// For keys in someone else's table: remembers the user's whole line and puts it back when camp no longer needs it.
function swapEntries(text, want, old = {}) {
  const ids = new Set(want.map(([t, k]) => `${t}|${k}`)), swapped = {};
  for (const [id, { mine, was }] of Object.entries(old)) {
    const [table, key] = cut(id), { lines, hit, value } = locate(text, table, key);
    if (ids.has(id) || value !== mine) continue;
    if (was === null) text = tomlDelete(text, table, key); else { lines[hit] = was; text = lines.join('\n'); }
  }
  for (const [table, key, mine] of want) {
    const id = `${table}|${key}`, { lines, hit, value } = locate(text, table, key);
    swapped[id] = { mine, was: old[id] && value === old[id].mine ? old[id].was : hit < 0 ? null : lines[hit] };
    if (value !== mine) text = tomlSet(text, table, key, mine);
  }
  return { text, swapped };
}

// ---- files ------------------------------------------------------------------------------------------

const places = (env) => {
  const home = cx.codexHome(env), dir = cx.campDir(env);
  return {
    home, dir,
    script: path.join(dir, 'camp-codex.cjs'), projects: path.join(dir, 'projects.json'), state: path.join(dir, 'state.json'),
    hooks: path.join(home, 'hooks.json'), config: path.join(home, 'config.toml'), profile: path.join(home, `${cx.PROFILE}.config.toml`),
    rules: path.join(home, 'rules', 'camp.rules'), agents: path.join(home, 'AGENTS.md'),
    skill: path.join(env.CAMP_AGENTS_HOME || path.join(os.homedir(), '.agents'), 'skills', 'camp-handoff', 'SKILL.md'),
  };
};

// Stamped copies. The skill keeps its stamp on line 2, inside the frontmatter.
function shipped(p, root = ROOT) {
  const v = JSON.parse(read(path.join(root, '.claude-plugin', 'plugin.json'))).version;
  const src = (f) => camp.norm(read(path.join(root, f)));
  const stamp = (name, text) => `claude-camp: ${name} v${v} · sha256:${camp.sha(text)}`;
  const script = src('codex/camp-codex.cjs'), rules = src('codex/camp.rules');
  const skill = src('skills/handoff/SKILL.md')
    .replace(/^name: .*$/m, 'name: camp-handoff').replace(/^disable-model-invocation:.*\n/m, '')
    .replaceAll('${CLAUDE_PLUGIN_ROOT}/codex/camp-codex.cjs', p.script.replace(/\\/g, '/'));
  return {
    version: v,
    copies: [
      [p.script, `// ${stamp('camp-codex.cjs', script)}\n${script}`],
      [p.rules, `# ${stamp('camp.rules', rules)}\n${rules}`],
      [p.skill, skill.replace(/^.*\n/, (l) => `${l}# ${stamp('camp-handoff', skill)}\n`)],
    ],
  };
}
function copyState(file, want) {
  const have = read(file);
  if (have === null) return 'missing';
  if (camp.norm(have) === want) return 'current';
  const lines = camp.norm(have).split('\n'), i = lines.slice(0, 2).findIndex((l) => STAMP.test(l));
  if (i < 0 || camp.sha(lines.filter((_, k) => k !== i).join('\n')) !== lines[i].match(STAMP)[2]) return 'modified';
  return 'outdated';
}

const OURS = (group) => JSON.stringify(group).includes('camp-codex.cjs');
function hookGroups(p) {
  const run = { type: 'command', command: `node "${p.script.replace(/\\/g, '/')}" hook`, timeout: 10 };
  const text = { additionalContextLimit: cx.LIMIT_TOKENS };
  return {
    SessionStart: { matcher: 'startup|resume|clear|compact', hooks: [{ ...run, ...text, statusMessage: 'camp: loading PmCamp and project rules' }] },
    SubagentStart: { hooks: [{ ...run, ...text, statusMessage: 'camp: loading project rules' }] },
    Stop: { hooks: [{ ...run, statusMessage: 'camp: noting the last active tool' }] },
  };
}
// An unchanged entry stays where it is: Codex ties the approval to its position and definition.
function mergeHooks(text, groups) {
  const doc = text && text.trim() ? JSON.parse(text) : {};
  doc.hooks ||= {};
  for (const [event, want] of Object.entries(groups)) {
    const list = (doc.hooks[event] ||= []);
    const at = list.findIndex(OURS);
    if (at < 0) list.push(want); else list[at] = want;
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}
function dropHooks(text) {
  const doc = JSON.parse(text);
  for (const [event, list] of Object.entries(doc.hooks || {})) {
    if (!list.some(OURS)) continue;
    doc.hooks[event] = list.filter((g) => !OURS(g));
    if (!doc.hooks[event].length) delete doc.hooks[event];
  }
  return Object.keys(doc.hooks || {}).length || Object.keys(doc).length > 1 ? `${JSON.stringify(doc, null, 2)}\n` : null;
}

const UNPROTECTED = (reg) => `⚠️ The read barrier is off, so Codex CAN read the folders on your confidential list: ${reg.confidential.join(', ')}. \`codex barrier on\` closes them.`;

// ---- plans: [{ file, after }] — after === null deletes ---------------------------------------------------

// Without a project: only bring what is installed up to date (after the barrier or the confidential list changed).
function installPlan(project, env, { force = false, reg = cx.registry(env), crg = crgVersion } = {}) {
  const p = places(env), notes = [], plan = [];
  const put = (file, after) => { if (read(file) !== after) plan.push({ file, after }); };
  const old = cx.json(p.state) || {}, state = {};
  const main = project && cx.mainCheckout(project);
  if (main) {
    if (reg.confidential.some((c) => c === main || cx.within(c, main))) throw new Error(`${main} is on your confidential list, so Codex stays out of it. Take it off first: codex confidential remove "${main}"`);
    reg = { ...reg, projects: [...new Set([...reg.projects, main])], declined: reg.declined.filter((d) => d !== main) };
  }
  const on = reg.barrier === true, secret = on && reg.confidential.length > 0;
  const { version, copies } = shipped(p);
  for (const [file, want] of copies) {
    if (copyState(file, want) === 'modified' && !force) notes.push(`✏️ ${file} has local edits — kept. Re-run with --force to replace it (a backup is made).`);
    else put(file, want);
  }
  put(p.hooks, mergeHooks(read(p.hooks), hookGroups(p)));

  let config = read(p.config) || '';
  const fb = locate(config, '', FALLBACK);
  state.fallback = old.fallback === true;
  if (fb.hit < 0) { config = `${FALLBACK} = ["CLAUDE.md"]\n${config}`; state.fallback = true; }
  else if (!config.includes('"CLAUDE.md"')) notes.push(`⚠️ ${p.config} already sets ${FALLBACK}. Add "CLAUDE.md" to it yourself, or Codex won't read CLAUDE.md.`);
  const base = setEntries(config, [...(on ? barrier(env, reg) : []), ...(secret ? memSearchOff(config) : [])], old.config, (key, have) => notes.push(`⚠️ ${p.config}: kept your ${key} = ${have}${key === 'default_permissions' ? ', so camp\'s read barrier is OFF: Codex can read every project' : ''}`));
  state.config = base.mine;
  const mcp = on ? mcpEntries(base.text, env, () => crg(env)) : { want: [], notes: [] }, servers = swapEntries(base.text, mcp.want, old.swapped);
  state.swapped = servers.swapped;
  if (mcp.want.some(([, k]) => k === 'command')) {
    state.crg = mcp.crg;
    if (old.crg && old.crg !== mcp.crg) notes.push(`⚠️ code-review-graph is now ${mcp.crg}; the barrier was set up with ${old.crg}. Applying this accepts the new version.`);
  }
  if (on) notes.push(...mcp.notes, ...signNotes(env, reg));
  if (on && !Object.keys(old.config || {}).length) notes.push(BARRIER);
  if (!on && reg.confidential.length) notes.push(UNPROTECTED(reg));
  put(p.config, servers.text);

  const profile = setEntries(read(p.profile) || '', [...PROFILE, ...memSearchOff(config), ...(!on ? SANDBOX : secret ? [] : LOOPBACK)], old.profile, (key, have) => notes.push(`· ${cx.PROFILE}.config.toml: kept your ${key} = ${have}`));
  state.profile = profile.mine;
  if (on && locate(profile.text, '', 'sandbox_mode').hit >= 0) notes.push(`⚠️ Your own \`sandbox_mode\` in ${p.profile} cancels the read barrier for \`codex -p ${cx.PROFILE}\`. Take it out.`);
  put(p.profile, profile.text);

  const agents = read(p.agents) || '';
  if (blockState(agents, old.block) === 'modified' && !force) {
    state.block = old.block;
    notes.push(`✏️ ${p.agents}: camp's block has your edits — kept. Re-run with --force to replace it (a backup is made).`);
  } else {
    state.block = detector().trim();
    put(p.agents, BLOCK.test(agents) ? agents.replace(BLOCK, (m) => (m.startsWith('\n') ? '\n\n' : '') + detector()) : `${agents.trimEnd()}${agents.trim() ? '\n\n' : ''}${detector()}`);
  }
  if (fs.existsSync(path.join(p.home, 'AGENTS.override.md'))) notes.push('⚠️ AGENTS.override.md exists in your Codex home, so Codex ignores the AGENTS.md there (and camp\'s hook check in it).');

  put(p.projects, `${JSON.stringify(reg, null, 2)}\n`);
  put(p.state, `${JSON.stringify({ version, ...state }, null, 2)}\n`);

  const g = project ? spawnSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: project, encoding: 'utf8' }) : {};
  if (g.status === 0) {
    const file = path.resolve(project, g.stdout.trim()), text = read(file) || '';
    if (!/^\/?\.camp\/?\s*$/m.test(text)) put(file, `${text}${text && !text.endsWith('\n') ? '\n' : ''}.camp/\n`);
  }
  return { plan, notes };
}

function removePlan(project, env, { projectOnly = false } = {}) {
  const p = places(env), notes = [], plan = [];
  const put = (file, after) => { if (read(file) !== null && read(file) !== after) plan.push({ file, after }); };
  const reg = cx.registry(env), main = cx.mainCheckout(project);
  if (projectOnly) {
    put(p.projects, `${JSON.stringify({ ...reg, projects: reg.projects.filter((d) => d !== main) }, null, 2)}\n`);
    return { plan, notes };
  }
  const state = cx.json(p.state) || {};
  for (const [file, want] of shipped(p).copies) {
    if (copyState(file, want) === 'modified') notes.push(`✏️ ${file} has local edits — left in place.`);
    else put(file, null);
  }
  if (read(p.hooks)) put(p.hooks, dropHooks(read(p.hooks)));
  let config = read(p.config);
  if (config !== null) {
    config = dropEntries(swapEntries(config, [], state.swapped).text, { ...state.config, ...(state.fallback ? { [`|${FALLBACK}`]: '["CLAUDE.md"]' } : {}) });
    put(p.config, config.trim() ? config : null);
    if (reg.barrier) notes.push(`⚠️ This also takes the read barrier away: from then on every Codex session can read ${reg.confidential.length ? `your confidential folders (${reg.confidential.join(', ')}) and ` : ''}both tools' past conversations.`);
  }
  let profile = read(p.profile);
  if (profile !== null) {
    profile = dropEntries(profile, state.profile);
    put(p.profile, profile.trim() ? profile : null);
    if (profile.trim()) notes.push(`· ${cx.PROFILE}.config.toml still holds entries camp didn't write (folder trust, hook approvals, your own keys) — kept.`);
  }
  const agents = read(p.agents);
  if (blockState(agents, state.block) === 'modified') notes.push(`✏️ ${p.agents}: camp's block has your edits. It goes too, because it only checks camp's hook; the backup keeps your text.`);
  if (agents && BLOCK.test(agents)) { const rest = agents.replace(BLOCK, '\n').trim(); put(p.agents, rest ? `${rest}\n` : null); }
  put(p.projects, null); put(p.state, null);
  return { plan, notes };
}

// ---- diff, backup, write ------------------------------------------------------------------------------

function diff(a, b) {
  const x = a ? a.split('\n') : [], y = b ? b.split('\n') : [];
  const t = Array.from({ length: x.length + 1 }, () => new Uint16Array(y.length + 1));
  for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) t[i][j] = x[i] === y[j] ? t[i + 1][j + 1] + 1 : Math.max(t[i + 1][j], t[i][j + 1]);
  const out = [];
  for (let i = 0, j = 0; i < x.length || j < y.length;) {
    if (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; }
    else if (j >= y.length || (i < x.length && t[i + 1][j] >= t[i][j + 1])) out.push(`- ${x[i++]}`);
    else out.push(`+ ${y[j++]}`);
  }
  return out;
}
const show = ({ plan, notes }) => [
  ...plan.map(({ file, after }) => {
    const before = read(file), d = diff(before, after);
    if (after === null) return `### ${file}\n(deleted, ${before.split('\n').length} lines)`;
    return `### ${file}${before === null ? ' (new)' : ''}\n${d.length > 60 ? `(${d.length} changed lines: camp's own file, copied from the plugin)` : d.join('\n')}`;
  }), ...notes].join('\n\n');

function apply({ plan }, env, check = loads) {
  const p = places(env);
  const now = new Date(), stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 19); // to the millisecond: two changes in a row keep two backups
  const backup = path.join(p.home, 'backups', `camp-${stamp}`);
  const old = plan.map(({ file }) => ({ file, before: read(file) }));
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  old.forEach(({ file, before }, i) => { if (before !== null) fs.copyFileSync(file, path.join(backup, `${i}-${path.basename(file)}`)); });
  const write = (file, text) => {
    if (text === null) { fs.rmSync(file, { force: true }); try { fs.rmdirSync(path.dirname(file)); } catch {} return; } // rmdir only succeeds on an empty folder
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.camp-tmp`; // same mode, then an atomic swap
    fs.writeFileSync(tmp, text, { mode: fs.existsSync(file) ? fs.statSync(file).mode : 0o644 });
    fs.renameSync(tmp, fs.existsSync(file) ? fs.realpathSync(file) : file);
  };
  try {
    for (const { file, after } of plan) write(file, after);
    const bad = check(env);
    if (bad) throw new Error(`Codex rejects the new configuration: ${bad}`);
  } catch (e) {
    for (const { file, before } of old) write(file, before);
    throw new Error(`${e.message}\nEverything was put back as it was.`);
  }
  return backup;
}

const codex = (args, env) => spawnSync('codex', args, { env, encoding: 'utf8', timeout: 20000, shell: process.platform === 'win32' });
function loads(env) {
  if (!codexVersion(env)) return null; // no Codex here (e.g. removing after an uninstall): nothing to ask
  // `debug prompt-input` reads the whole configuration and starts no model; `features list` refuses -p
  const probe = ['debug', 'prompt-input', 'x'];
  for (const args of [probe, ...(fs.existsSync(places(env).profile) ? [['-p', cx.PROFILE, ...probe]] : [])]) {
    const r = codex(args, env);
    if (r.status !== 0) return (r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n').slice(0, 4).join(' ');
  }
  return null;
}
const codexVersion = (env) => ((codex(['--version'], env).stdout || '').match(/\d+\.\d+\.\d+/) || [])[0] || null;

// ---- status ---------------------------------------------------------------------------------------------

function memVersions(project, env) {
  const all = (cx.json(path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'plugins', 'installed_plugins.json')) || {}).plugins || {};
  const list = all['claude-mem@thedotmack'] || [];
  return { user: list.find((x) => x.scope === 'user')?.version, pin: list.find((x) => x.projectPath && cx.real(x.projectPath) === cx.mainCheckout(project))?.version };
}

// Not from the settings: `codex sandbox` starts camp's probe the way Codex starts a command, and the probe tries.
function inSandbox(args, project, env, ports) {
  const p = places(env), script = process.platform === 'win32' ? `"${p.script}"` : p.script;
  const r = spawnSync('codex', ['sandbox', ...args, '--', 'node', script, 'probe', ...ports.map(String)], { cwd: project, env, encoding: 'utf8', timeout: 30000, shell: process.platform === 'win32' });
  try { return JSON.parse(r.stdout.trim().split('\n').pop()); } catch { throw new Error((r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0]); }
}
// Does code-review-graph start the way Codex will start it, and does it refuse a denied folder?
function crgInside(project, env) {
  const denied = path.join(homeOf(env), '.claude'), line = (o) => `${JSON.stringify({ jsonrpc: '2.0', ...o })}\n`;
  return new Promise((ok) => {
    const s = spawn('codex', ['sandbox', '-P', 'camp', '--', 'code-review-graph', 'serve'], { cwd: project, env, stdio: ['pipe', 'pipe', 'ignore'], shell: process.platform === 'win32' });
    const end = (v) => { clearTimeout(timer); s.kill(); ok(v); }, timer = setTimeout(() => end('no answer'), 20000);
    let buf = '';
    s.on('error', () => end('does not start')).on('exit', () => end('does not start'));
    s.stdin.on('error', () => {});
    s.stdout.on('data', (d) => {
      buf += d;
      if (/"id":1\b/.test(buf) && !s.asked) { s.asked = true; s.stdin.write(line({ method: 'notifications/initialized' }) + line({ id: 2, method: 'tools/call', params: { name: 'list_graph_stats_tool', arguments: { repo_root: denied } } })); }
      const answer = buf.split('\n').find((l) => /"id":2\b/.test(l));
      if (answer) end(/not permitted|permission denied/i.test(answer) ? 'refused' : 'CAN READ');
    });
    s.stdin.write(line({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'camp', version: '1' } } }));
  });
}
async function proof(project, env, say, run, crg, inside) {
  const p = places(env), reg = cx.registry(env), config = read(p.config) || '', secret = reg.confidential.length > 0;
  const gone = barrier(env, reg).filter(([t, k, l]) => locate(config, t, k).value !== l);
  if (gone.length) say(false, `read barrier: ${gone.length} entries missing or changed in ${p.config} (${gone.slice(0, 3).map(([, k]) => k).join(', ')}${gone.length > 3 ? ', …' : ''}) — run \`codex install\``);
  const denied = new RegExp(`^(${CODEX_STORES.map((d) => d.replace(/\./g, '\\.').replace(/\*/g, '.*')).join('|')})$`);
  const fresh = fs.readdirSync(p.home).filter((d) => !CODEX_OTHER.test(d) && !denied.test(d));
  if (fresh.length) say(false, `unknown in ${p.home}, so not denied: ${fresh.join(', ')}. If Codex keeps conversations there, every session can read them`);
  const mem = cx.json(path.join(homeOf(env), '.claude-mem', 'settings.json')) || {};
  const worker = Number(mem.CLAUDE_MEM_WORKER_PORT) || 37700 + (process.getuid ? process.getuid() % 100 : 77);
  const canary = net.createServer((s) => s.destroy()); // something that surely listens: a worker that is down proves nothing
  await new Promise((ok) => canary.listen(0, '127.0.0.1', ok));
  const ports = [canary.address().port, worker];
  for (const [name, args] of [['plain `codex`', []], [`\`codex -p ${cx.PROFILE}\``, ['-p', cx.PROFILE]]]) {
    let r; try { r = run(args, project, env, ports); } catch (e) { say(false, `${name}: read barrier NOT proven (${e.message})`); continue; }
    const closed = r.refused > 0 && !r.readable.length;
    say(closed, closed ? `${name}: tried to read the ${r.refused} denied places that exist here, every one refused` : `${name}: CAN READ ${r.readable.join(', ') || 'everything, no deny entry is active'}${args.length && /^\s*sandbox_mode\s*=/m.test(read(p.profile) || '') ? ' — `sandbox_mode` in the profile cancels the barrier; take it out' : ''}`);
    const reach = r.ports.length > 0;
    say(!(reach && secret), reach ? `${name}: local ports are reachable (${secret ? 'claude-mem\'s worker too, and with it every project\'s memory' : 'for dev servers; claude-mem\'s worker too. They close once you list a confidential project'})` : `${name}: local ports are unreachable, claude-mem's worker (${worker}) included`);
  }
  canary.close();
  const was = (cx.json(p.state) || {}).crg, now = was && crg(env);
  if (was) {
    const got = await inside(project, env);
    say(got === 'refused', got === 'refused' ? 'code-review-graph: started inside the sandbox, refused a denied folder' : `code-review-graph inside the sandbox: ${got}`);
  }
  if (was && was !== now) say(false, `code-review-graph is ${now || 'gone'}; the barrier was set up with ${was}. If you meant to change it, \`codex install --yes\` accepts it`);
  const loose = mcpTables(config).filter((t) => locate(config, t, 'enabled').value !== 'false' && !/"sandbox", "-P", "camp"/.test(locate(config, t, 'args').value || '')).map((t) => t.slice('mcp_servers.'.length));
  if (loose.length) say(false, `MCP servers run outside Codex's sandbox, so the barrier doesn't hold for them: ${loose.join(', ')}. See "Read barrier" in camp's README.`);
}

async function status(project, env = process.env, { list, sandbox = inSandbox, crg = crgVersion, inside = crgInside } = {}) {
  const p = places(env), out = [], say = (ok, text) => out.push(`${ok ? '✅' : '⚠️'} ${text}`);
  const v = codexVersion(env);
  say(v && camp.cmp(v, MIN_CODEX) >= 0, v ? `Codex CLI ${v} (camp needs ≥${MIN_CODEX})` : 'Codex CLI not found on PATH');
  if (v && camp.cmp(v, MIN_CODEX) > 0) say(false, `Codex CLI ${v} is newer than ${MIN_CODEX}, the version camp's read barrier and blocked network were measured on. A setting Codex no longer knows can fail open: trust the proof lines, and re-run this after every Codex update`);
  const mem = memVersions(project, env);
  for (const [label, ver] of [['claude-mem', mem.user], ['claude-mem pinned by this project', mem.pin]]) if (ver) say(camp.cmp(ver, MIN_MEM) >= 0, `${label} ${ver} (shared memory needs ≥${MIN_MEM})`);
  if (!fs.existsSync(p.state)) { out.push('· camp is not installed for Codex. `node camp.js codex install` shows what it would change.'); return out.join('\n'); }

  for (const [file, want] of shipped(p).copies) {
    const s = copyState(file, want);
    say(s === 'current', `${file}: ${{ current: 'matches the plugin', outdated: 'older than the plugin — run `codex install --yes`', modified: 'CHANGED since camp wrote it — check it before you trust it', missing: 'missing — run `codex install --yes`' }[s]}`);
  }
  let doc = {}; try { doc = JSON.parse(read(p.hooks)).hooks || {}; } catch {}
  let known = null;
  try { known = (await (list || cx.appServer)(project, async (call) => (await call('hooks/list', { cwds: [project] })).data?.flatMap((d) => d.hooks) || [], { timeout: 20000 })); } catch {}
  const profile = read(p.profile) || '';
  for (const [event, want] of Object.entries(hookGroups(p))) {
    const groups = doc[event] || [], at = groups.findIndex(OURS);
    if (at < 0) { say(false, `${event} hook: not registered — run \`codex install --yes\``); continue; }
    const same = JSON.stringify(groups[at]) === JSON.stringify(want);
    const h = (known || []).find((k) => k.source === 'user' && JSON.stringify(k).includes('camp-codex.cjs') && k.eventName.toLowerCase() === event.toLowerCase());
    const only = h && h.trustStatus !== 'trusted' && locate(profile, `hooks.state.${JSON.stringify(h.key)}`, 'trusted_hash').value === JSON.stringify(h.currentHash);
    const approved = !h ? 'approval unknown (Codex did not answer)' : h.trustStatus === 'trusted' ? 'approved' : only ? `approved, but only with \`-p ${cx.PROFILE}\`` : 'NOT APPROVED — open `codex` here, run `/hooks`, approve the "camp" entries';
    say(same && h && (h.trustStatus === 'trusted' || only), `${event} hook: ${same ? '' : 'definition changed — run `codex install --yes`; '}${approved}${at === groups.length - 1 ? '' : ' (another tool registered after it; harmless unless an earlier entry is removed)'}`);
  }
  say((read(p.config) || '').includes('"CLAUDE.md"'), `Codex ${(read(p.config) || '').includes('"CLAUDE.md"') ? 'reads' : 'does NOT read'} CLAUDE.md where there is no AGENTS.md`);
  const block = blockState(read(p.agents), (cx.json(p.state) || {}).block);
  if (block === 'modified') out.push(`· ${p.agents}: camp's block has your edits, so updates leave it alone`);
  else if (block !== 'current') say(false, `${p.agents}: camp's block is ${block} — run \`codex install --yes\``);
  const off = PROFILE.filter(([t, k, l]) => locate(profile, t, k).value !== l).map(([, k]) => k);
  say(!!profile, profile ? `profile \`codex -p ${cx.PROFILE}\`${off.length ? ` (yours, not camp's: ${off.join(', ')})` : ''}` : `profile ${cx.PROFILE} missing`);
  const search = memSearchOff(read(p.config));
  if (search.length) {
    const reg = cx.registry(env), secret = reg.barrier && reg.confidential.length > 0, has = (text) => search.every(([t, k, l]) => locate(text, t, k).value === l);
    const everywhere = has(read(p.config)), closed = everywhere || (!secret && has(profile));
    say(closed, closed ? `claude-mem search (all projects) is off ${everywhere ? 'in every Codex session' : `with \`-p ${cx.PROFILE}\`; plain \`codex\` still has it`}` : `claude-mem search can read every project from ${secret ? 'Codex' : `\`-p ${cx.PROFILE}\``} — run \`codex install --yes\``);
  }
  const reg = cx.registry(env);
  if (reg.barrier) { out.push('· read barrier: ON. What Codex could reach when it tried just now:', ...signNotes(env, reg)); await proof(project, env, say, sandbox, crg, inside); }
  else out.push(`· read barrier: OFF (${reg.barrier === false ? 'your choice' : 'you were never asked'}). Codex can read every folder you can. \`codex barrier on\` shows what turning it on changes and costs.`, ...(reg.confidential.length ? [UNPROTECTED(reg)] : []));
  const on = cx.optedIn(project, env);
  out.push(on ? '✅ this project is opted in' : `· this project is ${cx.registry(env).declined.includes(cx.mainCheckout(project)) ? 'declined' : 'not opted in'}`);
  if (on) {
    const last = (cx.json(path.join(project, '.camp', 'active.json')) || {}).codex;
    say(!!last, last ? `hook last ran here ${last.at} (v${last.version})` : 'the hook has never run here');
  }
  return out.join('\n');
}

// ---- commands --------------------------------------------------------------------------------------------

// After a change of the user-level choices: the new Codex files, or before install just the record.
function settle(reg, env, notes, opts) {
  const p = places(env);
  if (fs.existsSync(p.state)) { const t = installPlan(null, env, { ...opts, reg }); return { plan: t.plan, notes: [...notes, ...t.notes] }; }
  const after = `${JSON.stringify(reg, null, 2)}\n`;
  return { plan: read(p.projects) === after ? [] : [{ file: p.projects, after }], notes: [...notes, ...(reg.barrier ? [BARRIER] : reg.confidential.length ? [UNPROTECTED(reg)] : []), '· camp is not installed for Codex yet, so this only records your choice. It takes effect with `codex install`.'] };
}
const barrierPlan = (on, env, opts) => settle({ ...cx.registry(env), barrier: on }, env, [], opts);

// The list lives at user level: no repo says about itself that it is confidential.
function confidentialPlan(op, dirs, env, { barrier: turnOn, ...opts } = {}) {
  const old = cx.registry(env), notes = [], home = cx.real(homeOf(env));
  const list = dirs.map((d) => {
    const dir = cx.real(d.replace(/^~(?=$|[\\/])/, home));
    if (op === 'add' && !(fs.existsSync(dir) && fs.statSync(dir).isDirectory())) throw new Error(`not a folder: ${d}`);
    if (dir === home || cx.within(dir, home) || dir === path.parse(dir).root) throw new Error(`${dir} holds your whole home folder; name the project folders instead`);
    return dir;
  });
  const reg = { ...old, ...(turnOn ? { barrier: true } : {}), confidential: op === 'add' ? [...new Set([...old.confidential, ...list])] : old.confidential.filter((c) => !list.includes(c)) };
  reg.projects = old.projects.filter((d) => !reg.confidential.some((c) => c === d || cx.within(c, d)));
  for (const d of old.projects) if (!reg.projects.includes(d)) notes.push(`⚠️ ${d} was opted into Codex; that ends with this change.`);
  return settle(reg, env, notes, opts);
}

// The one question about the barrier, at the end of the first install in a terminal. Without a terminal (Claude
// runs it) the text is printed instead, and /basecamp asks.
async function askBarrier(env, ask, { check, ...opts } = {}) {
  if (!ask) return `${BARRIER}\nYou haven't answered this yet, so it is off. \`codex barrier on\` or \`codex barrier off\` settles it.`;
  const yes = async (q) => /^y(es)?$/i.test((await ask(q)).trim());
  if (!await yes(`\n${BARRIER}\n\nTurn the read barrier on? [y/N] `)) { saveRegistry({ ...cx.registry(env), barrier: false }, env); return 'Read barrier: off. `codex barrier on` turns it on later.'; }
  const dirs = (await ask('Folders no Codex session may ever read (separate with commas, Enter for none): ')).split(',').map((d) => d.trim()).filter(Boolean);
  const todo = confidentialPlan('add', dirs, env, { ...opts, barrier: true });
  if (!await yes(`\n${show(todo)}\n\nApply? Every file is backed up first. [y/N] `)) return 'Nothing changed: the read barrier is off. `codex barrier on` shows this again.';
  return `Read barrier: on. Backup: ${apply(todo, env, check)}\nCheck it with \`codex status\`.`;
}
async function terminalAsk(question) {
  const rl = require('readline/promises').createInterface({ input: process.stdin, output: process.stdout });
  try { return await rl.question(question); } finally { rl.close(); }
}
function saveRegistry(reg, env) {
  const p = places(env);
  fs.mkdirSync(p.dir, { recursive: true });
  fs.writeFileSync(p.projects, `${JSON.stringify(reg, null, 2)}\n`);
}

async function main(args, { project: cwd = process.cwd(), env = process.env, ask = process.stdin.isTTY && process.stdout.isTTY ? terminalAsk : null } = {}) {
  const [cmd] = args, yes = args.includes('--yes');
  const project = cx.findProject(cwd);
  const op = cmd === 'confidential' ? args[1] : null;
  if (cmd === 'confidential' && !op) return cx.registry(env).confidential.join('\n') || 'No confidential folders listed. Add them: codex confidential add <folder>…';
  if (op && op !== 'add' && op !== 'remove') throw new Error('usage: codex confidential [add|remove <folder>… [--yes]]');
  if (cmd === 'barrier' && !['on', 'off'].includes(args[1])) return `${BARRIER}\n\nNow: ${cx.registry(env).barrier ? 'on' : 'off'}. Change it with \`codex barrier on|off\` (a diff; add --yes to apply).`;
  if (!['remove', 'barrier'].includes(cmd) && !op && !project) throw new Error('run this in a camp project (no .claude/PmCamp.persona.md up to the git root)');
  if (cmd === 'status') return status(project, env);
  if (cmd === 'decline') {
    const reg = cx.registry(env), main = cx.mainCheckout(project);
    if (!reg.declined.includes(main)) reg.declined.push(main);
    reg.projects = reg.projects.filter((d) => d !== main);
    saveRegistry(reg, env);
    return 'Noted: Codex support declined for this project (nothing written to the repo).';
  }
  if (!['install', 'remove', 'barrier', 'confidential'].includes(cmd)) throw new Error('usage: node camp.js codex install [--yes] [--force] | status | remove [--project] [--yes] | decline | barrier [on|off [--yes]] | confidential [add|remove <folder>… [--yes]]');
  if (cmd === 'install') {
    const v = codexVersion(env);
    if (!v) throw new Error('Codex CLI not found on PATH. Install it and run `codex login` first.');
    if (camp.cmp(v, MIN_CODEX) < 0) throw new Error(`Codex CLI ${v} is older than ${MIN_CODEX}, the oldest version camp supports. Run \`codex update\`.`);
  }
  const asks = cmd === 'install' && cx.registry(env).barrier === undefined;
  const todo = cmd === 'barrier' ? barrierPlan(args[1] === 'on', env) : op ? confidentialPlan(op, args.slice(2).filter((a) => !a.startsWith('--')), env) : cmd === 'install' ? installPlan(project, env, { force: args.includes('--force') }) : removePlan(project || cwd, env, { projectOnly: args.includes('--project') });
  const text = show(todo);
  if (!todo.plan.length) return `${text}${text ? '\n\n' : ''}Nothing to change.${asks && yes ? `\n\n${await askBarrier(env, ask)}` : ''}`;
  if (!yes) return `${text}\n\nNothing written yet. Re-run with --yes to apply (every file is backed up first).${asks ? ' The read barrier is a separate question: off unless you say yes.' : ''}`;
  const backup = apply(todo, env);
  const after = cmd === 'barrier' || op ? '\nCheck it with `codex status`. A new worktree outside a listed folder needs another `codex install`.' : cmd === 'install'
    ? !todo.plan.some((x) => x.file === places(env).hooks) ? '\nThe hook entries did not change, so your approval still counts.' : `\nLast step, once: open plain \`codex\` in this project and approve the three "camp" hooks when it asks (approving inside \`codex -p ${cx.PROFILE}\` counts only for that profile). Then start with \`codex -p ${cx.PROFILE}\`.`
    : '\nLeft alone: `.camp/` folders in your projects, and Codex\'s own record of past approvals (useless without the hooks).';
  const done = `${text}\n\nDone. Backup: ${backup}${after}`;
  if (!asks) return done;
  if (ask) console.log(done);
  const answer = await askBarrier(env, ask);
  return ask ? answer : `${done}\n\n${answer}`;
}

module.exports = { BARRIER, PROFILE, barrier, barrierPlan, confidentialPlan, askBarrier, locate, tomlSet, tomlDelete, mergeHooks, dropHooks, hookGroups, places, shipped, copyState, installPlan, removePlan, apply, show, diff, status, main };
