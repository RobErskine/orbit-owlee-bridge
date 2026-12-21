# owlee-orbit-bridge

![Owlee Bridge in an Orbit chat channel: a new error with Create ticket, Ignore and View in Owlee buttons, above an earlier alert that a ticket was created for](docs/alert.jpg)

A Cloudflare Worker that turns [Owlee](https://github.com/coollabsio/owlee) error alerts into
[Orbit](https://github.com/coollabsio/orbit) tickets, and follows each ticket until the fix is verified.

1. Owlee sends `issue.new` / `issue.regressed` to `POST /owlee/webhook`.
2. The Worker posts the error to an Orbit chat channel with **Create ticket**, **Ignore** and **View in Owlee**. If an
   open ticket of the same app has the same error message (numbers and hashes taken out), it offers **Add to KEY-N**
   instead.
3. **Create ticket** makes a Todo ticket with the stack trace, work steps and an `Owlee` footer, assigned to the
   member you set (or unassigned). That can be a person or a coding bot that picks up its Todo tickets and opens a
   pull request with the ticket id in its title.
4. While the ticket is open, the cron comments new occurrences on it, at most once an hour per Owlee issue.
5. When the pull request merges (`POST /github/webhook`), the ticket moves to Done. 30 minutes later the Owlee issue
   is marked resolved. If Owlee reports it again within 3 days, the ticket reopens in Todo for the assignee and
   mentions the members you set; otherwise the ticket gets a "no recurrence" comment.

## Set up your own

You need an Orbit and an Owlee instance, a Cloudflare account and the GitHub repos of the apps.

1. Install and create the database:

   ```bash
   npm install
   cp wrangler.example.jsonc wrangler.jsonc
   npx wrangler d1 create owlee-orbit-bridge   # put the id in wrangler.jsonc → d1_databases
   ```

2. Fill in `vars` in `wrangler.jsonc`:

   | Var | |
   |---|---|
   | `ORBIT_URL`, `OWLEE_URL` | Your instances, without a trailing slash |
   | `ORBIT_WORKSPACE_ID` | The workspace id in Orbit's URLs (`?workspace=…`) |
   | `APPS` | Per Owlee error app: its slug (the short id prefix in lower case, `SHOPEXAMPLECOM-12` → `shopexamplecom`), the Orbit project id and key, its Todo and Done status ids, and the GitHub repo (`owner/name`) whose merges count |
   | `ASSIGNEE_ID` | Optional. The Orbit member new and reopened tickets are assigned to. Empty: unassigned |
   | `ASSIGNEE_NAME` | Optional. The assignee's name in chat ("assigned to Otto") |
   | `PICKUP_NOTE` | Optional. Added to the chat messages after a ticket is created or reopened, such as "Otto picks it up within 2 hours." |
   | `NOTIFY_USER_IDS` | Optional. Comma-separated members mentioned when a fixed error comes back |

   An app in `APPS` can set its own `assigneeId` and `assigneeName`. `"assigneeId": ""` leaves that app's tickets
   unassigned.

   The Orbit MCP server or the public API gives the ids: list projects, list a project's task statuses, and list
   members.

3. Deploy, then set the secrets (`npx wrangler secret put NAME`):

   ```bash
   npm run db:migrate
   npm run deploy
   ```

   | Secret | Where it comes from |
   |---|---|
   | `ORBIT_API_TOKEN` | Orbit service-account token with Tasks: Write, approved for the projects in `APPS` |
   | `OWLEE_API_TOKEN` | Owlee API token (Settings → API & MCP) with error tracking read and write |
   | `ORBIT_CHAT_WEBHOOK_URL` | URL of a chat webhook in the channel for alerts (⋯ → Edit channel → Integrations) |
   | `ORBIT_CHAT_SIGNING_SECRET` | That webhook's Interactivity signing secret. Set its request URL to `https://<worker>/orbit/interactions` |
   | `OWLEE_WEBHOOK_SECRET` | A random secret (`openssl rand -hex 32`) for an Owlee notification channel of type webhook, URL `https://<worker>/owlee/webhook`, with error issues on |
   | `GITHUB_WEBHOOK_SECRET` | A random secret for each repo's webhook: URL `https://<worker>/github/webhook`, content type JSON, event "Pull requests" |

4. Tell whoever works the tickets to put the ticket id (such as `SHOP-12`) in the pull request title, body or branch,
   and to leave the ticket In Progress: the merge moves it to Done. Each ticket's description says so too.

## Develop

```bash
npm test             # Vitest in the Workers runtime, with a local D1 and fake Orbit, Owlee and GitHub
npm run typecheck
npm run types        # after adding a var to wrangler.example.jsonc
```

The tests run against `wrangler.example.jsonc`, so its placeholder values are part of the tests.

## License

[MIT](LICENSE)
