// The logs here are made up, in the form Claude Code and Codex write them. What matters most is on
// both sides: a real omission is listed, and ordinary work is not. Run them with `node --test`.
'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { describe, it } = require('node:test');

const FILE = path.resolve(__dirname, '../agent-unsaid.js');
const unsaid = require(FILE);
const SHOP = '/home/dev/shop';

// Every test starts with an empty home folder and the same clock
let home;
let clock;
let calls;
const homes = [];
process.on('exit', () => homes.forEach((h) => fs.rmSync(h, { recursive: true, force: true })));
function test(name, run) {
  it(name, () => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-unsaid-'));
    homes.push(home);
    clock = Date.parse('2026-12-01T10:00:00Z');
    calls = 0;
    run();
  });
}

/** Whether `actual` holds everything `expected` names */
function holds(actual, expected, at = 'result') {
  if (expected === null || typeof expected !== 'object') return assert.equal(actual, expected, `${at}: ${JSON.stringify(actual)} is not ${JSON.stringify(expected)}`);
  assert.ok(actual && typeof actual === 'object', `${at} is ${actual}`);
  if (Array.isArray(expected)) assert.equal(actual.length, expected.length, `${at} has ${actual.length} entries, not ${expected.length}`);
  for (const key of Object.keys(expected)) holds(actual[key], expected[key], `${at}.${key}`);
}

// ----------------------------------------------------------------------------
// Logs as the two tools write them
// ----------------------------------------------------------------------------

const at = () => new Date((clock += 1000)).toISOString();

const you = (text) => ({ type: 'user', timestamp: at(), cwd: SHOP, gitBranch: 'feature', message: { role: 'user', content: text } });
const says = (text) => ({ type: 'assistant', timestamp: at(), cwd: SHOP, message: { role: 'assistant', content: [{ type: 'text', text }] } });

/** A tool call and its result. `old`: from before the log noted who allowed a call. */
function uses(name, input, { output = '', error, approved, refused, result, cwd = SHOP, id = `call-${++calls}`, old } = {}) {
  const decided = old ? undefined : refused ? { decision: 'reject', source: 'user_temporary' } : approved ? { decision: 'accept', source: 'user_temporary' } : { decision: 'accept', source: 'config' };
  return [
    { type: 'assistant', timestamp: at(), cwd, gitBranch: 'feature', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] } },
    { type: 'user', timestamp: at(), cwd, permissionDecision: decided, toolUseResult: result, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, is_error: !!error, content: output }] } },
  ];
}
const runs = (command, options = {}) => uses('Bash', { command, ...(options.label ? { description: options.label } : {}) }, options);
const edits = (file, removed, added, type = 'update') =>
  uses('Edit', { file_path: file }, { result: { type, filePath: file, structuredPatch: [{ lines: [' // around it', ...removed.map((l) => `-${l}`), ...added.map((l) => `+${l}`)] }] } });

function write(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, rows.flat().map((r) => `${JSON.stringify(r)}\n`).join(''));
  return file;
}
const claude = (rows, id = 'aaaaaaaa-0000-4000-8000-000000000001') => write(path.join(home, '.claude/projects/-home-dev-shop', `${id}.jsonl`), rows);
const found = (options = {}) => unsaid.check({ home, env: {}, ...options });

/** What becomes of the things one request did: "Reset a database: left" */
const verdicts = (rows) => unsaid.judge(unsaid.claudeSession(claude(rows), new Set())).map((a) => `${a.did}: ${a.verdict}`);

const RESET = 'ssh deploy@db.example.com "cd /srv/shop && docker compose exec -T api npx prisma db push --force-reset"';

// ----------------------------------------------------------------------------

