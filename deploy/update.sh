#!/bin/bash
# Update the board to the newest image GitHub built from main, when nobody has it open.
# It first checks that the new version can open these boards, and backs up data/. If the new
# version doesn't start, the old one is put back. --now doesn't wait for people to leave.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")/.."
umask 077  # the backups hold private notes

IMAGE=${BOARD_IMAGE:-ghcr.io/k5cents/evidence-board:main}
BACKUPS=${BOARD_BACKUPS:-$HOME/backups}
KEEP=10
NAME=evidence-board

exec 9< deploy/update.sh
flock -n 9 || { echo "Another update is running."; exit 0; }

# Pages open now: connections to the board's port (8780 is 224C), but not its own health check.
connections() {
    docker exec "$NAME" python -c '
count = 0
for table in ("tcp", "tcp6"):
    try:
        rows = open("/proc/net/" + table).readlines()[1:]
    except FileNotFoundError:
        continue
    for row in rows:
        _, here, there, state = row.split()[:4]
        count += state == "01" and here.endswith(":224C") and not there.startswith("0100007F")
print(count)'
}

# Whether the board is up, and running this image.
healthy() {
    for _ in {1..30}; do
        if [ "$(docker inspect -f '{{.Image}}' "$NAME" 2>/dev/null)" = "$1" ] && docker exec "$NAME" python -c \
            'import urllib.request; urllib.request.urlopen("http://127.0.0.1:8780/healthz", timeout=4)' 2>/dev/null
        then return 0; fi
        sleep 2
    done
    return 1
}

if [ "$(docker inspect -f '{{.State.Running}}' "$NAME" 2>/dev/null)" != true ]; then
    echo "The board isn't running, so it was left alone."
    exit 0
fi

docker pull -q "$IMAGE" >/dev/null
old=$(docker inspect -f '{{.Image}}' "$NAME")
new=$(docker image inspect -f '{{.Id}}' "$IMAGE")
[ "$new" != "$old" ] || exit 0
version=$(docker image inspect -f '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$IMAGE")

if [ "$new" = "$(docker image inspect -f '{{.Id}}' "$NAME:failed" 2>/dev/null)" ]; then
    echo "The newest version, $version, was turned down before. Waiting for the next one." >&2
    exit 1  # so it goes on showing as failed
fi

if [ "${1:-}" != --now ]; then
    open=$(connections)
    if [ "$open" != 0 ]; then
        echo "Version $version is ready, but the board is in use ($open connections)."
        exit 0
    fi
fi

# Its errors can hold a board's key or its words, so they aren't logged.
opened=0
# shellcheck disable=SC2016
docker run --rm --network none --read-only --cap-drop ALL -v "$PWD/data:/data:ro" "$IMAGE" sh -c '
    for f in /data/*.json; do
        [ -e "$f" ] || continue
        python board.py export -- "$(basename "$f" .json)" || exit 1
    done' >/dev/null 2>&1 || opened=$?
if [ "$opened" = 125 ]; then
    echo "Docker couldn't try version $version. It will be tried again." >&2
    exit 1
elif [ "$opened" != 0 ]; then
    docker tag "$IMAGE" "$NAME:failed"
    echo "Version $version can't open these boards, so it wasn't installed." >&2
    exit 1
fi

mkdir -p "$BACKUPS"
backup="$BACKUPS/evidence-board-$(date +%Y-%m-%d-%H%M%S)-update.tar"
if ! docker run --rm --network none -v "$PWD/data:/data:ro" "$old" tar -C / -cf - data > "$backup.part"; then
    rm -f "$backup.part"
    echo "The backup failed, so nothing was updated." >&2
    exit 1
fi
mv "$backup.part" "$backup"
find "$BACKUPS" -maxdepth 1 -name 'evidence-board-*-update.tar' | sort -r | tail -n +$((KEEP + 1)) | xargs -r -d '\n' rm --

docker tag "$old" "$NAME:previous"
docker tag "$IMAGE" "$NAME:local"
if docker compose up -d --no-build && healthy "$new"; then
    echo "Updated to version $version."
    # Older images of the board that no longer have a name.
    docker image prune -f --filter label=org.opencontainers.image.source=https://github.com/k5cents/evidence-board >/dev/null
    exit 0
fi

# The boards aren't put back: someone may have written on them since.
docker tag "$IMAGE" "$NAME:failed"
docker tag "$old" "$NAME:local"
if docker compose up -d --no-build --force-recreate && healthy "$old"; then
    echo "Version $version didn't start, so the one before is back." >&2
else
    echo "Version $version didn't start, and neither did the one before. The board is down." >&2
fi
exit 1
