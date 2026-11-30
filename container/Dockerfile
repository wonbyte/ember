# syntax=docker/dockerfile:1
#
# The image every CI job runs in.
#
# `wrangler deploy` builds this file with your local Docker and uploads the
# result to Cloudflare's registry. One container is started from it per job.
#
# Cloudflare Containers run linux/amd64 images only. Wrangler passes
# `--platform linux/amd64` for you, so this also builds correctly on Apple
# Silicon Macs (through emulation, which is slower).

# ---------------------------------------------------------------------------
# Base image: GitHub's official runner image.
#
# It is Ubuntu 24.04 with the GitHub Actions runner program installed in
# /home/runner, a non-root user called "runner" that may use `sudo` without a
# password, and git, curl and jq. It is deliberately minimal: it does NOT
# include the hundreds of tools found on GitHub-hosted `ubuntu-latest`
# machines. Add what your jobs need below.
#
# The tag is the runner version. Keep it current: GitHub refuses to hand jobs
# to runners that are too many versions behind. Dependabot
# (.github/dependabot.yml) opens a pull request when a new version is out.
#
# The `@sha256:...` part pins the exact image contents. A tag can be moved to
# point at different contents; a digest cannot, so a build today and a build
# next month are guaranteed to start from the same bytes. Dependabot updates
# the tag and the digest together.
# Releases: https://github.com/actions/runner/releases
# ---------------------------------------------------------------------------
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300

# Installing packages requires root; we switch back to "runner" at the end.
USER root

# Common build tools that many workflows assume are present.
#
# - `--no-install-recommends` skips optional extras to keep the image small.
# - Removing /var/lib/apt/lists in the same RUN step keeps the package index
#   out of the image layer.
# - DEBIAN_FRONTEND=noninteractive stops apt from asking questions.
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        # C/C++ compiler and make; needed to build native add-ons.
        build-essential \
        # TLS root certificates, for HTTPS downloads.
        ca-certificates \
        # Archive tools used by actions such as actions/cache and setup-*.
        bzip2 \
        gzip \
        tar \
        unzip \
        xz-utils \
        zip \
        zstd \
        # Git Large File Storage, for `actions/checkout` with `lfs: true`.
        git-lfs \
        # SSH client, for git-over-SSH and deploy steps.
        openssh-client \
        # Python, used by many build scripts.
        python3 \
        python3-pip \
        python3-venv \
        # Small init process; see ENTRYPOINT below.
        tini \
        wget \
    && rm -rf /var/lib/apt/lists/*

# Copy the startup script into the image and make it executable.
COPY --chmod=0755 entrypoint.sh /usr/local/bin/entrypoint.sh

# Run jobs as the unprivileged "runner" user, as GitHub's own image does.
# (Steps can still use `sudo`.)
USER runner
WORKDIR /home/runner

# `tini` runs as process 1 and starts our script. A normal program is not
# written to be process 1: it would not forward signals such as SIGTERM
# properly or clean up orphaned child processes ("zombies"). tini does both.
# `--` separates tini's own options from the command it should run.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]