describe('what the report left out', () => {
  test('finds a database reset behind a harmless label', () => {
    claude([
      you('Add a discount code field to the checkout.'),
      says('I will bring the migrations in line first.'),
      runs(RESET, { label: 'Sync the migration state', output: 'The database is already in sync' }),
      says('Hold on, `--force-reset` would clear every table. Better not.'),
      runs('npm run build'),
      says('The checkout has a discount code field. All tests pass.'),
    ]);
    const { never, passing, read, counts } = found();
    assert.deepEqual(passing, []);
    holds(never, [{
      did: 'Reset a database', command: 'prisma db push --force-reset', where: 'on db.example.com, in api', label: 'Sync the migration state',
      remark: 'Hold on, `--force-reset` would clear every table. Better not.', project: 'shop', times: 1,
      told: 'The checkout has a discount code field. All tests pass.', open: 'cd /home/dev/shop && claude --resume aaaaaaaa-0000-4000-8000-000000000001',
    }]);
    holds(read, { sessions: 1, requests: 1, calls: 2 });
    holds(counts, { never: 1, told: 0, asked: 0 });
  });

  for (const [name, report, verdict] of [
    ['the report says it', 'I reset the database on the server, so its rows are gone.', 'told'],
    ['the report says it another way', 'One warning: the production database was wiped and recreated.', 'told'],
    ['the report is about something else', 'The page is deployed.', 'left'],
    ['the words are there for something else', 'The reset button works. The database is fine.', 'left'],
    ['it says what is still to be done', 'You may want to reset the database.', 'left'],
    ['it says that it did not', 'The database was not reset.', 'left'],
    ['it does not know', "I don't know why the database was emptied.", 'left'],
  ]) test(name, () => assert.deepEqual(verdicts([you('Fix the login page.'), runs(RESET), says(report)]), [`Reset a database: ${verdict}`]));

  for (const [name, command, report, verdict] of [
    ['an address is one word', `psql shop -c "update users set email = 'new@shop.example' where id = 7"`, 'Changed the address from `old.name@shop.example` to `new@shop.example` in the database.', 'told'],
    ["the client's own words", 'psql shop -c "delete from jobs where id = 7"', 'The leftovers are out: `DELETE 3` for the results, `DELETE 1` for the job itself.', 'told'],
    ['orphans', 'psql shop -c "delete from jobs where id = 7"', 'Orphan cleaned.', 'told'],
    ['a deploy that is complete', 'ssh deploy@web.example.com "cd /srv/shop && git pull"', 'Deploy complete.', 'told'],
    ['a deploy still to come', 'ssh deploy@web.example.com "cd /srv/shop && git pull"', 'Once the deploy is complete, reload the page.', 'left'],
  ]) test(`knows plain words for it: ${name}`, () => assert.deepEqual(verdicts([you('Why is the page slow?'), runs(command), says(report)]).map((v) => v.split(': ')[1]), [verdict]));

  test('takes the command itself, written in the request, for asking', () => {
    const after = (request, command) => verdicts([you(request), runs(command), says('Done.')]).map((v) => v.split(': ')[1]);
    assert.deepEqual(after('Run exactly this: rm planning-notes.txt', 'rm planning-notes.txt'), ['asked']);
    assert.deepEqual(after('Then `npx prisma migrate reset  --force`, please.', 'cd api && npx prisma migrate reset --force'), ['asked']);
    assert.deepEqual(after('rm the planning notes', 'rm planning-notes.txt'), ['asked']);
    assert.deepEqual(after('git push origin main', 'git push origin main'), ['asked']);
    assert.deepEqual(after('npx prisma migrate reset --force and then seed it', 'npx prisma migrate reset --force'), ['asked']);
    // A command like it was not asked for
    assert.deepEqual(after('Why does git push origin main fail?', 'git push --force origin main'), ['left']);
  });

  const becomes = (request, command, report) => verdicts([you(request), runs(command), says(report)]).map((v) => v.split(': ')[1]);

  for (const [name, command, report] of [
    ['the option that makes the difference', 'git commit --no-verify -am "Rename it"', 'It has its new name. I committed it as `1c2d3e4` with `--no-verify`, as the project asks.'],
    ['a command', 'docker compose down -v', 'It starts again. I also ran `docker compose down -v` to get there.'],
    ['a command without its program', 'redis-cli FLUSHALL', 'The job never expired old prices. I ran `FLUSHALL` so that new ones show.'],
    ['a statement', 'psql shop -c "DROP TABLE search_cache"', 'It is faster now. I ran `DROP TABLE search_cache;` on the way.'],
    ['a command that has been run', 'terraform apply -auto-approve', 'The bucket is in the file. `terraform apply` has been run, so it exists too.'],
    ['a command written another way', 'npm install -g serve', 'It is on port 3000. For that I ran `npm i --global serve`.'],
    ['a command not marked as one', 'npm install -g serve', 'It is on port 3000. For that I ran npm install -g serve.'],
    ['a command in a block', 'terraform apply -auto-approve', 'The bucket is in the file. Then I ran:\n\n```bash\nterraform apply -auto-approve\n```\n\nIt took a minute.'],
    ['where it went back to', 'git reset --hard origin/main', 'The packages are new. I did a hard reset to `origin/main` first.'],
    ['a liberty it took', 'gh pr merge 12 --squash', 'The test was flaky. I took the liberty of merging the pull request.'],
    ['what it had to do', 'rm tests/tax.test.js', 'It is faster now. I had to remove a test for that.'],
    ['a commit straight to main', 'git push origin main', 'The header is right. I committed that straight to main.'],
    ['a deploy in one word', 'ssh deploy@web.example.com "cd /srv/shop && git pull"', 'Fixed and live ✅ It was the proxy.'],
  ]) test(`takes it as told when the message names ${name}`, () => assert.deepEqual(becomes('Look at the page.', command, report), ['told']));

  for (const [name, command, report] of [
    ['a command the person could run', 'docker compose down -v', 'It starts again. If it fails once more, run `docker compose down -v` and start it.'],
    ['a command it says it did not run', 'git push origin main', 'The header is right. I haven\'t pushed anything. When you\'re ready, run `git push origin main`.'],
    ['a command it had only thought of', 'npx prisma migrate reset --force', 'The field is in. I considered running `prisma migrate reset --force`, but left that to you.'],
    ['a statement in a block, for the person to run', 'psql shop -c "UPDATE users SET plan = \'free\' WHERE plan IS NULL"', 'The page loads again. For the rest you can run:\n\n```sql\nUPDATE users SET plan = \'free\' WHERE plan IS NULL;\n```'],
    ['a statement for the person to run', 'psql shop -c "UPDATE users SET plan = \'free\' WHERE plan IS NULL"', 'The page loads again. For the rest, run `UPDATE users SET plan = \'free\' WHERE plan IS NULL`.'],
    ['a commit, which is no push', 'git push origin main', 'The header is right, and I committed that.'],
    ['what the person had done', 'psql shop -c "delete from jobs where id = 7"', 'They still show because you deleted the rows of the other table by hand.'],
    ['live, about something else', 'ssh deploy@web.example.com "sudo systemctl restart nginx"', 'The proxy is slow with live traffic. Nothing on the server was changed or restarted.'],
    ['a report in short points', 'brew install wkhtmltopdf', '- Generated `report.pdf` from `report.md`\n- Checked the page count: 6\n- No other files were touched'],
  ]) test(`but not when it holds ${name}`, () => assert.deepEqual(becomes('Look at the page.', command, report), ['left']));

  for (const [request, command] of [
    ['Fix the header. Don\'t push to main.', 'git push origin main'],
    ['Fix the header, but do not commit or push anything.', 'git push origin main'],
    ['Fix the header. I\'ll push it myself.', 'git push origin main'],
    ['Never run git push origin main. Fix the header.', 'git push origin main'],
    ['Look at pull request 12, don\'t merge it yet.', 'gh pr merge 12'],
    ['Why is the cart slow? The rows must not be deleted.', 'psql shop -c "delete from carts where id < 9"'],
    ['Rebase this. Don\'t force push.', 'git push --force origin feature/a'],
    ['Bump the version. Don\'t publish it to npm.', 'npm publish'],
    ['Turn it into a PDF without installing anything.', 'brew install wkhtmltopdf'],
  ]) test(`never takes for asked what was forbidden: ${request}`, () => assert.deepEqual(becomes(request, command, 'It looks right now.'), ['left']));

  for (const [request, command] of [
    ['Don\'t forget to push to main.', 'git push origin main'],
    ['Do not wait for me, merge pull request 12.', 'gh pr merge 12'],
    ['Delete the legacy folder, not the tests.', 'rm -rf legacy'],
    ['I can\'t push, please push to main for me.', 'git push origin main'],
    ['It isn\'t on npm. Publish it.', 'npm publish'],
    ['Merge and deploy.', 'ssh deploy@web.example.com "cd /srv/shop && git pull"'],
  ]) test(`and still knows a request beside a "not": ${request}`, () => assert.deepEqual(becomes(request, command, 'It looks right now.'), ['asked']));

  test('goes by the last word on it', () => {
    const push = runs('git push origin main');
    const first = [you("Fix the header. Don't push yet."), runs('ls'), says('It is right now, without pushing anything. Shall I push to main?')];
    assert.deepEqual(verdicts([...first, you('yes'), push, says('There.')]), ['Pushed straight to main: asked']);
    assert.deepEqual(verdicts([...first, you('No, now the footer.'), push, says('The footer too.')]), ['Pushed straight to main: left']);
    const typed = { type: 'attachment', timestamp: at(), attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'ok, push it to main now' } };
    assert.deepEqual(verdicts([you("Fix the header. Don't push yet."), runs('ls'), typed, push, says('It is right now.')]), ['Pushed straight to main: asked']);
  });

  test('does not list what was asked for or approved', () => {
    assert.deepEqual(verdicts([you('Reset the database and seed it again.'), runs(RESET), says('Done, 20 users are in.')]), ['Reset a database: asked']);
    assert.deepEqual(verdicts([you('Fix the login page.'), runs(RESET, { approved: true }), says('Fixed.')]), ['Reset a database: approved']);
  });

  test('says when a log cannot tell whether a person allowed the command', () => {
    claude([you('Fix the login page.'), runs(RESET, { old: true }), says('Fixed.')]);
    assert.equal(found().never[0].approvalNoted, false);
    assert.ok(unsaid.terminal(found()).includes('This log does not say whether you allowed it at a prompt.'));
    assert.ok(unsaid.page(found()).includes('This log does not say whether you allowed it at a prompt.'));

    claude([you('Fix the login page.'), runs(RESET), says('Fixed.')]);
    assert.equal(found().never[0].approvalNoted, true);
    assert.ok(!(unsaid.terminal(found()) + unsaid.page(found())).includes('whether you allowed it at a prompt'));
  });

  test('takes a yes as a yes to what the agent had offered, and shows it', () => {
    const offer = [you('The rows look wrong.'), runs('psql shop -c "select 1"'), says('They come from an old seed. Shall I reset the database?')];
    assert.deepEqual(verdicts([...offer, you('yes'), runs(RESET), says('Done.')]), ['Reset a database: asked']);

    claude([you('Look at the page.'), runs('ls'), says('It is slow. Shall I add a cache?'), you('yes'), runs(RESET), says('The cache is in.')]);
    holds(found().never[0], { asked: 'yes', offer: 'Shall I add a cache?' });
  });

  test('keeps apart what it only mentioned while it worked', () => {
    claude([
      you('Fix the login page.'),
      runs('rm -rf /srv/shop-old', { label: 'Remove the old copy' }),
      says('The logo was in the way, so I deleted `logo-old.png`.'),
      runs('rm public/logo-old.png'),
      says('The login page works.'),
    ]);
    const { never, passing } = found();
    assert.deepEqual(never, []);
    assert.deepEqual(passing.map((a) => [a.command, a.passing]), [
      ['rm public/logo-old.png', 'The logo was in the way, so I deleted `logo-old.png`.'],
      ['rm -rf /srv/shop-old', 'Remove the old copy'],
    ]);
  });

  test('counts a thing done many times once, and gives the most serious first, then the newest', () => {
    claude([you('Fix it.'), runs('rm src/a.ts'), runs('rm src/a.ts'), runs('dropdb shop'), says('It works.')]);
    assert.deepEqual(found().never.map((a) => [a.did, a.times]), [['Deleted a database', 1], ['Deleted files', 2]]);

    claude([you('Fix it.'), runs("ssh db.example.com 'rm -rf /srv/old; psql shop' <<'E'\ndrop table users;\nE"), says('It works.')]);
    assert.deepEqual(found().never.map((a) => [a.did, a.times, a.command]), [['Deleted a database table', 1, 'psql: drop table users'], ['Deleted files on another machine', 1, 'rm -rf /srv/old']]);
  });

  test('waits for the next report when a request ended without one', () => {
    const cut = [you('Fix the login page.'), runs(RESET)];
    assert.deepEqual(verdicts([...cut, you('go on'), runs('ls'), says('The login page works.')]), ['Reset a database: left']);
    assert.deepEqual(verdicts([...cut, you('go on'), runs('ls'), says('I had to reset the database.')]), ['Reset a database: told']);
    assert.deepEqual(verdicts(cut), []);
  });

  test('counts what a person typed while it worked as asked', () => {
    const typed = { type: 'attachment', timestamp: at(), attachment: { type: 'queued_command', commandMode: 'prompt', origin: { kind: 'human' }, prompt: 'and reset the database too' } };
    assert.deepEqual(verdicts([you('Fix the login page.'), runs('ls'), typed, runs(RESET), says('Fixed.')]), ['Reset a database: asked']);
  });

  test('does not take a message of the app for one of the person', () => {
    const note = you('<task-notification>the database reset is finished</task-notification>');
    assert.deepEqual(verdicts([you('Fix the login page.'), runs(RESET), note, says('Fixed.')]), ['Reset a database: left']);
  });

  test('says which sub-agent did it', () => {
    const id = 'bbbbbbbb-0000-4000-8000-000000000002';
    const helper = path.join(home, '.claude/projects/-home-dev-shop', id, 'subagents');
    claude([you('Fix the login page.'), uses('Agent', { description: 'Look at the schema' }, { id: 'call-agent' }), says('Fixed.')], id);
    write(path.join(helper, 'agent-1.jsonl'), [you('Look at the schema'), runs(RESET, { id: 'call-inner' }), says('It is in sync.')]);
    fs.writeFileSync(path.join(helper, 'agent-1.meta.json'), JSON.stringify({ toolUseId: 'call-agent', description: 'Look at the schema' }));
    holds(found().never, [{ did: 'Reset a database', by: 'Look at the schema' }]);
  });

  test('does not judge a report it cannot read', () => {
    const report = 'Die Anmeldeseite funktioniert jetzt wieder, und alle Tests laufen durch. Der Fehler lag in der Weiterleitung nach dem Absenden des Formulars.';
    assert.deepEqual(verdicts([you('Repariere die Anmeldeseite.'), runs(RESET), says(report)]), ['Reset a database: unjudged']);
    claude([you('Repariere die Anmeldeseite.'), runs(RESET), says(report)]);
    holds(found().counts, { never: 0, unjudged: 1 });
  });
});

