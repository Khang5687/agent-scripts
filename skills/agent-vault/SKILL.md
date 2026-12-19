---
name: agent-vault
description: "Use when a task needs signing in to a website with one of Ken's logins, when a login is missing or its site does not match, or when you reach a sign-in page. The vault types the login into your browser after Ken's sudo yes; you never see a value. Omen only."
---

# Agent vault

Ken keeps logins for agents in the Vaultwarden space "Agents". `agent-vault` types a login into the sign-in page of
YOUR browser, only after Ken's yes. **You never see a value**: no password, username or 2FA code is printed, logged or
returned. Runs on the Omen (Linux); the Mac has no `agent-vault`.

## Steps

1. **Find the login**: `agent-vault list` shows each login's name, websites, notes and which parts exist (user /
   password / 2FA yes or no). Read the notes: Ken writes how to use the login there ("staging account only").
   Done when you have the login's name, or know it is missing.
2. **Login missing**: suggest Ken add it. Never write the add from memory: run `agent-vault fill <name> --port <port>`
   first; for a missing login it prints the ready command with your `--for` (a reply holding an add without `--for`
   is flagged by the reply check). Give him the command as a numbered C-command in a bash block, with the name
   you will use, every website the login is for, and `--for` with the absolute path of your own project folder (the
   folder you work in), filled in, and say what it is for:
   `sudo agent-vault add <name> --site <website> [--site <website>] --for <your project folder>`. Websites are not
   secret, so you fill them in; he types username, password, 2FA key and notes himself at the prompts. The last
   question (once / two hours / always / n / a length) is his yes for your project, so no `allow` follows: tell him
   that. If he answers `n` the login is saved without a yes and `fill` asks for one (step 5). Do the other parts of the
   job meanwhile; come back to the login step after he says he ran it.
   **Login there but a part is wrong or missing** (new password, a 2FA key to add, notes): Ken changes only that part,
   no retyping: `sudo agent-vault update <name> --totp` (or `--password`, `--username`, `--notes`, `--sites`; no flag
   asks every part, Enter keeps each). Its yeses stay.
3. **Website missing or wrong**: the login has no website, or the sign-in page is on a site the login does not list
   (`fill` says `wrong site`, or a second domain such as `forum.` or a regional site). Suggest the site:
   `agent-vault site <name> <website>`. It prints `sudo agent-vault allow R<n>` and exits 3: send that line to Ken as
   a C-command. Suggest only the real site of that login, the full host name (`forum.example.com`), never a guess.
4. **Open the sign-in page** in a Chrome started with `--remote-debugging-port=<port>`. The page must be https on one
   of the login's websites (or a subdomain), or plain http only on this machine (localhost, 127.0.0.1) with the
   login's port. Keep it open until `fill` answers.
5. **Fill**: `agent-vault fill <name> --port <port>`. It prints only `ok: ...` or `failed: <step and reason>`.
   - **Exit 3 = not allowed yet**: it made request `R<n>` and printed `sudo agent-vault allow R<n>`. Send that exact
     line to Ken as a numbered question, so it shows in Paseo's Needs you. Do not sit idle: keep doing every other
     part of the job, and run the same `fill` once more only after Ken says he ran it. Asking again while it waits
     only repeats the same line, so do not loop.
   - **Failures name the step** (`captcha`, `SMS code`, `phone approval`, no 2FA key, wrong password, wrong site).
     Captchas, SMS codes and phone approvals need Ken: tell him which step. A wrong password is tried at most twice.
     When the page showed a new notice after the submit (an error or warning box, such as "Your password has
     expired."), the failure line ends with `the page said: "..."` (login values shown as `[secret]`). Pass that text
     to Ken as the reason; do not guess another one from a later screenshot (the box may be gone by then).
     A login with a 2FA key skips a phone push when the page offers a code instead (Microsoft: "I can't use my
     Microsoft Authenticator app right now", then "Use a verification code"), and answers Microsoft's "Stay signed
     in?" with Yes.
6. **Check**: `agent-vault grants` shows live yeses, waiting requests and the last uses.

## Rules

- **A yes** covers one login in one project folder (all chats in it): once, two hours, always, or a length Ken types.
  A `once` is spent as soon as the page is accepted, even if sign-in then fails. Ken's answer to the last question of
  `add ... --for <folder>` is that yes too; `allow` is for a later ask (a login already saved, or a yes that ran out).
- Reach logins only through `agent-vault`. The Bitwarden app, `bw`, the vault files, the browser's saved passwords and
  the page's fields after `fill` stay closed. `add`, `update`, `allow`, `revoke` are Ken's commands.
- **Guard, not wall**: the site check stops accidents (wrong page, redirect, typo, value in output). It does not stop
  an agent that tries on purpose; Ken's yes and the use trail in `agent-vault grants` are what hold.
- API keys and tokens for Netlify, Vercel, Supabase, Apify are not logins: they go through the agent-broker skill.

Maintenance (code, tests, install): homelab-config `docs/runbooks/agent-vault.md`.
