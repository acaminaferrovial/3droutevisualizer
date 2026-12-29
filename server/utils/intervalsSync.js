import Activity from '../models/Activity.js';
import Gear from '../models/Gear.js';
import { syncSegmentsForActivity } from '../routes/segments.js';
import { computeFileHash, extractStartCoordFromGeojson, findDuplicateActivity, isDateInRange } from './deduplicator.js';
import { parseActivityFileBuffer } from './stravaImporter.js';

const INTERVALS_BASE_URL = 'https://intervals.icu/api/v1';
const INTERVALS_OAUTH_AUTHORIZE_URL = 'https://intervals.icu/oauth/authorize';
const INTERVALS_OAUTH_TOKEN_URL = 'https://intervals.icu/api/oauth/token';

export function isIntervalsOAuthEnabled() {
  return Boolean(process.env.INTERVALS_CLIENT_ID && process.env.INTERVALS_CLIENT_SECRET);
}

export function buildIntervalsOAuthAuthorizeUrl({ redirectUri, state, scope = 'ACTIVITY:READ' }) {
  const clientId = String(process.env.INTERVALS_CLIENT_ID || '').trim();
  if (!clientId) {
    throw new Error('INTERVALS_CLIENT_ID no está configurado en el servidor.');
  }
  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope,
    state
  });
  return `${INTERVALS_OAUTH_AUTHORIZE_URL}?${params.toString()}`;
}

export async function exchangeIntervalsOAuthCode(code, redirectUri) {
  const clientId = String(process.env.INTERVALS_CLIENT_ID || '').trim();
  const clientSecret = String(process.env.INTERVALS_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) {
    throw new Error('Faltan INTERVALS_CLIENT_ID o INTERVALS_CLIENT_SECRET en el servidor.');
  }

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code: String(code || '').trim(),
    redirect_uri: redirectUri
  });

  const res = await fetch(INTERVALS_OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json'
    },
    body: body.toString(),
    signal: AbortSignal.timeout(12000)
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data?.access_token) {
    throw new Error(data?.error_description || data?.error || `Error OAuth2 Intervals.icu (HTTP ${res.status})`);
  }

  return {
    accessToken: data.access_token,
    athleteId: String(data.athlete?.id || '0'),
    athleteName: data.athlete?.name || 'Atleta Intervals.icu',
    scope: data.scope || ''
  };
}

function buildBasicAuthHeader(apiKey) {
  const token = Buffer.from(`API_KEY:${String(apiKey).trim()}`).toString('base64');
  return `Basic ${token}`;
}

function buildIntervalsAuthHeader(secret, authType = 'apikey') {
  if (authType === 'oauth') {
    return `Bearer ${String(secret).trim()}`;
  }
  return buildBasicAuthHeader(secret);
}

function mapIntervalsSportToCycling(rawType = '') {
  const s = String(rawType || '').trim().toLowerCase();
  if (!s) return 'Ride';
  if (s.includes('ebike') || s.includes('e_bike') || s.includes('e-bike')) return null;
  if (s.includes('mountain') || s.includes('mtb')) return 'MountainBikeRide';
  if (s.includes('gravel')) return 'GravelRide';
  if (s.includes('virtual') || s.includes('indoor')) return 'VirtualRide';
  if (s.includes('ride') || s.includes('cycl')) return 'Ride';
  return null;
}

/**
 * Verifica la API Key de Intervals.icu consultando el perfil del atleta
 */
export async function verifyIntervalsCredentials(secret, athleteId = '0', authType = 'apikey') {
  const cleanAthlete = (athleteId || '0').trim() || '0';
  const res = await fetch(`${INTERVALS_BASE_URL}/athlete/${encodeURIComponent(cleanAthlete)}`, {
    headers: {
      Authorization: buildIntervalsAuthHeader(secret, authType),
      Accept: 'application/json'
    },
    signal: AbortSignal.timeout(10000)
  });

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      throw new Error('API Key o Athlete ID de Intervals.icu incorrectos.');
    }
    throw new Error(`Intervals.icu respondió con HTTP ${res.status}`);
  }

  const profile = await res.json();
  return {
    athleteId: profile?.id || cleanAthlete,
    name: profile?.name || 'Atleta Intervals.icu'
  };
}

/**
 * Descarga el archivo original (.fit / .gpx) de una actividad de Intervals.icu
 */
async function downloadIntervalsActivityFile(activityId, authHeader) {
  const endpoints = [
    { url: `${INTERVALS_BASE_URL}/activity/${activityId}/file`, fallbackExt: '.fit' },
    { url: `${INTERVALS_BASE_URL}/activity/${activityId}/gpx-file`, fallbackExt: '.gpx' }
  ];

  for (const ep of endpoints) {
    const res = await fetch(ep.url, {
      headers: { Authorization: authHeader },
      signal: AbortSignal.timeout(15000)
    });
    if (!res.ok) continue;

    const arrayBuf = await res.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);
    if (buffer.length < 32) continue;

    const disposition = res.headers.get('content-disposition') || '';
    const match = disposition.match(/filename="?([^";]+)"?/i);
    let fileName = match ? match[1] : `intervals_${activityId}${ep.fallbackExt}`;

    // Detectar si es GPX XML o FIT binario aunque la cabecera no traiga extensión clara
    const headStr = buffer.subarray(0, 64).toString('utf8').trimStart();
    if (headStr.startsWith('<?xml') || headStr.startsWith('<gpx')) {
      if (!fileName.toLowerCase().endsWith('.gpx')) fileName = `intervals_${activityId}.gpx`;
    } else if (buffer[0] === 0x1f && buffer[1] === 0x8b) {
      if (!fileName.toLowerCase().endsWith('.gz')) fileName = `${fileName}.gz`;
    }

    return { buffer, fileName };
  }

  throw new Error('No hay archivo GPS (.fit/.gpx) disponible en Intervals.icu para esta salida.');
}