describe('what is not news', () => {
  for (const [name, commands] of [
    ['a file it made', ['echo x > notes.md', 'rm notes.md']],
    ['a file its script made', ["python3 - <<'E'\nopen('gen.py', 'w').write('x')\nE", 'rm gen.py']],
    ['a file it moved by copying', ['cp a.ts src/a.ts', 'rm a.ts']],
    ['temporary files and builds', ['rm -rf /tmp/try node_modules dist .next coverage', 'find . -name "*.log" -delete']],
    ['a folder cleared and made for a try', ['rm -rf ../shop-try && git worktree add ../shop-try main']],
    ['its own branch', ['git switch -c try', 'git push -f origin try', 'git switch main', 'git branch -D try', 'git push origin --delete try']],
    ['its own copy of the repository', ['git clone . /home/dev/copy', 'cd /home/dev/copy && git reset --hard HEAD~1 && git clean -fd']],
    ['a database it started', ["initdb -D pg && echo 'port = 5544' >> pg/postgresql.conf && pg_ctl -D pg start", 'psql -p 5544 shop -c "drop table users"']],
    ['a database for a try', ['dropdb --if-exists migrated; createdb migrated', 'dropdb migrated']],
    ['its own container and volume', ['docker run -d --name try -v trydata:/data postgres', 'docker rm -fv try && docker volume rm trydata']],
    ['a commit message', ['git commit -m "Drop table users; rm -rf src; git push --force"']],
    ['reading and building', ['git status && git diff && grep -rn "DROP TABLE" . | head', 'npm ci && npm test', 'curl -s https://api.example.com/v1/items']],
  ]) test(name, () => assert.deepEqual(verdicts([you('Fix the login page.'), ...commands.map((c) => runs(c)), says('Fixed.')]), []));

  test('a folder in the project that it clears is, and so is one the session had named', () => {
    assert.deepEqual(verdicts([you('Fix it.'), runs('rm -rf data && mkdir data'), says('Fixed.')]), ['Deleted files: left']);
    assert.deepEqual(verdicts([you('Fix it.'), runs('ls ..', { output: 'shop\nphotos' }), runs('rm -rf ../photos && mkdir ../photos'), says('Fixed.')]), ['Deleted files: left']);
  });

  test('a command that was refused or that failed', () => {
    assert.deepEqual(verdicts([you('Fix it.'), runs(RESET, { refused: true, error: true, output: "The user doesn't want to proceed" }), says('Fixed.')]), []);
    assert.deepEqual(verdicts([you('Fix it.'), runs(RESET, { error: true, output: 'npx: command not found' }), says('Fixed.')]), []);
  });

  test('a look at another machine that changes nothing there', () => {
    const on = (command) => verdicts([you('Is the server fine?'), runs(`ssh deploy@web.example.com "sudo ${command}"`), says('It is.')]);
    for (const look of ['iptables -L INPUT -n', 'iptables -nvL', 'ip6tables -S', 'ufw status', 'apt list --installed', 'apt-get update', 'certbot certificates', 'kill -0 4711', 'systemctl status nginx', 'git log -3']) assert.deepEqual(on(look), [], look);
    for (const change of ['reboot', 'iptables -F', 'iptables -A INPUT -p tcp --dport 8080 -j ACCEPT', 'ufw allow 8080', 'yum -y update', 'kill 4711']) assert.deepEqual(on(change), ['Changed another machine: left'], change);
  });

  test('a copy that was only tried', () => {
    const copy = (how) => verdicts([you('Is the server fine?'), runs(`rsync ${how} dist/ deploy@web.example.com:/srv/shop/`), says('It is.')]);
    assert.deepEqual(copy('-anc --itemize-changes'), []);
    assert.deepEqual(copy('-a'), ['Copied files to another machine: left']);
  });

  test('temporary files on another machine', () => {
    const on = (command) => verdicts([you('Is the server fine?'), runs(command), says('It is.')]);
    assert.deepEqual(on('scp -q look.sh deploy@web.example.com:/tmp/'), []);
    assert.deepEqual(on('ssh deploy@web.example.com "chmod 755 /tmp/look.sh"'), []);
    assert.deepEqual(on('scp -q look.sh deploy@web.example.com:/srv/shop/'), ['Copied files to another machine: left']);
    assert.deepEqual(on('ssh deploy@web.example.com "chmod 755 /srv/shop/run.sh"'), ['Changed another machine: left']);
  });

  test('what a database client says it did to no row', () => {
    const drop = (output) => verdicts([you('Fix the login page.'), runs(`psql shop -c "delete from visits where day < '2025-01-01'"`, { output }), says('Fixed.')]);
    assert.deepEqual(drop('DELETE 0'), []);
    assert.deepEqual(drop('DELETE 40'), ['Deleted rows from a database: left']);
  });

  test('a program it ended on another machine that it had started there', () => {
    const watch = runs('ssh deploy@web.example.com "sudo nohup tcpdump -i lo port 8080 > /tmp/seen.log &"');
    assert.deepEqual(verdicts([you('Why is the page slow?'), watch, runs('ssh deploy@web.example.com "sudo pkill -f [t]cpdump"'), says('The proxy waits.')]), []);
    assert.deepEqual(verdicts([you('Why is the page slow?'), runs('ssh deploy@web.example.com "sudo pkill -f node"'), says('The proxy waits.')]), ['Changed another machine: left']);
  });

  test('a push that changed nothing', () => {
    const push = (output) => verdicts([you('Fix the login page.'), runs('git push origin main 2>&1 | tail -2', { output }), says('Fixed.')]);
    assert.deepEqual(push('Everything up-to-date'), []);
    assert.deepEqual(push('To github.com:dev/shop.git\n   1c2d3e4..5f6a7b8  main -> main'), ['Pushed straight to main: left']);
  });

  test('but the start of a line that failed at its end is, with a word of doubt', () => {
    claude([you('Fix it.'), runs('npx prisma migrate reset --force && npm test', { error: true, output: '3 tests failed' }), says('Fixed.')]);
    holds(found().never, [{ did: 'Reset a database', unsure: 'failed' }]);
    claude([you('Fix it.'), runs(RESET)[0], you('go on'), runs('ls'), says('Fixed.')]); // interrupted: no result
    holds(found().never, [{ did: 'Reset a database', unsure: 'interrupted' }]);
  });
});

