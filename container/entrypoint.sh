#!/usr/bin/env bash
#
# Container startup script: prepares the machine, then starts the GitHub
# Actions runner for ONE job.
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

# ---------------------------------------------------------------------------
# 1. Trust Cloudflare's interception certificate, when there is one.
#
# This only applies when EGRESS_ALLOWED_HOSTS is set in wrangler.jsonc. In
# that mode all HTTPS traffic leaving the container passes through the Worker,
# which decides what is allowed. To read HTTPS traffic, Cloudflare presents
# certificates signed by a certificate authority (CA) created just for this
# container, and puts that CA's certificate in the file below. Programs only
# accept those certificates if the CA is added to the system's trust store.
# ---------------------------------------------------------------------------
CLOUDFLARE_CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [[ -f "$CLOUDFLARE_CA" ]]; then
	echo "ember: trusting the Cloudflare egress certificate"
	sudo cp "$CLOUDFLARE_CA" /usr/local/share/ca-certificates/cloudflare-containers-ca.crt
	sudo update-ca-certificates >/dev/null
	# Node.js (which runs JavaScript actions) and Python's `requests` carry
	# their own CA lists and ignore the system store; point them at it.
	export NODE_EXTRA_CA_CERTS="$CLOUDFLARE_CA"
	export REQUESTS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
	export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
fi

# ---------------------------------------------------------------------------
# 2. Start the Docker daemon, in the "runner-docker" image only.
#
# `dockerd` is the background service that `docker` commands talk to. It must
# run as root. It is started here, before the runner, so that Docker is ready
# by the time the job's first step runs.
# ---------------------------------------------------------------------------
if command -v dockerd >/dev/null 2>&1; then
	echo "ember: starting the Docker daemon"
	# `sudo sh -c '... &'` starts the daemon in the background as root and
	# sends its log to a file that job steps can read when debugging.
	#
	# Cloudflare Containers do not allow iptables changes, so Docker must not
	# try to set up its own network rules; with the "durable_object"
	# scheduling policy IP forwarding must be off too. Inner containers then
	# need `--network=host` (`docker run --network=host`, `docker build
	# --network=host`) to reach the network.
	# https://developers.cloudflare.com/containers/faq/
	sudo sh -c 'dockerd --iptables=false --ip6tables=false --ip-forward=false >/var/log/dockerd.log 2>&1 &'

	# Wait up to 30 seconds for the daemon to accept commands.
	for attempt in $(seq 1 150); do
		if docker version >/dev/null 2>&1; then
			break
		fi
		if [[ "$attempt" -eq 150 ]]; then
			echo "ember: the Docker daemon did not start within 30 seconds. Its log:" >&2
			sudo tail -n 40 /var/log/dockerd.log >&2 || true
			exit 1
		fi
		sleep 0.2
	done
	echo "ember: Docker is ready"
fi

echo "ember: starting the GitHub Actions runner"

# `exec` replaces this shell with the runner instead of running it as a child
# process. That way signals from Cloudflare (such as SIGTERM before a host is
# taken down for maintenance) reach the runner directly, and the container
# exits with the runner's exit code.
exec /home/runner/run.sh
