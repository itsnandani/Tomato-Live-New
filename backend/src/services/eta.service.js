const config = require('../config/env');
const { haversineDistanceKm, isValidCoordinates, estimateTravelMinutes } = require('../utils/geo');

function parseCoord(value) {
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function unavailableEta() {
  return {
    etaMinutes: null,
    estimatedDeliveryAt: null,
    distanceToDestinationKm: null,
    phase: 'ETA_UNAVAILABLE',
  };
}

function calculateOrderEta(order, restaurant, rider) {
  const speed = config.dispatch.averageSpeedKmh;
  const prepMinutes = Number(restaurant?.prep_time_minutes || restaurant?.prepTimeMinutes || 20);

  if (!order) return null;
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return {
      etaMinutes: 0,
      estimatedDeliveryAt: order.updated_at || new Date().toISOString(),
      distanceToDestinationKm: 0,
      phase: order.status,
    };
  }

  const dLat = parseCoord(order.delivery_latitude);
  const dLng = parseCoord(order.delivery_longitude);
  if (!isValidCoordinates(dLat, dLng)) {
    return unavailableEta();
  }

  const rLat = parseCoord(restaurant?.latitude ?? order.restaurant_latitude);
  const rLng = parseCoord(restaurant?.longitude ?? order.restaurant_longitude);
  const hasRestLoc = isValidCoordinates(rLat, rLng);

  const riderLat = parseCoord(rider?.current_latitude);
  const riderLng = parseCoord(rider?.current_longitude);
  const hasRiderLoc = isValidCoordinates(riderLat, riderLng);

  const restToCustomerKm = hasRestLoc ? haversineDistanceKm(rLat, rLng, dLat, dLng) : null;

  let totalMinutes = 0;
  let distanceKm = restToCustomerKm;
  let phase = order.status;

  if (order.status === 'PICKED_UP' || order.status === 'OUT_FOR_DELIVERY') {
    if (hasRiderLoc) {
      distanceKm = haversineDistanceKm(riderLat, riderLng, dLat, dLng);
    } else if (restToCustomerKm === null) {
      return unavailableEta();
    }
    totalMinutes = estimateTravelMinutes(distanceKm, speed);
    phase = 'EN_ROUTE_TO_CUSTOMER';
  } else if (order.status === 'ASSIGNED') {
    if (restToCustomerKm === null) {
      return unavailableEta();
    }
    let toRestaurantKm = 1.5;
    if (hasRiderLoc && hasRestLoc) {
      toRestaurantKm = haversineDistanceKm(riderLat, riderLng, rLat, rLng);
    }
    distanceKm = Math.round((toRestaurantKm + restToCustomerKm) * 1000) / 1000;
    totalMinutes = estimateTravelMinutes(toRestaurantKm, speed) + 3 + estimateTravelMinutes(restToCustomerKm, speed);
    phase = 'RIDER_TO_RESTAURANT';
  } else if (order.status === 'READY_FOR_PICKUP' || order.status === 'DISPATCHING') {
    if (restToCustomerKm === null) {
      return unavailableEta();
    }
    totalMinutes = 6 + estimateTravelMinutes(restToCustomerKm, speed);
    phase = 'AWAITING_RIDER';
  } else {
    // PLACED, CONFIRMED, PREPARING
    if (restToCustomerKm === null) {
      return unavailableEta();
    }
    const createdAt = order.created_at ? new Date(order.created_at).getTime() : Date.now();
    const elapsedMinutes = Math.max(0, (Date.now() - createdAt) / 60000);
    const remainingPrep = Math.max(5, Math.ceil(prepMinutes - elapsedMinutes));
    totalMinutes = remainingPrep + 5 + estimateTravelMinutes(restToCustomerKm, speed);
    phase = 'PREPARING';
  }

  return {
    etaMinutes: totalMinutes,
    estimatedDeliveryAt: new Date(Date.now() + totalMinutes * 60000).toISOString(),
    distanceToDestinationKm: distanceKm,
    phase,
  };
}

module.exports = {
  calculateOrderEta,
};
