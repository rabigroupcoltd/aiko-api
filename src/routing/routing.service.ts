import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { haversineKm, round2 } from '../common/geo.util';
import { RedisService } from '../redis/redis.service';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface RoadRoute {
  /** GeoJSON order: [lng, lat]. */
  coordinates: [number, number][];
  distanceKm: number;
  durationMins: number;
  /** `osrm`: follows real roads. `estimate`: a straight line — routing was unavailable. */
  source: 'osrm' | 'estimate';
}

/** The public OSRM demo: fine for development, not for production traffic. */
const PUBLIC_DEMO = 'https://router.project-osrm.org';

const CACHE_TTL_SECONDS = 24 * 60 * 60;
/** Failed lookups are remembered briefly so a down router isn't hammered. */
const FAILURE_TTL_SECONDS = 60;
const TIMEOUT_MS = 4000;
/** Demo server policy: at most one request per second. */
const DEMO_SPACING_MS = 1100;
const DEMO_MAX_QUEUE = 5;

/**
 * Road routes from OSRM over OpenStreetMap data. In production OSRM_URL points
 * at the server's own router (installed by .github/workflows/osrm.yml and
 * /usr/local/sbin/aiko-osrm); without it the public demo is
 * used, politely paced. Results are cached in Redis, and any failure falls
 * back to a straight line so a map is never left without a route.
 */
@Injectable()
export class RoutingService {
  private readonly logger = new Logger(RoutingService.name);
  private readonly baseUrl = (process.env.OSRM_URL || PUBLIC_DEMO).replace(/\/+$/, '');
  private readonly isPublicDemo = this.baseUrl === PUBLIC_DEMO;
  private demoQueue: Promise<unknown> = Promise.resolve();
  private demoPending = 0;
  private warnedDemo = false;

  constructor(private redis: RedisService) {}

  async route(from: LatLng, to: LatLng): Promise<RoadRoute> {
    const key = `route:v1:${fix(from.lat)},${fix(from.lng)};${fix(to.lat)},${fix(to.lng)}`;

    const cached = await this.redis.client.get(key).catch(() => null);
    if (cached === 'fail') return straightLine(from, to);
    if (cached) {
      try {
        return JSON.parse(cached) as RoadRoute;
      } catch {
        // Corrupt entry: fetch again.
      }
    }

    const fetched = await this.fetchRoute(from, to);
    if (fetched) {
      await this.redis.client.set(key, JSON.stringify(fetched), 'EX', CACHE_TTL_SECONDS).catch(() => undefined);
      return fetched;
    }

    await this.redis.client.set(key, 'fail', 'EX', FAILURE_TTL_SECONDS).catch(() => undefined);
    return straightLine(from, to);
  }

  private fetchRoute(from: LatLng, to: LatLng): Promise<RoadRoute | null> {
    if (!this.isPublicDemo) return this.request(from, to);

    if (!this.warnedDemo) {
      this.warnedDemo = true;
      this.logger.warn('OSRM_URL is not set — using the public OSRM demo server (development only)');
    }
    if (this.demoPending >= DEMO_MAX_QUEUE) return Promise.resolve(null);

    // Serialise and space out calls to respect the demo server's limit.
    this.demoPending += 1;
    const run = this.demoQueue.then(async () => {
      try {
        return await this.request(from, to);
      } finally {
        await sleep(DEMO_SPACING_MS);
        this.demoPending -= 1;
      }
    });
    this.demoQueue = run.catch(() => undefined);
    return run;
  }

  private async request(from: LatLng, to: LatLng): Promise<RoadRoute | null> {
    const url = `${this.baseUrl}/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}`;
    try {
      const { data } = await axios.get(url, {
        timeout: TIMEOUT_MS,
        params: { overview: 'full', geometries: 'geojson', alternatives: false, steps: false },
        headers: { 'User-Agent': 'aiko-backend/1.0' },
      });

      const best = data?.code === 'Ok' ? data.routes?.[0] : null;
      if (!best?.geometry?.coordinates?.length) {
        this.logger.warn(`OSRM found no route (${data?.code ?? 'no code'})`);
        return null;
      }

      // OSRM snaps to the nearest road; start and end the line at the exact
      // points so it meets the pins on the map.
      const coordinates: [number, number][] = [
        [from.lng, from.lat],
        ...(best.geometry.coordinates as [number, number][]),
        [to.lng, to.lat],
      ];

      return {
        coordinates,
        distanceKm: round2(best.distance / 1000),
        durationMins: Math.max(1, Math.round(best.duration / 60)),
        source: 'osrm',
      };
    } catch (error: any) {
      this.logger.warn(`OSRM request failed: ${error?.message}`);
      return null;
    }
  }
}

function straightLine(from: LatLng, to: LatLng): RoadRoute {
  const km = haversineKm(from.lat, from.lng, to.lat, to.lng);
  return {
    coordinates: [
      [from.lng, from.lat],
      [to.lng, to.lat],
    ],
    distanceKm: round2(km * 1.3),
    // ~25 km/h: typical town speed for a bike or keke.
    durationMins: Math.max(1, Math.round((km * 1.3 * 60) / 25)),
    source: 'estimate',
  };
}

/** ~11 m precision: nearby requests share a cache entry. */
function fix(value: number): string {
  return value.toFixed(4);
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
