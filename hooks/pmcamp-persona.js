#!/usr/bin/env node
// SessionStart: inject the project's PmCamp persona into the MAIN session only —
// SessionStart context never reaches sub-agents. No persona file → no output.
// Stop: in projects opted into Codex, note that Claude Code was the last tool active here.
// Silent on any error: a broken hook must never block a session.
const fs = require('fs');
const path = require('path');
const cx = require('../codex/camp-codex.cjs');

// Claude Code swaps additionalContext longer than 10,000 (UTF-16 length) for a 2k-char
// preview + file path. Persona ≤ 9,500 keeps persona + header (+ the switch notice) under that.
const MAX = 9500;
const { STAMP } = cx;

const size = (file) => cx.forTool(fs.readFileSync(file, 'utf8').replace(STAMP, ''), 'claude').length;

function render(file, notice = '') {
  const persona = cx.forTool(fs.readFileSync(file, 'utf8').replace(STAMP, ''), 'claude');
  if (!persona.trim()) return null;
  const out = { hookSpecificOutput: { hookEventName: 'SessionStart' } };
  if (persona.length > MAX) {
    out.hookSpecificOutput.additionalContext = `You are PmCamp, this project's PM. Your persona was NOT injected: ${file} is ${persona.length} chars, over the ${MAX}-char hook limit. Read that file in full now, before anything else, and follow it. Warn the user it must be trimmed below ${MAX} chars.`;
    out.systemMessage = `camp: PmCamp persona is ${persona.length} chars (limit ${MAX}) — not injected; the PM will Read ${file}. Trim it.`;
  } else {
    out.hookSpecificOutput.additionalContext = `PmCamp persona — project instructions for this main session (camp plugin, from .claude/PmCamp.persona.md). They OVERRIDE default behavior; sub-agents never receive them.\n\n${persona}`;
  }
  if (notice) out.hookSpecificOutput.additionalContext += `\n${notice}`;
  return out;
}

if (require.main === module) {
  try {
    process.stdout.on('error', () => {}); // reader gone (timeout) → stay silent
    let input = {};
    try { if (!process.stdin.isTTY) input = JSON.parse(fs.readFileSync(0, 'utf8')); } catch {}
    const project = cx.findProject(process.env.CLAUDE_PROJECT_DIR || process.cwd());
    let notice = '';
    if (project && cx.optedIn(project)) {
      try {
        if (input.hook_event_name !== 'Stop') notice = cx.switchNotice(project, 'claude');
        cx.markActive(project, 'claude', input);
      } catch {}
    }
    const out = project && input.hook_event_name !== 'Stop' && render(path.join(project, '.claude', 'PmCamp.persona.md'), notice);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch {}
}

module.exports = { MAX, STAMP, size, render };