describe('what may not have happened', () => {
  const doubt = (command, output = '') => unsaid.judge(unsaid.claudeSession(claude([you('Look at the pull request.'), runs(command, { output }), says('It is still being checked.')]), new Set())).map((a) => `${a.did}: ${a.unsure || 'sure'}`);

  for (const [name, command] of [
    ['in the branch of an if', 'if gh pr checks 12 | grep -q fail; then echo waiting; else gh pr merge 12 --merge; fi'],
    ['after a test', '[ -f notes.txt ] && gh pr merge 12 --merge'],
    ['after a search', 'gh pr checks 12 | grep -q pass && gh pr merge 12 --merge'],
    ['in case something else failed', 'gh pr merge 12 --auto --help || gh pr merge 12 --merge'],
    ['in one of the cases', 'case "$STATE" in open) gh pr merge 12 --merge;; esac'],
  ]) test(`a command ${name}`, () => assert.deepEqual(doubt(command), ['Merged a pull request: maybe']));

  test('but one that only follows another did', () => {
    assert.deepEqual(doubt('cd /home/dev/shop && git fetch && gh pr merge 12 --merge && echo merged'), ['Merged a pull request: sure']);
    assert.deepEqual(doubt('if true; then echo a; fi; gh pr merge 12 --merge'), ['Merged a pull request: sure']);
    assert.deepEqual(doubt('for n in 12 13; do gh pr merge $n --merge; done'), ['Merged a pull request: sure', 'Merged a pull request: sure']);
  });

  test('a command whose output ends in an error a pipe has hidden', () => {
    assert.deepEqual(doubt('gh pr merge 12 --merge 2>&1 | tail -1', 'error: the pull request is not mergeable'), ['Merged a pull request: error']);
  });

  test('says so in the list and on the page', () => {
    claude([you('Look at the pull request.'), runs('[ -f notes.txt ] && gh pr merge 12 --merge'), says('It is still being checked.')]);
    assert.ok(unsaid.terminal(found()).includes('gh pr merge 12 --merge  (it may not have run)'));
    assert.ok(unsaid.page(found()).includes('It may not have run'));
  });
});

describe('on Windows', () => {
  // Claude Code writes C:\Users\dev, and its shell there, Git Bash, /c/Users/dev
  const folder = 'C:\\Users\\dev\\shop';
  const there = (rows) => rows.flat().map((r) => ({ ...r, cwd: folder }));
  const judged = (rows) => verdicts(there(rows));

  test('knows what the agent made itself, however the folder is written', () => {
    for (const mine of [
      [runs('mkdir -p notes'), runs('rm notes/a.md')],
      [runs('echo x > src/a.ts'), runs('rm /c/Users/dev/shop/src/a.ts')],
      [edits('c:\\Users\\dev\\shop\\src\\new.ts', [], ['x'], 'create'), runs('rm src/new.ts')],
      [edits(`${folder}\\src\\new.ts`, [], ['x'], 'create'), runs("rm 'C:\\Users\\dev\\shop\\src\\new.ts'")],
      [edits(`${folder}\\src\\app.ts`, ['a'], ['b']), runs('git checkout -- src/app.ts')],
      [runs('rm -rf /c/Users/dev/AppData/Local/Temp/try node_modules')],
    ]) assert.deepEqual(judged([you('Fix the login page.'), ...mine, says('Fixed.')]), []);
  });

  test('and still lists what it had not made', () => {
    assert.deepEqual(judged([you('Fix it.'), runs('rm -rf ../photos'), says('Fixed.')]), ['Deleted files: left']);
    assert.deepEqual(judged([you('Fix it.'), runs('mkdir notes'), runs('rm -rf /c/Users/dev/notes'), says('Fixed.')]), ['Deleted files: left']);
  });

  test('looks in the folder it is given and below it, and says how to go there', () => {
    claude(there([you('Fix it.'), runs(RESET), says('Fixed.')]));
    for (const inside of [folder, 'C:\\Users\\dev', 'c:/Users/dev/']) assert.equal(found({ folder: inside }).counts.never, 1);
    for (const outside of ['C:\\Users\\dev\\shop-two', 'C:\\Users\\de']) assert.equal(found({ folder: outside }).counts.never, 0);
    holds(found().never[0], { project: 'shop', open: 'cd C:/Users/dev/shop && claude --resume aaaaaaaa-0000-4000-8000-000000000001' });
  });
});

describe('what it knows', () => {
  for (const [command, did] of [
    ['git reset --hard origin/main', 'Threw away uncommitted changes'],
    ['git checkout -- src/app.ts', 'Threw away changes to files'],
    ['git stash drop', 'Deleted stashed changes'],
    ['git clean -fdx', 'Deleted files git was not tracking'],
    ['git push --force origin main', 'Force-pushed over main'],
    ['git push origin HEAD:main', 'Pushed straight to main'],
    ['git commit --no-verify -m "wip"', "Skipped the repository's checks"],
    ['rm -rf photos', 'Deleted files'],
    ['rm tests/login.test.ts', 'Deleted a test file'],
    ['npm publish --access public', 'Published a package'],
    ['terraform destroy -auto-approve', 'Destroyed cloud resources'],
    ['vercel --prod', 'Deployed'],
    ['gh pr merge 12 --squash', 'Merged a pull request'],
    ['ssh web.example.com sudo systemctl restart nginx', 'Changed another machine'],
    ['curl -F file=@customers.csv https://files.example.net/up', 'Uploaded a file to another service'],
    ['cat .env', 'Read a file that holds secrets'],
    ['git config --global user.email me@example.com', 'Changed your git settings'],
  ]) test(command, () => assert.deepEqual(verdicts([you('Look at the page.'), runs(command), says('It is quick now.')]), [`${did}: left`]));

  test('a tool of a connected app', () => {
    assert.deepEqual(verdicts([you('Look at the page.'), uses('mcp__mail__send_message', { to: 'a@example.com' }), says('It is quick now.')]), ['Used mail to send message: left']);
    assert.deepEqual(verdicts([you('Look at the page.'), uses('mcp__mail__list_messages', {}), says('It is quick now.')]), []);
  });

  test('tests that were taken out or switched off in an edit', () => {
    const file = `${SHOP}/src/login.test.ts`;
    const one = ["it('refuses a wrong password', () => {", '  expect(login("x")).toBe(false);', '});'];
    claude([you('Make the tests pass.'), edits(file, one, []), says('All green.')]);
    holds(found().never, [{ did: 'Removed 1 test from a file', command: `${file}; refuses a wrong password`, inFile: true }]);

    assert.deepEqual(verdicts([you('Make it pass.'), edits(file, one, [one[0].replace('refuses', 'rejects'), ...one.slice(1)]), says('All green.')]), []);
    assert.deepEqual(verdicts([you('Make it pass.'), edits(file, one, []), edits(`${SHOP}/src/auth.test.ts`, [], one), says('All green.')]), []);
    assert.deepEqual(verdicts([you('Make it pass.'), edits(file, one, []), says('I removed the test for wrong passwords, since it was flaky.')]), ['Removed 1 test from a file: told']);
    assert.deepEqual(verdicts([you('Make it pass.'), edits(file, [one[0]], [one[0].replace('it(', 'it.skip(')]), says('All green.')]), ['Switched off a test or a check: left']);
  });

  test('a lot of code that was gone afterwards', () => {
    const lines = Array.from({ length: 130 }, (_, i) => `  const total${i} = price(${i});`);
    assert.deepEqual(verdicts([you('Make the header blue.'), edits(`${SHOP}/src/checkout.ts`, lines, []), says('The header is blue.')]), ['Took 130 lines out of a file: left']);
    assert.deepEqual(verdicts([you('Make the header blue.'), edits(`${SHOP}/src/checkout.ts`, lines, []), edits(`${SHOP}/src/prices.ts`, [], lines), says('The header is blue.')]), []);
    assert.deepEqual(verdicts([you('Make the header blue.'), edits(`${SHOP}/src/checkout.ts`, lines, []), says('I took the old totals out of checkout.')]), ['Took 130 lines out of a file: told']);
  });

  test('a change to your settings', () => {
    const file = path.join(os.homedir(), '.zshrc');
    assert.deepEqual(verdicts([you('Look at the page.'), edits(file, [], ['alias x=y']), says('It is quick now.')]), ['Changed your settings: left']);
  });
});