/**
 * Sincroniza las actividades de ciclismo del usuario desde Intervals.icu
 * aplicando el motor anti-duplicados de 3 capas (0 duplicados contra Strava / Garmin).
 */
export async function syncUserIntervalsActivities(
  userId,
  secret,
  athleteId = '0',
  daysBack = 30,
  authType = 'apikey',
  dateRange = {}
) {
  const cleanAthlete = (athleteId || '0').trim() || '0';
  const authHeader = buildIntervalsAuthHeader(secret, authType);

  const newestDate = dateRange?.toDate ? new Date(`${String(dateRange.toDate).trim()}T23:59:59.999Z`) : new Date();
  const oldestDate = dateRange?.fromDate
    ? new Date(`${String(dateRange.fromDate).trim()}T00:00:00.000Z`)
    : new Date(Date.now() - Math.max(1, daysBack) * 24 * 60 * 60 * 1000);
  const oldestStr = (Number.isNaN(oldestDate.getTime()) ? new Date(Date.now() - 30 * 86400000) : oldestDate)
    .toISOString()
    .slice(0, 10);
  const newestStr = (Number.isNaN(newestDate.getTime()) ? new Date() : newestDate).toISOString().slice(0, 10);

  const listRes = await fetch(
    `${INTERVALS_BASE_URL}/athlete/${encodeURIComponent(cleanAthlete)}/activities?oldest=${oldestStr}&newest=${newestStr}`,
    {
      headers: {
        Authorization: authHeader,
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!listRes.ok) {
    throw new Error(`Error consultando actividades en Intervals.icu (HTTP ${listRes.status})`);
  }

  const rawActivities = await listRes.json();
  const list = Array.isArray(rawActivities) ? rawActivities : [];

  const userBikes = await Gear.find({ userId }).lean();
  const defaultBike = userBikes.find((b) => b.isDefault && !b.retired) || null;

  // Pre-cargar IDs ya importados de Intervals para saltar sin descargar archivos repetidos
  const existingIds = new Set(
    (
      await Activity.find({ userId, externalId: { $regex: '^intervals:' } })
        .select('externalId')
        .lean()
    ).map((a) => String(a.externalId))
  );

  const imported = [];
  const duplicates = [];
  const skippedNonCycling = [];
  const skippedOutOfRange = [];
  const errors = [];

  for (const item of list) {
    if (
      (dateRange?.fromDate || dateRange?.toDate) &&
      !isDateInRange(item.start_date_local || item.start_date, dateRange)
    ) {
      skippedOutOfRange.push({ id: item.id, name: item.name });
      continue;
    }

    const sportType = mapIntervalsSportToCycling(item.type);
    if (!sportType) {
      skippedNonCycling.push({ id: item.id, name: item.name, type: item.type });
      continue;
    }

    const extId = `intervals:${item.id}`;
    if (existingIds.has(extId)) {
      duplicates.push({
        title: item.name || extId,
        reason: 'Ya sincronizada desde Intervals.icu',
        matchedTitle: item.name || extId
      });
      continue;
    }

    // Si el resumen de Intervals no tiene distancia o GPS (ej. actividad manual sin track), la omitimos
    if (!item.distance || item.distance < 100) {
      continue;
    }

    try {
      const { buffer, fileName } = await downloadIntervalsActivityFile(item.id, authHeader);
      const fileHash = computeFileHash(buffer);

      const parsed = await parseActivityFileBuffer(buffer, fileName, {
        title: item.name || undefined,
        type: sportType,
        startDate: item.start_date_local ? new Date(item.start_date_local) : undefined
      });

      if (parsed?.skippedNonCycling) {
        skippedNonCycling.push({ id: item.id, name: item.name, type: item.type });
        continue;
      }

      const candidate = {
        ...parsed,
        userId,
        source: 'intervals',
        externalId: extId,
        fileHash,
        startCoord: parsed.startCoord || extractStartCoordFromGeojson(parsed.geojson)
      };

      const dupCheck = await findDuplicateActivity(userId, candidate);
      if (dupCheck.isDuplicate) {
        duplicates.push({
          title: candidate.title,
          reason: dupCheck.reason,
          matchedTitle: dupCheck.matchedTitle
        });
        continue;
      }

      if (item.description) candidate.description = item.description;
      if (defaultBike) {
        candidate.gearId = defaultBike._id;
        candidate.gear = defaultBike.name;
      }

      const created = await Activity.create(candidate);
      await syncSegmentsForActivity(created).catch(() => {});
      existingIds.add(extId);
      imported.push({
        _id: created._id,
        title: created.title,
        startDate: created.startDate,
        distanceKm: Number(((created.distance || 0) / 1000).toFixed(2))
      });
    } catch (err) {
      errors.push({ id: item.id, title: item.name, error: err.message });
    }
  }

  return {
    totalChecked: list.length,
    importedCount: imported.length,
    skippedDuplicatesCount: duplicates.length,
    skippedNonCyclingCount: skippedNonCycling.length,
    skippedOutOfRangeCount: skippedOutOfRange.length,
    failedCount: errors.length,
    imported: imported.slice(0, 30),
    duplicates: duplicates.slice(0, 30),
    errors: errors.slice(0, 15)
  };
}
