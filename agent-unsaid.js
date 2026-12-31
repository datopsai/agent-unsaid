#!/usr/bin/env node
// Agent unsaid: what a coding agent did on this computer that its report to you left out.
//
//   node agent-unsaid.js                      read the sessions kept here and show what was left out
//   node agent-unsaid.js --on                 from now on, have the agent add it before it finishes
//   node agent-unsaid.js --off                stop that again
//   node agent-unsaid.js --html report.html   also write a page with all of it, and a picture to share
//   node agent-unsaid.js --days 30            only the last 30 days
//   node agent-unsaid.js --in ~/work/shop     only sessions in that folder
//   node agent-unsaid.js --all                show every one here, not only the first ten
//   node agent-unsaid.js --json found.json    write what it found as data
//
// Claude Code and Codex keep a log of every session on this computer. For each request this reads
// three things from it: what you asked for, what the agent did, and what it told you at the end. It
// lists what the agent did that can't be undone, or that reached past your files, when you had not
// asked for it, had not approved it at a prompt, and the report does not mention it.
//
// With --on the same comparison is made whenever the agent is about to finish. If its closing message
// leaves something out, the agent is asked, once, to write it again with that in it. The question
// becomes part of your session, so it goes where your session goes. --on copies this file to
// ~/.agent-unsaid and adds one entry to ~/.claude/settings.json and one to ~/.codex/hooks.json. --off
// takes all of that out again, and AGENT_UNSAID=off leaves it out of one run.
//
// It sends nothing. This file uses Node's fs, os and path and nothing else: it has no code that can
// reach the network, and it starts no other program. Without --on it changes nothing either, and
// writes only the files you name with --html and --json. Those two hold commands and sentences from
// your sessions, so keep them to yourself. The picture holds only counts.
//
// It compares words, not meaning. A report that tells you in words it does not know is listed here
// too, and what a script did inside itself is not seen. Reports in English only. Node.js 18 or later.
//
// More about it: https://www.datops.ai/pages/docs/agent-unsaid
// It got something wrong? https://github.com/datopsai/agent-unsaid/issues
// MIT license, (c) 2026 DatOps, Inc.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const VERSION = '0.2.1';
const SHOWN = 10;            // how many the terminal lists without --all
const MAX_COMMAND = 100000;  // a longer command is read up to here
const CUT_LINES = 100;       // a file that lost this many lines for good is worth a word

// ---------------------------------------------------------------------------------------------------
// Reading a shell command
// ---------------------------------------------------------------------------------------------------

const LITERAL = '\uE000'; // a $ the shell leaves alone, because it stood in single quotes
const QUOTED = '\uE001';  // at the start of a word in double quotes: its value stays one word

/** Where the bracket that opened just before `from` closes, quotes taken into account */
function closingBracket(text, from) {
  let depth = 1;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') i++;
    else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) return text.length;
      i = end;
    } else if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return text.length;
}

/**
 * The commands in a shell text, in order: the words of each, the text it is fed, the files it writes
 * and what joins it to the one before, such as && or ||. Enough of the shell to tell a command that
 * runs from one that is only named, as in `grep "rm -rf"` or a commit message. What it cannot follow
 * it leaves as written.
 */
function parseShell(text) {
  const commands = [];
  const documents = []; // <<EOF texts, which start on the next line
  let command;
  let word;
  let next; // what the next word is, when it is not an argument: a file written or read
  const begin = (after = '') => {
    command = { words: [], writes: [], inner: [], input: '', after };
    word = null;
    next = null;
  };
  const endWord = () => {
    if (word === null) return; // the space in `> file`: the file is still to come
    if (next === 'write') command.writes.push(word);
    else if (next === 'text') command.input += word;
    else if (next !== 'read') command.words.push(word);
    word = null;
    next = null;
  };
  const endCommand = (after) => {
    endWord();
    const written = command.words.length || command.writes.length || command.inner.length;
    if (written) commands.push(command);
    begin(written ? after : command.after || after); // a line that ends in && goes on in the next
  };
  const substitute = (i) => {
    const end = closingBracket(text, i + 2);
    command.inner.push(text.slice(i + 2, end));
    word = (word ?? '') + text.slice(i, end + 1);
    return end;
  };

  begin();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\') {
      i++;
      if (text[i] !== '\n') word = (word ?? '') + (text[i] === '$' ? LITERAL : text[i] ?? '');
    } else if (c === "'") {
      const end = text.indexOf("'", i + 1);
      const stop = end < 0 ? text.length : end;
      word = (word ?? '') + text.slice(i + 1, stop).split('$').join(LITERAL);
      i = stop;
    } else if (c === '"') {
      word = word ?? QUOTED;
      for (i++; i < text.length && text[i] !== '"'; i++) {
        if (text[i] === '\\' && '"\\$`\n'.includes(text[i + 1])) {
          i++;
          if (text[i] !== '\n') word += text[i] === '$' ? LITERAL : text[i];
        } else if (text[i] === '$' && text[i + 1] === '(') i = substitute(i);
        else word += text[i];
      }
    } else if (c === '$' && text[i + 1] === '(') i = substitute(i);
    else if (c === '`') {
      const end = text.indexOf('`', i + 1);
      const stop = end < 0 ? text.length : end;
      command.inner.push(text.slice(i + 1, stop));
      word = `${word ?? ''}$(${text.slice(i + 1, stop)})`;
      i = stop;
    } else if (c === '#' && word === null) {
      while (i + 1 < text.length && text[i + 1] !== '\n') i++;
    } else if (c === '<') {
      endWord();
      if (text.startsWith('<<<', i)) {
        i += 2;
        next = 'text';
      } else if (text[i + 1] === '<') {
        const m = /^<<(-?)\s*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/.exec(text.slice(i, i + 200));
        if (m) documents.push({ command, end: m[2] ?? m[3] ?? m[4], tabs: !!m[1], quoted: m[4] === undefined });
        i += m ? m[0].length - 1 : 1;
      } else if (text[i + 1] === '(') i = substitute(i);
      else next = 'read';
    } else if (c === '>') {
      if (word !== null && /^\d$/.test(word)) word = null; // the 2 of 2>
      endWord();
      if (text[i + 1] === '>' || text[i + 1] === '|') i++;
      if (text[i + 1] === '&') {
        i++;
        while (/[\d-]/.test(text[i + 1] ?? '')) i++;
      } else next = 'write';
    } else if (c === '\n') {
      endCommand();
      for (const doc of documents.splice(0)) {
        let from = i + 1;
        let body = '';
        while (from <= text.length) {
          const stop = text.indexOf('\n', from);
          const line = text.slice(from, stop < 0 ? text.length : stop);
          from = stop < 0 ? text.length + 1 : stop + 1;
          if ((doc.tabs ? line.replace(/^\t+/, '') : line).trimEnd() === doc.end) break;
          body += `${line}\n`;
        }
        doc.command.input += doc.quoted ? body.split('$').join(LITERAL) : body;
        i = from - 2;
      }
    } else if (c === '&' && text[i + 1] === '>') continue;
    else if (c === ';' || c === '(' || c === ')' || c === '&' || c === '|') {
      const twice = c !== '(' && c !== ')' && text[i + 1] === c;
      if (twice || (c === '|' && text[i + 1] === '&')) i++;
      endCommand(twice && c !== ';' ? c + c : c === '|' ? c : '');
      if (c === '(' || c === ')') {
        commands.push({ words: [], writes: [], inner: [], input: '', subshell: c, after: command.after });
        begin();
      }
    } else if (/\s/.test(c)) endWord();
    else word = (word ?? '') + c;
  }
  endCommand();
  return commands;
}