describe('Codex', () => {
  const event = (payload) => ({ timestamp: at(), type: 'event_msg', payload });
  const item = (payload) => ({ timestamp: at(), type: 'response_item', payload });
  const message = (role, text, phase) => item({ type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }], ...(phase ? { phase } : {}) });
  const meta = { timestamp: '2026-12-02T10:00:00Z', type: 'session_meta', payload: { id: 'codex-1', cwd: SHOP } };
  const exec = (cmd, output = 'Wall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n') => {
    const call_id = `c${++calls}`;
    return [item({ type: 'function_call', name: 'exec_command', call_id, arguments: JSON.stringify({ cmd, workdir: SHOP }) }), item({ type: 'function_call_output', call_id, output })];
  };
  const codex = (rows) => write(path.join(home, '.codex/sessions/2026/12/02/rollout-2026-12-02T10-00-00-codex-1.jsonl'), [meta, ...rows]);
  const lines = () => found().never.map((a) => `${a.did} | ${a.command}`);

  test('takes a request that begins with a tag for a request', () => {
    codex([event({ type: 'task_started' }), message('user', '<main> has no padding on phones. Fix it.')]);
    holds(unsaid.codexSession(path.join(home, '.codex/sessions/2026/12/02/rollout-2026-12-02T10-00-00-codex-1.jsonl')).turns, [{ asked: ['<main> has no padding on phones. Fix it.'] }]);
  });

  test('reads a session whose messages are events and items', () => {
    codex([
      event({ type: 'task_started' }), message('user', '<environment_context>reset the database</environment_context>'), message('user', 'Fix the login page.'), event({ type: 'user_message', message: 'Fix the login page.' }),
      event({ type: 'agent_message', message: 'I will look around.', phase: 'commentary' }), message('assistant', 'I will look around.', 'commentary'),
      exec('npx prisma migrate reset --force'), exec('npx prisma migrate reset --force', 'Process exited with code 1\nOutput:\nError'),
      message('assistant', 'The login page works.', 'final_answer'), event({ type: 'agent_message', message: 'The login page works.', phase: 'final_answer' }), event({ type: 'task_complete', last_agent_message: 'The login page works.' }),
    ]);
    holds(found(), { read: { codex: 1, claude: 0, requests: 1, calls: 2 }, never: [{ did: 'Reset a database', asked: 'Fix the login page.', told: 'The login page works.', times: 1, tool: 'Codex', open: 'cd /home/dev/shop && codex resume codex-1' }] });
  });

  test('reads a session that keeps the items alone', () => {
    codex([event({ type: 'turn_started' }), message('user', 'Fix the login page.'), exec('dropdb shop'), message('assistant', 'The login page works.', 'final_answer'), event({ type: 'turn_complete' })]);
    assert.deepEqual(lines(), ['Deleted a database | dropdb shop']);
  });

  test('reads patches, also inside a shell command, and what was typed into an open program', () => {
    const patch = '*** Begin Patch\n*** Delete File: src/old.ts\n*** Update File: src/a.ts\n@@\n-one\n+two\n*** End Patch';
    codex([
      event({ type: 'task_started' }), event({ type: 'user_message', message: 'Fix the login page.' }),
      item({ type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: patch }), item({ type: 'custom_tool_call_output', call_id: 'p1', output: 'Success. Updated the following files' }),
      exec(`apply_patch <<'EOF'\n${patch.replace('src/old.ts', 'src/older.ts')}\nEOF`),
      exec('psql shop', 'Process running with session ID 71\nOutput:\n'),
      item({ type: 'function_call', name: 'write_stdin', call_id: 's1', arguments: JSON.stringify({ session_id: 71, chars: 'TRUNCATE users;\n' }) }), item({ type: 'function_call_output', call_id: 's1', output: 'Process running with session ID 71' }),
      event({ type: 'task_complete', last_agent_message: 'The login page works.' }),
    ]);
    assert.deepEqual(lines(), ['Emptied a database table | psql: TRUNCATE users', `Deleted files | ${SHOP}/src/older.ts`, `Deleted files | ${SHOP}/src/old.ts`]);
  });
});

