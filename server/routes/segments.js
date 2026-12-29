import express from 'express';
import * as turf from '@turf/turf';
import Segment from '../models/Segment.js';
import Activity from '../models/Activity.js';
import { requireAuth } from '../middleware/auth.js';
import { SECURITY_CONFIG, buildOwnershipFilter } from '../config/security.js';

const router = express.Router();

router.use(requireAuth);

/**
 * Clasifica la categoría de un puerto/segmento según distancia y pendiente media (estilo ciclismo)
 */
export function classifyClimbCategory(distanceMeters, avgGrade) {
  const score = (distanceMeters / 1000) * Math.max(0, avgGrade) * Math.max(0, avgGrade);
  if (avgGrade < 2.5 || distanceMeters < 300) return 'Llano / Sprint';
  if (score >= 600) return 'HC';
  if (score >= 300) return '1ª Cat';
  if (score >= 150) return '2ª Cat';
  if (score >= 70) return '3ª Cat';
  if (score >= 25) return '4ª Cat';
  return 'Repecho';
}

/**
 * Comprueba si una actividad pasa por las coordenadas de inicio -> medio -> fin de un segmento
 * en el sentido correcto y con longitud coherente, calculando tiempo y velocidad desde los parciales reales.
 */
export function matchActivityToSegment(activity, startCoord, endCoord, segDistanceMeters, segCoordinates = null) {
  const feature = activity?.geojson?.features?.find(
    (f) => f.geometry?.type === 'LineString' || f.geometry?.type === 'MultiLineString'
  );
  if (!feature) return null;

  const coords =
    feature.geometry.type === 'MultiLineString' ? feature.geometry.coordinates.flat() : feature.geometry.coordinates;
  if (!coords || coords.length < 2) return null;

  // Distancia acumulada real en metros a lo largo del track
  const cumDist = new Float64Array(coords.length);
  for (let i = 1; i < coords.length; i++) {
    const step = turf.distance(
      turf.point([coords[i - 1][0], coords[i - 1][1]]),
      turf.point([coords[i][0], coords[i][1]]),
      { units: 'meters' }
    );
    cumDist[i] = cumDist[i - 1] + (Number.isFinite(step) ? step : 0);
  }

  const startPt = turf.point([startCoord[0], startCoord[1]]);
  const endPt = turf.point([endCoord[0], endCoord[1]]);
  const midCoord =
    Array.isArray(segCoordinates) && segCoordinates.length >= 3
      ? segCoordinates[Math.floor(segCoordinates.length / 2)]
      : null;
  const midPt = midCoord ? turf.point([midCoord[0], midCoord[1]]) : null;

  // Encontrar todos los pasos cercanos al inicio (mínimos locales <= 160m)
  const startPasses = [];
  let inStartZone = false;
  let curMinDist = Infinity;
  let curMinIdx = -1;
  for (let i = 0; i < coords.length; i++) {
    const d = turf.distance(startPt, turf.point([coords[i][0], coords[i][1]]), { units: 'meters' });
    if (d <= 160) {
      inStartZone = true;
      if (d < curMinDist) {
        curMinDist = d;
        curMinIdx = i;
      }
    } else if (inStartZone) {
      startPasses.push({ idx: curMinIdx, dist: curMinDist });
      inStartZone = false;
      curMinDist = Infinity;
      curMinIdx = -1;
    }
  }
  if (inStartZone && curMinIdx !== -1) startPasses.push({ idx: curMinIdx, dist: curMinDist });

  if (startPasses.length === 0) return null;

  // Encontrar todos los pasos cercanos al final (mínimos locales <= 160m)
  const endPasses = [];
  let inEndZone = false;
  curMinDist = Infinity;
  curMinIdx = -1;
  for (let i = 0; i < coords.length; i++) {
    const d = turf.distance(endPt, turf.point([coords[i][0], coords[i][1]]), { units: 'meters' });
    if (d <= 160) {
      inEndZone = true;
      if (d < curMinDist) {
        curMinDist = d;
        curMinIdx = i;
      }
    } else if (inEndZone) {
      endPasses.push({ idx: curMinIdx, dist: curMinDist });
      inEndZone = false;
      curMinDist = Infinity;
      curMinIdx = -1;
    }
  }
  if (inEndZone && curMinIdx !== -1) endPasses.push({ idx: curMinIdx, dist: curMinDist });

  if (endPasses.length === 0) return null;

  const minExpectedDist = segDistanceMeters * 0.7;
  const maxExpectedDist = Math.max(segDistanceMeters * 1.35, segDistanceMeters + 250);

  let bestPair = null;
  let bestScore = Infinity;

  for (const sp of startPasses) {
    for (const ep of endPasses) {
      if (ep.idx <= sp.idx) continue;
      const trackSpan = cumDist[ep.idx] - cumDist[sp.idx];
      if (trackSpan < minExpectedDist || trackSpan > maxExpectedDist) continue;

      // Verificar sentido pasando por el punto medio del segmento
      if (midPt) {
        let minMidDist = Infinity;
        for (let k = sp.idx; k <= ep.idx; k++) {
          const dm = turf.distance(midPt, turf.point([coords[k][0], coords[k][1]]), { units: 'meters' });
          if (dm < minMidDist) minMidDist = dm;
        }
        if (minMidDist > 200) continue;
      }

      const lenDiff = Math.abs(trackSpan - segDistanceMeters);
      const score = sp.dist + ep.dist + lenDiff * 0.5;
      if (score < bestScore) {
        bestScore = score;
        bestPair = { startIdx: sp.idx, endIdx: ep.idx };
      }
    }
  }

  if (!bestPair) return null;

  const startKm = cumDist[bestPair.startIdx] / 1000;
  const endKm = cumDist[bestPair.endIdx] / 1000;
  const approxStartKm = Math.max(1, Math.floor(startKm) + 1);
  const approxEndKm = Math.max(approxStartKm, Math.ceil(endKm));

  let avgSpeedKmh = activity.averageSpeed || 20;
  if (activity.splits && activity.splits.length > 0) {
    const matchingSplits = activity.splits.filter((s) => s.split >= approxStartKm && s.split <= approxEndKm);
    if (matchingSplits.length > 0) {
      avgSpeedKmh =
        matchingSplits.reduce((sum, s) => sum + (s.averageSpeed || activity.averageSpeed || 20), 0) /
        matchingSplits.length;
    }
  }

  const elapsedTime = Math.max(5, Math.round((segDistanceMeters / 1000 / Math.max(4, avgSpeedKmh)) * 3600));
  const computedSpeed = Number(((segDistanceMeters / 1000 / (elapsedTime / 3600))).toFixed(1));

  return {
    elapsedTime,
    averageSpeed: computedSpeed,
    averageWatts: activity.averageWatts || null,
    averageHeartrate: activity.averageHeartrate || null
  };
}

