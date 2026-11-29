#!/usr/bin/env bash
# Builds Aiko's road-routing data (OSRM) — runs on a GitHub Actions runner,
# not on the server, so the server never needs the RAM the build takes.
#
#   OSRM_IMAGE=ghcr.io/project-osrm/osrm-backend:v5.27.1 bash deploy/osrm-build.sh osrm-data.tgz
#
# 1. Downloads Nigeria's OpenStreetMap data (Geofabrik) and keeps only the
#    service area (OSRM_BBOX: Niger State + the FCT by default).
# 2. Builds the routing graph with OSRM's car profile (closest to bikes and
#    keke on town roads) and checks it answers a route across Minna.
# 3. Packs the result, plus the exact image tag it was built with (data and
#    router versions must match), into one tarball for the server.
#
# Map data © OpenStreetMap contributors (ODbL).
set -euo pipefail

OSRM_IMAGE="${OSRM_IMAGE:?set OSRM_IMAGE to the osrm-backend image tag}"
OSRM_BBOX="${OSRM_BBOX:-3.0,8.0,7.8,11.8}"
SOURCE_URL="${OSRM_SOURCE_URL:-https://download.geofabrik.de/africa/nigeria-latest.osm.pbf}"
OUT="$(realpath -m "${1:-osrm-data.tgz}")"
# Kpakungu → Bosso: must route, or the data is no good.
TEST_ROUTE="6.5444,9.5836;6.5232,9.6421"

log() { printf '\n==> %s\n' "$*"; }

WORK="$(mktemp -d)"
SMOKE="osrm-smoke-$$"
cleanup() {
  docker rm -f "$SMOKE" >/dev/null 2>&1 || true
  sudo rm -rf "$WORK"
}
trap cleanup EXIT

if ! command -v osmium >/dev/null 2>&1; then
  log "Installing osmium"
  sudo apt-get update -y >/dev/null
  sudo apt-get install -y osmium-tool >/dev/null
fi

log "Downloading map data"
curl -fL --retry 3 -o "$WORK/source.osm.pbf" "$SOURCE_URL"

log "Cutting it to the service area ($OSRM_BBOX)"
osmium extract --overwrite -b "$OSRM_BBOX" "$WORK/source.osm.pbf" -o "$WORK/region.osm.pbf"
rm -f "$WORK/source.osm.pbf"

log "Building the routing graph with $OSRM_IMAGE"
docker pull -q "$OSRM_IMAGE"
docker run --rm -v "$WORK:/data" "$OSRM_IMAGE" osrm-extract -p /opt/car.lua /data/region.osm.pbf
docker run --rm -v "$WORK:/data" "$OSRM_IMAGE" osrm-partition /data/region.osrm
docker run --rm -v "$WORK:/data" "$OSRM_IMAGE" osrm-customize /data/region.osrm

log "Checking it routes across Minna"
docker run -d --name "$SMOKE" -p 127.0.0.1:5055:5000 -v "$WORK:/data" "$OSRM_IMAGE" \
  osrm-routed --algorithm mld /data/region.osrm >/dev/null
ok=false
for _ in $(seq 1 30); do
  if curl -fs --max-time 5 "http://127.0.0.1:5055/route/v1/driving/${TEST_ROUTE}?overview=false" | grep -q '"code":"Ok"'; then
    ok=true
    break
  fi
  sleep 2
done
docker rm -f "$SMOKE" >/dev/null
$ok || { echo "The built data does not answer a route across Minna" >&2; exit 1; }

log "Packing"
rm -f "$WORK/region.osm.pbf"
printf '%s\n' "$OSRM_IMAGE" > "$WORK/osrm-image.txt"
(cd "$WORK" && tar -czf "$OUT" region.osrm* osrm-image.txt)
ls -lh "$OUT"
