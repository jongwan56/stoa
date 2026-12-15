#!/usr/bin/env bash
# Exercise a patch round trip on one disposable volume before publishing the image index.
set -euo pipefail
previous=$1
candidate=$2
volume=$(docker volume create)
container=
cleanup() {
  if [[ -n $container ]]; then docker rm -f "$container"; fi
  docker volume rm "$volume"
}
trap cleanup EXIT
for image in "$previous" "$candidate" "$previous"; do
  container=$(docker run -d --network none -v "$volume:/var/lib/stoa" \
    -e STOA_PUBLIC_URL=https://stoa.example.org "$image")
  for _ in {1..30}; do
    if docker exec "$container" stoa-server healthcheck --address 127.0.0.1:8080 2>/dev/null; then
      break
    fi
    sleep 1
  done
  docker exec "$container" stoa-server healthcheck --address 127.0.0.1:8080
  docker exec "$container" test -s /var/lib/stoa/stoa.db
  docker stop "$container"
  docker rm "$container"
  container=
done
