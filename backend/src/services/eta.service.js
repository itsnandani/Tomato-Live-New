const config = require('../config/env');
const { haversineDistanceKm, estimateTravelMinutes } = require('../utils/geo');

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

  const rLat = Number(restaurant?.latitude ?? order.restaurant_latitude);
  const rLng = Number(restaurant?.longitude ?? order.restaurant_longitude);
  const dLat = Number(order.delivery_latitude);
  const dLng = Number(order.delivery_longitude);

  const restToCustomerKm =
    Number.isFinite(rLat) && Number.isFinite(rLng) && Number.isFinite(dLat) && Number.isFinite(dLng)
      ? haversineDistanceKm(rLat, rLng, dLat, dLng)
      : 3;

  const hasRiderLoc =
    rider &&
    rider.current_latitude != null &&
    rider.current_longitude != null;

  let totalMinutes = 0;
  let distanceKm = restToCustomerKm;
  let phase = order.status;

  if (order.status === 'PICKED_UP' || order.status === 'OUT_FOR_DELIVERY') {
    if (hasRiderLoc) {
      distanceKm = haversineDistanceKm(
        Number(rider.current_latitude),
        Number(rider.current_longitude),
        dLat,
        dLng
      );
    }
    totalMinutes = estimateTravelMinutes(distanceKm, speed);
    phase = 'EN_ROUTE_TO_CUSTOMER';
  } else if (order.status === 'ASSIGNED') {
    let toRestaurantKm = 1.5;
    if (hasRiderLoc && Number.isFinite(rLat) && Number.isFinite(rLng)) {
      toRestaurantKm = haversineDistanceKm(
        Number(rider.current_latitude),
        Number(rider.current_longitude),
        rLat,
        rLng
      );
    }
    distanceKm = Math.round((toRestaurantKm + restToCustomerKm) * 1000) / 1000;
    totalMinutes = estimateTravelMinutes(toRestaurantKm, speed) + 3 + estimateTravelMinutes(restToCustomerKm, speed);
    phase = 'RIDER_TO_RESTAURANT';
  } else if (order.status === 'READY_FOR_PICKUP' || order.status === 'DISPATCHING') {
    totalMinutes = 6 + estimateTravelMinutes(restToCustomerKm, speed);
    phase = 'AWAITING_RIDER';
  } else {
    // PLACED, CONFIRMED, PREPARING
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
