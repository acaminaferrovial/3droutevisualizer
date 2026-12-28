import crypto from 'node:crypto';
import * as turf from '@turf/turf';
import Activity from '../models/Activity.js';

export function computeFileHash(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

export function extractStartCoordFromGeojson(geojson) {
  const feat = geojson?.features?.find(
    (f) => f.geometry?.type === 'LineString' || f.geometry?.type === 'MultiLineString'
  );
  if (!feat) return null;
  const coords =
    feat.geometry.type === 'MultiLineString' ? feat.geometry.coordinates?.[0] : feat.geometry.coordinates;
  if (!Array.isArray(coords) || coords.length === 0) return null;
  const first = coords[0];
  if (!Array.isArray(first) || first.length < 2) return null;
  const lng = Number(first[0]);
  const lat = Number(first[1]);
  return Number.isFinite(lng) && Number.isFinite(lat) ? [lng, lat] : null;
}

function isSpatioTemporalMatch(candidate, existing) {
  const candTime = candidate.startDate ? new Date(candidate.startDate).getTime() : NaN;
  const exTime = existing.startDate ? new Date(existing.startDate).getTime() : NaN;
  if (!Number.isFinite(candTime) || !Number.isFinite(exTime)) return false;

  // Ventana temporal: ±20 minutos (cubre diferencias de auto-pause / reloj entre Strava y Garmin)
  const timeDiffMs = Math.abs(candTime - exTime);
  if (timeDiffMs > 20 * 60 * 1000) return false;

  // Tolerancia de distancia: ±8% o mínimo ±450 metros
  const candDist = Number(candidate.distance) || 0;
  const exDist = Number(existing.distance) || 0;
  const maxDistDiff = Math.max(450, Math.max(candDist, exDist) * 0.08);
  if (Math.abs(candDist - exDist) > maxDistDiff) return false;

  // Si ambos tienen coordenada GPS de salida, comprobar que empiezan a menos de 1.5 km
  const candStart = candidate.startCoord || extractStartCoordFromGeojson(candidate.geojson);
  const exStart = existing.startCoord || extractStartCoordFromGeojson(existing.geojson);
  if (candStart && exStart) {
    const startGapKm = turf.distance(turf.point(candStart), turf.point(exStart), { units: 'kilometers' });
    if (startGapKm > 1.5) return false;
  }

  return true;
}

/**
 * Motor anti-duplicados de 3 capas para evitar cualquier ruta repetida entre Strava y Garmin:
 * 1. Hash SHA-256 exacto del archivo
 * 2. externalId (ej: Strava Activity ID)
 * 3. Huella espacio-temporal (misma fecha/hora ±20 min + distancia ±8% + inicio GPS < 1.5 km)
 */
export async function findDuplicateActivity(userId, candidate, inMemoryBatch = []) {
  // 1. Comprobar contra actividades ya aceptadas en el mismo lote de importación
  for (const item of inMemoryBatch) {
    if (candidate.fileHash && item.fileHash && candidate.fileHash === item.fileHash) {
      return { isDuplicate: true, reason: 'Archivo idéntico en el lote', matchedTitle: item.title };
    }
    if (candidate.externalId && item.externalId && String(candidate.externalId) === String(item.externalId)) {
      return { isDuplicate: true, reason: 'ID externo repetido en el lote', matchedTitle: item.title };
    }
    if (isSpatioTemporalMatch(candidate, item)) {
      return { isDuplicate: true, reason: 'Misma fecha, distancia y salida en el lote', matchedTitle: item.title };
    }
  }

  // 2. Comprobar por fileHash o externalId en MongoDB (solo del propio usuario)
  const exactOr = [];
  if (candidate.fileHash) exactOr.push({ fileHash: candidate.fileHash });
  if (candidate.externalId) exactOr.push({ externalId: String(candidate.externalId) });

  if (exactOr.length > 0) {
    const exactMatch = await Activity.findOne({ userId, $or: exactOr })
      .select('title startDate distance source')
      .lean();
    if (exactMatch) {
      return {
        isDuplicate: true,
        reason: 'Archivo o ID ya importado anteriormente',
        matchedTitle: exactMatch.title,
        matchedDate: exactMatch.startDate
      };
    }
  }

  // 3. Comprobar huella espacio-temporal en MongoDB (detecta Strava <-> Garmin aunque cambie archivo y título)
  if (candidate.startDate) {
    const tMs = new Date(candidate.startDate).getTime();
    if (Number.isFinite(tMs)) {
      const windowStart = new Date(tMs - 20 * 60 * 1000);
      const windowEnd = new Date(tMs + 20 * 60 * 1000);

      const nearby = await Activity.find({
        userId,
        startDate: { $gte: windowStart, $lte: windowEnd }
      })
        .select('title startDate distance startCoord bounds geojson.features.geometry.type')
        .lean();

      for (const existing of nearby) {
        // Fallback de startCoord usando el centro de bounds si la actividad antigua no tenía startCoord
        const existingWithCoord = {
          ...existing,
          startCoord:
            existing.startCoord ||
            (existing.bounds && typeof existing.bounds.minLng === 'number'
              ? [existing.bounds.minLng, existing.bounds.minLat]
              : null)
        };
        if (isSpatioTemporalMatch(candidate, existingWithCoord)) {
          return {
            isDuplicate: true,
            reason: 'Ya existe esta salida (Strava/Garmin)',
            matchedTitle: existing.title,
            matchedDate: existing.startDate
          };
        }
      }
    }
  }

  return { isDuplicate: false };
}

/**
 * Comprueba si una fecha (YYYY-MM-DD o Date) cae dentro del rango opcional { fromDate, toDate }.
 */
export function isDateInRange(dateValue, { fromDate, toDate } = {}) {
  const hasFrom = Boolean(fromDate && String(fromDate).trim());
  const hasTo = Boolean(toDate && String(toDate).trim());
  if (!hasFrom && !hasTo) return true;

  if (!dateValue) return false;
  const dt = new Date(dateValue);
  if (Number.isNaN(dt.getTime())) return false;

  const ts = dt.getTime();
  if (hasFrom) {
    const fromMs = new Date(`${String(fromDate).trim()}T00:00:00.000Z`).getTime();
    if (Number.isFinite(fromMs) && ts < fromMs) return false;
  }
  if (hasTo) {
    const toMs = new Date(`${String(toDate).trim()}T23:59:59.999Z`).getTime();
    if (Number.isFinite(toMs) && ts > toMs) return false;
  }
  return true;
}