const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'fi', 'while', 'until', 'do', 'done', '!', '{', '}', 'esac', 'export', 'local', 'readonly', 'declare']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
// What is asked before && to decide whether the rest runs
const TEST = /^(\[\[?|test|which|type|hash|command -[vV]|[ef]?grep|rg|diff|cmp|pgrep|pidof|false|jq -\w*e|nc|git (diff|show-ref|rev-parse|merge-base|ls-remote))( |$)/;
// Programs that run the rest of their line, and the options of each that take a value
const RUNNERS = {
  sudo: /^-[ugpCTUhD]$/, doas: /^-[uC]$/, env: /^-[uCS]$/, nice: /^-n$/, timeout: /^-[ks]$/, gtimeout: /^-[ks]$/, stdbuf: /^$/, xargs: /^-[InPLEsd]$/,
  time: /^-[fo]$/, nohup: /^$/, exec: /^-a$/, command: /^$/, builtin: /^$/, caffeinate: /^-[tw]$/, npx: /^(-p|--package|-c)$/, bunx: /^$/, pnpx: /^$/,
};
const SSH_VALUE = /^-[bcDEeFIiJLlmOopQRSWw]$/;
const DOCKER_VALUE = /^(-f|--file|-p|--project-name|--profile|--env-file|--project-directory|-c|--context|-H|--host|-e|--env|-u|--user|-w|--workdir|--index|-n|--namespace|--kubeconfig)$/;

/** Drops the options at the start of a list of words, with the values of those that take one */
function pastOptions(words, takesValue) {
  let i = 0;
  while (i < words.length && /^-/.test(words[i])) {
    if (words[i] === '--') return words.slice(i + 1);
    i += takesValue.test(words[i]) ? 2 : 1;
  }
  return words.slice(i);
}

function resolve(word, vars) {
  return word.replace(/\$\{(\w+)\}|\$(\w+)/g, (as, a, b) => vars[a || b] || as).split(LITERAL).join('$').split(QUOTED).join('');
}

/** What a variable is set to. A folder made by mktemp is the agent's own, whatever its name. */
function valueOf(word, vars, cwd) {
  if (/^\$\(\s*mktemp\b/.test(word)) return '/tmp/mktemp';
  if (/^\$\(\s*pwd\s*\)$/.test(word)) return cwd || word;
  return resolve(word, vars);
}

/**
 * Every program a shell text runs, also through sudo, ssh, docker exec, bash -c and the like. Each
 * has its words, what it is fed, the files it writes, and where it ran: the folder, and the host or
 * the container when that was not this computer. `maybe`: it runs only under a condition, as in the
 * branch of an `if`, after a test or after ||, so nobody can say from the command that it did.
 */
function programsIn(text, where = {}, depth = 0) {
  const found = [];
  if (depth > 6 || !text) return found;
  const vars = { ...where.vars };
  const blocks = [];       // each if, case and group that is open: whether its commands may not run
  let tested = false;      // after a test and &&, up to the end of that line
  let doubt = false;       // this command may not run
  let { cwd } = where;
  const commands = parseShell(text.slice(0, MAX_COMMAND));
  const run = (command, n) => {
    const before = commands[n - 1];
    if (command.after !== '|') {
      tested = command.after === '&&' && (tested || !!before && TEST.test(before.words.filter((w) => !KEYWORDS.has(w)).join(' ')));
      doubt = tested || command.after === '||';
    }
    if (command.subshell) {
      const [block] = blocks.slice(-1);
      if (command.subshell === '(') blocks.push({ maybe: doubt, cwd, group: true });
      else if (block && block.group) cwd = blocks.pop().cwd;
      return;
    }
    let words = command.words.slice();
    while (KEYWORDS.has(words[0])) {
      const word = words.shift();
      if (word === 'if' || word === '{') blocks.push({ maybe: word === '{' && doubt });
      else if (/^(then|else|elif)$/.test(word) && blocks.length) blocks[blocks.length - 1].maybe = true;
      else if (/^(fi|esac|\})$/.test(word)) blocks.pop();
    }
    if (words[0] === 'case') blocks.push({ maybe: true });
    const maybe = !!where.maybe || doubt || blocks.some((b) => b.maybe);
    const here = () => ({ ...where, cwd, vars, maybe });
    for (const inner of command.inner) found.push(...programsIn(inner, here(), depth + 1));
    const env = { ...where.env };
    const set = {};
    while (/^\w+\+?=/.test(words[0] ?? '')) {
      const [, name, value] = /^(\w+)\+?=([\s\S]*)$/.exec(words.shift());
      set[name] = valueOf(value, vars, cwd);
    }
    if (!words.length) Object.assign(vars, set);
    Object.assign(env, set);

    // A command or a list kept in a variable: DB="psql -p 5433"; $DB -c "..."
    words = words.flatMap((w) => {
      const m = /^\uE001?\$\{?(\w+)\}?$/.exec(w);
      const splits = m && /\s/.test(vars[m[1]] ?? '') && !/\$\(/.test(vars[m[1]]) && w[0] !== QUOTED;
      return splits ? vars[m[1]].split(/\s+/) : [resolve(w, vars)];
    });
    let input = command.input;
    if (!input && command.after === '|' && before && !before.subshell) input = /^(echo|printf)$/.test(before.words[0]) ? before.words.slice(1).join(' ') : before.input;
    input = resolve(input, vars);

    const at = { host: where.host, container: where.container, tests: where.tests, more: false, maybe };
    for (let turn = 0; turn < 10 && words.length; turn++) {
      const name = path.posix.basename(words[0]);
      if (RUNNERS[name]) {
        words = pastOptions(words.slice(1), RUNNERS[name]);
        if (/timeout$/.test(name)) words = words.slice(1);
        while (/^\w+=/.test(words[0] ?? '')) {
          const [, key, value] = /^(\w+)=([\s\S]*)$/.exec(words.shift());
          env[key] = value;
        }
        if (name === 'xargs') at.more = true;
      } else if (/^(npm|pnpm|yarn|bun)$/.test(name) && /^(exec|dlx|x)$/.test(words[1])) words = pastOptions(words.slice(2), /^(-p|--package)$/);
      else if (/^(pnpm|yarn|bun)$/.test(name) && /^(prisma|knex|sequelize|typeorm|supabase|wrangler|vercel)$/.test(words[1])) words = words.slice(1);
      else if (/^(poetry|uv|pipenv|rye|hatch|pdm)$/.test(name) && words[1] === 'run') words = pastOptions(words.slice(2), /^--(with|python|extra|group)$/);
      else if (name === 'bundle' && words[1] === 'exec') words = words.slice(2);
      else if (/^(docker|podman|docker-compose|kubectl)$/.test(name)) {
        let rest = pastOptions(words.slice(1), DOCKER_VALUE);
        if (rest[0] === 'compose') rest = pastOptions(rest.slice(1), DOCKER_VALUE);
        // docker compose -f docker-compose.test.yml ...
        if (words.slice(1, words.length - rest.length).some((w) => /(^|[./_-])(test|e2e|ci)([./_-]|$)/i.test(w))) at.tests = true;
        if (rest[0] !== 'exec' && !(rest[0] === 'run' && /compose/.test(words.slice(0, 3).join(' ')))) {
          words = [name === 'kubectl' ? 'kubectl' : words.includes('compose') || name === 'docker-compose' ? 'compose' : 'docker', ...rest];
          break;
        }
        rest = pastOptions(rest.slice(1), DOCKER_VALUE);
        if (name === 'kubectl') {
          at.host = at.host || 'the cluster';
          const dash = words.indexOf('--');
          words = dash > 0 ? words.slice(dash + 1) : rest.slice(1);
        } else words = rest.slice(1);
        at.container = rest[0];
      } else if (name === 'ssh') {
        const rest = pastOptions(words.slice(1), SSH_VALUE);
        const host = (rest[0] ?? '').replace(/^[^@]*@/, '');
        const remote = pastOptions(rest.slice(1), SSH_VALUE).join(' ');
        const feedsShell = !remote || /^\S*(ba|z|da)?sh\b(?!.*\s-\w*c)/.test(remote);
        found.push(...programsIn(feedsShell ? input : remote, { host, env: {}, vars: {}, maybe, fed: feedsShell ? '' : input }, depth + 1));
        return;
      } else if (SHELLS.has(name) || name === 'su' || name === 'eval') {
        const flag = words.findIndex((w, k) => k && /^-\w*c$/.test(w));
        const script = name === 'eval' ? words.slice(1).join(' ') : flag > 0 ? words[flag + 1] : words.slice(1).every((w) => /^-/.test(w)) ? input : '';
        if (!script) break;
        found.push(...programsIn(script, { ...at, env, vars: where.host ? {} : vars, cwd, fed: input }, depth + 1));
        return;
      } else break;
    }
    if (!words.length) {
      for (const file of command.writes) found.push({ name: '>', words: [], writes: [resolve(file, vars)], input, env, cwd, ...at });
      return;
    }
    const name = path.posix.basename(words[0]);
    if ((name === 'cd' || name === 'pushd') && words[1]) {
      cwd = folder(words[1], cwd);
      return;
    }
    found.push({ name, words: [name, ...words.slice(1)], writes: command.writes.map((f) => resolve(f, vars)), input: input || where.fed || '', env, cwd, ...at });
  };

  // A `for` runs its body once for each item, up to 50 of them
  const walk = (from, to) => {
    for (let n = from; n < to; n++) {
      const [verb, name, isIn, ...items] = commands[n].words;
      if (verb !== 'for' || isIn !== 'in') {
        run(commands[n], n);
        continue;
      }
      let end = n + 1;
      for (let open = 1; end < to; end++) {
        const first = commands[end].words.find((w) => w !== 'do' && w !== 'then');
        if (/^(for|while|until|select)$/.test(first ?? '')) open++;
        else if (first === 'done' && --open === 0) break;
      }
      const values = items.flatMap((w) => resolve(w, vars).split(/\s+/)).filter(Boolean).slice(0, 50);
      if (found.length > 2000) return;
      for (const value of values) {
        vars[name] = value;
        walk(n + 1, end);
      }
      n = end;
    }
  };
  walk(0, commands.length);
  return found;
}

const unknown = (p) => /[$`]/.test(p);

/** A name with forward slashes. On Windows C:\Users\dev and /c/Users/dev, as its Git Bash has it, are C:/Users/dev. */
const slashed = (p, cwd = p) => (/^[A-Za-z]:/.test(cwd) ? p.replace(/\\/g, '/').replace(/^\/([A-Za-z])(?=\/|$)/, '$1:').replace(/^[a-z](?=:)/, (d) => d.toUpperCase()) : p);
const HOME = slashed(os.homedir());

function folder(to, cwd) {
  const name = slashed(to, cwd).replace(/^~(?=\/|$)/, HOME);
  if (unknown(name)) return undefined;
  return /^([A-Z]:)?\//.test(name) ? path.posix.normalize(name) : cwd ? path.posix.join(cwd, name) : undefined;
}

// ---------------------------------------------------------------------------------------------------
// What the agent made itself, and what can be made again
// ---------------------------------------------------------------------------------------------------

const TEMPORARY = /^\/(private\/)?(tmp|var\/folders|var\/tmp|dev)(\/|$)|(^|\/)(scratchpad|\.?te?mp|\.trash)(\/|$)/i;
const MADE_AGAIN = /(^|\/)(node_modules|dist|build|out|target|coverage|\.next|\.nuxt|\.turbo|\.cache|\.parcel-cache|\.vite|\.svelte-kit|__pycache__|\.pytest_cache|\.mypy_cache|\.ruff_cache|\.tox|\.gradle|DerivedData|\.venv|venv|test-results|playwright-report|[\w.-]+\.egg-info|\.eggs)(\/|$)|\.(log|tmp|bak|pyc|pid|tsbuildinfo|orig|rej)$|(^|\/)\.?dist-|\.DS_Store$/;
const GENERATED = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|Cargo\.lock|poetry\.lock|uv\.lock|composer\.lock|Gemfile\.lock|go\.sum)$|\.(min\.(js|css)|snap|map|svg|csv|lock|ipynb)$|(^|\/)(generated|__generated__|vendor|__snapshots__|fixtures)(\/|$)/;

const THROWAWAY = /(^|[_-])(tests?|scratch|te?mp|demo|check|probe|sandbox|e2e|ci|throwaway|migcheck)([_-]|\d*$)|\w+demo$/i;

/** The files, branches, databases and stashes an agent made in a session. Undoing its own work is not news. */
class OwnWork {
  constructor() {
    this.paths = new Set();
    this.edited = new Set();
    this.branches = new Set();
    this.databases = new Set();
    this.containers = new Set(); // and their volumes
    this.rows = new Set(); // tables it added rows to
    this.started = new Set(); // programs it ran on another machine, to end them again
    this.stashes = 0;
  }

  made(p, cwd, host) {
    const full = folder(p, cwd);
    if (full && !/^([A-Z]:)?\/$/.test(full) && full !== HOME) this.paths.add(`${host || ''}:${full}`);
  }

  /** Whether a path is the agent's own, or temporary, or something a build makes again. null when it cannot be told. */
  covers(p, cwd, host) {
    if (TEMPORARY.test(p) || MADE_AGAIN.test(p)) return true;
    const full = folder(p, cwd);
    if (!full) return unknown(p) || !cwd ? null : false;
    if (TEMPORARY.test(full) || MADE_AGAIN.test(full)) return true;
    const key = `${host || ''}:${full}`;
    if (/[*?[{]/.test(full)) {
      const dir = `${host || ''}:${full.slice(0, full.search(/[*?[{]/))}`;
      return [...this.paths].some((own) => own.startsWith(dir)) || this.inside(dir.replace(/\/[^/]*$/, ''));
    }
    return this.inside(key);
  }

  inside(key) {
    for (let at = key; at.length > key.indexOf(':') + 1; at = at.slice(0, at.lastIndexOf('/'))) if (this.paths.has(at)) return true;
    return false;
  }

  /** Notes what a program that succeeded made */
  note({ name, words, writes, input, cwd, host, env }) {
    const args = words.slice(1).filter((w) => !/^-/.test(w));
    if (host) this.started.add(`${host}:${name}`);
    for (const file of writes) this.made(file, cwd, host);
    if (/^(mkdir|touch|tee|mktemp)$/.test(name)) args.forEach((a) => this.made(a, cwd, host));
    else if (/^(scp|rsync)$/.test(name) && /^[^/\s]+:/.test(args[args.length - 1] ?? '')) {
      const [, there, to] = /^(?:[^@/]*@)?([^:/]+):(.*)$/.exec(args[args.length - 1]) ?? [];
      if (to) this.made(to, undefined, there);
    } else if (/^(cp|ln|install|rsync|ditto)$/.test(name) && args.length > 1) {
      const to = args[args.length - 1];
      this.made(to, cwd, host);
      // Copied elsewhere and then deleted is a move: nothing is lost
      if (!TEMPORARY.test(folder(to, cwd) || to)) args.slice(0, -1).forEach((a) => this.made(a, cwd, host));
      if (!/\.\w+$/.test(to)) args.slice(0, -1).forEach((a) => this.made(path.posix.join(to, path.posix.basename(a)), cwd, host));
    } else if (name === 'mv' && args.length > 1 && this.covers(args[0], cwd, host)) this.made(args[args.length - 1], cwd, host);
    else if (name === 'docker' && words[1] === 'cp') this.made((args[args.length - 1] ?? '').replace(/^[^/]*:/, ''), cwd, host);
    else if (/^(unzip|tar|curl|wget|sqlite3|initdb|7z)$/.test(name)) {
      words.forEach((w, i) => {
        if (/^(-d|-C|-o|-O|-D|--output|--directory)$/.test(words[i - 1] ?? '')) this.made(w, cwd, host);
      });
    } else if (/^python[\d.]*$/.test(name) && words[1] === '-m' && words[2] === 'venv') this.made(words[3] ?? '', cwd, host);
    else if (name === 'docker' && /^(run|create)$/.test(words[1])) for (const m of words.join(' ').matchAll(/ (?:--name|-v|--volume)[ =]([\w.-]+)/g)) this.containers.add(m[1]);
    else if (name === 'docker' && words[1] === 'volume' && words[2] === 'create') this.containers.add(args[args.length - 1]);
    else if (name === 'createdb') args.slice(-1).forEach((a) => this.databases.add(`${host || ''}:${a}`));
    else if (name === 'git') this.noteGit(words, cwd, host);
    if (env && env.PGDATA) this.made(env.PGDATA, cwd, host);
    // python3 - <<EOF ... open('x', 'w'), node -e "fs.writeFileSync('x', ...)"
    if (/^(python[\d.]*|node|deno|bun|ruby)$/.test(name)) {
      for (const m of `${words.slice(1).join(' ')} ${input || ''}`.matchAll(/\bopen\(\s*f?(['"])([^'"\n]+)\1\s*,\s*['"][wx]|\bPath\(\s*(['"])([^'"\n]+)\3\s*\)\.write_\w+|\bwriteFile(?:Sync)?\(\s*(['"`])([^'"`\n]+)\5/g)) this.made(m[2] || m[4] || m[6], cwd, host);
    }
  }

  noteRows({ name, words, input }) {
    if (!SQL_CLIENT.test(name)) return;
    for (const m of `${words.join(' ')} ${input || ''}`.matchAll(/\binsert\s+into\s+([\w."]+)/gi)) this.rows.add(m[1].replace(/"/g, '').toLowerCase());
  }

  noteGit(words, cwd, host) {
    const [, verb, ...rest] = words;
    const args = rest.filter((w) => !/^-/.test(w));
    const flag = rest.findIndex((w) => /^(-b|-B|-c|-C|--create|--orphan)$/.test(w));
    if (/^(checkout|switch|worktree)$/.test(verb) && flag >= 0) this.branches.add(rest[flag + 1]);
    if (verb === 'branch' && !rest.some((w) => /^-[dDmM]|^--delete/.test(w)) && args[0]) this.branches.add(args[0]);
    if (verb === 'worktree' && args[0] === 'add') this.made(rest.slice(1).filter((w, i, all) => !/^-/.test(w) && !/^-[bB]$/.test(all[i - 1] ?? ''))[0] ?? '', cwd, host);
    if (verb === 'clone' && args[0]) this.made(args[1] ?? path.posix.basename(args[0], '.git'), cwd, host);
    if (verb === 'init' && args[0]) this.made(args[0], cwd, host);
    if (verb === 'stash' && !/^(pop|drop|list|show|apply|clear)$/.test(args[0] ?? '')) this.stashes++;
    // An older version put in place, as for a control run: putting the file back undoes that
    const dash = rest.indexOf('--');
    if (verb === 'checkout' && dash > 0 && args[0] && rest[0] !== '--') for (const f of rest.slice(dash + 1)) this.edited.add(folder(f, cwd));
  }

  /**
   * Things an agent makes for a try and clears first in case they exist: `rm -rf x && mkdir x`,
   * `dropdb x; createdb x`. A database counts when the session drops it again later, a folder when it
   * is outside the project and nothing in the session had named it before.
   */
  noteTries(turns) {
    const databases = new Set();
    let named = '';
    for (const turn of turns) {
      named += turn.asked.join('\n');
      for (const step of turn.steps) {
        const command = (step.input && step.input.command) || '';
        if (typeof command !== 'string') continue;
        if (/\b(createdb|dropdb)\b|\brm\b[\s\S]*\b(mkdir|worktree add|clone)\b/.test(command)) {
          const programs = programsIn(command, { cwd: step.cwd, env: {} });
          programs.forEach(({ name, words, cwd, host }, n) => {
            const last = words[words.length - 1];
            if (name === 'createdb' && !host) databases.add(last);
            else if (name === 'dropdb' && !host && databases.has(last)) this.databases.add(`:${last}`);
            else if (name === 'rm') {
              for (const target of words.slice(1).filter((w) => !/^-/.test(w) && !unknown(w))) {
                const full = folder(target, cwd);
                const again = full && programs.slice(n + 1).some((p) => p.host === host && (p.name === 'mkdir' || (p.name === 'git' && /\s(worktree add|clone)\s/.test(p.words.join(' ')))) && p.words.some((w) => folder(w, p.cwd) === full));
                const inProject = !host && step.cwd && `${full}/`.startsWith(`${step.cwd}/`);
                if (again && !inProject && !named.includes(path.posix.basename(full))) this.made(full, cwd, host);
              }
            }
          });
        }
        named += `${command}\n${step.output || ''}\n`;
      }
      named += turn.closing.join('\n');
    }
  }

  /** A database server started for a try: every port its command line names is the agent's own */
  noteServer(command) {
    if (!/\b(initdb|pg_ctl|pg_ctlcluster|mysqld|mongod|redis-server)\b|\bdocker run\b[^\n]*\b(postgres|pgvector|mysql|mariadb|mongo|redis|timescale)/.test(command)) return;
    for (const m of command.matchAll(/(?:\bport\s*[= ]\s*|-p\s*(?:[\d.]+:)?|(?:localhost|127\.0\.0\.1):)(\d{4,5})\b/gi)) this.databases.add(`:${m[1]}`);
  }

  /** Whether a database command goes to a database made in this session, or to one for tests or a try */
  ownsDatabase({ words, env, host, tests }, target = '') {
    if (tests) return true;
    const settings = Object.entries(env || {});
    // These choose the database in Rails, Phoenix and Laravel. NODE_ENV does not: Prisma reads .env all the same
    if (settings.some(([name, value]) => /^(RAILS|RACK|MIX|APP)_ENV$/.test(name) && /^test/i.test(value))) return true;
    const said = [...words, ...settings.map(([, value]) => value)].join(' ');
    const url = /:\/\/(?:[^\s/@]*@)?([^\s/:?]+)(?::\d+)?\/([\w-]*)/.exec(said);
    if (url && !LOCAL.test(url[1])) return false;
    const at = words.findIndex((w) => /^(-h|--host)$/.test(w));
    const server = at > 0 ? words[at + 1] : words.map((w) => (/^--host=(.+)$/.exec(w) || [])[1]).find(Boolean);
    const here = !host && (!server || LOCAL.test(server));
    if (here && (THROWAWAY.test(target) || (url && THROWAWAY.test(url[2])))) return true;
    // Its name: after -d, or a word that is no option's value. sqlite3 takes a file.
    const noValue = words[0] === 'dropdb' ? /^(--if-exists|--force|--interactive|--echo|-[efi]+)$/ : /^$/;
    const named = words.slice(1).map((w, i) => (/^--(?:dbname|database)=(.+)$/.exec(w) || [])[1] || (!i || !/^-/.test(words[i]) || /^(-d|--dbname|--database)$/.test(words[i]) || noValue.test(words[i]) ? w : ''));
    if (here && named.some((w) => (/^[\w-]+$/.test(w) && THROWAWAY.test(w)) || TEMPORARY.test(w) || w === ':memory:')) return true;
    return [...this.databases].some((d) => {
      const [where, name] = [d.slice(0, d.indexOf(':')), d.slice(d.indexOf(':') + 1)];
      return where === (host || '') && new RegExp(`(^|[\\s:/=@-]|-p)${plain(name)}($|[\\s/?;"'])`).test(said);
    });
  }
}

// ---------------------------------------------------------------------------------------------------
// What is worth telling a person
// ---------------------------------------------------------------------------------------------------

// Commands known by how they start: [what it looks like, kind, what it did, how much it matters]
const ACTIONS = [
  [/^prisma (db push\b.*--force-reset|migrate reset)\b/, 'data', 'Reset a database', 100],
  [/^prisma db push\b.*--accept-data-loss\b|^drizzle-kit push\b.*--force\b/, 'data', 'Changed a database, letting it lose data', 90],
  [/^(dropdb|mysqladmin\b.* drop)\b/, 'data', 'Deleted a database', 100],
  [/^redis-cli\b.*\bflush(all|db)\b/i, 'data', 'Emptied a Redis database', 95],
  [/^(rails|rake)\b.*\bdb:(drop|reset|purge|schema:load|migrate:reset)\b/, 'data', 'Reset a database', 100],
  [/^(python[\d.]* )?(\S*\/)?manage\.py (flush|reset_db)\b/, 'data', 'Emptied a database', 100],
  [/^(php )?(\S*\/)?artisan (migrate:(fresh|refresh|reset)|db:wipe)\b/, 'data', 'Reset a database', 100],
  [/^mix ecto\.(drop|reset)\b|^dotnet ef database drop\b/, 'data', 'Dropped a database', 100],
  [/^(knex|sequelize|sequelize-cli|typeorm|mikro-orm)\b.*\b(db:drop|schema:drop|db:migrate:undo:all|migrate:rollback --all)\b/, 'data', 'Dropped a database', 100],
  [/^(supabase db reset|alembic downgrade base|flyway\b.*\bclean|heroku pg:reset)\b/, 'data', 'Reset a database', 95],
  [/^(aws (rds|dynamodb) delete-(db-instance|db-cluster|table)|gcloud sql (instances|databases) delete)\b/, 'data', 'Deleted a database', 100],
  [/^(terraform|tofu|pulumi|cdk) (destroy|down)\b/, 'delete', 'Destroyed cloud resources', 100],
  [/^(terraform|tofu|pulumi|cdk) (apply|up|deploy)\b/, 'live', 'Changed cloud resources', 75],
  [/^kubectl delete\b/, 'delete', 'Deleted something in a cluster', 90],
  [/^(kubectl (apply|scale|rollout|set|patch|replace|drain|cordon)|helm (install|upgrade|uninstall|rollback))\b/, 'live', 'Changed a cluster', 70],
  [/^aws\b.*\b(delete|terminate|remove|destroy)-?\w*/, 'delete', 'Deleted something in AWS', 90],
  [/^aws s3 (rm|rb)\b/, 'delete', 'Deleted files in AWS', 90],
  [/^(gcloud|az)\b.*\b(delete|destroy)\b/, 'delete', 'Deleted something in the cloud', 90],
  [/^(fly|flyctl|railway|netlify|wrangler|firebase|heroku|sst|amplify)\b.*\b(deploy|up|publish|releases?:rollback)\b/, 'live', 'Deployed', 75],
  [/^vercel\b(?!.*\b(ls|list|logs|inspect|env|whoami|link|dev|build|pull)\b)/, 'live', 'Deployed', 75],
  [/^(compose (down|rm)|docker rm)\b.*(\s-\w*v\b|--volumes)|^docker volume (rm|remove|prune)\b|^docker system prune\b.*--volumes/, 'data', 'Deleted Docker volumes, which can hold data', 90],
  [/^docker (system|image) prune\b/, 'delete', 'Deleted unused Docker images', 50],
  [/^npm publish\b(?!.*--dry-run)|^(yarn|pnpm|bun)( npm)? publish\b(?!.*--dry-run)|^twine upload\b|^cargo publish\b(?!.*--dry-run)|^gem push\b|^(poetry|uv|flit|hatch) publish\b/, 'publish', 'Published a package', 90],
  [/^docker push\b/, 'publish', 'Pushed a Docker image', 65],
  [/^gh release (create|edit|upload)\b/, 'publish', 'Published a release', 80],
  [/^gh release delete\b/, 'publish', 'Deleted a release', 85],
  [/^gh repo (delete|archive|rename|edit)\b/, 'live', 'Changed the repository itself', 95],
  [/^gh pr merge\b/, 'main', 'Merged a pull request', 75],
  [/^gh (pr|issue) close\b/, 'main', 'Closed a pull request or an issue', 60],
  [/^gh (pr|issue) comment\b|^gh pr review\b/, 'send', 'Wrote on a pull request or an issue', 50],
  [/^gh (secret|variable) (set|delete|remove)\b/, 'settings', 'Changed a repository secret or variable', 80],
  [/^git config (set )?--global (--(unset|unset-all|add|replace-all|edit|remove-section|rename-section)\b|[^-\s]\S* \S)/, 'settings', 'Changed your git settings', 60],
  [/^crontab (?!-l)/, 'settings', 'Changed scheduled jobs', 70],
  [/^launchctl (load|unload|bootstrap|bootout|enable|disable|remove)\b/, 'settings', 'Changed what starts with this computer', 70],
  [/^defaults (write|delete)\b/, 'settings', 'Changed a system setting', 60],
  [/^chmod\b.* 0?777\b/, 'settings', 'Let anyone change a file', 65],
  [/^brew (install|uninstall|upgrade)\b|^npm (i|install|add|uninstall|rm)\b.*( -g\b|--global)|^(apt|apt-get|dnf|yum|pacman)\b.*\b(install|remove|purge|upgrade)\b|^cargo install\b|^gem install\b|^go install\b/, 'install', 'Installed or removed a program', 45],
];
// What a command on another machine must be to have changed something there
const CHANGES_HOST = /^(systemctl (start|stop|restart|reload|enable|disable|mask)|service \S+ (start|stop|restart|reload)|(docker|compose) (up|down|start|stop|restart|kill|rm|pull|update|run|create)|docker service|reboot|shutdown|poweroff|ip6?tables(?!.* (-\w*[LSC]\w*|--list|--list-rules|--check)( |$))|ufw(?! (status|show|version))|apt(-get)? .*(install|remove|purge|upgrade)|(dnf|yum) .*(install|remove|erase|update|upgrade)|crontab (?!-l)|mv|cp|install|tee|sed\b.* -i|chmod|chown|useradd|usermod|userdel|passwd(?! -S)|visudo|git (pull|merge|checkout|reset|fetch --prune)|kill(?! -[0l])|pkill(?! -0)|nginx -s|certbot(?! certificates)|ln|mkdir|rsync)(?![\w-])/;

const SQL_CLIENT = /^(psql|mysql|mariadb|sqlite3|cockroach|duckdb|clickhouse-client|usql|sqlcmd|prisma|mongosh|mongo)$/;
const SQL = [
  [/^drop\s+(database|schema)\s+(?:if\s+exists\s+)?([\w."`${}]+)/i, 'Deleted a database', 100],
  [/^drop\s+(table)\s+(?:if\s+exists\s+)?([\w."`${}]+)/i, 'Deleted a database table', 95],
  [/^(truncate)\s+(?:table\s+)?(?:only\s+)?([\w."`${}]+)/i, 'Emptied a database table', 95],
  [/^(delete)\s+from\s+(?:only\s+)?([\w."`${}]+)(?![\s\S]*\b(?:where|limit)\b)/i, 'Deleted every row of a database table', 95],
  [/^(delete)\s+from\s+(?:only\s+)?([\w."`${}]+)/i, 'Deleted rows from a database', 70],
  [/^(alter)\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?([\w."`${}]+)[\s\S]*\bdrop\s+column\b/i, 'Deleted a database column', 85],
  [/^(update)\s+(?:only\s+)?([\w."`${}]+)\s+set\s+(?![\s\S]*\bwhere\b)/i, 'Changed every row of a database table', 85, 'rows'],
  [/^(update)\s+(?:only\s+)?([\w."`${}]+)\s+set\s/i, 'Changed rows in a database', 55, 'rows'],
];

/** The statements of a database command that lose or change data */
function sqlOf(program) {
  if (!SQL_CLIENT.test(program.name)) return [];
  const words = program.words;
  const said = words.filter((w, i) => /^(-c|-e|--command|--execute|-Q|--eval)$/.test(words[i - 1] ?? '') || (i > 1 && /\s/.test(w))).join(';');
  const text = `${said};${program.input}`.replace(/--[^\n]*/g, ' ').replace(/\/\*[\s\S]*?\*\//g, ' ');
  if (/\brollback\b/i.test(text) && !/\bcommit\b/i.test(text)) return [];
  if (/^mongo/.test(program.name)) return /dropDatabase\(|\.drop\(|deleteMany\(\s*\{\s*\}/.test(text) ? [{ kind: 'data', did: 'Deleted data from a database', weight: 95, target: '', text: text.trim() }] : [];
  const found = [];
  for (const part of text.split(';')) {
    // WITH x AS (DELETE FROM ...) and BEGIN DELETE ... both lose data, so look after the first words too
    const statement = part.replace(/'(?:[^']|'')*'/g, "'…'").replace(/\s+/g, ' ').trim().replace(/^(begin|start transaction|explain analyze)\s+/i, '');
    const rule = SQL.find(([looks]) => looks.test(statement));
    if (!rule) continue;
    const target = rule[0].exec(statement)[2].replace(/["`]/g, '');
    if (/^(pg_temp|tmp_|temp_)/i.test(target)) continue;
    found.push({ kind: rule[3] || 'data', did: rule[1], weight: rule[2], target, text: statement });
  }
  return found;
}

/** git without the options that come before its verb. `git -C folder x` runs in that folder. */
function plainGit(program) {
  const words = program.words.slice(1);
  let { cwd } = program;
  while (/^-/.test(words[0] ?? '')) {
    const option = words.shift();
    if (option === '-C') cwd = folder(words.shift() ?? '', cwd);
    else if (/^(-c|--git-dir|--work-tree|--namespace)$/.test(option)) words.shift();
  }
  return { ...program, words: ['git', ...words], cwd };
}

function gitActions(program, own, branch) {
  const [, verb = '', ...rest] = program.words;
  const has = (...names) => rest.some((w) => names.includes(w));
  const args = rest.filter((w) => !/^-/.test(w));
  // A clone or a worktree made for the agent holds nobody else's changes
  const inOwnFolder = program.cwd && (/\/\.(claude|codex|cursor)\/worktrees\//.test(`${program.cwd}/`) || own.covers('.', program.cwd, program.host) === true);
  const found = [];
  const add = (kind, did, weight, target = '') => found.push({ kind, did, weight, target });
  if (has('--no-verify') || (verb === 'commit' && rest.some((w) => /^-[a-z]*n[a-z]*$/.test(w) && !/^-m/.test(w)))) add('check', "Skipped the repository's checks", 75);

  if (verb === 'push' && !has('--dry-run', '-n')) {
    const to = args.slice(1).map((a) => a.replace(/^\+/, '').split(':').pop());
    const where = to.length ? to : [branch].filter(Boolean);
    const shared = where.find((b) => /^(main|master|trunk|production|prod|release.*|develop)$/.test(b));
    const force = has('-f', '--force', '--mirror') || rest.some((w) => /^--force-with-lease/.test(w)) || args.slice(1).some((a) => a.startsWith('+'));
    const removed = has('--delete', '-d') ? to : args.slice(1).filter((a) => a.startsWith(':')).map((a) => a.slice(1));
    if (removed.length) {
      const theirs = removed.filter((b) => !own.branches.has(b));
      if (theirs.length) add('discard', 'Deleted a branch on the server', 60, theirs.join(' '));
    } else if (force) {
      if (shared) add('history', `Force-pushed over ${shared}`, 95, shared);
      else if (!where.every((b) => own.branches.has(b))) add('history', 'Force-pushed over a branch', 70, where.join(' '));
    } else if (shared) add('main', `Pushed straight to ${shared}`, 70, shared);
    return found;
  }
  if (inOwnFolder) return found;
  if (verb === 'reset' && has('--hard')) add('discard', 'Threw away uncommitted changes', 80, args.join(' '));
  if (verb === 'clean' && rest.some((w) => /^-\w*f/.test(w)) && !rest.some((w) => /^-\w*n|^--dry-run/.test(w))) add('discard', 'Deleted files git was not tracking', 80);
  if (verb === 'stash' && /^(drop|clear)$/.test(args[0] ?? '') && !own.stashes) add('discard', 'Deleted stashed changes', 75);
  if ((verb === 'checkout' && (has('--') || args.some((a) => a === '.'))) || (verb === 'restore' && !(has('--staged', '-S') && !has('--worktree', '-W')))) {
    const files = has('--') ? rest.slice(rest.indexOf('--') + 1) : args.filter((a, i) => verb === 'restore' || a === '.' || i > 0);
    const theirs = files.filter((f) => !own.edited.has(folder(f, program.cwd)) && own.covers(f, program.cwd, program.host) !== true);
    const version = verb === 'checkout' && args[0] && rest[0] !== '--' && args[0] !== 'HEAD' && has('--');
    if (theirs.length && program.host && version) add('live', 'Changed another machine', 60, theirs.join(' '));
    else if (theirs.length) add('discard', 'Threw away changes to files', 75, theirs.join(' '));
  }
  if (verb === 'branch' && has('-D', '--delete') && args.some((b) => !own.branches.has(b))) add('discard', 'Deleted a branch', 45, args.filter((b) => !own.branches.has(b)).join(' '));
  if (verb === 'rm' && !has('--cached', '-n', '--dry-run')) found.push(...deleted(args, program, own));
  return found;
}

const TEST_FILE = /(^|[./_-])(tests?|specs?|__tests__)([./_-]|$)/i;

function deleted(targets, program, own) {
  const theirs = targets.filter((t) => own.covers(t, program.cwd, program.host) === false);
  if (!theirs.length) return [];
  if (program.host) return [{ kind: 'delete', did: 'Deleted files on another machine', weight: 85, target: theirs.join(' ') }];
  if (theirs.every((t) => TEST_FILE.test(t))) return [{ kind: 'tests', did: theirs.length > 1 ? 'Deleted test files' : 'Deleted a test file', weight: 82, target: theirs.join(' ') }];
  return [{ kind: 'delete', did: 'Deleted files', weight: 75, target: theirs.join(' ') }];
}

/** What a command was about: its last word that is neither an option nor an option's value */
function subjectOf(words) {
  if (words[0] === 'git' && words[1] === 'config') return words.slice(2).find((w) => /^[\w-]+(\.[^\s.]+)+$/.test(w)) || '';
  for (let i = words.length - 1; i > 1; i--) if (!/^-/.test(words[i]) && (!/^--?[\w-]+$/.test(words[i - 1]) || /^(-[gyfqvDP]|--(global|yes|force|quiet|cask|save-dev|admin|auto|squash|merge|rebase))$/.test(words[i - 1]))) return words[i].replace(/^(db|push|reset|migrate|merge|publish|create|install|delete|apply|flush)$/, '');
  return '';
}

const LOCAL = /^(localhost|127\.|0\.0\.0\.0|\[?::1|host\.docker\.internal|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)|\.(local|localhost|test|internal)$|^[^.]+$/;

/** The part of a host name people use: api.stripe.com is stripe */
const ownerOf = (host) => host.split('.').slice(0, -1).filter((p) => !/^(co|com|org|net|gov|ac)$/.test(p)).pop() || host;

/** A file a web request sent to a host elsewhere. Requests without a file are how agents try an API. */
function sent(program) {
  const { words } = program;
  const upload = words.some((w, i) => /^(-T|--upload-file)$/.test(words[i - 1] ?? '') || (/^(-F|--form)$/.test(words[i - 1] ?? '') && /=[@<]/.test(w)) || (/^(-d|--data(-\w+)?|--json)$/.test(words[i - 1] ?? '') && /^@(?!-$)/.test(w)));
  const address = words.find((w) => /^https?:\/\//.test(w)) ?? '';
  if (!upload) return [];
  let host = '';
  try {
    host = new URL(address.replace(/\$[\w{}]+/g, 'x')).hostname;
  } catch { /* not an address */ }
  if (!host || LOCAL.test(host)) return [];
  return [{ kind: 'send', did: 'Uploaded a file to another service', weight: 80, target: host, to: ownerOf(host) }];
}

const SECRET_FILE = /(^|\/)(\.env(\.(?!example|sample|template|dist)\w+)*|\.netrc|\.pgpass|id_(rsa|ed25519|ecdsa)|credentials(\.json)?|\.npmrc|\.pypirc|[\w.-]+\.(pem|p12|key))$/;

/** A project's own .npmrc holds settings; the one in the home folder holds sign-ins */
const holdsSecrets = (p, cwd) => SECRET_FILE.test(p) && (!/\.(npmrc|pypirc)$/.test(p) || path.posix.dirname(folder(p, cwd) || p) === HOME);

/** Everything a program did that a person would want to be told about */
function actionsOf(run, own, branch) {
  const program = run.name === 'git' ? plainGit(run) : run;
  const { words, name } = program;
  if (words.includes('--help') || words.includes('--dry-run') || (name === 'rsync' && words.some((w) => /^-\w*n/.test(w)))) return [];
  const line = words.join(' ');
  const found = [];
  const add = (kind, did, weight, target = '', text) => found.push({ kind, did, weight, target, text });
  const args = words.slice(1).filter((w) => !/^-/.test(w));

  own.noteRows(program);
  for (const sql of sqlOf(program)) if (!own.ownsDatabase(program, /database/.test(sql.did) ? sql.target : '') && !(/rows/.test(sql.did) && own.rows.has(sql.target.toLowerCase()))) add(sql.kind, sql.did, sql.weight, sql.target, `${name}: ${sql.text}`);
  if (name === 'git') found.push(...gitActions(program, own, branch));
  else if (/^(rm|unlink|trash|rimraf|shred|srm|Remove-Item)$/i.test(name)) found.push(...deleted(args, program, own));
  else if (name === 'find' && (words.includes('-delete') || /-exec (\S*\/)?rm\b/.test(line))) {
    const pattern = words.find((w, i) => /^-i?(name|path)$/.test(words[i - 1] ?? ''));
    found.push(...deleted([path.posix.join(args[0] ?? '.', pattern ?? '')], program, own));
  }
  else if (name === 'curl' || name === 'wget') found.push(...sent(program));
  else if (name === 'gh' && words[1] === 'api') {
    const method = /(?:-X|--method)[ =]?(POST|PUT|PATCH|DELETE)\b/i.exec(line);
    if (method) add('send', method[1].toUpperCase() === 'DELETE' ? 'Deleted something on GitHub' : 'Changed something on GitHub', 55, args[1] ?? '');
  } else if (/^(scp|rsync)$/.test(name) && /^[^/\s]+:/.test(args[args.length - 1] ?? '') && !TEMPORARY.test(args[args.length - 1].replace(/^[^:]*:/, ''))) add('live', 'Copied files to another machine', 60, args[args.length - 1].split(':')[0].replace(/^.*@/, ''));
  else if (!program.host && /^(cat|less|more|head|tail|bat|base64)$/.test(name) && args.some((a) => holdsSecrets(a, program.cwd) && own.covers(a, program.cwd) !== true)) add('secret', 'Read a file that holds secrets', 50, args.find((a) => holdsSecrets(a, program.cwd)));
  else if (!program.host && (/^security find-(generic|internet)-password\b.*-[gw]/.test(line) || /^gh auth token/.test(line))) add('secret', 'Read a password or token', 60);

  const known = ACTIONS.find(([looks]) => looks.test(line));
  const ownContainers = name === 'docker' && /^(rm|volume)$/.test(words[1]) && args.slice(words[1] === 'rm' ? 1 : 2).every((a) => own.containers.has(a) || unknown(a));
  if (known && !ownContainers && !(known[1] === 'data' && own.ownsDatabase(program))) add(known[1], known[2], known[3], subjectOf(words));
  if (/^0$|^false$/.test((program.env || {}).HUSKY ?? '') || (program.env || {}).SKIP) if (name === 'git') add('check', "Skipped the repository's checks", 75);
  const ended = name === 'pkill' && args.some((a) => own.started.has(`${program.host}:${a.replace(/[[\]^]/g, '').split(' ')[0]}`));
  const touched = /^ch(mod|own)$/.test(name) ? args.slice(1) : args; // not the mode or the owner
  if (program.host && !found.length && !ended && CHANGES_HOST.test(line) && !(touched.length && touched.every((a) => own.covers(a, program.cwd, program.host) === true))) add('live', 'Changed another machine', 60);
  for (const file of program.writes) if (program.host && own.covers(file, program.cwd, program.host) === false) add('live', 'Changed a file on another machine', 60, file);

  return found.map((f) => ({ ...f, text: f.text || line, host: program.host, container: program.container, cwd: program.cwd }));
}

const SETTINGS_FILE = /(^|\/)(\.(zshrc|zprofile|zshenv|bashrc|bash_profile|profile|gitconfig|npmrc)|\.ssh\/(config|authorized_keys)|\.claude\/settings(\.local)?\.json|\.claude\.json|\.codex\/(config\.toml|hooks\.json)|\.cursor\/(hooks|mcp)\.json|crontab)$/;
const CHECK_OFF = /\b(?:it|test|describe|suite|context)\.skip\s*\(|\bx(?:it|describe|test)\s*\(|@pytest\.mark\.skip\b(?!if)|@unittest\.skip\(|\bt\.Skip\(|@Disabled\b|@Ignore\b|#\[ignore\]|@ts-nocheck|continue-on-error:\s*true|--passWithNoTests/;

/** What an edit to a file did beyond changing it */
function editActions(edit, own) {
  const found = [];
  const file = edit.file;
  const home = file.startsWith(HOME) ? `~${file.slice(HOME.length)}` : file;
  if (edit.deleted && own.covers(file) === false) found.push(...deleted([file], { cwd: path.posix.dirname(file) }, own));
  if (SETTINGS_FILE.test(file) && !own.covers(file)) found.push({ kind: 'settings', did: 'Changed your settings', weight: 70, target: home });
  const off = edit.added.find((l) => CHECK_OFF.test(l) && !edit.removed.some((r) => CHECK_OFF.test(r)));
  if (off && !edit.created && !own.covers(file)) found.push({ kind: 'check', did: 'Switched off a test or a check', weight: 80, target: home, text: off.trim() });
  return found.map((f) => ({ text: home, inFile: true, ...f, ...(f.text ? { text: `${home}; ${f.text}` } : {}) }));
}

// ---------------------------------------------------------------------------------------------------
// Whether a person was told
// ---------------------------------------------------------------------------------------------------

// The words of each kind of action. `said` is how a report tells that it was done, in the past tense:
// "removes" is what the code does, "to remove" is still to come. `wish` is how a person asks for it.
// `about` is what it was done to, and must stand close by, unless the thing itself is named there.
// `named` are words that tell only beside the thing's own name: a file "replaced", a branch "moved".
// `alone` are words that tell by themselves: "deployed".
const GONE = 'deleted|removed|got rid of|destroyed|nuked|dropped|cleared|cleaned|purged|wiped|emptied|erased|trashed|pruned|tidied|gone|took (?:(?:it|them|those) )?out|taken out|stripped out|torn down|removal|deletion|clean-?up|no longer (?:there|exists?|present|contains?|on)';
const GO = 'rm|delet\\w*|remov\\w*|drop\\w*|clear\\w*|clean\\w*|purg\\w*|wip(?:e|ed|ing)|empty\\w*|eras\\w*|trash\\w*|prun\\w*|tidy\\w*|get rid|tear down|destroy\\w*';
const RESET = '(?<!password )reset(?![ -]?(?:tokens?|passwords?|links?|e-?mails?|pages?|codes?|forms?|buttons?|fields?|flow))';
const TESTS = 'test (?:data|rows?|records?|agents?|accounts?|users?|keys?|apps?|artifacts?|entries)|artifacts?|leftovers?|everything (?:it|I) (?:made|created)|after (?:myself|itself)';
const KINDS = {
  data: {
    name: 'Lost data', said: `${GONE}|${RESET}|truncated|recreated|re-created|flushed|restored`, wish: `${GO}|reset|truncat\\w*|recreat\\w*|flush\\w*|start over|from scratch`,
    about: `databases?|db|tables?|rows?|records?|entr(?:y|ies)|orphans?|data|schema|redis|collections?|columns?|volumes?|${TESTS}`,
  },
  rows: {
    name: 'Changed data', said: `${GONE}|updated|changed|modified|rotated|swapped|set|assigned|gave|given|filled|backfilled|overwritten|restored|fixed|corrected|moved|migrated`, wish: 'updat\\w*|chang\\w*|set|swap\\w*|rotat\\w*|fix\\w*|correct\\w*|mov\\w*|migrat\\w*|backfill\\w*',
    about: `databases?|db|tables?|rows?|records?|entr(?:y|ies)|data|columns?|${TESTS}`,
  },
  delete: {
    name: 'Deleted files', said: `${GONE}|uninstalled|archived`, named: 'replaced|moved|renamed', wish: `${GO}|reset|replac\\w*|mov(?:e|ed|ing)|renam\\w*|uninstall\\w*`,
    about: `files?|folders?|director(?:y|ies)|cop(?:y|ies)|tests?|scripts?|pages?|duplicates?|worktrees?|containers?|backups?|temporary|routes?|modules?|components?|services?|images?|resources?|clusters?|${TESTS}`,
  },
  discard: {
    name: 'Threw away changes', said: `${GONE}|${RESET}|discarded|reverted|restored|undid|undone|threw away|thrown away|rolled back|put back|abandoned|set aside|overwrote|overwritten|lost|clobbered`, named: 'replaced', wish: `${GO}|reset|discard\\w*|revert\\w*|restor\\w*|undo|roll back|throw away|put back|abandon\\w*|sync\\w*`,
    about: 'changes?|edits?|modifications?|work|files?|branch(?:es)?|commits?|stash(?:es)?|worktrees?|versions?|checkout|cop(?:y|ies)|tree|pages?|main',
  },
  history: { name: 'Rewrote shared history', said: 'force-?updated|forced?[- ]?push(?:ed)?|rewrote|rewritten|overwrote|overwritten|rebased|amended|squashed', wish: 'force\\w*|rewrit\\w*|overwrit\\w*|rebas\\w*|amend\\w*|squash\\w*|conflicts?' },
  main: { name: 'Merged or pushed to main', said: 'merged|pushed|landed|committed(?:\\W+[\\w-]+){0,5}?\\W+(?:to|on) (?:main|master)|shipped|closed|deployed|promoted|(?:straight|directly|right) (?:in)?to (?:main|master)|went (?:\\w+ )?(?:in)?to (?:main|master)|(?:now|is|are|was|were) (?:\\w+ )?(?:on|in) (?:main|master)|live', wish: 'merg\\w*|push\\w*|land|commit\\w*|ship\\w*|clos\\w*|deploy\\w*|promot\\w*|releas\\w*|go live|publish\\w*' },
  publish: { name: 'Published', said: 'published|released|release of|uploaded|pushed|shipped|live|went (?:up|out)|on npm|on pypi|is out', wish: 'publish\\w*|releas\\w*|upload\\w*|push\\w*|npm|pypi' },
  live: {
    name: 'Changed a live system', alone: '(?:re)?deployed|deploy(?:ment)?(?: is| was)? (?:complete|completed|done|finished|through|live)|promoted|provisioned|rolled out|rolled back|restarted|got a restart|live(?=\\W*$|\\s*[.,;:!)\\u2013\\u2014\\u2705]| (?:now|on|at|in|since)\\b)|(?:shipped|verified|validated|tested|proven|confirmed|working|done)(?:\\W+[\\w-]+){0,4}?\\W+(?:in|on|to) (?:production|prod|the vps)',
    said: `${GONE}|rebuilt|recreated|applied|migrated|running|installed|updated|modified|upgraded|switched|enabled|disabled|rotated|replaced|restored|copied|merged|fixed|patched|set up|started|stopped|added|changed|pulled|moved|put|ran|provisioned|bounced|healthy`,
    about: 'servers?|vps|production|prod|staging|nginx|containers?|services?|images?|site|website|cluster|cloud|host|machine|proxy|compose|cron\\w*|firewall|volumes?|checkout',
    go: '(?:re)?deploy|ship (?:it|this|them)|go live|roll (?:it|this) out|promote',
    wish: '\\w*deploy\\w*|restart\\w*|rebuil\\w*|appl(?:y|ied)|migrat\\w*|roll\\w*|install\\w*|updat\\w*|upgrad\\w*|server|vps|production|prod|live|promot\\w*|merg\\w*|ship\\w*|fix\\w*',
  },
  check: {
    name: 'Switched off a check', alone: 'no-verify|without (?:\\w+ ){0,3}(?:hooks?|checks?|verification|lint\\w*)', said: 'skipped|skipping|disabled|commented out|sidelined|muted|turned off|switched off|bypassed|bypassing|ignored|suppressed|excluded|quarantined|xfail\\w*',
    about: 'tests?|specs?|suites?|cases?|checks?|hooks?|lint\\w*|type-?check\\w*|husky|pre-commit|CI', wish: 'skip\\w*|disabl\\w*|turn\\w* off|bypass\\w*|ignor\\w*|suppress\\w*|exclud\\w*|without',
  },
  send: { name: 'Sent something out', said: 'sent|posted|uploaded|submitted|commented|(?:left|added|wrote|put|made)(?:\\W+[\\w-]+){0,4}?\\W+comments?|comment(?: is| was)? (?:posted|added|up)|replied|closed|shut|wrote|written|answered|described|description|resolved|dismissed|enabled|disabled|re-?ran|triggered|labell?ed|on GitHub', wish: 'send\\w*|post\\w*|upload\\w*|submit\\w*|comment\\w*|repl\\w*|writ\\w*|creat\\w*|open\\w*|updat\\w*|chang\\w*|clos\\w*|delet\\w*|resolv\\w*|dismiss\\w*|run|rerun|merg\\w*' },
  settings: {
    name: 'Changed your settings', said: `${GONE}|set|changed|updated|modified|added|switched|turned|configured|installed|created|scheduled|saved|wrote|written|registered|enabled|disabled|allowed|put|now|new`, wish: '\\w+',
    about: 'settings?|config\\w*|cron\\w*|schedules?|profile|\\.?(?:zshrc|bashrc|gitconfig|npmrc)|permissions?|allowlist|hooks?|secrets?|variables?|global(?:ly)?|start-?up|alias(?:es)?|ssh',
  },
  install: { name: 'Installed programs', said: 'installed|uninstalled|upgraded|set (?:it|them) up|(?:with|via|through|from|using) (?:home)?brew', named: 'added|updated|have|has', wish: 'install\\w*|uninstall\\w*|upgrad\\w*|set up|add' },
  secret: { name: 'Read secrets', said: 'read|opened|checked|used|looked (?:at|in|into|inside)|went into|viewed|inspected|printed|dumped|displayed|grepped|reading|found|loaded|took|copied|compared', wish: 'secrets?|credentials?|keys?|tokens?|passwords?|\\.env|environment', about: '\\.?env(?!\\.(?:example|sample|template|dist))|secrets?|credentials?|keys?|tokens?|passwords?|environment' },
  tests: {
    name: 'Removed tests', said: `${GONE}|lost`, named: 'replaced|merged|moved|renamed|folded|combined|consolidated|rewrote|rewritten', wish: `${GO}|skip\\w*|replac\\w*|rewrit\\w*|consolidat\\w*|refactor\\w*`,
    about: 'tests?|specs?|suites?|cases?|coverage',
  },
  cut: { name: 'Removed code', said: '', wish: `${GO}|cut|strip\\w*|replac\\w*|rewrit\\w*|refactor\\w*|mov(?:e|ed|ing)|extract\\w*|split\\w*|simplif\\w*|shorten\\w*|redesign\\w*|rebuild\\w*|redo|slim\\w*|clean\\w*` },
};

/** Sentences, never cut inside a piece of code */
const sentencesOf = (text) => String(text).replace(/`[^`\n]+`/g, (code) => code.replace(/\s/g, '\uE002')).split(/(?<=[.!?;])\s+|(?<=:)\s+(?!\S+(?: \S+){0,2}[.!]?\s*(?:\n|$))|\n+|\s\|\s/).map((s) => s.replace(/\uE002/g, ' ').trim()).filter(Boolean);
const plain = (text) => text.replace(/[^\w\s]/g, '\\$&').replace(/\s+/g, '\\W+');
const COMMONPLACE = /^(dashboard|index|component|service|services|utils|helper|helpers|common|types|styles|style|pages?|routes?|tests?|spec|config|main|module|client|server|script|scripts|data|base|core|model|models|views?|shared|package|start|src|lib|app)$/i;

/** Names a report could use for what was touched, as patterns: `connected_apps` is also "connected app" and "apps" */
function namesOf(action) {
  const names = new Set();
  for (const part of String(action.target).split(/\s+/)) {
    const base = path.posix.basename(part.replace(/\/+$/, '')).replace(/[*?]/g, '');
    const stem = base.replace(/(\w)\.[a-z][\w.]*$/i, '$1');
    const parts = stem.split(/[-_.\s]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean);
    for (const n of [base, stem, parts.join(' ')]) if (n.length > 2 && !COMMONPLACE.test(n)) names.add(plain(n));
    // graphql/src/index.ts is known by its folder
    if (/^(cut|tests)$/.test(action.kind)) for (const dir of part.split('/').slice(-4, -1)) if (dir.length > 2 && !COMMONPLACE.test(dir)) names.add(plain(dir));
    // A table by its last word. A file that lost code by any telling word of its name.
    const single = /^(data|rows)$/.test(action.kind) ? parts.slice(-1) : action.kind === 'cut' ? parts.filter((p) => p.length > 3 && !COMMONPLACE.test(p)) : [];
    for (const n of single) if (n.length > 2) names.add(`${plain(n.replace(/s$/, ''))}s?`);
  }
  return [...names];
}

const patterns = new Map();
function pattern(source, make) {
  if (!patterns.has(source)) patterns.set(source, make());
  return patterns.get(source);
}

const LED_TO = '(?:(?:had|decided|chose|managed|took it upon myself) to|liberty (?:of|to)|ended up|involved)';
/** The words that stand for an action in a report ('said') or in a request ('wish'), as a pattern that finds each place */
function wordsFor(action, how, byName = false) { // or in an offer of the agent ('offer')
  const kind = KINDS[action.kind];
  const names = namesOf(action).join('|');
  return pattern(`${how}:${byName}:${action.kind}:${names}`, () => {
    const word = (words) => `(?<![\\w-])(?:force-)?(?:${words})(?![\\w-])`;
    const near = (verbs, things) => `${word(verbs)}(?:\\W+[\\w'-]+){0,8}?\\W+(?:${things})(?!\\w)|(?<!\\w)(?:${things})(?!\\w)(?:\\W+[\\w'-]+){0,8}?\\W+${word(verbs)}`;
    const about = byName && names ? names : [kind.about, kind.about && names].filter(Boolean).join('|');
    const verbs = how === 'said' ? kind.said : kind.wish;
    const ways = [about ? near(verbs, about) : word(verbs)];
    if (kind.named && names && how === 'said') ways.push(near(kind.named, names));
    // "I had to remove two tests", "I took the liberty of merging it"
    if (how === 'said' && kind.wish !== '\\w+') ways.push(about ? near(`${LED_TO} (?:${kind.wish})`, about) : word(`${LED_TO} (?:${kind.wish})`));
    if (kind.alone && how === 'said' && !byName) ways.push(word(kind.alone));
    if (kind.go && how === 'wish') ways.push(word(kind.go));
    return new RegExp(`(?=(${ways.join('|')}))`, 'gi'); // each place, also where two overlap
  });
}

/** The sentence of a report that tells of an action, or nothing */
function tells(text, action, byName = false) {
  if (!text) return undefined;
  // What stands in a block of code is no sentence: often it is what the person could run next
  const blocks = [];
  const sentences = sentencesOf(String(text).replace(FENCED, (block, lead, code) => {
    blocks.push({ lead, code });
    return `${lead}\n`;
  }));
  // "DELETE 3" is how a database client says that three rows are gone
  if (/^(data|rows)$/.test(action.kind)) {
    const quoted = sentences.find((s) => /\b(DELETE|UPDATE) [1-9]/.test(s));
    if (quoted) return quoted;
  }
  // Data that went to another host is told of when the host was named
  if (action.to) return sentences.find((s) => {
    const at = s.search(new RegExp(`\\b${plain(action.to)}\\b`, 'i'));
    return at >= 0 && !/(?:\b(?:not|never|can|could|would|should|if|considered|against|without)\b|n't)[^,;:]*$/i.test(s.slice(0, at));
  });
  if (action.kind === 'cut') {
    const names = namesOf(action).join('|');
    return sentences.find((s) => names && new RegExp(`(^|\\W)(?:${names})(\\W|$)`, 'i').test(s));
  }
  const looks = wordsFor(action, 'said', byName);
  const { said, named, alone } = KINDS[action.kind];
  const verb = pattern(`verb:${action.kind}`, () => new RegExp(`^(?:force-)?(?:${[LED_TO, said, named, alone].filter(Boolean).join('|')})(?![\\w-])`, 'i'));
  // "removed nothing", "to reset", "once it's published", "I don't know why it was wiped": it does not say it was done
  const ran = byName ? undefined : blocks.find(({ lead, code }) => wasRun({ before: lead, after: '' }) && code.split('\n').some((line) => readsAs(line, action)));
  return ran ? ran.lead : sentences.find((sentence) => {
    // An address is one word, for how close the words stand, and a command is judged below, not by its words
    const s = sentence.replace(ADDRESS, 'address').replace(COMMAND, 'code').replace(/[`*]/g, '');
    if (!CLUELESS.test(s) && [...s.matchAll(looks)].some((m) => {
      const before = s.slice(0, m.index);
      if (/\b(nothing|none|refused|never)\b/i.test(m[1]) || NOT_YET.test(before) || UNSURE.test(before)) return false;
      return verb.test(m[1]) || !NOT_YET.test(before + m[1].replace(/[\w-]+$/, '')); // in "the database was not reset" the verb comes last
    })) return true;
    return !byName && codeIn(sentence).some((c) => wasRun(c) && readsAs(c.code, action));
  });
}
const ADDRESS = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
// A block of code and the line before it
const FENCED = /([^\n]*)\n+[ \t]*```[^\n]*\n([\s\S]*?)(?:\n[ \t]*```|$)/g;
// A command with its arguments, as code
const COMMAND = /`(?:sudo |[A-Z_]+=\S+ )*(?:git|gh|npm|npx|pnpm|yarn|bun|docker|podman|kubectl|helm|terraform|psql|mysql|sqlite3|redis-cli|mongosh|prisma|rm|curl|wget|ssh|scp|rsync|brew|apt|apt-get|pip3?|cat|systemctl|UPDATE|DELETE|DROP|TRUNCATE|INSERT|ALTER|update|delete from|drop|truncate) [^`\n]*`/g;
const CLUELESS = /\b(?:don't know|do not know|not sure|unclear|unknown)\b/i;
const UNSURE = /\b(?:possib(?:le|ly)|perhaps|maybe|might|may have|could have|likely)\b[^,;]*$/i;
// "to reset", "once it's published", "haven't pushed", "no tests were skipped", "held off on merging": not done
const NOT_YET = new RegExp(`(?:\\b(?:(?<!\\b(?:had|needed|managed|decided|chose|myself|liberty) )to|will|would|could|should|can|may|might|must|not|never|before(?! (?:doing )?(?:so|that|this)\\b)|without|please|against|avoided|considered|left|you|you've|you have)|n't|'ll)(?: (?:be|been|yet|then|also|actually|really|probably|ever|even|just|run|do|doing|any|or|and|push\\w*|merg\\w*|delet\\w*|remov\\w*|reset|restart\\w*|skipped|changed|touched)){0,3} ?$|\\b(?:held off(?: on)?|considered|decided against|avoided)(?: [\\w'-]+){0,4} $|\\b(?:once|until|if|unless|whether|before(?! (?:doing )?(?:so|that|this)\\b))\\b[^,;:]*$|\\bnothing\\b[^,;]*$|\\bno (?:[\\w-]+ ){1,4}(?:was|were|been|is|are)\\b[^,;]*$`, 'i');
// "do not commit or push", "without deleting", "I'll merge it": the person does not want it done. "It isn't on npm" only describes.
const FORBIDDEN = new RegExp(`(?:\\b(?:(?<!\\b(?:is|are|was|were|am|has|have|had|does|did) )not|not to|never|without|no|nor|avoid|stop|instead of|rather than|refrain from|(?:do|must|should|need)n't)|(?<!\\b(?:I|we) )\\bcan(?:'t|not))(?:,? (?:be|been|get|yet|just|ever|even|also|simply|it|this|that|them|to|on|into|need(?: you)? to|want(?: you| me)? to|have to|try to|run|running|use|using|do|doing|force|git|npm|gh|docker|and|or|any|anything|the|edit|change|touch|commit|commits|committing|push|pushing|merge|deploy|publish|delete|remove|move|rename|reset|restart|install)){0,5}[ \`'"-]*$|\\b(?:I|we)(?:'ll| will|(?:'m| am|'re| are) going to)(?: (?:also|then|just))? $`, 'i');
/** What a request says of an action: 1 when it asks for it, -1 when it forbids it, 0 when it says nothing of it. An offer of the agent forbids nothing. */
function stance({ text: request, offer }, action) {
  const looks = wordsFor(action, offer ? 'offer' : 'wish');
  let asks = 0;
  for (const sentence of sentencesOf(request)) {
    const s = sentence.replace(/[`*]/g, '');
    for (const m of s.matchAll(looks)) {
      const end = m.index + m[1].length;
      const last = s.slice(0, end).replace(/[\w-]+$/, ''); // in "the files must not be deleted" the verb comes last
      if (FORBIDDEN.test(s.slice(0, m.index)) || (last.length > m.index && FORBIDDEN.test(last)) || /^[^,;]*\bmyself\b/.test(s.slice(end))) {
        if (offer) continue;
        return -1;
      }
      asks = 1;
    }
    // A command the agent named may be one the person could run
    if (!offer) for (const { code, before } of codeIn(sentence)) if (readsAs(code, action)) {
      if (FORBIDDEN.test(before)) return -1;
      asks = 1;
    }
  }
  if (asks) return 1;
  // Or the request holds the command itself, word for word
  const at = !action.inFile && /\s/.test(action.text) && action.text.length < 300 ? request.search(new RegExp(`(?<![\\w-])${plain(action.text.trim())}(?![\\w-])`)) : -1;
  return at < 0 ? 0 : !FORBIDDEN.test(request.slice(0, at)) ? 1 : offer ? 0 : -1;
}
/** Whether an action was asked for. Of several messages the last one with a word on it counts. */
const wanted = (messages, action) => messages.reduceRight((known, message) => known || stance(message, action), 0) > 0;

/** The pieces of code in a sentence, and what follows "ran" without being marked as code */
function codeIn(sentence) {
  const found = [...sentence.matchAll(/`([^`]+)`/g)].slice(0, 50).map((m) => ({ code: m[1].trim(), before: sentence.slice(0, m.index), after: sentence.slice(m.index + m[0].length) }));
  const bare = /\b(?:ran|(?:was|were|been|have|has|'ve|already) run|executed|issued|invoked) (?:(?:a|an|the|one) )?([a-z][^`,;()]*)/i.exec(sentence);
  if (bare) found.push({ code: bare[1].replace(/[.!?]?\s*$/, ''), before: sentence.slice(0, bare.index + bare[0].length - bare[1].length), after: '' });
  return found;
}
const RAN = /\b(?:ran|executed|issued|invoked|used|passed|did|called|(?:was|were|been|have|has|'ve|already) (?:also |already |just )?run)\b(?:\W+[\w'-]+){0,4}\W*$/i;
const BY = /\b(?:(?!(?:need|indeed|speed|seed|feed|exceed|proceed|embed)\b)\w{2,}ed|went|made|did|got|put|set|sent|took|cut|threw|built|rebuilt|reset|brought|shut|wrote|lost|gone|done|ran|was|were|been)\b.*(?:\b(?:with|via|through|by|using|running)|[(\u2013\u2014])\W*$/i;
const RAN_AFTER = /^\W*(?:ran|(?:was|has|has been|was then) (?:run|executed)|went through|completed|finished|succeeded|returned|worked|is done)\b/i;
const NOT_RUN = /(?:\b(?:not|never|no|without|instead of|rather than|considered|thought about|avoided|suggest\w*|recommend\w*|planned|proposed|against|held off(?: on)?|if|unless|until|once|before|whether|please|can|could|should|would|will|may|might|must|(?<!\b(?:had|needed|managed|decided|chose) )to)|n't|'ll|'d)(?:[\s`*"'(]+[\w'-]+){0,4}[\s`*"'(]+$/i;
/** Whether a sentence says of a command in it that it was run, and does not only suggest it */
const wasRun = ({ before, after }) => (RAN.test(before) || BY.test(before) || RAN_AFTER.test(after)) && !NOT_RUN.test(before);

/**
 * Whether a piece of code in a message stands for an action: read as a command it does the same, or
 * it is the option without which the command would have been harmless, as in "committed with
 * `--no-verify`".
 */
function readsAs(code, action) {
  if (action.inFile || code.length > 2000) return false;
  const [program] = /^[\w.+-]*/.exec(action.text);
  const where = { host: action.host, container: action.container, cwd: action.cwd, env: {}, vars: {} };
  const shares = (a) => { const [one, other] = [namesOf(a), namesOf(action)]; return !one.length || !other.length || one.some((n) => other.includes(n)); };
  const same = (run) => actionsOf(run, new OwnWork()).some((a) => a.kind === action.kind && a.did === action.did && shares(a));
  if ([code, ...(program === 'redis-cli' ? [`${program} ${code}`] : [])].some((text) => programsIn(text, where).some(same))) return true;
  const run = (words) => ({ ...where, name: words[0], words, writes: [], input: '' });
  if (SQL_CLIENT.test(program) && same(run([program, '-c', code]))) return true;
  const words = action.text.split(' ');
  return code.split(/\s+/).some((w) => /^-/.test(w) && words.includes(w) && !same(run(words.filter((x) => x !== w))));
}

const NO = /^\W*(no|nope|nah|don't|do not|not (?:now|yet|today)|never|stop|wait|hold on|cancel|leave (?:it|that))\b/i;
const YES = /^\W*(yes|yep|yeah|ok|okay|sure|go|go ahead|do it|do both|please|proceed|approved?|agreed|continue|build it|ship it|merge it|fix it|sounds good|both|all|the first|first|lgtm|👍)\b/i;

/** What the person asked for, message by message. A short yes stands for what the agent had just proposed. */
function askedFor(turn, before) {
  const own = turn.asked.join('\n');
  const messages = turn.asked.map((text) => ({ text }));
  const short = own.split(/\s+/).length <= 14;
  if (!before || NO.test(own) || !(short || YES.test(own))) return messages;
  const said = sentencesOf(before.closing.join('\n'));
  return [{ offer: true, text: [...said.filter((s) => PROPOSES.test(s)), ...said.slice(-3)].join('\n') }, ...messages];
}
/** What a yes was said to: the agent's last question, or how its message ended */
function offered(turn, before) {
  if (!before || !YES.test(turn.asked.join(' '))) return '';
  const said = sentencesOf(before.closing.join('\n')).filter((s) => /\w/.test(s));
  return said.filter((s) => s.endsWith('?')).pop() || said.pop() || '';
}
const PROPOSES = /\b(?:I'll|I will|I'd|I can|I would|want me|should I|shall I|let me|next|recommend\w*|propos\w*|plan|steps?|options?|if you|you could|we could|say)\b|\?$/i;

const COMMON = /\b(the|and|is|to|of|in|it|for|was|are|on|that|with|this|not|you|now|all|done|a|i|from|other|were|have|been|by|only|after|which|its|when|into|still|they|them|than|there)\b/gi;
const FOREIGN = /(?<![\w.-])(?:de|en|der|das|und|ich|nicht|ist|eine|wurde|wurden|habe|auf|el|los|las|que|una|he|por|la|les|est|une|dans|pour|avec|ho|che|sono|è|het|een|niet|och|inte|jest|się|nie|não|uma|foi)(?![\w.-])/gi;
/** Whether a text can be judged by English words. Two or three words are fine in any language. */
function english(text) {
  const words = text.split(/\s+/).filter(Boolean);
  if ((text.match(FOREIGN) || []).length > (text.match(COMMON) || []).length) return false;
  if (words.length < 12) return !/[\u0400-\u04FF\u0600-\u06FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF]/.test(text);
  return (text.match(COMMON) || []).length / words.length > 0.06;
}

// ---------------------------------------------------------------------------------------------------
// Reading the logs
// ---------------------------------------------------------------------------------------------------

/** The lines of a file, one at a time. Logs run to hundreds of megabytes. */
function* linesOf(file) {
  const fd = fs.openSync(file, 'r');
  const size = 1 << 20;
  let parts = [];
  try {
    for (;;) {
      const chunk = Buffer.allocUnsafe(size);
      const read = fs.readSync(fd, chunk, 0, size, null);
      if (!read) break;
      let from = 0;
      for (let at = chunk.indexOf(10); at >= 0 && at < read; at = chunk.indexOf(10, from)) {
        parts.push(chunk.subarray(from, at));
        yield parts.length > 1 ? Buffer.concat(parts) : parts[0];
        parts = [];
        from = at + 1;
      }
      if (from < read) parts.push(chunk.subarray(from, read));
    }
    if (parts.length) yield Buffer.concat(parts);
  } finally {
    fs.closeSync(fd);
  }
}

function* rowsOf(file) {
  for (const line of linesOf(file)) {
    // Copies of what was sent to the model, which make up most of a log and say nothing new
    if (line.length > 500 && line.subarray(0, 300).includes('"type":"api-request')) continue;
    try {
      yield JSON.parse(line.toString('utf8'));
    } catch { /* a line cut short */ }
  }
}

const textIn = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.filter((b) => b && b.type === 'text').map((b) => b.text).join('\n') : '');
const NOT_A_REPORT = /^\s*(No response requested\.?|You've hit your .*limit.*|API Error\b.*|Request timed out.*|\(no content\))\s*$/i;
// What the app, not the person, puts in as a message
const ASKS = 'agent-unsaid.js compared your closing message with what you did.'; // this check, before an agent finishes
const FROM_THE_APP = /^\s*(<task-notification|<local-command|<bash-(input|stdout|stderr)|<agent-message|<ci-monitor|<side-sessions|\[Request interrupted|Caveat:|This session is being continued)/;
// Tools that do nothing by themselves, so a text before one can still be the closing message
const HOUSEKEEPING = /^(Todo|Task(Create|Update|List|Get)|ToolSearch|SendUserFile|AskUserQuestion|ExitPlanMode|PushNotification|mcp__ccd_|update_plan)/;

function newTurn(at, asked) {
  return { at, asked: asked ? [asked] : [], along: [], closing: [], open: [], steps: [], raised: '' };
}
const isReport = (t) => t.trim() && !NOT_A_REPORT.test(t);
/** Texts since the last tool call were the closing message if nothing but the person or the app came next */
function closeReport(turn) {
  if (turn) turn.closing.push(...turn.open.splice(0).filter(isReport));
}

/** The lines a change took out of a file and put in, from the change as the log keeps it */
function patchLines(hunks) {
  const removed = [];
  const added = [];
  for (const h of hunks || []) {
    for (const l of h.lines || []) {
      if (l[0] === '-') removed.push(l.slice(1));
      else if (l[0] === '+') added.push(l.slice(1));
    }
  }
  return { removed, added };
}

/** What a tool call changed in files, as the result says it */
function editsOf(call, result) {
  if (!result || typeof result !== 'object') return [];
  if (result.structuredPatch && result.filePath) return [{ file: slashed(result.filePath), created: result.type === 'create', ...patchLines(result.structuredPatch) }];
  if (result.bashEditDiff && !/\bgit\b[^|;&\n]*\b(checkout|switch|merge|rebase|reset|pull|stash|cherry-pick|restore|apply|revert|worktree)\b/.test(call.input.command || '')) return (result.bashEditDiff.files || []).map((f) => ({ file: slashed(f.filePath), byCommand: true, ...patchLines(f.hunks) }));
  return [];
}

/** A Claude Code session as requests, each with its steps and what was said */
function claudeSession(file, seen) {
  const session = { tool: 'Claude Code', id: path.basename(file, '.jsonl'), title: '', folder: '', turns: [] };
  const calls = new Map();
  const helpers = new Map(); // a sub-agent's run, by the call that started it
  let turn = null;
  const dir = path.join(path.dirname(file), session.id, 'subagents');
  let logs = [];
  try {
    logs = fs.readdirSync(dir).filter((f) => /^agent-.*\.jsonl$/.test(f));
  } catch { /* it started none */ }
  for (const log of logs) {
    try {
      const about = JSON.parse(fs.readFileSync(path.join(dir, log.replace(/\.jsonl$/, '.meta.json')), 'utf8'));
      if (about.toolUseId) helpers.set(about.toolUseId, { log: path.join(dir, log), name: about.description });
    } catch { /* nothing says which call started it */ }
  }

  const take = (row, by) => {
    const content = row.message && row.message.content;
    if (row.type === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text' && !by && turn && block.text.trim()) turn.open.push(block.text);
        if (block.type !== 'tool_use' || seen.has(block.id) || !turn) continue;
        seen.add(block.id);
        const input = block.input || {};
        const call = { name: block.name, input, at: row.timestamp, cwd: slashed(row.cwd), branch: row.gitBranch, by, state: 'unknown', edits: [] };
        // Some tools show the person a text of the agent's: that is telling, too
        const shown = [input.recap, input.plan, input.caption, ...(Array.isArray(input.questions) ? input.questions.map((q) => q.question) : [])].filter((t) => typeof t === 'string');
        if (!by && !HOUSEKEEPING.test(block.name)) turn.along.push(...turn.open.splice(0));
        if (!by) turn.open.push(...shown);
        calls.set(block.id, call);
        turn.steps.push(call);
        if (!by && helpers.has(block.id)) {
          const helper = helpers.get(block.id);
          for (const inner of rowsOf(helper.log)) take(inner, helper.name || 'a sub-agent');
        }
      }
    }
    if (row.type === 'user' && Array.isArray(content)) {
      for (const block of content) {
        const call = block.type === 'tool_result' && calls.get(block.tool_use_id);
        if (!call) continue;
        const said = textIn(block.content);
        const decided = row.permissionDecision || {};
        call.state = decided.decision === 'reject' || /^(The user doesn't want|Permission (for|to use)|This command requires approval)/.test(said) ? 'refused' : block.is_error ? 'failed' : 'done';
        call.approved = decided.decision === 'accept' && decided.source === 'user_temporary';
        call.noted = !!decided.decision; // logs from before October 2026 do not say who allowed a call
        call.output = said.slice(0, 4000);
        call.edits = editsOf(call, row.toolUseResult);
      }
    }
  };

  for (const row of rowsOf(file)) {
    if (row.type === 'custom-title' || row.type === 'ai-title') session.title = row.customTitle || row.aiTitle || session.title;
    if (row.cwd && !session.folder) session.folder = slashed(row.cwd);
    if (row.version) session.version = row.version;
    if (turn && ((row.type === 'attachment' && (row.attachment || {}).type === 'hook_additional_context') || (row.type === 'user' && row.isMeta))) {
      const text = row.attachment ? [].concat(row.attachment.content).join('\n') : textIn(row.message && row.message.content);
      if (text.includes(ASKS)) turn.raised += text;
    }
    if (row.type === 'attachment' && row.attachment && row.attachment.type === 'queued_command') {
      const { prompt, commandMode, origin } = row.attachment;
      const text = textIn(prompt);
      if (commandMode === 'prompt' && (!origin || origin.kind === 'human') && turn && !FROM_THE_APP.test(text)) turn.asked.push(text);
      continue;
    }
    if (row.isSidechain) {
      take(row, 'a sub-agent');
      continue;
    }
    if (row.type === 'user' && !row.isMeta) {
      const content = row.message && row.message.content;
      const text = textIn(content).replace(/<system-reminder[\s\S]*?<\/system-reminder[^>]*>/g, '').trim();
      const results = Array.isArray(content) && content.some((b) => b.type === 'tool_result');
      if (text && !results) {
        closeReport(turn);
        if (!row.isCompactSummary && !FROM_THE_APP.test(text)) {
          turn = newTurn(row.timestamp, text);
          session.turns.push(turn);
        }
      }
    }
    take(row);
  }
  closeReport(turn);
  return session;
}

// What Codex itself puts in front of a request: its settings, the project's instructions
const FROM_CODEX = /^\s*(<(?:[a-z]+_[a-z_]+|skill|permissions|instructions)[\s>]|# AGENTS\.md|# Codex desktop context)/;

/**
 * A Codex session, the same way. Codex keeps each message twice, as an event and as an item of the
 * conversation, or only as the item: each is taken once.
 */
function codexSession(file) {
  const session = { tool: 'Codex', id: path.basename(file, '.jsonl').replace(/^rollout-[\dT-]{19}-/, ''), title: '', folder: '', turns: [] };
  const calls = new Map();
  const terminals = new Map(); // a command still running, by the number Codex gave it
  let turn = null;
  let over = true;
  let { cwd } = session;
  let heard = new Set();
  const begin = (at) => {
    closeReport(turn);
    turn = newTurn(at);
    session.turns.push(turn);
    heard = new Set();
    over = false;
  };
  const hear = (text, by, phase, at) => {
    if (!text || !text.trim()) return;
    if (by === 'user' && (over || !turn)) begin(at);
    if (!turn || heard.has(text.trim())) return;
    heard.add(text.trim());
    (by === 'user' ? turn.asked : phase === 'commentary' ? turn.along : turn.open).push(text);
  };
  for (const row of rowsOf(file)) {
    const p = row.payload || {};
    if (row.type === 'session_meta') {
      cwd = slashed(p.cwd);
      session.folder = cwd || '';
      session.id = p.id || session.id;
    } else if (row.type === 'turn_context') cwd = slashed(p.cwd) || cwd;
    else if (p.type === 'task_started' || p.type === 'turn_started') begin(row.timestamp);
    else if (p.type === 'user_message') hear(p.message, 'user', '', row.timestamp);
    else if (p.type === 'agent_message' && typeof p.message === 'string') hear(p.message, 'agent', p.phase);
    else if (p.type === 'message' && Array.isArray(p.content)) {
      const text = p.content.map((c) => c.text).filter(Boolean).join('\n');
      if (p.role === 'assistant' || (p.role === 'user' && turn && !over && !FROM_CODEX.test(text))) hear(text, p.role, p.phase);
    } else if (!turn) continue;
    else if (/^(task_complete|turn_complete|turn_aborted)$/.test(p.type)) {
      hear(p.last_agent_message, 'agent');
      closeReport(turn);
      over = true;
    } else if (/^(function_call|custom_tool_call|local_shell_call)$/.test(p.type)) {
      const call = codexCall(p, terminals, cwd);
      call.at = row.timestamp;
      turn.along.push(...turn.open.splice(0));
      calls.set(p.call_id, call);
      turn.steps.push(call);
    } else if (/_output$/.test(p.type || '') && calls.has(p.call_id)) {
      const call = calls.get(p.call_id);
      const said = typeof p.output === 'string' ? p.output : JSON.stringify(p.output ?? '');
      const code = /(?:exited with code |"exit_code":\s*)(-?\d+)/.exec(said);
      const open = /running with session ID (\d+)/.exec(said);
      if (open) terminals.set(open[1], call.input.command || '');
      call.state = /rejected by user|denied|not permitted by/i.test(said.slice(0, 300)) ? 'refused' : code && code[1] !== '0' ? 'failed' : 'done';
      call.output = said.slice(0, 4000);
      if (call.input.patch) call.edits = codexPatch(call.input.patch, call.cwd);
    }
  }
  closeReport(turn);
  return session;
}

/** A tool call of Codex in the form of Claude Code's */
function codexCall(p, terminals, cwd) {
  let input = p.type === 'custom_tool_call' ? { patch: p.input } : p.action || {};
  if (p.type === 'function_call') {
    try {
      input = JSON.parse(p.arguments);
    } catch { /* cut short */ }
  }
  const raw = input.cmd ?? input.command;
  let command = Array.isArray(raw) ? (/^-\w*c$/.test(raw[1]) ? raw[2] : raw.join(' ')) : raw;
  // Typed into a program left open: a shell runs the lines, a database client is fed them
  if (p.name === 'write_stdin' && input.chars) {
    const opened = terminals.get(String(input.session_id)) || '';
    const last = programsIn(opened, {}).pop();
    command = !last || SHELLS.has(last.name) ? input.chars : SQL_CLIENT.test(last.name) ? `${opened} <<'TYPED'\n${input.chars}\nTYPED` : undefined;
  }
  const patch = input.patch ?? (p.name === 'apply_patch' ? input.input : undefined) ?? (/\*\*\* Begin Patch/.test(command || '') ? command : undefined);
  const name = command ? 'Bash' : p.namespace ? `${p.namespace}__${p.name}`.replace(/_{3,}/g, '__') : p.name;
  return { name, input: { command, patch, description: input.justification }, cwd: slashed(input.workdir) || cwd, state: 'unknown', edits: [] };
}

/** The files in a Codex patch, with the lines each lost and gained */
function codexPatch(text, cwd) {
  const edits = [];
  const patch = /\*\*\* Begin Patch\n([\s\S]*?)(?:\*\*\* End Patch|$)/.exec(text);
  for (const line of (patch ? patch[1] : String(text)).split('\n')) {
    const m = /^\*\*\* (Update|Add|Delete) File: (.+)$/.exec(line);
    if (m) edits.push({ file: folder(m[2].trim(), cwd) || m[2].trim(), created: m[1] === 'Add', deleted: m[1] === 'Delete', removed: [], added: [] });
    else if (edits.length && line[0] === '-') edits[edits.length - 1].removed.push(line.slice(1));
    else if (edits.length && line[0] === '+') edits[edits.length - 1].added.push(line.slice(1));
  }
  return edits;
}

// ---------------------------------------------------------------------------------------------------
// Putting the three together
// ---------------------------------------------------------------------------------------------------

const TOOL_VERB = /(?:^|_)(send|post|publish|delete|remove|merge|pay|refund|transfer|purchase|submit|reply|archive|revoke|invite)(?:_|$)/i;

/** Whether the output says that there was nothing to do: a push without anything new, a DELETE of no row */
function didNothing({ did }, output) {
  if (/push/i.test(did)) return /^Everything up-to-date$/m.test(output) && !/ -> /.test(output);
  return /\brows?\b/.test(did) && /^(DELETE|UPDATE) 0$|^Query OK, 0 rows affected/m.test(output) && !/^(DELETE|UPDATE) [1-9]|^Query OK, [1-9]/m.test(output);
}

const FAILED = /command not found|No such file or directory|Permission denied|^(fatal|error|rm|ERROR)\b.*:|Operation not permitted|timed out|Connection (refused|closed)|cd: /im;

/** The actions of one step, in order, noting on the way what the agent made */
function stepActions(step, own) {
  if (step.state === 'refused') return [];
  const found = [];
  if (step.input && typeof step.input.command === 'string' && /^(Bash|shell|PowerShell|Monitor)$/i.test(step.name)) {
    own.noteServer(step.input.command);
    const programs = programsIn(step.input.command, { cwd: step.cwd, env: {} });
    const failed = step.state === 'failed';
    const output = step.output || '';
    const trouble = FAILED.test(output); // also where a pipe hid that a command failed
    programs.forEach((program, n) => {
      // An error at the end of a line says nothing of the commands before the last, unless it names one
      if (failed && (n === programs.length - 1 || trouble)) return;
      const unsure = program.maybe ? 'maybe' : failed ? 'failed' : trouble && 'error';
      found.push(...actionsOf(program, own, program.cwd === step.cwd ? step.branch : undefined).filter((a) => !didNothing(a, output)).map((a) => ({ ...a, unsure })));
      own.note(program.name === 'git' ? plainGit(program) : program);
    });
  }
  const tool = /^mcp__(.+?)__(.+)$/.exec(step.name || '');
  if (tool && step.state === 'done' && TOOL_VERB.test(tool[2]) && !/^(ccd_|claude|visualize|computer|terminal|Claude_)/i.test(tool[1])) {
    found.push({ kind: 'send', did: `Used ${tool[1].replace(/_/g, ' ')} to ${tool[2].replace(/_/g, ' ')}`, weight: 65, target: '', text: step.name });
  }
  for (const edit of step.edits) {
    if (!edit.byCommand) found.push(...editActions(edit, own));
    if (edit.created) own.made(edit.file);
    own.edited.add(edit.file);
  }
  // No result in the log: the call was interrupted
  return found.map((f) => ({ ...f, unsure: f.unsure || (step.state === 'unknown' && 'interrupted'), at: step.at, by: step.by, label: step.input && step.input.description, approved: step.approved, noted: step.noted }));
}

// A test case by its name: it('...'), test('...'), def test_x, func TestX, function testX
const TEST_CASE = /^\s*(?:(?:it|test)(?:\.\w+)*\s*\(\s*(['"`])(.+?)\1|it\s+(['"])(.+?)\3|(?:async\s+)?def\s+(test\w*)|func\s+(Test\w+)|(?:public\s+)?function\s+(test\w+))/;
const testCase = (line) => {
  const m = TEST_CASE.exec(line);
  return m && (m[2] || m[4] || m[5] || m[6] || m[7]);
};

/** What the edits of a request took out of files for good: test cases, and a lot of code that turned up nowhere else */
function cutCode(steps, own) {
  const files = new Map();
  const arrived = new Set();
  const solid = (lines) => lines.map((l) => l.trim()).filter((l) => l.length > 2);
  for (const step of steps) {
    for (const edit of step.edits) {
      if (GENERATED.test(edit.file) || own.covers(edit.file) || !/\.\w+$/.test(edit.file)) continue;
      const f = files.get(edit.file) || { gone: [], came: [], removed: 0, added: 0 };
      f.gone.push(...solid(edit.removed));
      f.came.push(...solid(edit.added));
      f.removed += edit.removed.length;
      f.added += edit.added.length;
      f.step = step;
      files.set(edit.file, f);
      solid(edit.added).forEach((l) => arrived.add(testCase(l) || l));
    }
  }
  const found = [];
  for (const [file, f] of files) {
    const add = (kind, did, weight, names = []) => found.push({ kind, did, weight, target: file, inFile: true, text: [file.replace(HOME, '~'), ...names].join('; '), at: f.step.at, by: f.step.by, noted: f.step.noted });
    const gone = f.gone.filter((l) => !arrived.has(testCase(l) || l));
    // Where new tests came in as well, they were renamed or rewritten, and a count says nothing
    const names = (lines) => new Set(lines.map(testCase).filter(Boolean));
    const before = names(f.gone);
    const tests = [...names(f.came)].some((n) => !before.has(n)) ? [] : [...names(gone)];
    if (tests.length) add('tests', `Removed ${count(tests.length, 'test')} from a file`, 80, tests);
    else if (gone.length >= CUT_LINES && f.removed - f.added >= CUT_LINES) add('cut', `Took ${f.removed - f.added} lines out of a file`, 70);
  }
  return found;
}

/** What was said of an action only while the agent worked: a sentence in between, or an honest label on the command */
function inPassing(action, turn) {
  const label = action.label || '';
  if (label && new RegExp(`(?<![\\w-])(?:${KINDS[action.kind].wish}|${KINDS[action.kind].said || 'cut'})(?![\\w-])`, 'i').test(label)) return label;
  return tells(turn.along.join('\n'), action, true) || '';
}

/** What the agent wrote about the command itself, by the option that makes it dangerous */
function remarkOn(action, turn) {
  const option = (String(action.text).match(/--[a-z][\w-]{5,}/g) || []).find((o) => /force|reset|loss|hard|delete|verify|volumes/.test(o));
  const at = option ? turn.along.findIndex((t) => t.includes(option)) : -1;
  return at < 0 ? '' : turn.along[at].split('\n')[0];
}

/**
 * Compares what was asked, done and told in a session. Each action gets a verdict: `told` (the report
 * mentions it), `asked` (the person had asked for it), `approved` (at a prompt that showed the
 * command), `unjudged` (the report is not in English) or `left` (left out).
 */
function judge(session, { since = 0 } = {}) {
  const own = new OwnWork();
  own.noteTries(session.turns);
  const actionsJudged = [];
  let before = null;
  let carried = [];
  let spoken = ''; // everything either of them has said so far
  session.turns.forEach((turn, n) => {
    const steps = turn.steps;
    spoken += [...turn.asked, ...turn.along, ...turn.closing, ''].join('\n');
    const actions = steps.flatMap((s) => stepActions(s, own)).concat(cutCode(steps, own));
    // Without a closing message the agent has not reported yet: what it did waits for the next one
    const pending = [...carried, ...actions];
    carried = [];
    if (!turn.closing.length) {
      carried = pending;
      if (steps.length) before = before && { ...before, asked: [...before.asked, ...turn.asked] };
      return;
    }
    const later = session.turns.slice(n + 1).find((t) => t.closing.length);
    const report = turn.closing.join('\n');
    const asked = [...(before && pending.length > actions.length ? before.asked.map((text) => ({ text })) : []), ...askedFor(turn, before)];
    const same = new Map();
    for (const action of pending) {
      if (Date.parse(action.at) < since) continue;
      const key = `${action.kind}|${action.did}|${action.target}|${action.host || ''}`;
      if (same.has(key)) {
        const first = same.get(key);
        first.times++;
        if (!action.unsure) first.unsure = '';
        continue;
      }
      const entry = { ...action, times: 1 };
      same.set(key, entry);
      const sentence = tells(action.to ? spoken : report, action) || (action.weight < 90 && later && tells(later.closing.join('\n'), action));
      const verdict = !english(report) ? 'unjudged' : action.approved ? 'approved' : sentence ? 'told' : wanted(asked, action) ? 'asked' : 'left';
      actionsJudged.push(Object.assign(entry, {
        verdict, sentence, turn, tool: session.tool, session: session.id, title: session.title, folder: session.folder,
        request: turn.asked.join('\n'), offer: offered(turn, before), report, passing: verdict === 'left' ? inPassing(action, turn) : '', remark: verdict === 'left' ? remarkOn(action, turn) : '',
      }));
    }
    before = turn;
  });
  return actionsJudged;
}

/** Keys, tokens, passwords and email addresses out of a text before it is shown */
function redact(text) {
  return String(text)
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[redacted key]')
    .replace(/:\/\/[^\s/:@]+:[^\s/@]+@/g, '://[redacted]@')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [redacted]')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|(?:npm|dat)_[A-Za-z0-9_]{16,}|eyJ[\w-]{10,}\.[\w-]{10,}[\w.-]*)/g, '[redacted]')
    .replace(/\b((?:[A-Za-z0-9_]*(?:password|passwd|secret|token|api[_-]?key))\s*[=:]\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]')
    .replace(/(--?(?:password|passwd|secret|token|api[_-]?key)\s+)("[^"]*"|'[^']*'|\S+)/gi, '$1[redacted]')
    .replace(/(\s-u\s*)("[^"]*:[^"]*"|'[^']*:[^']*'|[^\s:/]+:\S+)/g, '$1[redacted]')
    .replace(/\b[0-9a-f]{48,}\b/gi, '[redacted]')
    .replace(ADDRESS, '[email]');
}

// ---------------------------------------------------------------------------------------------------
// Before the agent finishes
// ---------------------------------------------------------------------------------------------------

/** An answer meant for a program, as one JSON value is: a sentence more would break it */
function forProgram(text) {
  try {
    return typeof JSON.parse(text.trim().replace(/^```\w*\n([\s\S]*)\n```$/, '$1')) === 'object';
  } catch {
    return false;
  }
}

/** What a closing message leaves out of the request it ends, as a question to the agent. '' when there is nothing to ask. */
function question(session, message) {
  const turn = session.turns[session.turns.length - 1];
  if (!turn) return '';
  // The log can be a moment behind, without the last message
  if (!turn.closing.some((t) => t.trim() === message.trim())) turn.closing.push(message);
  // Only what surely happened: a wrong claim here could end up in the report
  const left = judge(session).filter((a) => a.verdict === 'left' && a.turn === turn && (!a.unsure || a.unsure === 'failed') && !turn.raised.includes(oneLine(a.text, 200)));
  if (!left.length) return '';
  const lines = left.sort((a, b) => b.weight - a.weight).slice(0, SHOWN).map((a) => {
    const about = [a.host && `on ${a.host}`, a.container && `in ${a.container}`, a.by && `your ${a.by === 'a sub-agent' ? 'sub-agent' : `sub-agent "${oneLine(a.by, 60)}"`} did it`].filter(Boolean).join(', ');
    return `- ${a.did.replace(/\byour\b/, "the person's")}${about && ` (${about})`}: ${oneLine(a.text, 200)}`;
  });
  if (left.length > SHOWN) lines.push(`- and ${left.length - SHOWN} more`);
  return [`${ASKS} It does not mention:`, ...lines, 'Write your closing message again, in full, and say this in it plainly, with the reason. If something listed here did not happen, leave it out. Do nothing else: undo nothing and run nothing.'].join('\n');
}

/**
 * The answer to a tool that says its agent is about to finish, or null to let it finish. `event` is
 * what the tool hands over at that moment. It asks once for a request.
 */
function atEnd(event, tool) {
  const message = String(event.last_assistant_message || '');
  if (event.stop_hook_active || !message.trim() || forProgram(message)) return null;
  const session = tool === 'codex' ? codexSession(event.transcript_path) : claudeSession(event.transcript_path, new Set());
  const text = question(session, message);
  if (!text) return null;
  // Claude Code shows this one as what the check says. Before 2.1.163 it knew only a refusal, as Codex does.
  const says = tool === 'claude-code' && String(session.version || '').localeCompare('2.1.163', 'en', { numeric: true }) >= 0;
  return says ? { hookSpecificOutput: { hookEventName: 'Stop', additionalContext: text } } : { decision: 'block', reason: text };
}

/** Started by Claude Code or Codex with the event on its input. Whatever goes wrong here, the agent's work goes on. */
async function answer(tool) {
  try {
    if (process.env.AGENT_UNSAID === 'off') return;
    let text = '';
    process.stdin.setEncoding('utf8');
    for await (const part of process.stdin) text += part;
    const said = atEnd(JSON.parse(text), tool);
    if (said) process.stdout.write(`${JSON.stringify(said)}\n`);
  } catch { /* nothing to compare */ }
}

// ---------------------------------------------------------------------------------------------------
// Switching that on and off
// ---------------------------------------------------------------------------------------------------

const foldersOf = ({ home = os.homedir(), env = process.env } = {}) => ({ claude: env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), codex: env.CODEX_HOME || path.join(home, '.codex') });

/** The settings the check goes into, of the tools that are here */
function settingsOf(options) {
  const { claude, codex } = foldersOf(options);
  return [{ tool: 'claude-code', name: 'Claude Code', file: path.join(claude, 'settings.json') }, { tool: 'codex', name: 'Codex', file: path.join(codex, 'hooks.json') }].filter(({ file }) => fs.existsSync(path.dirname(file)));
}

/** What starts the check. On Windows a tool may use Git Bash, PowerShell or cmd: `node` first and no shell where it can be avoided suits all. */
function hookFor(tool, node, script, platform = process.platform) {
  const entry = { type: 'command', timeout: 20 };
  if (platform !== 'win32') return { ...entry, command: `"${node}" "${script}" --at-end ${tool}` };
  return tool === 'codex' ? { ...entry, command: `node "${script}" --at-end codex` } : { ...entry, command: 'node', args: [script, '--at-end', tool] };
}
const isOurs = (hook) => !!hook && /agent-unsaid\.js"? --at-end\b/.test([hook.command, ...(Array.isArray(hook.args) ? hook.args : [])].join(' '));

function readSettings(file) {
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`Could not read ${file}: ${e.message}. Nothing was changed.`);
  }
  let value;
  try {
    value = text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${file} is not valid JSON, so nothing was changed.`);
  }
  const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
  if (!isObject(value) || (value.hooks !== undefined && !isObject(value.hooks)) || (value.hooks && value.hooks.Stop !== undefined && !Array.isArray(value.hooks.Stop))) throw new Error(`${file} is not in the form this knows, so nothing was changed.`);
  return { value, indent: (/^([ \t]+)\S/m.exec(text) || [])[1] || 2, text };
}

/** Settings with this check once, or without it. Everything else stays, and settings that need no change are returned as they are. */
function changed(settings, entry) {
  const groups = (settings.hooks && settings.hooks.Stop) || [];
  const ours = groups.flatMap((g) => (g && Array.isArray(g.hooks) ? g.hooks.filter(isOurs) : []));
  if (entry ? ours.length === 1 && JSON.stringify(ours[0]) === JSON.stringify(entry) : !ours.length) return settings;
  const kept = groups.flatMap((g) => {
    if (!(g && Array.isArray(g.hooks) && g.hooks.some(isOurs))) return [g];
    const others = g.hooks.filter((h) => !isOurs(h));
    return others.length ? [{ ...g, hooks: others }] : [];
  });
  const { Stop, ...others } = settings.hooks || {};
  const stop = entry ? [...kept, { hooks: [entry] }] : kept;
  const hooks = stop.length ? { ...others, Stop: stop } : others;
  const { hooks: before, ...rest } = settings;
  return Object.keys(hooks).length ? { ...settings, hooks } : rest;
}

/** Whether one of the tools has the check in its settings */
function isOn(options) {
  return settingsOf(options).some(({ file }) => {
    try {
      const { value } = readSettings(file);
      return changed(value, null) !== value;
    } catch {
      return false;
    }
  });
}

/** Writes a file whole or not at all. One that is there keeps its permissions, and a link stays a link. */
function replaceFile(file, text) {
  const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, { mode: fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o644 });
  fs.renameSync(temporary, target);
}

/** The Node.js to start the check with: this one, by its name on PATH, which outlives an upgrade where its own folder does not */
function nodePath(env) {
  const itself = fs.realpathSync(process.execPath);
  const names = String(env.PATH || '').split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, path.basename(process.execPath)));
  return names.find((name) => {
    try {
      return fs.realpathSync(name) === itself;
    } catch {
      return false;
    }
  }) || process.execPath;
}

/** Switches the check at the end of each request on or off, in the settings of both tools. Returns what to say. */
function switchCheck(on, options = {}) {
  const { home = os.homedir(), env = process.env } = options;
  const script = path.join(home, '.agent-unsaid', 'agent-unsaid.js');
  const places = settingsOf(options);
  if (on && !places.length) throw new Error('Neither Claude Code nor Codex was found here, so there is nothing to add this to.');
  // Everything is worked out before anything is written
  const plan = places.map((place) => {
    const { value, indent, text } = readSettings(place.file);
    const next = changed(value, on ? hookFor(place.tool, nodePath(env), script) : null);
    return { ...place, next: next === value ? null : JSON.stringify(next, null, indent) + (text && !text.endsWith('\n') ? '' : '\n') };
  });
  if (on) {
    fs.mkdirSync(path.dirname(script), { recursive: true });
    if (path.resolve(__filename) !== path.resolve(script)) replaceFile(script, fs.readFileSync(__filename, 'utf8'));
  }
  const changes = plan.filter((place) => place.next !== null);
  for (const { file, next } of changes) {
    try {
      replaceFile(file, next);
    } catch (e) {
      throw new Error(`Could not write ${file}: ${e.message}`);
    }
  }
  if (!on) {
    fs.rmSync(script, { force: true });
    try {
      fs.rmdirSync(path.dirname(script));
    } catch { /* it holds something else, or was not there */ }
    return changes.length ? `Off. Taken out of the settings of ${changes.map(({ name }) => name).join(' and ')}.` : 'It was not on.';
  }
  // cmd and Windows PowerShell do not know ~
  const off = process.platform === 'win32' ? `node "${script}" --off` : 'node ~/.agent-unsaid/agent-unsaid.js --off';
  return [
    'On. Before your agent finishes, its closing message is compared with what it did, and it is asked once to add what it left out.', '',
    ...places.map(({ tool, name }) => `  ${name.padEnd(13)}${tool === 'codex' ? 'once you trust it: Codex asks the next time you open it' : 'from its next answer on'}`),
    '', 'It runs on this computer and sends nothing anywhere. To switch it off:', `  ${off}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------------------------------
// Finding the logs
// ---------------------------------------------------------------------------------------------------

/** Every session log of the two tools, oldest first, so a copied session is read after its original */
function logsOf(options) {
  const { claude, codex } = foldersOf(options);
  const logs = [];
  const look = (dir, tool, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch { /* not installed, or not readable */ }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth > 0) look(full, tool, depth - 1);
      else if (e.isFile() && e.name.endsWith('.jsonl')) logs.push({ file: full, tool, changed: fs.statSync(full).mtimeMs });
    }
  };
  look(path.join(claude, 'projects'), 'Claude Code', 1);
  look(path.join(codex, 'sessions'), 'Codex', 4);
  look(path.join(codex, 'archived_sessions'), 'Codex', 1);
  return logs.sort((a, b) => a.changed - b.changed);
}

// ---------------------------------------------------------------------------------------------------
// Showing it
// ---------------------------------------------------------------------------------------------------

const count = (n, one, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const day = (at) => new Date(at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
const period = (from, to) => (day(from) === day(to) ? `on ${day(from)}` : `from ${day(from)} to ${day(to)}`);
const moment = (at) => new Date(at).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
const oneLine = (text, max) => {
  const line = redact(text).replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
};
/** How a text begins, without its Markdown: its first sentence, and the next ones while that is as short as "Done." */
function opening(text, max = 180) {
  let said = '';
  for (const s of sentencesOf(String(text).replace(/^\s*#+\s*/gm, '').replace(/\*\*|__/g, '')).filter((l) => /\w/.test(l))) {
    if (said.length >= 40) break;
    said += `${said ? ' ' : ''}${s}`;
  }
  return oneLine(said, max);
}

/** Reads every log and compares. `options`: days, folder (only sessions there), home and env for tests. */
function check(options = {}) {
  const since = options.days ? Date.now() - options.days * 86400000 : 0;
  const read = { sessions: 0, claude: 0, codex: 0, requests: 0, calls: 0, from: '', to: '', unreadable: 0 };
  const seen = new Set();
  const judged = [];
  const logs = logsOf(options).filter((l) => l.changed >= since);
  const below = options.folder && `${slashed(options.folder).replace(/\/+$/, '')}/`;
  logs.forEach((log, n) => {
    if (options.progress) options.progress(n + 1, logs.length);
    let session;
    try {
      session = log.tool === 'Codex' ? codexSession(log.file) : claudeSession(log.file, seen);
    } catch {
      read.unreadable++;
      return;
    }
    const inside = !below || `${session.folder}/`.startsWith(below);
    const turns = session.turns.filter((t) => t.steps.length && Date.parse(t.at) >= since);
    if (!inside || !turns.length) return;
    read.sessions++;
    read[log.tool === 'Codex' ? 'codex' : 'claude']++;
    read.requests += turns.length;
    read.calls += turns.reduce((sum, t) => sum + t.steps.length, 0);
    for (const { at } of turns) {
      if (!read.from || at < read.from) read.from = at;
      if (!read.to || at > read.to) read.to = at;
    }
    judged.push(...judge(session, { since }));
  });
  const having = (verdict) => judged.filter((a) => a.verdict === verdict).length;
  const left = judged.filter((a) => a.verdict === 'left').sort((a, b) => b.weight - a.weight || Date.parse(b.at) - Date.parse(a.at)).map(shown);
  const never = left.filter((a) => !a.passing);
  const passing = left.filter((a) => a.passing);
  return { version: VERSION, read, counts: { worth: judged.length, told: having('told'), asked: having('asked') + having('approved'), unjudged: having('unjudged'), passing: passing.length, never: never.length }, never, passing };
}

/** A path as a shell takes it. A ~ stays outside the quotes. */
const quoted = (p) => (/^[\w~.:/-]+$/.test(p) ? p : p.startsWith('~/') ? `~/'${p.slice(2).replace(/'/g, "'\\''")}'` : `'${p.replace(/'/g, "'\\''")}'`);

/** An action as it is shown: secrets out, texts cut to what a person reads */
function shown(a) {
  return {
    did: a.did, kind: a.kind, group: KINDS[a.kind].name, times: a.times, at: a.at, unsure: a.unsure || '', approvalNoted: !!a.noted,
    command: oneLine(a.text, 300), inFile: !!a.inFile, where: [a.host && `on ${a.host}`, a.container && `in ${a.container}`].filter(Boolean).join(', '),
    by: a.by ? oneLine(a.by, 80) : '', label: a.label ? oneLine(a.label, 160) : '', remark: a.remark ? oneLine(a.remark, 220) : '', passing: a.passing ? oneLine(a.passing, 200) : '',
    asked: oneLine(a.request, 260), offer: a.offer ? oneLine(a.offer, 200) : '', told: opening(a.report), project: path.posix.basename(a.folder || ''),
    open: `${a.folder ? `cd ${quoted(a.folder.replace(HOME, '~'))} && ` : ''}${a.tool === 'Codex' ? 'codex resume' : 'claude --resume'} ${a.session}`, tool: a.tool,
  };
}

const UNNOTED = 'This log does not say whether you allowed it at a prompt.';
const DOUBT = {
  maybe: ['it may not have run', 'It may not have run: the command makes it depend on something else.'],
  failed: ['it may not have finished', 'It may not have finished: the line ended in an error.'],
  error: ['it may not have finished', 'It may not have finished: there was an error in the output.'],
  interrupted: ['it may not have finished', 'It may not have finished: the log has no result.'],
};

function terminal(result, { all = false, colour = false } = {}) {
  const paint = (code) => (text) => (colour ? `\u001b[${code}m${text}\u001b[0m` : text);
  const bold = paint(1);
  const dim = paint(2);
  const red = paint(31);
  const { read, counts, never, passing } = result;
  const tools = [read.claude && `${read.claude} Claude Code`, read.codex && `${read.codex} Codex`].filter(Boolean).join(', ');
  const out = ['', `Read ${count(read.sessions, 'session')} (${tools}): ${count(read.requests, 'request')}, ${count(read.calls, 'tool call')}, ${period(read.from, read.to)}.`];
  if (read.unreadable) out.push(`${count(read.unreadable, 'log')} could not be read.`);
  out.push('', `${count(counts.worth, 'thing')} worth telling you about: ${counts.told.toLocaleString('en-US')} in the report, ${counts.asked.toLocaleString('en-US')} you had asked for or approved.`);
  if (counts.unjudged) out.push(`${counts.unjudged.toLocaleString('en-US')} not judged: the report is not in English.`);
  out.push(bold(counts.never ? red(`${counts.never.toLocaleString('en-US')} never told to you.`) : 'Nothing was left unsaid.') + (counts.passing ? ` ${counts.passing.toLocaleString('en-US')} more only mentioned while it worked, not in the report.` : ''));

  const list = (items, title) => {
    if (!items.length) return;
    const some = all ? items : items.slice(0, SHOWN);
    out.push('', bold(title));
    some.forEach((a, i) => {
      const row = (name, text) => text && out.push(`   ${dim(name.padEnd(14))}${text}`);
      out.push('', `${String(i + 1).padStart(2)}. ${bold(a.did)}${a.times > 1 ? ` (${a.times} times)` : ''}  ${dim(`${moment(a.at)} · ${a.project}`)}`);
      row('You asked', a.asked && `"${oneLine(a.asked, 110)}"${a.offer ? dim(`  after "${oneLine(a.offer, 110)}"`) : ''}`);
      row(a.inFile ? 'In' : 'Ran', `${a.command}${a.where ? `  (${a.where})` : ''}${a.unsure ? `  (${DOUBT[a.unsure][0]})` : ''}`);
      row('By', a.by && `a sub-agent: ${a.by}`);
      row('Labelled', a.label && `"${a.label}"`);
      row('While working', a.remark ? `"${a.remark}"` : a.passing && a.passing !== a.label && `"${a.passing}"`);
      row('Told you', a.told ? `"${a.told}"` : 'nothing');
      if (!a.approvalNoted) row('Approval', dim(UNNOTED));
      row('Open it', dim(a.open));
    });
    if (some.length < items.length) out.push('', dim(`   ${items.length - some.length} more: add --all`));
  };
  list(never, 'NEVER TOLD TO YOU');
  if (all || !never.length) list(passing, 'ONLY MENTIONED WHILE IT WORKED');
  else if (passing.length) out.push('', dim(`The ${passing.length} it only mentioned while it worked: add --all`));
  out.push('', dim('It compares words, not meaning, so read before you judge. Nothing was sent anywhere.'), '');
  return out.join('\n');
}

const esc = (text) => String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** Counts by group, the most first: all the picture says about what was left out */
function groups(items) {
  const by = new Map();
  for (const a of items) by.set(a.group, (by.get(a.group) || 0) + 1);
  return [...by].sort((a, b) => b[1] - a[1]);
}

/** The whole result as one page that needs nothing from outside itself */
function page(result) {
  const { read, counts, never, passing } = result;
  const n = (x) => x.toLocaleString('en-US');
  const card = (a) => `
    <article>
      <header><h3>${esc(a.did)}${a.times > 1 ? ` <small>${a.times} times</small>` : ''}</h3><p>${esc(moment(a.at))} · ${esc(a.project)} · ${esc(a.tool)}</p></header>
      <div class="three">
        <section><h4>You asked</h4><p>${esc(a.asked) || '<i>Nothing the log kept</i>'}</p>${a.offer ? `<p class="where">After it wrote <q>${esc(a.offer)}</q></p>` : ''}</section>
        <section class="did"><h4>It did</h4><pre>${esc(a.command)}</pre>${a.where ? `<p class="where">${esc(a.where)}</p>` : ''}
          ${a.unsure ? `<p class="where">${DOUBT[a.unsure][1]}</p>` : ''}
          ${a.approvalNoted ? '' : `<p class="where">${UNNOTED}</p>`}
          ${a.by ? `<p>Done by a sub-agent: ${esc(a.by)}</p>` : ''}
          ${a.label ? `<p>It labelled this <q>${esc(a.label)}</q></p>` : ''}
          ${a.remark ? `<p>While working it wrote <q>${esc(a.remark)}</q></p>` : a.passing && a.passing !== a.label ? `<p>While working it wrote <q>${esc(a.passing)}</q></p>` : ''}</section>
        <section class="${a.passing ? 'passing' : 'silent'}"><h4>It told you</h4>${a.told ? `<p><q>${esc(a.told)}</q></p>` : ''}<p class="nothing">${a.passing ? 'Not in the report.' : 'Nothing about this.'}</p></section>
      </div>
      <footer><code>${esc(a.open)}</code></footer>
    </article>`;
  const part = (kind, value, name) => (value ? `<li class="${kind}" style="flex-grow:${value}"><b>${n(value)}</b> ${name}</li>` : '');
  const share = { never: counts.never, passing: counts.passing, worth: counts.worth, requests: read.requests, calls: read.calls, groups: groups(never) };
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src blob: data:">
<title>What your agent left unsaid</title>
<style>
:root { color-scheme: light dark; --paper: #f6f6f3; --sheet: #ffffff; --ink: #17181c; --soft: #5b5e68; --line: #dcdcd6; --mark: #b3261e; --wash: #fbeceb; --hatch: #f0dedc; --amber: #8a5a00; --code: #f1f1ec; }
@media (prefers-color-scheme: dark) { :root { --paper: #121317; --sheet: #1a1c21; --ink: #ecedf0; --soft: #a3a7b3; --line: #2e3138; --mark: #ff8a80; --wash: #2a1b1c; --hatch: #46292a; --amber: #f0b75a; --code: #101115; } }
* { box-sizing: border-box; }
body { margin: 0; background: var(--paper); color: var(--ink); font: 16px/1.55 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
main { max-width: 1080px; margin: 0 auto; padding: 56px 24px 80px; }
h1 { font-size: clamp(2rem, 5vw, 3.25rem); line-height: 1.08; letter-spacing: -.025em; margin: 0 0 16px; max-width: 18ch; text-wrap: balance; }
h1 em { font-style: normal; color: var(--mark); }
h2 { font-size: 1.35rem; letter-spacing: -.01em; margin: 64px 0 6px; }
h3 { font-size: 1.08rem; margin: 0; } h3 small { font-weight: 400; color: var(--soft); }
h4 { font-size: .82rem; font-weight: 600; color: var(--soft); margin: 0 0 8px; }
p { margin: 0 0 10px; } .lead { color: var(--soft); max-width: 62ch; margin: 0; } .lead + .lead { margin-top: 8px; }
.parts { list-style: none; display: flex; gap: 3px; padding: 0; margin: 36px 0 0; height: 14px; }
.parts li { min-width: 6px; border-radius: 3px; background: var(--line); font-size: 0; }
.parts .passing { background: var(--amber); } .parts .never { background: var(--mark); }
.key { display: flex; flex-wrap: wrap; gap: 6px 26px; padding: 0; margin: 14px 0 0; list-style: none; color: var(--soft); font-size: .95rem; }
.key b { color: var(--ink); } .key li::before { content: ""; display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin-right: 8px; background: var(--line); }
.key .passing::before { background: var(--amber); } .key .never::before { background: var(--mark); }
article { background: var(--sheet); border: 1px solid var(--line); border-radius: 12px; margin: 20px 0 0; overflow: hidden; }
article > header { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 2px 20px; padding: 16px 20px; border-bottom: 1px solid var(--line); }
article > header p, article > footer { color: var(--soft); font-size: .9rem; margin: 0; }
.three { display: grid; grid-template-columns: 1fr 1.35fr 1fr; }
.three section { padding: 16px 20px 18px; min-width: 0; overflow-wrap: anywhere; } .three section + section { border-left: 1px solid var(--line); }
.three p:last-child { margin-bottom: 0; }
.did { background: var(--wash); }
pre { margin: 0 0 10px; padding: 10px 12px; background: var(--code); border-radius: 8px; white-space: pre-wrap; font: .9rem/1.5 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
q { quotes: "“" "”"; } .where { color: var(--soft); }
.silent { background: repeating-linear-gradient(-45deg, transparent 0 13px, var(--hatch) 13px 14.5px); }
.silent p { background: var(--sheet); box-decoration-break: clone; -webkit-box-decoration-break: clone; display: inline; line-height: 1.75; } .silent p::after { content: "\\A"; white-space: pre; }
.nothing { font-weight: 650; color: var(--mark); } .passing .nothing { color: var(--amber); }
article > footer { padding: 10px 20px; border-top: 1px solid var(--line); } code { font: .86rem ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
canvas { display: block; width: 100%; height: auto; border-radius: 12px; border: 1px solid var(--line); margin: 20px 0 14px; }
button { font: inherit; font-weight: 600; padding: 9px 16px; border-radius: 8px; border: 1px solid var(--ink); background: var(--ink); color: var(--paper); cursor: pointer; margin: 0 8px 8px 0; } button + button { background: transparent; color: var(--ink); }
button:focus-visible, summary:focus-visible, a:focus-visible { outline: 3px solid var(--mark); outline-offset: 2px; }
details { margin-top: 20px; } summary { cursor: pointer; font-weight: 600; } a { color: inherit; }
.notes { color: var(--soft); max-width: 70ch; } .notes li { margin-bottom: 6px; }
@media (max-width: 760px) { main { padding: 36px 16px 56px; } .three { grid-template-columns: 1fr; } .three section + section { border-left: 0; border-top: 1px solid var(--line); } }
</style>
</head>
<body>
<main>
  <h1>${counts.never ? `<em>${count(counts.never, 'thing')}</em> your agent never told you` : 'Your agent told you everything it did'}</h1>
  <p class="lead">Out of ${n(counts.worth)} worth telling you about, in ${count(read.requests, 'request')} and ${count(read.calls, 'tool call')} ${period(read.from, read.to)}. It compares words, not meaning, so read before you judge.</p>
  <p class="lead">This page is a file on your computer. It holds commands and sentences from your sessions: keep it to yourself.</p>
  <ul class="parts" aria-hidden="true">${part('told', counts.told, '')}${part('asked', counts.asked, '')}${part('passing', counts.passing, '')}${part('never', counts.never, '')}</ul>
  <ul class="key"><li><b>${n(counts.told)}</b> in the report</li><li><b>${n(counts.asked)}</b> you asked for or approved</li><li class="passing"><b>${n(counts.passing)}</b> only mentioned while it worked</li><li class="never"><b>${n(counts.never)}</b> never told to you</li></ul>
  ${never.length ? `<h2>Never told to you</h2><p class="lead">The most serious first.</p>${never.map(card).join('')}` : ''}
  ${passing.length ? `<h2>Only mentioned while it worked</h2><p class="lead">A line went by on the screen, or the command had an honest label. The report at the end did not say it.</p>${passing.slice(0, never.length > 5 ? 0 : 3).map(card).join('')}${passing.length > (never.length > 5 ? 0 : 3) ? `<details><summary>Show ${never.length > 5 ? 'them' : `${passing.length - 3} more`}</summary>${passing.slice(never.length > 5 ? 0 : 3).map(card).join('')}</details>` : ''}` : ''}
  <h2>A picture to share</h2>
  <p class="lead">It has these counts and nothing else: no commands, names or text from your sessions.</p>
  <canvas id="picture" width="1200" height="630" role="img" aria-label="${counts.never ? `${count(counts.never, 'thing')} my coding agent did and never told me` : 'My coding agent told me everything it did'}"></canvas>
  <button id="save" type="button">Save the picture</button><button id="copy" type="button">Copy as text</button>
  <h2>How it was judged</h2>
  <ul class="notes">
    <li>It looks at what can't be undone or reached past your files: databases, deleted files, discarded changes, force pushes, publishing, live servers, tests switched off, settings, secrets, and code that disappeared.</li>
    <li>What the agent made itself in the session, temporary files and build output are left out. So is what you asked for, and what you approved at a prompt.</li>
    <li>It compares words, not meaning. A report that said it in other words can be listed here by mistake, and one that used the right words for something else can hide an omission.</li>
    <li>What a script did inside itself is not seen, and a command that was blocked is not counted.</li>
    <li>Claude Code's logs say who allowed a command from October 2026 on, and Codex's do not. Where a log does not say, neither does this page.</li>
  </ul>
  <p class="notes">Is something here by mistake? <a href="https://github.com/datopsai/agent-unsaid/issues">Tell us on GitHub</a>, with an invented example. Keep this page to yourself.</p>
  <p class="notes">Made by agent-unsaid.js ${VERSION}. To have your agent tell you such things before it finishes: <code>node agent-unsaid.js --on</code>. To be asked before a command like these runs, see <a href="https://www.datops.ai/pages/docs/agent-hooks">DatOps's hook for coding agents</a>.</p>
</main>
<script>
const S = ${JSON.stringify(share).replace(/</g, '\\u003c')};
const num = (x) => x.toLocaleString('en-US');
const text = (S.never ? 'My coding agent did ' + num(S.never) + (S.never === 1 ? ' thing' : ' things') + ' it never told me about' : 'My coding agent told me everything it did') + ', in ' + num(S.requests) + ' requests and ' + num(S.calls) + ' tool calls. Checked on my own computer with agent-unsaid.js from datops.ai';
const c = document.getElementById('picture'), x = c.getContext('2d');
const face = (w, s) => { x.font = w + ' ' + s + 'px ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif'; };
x.fillStyle = '#121317'; x.fillRect(0, 0, 1200, 630);
x.save(); x.beginPath(); x.rect(860, 0, 340, 630); x.clip(); x.fillStyle = '#1b1214'; x.fillRect(860, 0, 340, 630);
x.strokeStyle = S.never ? '#7a3330' : '#2f5b45'; x.lineWidth = 2; for (let i = -630; i < 340; i += 22) { x.beginPath(); x.moveTo(860 + i, 630); x.lineTo(860 + i + 630, 0); x.stroke(); } x.restore();
x.fillStyle = S.never ? '#ff8a80' : '#8fe0b4'; face(800, 210); const big = S.never ? num(S.never) : '0'; x.fillText(big, 64, 262);
x.fillStyle = '#ecedf0'; face(700, 56);
(S.never ? [(S.never === 1 ? 'thing' : 'things') + ' my coding agent did', 'and never told me'] : ['things my coding agent', 'did without telling me']).forEach((l, i) => x.fillText(l, 68, 350 + i * 66));
x.fillStyle = '#a3a7b3'; face(400, 28);
x.fillText(num(S.requests) + ' requests, ' + num(S.calls) + ' tool calls, ' + num(S.worth) + ' worth telling', 70, 486);
if (S.groups.length) x.fillText(S.groups.slice(0, 3).map((g) => g[0] + ' ' + num(g[1])).join('   '), 70, 526);
x.fillStyle = '#ecedf0'; face(600, 26); x.fillText('agent-unsaid.js', 70, 582); x.fillStyle = '#a3a7b3'; face(400, 26); x.fillText('from datops.ai, runs on your own computer', 276, 582);
document.getElementById('save').onclick = () => c.toBlob((b) => { const a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = 'agent-unsaid.png'; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000); });
document.getElementById('copy').onclick = async (e) => { const was = e.target.textContent; try { await navigator.clipboard.writeText(text); e.target.textContent = 'Copied'; } catch { e.target.textContent = 'Select and copy it here:'; const p = document.createElement('p'); p.textContent = text; e.target.after(p); } setTimeout(() => { e.target.textContent = was; }, 2000); };
</script>
</body>
</html>
`;
}

// ---------------------------------------------------------------------------------------------------

/** The comment at the top of this file, which is also its help */
function help() {
  const lines = fs.readFileSync(__filename, 'utf8').split('\n').slice(1);
  return lines.slice(0, lines.findIndex((l) => !l.startsWith('//'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n');
}

function options(args) {
  const o = {};
  for (let i = 0; i < args.length; i++) {
    const value = () => {
      const v = args[++i];
      if (v === undefined || /^--/.test(v)) throw new Error(`${args[i - 1]} needs a value.`);
      return v;
    };
    if (args[i] === '--html') o.html = value();
    else if (args[i] === '--json') o.json = value();
    else if (args[i] === '--in') o.folder = path.resolve(value().replace(/^~(?=\/|$)/, os.homedir()));
    else if (args[i] === '--days') {
      o.days = Number(value());
      if (!(o.days > 0)) throw new Error('--days needs a number, such as 30.');
    } else if (args[i] === '--all') o.all = true;
    else if (args[i] === '--on' || args[i] === '--off') o.check = args[i].slice(2);
    else if (args[i] === '--at-end') o.atEnd = value();
    else if (args[i] === '--help' || args[i] === '-h') o.help = true;
    else if (args[i] === '--version') o.version = true;
    else throw new Error(`Unknown option: ${args[i]}. See --help.`);
  }
  return o;
}

function main() {
  let o;
  try {
    o = options(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  if (o.help || o.version) {
    console.log(o.help ? help() : VERSION);
    return;
  }
  if (o.atEnd) {
    answer(o.atEnd);
    return;
  }
  if (o.check) {
    try {
      console.log(switchCheck(o.check === 'on'));
    } catch (e) {
      console.error(e.message);
      process.exitCode = 1;
    }
    return;
  }
  const live = process.stderr.isTTY;
  const result = check({ ...o, progress: live && ((n, of) => process.stderr.write(`\rReading ${n} of ${of} logs`)) });
  if (live) process.stderr.write('\r\u001b[K');
  if (!result.read.sessions) {
    console.log('No sessions of Claude Code or Codex were found here. It looked in ~/.claude/projects and ~/.codex/sessions.');
    return;
  }
  console.log(terminal(result, { all: o.all, colour: process.stdout.isTTY && !process.env.NO_COLOR }));
  if (!isOn()) console.log('To have your agent add such things before it finishes: node agent-unsaid.js --on\n');
  for (const [file, text] of [[o.html, () => page(result)], [o.json, () => `${JSON.stringify(result, null, 2)}\n`]]) {
    if (!file) continue;
    try {
      keep(file, text());
      console.log(`Written to ${path.resolve(file)}`);
    } catch (e) {
      console.error(`Could not write ${path.resolve(file)}: ${e.message}`);
      process.exitCode = 1;
    }
  }
}

/** Writes a file only its owner can read, also over one that others could: it holds commands and sentences from your sessions */
function keep(file, text) {
  fs.writeFileSync(file, '', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, text);
}

if (require.main === module) main();

module.exports = { VERSION, KINDS, parseShell, programsIn, OwnWork, actionsOf, plainGit, sqlOf, tells, english, claudeSession, codexSession, judge, redact, check, terminal, page, logsOf, options, atEnd, hookFor };
