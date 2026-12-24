const EARTH_RADIUS_KM = 6371;

function toRadians(degrees) {
  return (degrees * Math.PI) / 180;
}

/**
 * Compute great-circle distance between two coordinates using the Haversine formula.
 * @returns {number} Distance in kilometers rounded to 3 decimals.
 */
function haversineDistanceKm(lat1, lon1, lat2, lon2) {
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);

  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);

  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 1000) / 1000;
}

function isValidCoordinates(lat, lng) {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

/**
 * Estimate travel time in minutes given distance and average city speed.
 */
function estimateTravelMinutes(distanceKm, averageSpeedKmh = 25) {
  if (!Number.isFinite(distanceKm) || distanceKm <= 0) return 1;
  const speed = averageSpeedKmh > 0 ? averageSpeedKmh : 25;
  return Math.max(1, Math.ceil((distanceKm / speed) * 60));
}

module.exports = {
  haversineDistanceKm,
  isValidCoordinates,
  estimateTravelMinutes,
};
