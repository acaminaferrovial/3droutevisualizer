import zlib from 'node:zlib';
import AdmZip from 'adm-zip';
import { parseGPX } from './gpxParser.js';
import { parseFIT } from './fitParser.js';
import { computeFileHash, extractStartCoordFromGeojson, findDuplicateActivity, isDateInRange } from './deduplicator.js';
import Activity from '../models/Activity.js';
import Gear from '../models/Gear.js';
import { syncSegmentsForActivity } from '../routes/segments.js';

/**
 * Parser CSV sencillo que respeta comillas dobles (formato exacto de activities.csv de Strava)
 */
function parseCSVLine(line) {
  const result = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function mapStravaSportToCycling(rawType = '') {
  const s = String(rawType || '').trim().toLowerCase();
  if (!s) return 'Ride';
  if (s.includes('e-bike') || s.includes('ebike')) return null; // Cero e-bike
  if (s.includes('mountain') || s.includes('mtb')) return 'MountainBikeRide';
  if (s.includes('gravel')) return 'GravelRide';
  if (s.includes('virtual') || s.includes('indoor') || s.includes('trainer')) return 'VirtualRide';
  if (s.includes('ride') || s.includes('cycl') || s.includes('bici') || s.includes('velomobile')) return 'Ride';
  return null; // Ignorar running, natación, senderismo, etc.
}

function parseStravaActivitiesCSV(csvText) {
  const mapByFilename = new Map();
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return mapByFilename;

  const headers = parseCSVLine(lines[0]).map((h) => h.toLowerCase());
  const idxId = headers.findIndex((h) => h === 'activity id');
  const idxDate = headers.findIndex((h) => h === 'activity date');
  const idxName = headers.findIndex((h) => h === 'activity name');
  const idxType = headers.findIndex((h) => h === 'activity type');
  const idxDesc = headers.findIndex((h) => h === 'activity description');
  const idxGear = headers.findIndex((h) => h === 'activity gear');
  const idxFile = headers.findIndex((h) => h === 'filename');

  for (let i = 1; i < lines.length; i++) {
    const cols = parseCSVLine(lines[i]);
    const filename = idxFile >= 0 ? cols[idxFile] : '';
    if (!filename) continue;

    const normalizedKey = filename.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase();
    const baseKey = normalizedKey.split('/').pop();

    const meta = {
      externalId: idxId >= 0 && cols[idxId] ? `strava:${cols[idxId]}` : null,
      startDate: idxDate >= 0 && cols[idxDate] ? new Date(cols[idxDate]) : null,
      title: idxName >= 0 ? cols[idxName] : '',
      rawType: idxType >= 0 ? cols[idxType] : '',
      description: idxDesc >= 0 ? cols[idxDesc] : '',
      gear: idxGear >= 0 ? cols[idxGear] : ''
    };

    mapByFilename.set(normalizedKey, meta);
    if (baseKey) mapByFilename.set(baseKey, meta);
  }

  return mapByFilename;
}

/**
 * Parsea un único buffer de archivo de actividad (.gpx, .gpx.gz, .fit, .fit.gz)
 */
export async function parseActivityFileBuffer(rawBuffer, originalName, meta = {}) {
  let nameLower = String(originalName || '').toLowerCase();
  let buffer = rawBuffer;

  if (nameLower.endsWith('.gz')) {
    buffer = zlib.gunzipSync(rawBuffer);
    nameLower = nameLower.slice(0, -3);
  }

  const baseTitle = meta.title || originalName.replace(/\.(gpx|fit|tcx)(\.gz)?$/i, '').replace(/^.*\//, '');

  if (nameLower.endsWith('.fit')) {
    return await parseFIT(buffer, {
      title: baseTitle,
      type: meta.type || undefined,
      startDate: meta.startDate && !Number.isNaN(meta.startDate.getTime()) ? meta.startDate : undefined
    });
  }

  if (nameLower.endsWith('.gpx')) {
    const parsed = parseGPX(buffer.toString('utf-8'), {
      title: baseTitle,
      type: meta.type || undefined
    });
    parsed.startCoord = extractStartCoordFromGeojson(parsed.geojson);
    return parsed;
  }

  throw new Error(`Formato no soportado (${originalName}). Usa .gpx, .fit o el .zip de exportación de Strava.`);
}

  async function processActivityImportQueue(userId, queue, dateRange = {}) {
    const userBikes = await Gear.find({ userId }).lean();
    const findGearByName = (gearName) => {
      if (!gearName) return null;
      const norm = gearName.trim().toLowerCase();
      return userBikes.find((b) => b.name.trim().toLowerCase() === norm) || null;
    };
    const defaultBike = userBikes.find((b) => b.isDefault && !b.retired) || null;

    const imported = [];
    const duplicates = [];
    const skippedNonCycling = [];
    const skippedOutOfRange = [];
    const errors = [];
    const acceptedBatchMeta = [];

    for (const item of queue) {
      try {
        let resolvedType = undefined;
        if (item.csvMeta?.rawType) {
          resolvedType = mapStravaSportToCycling(item.csvMeta.rawType);
          if (!resolvedType) {
            skippedNonCycling.push({ file: item.name, sport: item.csvMeta.rawType });
            continue;
          }
        }

        const fileHash = computeFileHash(item.buffer);
        const parsed = await parseActivityFileBuffer(item.buffer, item.name, {
          title: item.csvMeta?.title || undefined,
          type: resolvedType,
          startDate: item.csvMeta?.startDate || undefined
        });

        if (parsed?.skippedNonCycling) {
          skippedNonCycling.push({ file: item.name, sport: parsed.rawSport || 'No ciclismo' });
          continue;
        }

        const candidate = {
          ...parsed,
          userId,
          source: item.source,
          externalId: item.csvMeta?.externalId || null,
          fileHash,
          startCoord: parsed.startCoord || extractStartCoordFromGeojson(parsed.geojson)
        };

        if (!isDateInRange(candidate.startDate, dateRange)) {
          skippedOutOfRange.push({ file: item.name, startDate: candidate.startDate });
          continue;
        }

        // Motor anti-duplicados (Strava <-> Garmin <-> Manual)
        const dupCheck = await findDuplicateActivity(userId, candidate, acceptedBatchMeta);
        if (dupCheck.isDuplicate) {
          duplicates.push({
            file: item.name,
            title: candidate.title,
            reason: dupCheck.reason,
            matchedTitle: dupCheck.matchedTitle
          });
          continue;
        }

        if (item.csvMeta?.description) candidate.description = item.csvMeta.description;
        if (item.csvMeta?.gear) {
          const matchedBike = findGearByName(item.csvMeta.gear);
          if (matchedBike) {
            candidate.gearId = matchedBike._id;
            candidate.gear = matchedBike.name;
          } else {
            candidate.gear = item.csvMeta.gear;
          }
        } else if (item.source === 'garmin' && defaultBike) {
          candidate.gearId = defaultBike._id;
          candidate.gear = defaultBike.name;
        }

        const created = await Activity.create(candidate);
      await syncSegmentsForActivity(created).catch(() => {});
        acceptedBatchMeta.push({
          title: created.title,
          startDate: created.startDate,
          distance: created.distance,
          fileHash: created.fileHash,
          externalId: created.externalId,
          startCoord: created.startCoord
        });
        imported.push({
          _id: created._id,
          title: created.title,
          startDate: created.startDate,
          distanceKm: Number(((created.distance || 0) / 1000).toFixed(2)),
          source: created.source
        });
      } catch (err) {
        errors.push({ file: item.name, error: err.message });
      }
    }

    return {
      totalProcessed: queue.length,
      importedCount: imported.length,
      skippedDuplicatesCount: duplicates.length,
      skippedNonCyclingCount: skippedNonCycling.length,
      skippedOutOfRangeCount: skippedOutOfRange.length,
      failedCount: errors.length,
      imported: imported.slice(0, 50),
      duplicates: duplicates.slice(0, 50),
      errors: errors.slice(0, 20)
    };
  }

  /**
   * Importa el archivo .zip de Strava (con su activities.csv cerrado)
   * garantizando CERO duplicados mediante el motor de 3 capas.
   */
    export async function importHistoryFiles(userId, uploadedFiles = [], dateRange = {}) {
      const queue = [];
      for (const file of uploadedFiles) {
        const lowerName = (file.originalname || '').toLowerCase();
        if (!lowerName.endsWith('.zip')) {
          throw new Error('Este importador solo acepta el archivo .zip de exportación de Strava.');
        }

        const zip = new AdmZip(file.buffer);
        const entries = zip.getEntries();

        let csvMetaMap = new Map();
        const csvEntry = entries.find((e) => !e.isDirectory && e.entryName.toLowerCase().endsWith('activities.csv'));
        if (!csvEntry) {
          throw new Error('El archivo .zip no contiene el fichero activities.csv oficial de Strava.');
        }
        csvMetaMap = parseStravaActivitiesCSV(csvEntry.getData().toString('utf-8'));

        for (const entry of entries) {
          if (entry.isDirectory) continue;
          const entryLower = entry.entryName.toLowerCase();
          if (
            entryLower.endsWith('.gpx') ||
            entryLower.endsWith('.gpx.gz') ||
            entryLower.endsWith('.fit') ||
            entryLower.endsWith('.fit.gz')
          ) {
            const cleanKey = entryLower.replace(/\\/g, '/').replace(/^\.\//, '');
            const baseKey = cleanKey.split('/').pop();
            const csvMeta = csvMetaMap.get(cleanKey) || csvMetaMap.get(baseKey) || null;

            queue.push({
              buffer: entry.getData(),
              name: entry.entryName,
              source: 'strava',
              csvMeta
            });
          }
        }
      }

      return processActivityImportQueue(userId, queue, dateRange);
    }

    /**
     * Sincroniza un lote de archivos .fit / .fit.gz / .gpx leídos desde la carpeta del Garmin conectado al PC
     * garantizando CERO duplicados mediante el motor de 3 capas.
     */
      export async function importGarminFolderFiles(userId, uploadedFiles = [], dateRange = {}) {
        const queue = [];
        for (const file of uploadedFiles) {
          const lowerName = (file.originalname || '').toLowerCase();
          if (
            lowerName.endsWith('.fit') ||
            lowerName.endsWith('.fit.gz') ||
            lowerName.endsWith('.gpx') ||
            lowerName.endsWith('.gpx.gz')
          ) {
            queue.push({
              buffer: file.buffer,
              name: file.originalname,
              source: 'garmin',
              csvMeta: null
            });
          }
        }

        return processActivityImportQueue(userId, queue, dateRange);
      }
