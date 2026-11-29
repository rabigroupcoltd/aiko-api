import { Injectable, Logger } from '@nestjs/common';
import axios from 'axios';
import { boundingBox, haversineKm } from '../common/geo.util';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';

export interface RemotePlace {
  placeId: string;
  name: string;
  address: string;
  latitude: number;
  longitude: number;
}

export interface PlacePrediction {
  placeId: string;
  mainText: string;
  secondaryText: string;
  description: string;
}

export interface ResolvedPlace {
  placeId: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
}

/** What a dropped map pin resolves to. */
export interface ReversePlace {
  name: string;
  address: string;
  lat: number;
  lng: number;
  placeId: string | null;
  /** `landmark`: a known place from our own cache, right next to the pin. */
  source: 'landmark' | 'google' | 'osm' | 'coordinates';
}

export interface Landmark {
  id: string;
  name: string;
  lat: number;
  lng: number;
  category: string | null;
}

/** A known landmark this close to the pin is a better name than a street address. */
const LANDMARK_SNAP_M = 60;
/** Good names (a landmark or Google) are kept a week. */
const REVERSE_CACHE_TTL_SECONDS = 7 * 24 * 60 * 60;
/**
 * OpenStreetMap names are often just "Minna" here, and are what we get when
 * Google's daily cap is hit — keep them a day so a better name can replace
 * them once the cap resets.
 */
const REVERSE_FALLBACK_TTL_SECONDS = 24 * 60 * 60;
/** Nominatim's usage policy: at most one request per second. */
const NOMINATIM_SPACING_MS = 1100;
/** Beyond this many waiting lookups, answer at once with coordinates instead of queueing. */
const NOMINATIM_MAX_PENDING = 5;
/** Landmarks change as people search; ten minutes keeps map opens off the database. */
const LANDMARKS_CACHE_TTL_SECONDS = 10 * 60;

@Injectable()
export class PlacesService {
  private readonly logger = new Logger(PlacesService.name);
  private readonly endpoint = 'https://maps.googleapis.com/maps/api/place/textsearch/json';
  private nominatimQueue: Promise<unknown> = Promise.resolve();
  private nominatimPending = 0;

  constructor(
    private prisma: PrismaService,
    private redis: RedisService,
  ) {}

  /**
   * Names a dropped map pin. Cheapest first: a landmark people already search
   * for, right next to the pin (free, and the name locals use); then Google's
   * geocoder when a key is set; then OpenStreetMap's Nominatim. Cached by
   * position (~11 m), so dragging back and forth costs nothing.
   */
  async reverse(lat: number, lng: number): Promise<ReversePlace> {
    const key = `reverse:v1:${lat.toFixed(4)},${lng.toFixed(4)}`;
    const cached = await this.redis.client.get(key).catch(() => null);
    if (cached) {
      try {
        return { ...(JSON.parse(cached) as ReversePlace), lat, lng };
      } catch {
        // fall through
      }
    }

    const found =
      (await this.nearestLandmark(lat, lng)) ??
      (await this.reverseGoogle(lat, lng)) ??
      (await this.reverseNominatim(lat, lng));

    // The pin is where the user put it — only the name comes from the lookup.
    const result: ReversePlace = found
      ? { ...found, lat, lng }
      : { name: 'Pinned location', address: `${lat.toFixed(5)}, ${lng.toFixed(5)}`, lat, lng, placeId: null, source: 'coordinates' };

    if (found) {
      const ttl = found.source === 'osm' ? REVERSE_FALLBACK_TTL_SECONDS : REVERSE_CACHE_TTL_SECONDS;
      await this.redis.client.set(key, JSON.stringify(result), 'EX', ttl).catch(() => undefined);
    }
    return result;
  }