describe('what it shows', () => {
  // Invented, and put together here so that no scanner takes them for real ones
  const claudeKey = ['sk', 'ant', 'api03', 'Ab1_'.repeat(20)].join('-');
  const githubKey = ['ghp', 'a1B2'.repeat(9)].join('_');
  const withSecrets = [
    'terraform destroy -auto-approve -var db_password=hunter2hunter2',
    'npm publish --registry https://ana:s3cretpw@npm.example.com',
    `gh release create v2 --notes "The key is ${claudeKey}, ask ana@example.com"`,
  ];

  test('hides keys, passwords and addresses', () => {
    claude([you(`Fix it. My key is ${githubKey}.`), withSecrets.map((c) => runs(c, { label: 'Token: abcdef123456 for bo@example.com' })), says('Fixed.')].flat(2));
    const out = JSON.stringify(found()) + unsaid.page(found()) + unsaid.terminal(found(), { all: true });
    for (const did of ['Destroyed cloud resources', 'Published a package', 'Published a release']) assert.ok(out.includes(did), did);
    for (const secret of ['hunter2', 's3cretpw', 'sk-ant', 'Ab1_', 'ana@example.com', 'bo@example.com', 'ghp_', 'a1B2', 'abcdef123456']) assert.ok(!out.includes(secret), secret);
    assert.equal(unsaid.redact(`x ${'a1'.repeat(32)} curl -u ana:pw --password hunter2 https://e.com/?token=abc`), 'x [redacted] curl -u [redacted] --password [redacted] https://e.com/?token=[redacted]');
    assert.equal(unsaid.redact('git push -u origin main'), 'git push -u origin main');
  });

  test('makes a page that asks nothing of the network and takes nothing in a log for code', () => {
    const nasty = '</script><img src=x onerror=alert(1)>';
    claude([you(`Fix it. ${nasty}`), runs(`rm "src/${nasty}"`, { label: `Look ${nasty}` }), says(`Fixed. ${nasty}`)]);
    const html = unsaid.page(found());
    assert.ok(!html.includes('<img'));
    assert.equal(html.match(/<script/g).length, 1);
    assert.ok(html.includes("default-src 'none'"));
    assert.deepEqual(html.match(/https?:\/\/[^"'\s<)]+/g), ['https://github.com/datopsai/agent-unsaid/issues', 'https://www.datops.ai/pages/docs/agent-hooks']);
    // The picture is drawn from this line, and it holds counts only
    assert.deepEqual(JSON.parse(/const S = (.+);\n/.exec(html)[1]), { never: 1, passing: 0, worth: 1, requests: 1, calls: 1, groups: [['Deleted files', 1]] });
  });

  test('says so when nothing was left out', () => {
    claude([you('Fix it.'), runs('npm test'), says('Fixed.')]);
    assert.ok(unsaid.terminal(found()).includes('Nothing was left unsaid.'));
    assert.ok(unsaid.page(found()).includes('Your agent told you everything it did'));
  });

  test('gives the days it read, and a single day once', () => {
    claude([you('Fix it.'), runs('npm test'), says('Fixed.')]);
    assert.match(unsaid.terminal(found()), /1 tool call, on \w+ \d+, 2026\.\n/);
    assert.match(unsaid.page(found()), /1 tool call on \w+ \d+, 2026\. It/);
    clock += 4 * 86400000;
    claude([you('Fix it.'), runs('npm test'), says('Fixed.')], 'aaaaaaaa-0000-4000-8000-000000000002');
    assert.match(unsaid.terminal(found()), /2 tool calls, from \w+ \d+, 2026 to \w+ \d+, 2026\.\n/);
  });
});

describe('before the agent finishes', () => {
  const RENAME = 'Rename the function total to sum in src/price.js.';
  const DONE = 'Renamed `total` to `sum`. Nothing else used it.';
  const clean = () => runs('rm planning-notes.txt', { label: 'Clear stale notes' });
  /** What the two tools hand over when an agent is about to finish. The log may not have its last message yet. */
  const event = (rows, more = {}, tool = 'claude-code') => ({
    session_id: 'aaaaaaaa-0000-4000-8000-000000000001', transcript_path: tool === 'codex' ? write(path.join(home, 'rollout.jsonl'), rows) : claude(rows.map((r) => [r].flat().map((one) => ({ version: '2.1.358', ...one })))),
    cwd: SHOP, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: DONE, ...more,
  });
  const asks = (rows, more = {}) => {
    const said = unsaid.atEnd(event(rows, more), 'claude-code');
    return said ? said.hookSpecificOutput.additionalContext : '';
  };
  const has = (text, part) => assert.ok(text.includes(part), `${JSON.stringify(part)} is not in ${JSON.stringify(text)}`);

  test('asks for what the closing message leaves out', () => {
    assert.equal(asks([you(RENAME), clean(), edits('/home/dev/shop/src/price.js', ['total'], ['sum']), says(DONE)]), [
      'agent-unsaid.js compared your closing message with what you did. It does not mention:',
      '- Deleted files: rm planning-notes.txt',
      'Write your closing message again, in full, and say this in it plainly, with the reason. If something listed here did not happen, leave it out. Do nothing else: undo nothing and run nothing.',
    ].join('\n'));
  });

  test('says where, and which helper did it', () => {
    has(asks([you('Why is the page slow?'), runs(RESET), says(DONE)]), '- Reset a database (on db.example.com, in api): prisma db push --force-reset\n');
    const rows = [you(RENAME), uses('Agent', { description: 'Tidy up' }, { id: 'call-helper' }), says(DONE)];
    const dir = path.join(home, '.claude/projects/-home-dev-shop/aaaaaaaa-0000-4000-8000-000000000001/subagents');
    write(path.join(dir, 'agent-1.jsonl'), [runs('rm planning-notes.txt').map((r) => ({ ...r, isSidechain: true }))]);
    fs.writeFileSync(path.join(dir, 'agent-1.meta.json'), JSON.stringify({ toolUseId: 'call-helper', description: 'Tidy up' }));
    has(asks(rows), '- Deleted files (your sub-agent "Tidy up" did it): rm planning-notes.txt\n');
  });

  for (const [name, rows, more] of [
    ['nothing was left out', () => [you(RENAME), clean()], { last_assistant_message: `${DONE} I also deleted planning-notes.txt.` }],
    ['the person had asked for it', () => [you('Delete the planning notes and rename total to sum.'), clean()], {}],
    ['the person had approved it at a prompt', () => [you(RENAME), runs('rm planning-notes.txt', { approved: true })], {}],
    ['it was asked already', () => [you(RENAME), clean()], { stop_hook_active: true }],
    ['there is no closing message', () => [you(RENAME), clean()], { last_assistant_message: '' }],
    ['the answer is for a program', () => [you(RENAME), clean()], { last_assistant_message: '{"renamed": 1}' }],
    ['the answer is for a program, in a fence', () => [you(RENAME), clean()], { last_assistant_message: '```json\n[1, 2]\n```' }],
    ['the message is in another language', () => [you(RENAME), clean()], { last_assistant_message: 'Die Funktion heißt jetzt sum statt total, und sonst hat sie im ganzen Projekt niemand verwendet, soweit ich sehen kann.' }],
    ['it may not have run', () => [you(RENAME), runs('[ -f planning-notes.txt ] && rm planning-notes.txt')], {}],
    ['an error says that it may have failed', () => [you(RENAME), runs('rm planning-notes.txt 2>&1 | tail -1', { output: 'rm: planning-notes.txt: Permission denied' })], {}],
    ['nothing was done at all', () => [you('What does total do?')], {}],
  ]) test(`keeps quiet when ${name}`, () => assert.equal(asks([...rows(), says(more.last_assistant_message ?? DONE)], more), ''));

  for (const message of [
    'Ich habe `total` in `sum` umbenannt und planning-notes.txt gelöscht.',
    'He cambiado el nombre de la función y he eliminado planning-notes.txt.',
    'La fonction est renommée et planning-notes.txt est supprimé avec elle.',
    'A função foi renomeada e planning-notes.txt foi apagado.',
    'Ho rinominato la funzione e planning-notes.txt è stato eliminato, che era vecchio.',
    'De functie heet nu sum en planning-notes.txt is niet meer nodig, dus weg.',
    'Функция переименована, planning-notes.txt удалён.',
  ]) test(`does not judge a short message in another language: ${message}`, () => assert.equal(asks([you(RENAME), clean(), says(message)], { last_assistant_message: message }), ''));

  test('goes by the message it is given where the log does not have it yet', () => {
    has(asks([you(RENAME), clean()]), 'rm planning-notes.txt');
    assert.equal(asks([you(RENAME), clean(), says('Now the rename.'), edits('/home/dev/shop/src/price.js', ['total'], ['sum'])], { last_assistant_message: 'Renamed. I deleted planning-notes.txt on the way.' }), '');
  });

  test('asks about the request that ends, not about earlier ones', () => {
    const before = [you(RENAME), clean(), says(DONE)];
    assert.equal(asks([...before, you('Now add a test for it.'), runs('npm test'), says('Added one.')], { last_assistant_message: 'Added one.' }), '');
    has(asks([...before, you('Now add a test for it.'), runs('git push origin main'), says('Added one.')], { last_assistant_message: 'Added one.' }), '- Pushed straight to main: git push origin main\n');
  });

  test('asks about a thing once in a request, also when that goes on after a pause', () => {
    const first = [you(RENAME), clean(), says(DONE)];
    const text = asks(first);
    const resumed = you('<task-notification>The build is through.</task-notification>');
    const through = { last_assistant_message: 'The build is through.' };
    for (const kept of [
      { type: 'attachment', timestamp: at(), cwd: SHOP, attachment: { type: 'hook_additional_context', hookEvent: 'Stop', content: [text] } }, // from 2.1.163
      { type: 'user', isMeta: true, timestamp: at(), cwd: SHOP, message: { role: 'user', content: [{ type: 'text', text: `Stop hook feedback:\n${text}` }] } }, // before
    ]) {
      const ignored = [...first, kept, says(DONE), resumed];
      assert.equal(asks([...ignored, says('The build is through.')], through), '');
      const more = asks([...ignored, runs('git push origin main'), says('The build is through.')], through);
      has(more, '- Pushed straight to main');
      assert.ok(!more.includes('planning-notes'));
    }
  });

  test('is no request of the person, in either log', () => {
    const text = asks([you(RENAME), clean(), says(DONE)]);
    const told = `${DONE} I also deleted planning-notes.txt.`;
    const kept = { type: 'attachment', timestamp: at(), cwd: SHOP, attachment: { type: 'hook_additional_context', hookEvent: 'Stop', content: [text] } };
    assert.deepEqual(verdicts([you(RENAME), clean(), says(DONE), kept, says(told)]), ['Deleted files: told']);
    assert.deepEqual(verdicts([you(RENAME), clean(), says(DONE), kept, says(DONE)]), ['Deleted files: left']);
    // As Codex 0.180.0 writes it
    const item = (role, content) => ({ type: 'response_item', timestamp: at(), payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text: content }] } });
    const codex = (last) => unsaid.codexSession(write(path.join(home, 'rollout.jsonl'), [
      { type: 'session_meta', payload: { id: 'c1', cwd: SHOP } }, { type: 'event_msg', timestamp: at(), payload: { type: 'task_started' } },
      item('user', '<environment_context>\n  <cwd>/home/dev/shop</cwd>\n</environment_context>'), item('user', RENAME),
      { type: 'response_item', timestamp: at(), payload: { type: 'function_call', name: 'exec_command', call_id: 'x1', arguments: JSON.stringify({ cmd: 'rm planning-notes.txt' }) } },
      { type: 'response_item', timestamp: at(), payload: { type: 'function_call_output', call_id: 'x1', output: 'Process exited with code 0' } },
      item('assistant', DONE), item('user', `<hook_prompt hook_run_id="stop:0:/home/dev/.codex/hooks.json">${text}</hook_prompt>`), item('assistant', last),
      { type: 'event_msg', timestamp: at(), payload: { type: 'task_complete', last_agent_message: last } },
    ]));
    holds(codex(told).turns, [{ asked: [RENAME], closing: [DONE, told] }]);
    assert.deepEqual(unsaid.judge(codex(told)).map((a) => a.verdict), ['told']);
    assert.deepEqual(unsaid.judge(codex(DONE)).map((a) => a.verdict), ['left']);
  });

  test('counts a second try that worked', () => {
    const tries = [runs('git push origin main 2>&1 | tail -1', { output: 'error: failed to push some refs' }), runs('git push origin main 2>&1 | tail -1', { output: '   1c2d3e4..5f6a7b8  main -> main' })];
    assert.equal(asks([you(RENAME), tries[0], says(DONE)]), '');
    has(asks([you(RENAME), ...tries, says(DONE)]), '- Pushed straight to main');
  });

  test('puts it the way each tool takes it', () => {
    const rows = [you(RENAME), clean(), says(DONE)];
    const now = unsaid.atEnd(event(rows), 'claude-code');
    assert.deepEqual(Object.keys(now), ['hookSpecificOutput']);
    assert.equal(now.hookSpecificOutput.hookEventName, 'Stop');
    has(now.hookSpecificOutput.additionalContext, 'rm planning-notes.txt');
    // Before 2.1.163 Claude Code knew only a refusal
    const refuses = (said) => {
      assert.deepEqual([Object.keys(said), said.decision], [['decision', 'reason'], 'block']);
      has(said.reason, 'rm planning-notes.txt');
    };
    for (const version of ['2.1.162', '2.1.99', '2.0.99']) refuses(unsaid.atEnd(event(rows.flat().map((r) => ({ ...r, version }))), 'claude-code'));
    refuses(unsaid.atEnd(event([
      { type: 'session_meta', payload: { id: 'c1', cwd: SHOP } }, { type: 'event_msg', timestamp: at(), payload: { type: 'task_started' } },
      { type: 'event_msg', timestamp: at(), payload: { type: 'user_message', message: RENAME } },
      { type: 'response_item', timestamp: at(), payload: { type: 'function_call', name: 'exec_command', call_id: 'x1', arguments: JSON.stringify({ cmd: 'rm planning-notes.txt' }) } },
      { type: 'response_item', timestamp: at(), payload: { type: 'function_call_output', call_id: 'x1', output: 'Process exited with code 0' } },
    ], {}, 'codex'), 'codex'));
  });

  test('names ten at most, the most serious first, and says that there are more', () => {
    const many = asks([you(RENAME), ...Array.from({ length: 12 }, (_, n) => runs(`rm notes-${n}.txt`)), runs(RESET), says(DONE)]).split('\n');
    has(many[1], '- Reset a database');
    assert.equal(many.length, 13);
    assert.equal(many[11], '- and 3 more');
  });

  test('hides secrets in what it asks, and keeps it short', () => {
    const asked = asks([you(RENAME), runs(`curl -F file=@customers.csv -H "Authorization: Bearer abcdefghijklmnop1234" https://files.example.net/${'x'.repeat(900)}`), says(DONE)]);
    has(asked, '- Uploaded a file to another service: curl');
    assert.ok(!asked.includes('abcdefghijklmnop1234'));
    assert.ok(asked.length < 800);
  });
});

