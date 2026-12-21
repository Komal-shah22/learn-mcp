# Step 00 Notes: Are You Ready? Readiness Check

Recorded 2026-12-21 on Windows 11 (PowerShell), in my local fork
`D:\mcp-hackathon\learn-mcp`, cloned from my GitHub fork
[`Komal-shah22/learn-mcp`](https://github.com/Komal-shah22/learn-mcp).

## Tool versions

| Tool | Version | How it was checked |
| --- | --- | --- |
| Node.js | **v24.22.1** | `node --version` — exactly the required 24.22.1 LTS (MCP Inspector needs it) |
| npm | 11.19.1 | `npm --version` |
| Git | 2.56.0.windows.3 | `git --version` (used by Claude to read changes; GitHub Desktop does my commits) |
| Cloudflare CLI | cf 1.2.0 | `npx cf --version` — installed on first use; Claude runs `cf` for me in later steps |
| GitHub Desktop | installed, signed in | used for every commit, tag and push in this bootcamp |

Environment variable test: `$env:STOCKROOM_ENV = "dev"` then
`echo $env:STOCKROOM_ENV` printed `dev`. A **new** terminal window prints
nothing because environment variables belong to the process that set them
(and its children) — each new window starts a fresh process with only the
values saved in the user/session scope.

## The seven checks

| Check | Passed? | What I read / evidence |
| --- | --- | --- |
| 1. Git and GitHub | ✅ (test completed with this file) | Fork `Komal-shah22/learn-mcp` exists, clone is local, GitHub Desktop used for every step's commit/tag/push (tags `step-01-done` … `step-10-done` are on the fork). Book: 15.1 "What does git keep?", "How do I read a diff?", 15.2 "Where does a team keep the good copy?" |
| 2. The terminal | ✅ | Ran `node --version`, `npm --version`, `git --version`, `npx cf --version` (all print versions, table above) and the environment-variable test with a new-window explanation. Book: 12.2, 12.7, 13.1, 13.2, 14.7 "Where does the key go?", field guide F0 |
| 3. Reading TypeScript | ✅ | Test answers: (1) `{ ok: false, message: "sku and a positive whole quantity are required" }` — `2.5` fails `.int()` in the Zod schema, so validation fails before any request; (2) `fetch` returns a promise, `await` waits for the response before the next line uses it; (3) `{ ok: false, message: "Stock service answered 404" }` — `res.ok` is false outside 200–299. Book: 13.1, 13.3, 13.6, 14.2, 14.4, 14.5, 14.8, 14.9 |
| 4. HTTP, JSON and APIs | ✅ | Ran `curl.exe -i https://api.github.com/repos/panaversity/learn-mcp`: status line `HTTP/1.1 200 OK`, `Content-Type: application/json; charset=utf-8`, `"default_branch": "main"`. A repo that doesn't exist answers `404 Not Found`. Book: 14.7 (parts of a request, JSON, status codes, `Authorization: Bearer`) |
| 5. SQL basics | ✅ | Answer: one row — `Karachi Foods | 500`. `WHERE o.total > 100` removes order 12 (50) before grouping, so Lahore Traders has no rows left; Karachi Foods' 300 + 200 = 500. `orders.customer_id` is a foreign key to the primary key `customers.id`. Book: 19.2, 19.3 blocks 2 and 3 |
| 6. Keeping secrets safe | ✅ | Repo `.gitignore` contains `.dev.vars`, `.dev.vars.*`, `!.dev.vars.example` — verified in this fork (and no `.dev.vars` is ever tracked: `git ls-files` is empty for it). Locally a Worker reads `NEON_URL` from `.dev.vars`; in production from a secret set with `cf workers secrets update NEON_URL`. If a real key is pushed to a public fork: **rotate it first** (make a new key, revoke the old one) — deleting the commit is not enough. Book: 14.7, 17.8, field guides F0, F1, F6 |
| 7. Working with Claude in a Claude project | ✅ (my own confirmation) | My Claude project has the local `learn-mcp` folder and the `Komal-shah22/learn-mcp` fork, and its instructions say **never commit or push** — all commits in this repo were made by me in GitHub Desktop, none by Claude. The bootcamp's `work-checker` and `practice-questions` skills were added to the account at setup. In threads Claude proposes a plan before acting, and I approve or refuse each command it asks to run. Book: 12.1, 12.3, 12.6, 12.8, 16.1 |

Checks I could verify from this machine were run live (versions, curl, git
ignore, env var); check 7 is my own confirmation of how I work with Claude.

## Why this step matters

Every later step assumes these seven skills. I already use a diff before
accepting it, keep `.dev.vars` out of git, and read what Claude writes instead
of pasting it blindly — that is what let steps 1 to 10 move fast.

## Reflection

What I learned: reading the diff before every commit and rotating a leaked
key first are the two habits that protect the whole repo, and both cost less
than a minute.

What was hard and how I got past it: remembering that a new terminal window
loses variables set in the old one — I got past it by testing it myself with
`$env:STOCKROOM_ENV` instead of taking it on faith.

What I will learn next on my own: how environment variables and secrets are
handed to a Worker at runtime, so the `.dev.vars` → `cf workers secrets`
story in check 6 makes full sense.
