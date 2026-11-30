# syntax=docker/dockerfile:1
#
# The image every CI job runs in.
#
# `wrangler deploy` builds this file with your local Docker and uploads the
# result to Cloudflare's registry. One container is started from it per job.
#
# It is built twice (see `containers[].images` in wrangler.jsonc):
#   - "runner":        WITH_DOCKER=false. Used by `runs-on: ember`.
#   - "runner-docker": WITH_DOCKER=true.  Used by `runs-on: ember-docker`.
#                      Adds a Docker daemon for jobs that need one.
# Both share every layer up to the Docker step, so the second build is fast.
#
# Cloudflare Containers run linux/amd64 images only. Wrangler passes
# `--platform linux/amd64` for you, so this also builds correctly on Apple
# Silicon Macs (through emulation, which is slower).
#
# The `@sha256:...` suffix on each FROM line pins the exact image contents. A
# tag can be moved to point at different contents; a digest cannot, so a build
# today and a build next month start from the same bytes. Dependabot
# (.github/dependabot.yml) updates tags and digests together.

# ---------------------------------------------------------------------------
# Stage 1: GitHub's official runner image, used only as the SOURCE of the
# runner program. Nothing else from it ends up in the final image.
#
# Why not use it directly? It bundles a Docker client and Kubernetes hooks
# (about 350 MB) that are dead weight here, and image size is the main factor
# in how quickly a job's machine starts. Copying just the runner into a clean
# Ubuntu image keeps the result small while still letting Dependabot bump the
# runner version by updating this line.
#
# The tag is the runner version. Keep it current: GitHub refuses to hand jobs
# to runners that are too many versions behind.
# Releases: https://github.com/actions/runner/releases
# ---------------------------------------------------------------------------
FROM ghcr.io/actions/actions-runner:2.338.2@sha256:6d0b2d80d80f143f77dcb676e50920100bbb547e39e883454d57f45ab8c31300 AS upstream

# ---------------------------------------------------------------------------
# Stage 2: the image that is actually shipped.
# ---------------------------------------------------------------------------
FROM ubuntu:24.04@sha256:562111b88caa79c71391c0c4d3c2114a7d5c35915c20561fd893cb1e07929e6b

# Build-time switch, set per image in wrangler.jsonc. "true" installs Docker.
ARG WITH_DOCKER=false

# Environment variables present in every job.
# - DEBIAN_FRONTEND stops apt from asking interactive questions.
# - RUNNER_MANUALLY_TRAP_SIG makes the runner's start script forward
#   termination signals to the runner, so it can shut down cleanly.
# - ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT sends the runner's own diagnostic log
#   to the container's output, where Workers Logs picks it up. Set it to 0 to
#   reduce log volume.
# - ImageOS is read by setup-* actions to pick the right downloads.
ENV DEBIAN_FRONTEND=noninteractive \
    RUNNER_MANUALLY_TRAP_SIG=1 \
    ACTIONS_RUNNER_PRINT_LOG_TO_STDOUT=1 \
    ImageOS=ubuntu24

# Tools that workflows commonly assume are present.
#
# - `--no-install-recommends` skips optional extras to keep the image small.
# - Removing /var/lib/apt/lists in the same RUN step keeps the package index
#   out of the image layer.
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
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
        # Everyday command-line tools.
        curl \
        jq \
        wget \
        # Git, plus Large File Storage for `actions/checkout` with `lfs: true`.
        git \
        git-lfs \
        # SSH client, for git-over-SSH and deploy steps.
        openssh-client \
        # Python, used by many build scripts.
        python3 \
        python3-pip \
        python3-venv \
        # Lets job steps run commands as root.
        sudo \
        # Small init process; see ENTRYPOINT below.
        tini \
    && rm -rf /var/lib/apt/lists/*

# Create the unprivileged "runner" user that jobs run as, mirroring GitHub's
# own image: user ID 1001, member of a "docker" group (ID 123), and allowed
# to use `sudo` without a password. The base image ships a default "ubuntu"
# user that is not needed.
RUN userdel --remove ubuntu \
    && groupadd --gid 123 docker \
    && useradd --uid 1001 --create-home --shell /bin/bash --groups sudo,docker runner \
    && echo "%sudo ALL=(ALL:ALL) NOPASSWD:ALL" > /etc/sudoers.d/runner \
    && chmod 0440 /etc/sudoers.d/runner

# Copy the runner program from stage 1: `bin` is the runner itself and
# `externals` holds the Node.js versions it uses to run JavaScript actions.
COPY --from=upstream --chown=runner:docker /home/runner/bin /home/runner/bin
COPY --from=upstream --chown=runner:docker /home/runner/externals /home/runner/externals
COPY --from=upstream --chown=runner:docker \
    /home/runner/run.sh /home/runner/run-helper.sh.template /home/runner/config.sh \
    /home/runner/env.sh /home/runner/safe_sleep.sh /home/runner/

# The runner is a .NET program. This script, shipped with the runner, installs
# the system libraries .NET needs (ICU, OpenSSL, Kerberos, zlib).
RUN apt-get update \
    && /home/runner/bin/installdependencies.sh \
    && rm -rf /var/lib/apt/lists/*

# Optional: the Docker engine, for the "runner-docker" image only.
#
# Installs Ubuntu's own Docker packages: the daemon (`docker.io`), the
# `docker buildx` and `docker compose` plugins. The daemon is started by
# entrypoint.sh, not here: nothing can run in the background at build time.
RUN if [ "$WITH_DOCKER" = "true" ]; then \
        apt-get update \
        && apt-get install -y --no-install-recommends \
            docker.io \
            docker-buildx \
            docker-compose-v2 \
            iptables \
        && rm -rf /var/lib/apt/lists/*; \
    fi

# Docker stores images and containers in /var/lib/docker using a layered
# ("overlay") filesystem, which cannot sit on top of another layered
# filesystem such as a container's own root disk. Declaring the directory a
# volume gives it plain storage instead. This is what the official
# `docker:dind` image does. It is harmless in the image without Docker.
VOLUME /var/lib/docker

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