  /**
   * The places people search for most around a point — drawn on the map as
   * landmarks. Cached per ~1 km cell for ten minutes, so opening the map
   * doesn't query the database each time.
   */
  async landmarks(lat: number, lng: number, radiusKm = 6, limit = 80): Promise<Landmark[]> {
    const key = `landmarks:v1:${lat.toFixed(2)},${lng.toFixed(2)}:${radiusKm}:${limit}`;
    const cached = await this.redis.client.get(key).catch(() => null);
    if (cached) {
      try {
        return JSON.parse(cached) as Landmark[];
      } catch {
        // fall through
      }
    }

    const box = boundingBox(lat, lng, radiusKm);
    const rows = await this.prisma.placeCache.findMany({
      where: {
        latitude: { gte: box.minLat, lte: box.maxLat },
        longitude: { gte: box.minLng, lte: box.maxLng },
      },
      orderBy: { searchCount: 'desc' },
      take: limit,
      select: { id: true, name: true, latitude: true, longitude: true, category: true },
    });
    const landmarks = rows.map((r) => ({ id: r.id, name: r.name, lat: r.latitude, lng: r.longitude, category: r.category }));
    await this.redis.client
      .set(key, JSON.stringify(landmarks), 'EX', LANDMARKS_CACHE_TTL_SECONDS)
      .catch(() => undefined);
    return landmarks;
  }

  private async nearestLandmark(lat: number, lng: number): Promise<Omit<ReversePlace, 'lat' | 'lng'> | null> {
    const box = boundingBox(lat, lng, LANDMARK_SNAP_M / 1000);
    const rows = await this.prisma.placeCache.findMany({
      where: {
        latitude: { gte: box.minLat, lte: box.maxLat },
        longitude: { gte: box.minLng, lte: box.maxLng },
      },
      take: 20,
    });

    let best: (typeof rows)[number] | null = null;
    let bestM = Infinity;
    for (const row of rows) {
      const m = haversineKm(lat, lng, row.latitude, row.longitude) * 1000;
      if (m < bestM) {
        bestM = m;
        best = row;
      }
    }
    if (!best || bestM > LANDMARK_SNAP_M) return null;
    return { name: best.name, address: best.address, placeId: best.placeId, source: 'landmark' };
  }

  private async reverseGoogle(lat: number, lng: number): Promise<Omit<ReversePlace, 'lat' | 'lng'> | null> {
    if (!this.isConfigured) return null;
    try {
      const { data } = await axios.get('https://maps.googleapis.com/maps/api/geocode/json', {
        timeout: 5000,
        params: { latlng: `${lat},${lng}`, key: process.env.GOOGLE_MAPS_API_KEY, region: process.env.GOOGLE_PLACES_REGION || 'ng' },
      });
      if (data.status !== 'OK' || !data.results?.length) {
        if (data.status !== 'ZERO_RESULTS') this.logger.warn(`Geocoding returned ${data.status}: ${data.error_message ?? ''}`);
        return null;
      }

      // Prefer the most specific result that isn't just a "plus code".
      const result = data.results.find((r: any) => !r.types?.includes('plus_code')) ?? data.results[0];
      const parts: any[] = result.address_components ?? [];
      const pick = (...types: string[]) => parts.find((c) => types.some((t) => c.types?.includes(t)))?.long_name;
      const street = [pick('street_number'), pick('route')].filter(Boolean).join(' ');
      const name =
        pick('point_of_interest', 'establishment', 'premise') ||
        street ||
        pick('neighborhood', 'sublocality', 'locality');

      return {
        name: name || result.formatted_address.split(',')[0],
        address: result.formatted_address,
        placeId: result.place_id ?? null,
        source: 'google',
      };
    } catch (error: any) {
      this.logger.warn(`Geocoding failed: ${error?.message}`);
      return null;
    }
  }

  private reverseNominatim(lat: number, lng: number): Promise<Omit<ReversePlace, 'lat' | 'lng'> | null> {
    // Serialised and spaced out to respect the public server's policy. A long
    // queue would make the app wait; past the limit, answer at once instead.
    if (this.nominatimPending >= NOMINATIM_MAX_PENDING) return Promise.resolve(null);
    this.nominatimPending += 1;
    const run = this.nominatimQueue.then(async () => {
      try {
        const { data } = await axios.get('https://nominatim.openstreetmap.org/reverse', {
          timeout: 5000,
          params: { lat, lon: lng, format: 'jsonv2', zoom: 18, addressdetails: 1 },
          headers: { 'User-Agent': 'aiko-backend/1.0 (delivery app, Minna)', 'Accept-Language': 'en' },
        });
        if (!data || data.error) return null;
        const a = data.address ?? {};
        const area = a.suburb ?? a.neighbourhood ?? a.quarter ?? a.village;
        const street = [a.house_number, a.road].filter(Boolean).join(' ');
        const name = data.name || street || area || a.town || a.city;
        if (!name) return null;
        const address = [street && street !== name ? street : null, area, a.city ?? a.town, a.state]
          .filter(Boolean)
          .join(', ');
        return { name, address: address || data.display_name, placeId: null, source: 'osm' as const };
      } catch (error: any) {
        this.logger.warn(`Nominatim failed: ${error?.message}`);
        return null;
      } finally {
        await new Promise((resolve) => setTimeout(resolve, NOMINATIM_SPACING_MS));
        this.nominatimPending -= 1;
      }
    });
    this.nominatimQueue = run.catch(() => undefined);
    return run;
  }