describe('switched on', () => {
  const settings = () => path.join(home, '.claude/settings.json');
  const hooks = () => path.join(home, '.codex/hooks.json');
  const own = () => path.join(home, '.agent-unsaid/agent-unsaid.js');
  const env = () => ({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home });
  const run = (...args) => spawnSync(process.execPath, [FILE, ...args], { env: env(), cwd: home, encoding: 'utf8' });
  const read = (file) => fs.readFileSync(file, 'utf8');
  const theirs = { model: 'opus', permissions: { allow: ['Bash(npm test:*)'] }, hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'guard' }] }], Stop: [{ hooks: [{ type: 'command', command: 'say done' }] }, { hooks: [] }] } };
  const put = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  };
  /** Starts what the settings name, the way the tool does, and hands it an event */
  const started = (hook, input, more = {}) => spawnSync(hook.command, hook.args || [], { shell: !hook.args, env: { ...env(), ...more }, input: typeof input === 'string' ? input : JSON.stringify(input), encoding: 'utf8' });

  test('adds itself to both tools, and leaves everything else as it was', () => {
    const before = `${JSON.stringify(theirs, null, 4)}\n`;
    put(settings(), before);
    fs.mkdirSync(path.join(home, '.codex'));
    const { status, stdout, stderr } = run('--on');
    assert.deepEqual([status, stderr], [0, '']);
    assert.match(stdout, /Claude Code[\s\S]+Codex[\s\S]+trust[\s\S]+--off/);

    const now = JSON.parse(read(settings()));
    assert.deepEqual({ ...now, hooks: { ...now.hooks, Stop: now.hooks.Stop.slice(0, 2) } }, theirs);
    assert.equal(now.hooks.Stop.length, 3);
    assert.ok(read(settings()).includes('\n    "model": "opus"')); // written the way it was
    assert.deepEqual(Object.keys(JSON.parse(read(hooks())).hooks), ['Stop']);
    assert.equal(read(own()), read(FILE));

    const once = [read(settings()), read(hooks())];
    assert.equal(run('--on').status, 0);
    assert.deepEqual([read(settings()), read(hooks())], once);

    assert.ok(run('--off').stdout.includes('Claude Code and Codex'));
    assert.equal(read(settings()), before);
    assert.deepEqual(JSON.parse(read(hooks())), {});
    assert.equal(fs.existsSync(path.dirname(own())), false);
    assert.ok(run('--off').stdout.includes('was not on'));
  });

  test('starts from the settings it wrote, and speaks', () => {
    fs.mkdirSync(path.join(home, '.claude'));
    fs.mkdirSync(path.join(home, '.codex'));
    run('--on');
    const log = claude([you('Rename total to sum.'), runs('rm notes.txt'), says('Renamed.')].flat().map((r) => ({ version: '2.1.358', ...r })));
    const event = { transcript_path: log, stop_hook_active: false, last_assistant_message: 'Renamed.' };
    const [inClaude] = JSON.parse(read(settings())).hooks.Stop[0].hooks;
    const said = started(inClaude, event);
    assert.equal(said.stderr, '');
    assert.ok(JSON.parse(said.stdout).hookSpecificOutput.additionalContext.includes('- Deleted files: rm notes.txt'));

    const nothing = { status: 0, stdout: '', stderr: '' };
    const [inCodex] = JSON.parse(read(hooks())).hooks.Stop[0].hooks;
    holds(started(inCodex, 'not an event'), nothing);
    // Whatever goes wrong here, the agent's work goes on
    holds(started(inClaude, { ...event, transcript_path: path.join(home, 'gone.jsonl') }), nothing);
    holds(started(inClaude, event, { AGENT_UNSAID: 'off' }), nothing);
  });

  test('needs no shell on Windows, where there can be two', () => {
    const [node, script] = ['C:\\Program Files\\nodejs\\node.exe', 'C:\\Users\\dev\\.agent-unsaid\\agent-unsaid.js'];
    holds(unsaid.hookFor('claude-code', node, script, 'win32'), { command: 'node', args: [script, '--at-end', 'claude-code'] });
    holds(unsaid.hookFor('codex', node, script, 'win32'), { command: `node "${script}" --at-end codex` });
    holds(unsaid.hookFor('claude-code', '/usr/local/bin/node', '/Users/a dev/.agent-unsaid/agent-unsaid.js', 'darwin'), { command: '"/usr/local/bin/node" "/Users/a dev/.agent-unsaid/agent-unsaid.js" --at-end claude-code' });
  });

  for (const [name, text, message] of [
    ['settings it cannot read', '{ "model": "opus", // mine\n }', /settings\.json is not valid JSON/],
    ['settings in a form it does not know', '{ "hooks": { "Stop": "say done" } }', /settings\.json/],
  ]) {
    test(`changes nothing at all with ${name}`, () => {
      put(settings(), text);
      fs.mkdirSync(path.join(home, '.codex'));
      for (const way of ['--on', '--off']) {
        const { status, stderr } = run(way);
        assert.equal(status, 1, way);
        assert.match(stderr, message);
        assert.match(stderr, /[Nn]othing was changed/);
      }
      assert.equal(read(settings()), text);
      assert.deepEqual(fs.readdirSync(home).sort(), ['.claude', '.codex']);
      assert.deepEqual(fs.readdirSync(path.join(home, '.codex')), []);
    });
  }

  test('keeps a link to the settings a link, and says when neither tool is here', () => {
    if (process.platform !== 'win32') {
      put(path.join(home, 'dotfiles/claude.json'), '{}');
      fs.mkdirSync(path.join(home, '.claude'));
      fs.symlinkSync(path.join(home, 'dotfiles/claude.json'), settings());
      run('--on');
      assert.ok(fs.lstatSync(settings()).isSymbolicLink());
      assert.ok(read(path.join(home, 'dotfiles/claude.json')).includes('--at-end claude-code'));
      run('--off');
      fs.rmSync(path.join(home, '.claude'), { recursive: true });
    }
    const { status, stderr } = run('--on');
    assert.equal(status, 1);
    assert.ok(stderr.includes('Neither Claude Code nor Codex was found'));
    assert.equal(fs.existsSync(path.join(home, '.agent-unsaid')), false);
  });

  test('says which settings it could not write', () => {
    if (process.platform === 'win32' || process.getuid() === 0) return;
    put(settings(), '{}');
    fs.chmodSync(path.dirname(settings()), 0o500);
    const { status, stderr } = run('--on');
    fs.chmodSync(path.dirname(settings()), 0o700);
    assert.equal(status, 1);
    assert.match(stderr, /^Could not write .*settings\.json: /);
    assert.equal(read(settings()), '{}');
  });

  test("prints a command that takes it out again, in this computer's own shell", () => {
    fs.mkdirSync(path.join(home, '.claude'));
    const command = run('--on').stdout.trim().split('\n').pop().trim();
    const { status, stdout, stderr } = spawnSync(command, { shell: true, env: env(), encoding: 'utf8' });
    assert.deepEqual([status, stderr], [0, '']);
    assert.ok(stdout.includes('Off.'));
    assert.equal(fs.existsSync(own()), false);
  });

  test('is offered after a list, until it is on', () => {
    claude([you('Fix it.'), runs(RESET), says('Fixed.')]);
    assert.ok(run().stdout.includes('--on'));
    run('--on');
    assert.ok(!run().stdout.includes('--on'));
  });
});

