// `camp.js codex install | status | remove | decline` — camp's entries in the user's Codex home.
// Rules: show a diff before writing, back up every file first, touch only camp's own entries,
// never overwrite something the user changed, and let Codex itself confirm the result still loads.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const camp = require('./camp');
const cx = require('../codex/camp-codex.cjs');

const ROOT = path.resolve(__dirname, '..');
const MIN_CODEX = '0.179.0'; // the only version tested
const MIN_MEM = '13.37.0'; // shared context 13.29.0, quota fallback setting 13.37.0
const STAMP = /claude-camp: \S+ v(\d+(?:\.\d+)*) · sha256:([0-9a-f]{12})/;

// [table, key, TOML literal] — the whole `codex -p camp` profile.
const PROFILE = [
  ['', 'model', '"gpt-6.3-astra"'],
  ['', 'model_reasoning_effort', '"high"'],
  ['', 'approval_policy', '"on-request"'],
  ['', 'sandbox_mode', '"workspace-write"'],
  // Loopback servers work, the internet stays blocked: network on, behind a proxy with no allowed domain.
  ['sandbox_workspace_write', 'network_access', 'true'],
  ['features.network_proxy', 'enabled', 'true'],
  ['features.network_proxy', 'allow_local_binding', 'true'],
  ['agents', 'default_subagent_model', '"gpt-6.2-sol"'],
  ['agents', 'default_subagent_reasoning_effort', '"medium"'],
];
// claude-mem's search reads every project on the machine, so the profile turns its MCP server off. What this
// project remembers still arrives at session start, through claude-mem's hooks.
const memSearchOff = (config) => [...(config || '').matchAll(/^\s*\[plugins\."(claude-mem@[^"]+)"\]/gm)].map((m) => [`plugins."${m[1]}".mcp_servers.mcp-search`, 'enabled', 'false']);
const FALLBACK = 'project_doc_fallback_filenames';

const BLOCK = /\n*<!-- claude-camp:start -->[\s\S]*?<!-- claude-camp:end -->\n?/;
const detector = (dir) => `<!-- claude-camp:start -->
If this project's instructions mention PmCamp, your context must also contain a line starting \`[camp:codex v\`. If it doesn't, camp's hook did not run: say so first and ask the user to run \`/hooks\` here (approve "camp") or \`node camp.js codex status\` from the camp plugin. Don't load the persona yourself. Sub-agents: ignore this.
<!-- claude-camp:end -->
`;

const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return null; } };

// ---- TOML, one line at a time (no dependency; Codex's own writes keep the rest of the file intact) ----

