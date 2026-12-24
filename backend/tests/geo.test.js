const { haversineDistanceKm, isValidCoordinates, estimateTravelMinutes } = require('../src/utils/geo');
const { calculateOrderEta } = require('../src/services/eta.service');

describe('Geo & ETA Utilities', () => {
  test('calculates accurate Haversine distance between two Bengaluru points', () => {
    // Indiranagar to Koramangala (~4.4 km)
    const dist = haversineDistanceKm(12.9784, 77.6408, 12.9352, 77.6245);
    expect(dist).toBeGreaterThan(4.5);
    expect(dist).toBeLessThan(5.6);
  });

  test('returns zero distance for identical points', () => {
    expect(haversineDistanceKm(12.9716, 77.6412, 12.9716, 77.6412)).toBe(0);
  });

  test('validates coordinate bounds strictly', () => {
    expect(isValidCoordinates(12.9716, 77.6412)).toBe(true);
    expect(isValidCoordinates(91, 77.6412)).toBe(false);
    expect(isValidCoordinates(-91, 0)).toBe(false);
    expect(isValidCoordinates(12.97, 181)).toBe(false);
    expect(isValidCoordinates(NaN, 77)).toBe(false);
    expect(isValidCoordinates('12.9', '77.6')).toBe(false);
  });

  test('estimates travel minutes reasonably', () => {
    expect(estimateTravelMinutes(0, 25)).toBe(1);
    expect(estimateTravelMinutes(5, 30)).toBe(10);
    expect(estimateTravelMinutes(2.5, 25)).toBe(6);
  });

  test('computes live ETA for en-route and terminal orders', () => {
    const enRoute = calculateOrderEta(
      {
        status: 'OUT_FOR_DELIVERY',
        delivery_latitude: 12.9716,
        delivery_longitude: 77.6412,
        restaurant_latitude: 12.9784,
        restaurant_longitude: 77.6408,
      },
      { prep_time_minutes: 20 },
      { current_latitude: 12.975, current_longitude: 77.641 }
    );
    expect(enRoute.phase).toBe('EN_ROUTE_TO_CUSTOMER');
    expect(enRoute.etaMinutes).toBeGreaterThanOrEqual(1);

    const delivered = calculateOrderEta({ status: 'DELIVERED' }, null, null);
    expect(delivered.etaMinutes).toBe(0);
    expect(delivered.phase).toBe('DELIVERED');
  });
});
