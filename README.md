# ember

Ephemeral GitHub Actions runners on [Cloudflare Containers](https://developers.cloudflare.com/containers/).

Deploy this project to your Cloudflare account once, and then any workflow can
run on it by changing one line:

```yaml
jobs:
  test:
    runs-on: ember # instead of ubuntu-latest
```

Every job gets its **own brand-new machine** that exists only for that job.
Nothing runs (and nothing is billed) while no jobs are queued.

- [How it works](#how-it-works)
- [What you need](#what-you-need)
- [Setup](#setup)
- [Using it in workflows](#using-it-in-workflows)
- [Configuration reference](#configuration-reference)
- [Customising the runner image](#customising-the-runner-image)
- [Observability](#observability)
- [Deploying from GitHub Actions](#deploying-from-github-actions)
- [Limitations](#limitations)
- [Security](#security)
- [Cost](#cost)
- [Troubleshooting](#troubleshooting)
- [Local development](#local-development)
- [Project layout](#project-layout)

## How it works

Some vocabulary first:

- A **runner** is the program that executes a GitHub Actions job. GitHub
  provides hosted runners (`ubuntu-latest`); a *self-hosted* runner is one you
  operate yourself. Ember is a way to operate self-hosted runners without
  owning any servers.
- A **webhook** is an HTTP request GitHub sends to a URL you choose when
  something happens, for example "a job was queued".
- A **Worker** is a small program on Cloudflare's network that answers HTTP
  requests. A **Durable Object** is a tiny stateful object attached to a
  Worker; each one can own a **container**, which runs a Docker image in its
  own small virtual machine.

```mermaid
sequenceDiagram
    participant GH as GitHub
    participant W as Worker (src/webhook.ts)
    participant DO as Durable Object (src/runner.ts)
    participant C as Container (container/Dockerfile)

    GH->>W: webhook: job 123 queued, runs-on: ember
    W->>W: verify signature, match labels
    W->>DO: launch (one object per job)
    W-->>GH: 202 Accepted
    DO->>GH: register a just-in-time runner
    GH-->>DO: single-use runner configuration
    DO->>C: start container with that configuration
    C->>GH: runner connects and asks for a job
    GH->>C: job 123
    C->>C: run the steps
    C->>GH: logs and result
    Note over C: the runner exits after one job
    DO->>DO: notice the exit, clean up
```

Step by step:

1. You push a commit. GitHub queues a job whose `runs-on` is `ember` and sends
   a `workflow_job` webhook to the Worker.
2. The Worker checks the webhook's signature (so only GitHub can trigger it)
   and whether the job's labels are meant for Ember. Jobs for
   `ubuntu-latest` and friends are ignored.
3. The Worker hands the job to a Durable Object created just for it. The
   object asks GitHub for a **just-in-time (JIT) runner configuration**: a
   single-use credential for a runner that will accept exactly one job.
4. The object starts a container from the runner image and passes it that
   configuration. The runner inside connects to GitHub and receives the job.
5. When the job ends, the runner exits, the container stops, and its disk is
   thrown away. The object removes any leftovers and deletes its own storage,
   keeping only a "finished" marker for a day so that a repeated webhook for
   the same job is ignored.

The Durable Object also acts as a supervisor. Once a minute it checks its
container and stops it if the job was cancelled, if the runner sat idle, or if
the job exceeded the maximum duration.

Two more pieces keep the system safe and self-healing:

- **A concurrency limit.** Before starting a container, each job asks a
  shared *Coordinator* object for a slot. At most `MAX_CONCURRENT_RUNNERS`
  (20 by default) run at once; further jobs wait in line, first come, first
  served, and start the moment a slot frees up. This bounds your bill even if
  a workflow queues hundreds of jobs.
- **Reconciliation.** GitHub sends each webhook once and does not retry. So
  every 5 minutes the Worker also asks GitHub which jobs are queued in
  recently active repositories, and starts a runner for any that has none.

## What you need

| Requirement | Why |
| --- | --- |
| A Cloudflare account on the **Workers Paid** plan ($5/month) | Containers are not available on the free plan. |
| [Node.js](https://nodejs.org/) 22 or newer | Runs Wrangler, Cloudflare's command-line tool. |
| [Docker](https://docs.docker.com/get-started/get-docker/), running | Wrangler builds the runner image on your computer before uploading it. |
| Admin access to the GitHub repository or organization | Registering runners and creating a GitHub App require it. |

> **Note:** Ember uses the `durable_object` scheduling policy for containers.
> Cloudflare currently labels that policy a public beta, while the older
> policy is deprecated, so this is the forward-looking choice. The Wrangler
> version pinned in `package.json` supports it.

## Setup

Setup has three parts: deploy the Worker, connect GitHub to it, and give the
Worker its secrets. Allow about 15 minutes.

### 1. Deploy the Worker

```sh
git clone https://github.com/wonbyte/ember.git
cd ember
npm install

# Opens a browser window to log in to Cloudflare. Needed once per computer.
npx wrangler login

# Builds the runner image with Docker, uploads it, and deploys the Worker.
# The first build downloads about 1.5 GB and builds two images; it can take
# ten minutes or more. Later builds reuse cached layers and are much faster.
npm run deploy
```

At the end, Wrangler prints the Worker's address, similar to:

```text
https://ember.YOUR-SUBDOMAIN.workers.dev
```

Open it in a browser. You should see `ember is running.` Your **webhook URL**
is that address followed by `/webhook`:

```text
https://ember.YOUR-SUBDOMAIN.workers.dev/webhook
```

### 2. Choose a webhook secret

The webhook secret is a password shared between GitHub and the Worker. Create
a long random one and keep it at hand for the next steps:

```sh
openssl rand -hex 32
```

### 3. Connect GitHub

There are two ways. **Option A (a GitHub App) is recommended**: its
credentials expire hourly, it is not tied to a person's account, and one App
covers as many repositories as you install it on. Option B is quicker for
trying Ember on a single repository.

#### Option A: GitHub App (recommended)

1. Open the "new GitHub App" form:
   - For a personal account: **Settings → Developer settings → GitHub Apps →
     New GitHub App**.
   - For an organization: **Organization settings → Developer settings →
     GitHub Apps → New GitHub App**.
2. Fill in:
   - **GitHub App name**: anything unique, for example `ember-runners-yourname`.
   - **Homepage URL**: anything, for example this repository's URL.
   - **Webhook → Active**: checked.
   - **Webhook URL**: your webhook URL from step 1.
   - **Webhook secret**: the secret from step 2.
3. Under **Permissions**, set:

   | If `RUNNER_SCOPE` is… | Section | Permission | Access |
   | --- | --- | --- | --- |
   | `repo` (the default) | Repository permissions | **Actions** | Read-only |
   | | Repository permissions | **Administration** | Read and write |
   | `org` | Repository permissions | **Actions** | Read-only |
   | | Organization permissions | **Self-hosted runners** | Read and write |

   *Actions* lets the App receive job events and list queued jobs (for
   reconciliation). The other permission lets it register runners. See [`RUNNER_SCOPE`](#configuration-reference) for how to
   choose; if unsure, keep `repo`.
4. Under **Subscribe to events**, check **Workflow job**. (The checkbox only
   appears after the *Actions* permission is set.)
5. Under **Where can this GitHub App be installed?**, choose **Only on this
   account**. This matters: anyone who can install your App can run jobs on
   your Cloudflare account.
6. Click **Create GitHub App**.
7. On the App's page, note the **App ID** (a number).
8. Scroll to **Private keys** and click **Generate a private key**. A `.pem`
   file downloads. Treat it like a password.
9. In the left sidebar, click **Install App**, choose your account, and select
   the repositories that should be able to use Ember.

Then give the Worker its secrets. Each command prompts for the value, so
nothing ends up in your shell history:

```sh
npx wrangler secret put GITHUB_WEBHOOK_SECRET   # the secret from step 2
npx wrangler secret put GITHUB_APP_ID           # the App ID from step 7

# Feed the key file straight in; adjust the path to your downloaded file.
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < ~/Downloads/your-app.private-key.pem
```

You can delete the `.pem` file afterwards; generate a new one if you ever need
it again.

#### Option B: repository webhook and personal access token

1. Create a [fine-grained personal access token](https://github.com/settings/personal-access-tokens/new):
   - **Repository access**: only the repositories that should use Ember.
   - **Repository permissions → Administration**: Read and write.
   - **Repository permissions → Actions**: Read-only.
   - Pick an expiry date and put a reminder in your calendar; jobs will stop
     being picked up when the token expires.
2. In the repository, open **Settings → Webhooks → Add webhook**:
   - **Payload URL**: your webhook URL from step 1.
   - **Content type**: `application/json`.
   - **Secret**: the secret from step 2.
   - **Which events…**: *Let me select individual events*, then check only
     **Workflow jobs**.
3. Set the Worker's secrets:

   ```sh
   npx wrangler secret put GITHUB_WEBHOOK_SECRET   # the secret from step 2
   npx wrangler secret put GITHUB_TOKEN            # the token from step 1
   ```

This option requires `RUNNER_SCOPE` to stay `repo`, unless you use a classic
token with the `admin:org` scope and an organization-level webhook.

### 4. Check that GitHub can reach the Worker

GitHub sends a test "ping" when a webhook is created.

- GitHub App: App settings → **Advanced → Recent Deliveries**.
- Repository webhook: **Settings → Webhooks →** your webhook **→ Recent
  Deliveries**.

The ping should show a green tick and the response `{"ok":true,"message":"pong"}`.
If it failed because you set the secrets after creating the webhook, click
**Redeliver**.

### 5. Run a job

Add a workflow to a repository the App is installed on (or copy
[`examples/workflow.yml`](examples/workflow.yml)):

```yaml
# .github/workflows/hello.yml
name: Hello
on: push
jobs:
  hello:
    runs-on: ember
    timeout-minutes: 5
    steps:
      - run: echo "Hello from $(hostname), a machine that will not exist in a minute"
```

Push it. Within a few seconds the job should start. To watch what Ember is
doing while it runs:

```sh
npx wrangler tail
```

## Using it in workflows

### Choosing a machine size

`runs-on: ember` uses the default size (`DEFAULT_INSTANCE_TYPE`, initially
`standard-2`). Append a size to pick another one for a specific job:

| `runs-on:` | vCPU | Memory | Disk |
| --- | --- | --- | --- |
| `ember-basic` | 1/4 | 1 GiB | 4 GB |
| `ember-standard-1` | 1/2 | 4 GiB | 8 GB |
| `ember-standard-2` | 1 | 6 GiB | 12 GB |
| `ember-standard-3` | 2 | 8 GiB | 16 GB |
| `ember-standard-4` | 4 | 12 GiB | 20 GB |

The runner image takes up roughly 2 GB of the disk. `basic` is only suitable
for very light jobs such as linting a small project.

### Jobs that need Docker

Add `-docker` to the label to get a machine with a running Docker daemon:

```yaml
runs-on: ember-docker              # default size, with Docker
runs-on: ember-standard-4-docker   # a chosen size, with Docker
```

Use it for `docker build`, `docker compose`, `services:`, `container:` jobs
and Docker-based actions. It uses a second, larger image (about 0.5 GB more),
which is why it is opt-in: jobs that do not need Docker start from the
smaller one. `basic` is too small for Docker; use `standard-1` or larger.

Cloudflare Containers do not allow iptables changes, so the Docker daemon
runs with `--iptables=false --ip6tables=false --ip-forward=false`, as
[Cloudflare's FAQ](https://developers.cloudflare.com/containers/faq/)
requires. The consequence for your jobs: a container started inside the job
has no network of its own. Give it the job machine's network instead:

```sh
docker run --network=host ...
docker build --network=host ...
```

Containers that need no network (`docker run --rm alpine echo hi`) work
unchanged. GitHub's own `services:`, `container:` jobs and `docker://`
actions put containers on a Docker network you cannot switch to the host's,
so expect them to have no outbound network access. This has not yet been
tried on Cloudflare; test on a non-critical workflow first.

### Label rules

An Ember label is `ember`, optionally followed by a size, optionally followed
by `-docker`. Ember picks up a job when its `runs-on` contains exactly one Ember label and,
optionally, the generic labels `self-hosted`, `linux` and `x64`:

```yaml
runs-on: ember                              # yes
runs-on: ember-standard-4                   # yes
runs-on: ember-docker                       # yes
runs-on: [self-hosted, linux, x64, ember]   # yes
runs-on: [ember, gpu]                       # no: "gpu" is not a label Ember provides
runs-on: ubuntu-latest                      # no: GitHub-hosted
```

### Good habits

- **Always set `timeout-minutes`** on jobs. A hung job costs money until
  something stops it.
- Install toolchains with `actions/setup-node`, `actions/setup-python`,
  `actions/setup-go` and so on. The image is intentionally small and does not
  ship the tool collection found on `ubuntu-latest`.
- `actions/cache` and `actions/upload-artifact` work as usual: they store
  data with GitHub, not on the runner.

## Configuration reference

### Settings (`vars` in `wrangler.jsonc`)

Edit the value, then run `npm run deploy`.

| Name | Default | Meaning |
| --- | --- | --- |
| `RUNNER_LABEL` | `ember` | The label used in `runs-on`. Also the prefix of runner names. |
| `DEFAULT_INSTANCE_TYPE` | `standard-2` | Machine size for the bare label. One of `basic`, `standard-1`, `standard-2`, `standard-3`, `standard-4`. |
| `RUNNER_SCOPE` | `repo` | `repo` registers each runner on the repository whose job it will run. Works for personal accounts and organizations. `org` registers runners on the organization instead; it needs a narrower GitHub permission (*Self-hosted runners* rather than repository *Administration*), but the organization's runner group settings then decide which repositories may use them. |
| `RUNNER_GROUP_ID` | `1` | Runner group to register in. `1` is GitHub's built-in *Default* group. |
| `ALLOWED_PUBLIC_REPOS` | *(empty)* | Comma-separated **public** repositories (`owner/repo`) that may use the runners. Jobs from any other public repository are ignored, and in listed ones jobs from forks are refused. Private repositories need only `ALLOWED_OWNERS`. See [Security](#security). |
| `ALLOWED_OWNERS` | *(empty)* | Comma-separated GitHub user or organization names whose jobs are accepted. Empty accepts any correctly signed webhook. Recommended as a second line of defence. |
| `MAX_JOB_MINUTES` | `360` | Hard limit on a job's lifetime. The container is destroyed when it is reached. Cannot exceed 360, a Cloudflare limit. |
| `IDLE_TIMEOUT_MINUTES` | `5` | A runner that has received no job after this long is shut down. |
| `MAX_CONCURRENT_RUNNERS` | `20` | The most containers running at once, across all repositories. Extra jobs wait in line (for up to 6 hours). Your cost guardrail. `0` removes the limit. |
| `EGRESS_ALLOWED_HOSTS` | *(empty)* | Optional. Comma-separated hosts that jobs may reach; everything else is blocked. See [Restricting what jobs can reach](#restricting-what-jobs-can-reach). |
| `GITHUB_API_URL` | `https://api.github.com` | Change only for GitHub Enterprise Server (`https://HOST/api/v3`). |

### Secrets

Set with `npx wrangler secret put NAME`. List them with `npx wrangler secret list`.

| Name | Required | Meaning |
| --- | --- | --- |
| `GITHUB_WEBHOOK_SECRET` | Always | The webhook secret shared with GitHub. |
| `GITHUB_APP_ID` | Option A | The GitHub App's ID. |
| `GITHUB_APP_PRIVATE_KEY` | Option A | Contents of the App's `.pem` private key file. |
| `GITHUB_TOKEN` | Option B | A personal access token. Ignored when the App secrets are set. |

## Customising the runner image

The image is defined in [`container/Dockerfile`](container/Dockerfile). It is
Ubuntu 24.04 with the GitHub Actions runner (copied from GitHub's official
runner image) and common build tools: a C/C++ toolchain, Python 3, git and
git-lfs, curl, jq and archive utilities. The same file builds two images: the
standard one (about 1.7 GB) and the `-docker` one, which adds the Docker
engine (about 2.3 GB). Image size is the main factor in how fast a job's
machine starts, so add only what most of your jobs need.

To pre-install more software, so that jobs do not have to download it every
time, add it to the `apt-get install` list or add further `RUN` lines, then run
`npm run deploy`. Jobs already running finish on the old image; new jobs use
the new one.

**Keep the runner version current.** The first `FROM` line of the Dockerfile
pins the runner version (and, after the `@`, the exact image contents):

```dockerfile
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:... AS upstream
```

GitHub eventually refuses to send jobs to runners that are too far behind the
[latest release](https://github.com/actions/runner/releases). The included
[Dependabot configuration](.github/dependabot.yml) opens a pull request when a
new version is published; merge it and redeploy.

## Observability

### Logs

Every log line is a structured object, so you can filter and group by field
in the Cloudflare dashboard (your Worker → **Observability**) instead of
searching text. `npx wrangler tail` streams the same lines live.

| Field | Meaning |
| --- | --- |
| `level` | `info`, `warn` or `error`. Filter on `warn` and `error` to see only problems. |
| `message` | What happened, e.g. `Started a container`, `Finished`. |
| `runner` | The runner name, e.g. `ember-123456`. Follows one job end to end. |
| `repo`, `job`, `jobId` | Which job. |
| `instance`, `image` | Machine size and image. |
| `outcome` | On `Finished`: why the job ended (table below). |
| `queueMs`, `runMs` | Time from webhook to container start; time the container ran. |
| `error` | On failures: the error's name, message and stack trace. |

| `outcome` | Meaning |
| --- | --- |
| `completed` | The runner exited after its job. The normal case. |
| `cancelled` | The job ended, or another runner took it, before this runner got work. |
| `rejected` | The job came from a fork of a public repository and was refused. |
| `idle` | The runner got no job within `IDLE_TIMEOUT_MINUTES` and was stopped. |
| `timeout` | `MAX_JOB_MINUTES` was reached; the container was destroyed. |
| `lingering` | The job completed but the runner did not exit; it was destroyed. |
| `gave_up` | The runner could not be started after 5 attempts. |
| `queue_timeout` | No concurrency slot became free within 6 hours. |
| `hard_limit` | The absolute lifetime limit was hit. Indicates a bug or outage. |

### Metrics

Each job writes two data points to the Workers Analytics Engine dataset
`ember_jobs`: one when its container starts and one when it finishes.

| Column | Content |
| --- | --- |
| `index1` | Repository (`owner/repo`) |
| `blob1` | Event: `started` or `finished` |
| `blob2` | Repository |
| `blob3` | Machine size |
| `blob4` | Image (`runner` or `runner-docker`) |
| `blob5` | Outcome (on `finished`) |
| `double1` | Milliseconds from webhook to container start (on `started`) |
| `double2` | Milliseconds the container ran (on `finished`) |
| `double3` | Attempts needed to start the runner |

Query them with the [Analytics Engine SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/),
or chart them in Grafana. For example, jobs and compute minutes per
repository over the last week:

```sql
SELECT
  blob2 AS repo,
  blob3 AS size,
  SUM(_sample_interval) AS jobs,
  SUM(_sample_interval * double2) / 60000 AS minutes
FROM ember_jobs
WHERE blob1 = 'finished' AND timestamp > NOW() - INTERVAL '7' DAY
GROUP BY repo, size
ORDER BY minutes DESC
```

And how long jobs wait for a machine, which tells you whether
`MAX_CONCURRENT_RUNNERS` is too low:

```sql
SELECT
  toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hour,
  quantileExactWeighted(0.5)(double1, _sample_interval) / 1000 AS median_wait_seconds,
  quantileExactWeighted(0.95)(double1, _sample_interval) / 1000 AS p95_wait_seconds
FROM ember_jobs
WHERE blob1 = 'started' AND timestamp > NOW() - INTERVAL '1' DAY
GROUP BY hour
ORDER BY hour
```

The dataset is created automatically the first time a job runs. Metrics are optional: delete the `analytics_engine_datasets` block from
`wrangler.jsonc` and Ember simply stops recording them.

## Deploying from GitHub Actions

[`.github/workflows/deploy.yml`](.github/workflows/deploy.yml) deploys on every
push to `main`: it runs the checks, then deploys **production** (after your
approval, if you configure one). It is switched off until you set it up:

1. Create a Cloudflare API token (**My Profile → API Tokens → Create
   Token**). Start from the *Edit Cloudflare Workers* template. If a deploy
   later reports a missing permission, for example for Containers, add the
   one the error names.
2. In **Settings → Environments**, create `production`, and under
   **Deployment branches and tags** allow only `main`. Add yourself under
   **Required reviewers** if you want an approval step before each deploy.
3. Add these as **environment secrets of `production`** (not repository
   secrets):
   - `CLOUDFLARE_API_TOKEN`: the token;
   - `CLOUDFLARE_ACCOUNT_ID`: your account ID (shown by `npx wrangler whoami`).

   Repository secrets are readable by a workflow on any branch, so anyone who
   can push a branch could deploy, or print the token, without going through
   the approval step. Environment secrets are only handed to jobs that pass
   the environment's rules.
4. In **Settings → Secrets and variables → Actions → Variables**, add
   `DEPLOY_ENABLED` = `true`.

The deploy retries once if Cloudflare times out preparing the container
image (an occasional transient error), then checks that the Worker answers.
If a release misbehaves, `npx wrangler rollback` returns the Worker to the
previous version; jobs already running keep their containers.

There is no staging copy. Deploying this configuration a second time under
another Worker name (`wrangler deploy --name ...`) does not work: both copies
claim the container application `ember-runner`, and whichever deploys second
is left without containers.

## Limitations

- **Docker needs the `-docker` label.** The standard image has no Docker
  daemon. See [Jobs that need Docker](#jobs-that-need-docker).
- **Linux x64 only.** Cloudflare Containers run `linux/amd64` images.
- **Six hours at most** per job, and at most 4 vCPU, 12 GiB of memory and
  20 GB of disk per machine (Cloudflare's default account limits; Cloudflare
  can raise them on request).
- **Nothing persists between jobs.** This is by design. Use `actions/cache`
  for dependencies.
- **Waiting jobs give up after 6 hours.** A job that cannot get a
  concurrency slot within 6 hours is abandoned and stays queued on GitHub.
- **Start-up delay.** Expect a job to begin roughly 10 to 30 seconds after it
  is queued: the webhook, the container start and the runner's registration
  all take a few seconds.
- **Host maintenance.** Cloudflare may occasionally restart the machine a
  container runs on. A job running there fails and needs to be re-run.

## Security

- **Webhook signatures.** Every request to `/webhook` must carry a valid
  HMAC-SHA256 signature made with your webhook secret. Unsigned or wrongly
  signed requests get a `401` and nothing else happens.
- **Isolation.** Each job runs in its own virtual machine with a fresh disk,
  and the runner's credential works for exactly one job. Jobs cannot see each
  other or leave anything behind for the next one.
- **Jobs are effectively root.** Steps run as the `runner` user with
  password-less `sudo`, and Cloudflare notes that all processes in such a
  container hold root capabilities. That is fine for the throwaway machine,
  but treat every job as fully trusted with whatever it can reach: its
  workflow secrets and the open Internet.
- **Public repositories are refused unless you list them.** Anyone can open a
  pull request against a public repository, and a pull request from a fork
  runs the fork's own workflow files, which can say `runs-on: ember`. So jobs
  from public repositories are ignored unless the repository is in
  `ALLOWED_PUBLIC_REPOS`, and even then a job from a fork is refused (Ember
  asks GitHub where the run came from before starting a machine).

  **That refusal is not enough on its own, so also change a GitHub setting.**
  GitHub hands a queued job to any idle runner with matching labels. A fork's
  job that Ember refused stays queued, and the next runner Ember starts for a
  legitimate job in the same repository could be handed the fork's job
  instead. Only GitHub can prevent that: in each listed repository open
  **Settings → Actions → General → Approval for running fork pull request
  workflows from contributors** and choose **Require approval for all
  external contributors**. Then no fork job is queued until you approve it.
  Also avoid exposing secrets to `pull_request` workflows.
- **Keep the GitHub App private** ("Only on this account") and consider
  setting `ALLOWED_OWNERS`.
- **Narrow tokens, but not narrow enough to ignore.** With a GitHub App, each
  access token Ember requests is limited to the one repository whose job is
  starting (for repository-level runners) and expires within an hour.
  However, registering repository-level runners requires the
  *Administration: write* permission, which also allows changing repository
  settings. Guard the App's private key accordingly. With `RUNNER_SCOPE=org`
  the token needs only *Self-hosted runners*, which is narrower.
- **Pinned dependencies.** The Dockerfile pins its base images by digest and
  this project's workflows pin actions by commit, so their contents cannot
  change underneath you between builds.
- **Secrets** live in Cloudflare's secret store, never in this repository.
  The runner configuration is passed to the container in memory and is not
  written to storage or logs.

### Restricting what jobs can reach

By default a job can connect to any server on the Internet, like on
GitHub-hosted runners. If a dependency or a pull request turns out to be
malicious, that is how stolen secrets leave. Setting `EGRESS_ALLOWED_HOSTS`
narrows the way out:

```jsonc
// wrangler.jsonc
"EGRESS_ALLOWED_HOSTS": "registry.npmjs.org,*.pypi.org,files.pythonhosted.org"
```

Containers then start with no direct Internet access. HTTP and HTTPS requests
to the listed hosts, and to the GitHub hosts every runner needs (`github.com`,
`*.github.com`, `*.githubusercontent.com`, `*.blob.core.windows.net`,
`ghcr.io`), pass through the Worker; nothing else leaves, and other host names
do not even resolve. `*` matches any characters; a wildcard must be anchored
to a domain (`*.example.com`), so `*` or `*.com` is rejected. Redirects are
handed back to the job rather than followed, so an allowed host cannot
redirect a request to a blocked one.

This is a speed bump, not a wall: the hosts every runner needs can
themselves carry data to an account an attacker controls (a gist on
`github.com`, a storage account under `*.blob.core.windows.net`). It stops
the common "send secrets to my server" case, not a determined attacker.

Know the trade-offs before enabling it:

- Only HTTP and HTTPS work. Git over SSH, databases and other protocols are
  blocked.
- At most 32 hosts in total, including the 5 built-in ones.
- A single upload request is limited to 100 MiB (a Cloudflare limit). Tools
  that upload in chunks, as GitHub's artifact and cache actions do, are not
  affected.
- HTTPS is inspected using a certificate that exists only inside that
  container; the image's start-up script installs it. Tools that ignore the
  system certificate store may need to be pointed at
  `/etc/ssl/certs/ca-certificates.crt`.
- Expect to iterate: run your workflows, look for blocked hosts in the job
  output, and add them.

> The filter was verified in local development (interception is registered
> and the container trusts the certificate), but has not yet carried a real
> job's traffic on Cloudflare. Enable it on a test repository first.

### Restricting who can reach the webhook

The signature check already rejects forged requests. For a second layer, you
can let Cloudflare drop everything that does not come from GitHub's servers
before it reaches the Worker. This needs a domain on your Cloudflare account:

1. In `wrangler.jsonc`, uncomment `workers_dev` and `routes`, set your host
   name, and deploy. Update the webhook URL on GitHub to the new host.
2. In the Cloudflare dashboard, open **Manage Account → Configurations →
   Lists** and create an IP list named `github_hooks` containing the ranges
   under `"hooks"` at <https://api.github.com/meta>.
3. In your domain's **Security → WAF → Custom rules**, create a rule with the
   action **Block** and the expression:

   ```text
   (http.host eq "ember.example.com" and not ip.src in $github_hooks)
   ```

GitHub changes these ranges occasionally; revisit the list if deliveries
start failing with a Cloudflare block page.

## Cost

You pay Cloudflare for what the containers use while jobs run, on top of the
$5/month Workers Paid plan, which includes a monthly allowance. Memory and
disk are billed for the size of the machine; CPU is billed for what the job
actually uses.

As an illustration, with the rates published when this was written
($0.0000025 per GiB-second of memory, $0.000020 per vCPU-second,
$0.00000007 per GB-second of disk), a 10-minute job on `standard-2`
(1 vCPU, 6 GiB, 12 GB) that keeps its CPU fully busy costs about:

```text
memory  6 GiB x 600 s x $0.0000025   = $0.0090
cpu     1 vCPU x 600 s x $0.000020   = $0.0120
disk    12 GB x 600 s x $0.00000007  = $0.0005
                                total ≈ $0.02
```

`MAX_CONCURRENT_RUNNERS` caps how many machines can run at once, and so the
most you can be charged per hour. With the defaults (20 machines of up to
`standard-4` size) the ceiling is roughly $8 per hour at the rates above;
lower the limit if that is more than you want to risk.

The Worker and Durable Object requests involved are negligible by comparison.
Check [Cloudflare's pricing page](https://developers.cloudflare.com/containers/platform/pricing/)
for current rates and included usage. Note that runner logs are sent to
Workers Logs, which has its own allowance; to reduce log volume, add
`ENV ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=0` to the Dockerfile.

## Troubleshooting

Two places tell you almost everything:

- **GitHub's delivery log** (see [step 4](#4-check-that-github-can-reach-the-worker))
  shows each webhook and the Worker's response to it, including the reason
  when a job was ignored.
- **`npx wrangler tail`** streams the Worker's live logs. Each line carries a
  `runner` field, for example `ember-123456`, that follows one job from start
  to finish; see [Observability](#observability). The same logs are in the
  Cloudflare dashboard under your Worker's **Observability** tab.

| Symptom | Likely cause and fix |
| --- | --- |
| Job stays "Queued", no delivery in GitHub's log | The webhook is not set up for this repository. Option A: install the App on the repository and check that *Workflow job* is subscribed. Option B: add the webhook to this repository. |
| Delivery shows `401` | The webhook secret on GitHub differs from `GITHUB_WEBHOOK_SECRET`. Set both to the same value, then redeliver. |
| Delivery shows `500` with "not set" or "Invalid configuration" | A secret is missing or a value in `wrangler.jsonc` is invalid. The response says which. |
| Delivery shows `200` with `"ignored": ...` | Working as intended: the response explains why (labels, owner allow-list, event type). |
| Delivery shows `202`, logs say `GitHub returned 403/404` | The credentials lack the runner permission. Check the permission table in [step 3](#3-connect-github). After changing a GitHub App's permissions you must also **accept the new permissions** on the installation. |
| Logs say "did not include an installation ID" | You set GitHub App secrets but the webhook is a plain repository webhook. Use the App's own webhook, or switch to Option B's `GITHUB_TOKEN`. |
| Logs say "container exited without running a job" repeatedly | The runner could not start. Common causes: the runner version in the Dockerfile is too old, or a Dockerfile change broke the image. Test with `docker build container`. |
| Job fails midway with "The runner has received a shutdown signal" or lost communication | The job hit `MAX_JOB_MINUTES`, ran out of memory or disk for its machine size, or the host was restarted. Try a larger size. |
| Logs say "Waiting for a concurrency slot" | `MAX_CONCURRENT_RUNNERS` machines are busy; the job starts when one finishes. Raise the limit if this happens often. |
| A job started several minutes late, logs say "Reconciliation started a runner" | Its webhook was lost and the 5-minute sweep recovered it. Occasional occurrences are expected; frequent ones mean deliveries are failing, so check GitHub's delivery log. |
| Deploy fails mentioning Analytics Engine | The dataset is normally created automatically on first use. If your account or API token cannot use Analytics Engine, delete the `analytics_engine_datasets` block; Ember works without metrics. |
| `docker: command not found` in a job | The job uses the standard image. Use a `-docker` label. |
| Job stays "Queued" although the delivery shows `202` | Check `wrangler tail` for errors. Also confirm the runner group allows the repository (organizations: **Settings → Actions → Runner groups**). |

## Local development

```sh
npm install
npm run check      # type-check and run the unit tests
```

To run the Worker on your computer, with containers started in your local
Docker:

```sh
cp .dev.vars.example .dev.vars   # then edit .dev.vars
npm run dev
```

The Worker listens on `http://localhost:8787`. GitHub cannot reach your
computer directly; to receive real webhooks, expose the port with a tunnel
such as [`cloudflared tunnel --url http://localhost:8787`](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/)
and use the tunnel's address as the webhook URL.

Other useful commands:

| Command | What it does |
| --- | --- |
| `npm run deploy` | Build the image and deploy everything. |
| `npx wrangler deploy --dry-run` | Build and validate without deploying. |
| `npx wrangler tail` | Stream live logs from the deployed Worker. |
| `npx wrangler containers list` | Show the container applications in your account. |
| `npx wrangler delete` | Remove the Worker. Also delete the GitHub App or webhook. |

## Project layout

```text
wrangler.jsonc            Cloudflare deployment configuration and settings
src/
  index.ts                Worker entry point: routes requests
  webhook.ts              Verifies and interprets GitHub webhooks
  runner.ts               Durable Object: starts and supervises one job's container
  coordinator.ts          Durable Object: concurrency limit, list of active repositories
  reconcile.ts            Scheduled sweep for queued jobs that have no runner
  egress.ts               Optional filter for the containers' outbound traffic
  github.ts               The few GitHub API calls Ember makes
  crypto.ts               Webhook signature check and GitHub App token signing
  config.ts               Reads settings; decides which jobs are Ember's
  log.ts                  Structured logs and metrics
  env.ts                  Types for settings, secrets and bindings
container/
  Dockerfile              The image each job runs in (two variants)
  entrypoint.sh           Prepares the machine and starts the runner
test/                     Unit tests (run with `npm test`)
examples/workflow.yml     A workflow to copy into your own repositories
.github/workflows/        This project's own CI and its deploy pipeline
```