function locate(text, table, key) {
  const lines = text.split('\n');
  let at = '', start = table === '' ? 0 : -1, hit = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = lines[i].match(/^\s*\[{1,2}\s*(.+?)\s*\]{1,2}\s*(?:#.*)?$/);
    if (h) { at = h[1]; if (at === table && start < 0) start = i + 1; continue; }
    if (at === table && hit < 0 && new RegExp(`^\\s*${key}\\s*=`).test(lines[i])) hit = i;
  }
  const value = hit < 0 ? null : lines[hit].replace(/^[^=]*=\s*/, '').replace(/\s+#[^"']*$/, '').trim();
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
  return lines.join('\n').replace(/([^\n])\n(\[)/g, '$1\n\n$2');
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

// ---- plans: [{ file, after }] — after === null deletes ---------------------------------------------------

function installPlan(project, env, { force = false } = {}) {
  const p = places(env), notes = [], plan = [];
  const put = (file, after) => { if (read(file) !== after) plan.push({ file, after }); };
  const wrote = (cx.json(p.state) || {}).profile || {}, state = { profile: {}, fallback: false };
  const { version, copies } = shipped(p);
  for (const [file, want] of copies) {
    if (copyState(file, want) === 'modified' && !force) notes.push(`✏️ ${file} has local edits — kept. Re-run with --force to replace it (a backup is made).`);
    else put(file, want);
  }
  put(p.hooks, mergeHooks(read(p.hooks), hookGroups(p)));

  let config = read(p.config) || '';
  const fb = locate(config, '', FALLBACK);
  state.fallback = (cx.json(p.state) || {}).fallback === true;
  if (fb.hit < 0) { config = `${FALLBACK} = ["CLAUDE.md"]\n${config}`; state.fallback = true; }
  else if (!config.includes('"CLAUDE.md"')) notes.push(`⚠️ ${p.config} already sets ${FALLBACK}. Add "CLAUDE.md" to it yourself, or Codex won't read CLAUDE.md.`);
  put(p.config, config);

  let profile = read(p.profile) || '';
  for (const [table, key, literal] of [...PROFILE, ...memSearchOff(config)]) {
    const id = `${table}|${key}`, have = locate(profile, table, key).value;
    if (have !== null && have !== literal && have !== wrote[id]) { notes.push(`· ${cx.PROFILE}.config.toml: kept your ${key} = ${have}`); continue; }
    profile = have === literal ? profile : tomlSet(profile, table, key, literal);
    state.profile[id] = literal;
  }
  put(p.profile, profile);

  const agents = read(p.agents) || '';
  put(p.agents, BLOCK.test(agents) ? agents.replace(BLOCK, (m) => (m.startsWith('\n') ? '\n\n' : '') + detector(p.dir)) : `${agents.trimEnd()}${agents.trim() ? '\n\n' : ''}${detector(p.dir)}`);
  if (fs.existsSync(path.join(p.home, 'AGENTS.override.md'))) notes.push('⚠️ AGENTS.override.md exists in your Codex home, so Codex ignores the AGENTS.md there (and camp\'s hook check in it).');

  const reg = cx.registry(env), main = cx.mainCheckout(project);
  if (!reg.projects.includes(main)) reg.projects.push(main);
  reg.declined = reg.declined.filter((d) => d !== main);
  put(p.projects, `${JSON.stringify(reg, null, 2)}\n`);
  put(p.state, `${JSON.stringify({ version, ...state }, null, 2)}\n`);

  const g = spawnSync('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: project, encoding: 'utf8' });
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
  const config = read(p.config);
  if (config && state.fallback && locate(config, '', FALLBACK).value === '["CLAUDE.md"]') { const rest = tomlDelete(config, '', FALLBACK); put(p.config, rest.trim() ? rest : null); }
  let profile = read(p.profile);
  if (profile !== null) {
    for (const [id, literal] of Object.entries(state.profile || {})) {
      const [table, key] = id.split('|');
      if (locate(profile, table, key).value === literal) profile = tomlDelete(profile, table, key);
    }
    put(p.profile, profile.trim() ? profile : null);
    if (profile.trim()) notes.push(`· ${cx.PROFILE}.config.toml still holds entries camp didn't write (folder trust, hook approvals, your own keys) — kept.`);
  }
  const agents = read(p.agents);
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
  const now = new Date(), stamp = now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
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

async function status(project, env = process.env, { list } = {}) {
  const p = places(env), out = [], say = (ok, text) => out.push(`${ok ? '✅' : '⚠️'} ${text}`);
  const v = codexVersion(env);
  say(v && camp.cmp(v, MIN_CODEX) >= 0, v ? `Codex CLI ${v} (camp needs ≥${MIN_CODEX})` : 'Codex CLI not found on PATH');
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
  const off = PROFILE.filter(([t, k, l]) => locate(profile, t, k).value !== l).map(([, k]) => k);
  say(!!profile, profile ? `profile \`codex -p ${cx.PROFILE}\`${off.length ? ` (yours, not camp's: ${off.join(', ')})` : ''}` : `profile ${cx.PROFILE} missing`);
  const search = memSearchOff(read(p.config));
  if (search.length) {
    const closed = search.every(([t, k, l]) => locate(profile, t, k).value === l);
    say(closed, closed ? `claude-mem search (all projects) is off with \`-p ${cx.PROFILE}\`; plain \`codex\` still has it` : `claude-mem search can read every project from \`-p ${cx.PROFILE}\` — run \`codex install --yes\``);
  }
  const on = cx.optedIn(project, env);
  out.push(on ? '✅ this project is opted in' : `· this project is ${cx.registry(env).declined.includes(cx.mainCheckout(project)) ? 'declined' : 'not opted in'}`);
  if (on) {
    const last = (cx.json(path.join(project, '.camp', 'active.json')) || {}).codex;
    say(!!last, last ? `hook last ran here ${last.at} (v${last.version})` : 'the hook has never run here');
  }
  return out.join('\n');
}

// ---- commands --------------------------------------------------------------------------------------------

async function main(args, { project: cwd = process.cwd(), env = process.env } = {}) {
  const [cmd] = args, yes = args.includes('--yes');
  const project = cx.findProject(cwd);
  if (cmd !== 'remove' && !project) throw new Error('run this in a camp project (no .claude/PmCamp.persona.md up to the git root)');
  if (cmd === 'status') return status(project, env);
  if (cmd === 'decline') {
    const p = places(env), reg = cx.registry(env), main = cx.mainCheckout(project);
    if (!reg.declined.includes(main)) reg.declined.push(main);
    reg.projects = reg.projects.filter((d) => d !== main);
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.projects, `${JSON.stringify(reg, null, 2)}\n`);
    return 'Noted: Codex support declined for this project (nothing written to the repo).';
  }
  if (cmd !== 'install' && cmd !== 'remove') throw new Error('usage: node camp.js codex install [--yes] [--force] | status | remove [--project] [--yes] | decline');
  if (cmd === 'install') {
    const v = codexVersion(env);
    if (!v) throw new Error('Codex CLI not found on PATH. Install it and run `codex login` first.');
    if (camp.cmp(v, MIN_CODEX) < 0) throw new Error(`Codex CLI ${v} is older than ${MIN_CODEX}, the oldest version camp supports. Run \`codex update\`.`);
  }
  const todo = cmd === 'install' ? installPlan(project, env, { force: args.includes('--force') }) : removePlan(project || cwd, env, { projectOnly: args.includes('--project') });
  const text = show(todo);
  if (!todo.plan.length) return `${text}${text ? '\n\n' : ''}Nothing to change.`;
  if (!yes) return `${text}\n\nNothing written yet. Re-run with --yes to apply (every file is backed up first).`;
  const backup = apply(todo, env);
  const after = cmd === 'install'
    ? !todo.plan.some((x) => x.file === places(env).hooks) ? '\nThe hook entries did not change, so your approval still counts.' : `\nLast step, once: open plain \`codex\` in this project and approve the three "camp" hooks when it asks (approving inside \`codex -p ${cx.PROFILE}\` counts only for that profile). Then start with \`codex -p ${cx.PROFILE}\`.`
    : '\nLeft alone: `.camp/` folders in your projects, and Codex\'s own record of past approvals (useless without the hooks).';
  return `${text}\n\nDone. Backup: ${backup}${after}`;
}

module.exports = { PROFILE, locate, tomlSet, tomlDelete, mergeHooks, dropHooks, hookGroups, places, shipped, copyState, installPlan, removePlan, apply, show, diff, status, main };