  get isConfigured(): boolean {
    return Boolean(process.env.GOOGLE_MAPS_API_KEY);
  }

  async search(
    query: string,
    bias?: { lat?: number; lng?: number; radiusMeters?: number },
  ): Promise<RemotePlace[]> {
    if (!this.isConfigured) {
      this.logger.warn('GOOGLE_MAPS_API_KEY is not set — remote place lookup disabled');
      return [];
    }

    try {
      const { data } = await axios.get(this.endpoint, {
        timeout: 5000,
        params: {
          query,
          key: process.env.GOOGLE_MAPS_API_KEY,
          region: process.env.GOOGLE_PLACES_REGION || 'ng',
          ...(bias?.lat != null && bias?.lng != null
            ? { location: `${bias.lat},${bias.lng}`, radius: bias.radiusMeters ?? 50_000 }
            : {}),
        },
      });

      if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
        this.logger.warn(`Places API returned ${data.status}: ${data.error_message ?? ''}`);
        return [];
      }

      return (data.results || []).map((result: any) => ({
        placeId: result.place_id,
        name: result.name,
        address: result.formatted_address,
        latitude: result.geometry?.location?.lat,
        longitude: result.geometry?.location?.lng,
      }));
    } catch (error: any) {
      this.logger.error(`Places lookup failed: ${error?.message}`);
      return [];
    }
  }

  /**
   * Type-ahead suggestions, same shape the mobile app builds from Google
   * directly. Exists for the web app: browsers cannot call the Places web
   * service themselves (no CORS), and the key stays on the server.
   */
  async autocomplete(input: string, sessionToken?: string, bias?: { lat?: number; lng?: number }): Promise<PlacePrediction[]> {
    if (!this.isConfigured || !input.trim()) return [];

    const { data } = await axios.get('https://maps.googleapis.com/maps/api/place/autocomplete/json', {
      timeout: 8000,
      params: {
        input,
        key: process.env.GOOGLE_MAPS_API_KEY,
        components: `country:${process.env.GOOGLE_PLACES_REGION || 'ng'}`,
        ...(sessionToken ? { sessiontoken: sessionToken } : {}),
        ...(bias?.lat != null && bias?.lng != null ? { location: `${bias.lat},${bias.lng}`, radius: 50_000 } : {}),
      },
    });

    if (data.status !== 'OK' && data.status !== 'ZERO_RESULTS') {
      throw new Error(`Places autocomplete returned ${data.status}: ${data.error_message ?? ''}`);
    }

    return (data.predictions ?? []).map((p: any) => ({
      placeId: p.place_id,
      mainText: p.structured_formatting?.main_text ?? p.description,
      secondaryText: p.structured_formatting?.secondary_text ?? '',
      description: p.description,
    }));
  }

  async details(placeId: string, sessionToken?: string): Promise<ResolvedPlace | null> {
    if (!this.isConfigured) return null;

    const { data } = await axios.get('https://maps.googleapis.com/maps/api/place/details/json', {
      timeout: 8000,
      params: {
        place_id: placeId,
        key: process.env.GOOGLE_MAPS_API_KEY,
        fields: 'place_id,name,formatted_address,geometry/location',
        ...(sessionToken ? { sessiontoken: sessionToken } : {}),
      },
    });

    if (data.status === 'NOT_FOUND' || data.status === 'INVALID_REQUEST') return null;
    if (data.status !== 'OK') {
      throw new Error(`Place details returned ${data.status}: ${data.error_message ?? ''}`);
    }

    const r = data.result;
    return {
      placeId: r.place_id,
      name: r.name,
      address: r.formatted_address,
      lat: r.geometry.location.lat,
      lng: r.geometry.location.lng,
    };
  }
}