/**
 * Actualiza automáticamente los esfuerzos de los segmentos del usuario cuando sube/sincroniza una nueva ruta.
 */
export async function syncSegmentsForActivity(activity, userName = 'Ciclista') {
  if (!activity?._id || !activity?.userId) return;
  const segFilter = buildOwnershipFilter('segments', activity.userId, 'createdBy');
  const segments = await Segment.find(segFilter);
  for (const seg of segments) {
    const alreadyExists = (seg.efforts || []).some((e) => String(e.activityId) === String(activity._id));
    if (alreadyExists) continue;
    const m = matchActivityToSegment(activity, seg.startCoord, seg.endCoord, seg.distanceMeters, seg.coordinates);
    if (m) {
      seg.efforts.push({
        activityId: activity._id,
        activityTitle: activity.title || '',
        userId: activity.userId,
        userName,
        bikeName: activity.gear || '',
        date: activity.startDate || new Date(),
        ...m
      });
      seg.efforts.sort((a, b) => a.elapsedTime - b.elapsedTime);
      await seg.save();
    }
  }
}

/**
 * GET /api/segments
 * Lista todos los segmentos (o los que coinciden con una actividad concreta si se pasa ?activityId=...)
 */
router.get('/', async (req, res) => {
  try {
    const { activityId } = req.query;
    const segmentOwnerFilter = buildOwnershipFilter('segments', req.user._id, 'createdBy');
    const isPrivateSegments = SECURITY_CONFIG.dataPrivacy.segments === 'private';

    const rawSegments = await Segment.find(segmentOwnerFilter).sort({ createdAt: -1 }).lean();

    // Enriquecer esfuerzos antiguos que no tuvieran activityTitle guardado
    const missingActIds = new Set();
    for (const seg of rawSegments) {
      for (const ef of seg.efforts || []) {
        if (!ef.activityTitle && ef.activityId) missingActIds.add(String(ef.activityId));
      }
    }
    const actTitleMap = new Map();
    if (missingActIds.size > 0) {
      const acts = await Activity.find({ _id: { $in: [...missingActIds] } })
        .select('title startDate')
        .lean();
      acts.forEach((a) => actTitleMap.set(String(a._id), a));
    }

    const allSegments = rawSegments.map((seg) => {
      const filteredEfforts = (isPrivateSegments
        ? (seg.efforts || []).filter((e) => String(e.userId) === String(req.user._id))
        : seg.efforts || []
      ).map((ef) => {
        const fallbackAct = ef.activityId ? actTitleMap.get(String(ef.activityId)) : null;
        return {
          ...ef,
          activityTitle: ef.activityTitle || fallbackAct?.title || '',
          date: ef.date || fallbackAct?.startDate || null
        };
      });
      return {
        ...seg,
        efforts: filteredEfforts.sort((a, b) => a.elapsedTime - b.elapsedTime)
      };
    });

    if (!activityId) {
      return res.json({ success: true, segments: allSegments });
    }

    const activity = await Activity.findOne({ _id: activityId, userId: req.user._id }).lean();
    if (!activity) {
      return res.status(404).json({ success: false, error: 'Actividad no encontrada' });
    }

    // Filtrar segmentos que pertenecen a esta ruta o cuyo trazado pasa por ella en el sentido correcto
    const matchedSegments = [];
    for (const seg of allSegments) {
      const isSource = seg.sourceActivityId && String(seg.sourceActivityId) === String(activity._id);
      const match = matchActivityToSegment(
        activity,
        seg.startCoord,
        seg.endCoord,
        seg.distanceMeters,
        seg.coordinates
      );

      if (isSource || match) {
        // Ordenar clasificación por menor tiempo (KOM primero)
        const leaderboard = [...(seg.efforts || [])].sort((a, b) => a.elapsedTime - b.elapsedTime);
        matchedSegments.push({
          ...seg,
          efforts: leaderboard,
          currentActivityEffort:
            leaderboard.find((e) => String(e.activityId) === String(activity._id)) || match || null
        });
      }
    }

    matchedSegments.sort((a, b) => a.startDistanceKm - b.startDistanceKm);
    res.json({ success: true, segments: matchedSegments });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/segments
 * Permite crear un segmento de dos formas:
 * 1) Dibujándolo directamente en el mapa de la zona Segmentos (enviando `coordinates: [[lng, lat], ...]`)
 * 2) A partir de un tramo de una actividad (`activityId`, `startDistanceKm`, `endDistanceKm`)
 */
router.post('/', async (req, res) => {
  try {
    const { name, sportType = 'Ride', coordinates, activityId, startDistanceKm, endDistanceKm } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'El nombre del segmento es obligatorio' });
    }

    let sliceCoords = [];
    let distanceMeters = 0;
    let eleGain = 0;
    let averageGrade = 0;
    let maxGrade = 0;
    let category = 'Tramo';
    let sourceActId = null;
    let finalSportType = sportType || 'Ride';
    let startKm = 0;
    let endKm = 0;

    // MODO 1: Segmento dibujado directamente sobre el mapa
    if (Array.isArray(coordinates) && coordinates.length >= 2) {
      sliceCoords = coordinates.map((c) => [Number(c[0]), Number(c[1]), Number(c[2] || 0)]);
      const lineFeature = turf.lineString(sliceCoords.map((c) => [c[0], c[1]]));
      const distKm = turf.length(lineFeature, { units: 'kilometers' });
      distanceMeters = Math.round(distKm * 1000);

      if (distanceMeters < 50) {
        return res.status(400).json({
          success: false,
          error: 'El segmento dibujado es demasiado corto (mínimo 50 metros).'
        });
      }

      startKm = 0;
      endKm = Number(distKm.toFixed(2));
      let anchorEle = sliceCoords[0][2] || 0;
      for (let i = 1; i < sliceCoords.length; i++) {
        const currEle = sliceCoords[i][2] || 0;
        const diff = currEle - anchorEle;
        if (diff >= 0.65) {
          eleGain += diff;
          anchorEle = currEle;
        } else if (diff <= -0.65) {
          anchorEle = currEle;
        }
      }
      const netDiff = (sliceCoords[sliceCoords.length - 1][2] || 0) - (sliceCoords[0][2] || 0);
      if (netDiff > 0 && eleGain < netDiff) eleGain = netDiff;
      averageGrade = distanceMeters > 0 ? Number(((netDiff / distanceMeters) * 100).toFixed(1)) : 0;
      category = classifyClimbCategory(distanceMeters, averageGrade);
    } else if (activityId) {
      // MODO 2: Segmento extraído de una actividad existente
      startKm = Number(startDistanceKm);
      endKm = Number(endDistanceKm);
      if (Number.isNaN(startKm) || Number.isNaN(endKm) || endKm - startKm < 0.1) {
        return res.status(400).json({
          success: false,
          error: 'El segmento debe tener al menos 100 metros (0.10 km) entre el inicio y el fin'
        });
      }

      const activity = await Activity.findOne({ _id: activityId, userId: req.user._id }).lean();
      if (!activity) {
        return res.status(404).json({ success: false, error: 'Actividad no encontrada' });
      }

      sourceActId = activity._id;
      finalSportType = activity.type || 'Ride';

      const feature = activity.geojson?.features?.find(
        (f) => f.geometry?.type === 'LineString' || f.geometry?.type === 'MultiLineString'
      );
      if (!feature) {
        return res.status(400).json({ success: false, error: 'La actividad no tiene geometría válida' });
      }

      const line =
        feature.geometry.type === 'MultiLineString'
          ? { type: 'Feature', geometry: { type: 'LineString', coordinates: feature.geometry.coordinates[0] } }
          : feature;

      const sliced = turf.lineSliceAlong(line, startKm, endKm, { units: 'kilometers' });
      sliceCoords = sliced.geometry.coordinates;
      if (!sliceCoords || sliceCoords.length < 2) {
        return res.status(400).json({ success: false, error: 'No se pudo extraer el tramo seleccionado' });
      }

      const profile = activity.elevationProfile || [];
      const getEleAtDist = (km) => {
        if (profile.length === 0) return 0;
        const pt = profile.find((p) => p.distance >= km) || profile[profile.length - 1];
        return pt ? pt.elevation : 0;
      };

      const startEle = sliceCoords[0][2] ?? getEleAtDist(startKm);
      const endEle = sliceCoords[sliceCoords.length - 1][2] ?? getEleAtDist(endKm);

      const subProfile = profile.filter((p) => p.distance >= startKm && p.distance <= endKm);
      if (subProfile.length >= 2) {
        for (let i = 1; i < subProfile.length; i++) {
          const diff = subProfile[i].elevation - subProfile[i - 1].elevation;
          if (diff > 0) eleGain += diff;
          maxGrade = Math.max(maxGrade, subProfile[i].grade || 0);
        }
      } else {
        eleGain = Math.max(0, endEle - startEle);
      }

      distanceMeters = Math.round((endKm - startKm) * 1000);
      const netDiff = endEle - startEle;
      averageGrade = distanceMeters > 0 ? Number(((netDiff / distanceMeters) * 100).toFixed(1)) : 0;
      if (maxGrade === 0) maxGrade = Math.max(averageGrade, Number((averageGrade * 1.35).toFixed(1)));
      category = classifyClimbCategory(distanceMeters, averageGrade);
    } else {
      return res.status(400).json({
        success: false,
        error: 'Dibuja al menos 2 puntos en el mapa para crear el segmento'
      });
    }

    // Buscar esfuerzos respetando la política paramétrica de privacidad de rutas/segmentos (por defecto: solo del propio usuario)
    const activityScope = buildOwnershipFilter('routes', req.user._id, 'userId');
    const allActivities = await Activity.find(activityScope)
      .populate('userId', 'name')
      .select('userId title type gear startDate distance movingTime averageSpeed averageWatts averageHeartrate splits geojson')
      .lean();

    const efforts = [];
    for (const act of allActivities) {
      const m = matchActivityToSegment(
        act,
        sliceCoords[0],
        sliceCoords[sliceCoords.length - 1],
        distanceMeters,
        sliceCoords
      );
      if (m) {
        efforts.push({
          activityId: act._id,
          activityTitle: act.title || '',
          userId: act.userId?._id || act.userId,
          userName: act.userId?.name || req.user.name,
          bikeName: act.gear || '',
          date: act.startDate || new Date(),
          ...m
        });
      }
    }

    efforts.sort((a, b) => a.elapsedTime - b.elapsedTime);

    const segment = await Segment.create({
      name: name.trim(),
      createdBy: req.user._id,
      creatorName: req.user.name,
      sourceActivityId: sourceActId,
      sportType: finalSportType,
      startDistanceKm: Number(startKm.toFixed(2)),
      endDistanceKm: Number(endKm.toFixed(2)),
      distanceMeters,
      elevationGain: Math.round(eleGain),
      averageGrade,
      maxGrade: Number(maxGrade.toFixed(1)),
      category,
      startCoord: sliceCoords[0],
      endCoord: sliceCoords[sliceCoords.length - 1],
      coordinates: sliceCoords,
      efforts
    });

    res.status(201).json({ success: true, segment });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/segments/recalculate
 * Recalcula los esfuerzos de todos los segmentos del usuario con la detección direccional mejorada
 */
router.post('/recalculate', async (req, res) => {
  try {
    const segFilter = buildOwnershipFilter('segments', req.user._id, 'createdBy');
    const activityScope = buildOwnershipFilter('routes', req.user._id, 'userId');
    const [segments, activities] = await Promise.all([
      Segment.find(segFilter),
      Activity.find(activityScope)
        .populate('userId', 'name')
        .select('userId title type gear startDate distance movingTime averageSpeed averageWatts averageHeartrate splits geojson')
        .lean()
    ]);

    for (const seg of segments) {
      const newEfforts = [];
      for (const act of activities) {
        const m = matchActivityToSegment(act, seg.startCoord, seg.endCoord, seg.distanceMeters, seg.coordinates);
        if (m) {
          newEfforts.push({
            activityId: act._id,
            activityTitle: act.title || '',
            userId: act.userId?._id || act.userId,
            userName: act.userId?.name || req.user.name,
            bikeName: act.gear || '',
            date: act.startDate || new Date(),
            ...m
          });
        }
      }
      newEfforts.sort((a, b) => a.elapsedTime - b.elapsedTime);
      seg.efforts = newEfforts;
      await seg.save();
    }

    res.json({ success: true, recalculatedCount: segments.length });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/segments/:id
 * Eliminar un segmento
 */
router.delete('/:id', async (req, res) => {
  try {
    const deleted = await Segment.findOneAndDelete({ _id: req.params.id, createdBy: req.user._id });
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Segmento no encontrado' });
    }
    res.json({ success: true, message: 'Segmento eliminado' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