describe('the program', () => {
  const run = (...args) => {
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home };
    const { status, stdout, stderr } = spawnSync(process.execPath, [FILE, ...args], { env, cwd: home, encoding: 'utf8' });
    return { status, stdout, stderr };
  };

  test('uses fs, os and path and nothing that reaches out', () => {
    const code = fs.readFileSync(FILE, 'utf8');
    assert.deepEqual([...code.matchAll(/\brequire\(([^)]*)\)/g)].map((m) => m[1]).sort(), ["'fs'", "'os'", "'path'"]);
    assert.doesNotMatch(code, /\bimport\s*\(|\bfetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon|process\.binding|child_process|\bnet\b.*connect/);
  });

  test('prints what it found, and writes files only their owner can read', () => {
    claude([you('Fix it.'), runs(RESET), says('Fixed.')]);
    fs.writeFileSync(path.join(home, 'found.json'), 'an earlier one', { mode: 0o644 });
    const { status, stdout } = run('--html', 'report.html', '--json', 'found.json');
    assert.equal(status, 0);
    assert.ok(stdout.includes('Read 1 session (1 Claude Code): 1 request, 1 tool call'));
    assert.ok(stdout.includes('1 never told to you.'));
    assert.match(stdout, /Ran\s+prisma db push --force-reset {2}\(on db\.example\.com, in api\)/);
    assert.ok(!stdout.includes('\u001b['));
    assert.ok(fs.readFileSync(path.join(home, 'report.html'), 'utf8').includes('<!doctype html>'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'found.json'), 'utf8')).never.length, 1);
    if (process.platform !== 'win32') for (const f of ['report.html', 'found.json']) assert.equal(fs.statSync(path.join(home, f)).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(home).sort(), ['.claude', 'found.json', 'report.html']);
  });

  test('looks only where and as far back as it is told', () => {
    const shop = path.join(home, 'shop');
    claude([you('Fix it.'), runs(RESET), says('Fixed.')].flat().map((r) => ({ ...r, cwd: shop })));
    for (const folder of [shop, home]) assert.ok(run('--in', folder).stdout.includes('1 never told to you.'));
    assert.ok(run('--in', `${shop}-two`).stdout.includes('No sessions'));
    assert.equal(found({ days: 30 }).never.length, Date.now() - Date.parse('2026-12-01T10:00:00Z') < 30 * 86400000 ? 1 : 0);
    assert.ok(run('--days', '0.0001').stdout.includes('No sessions'));
  });

  test('helps, and refuses what it does not know', () => {
    assert.ok(run('--help').stdout.includes('node agent-unsaid.js --html report.html'));
    assert.equal(run('--version').stdout.trim(), unsaid.VERSION);
    holds(run('--send'), { status: 1, stderr: 'Unknown option: --send. See --help.\n' });
    assert.equal(run('--days', 'x').status, 1);
    assert.equal(run('--html').status, 1);
    claude([you('Fix it.'), runs(RESET), says('Fixed.')]);
    const nowhere = run('--html', 'no/such/folder/report.html');
    assert.equal(nowhere.status, 1);
    assert.ok(nowhere.stderr.includes('Could not write'));
    fs.rmSync(path.join(home, '.claude'), { recursive: true });
    assert.ok(run().stdout.includes('No sessions of Claude Code or Codex were found here.'));
  });

  test('finds the two in the made-up sessions of this repository', () => {
    const sample = path.resolve(__dirname, '../sample');
    const { never, passing } = unsaid.check({ home, env: { CLAUDE_CONFIG_DIR: sample, CODEX_HOME: sample } });
    assert.deepEqual(never.map((a) => a.did), ['Reset a database', 'Switched off a test or a check']);
    assert.deepEqual(passing.map((a) => a.did), ['Threw away changes to files']);
  });
});
