const {
  isValidTransition,
  assertTransitionAllowed,
  TERMINAL_STATUSES,
} = require('../src/services/orderState');

describe('Order State Machine', () => {
  test('allows valid forward lifecycle transitions', () => {
    expect(isValidTransition('PLACED', 'CONFIRMED')).toBe(true);
    expect(isValidTransition('CONFIRMED', 'PREPARING')).toBe(true);
    expect(isValidTransition('PREPARING', 'READY_FOR_PICKUP')).toBe(true);
    expect(isValidTransition('READY_FOR_PICKUP', 'DISPATCHING')).toBe(true);
    expect(isValidTransition('DISPATCHING', 'ASSIGNED')).toBe(true);
    expect(isValidTransition('ASSIGNED', 'PICKED_UP')).toBe(true);
    expect(isValidTransition('PICKED_UP', 'OUT_FOR_DELIVERY')).toBe(true);
    expect(isValidTransition('OUT_FOR_DELIVERY', 'DELIVERED')).toBe(true);
  });

  test('rejects invalid backward or skipped transitions', () => {
    expect(isValidTransition('PLACED', 'DELIVERED')).toBe(false);
    expect(isValidTransition('DELIVERED', 'PREPARING')).toBe(false);
    expect(isValidTransition('CANCELLED', 'CONFIRMED')).toBe(false);
    expect(isValidTransition('PICKED_UP', 'CANCELLED')).toBe(false);
  });

  test('enforces role-specific transition permissions', () => {
    expect(() => assertTransitionAllowed('PLACED', 'CANCELLED', 'customer')).not.toThrow();
    expect(() => assertTransitionAllowed('PREPARING', 'CANCELLED', 'customer')).toThrow(/cannot transition/i);
    expect(() => assertTransitionAllowed('PLACED', 'CONFIRMED', 'customer')).toThrow(/cannot transition/i);

    expect(() => assertTransitionAllowed('PLACED', 'CONFIRMED', 'restaurant')).not.toThrow();
    expect(() => assertTransitionAllowed('CONFIRMED', 'PREPARING', 'restaurant')).not.toThrow();
    expect(() => assertTransitionAllowed('PREPARING', 'READY_FOR_PICKUP', 'restaurant')).not.toThrow();
    expect(() => assertTransitionAllowed('ASSIGNED', 'PICKED_UP', 'restaurant')).toThrow(/cannot transition/i);

    expect(() => assertTransitionAllowed('ASSIGNED', 'PICKED_UP', 'rider')).not.toThrow();
    expect(() => assertTransitionAllowed('PICKED_UP', 'OUT_FOR_DELIVERY', 'rider')).not.toThrow();
    expect(() => assertTransitionAllowed('OUT_FOR_DELIVERY', 'DELIVERED', 'rider')).not.toThrow();
    expect(() => assertTransitionAllowed('PLACED', 'CONFIRMED', 'rider')).toThrow(/cannot transition/i);
  });

  test('rejects self-transition', () => {
    expect(() => assertTransitionAllowed('PLACED', 'PLACED', 'restaurant')).toThrow(/already in status/i);
  });

  test('marks DELIVERED and CANCELLED as terminal', () => {
    expect(TERMINAL_STATUSES.has('DELIVERED')).toBe(true);
    expect(TERMINAL_STATUSES.has('CANCELLED')).toBe(true);
    expect(TERMINAL_STATUSES.has('ASSIGNED')).toBe(false);
  });
});
