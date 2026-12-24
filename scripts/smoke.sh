#!/usr/bin/env bash
# Start the broker and the gateway from a built image and ask the gateway for
# the endpoints our patches add, so an image that cannot run is never published.
#
#   scripts/smoke.sh [image]    # default: omp-gateway:<version>
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=${1:-omp-gateway:$(cat "$root/UPSTREAM")}
name=omp-smoke-$$

finish() {
	status=$?
	if [ $status -ne 0 ]; then
		docker logs "$name-broker" 2>&1 | tail -20 >&2 || true
		docker logs "$name-gateway" 2>&1 | tail -20 >&2 || true
	fi
	docker rm --force --volumes "$name-broker" "$name-gateway" >/dev/null 2>&1 || true
	docker network rm "$name" >/dev/null 2>&1 || true
	exit $status
}
trap finish EXIT

# Print the file once the container has written it.
token() {
	for _ in $(seq 60); do
		if docker exec "$1" cat "$2" 2>/dev/null; then return; fi
		sleep 0.5
	done
	echo "$1 did not start" >&2
	return 1
}

docker network create "$name" >/dev/null
docker run --detach --name "$name-broker" --network "$name" "$image" broker >/dev/null
broker=$(token "$name-broker" /state/.omp/auth-broker.token)
docker create --name "$name-gateway" --network "$name" \
	--env "OMP_AUTH_BROKER_URL=http://$name-broker:8765" "$image" gateway >/dev/null
staged=$(mktemp -d)
mkdir "$staged/state"
printf '%s' "$broker" >"$staged/state/broker-token"
docker cp --quiet "$staged/state" "$name-gateway:/"
rm "$staged/state/broker-token" && rmdir "$staged/state" "$staged"
docker start "$name-gateway" >/dev/null
token "$name-gateway" /state/.omp/auth-gateway.token >/dev/null

docker exec "$name-gateway" bun -e '
	const authorization = `Bearer ${(await Bun.file("/state/.omp/auth-gateway.token").text()).trim()}`;
	const ask = path => fetch(`http://127.0.0.1:4000${path}`, { headers: { authorization } });
	for (let tries = 0; ; tries++) {
		if (await ask("/healthz").then(answer => answer.ok, () => false)) break;
		if (tries === 60) throw new Error("the gateway does not answer /healthz");
		await Bun.sleep(500);
	}
	for (const path of ["/v1/usage/requests", "/v1/usage/ranking"]) {
		const { status } = await ask(path);
		console.log(`${path} ${status}`);
		if (status !== 200) process.exitCode = 1;
	}
	// Loaded on the first request to a Codex model, so a start alone does not show it is broken.
	await import("@oh-my-pi/pi-ai/providers/openai-codex-responses");
'
echo "$image starts and answers"
