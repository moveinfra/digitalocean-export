# digitalocean-export

[![npm](https://img.shields.io/npm/v/digitalocean-export)](https://www.npmjs.com/package/digitalocean-export) [![test](https://github.com/moveinfra/digitalocean-export/actions/workflows/test.yml/badge.svg)](https://github.com/moveinfra/digitalocean-export/actions/workflows/test.yml)

Status: built from the API documentation and tested against a fake API; not yet run against a real DigitalOcean account.

Read a [DigitalOcean App Platform](https://www.digitalocean.com/products/app-platform) app, plus the managed database clusters it uses, and write down what is in it, in a form a person can read and another host can use:

- `inventory.md`: every component (service, worker, job, static site, function, database), where its code or image comes from, build and run commands, instance size and count, health check, the default and custom domains, scheduled and pre-deploy jobs, managed database clusters with engine, version, size and node count, and variable names
- `inventory.json`: the same data, for scripts
- `docker-compose.yml` and `.env.example`: a draft that runs the same app somewhere else, with bindable variables (`${db.DATABASE_URL}`) turned into service hostnames and env vars
- `terraform/`: the app as Terraform for the [DigitalOcean provider](https://registry.terraform.io/providers/digitalocean/digitalocean/latest), with `import` blocks, so `terraform plan` shows whether the export matches what runs. Secrets become sensitive variables

It also runs as an MCP server, so Claude or another agent can read an app and plan the move with you.

**Read-only.** It only sends GET requests to the DigitalOcean API. Nothing is created, changed, redeployed or deleted. A token with read scope is enough.

**Secrets stay hidden by default.** Variables of type `SECRET` come back from the API encrypted (`EV[...]`) and are always hidden. For `GENERAL` variables the names and bindable references are kept, and plain settings are shown when the value has a shape no credential has (a port number, `true`, `production`, a file path) and the name doesn't sound secret. Everything else becomes `••••` and ends up as an empty entry in `.env.example`. Use `--show-values` in the CLI if you want the `GENERAL` values in the files. The MCP server has no such option, so hidden values never reach the agent. Database passwords are never read into the output.

Built by [MoveInfra](https://moveinfra.eu), where we move companies off US clouds to EU ones. Not affiliated with DigitalOcean.

One of a family of exporters with the same output format ([moveinfra.inventory/v1](https://github.com/moveinfra/paas-export-core/blob/main/FORMAT.md)): Railway, Heroku, Render, Fly.io, DigitalOcean App Platform, Supabase, Vercel, Netlify. See [paas-export-core](https://github.com/moveinfra/paas-export-core).

## Use

Node 20 or newer.

```sh
export DIGITALOCEAN_TOKEN=...                  # cloud.digitalocean.com/account/api/tokens (read scope)
npx digitalocean-export projects               # app ids and names
npx digitalocean-export export <app id or name>  # writes ./digitalocean-export-<name>/
npx digitalocean-export show <app id or name>    # inventory to stdout (--json for JSON)
```

Options: `--out <dir>`, `--show-values`, `--no-terraform`. An app has one environment, so `--env` is not needed.

Token lookup, first found wins: `DIGITALOCEAN_TOKEN`, `DIGITALOCEAN_ACCESS_TOKEN`, then the token `doctl auth init` saved (`~/Library/Application Support/doctl/config.yaml` on macOS, `~/.config/doctl/config.yaml` on Linux; the current doctl context is used). A custom-scoped token needs `app:read`, `database:read` and, for the team name, `account:read`.

## MCP server

```sh
claude mcp add -s user digitalocean-export -e DIGITALOCEAN_TOKEN=... -- npx -y digitalocean-export mcp
```

Claude Desktop, Cursor and other clients:

```json
{
  "mcpServers": {
    "digitalocean-export": {
      "command": "npx",
      "args": ["-y", "digitalocean-export", "mcp"],
      "env": { "DIGITALOCEAN_TOKEN": "..." }
    }
  }
}
```

| Tool | What it does |
|---|---|
| `digitalocean_projects` | Apps the token can see |
| `digitalocean_inventory` | One app as Markdown or JSON |
| `digitalocean_compose` | docker-compose draft and `.env.example` |
| `digitalocean_terraform` | The app as Terraform with import blocks |

## What the Terraform covers

- `digitalocean_app` with its full `spec`: region, domains, app-level and component variables (scope and type kept), services, workers, jobs (`PRE_DEPLOY`, `POST_DEPLOY`, `FAILED_DEPLOY`), static sites, functions, databases, ingress rules, instance sizes and counts, autoscaling (CPU), health checks, Git/GitHub/GitLab/Bitbucket/image sources, log destinations, egress, maintenance mode, VPC. Bindable references stay as DigitalOcean writes them (`${db.DATABASE_URL}`). Import ID: the app id.
- `digitalocean_database_cluster` for each production cluster the app uses: engine, version, size, region, node count, tags, private network, storage size, maintenance window, storage autoscaling. The app's `database` block points at it. Import ID: the cluster id.

It doesn't cover (listed in `terraform/NOTES.md` when they apply):
- values of `SECRET` variables. They are sensitive variables with empty values: fill in the real values, or the `EV[...]` strings from `doctl apps spec get <app>`
- job schedules, request-based autoscaling, `minimum_tls_version` on domains, the HTTP/2 protocol flag and the custom error page: the provider has no attribute for them
- alert destinations, database firewall rules, users, databases inside a cluster, connection pools, Redis eviction policy and MySQL SQL mode
- dev databases have no resource of their own; they stay in the app spec

## What the compose draft does and doesn't do

It does:
- use the plain upstream image for each database (`postgres:16`, `mysql:8`, `valkey/valkey:8`, `mongo:7`)
- keep run commands, instance counts and the public port of each service
- resolve `${db.DATABASE_URL}` and other bindable variables to the database container and env vars in `.env.example`

It doesn't:
- build your apps. Components built from Git get `build: ./<name>`; put the repo there, with a Dockerfile or a buildpack image
- copy data. `inventory.md` says how for each database (`pg_dump`, `mysqldump`...)
- run jobs or schedules. Scheduled jobs get `restart: "no"` and the schedule is in `inventory.md`; pre-deploy jobs need `docker compose run --rm <name>` before the app starts
- route paths. If the app's ingress sends `/docs` to one component and `/` to another, put a reverse proxy in front
- add app-level variables to each service. They are listed as shared variables

Treat it as a first draft for review, not a deploy file.

## Tests

```sh
npm test
```

Runs the CLI and MCP server against a fake DigitalOcean API with a sample app (web service with a custom domain, worker from a Docker Hub image, pre-deploy and scheduled jobs, static site, managed Postgres and Valkey clusters, a dev database), checks the inventory, compose and Terraform output, runs `terraform validate` when Terraform is installed, and fails if a secret from the sample shows up in any output.

## Releasing

Bump the version in `package.json` and `server.json` (twice), then push a tag `vX.Y.Z`. The release workflow checks the versions match, runs the tests and publishes to npm (trusted publishing, no token) and the MCP registry.

## License

Apache-2.0
