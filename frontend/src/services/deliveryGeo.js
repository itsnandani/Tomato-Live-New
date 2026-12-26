export const DEFAULT_MAX_DELIVERY_RADIUS_KM = 25;

const EARTH_RADIUS_KM = 6371;

function toRadians(deg) {
  return (deg * Math.PI) / 180;
}

export function hasValidCoords(latitude, longitude) {
  if (
    latitude === null ||
    latitude === undefined ||
    longitude === null ||
    longitude === undefined ||
    String(latitude).trim() === '' ||
    String(longitude).trim() === ''
  ) {
    return false;
  }
  const lat = Number(latitude);
  const lng = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

export function haversineDistanceKm(lat1, lng1, lat2, lng2) {
  const dLat = toRadians(lat2 - lat1);
  const dLng = toRadians(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRadians(lat1)) *
      Math.cos(toRadians(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(EARTH_RADIUS_KM * c * 1000) / 1000;
}

/**
 * Format ETA minutes cleanly (e.g., 24 -> "24 min", 60 -> "1h", 75 -> "1h 15m").
 * Returns null when ETA is unavailable.
 */
export function formatEtaDuration(etaMinutes) {
  if (etaMinutes === null || etaMinutes === undefined) return null;
  const mins = Number(etaMinutes);
  if (!Number.isFinite(mins) || mins <= 0) return null;
  const rounded = Math.ceil(mins);
  if (rounded < 60) return `${rounded} min`;
  const hours = Math.floor(rounded / 60);
  const rem = rounded % 60;
  return rem === 0 ? `${hours}h` : `${hours}h ${rem}m`;
}

/**
 * Build customer registration payload without ever inventing default address/coordinates.
 */
export function buildCustomerSignupPayload(form) {
  const payload = {
    email: form.email,
    password: form.password,
    fullName: form.fullName,
  };

  const phone = String(form.phone || '').trim();
  if (phone) payload.phone = phone;

  const defaultAddress = String(form.defaultAddress || '').trim();
  if (defaultAddress) {
    if (defaultAddress.length < 5) {
      return { error: 'Delivery address must be at least 5 characters.', payload: null };
    }
    payload.defaultAddress = defaultAddress;
  }

  const rawLat = String(form.latitude ?? '').trim();
  const rawLng = String(form.longitude ?? '').trim();
  const hasLat = rawLat !== '';
  const hasLng = rawLng !== '';

  if (hasLat !== hasLng) {
    return {
      error: 'Please provide both latitude and longitude, or leave both blank.',
      payload: null,
    };
  }
  if (hasLat && hasLng) {
    if (!hasValidCoords(rawLat, rawLng)) {
      return {
        error: 'Enter valid latitude (-90 to 90) and longitude (-180 to 180).',
        payload: null,
      };
    }
    payload.latitude = Number(rawLat);
    payload.longitude = Number(rawLng);
  }

  return { error: null, payload };
}

/**
 * Validate checkout delivery address, coordinates, and serviceable radius against the restaurant.
 */
export function evaluateCheckoutDelivery({ deliveryAddress, deliveryLat, deliveryLng, restaurant }) {
  const maxRadiusKm =
    Number.isFinite(Number(restaurant?.maxDeliveryRadiusKm)) &&
    Number(restaurant.maxDeliveryRadiusKm) > 0
      ? Number(restaurant.maxDeliveryRadiusKm)
      : DEFAULT_MAX_DELIVERY_RADIUS_KM;

  const address = String(deliveryAddress || '').trim();
  if (address.length < 5) {
    return {
      valid: false,
      outOfRange: false,
      distanceKm: null,
      maxRadiusKm,
      error: 'Enter a delivery address (at least 5 characters).',
    };
  }

  if (!hasValidCoords(deliveryLat, deliveryLng)) {
    return {
      valid: false,
      outOfRange: false,
      distanceKm: null,
      maxRadiusKm,
      error: 'Please provide valid delivery coordinates (use My GPS or enter latitude and longitude) before placing your order.',
    };
  }

  let distanceKm = null;
  if (restaurant && hasValidCoords(restaurant.latitude, restaurant.longitude)) {
    distanceKm = haversineDistanceKm(
      Number(restaurant.latitude),
      Number(restaurant.longitude),
      Number(deliveryLat),
      Number(deliveryLng)
    );
    if (distanceKm > maxRadiusKm) {
      return {
        valid: false,
        outOfRange: true,
        distanceKm,
        maxRadiusKm,
        error: `Delivery location is ${distanceKm.toFixed(1)} km from ${restaurant.name || 'this restaurant'} (max serviceable radius: ${maxRadiusKm} km). Update your drop coordinates to place this order.`,
      };
    }
  }

  return {
    valid: true,
    outOfRange: false,
    distanceKm,
    maxRadiusKm,
    error: null,
  };
}
