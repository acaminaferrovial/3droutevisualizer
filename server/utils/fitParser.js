import FitParserModule from 'fit-file-parser';

const FitParser = FitParserModule.default || FitParserModule;

function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371e3;
  const phi1 = (lat1 * Math.PI) / 180;
  const phi2 = (lat2 * Math.PI) / 180;
  const dPhi = ((lat2 - lat1) * Math.PI) / 180;
  const dLambda = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dPhi / 2) * Math.sin(dPhi / 2) +
    Math.cos(phi1) * Math.cos(phi2) * Math.sin(dLambda / 2) * Math.sin(dLambda / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function normalizeCyclingSport(rawSport = '', rawSubSport = '') {
  const s = `${rawSport} ${rawSubSport}`.toLowerCase();
  if (s.includes('e_bike') || s.includes('ebike')) return null; // Sin e-bike
  if (
    s.includes('run') ||
    s.includes('walk') ||
    s.includes('hike') ||
    s.includes('swim') ||
    s.includes('yoga') ||
    s.includes('strength') ||
    s.includes('workout') ||
    s.includes('fitness')
  ) {
    return null; // Solo ciclismo
  }
  if (s.includes('mountain') || s.includes('mtb') || s.includes('trail')) return 'MountainBikeRide';
  if (s.includes('gravel') || s.includes('cyclocross')) return 'GravelRide';
  if (s.includes('virtual') || s.includes('indoor') || s.includes('trainer')) return 'VirtualRide';
  return 'Ride';
}

/**
 * Parsea un archivo binario .FIT de Garmin Edge / Strava al formato de Activity de Route3D
 */
export function parseFIT(buffer, options = {}) {
  return new Promise((resolve, reject) => {
    const parser = new FitParser({
      force: true,
      speedUnit: 'km/h',
      lengthUnit: 'm',
      temperatureUnit: 'celsius',
      elapsedRecordField: true,
      mode: 'list'
    });

    parser.parse(buffer, (err, data) => {
      if (err || !data) {
        return reject(new Error(err?.message || 'Error leyendo archivo FIT'));
      }

      const session = data.sessions?.[0] || {};
      const sportType = options.type || normalizeCyclingSport(session.sport, session.sub_sport);
      if (!sportType) {
        return resolve({ skippedNonCycling: true, rawSport: session.sport || 'unknown' });
      }

      const records = (data.records || []).filter(
        (r) => typeof r.position_lat === 'number' && typeof r.position_long === 'number'
      );

      if (records.length < 2) {
        return reject(new Error('El archivo FIT no contiene suficientes puntos GPS.'));
      }

      let minLng = Infinity,
        maxLng = -Infinity,
        minLat = Infinity,
        maxLat = -Infinity;

      let totalDistance = 0;
      let totalElevationGain = 0;
      let totalElevationLoss = 0;
      let anchorEle = Number(records[0].enhanced_altitude ?? records[0].altitude ?? 0);
      let movingTime = 0;
      let maxSpeed = Number(session.enhanced_max_speed ?? session.max_speed ?? 0);
      let totalHr = 0,
        countHr = 0,
        maxHr = 0;
      let totalCad = 0,
        countCad = 0;
      let totalWatts = 0,
        countWatts = 0;

      const coordinates = [];
      const splits = [];
      const elevationProfile = [];
      const profileInterval = Math.max(1, Math.floor(records.length / 100));

      let currentSplitIndex = 1;
      let currentSplitStartDist = 0;
      let currentSplitStartTime = records[0].timestamp ? new Date(records[0].timestamp) : null;
      let currentSplitStartEle = anchorEle;
      let currentSplitMovingTime = 0;

      // Reducir densidad si el FIT tiene miles de registros (mantener <= 2500 puntos en GeoJSON)
      const coordStep = Math.max(1, Math.floor(records.length / 2200));

      for (let i = 0; i < records.length; i++) {
        const r = records[i];
        const lat = Number(r.position_lat);
        const lon = Number(r.position_long);
        const ele = Number(r.enhanced_altitude ?? r.altitude ?? 0);
        const time = r.timestamp ? new Date(r.timestamp) : null;

        minLng = Math.min(minLng, lon);
        maxLng = Math.max(maxLng, lon);
        minLat = Math.min(minLat, lat);
        maxLat = Math.max(maxLat, lat);

        if (i % coordStep === 0 || i === records.length - 1) {
          coordinates.push([Number(lon.toFixed(6)), Number(lat.toFixed(6)), Math.round(ele)]);
        }

        if (typeof r.heart_rate === 'number' && r.heart_rate > 30) {
          totalHr += r.heart_rate;
          countHr++;
          maxHr = Math.max(maxHr, r.heart_rate);
        }
        if (typeof r.cadence === 'number' && r.cadence > 0) {
          totalCad += r.cadence;
          countCad++;
        }
        if (typeof r.power === 'number' && r.power > 0 && r.power < 2200) {
          totalWatts += r.power;
          countWatts++;
        }

        if (i > 0) {
          const prev = records[i - 1];
          const dist = haversineDistance(prev.position_lat, prev.position_long, lat, lon);
          totalDistance += dist;

          const anchorDiff = ele - anchorEle;
          if (anchorDiff >= 0.7) {
            totalElevationGain += anchorDiff;
            anchorEle = ele;
          } else if (anchorDiff <= -0.7) {
            totalElevationLoss += Math.abs(anchorDiff);
            anchorEle = ele;
          }

          if (time && prev.timestamp) {
            const dt = (time - new Date(prev.timestamp)) / 1000;
            if (dt > 0 && dt < 3600) {
              const spd = (dist / dt) * 3.6;
              if (spd > 1.2) {
                movingTime += dt;
                currentSplitMovingTime += dt;
              }
              if (spd < 120) maxSpeed = Math.max(maxSpeed, spd);
            }
          }
        }

        const distFromSplitStart = totalDistance - currentSplitStartDist;
        if (distFromSplitStart >= 1000 || i === records.length - 1) {
          const splitTime =
            time && currentSplitStartTime
              ? Math.max(1, (time - currentSplitStartTime) / 1000)
              : Math.max(1, currentSplitMovingTime || 120);
          const splitSpeed = (distFromSplitStart / Math.max(1, currentSplitMovingTime || splitTime)) * 3.6;

          splits.push({
            split: currentSplitIndex++,
            distance: Math.round(distFromSplitStart),
            elapsedTime: Math.round(splitTime),
            movingTime: Math.round(currentSplitMovingTime || splitTime),
            elevationDifference: Math.round(ele - currentSplitStartEle),
            averageSpeed: Number(splitSpeed.toFixed(2)),
            averageHeartrate: countHr ? Math.round(totalHr / countHr) : null
          });

          currentSplitStartDist = totalDistance;
          currentSplitStartTime = time;
          currentSplitStartEle = ele;
          currentSplitMovingTime = 0;
        }

        if (i % profileInterval === 0 || i === records.length - 1) {
          const prev = i > 0 ? records[i - 1] : r;
          const prevEle = Number(prev.enhanced_altitude ?? prev.altitude ?? ele);
          const segD = i > 0 ? Math.max(1, haversineDistance(prev.position_lat, prev.position_long, lat, lon)) : 1;
          const grade = i > 0 ? Number((((ele - prevEle) / segD) * 100).toFixed(1)) : 0;
          elevationProfile.push({
            distance: Number((totalDistance / 1000).toFixed(2)),
            elevation: Math.round(ele),
            grade: Math.min(35, Math.max(-35, grade))
          });
        }
      }

      const startDate =
        options.startDate ||
        (session.start_time ? new Date(session.start_time) : null) ||
        (records[0].timestamp ? new Date(records[0].timestamp) : new Date());

      const finalDistance = Math.round(session.total_distance > 100 ? session.total_distance : totalDistance);
      const finalMovingTime = Math.round(session.total_timer_time > 10 ? session.total_timer_time : movingTime || 60);
      const finalElapsedTime = Math.round(session.total_elapsed_time > 10 ? session.total_elapsed_time : finalMovingTime);
      const finalGain = Math.round(session.total_ascent > 0 ? session.total_ascent : totalElevationGain);
      const finalLoss = Math.round(session.total_descent > 0 ? session.total_descent : totalElevationLoss);
      const avgSpeed = finalMovingTime > 0 ? Number(((finalDistance / finalMovingTime) * 3.6).toFixed(2)) : 0;
      const calories = Math.round(
        session.total_calories > 0 ? session.total_calories : (finalDistance / 1000) * 28 + finalGain * 0.15
      );

      const title =
        options.title ||
        `Salida ${new Date(startDate).toLocaleDateString('es-ES', { day: '2-digit', month: 'short', year: 'numeric' })}`;

      resolve({
        title,
        type: sportType,
        startDate,
        distance: finalDistance,
        movingTime: finalMovingTime,
        elapsedTime: finalElapsedTime,
        totalElevationGain: finalGain,
        totalElevationLoss: finalLoss,
        averageSpeed: avgSpeed,
        maxSpeed: Number((maxSpeed || avgSpeed).toFixed(2)),
        averageHeartrate: session.avg_heart_rate || (countHr ? Math.round(totalHr / countHr) : null),
        maxHeartrate: session.max_heart_rate || maxHr || null,
        averageCadence: session.avg_cadence || (countCad ? Math.round(totalCad / countCad) : null),
        averageWatts: session.avg_power || (countWatts ? Math.round(totalWatts / countWatts) : null),
        calories,
        startCoord: [Number(records[0].position_long.toFixed(6)), Number(records[0].position_lat.toFixed(6))],
        geojson: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { name: title, type: sportType },
              geometry: { type: 'LineString', coordinates }
            }
          ]
        },
        splits,
        elevationProfile,
        bounds: { minLng, minLat, maxLng, maxLat }
      });
    });
  });
}
