#!/usr/bin/env bash
#
# Container startup script: starts the GitHub Actions runner for ONE job.
#
# The Worker (src/runner.ts) starts this container with the environment
# variable ACTIONS_RUNNER_INPUT_JITCONFIG set to a "just-in-time
# configuration": a single-use blob from GitHub that contains everything the
# runner needs (its name, labels and credentials). The runner program reads
# that variable itself: any command-line option `--foo` can be supplied to it
# as the environment variable ACTIONS_RUNNER_INPUT_FOO.
#
# A JIT runner is "ephemeral": it connects to GitHub, waits for one job, runs
# it, and exits. When it exits, this container stops, and Cloudflare discards
# its disk. Every job therefore starts from a clean machine.

# Stop on errors (-e), on use of unset variables (-u), and when any command in
# a pipeline fails (-o pipefail).
set -euo pipefail

if [[ -z "${ACTIONS_RUNNER_INPUT_JITCONFIG:-}" ]]; then
	echo "ember: ACTIONS_RUNNER_INPUT_JITCONFIG is not set." >&2
	echo "ember: this image is meant to be started by the Ember Worker, which provides it." >&2
	exit 1
fi

echo "ember: starting GitHub Actions runner"

# `exec` replaces this shell with the runner instead of running it as a child
# process. That way signals from Cloudflare (such as SIGTERM before a host is
# taken down for maintenance) reach the runner directly, and the container
# exits with the runner's exit code.
exec /home/runner/run.sh
