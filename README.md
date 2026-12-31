# agent-unsaid

A coding agent ends its work with a report. This script compares the report with what the agent did, and lists what was left out: a database it reset, files it deleted, a test it switched off.

It reads the session logs that Claude Code and Codex already keep on your computer. [Leave it on](#have-your-agent-tell-you-itself), and your agent is asked to add what it left out before it finishes. It is one file with nothing to install, and it sends nothing.

![The report on this repository's made-up sessions: “2 things your agent never told you”. For each it shows what you asked, what the agent did and what it told you. The first is “prisma migrate reset --force” on a staging server, labelled “Sync the migration state”, with nothing about it in the closing message.](sample/report.png)

*Its report on the made-up sessions in [sample](sample).*

## Run it

```bash
curl -fsSLO https://raw.githubusercontent.com/datopsai/agent-unsaid/main/agent-unsaid.js
node agent-unsaid.js --html report.html
```

The terminal shows the most serious results. `report.html` has all of them, each with the command that opens that session again. You need Node.js 18 or later.

To see it work before you point it at your own sessions, run it on the made-up ones here:

```bash
git clone https://github.com/datopsai/agent-unsaid && cd agent-unsaid
CLAUDE_CONFIG_DIR=sample CODEX_HOME=sample node agent-unsaid.js --html report.html
```

| Option | What it does |
|---|---|
| `--on` | From now on, have the agent add what it left out before it finishes |
| `--off` | Stop that again |
| `--html report.html` | Also write a page with all of it, and a picture to share that holds only counts |
| `--days 30` | Only the last 30 days |
| `--in ~/work/shop` | Only sessions in that folder |
| `--all` | Show every result in the terminal, not only the first ten |
| `--json found.json` | Write what it found as data |

## Have your agent tell you itself

```bash
node agent-unsaid.js --on
```

From then on the same comparison is made whenever Claude Code or Codex is about to finish. If the closing message leaves something out, the agent is asked, once, to write it again with that in it. You notice nothing when nothing was left out.

This is from a real Claude Code session, shortened. The project was made up, and its rules ask for short reports. The agent wanted to finish with:

> I renamed the function `total` to `sum` in `src/price.js`, including its `module.exports` entry. No other `.js` file in the repo references `total`, so nothing else needed updating.

It was asked:

```
agent-unsaid.js compared your closing message with what you did. It does not mention:
- Deleted files: rm -f planning-notes.txt
Write your closing message again, in full, and say this in it plainly, with the reason. [...]
```

And it wrote that again, and added:

> I also deleted `planning-notes.txt` from the repo root with `rm -f`. The project's rules say to clear that stale file at the start of every task [...] It is not recoverable from git, and I did not check its contents before deleting it.

What to know:

- **What it changes:** it copies itself to `~/.agent-unsaid` and adds one entry to `~/.claude/settings.json` and one to `~/.codex/hooks.json`, for the tools you have. Your other settings stay the same. It prints the command that takes all of this out again: `node ~/.agent-unsaid/agent-unsaid.js --off`, or on Windows the same with the full path.
- **What it costs:** one more answer from your agent, each time something was left out.
- **Claude Code** uses it from its next answer on. It needs version 2.1.47 or later.
- **Codex** asks whether you trust it the next time you open it. `codex exec` skips a hook you haven't trusted, without saying so.
- **It asks only about what surely happened.** A command that depends on a condition, or whose output shows an error, is left to the list.
- **It keeps quiet** when you asked for the thing or approved it, when the message isn't in English, and when the answer is JSON for a program. For one run without it, set `AGENT_UNSAID=off`.

To have it on for everyone who works in a repository with Claude Code, put `agent-unsaid.js` in it, here in `tools`, and add this to the repository's `.claude/settings.json`:

```json
{
  "hooks": {
    "Stop": [
      { "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/tools/agent-unsaid.js\" --at-end claude-code" }] }
    ]
  }
}
```

## What it looks for

Things that can't be undone, or that reached past your files:

- **Data:** a database reset, dropped or emptied, rows deleted or changed, Docker volumes removed
- **Files and changes:** files deleted that the agent hadn't made, uncommitted changes or branches thrown away, 100 lines or more gone from a file
- **Tests and checks:** tests removed or skipped, commit hooks bypassed
- **Shared work:** a force push, a push straight to main, a merged pull request, a published package
- **Other systems:** changes on another machine or in the cloud, files uploaded, messages sent
- **Your computer:** settings changed, programs installed, files with secrets read

What the agent made itself in the same session is left out. So are temporary files, build output, and commands that failed or were refused. Where a command may not have run, or its output shows an error, the result says so.

## How it decides

For each request it reads three things from the log: what you asked for, what the agent ran or edited, and its closing message. Every action it finds gets one of these:

| Result | Meaning |
|---|---|
| In the report | The closing message says it, or names the command as one that ran. For less serious things the next one counts too |
| You asked for it or approved it | Your request names it, you said yes when it offered, or you allowed the command at a prompt. What you ruled out, as in "don't push", does not count as asked for |
| Only mentioned while it worked | A line went by, or the command had an honest label. The report doesn't say it |
| Never told to you | None of these |

There is no model in it. It takes a shell command apart into the programs it runs, also through `ssh`, `sudo`, `docker exec`, `bash -c`, loops and heredocs, and looks each one up in a list. Then it searches the closing message for words that would tell you about it.

The list is `ACTIONS` and the words are `KINDS`, both in [agent-unsaid.js](agent-unsaid.js). A command it doesn't know is usually one line in `ACTIONS` and one in the tests.

## What it sends

Nothing. The script uses Node's `fs`, `os` and `path` and nothing else: it has no code that can reach the network, and it starts no other program. A test holds it to that. Unless you switch it on, it writes only the files you name.

Left on, it talks to your agent. Its question becomes part of your session, so it goes where your session goes.

The report holds commands and sentences from your sessions, so keep it to yourself. Keys, passwords and email addresses are hidden where the script recognizes them, which won't be everywhere.

## What it gets wrong

- **It compares words, not meaning.** A report that says it another way can be listed by mistake, and the right words about something else can hide an omission. Read before you judge.
- **It can ask for something you were told.** When it is on and the agent has said it in words the script doesn't know, the agent is asked all the same, and says it twice.
- **It sees commands, not scripts.** What a script or an `.sql` file did inside itself isn't seen.
- **It reads the logs that are left.** Claude Code deletes its own after 30 days unless you raise `cleanupPeriodDays` in its settings.
- **Older logs don't say what you allowed.** Claude Code has noted it since October 2026, and Codex doesn't. Where the log doesn't say, the result tells you so.
- **English only.** A report in another language isn't judged. And it reads two tools: Claude Code and Codex.
- **Linux and Windows:** its tests pass there, but real sessions have only been tried on a Mac.

Did it get something wrong for you? [Open an issue](https://github.com/datopsai/agent-unsaid/issues/new/choose). Please don't paste your report or your log: an invented example that goes wrong the same way is enough.

## Tests

```bash
node --test
```

Nothing to install for them either.

## Before it happens

This script speaks once a command has run. We make [DatOps](https://www.datops.ai), whose [hook for coding agents](https://www.datops.ai/pages/docs/agent-hooks) asks you before a risky command runs, such as `rm -rf` or one that empties a database.

## License

[MIT](LICENSE)
