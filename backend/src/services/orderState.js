const { badRequest, forbidden } = require('../utils/errors');

const ALLOWED_TRANSITIONS = Object.freeze({
  PLACED: ['CONFIRMED', 'CANCELLED'],
  CONFIRMED: ['PREPARING', 'CANCELLED'],
  PREPARING: ['READY_FOR_PICKUP', 'CANCELLED'],
  READY_FOR_PICKUP: ['DISPATCHING', 'ASSIGNED', 'CANCELLED'],
  DISPATCHING: ['ASSIGNED', 'READY_FOR_PICKUP', 'CANCELLED'],
  ASSIGNED: ['PICKED_UP', 'DISPATCHING', 'CANCELLED'],
  PICKED_UP: ['OUT_FOR_DELIVERY'],
  OUT_FOR_DELIVERY: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
});

const ROLE_TRANSITIONS = Object.freeze({
  customer: {
    PLACED: ['CANCELLED'],
    CONFIRMED: ['CANCELLED'],
  },
  restaurant: {
    PLACED: ['CONFIRMED', 'CANCELLED'],
    CONFIRMED: ['PREPARING', 'CANCELLED'],
    PREPARING: ['READY_FOR_PICKUP', 'CANCELLED'],
  },
  rider: {
    ASSIGNED: ['PICKED_UP'],
    PICKED_UP: ['OUT_FOR_DELIVERY'],
    OUT_FOR_DELIVERY: ['DELIVERED'],
  },
  admin: ALLOWED_TRANSITIONS,
  system: ALLOWED_TRANSITIONS,
});

const TERMINAL_STATUSES = new Set(['DELIVERED', 'CANCELLED']);
const ACTIVE_RIDER_STATUSES = new Set(['ASSIGNED', 'PICKED_UP', 'OUT_FOR_DELIVERY']);

function isValidTransition(fromStatus, toStatus) {
  const allowed = ALLOWED_TRANSITIONS[fromStatus] || [];
  return allowed.includes(toStatus);
}

function assertTransitionAllowed(fromStatus, toStatus, role) {
  if (fromStatus === toStatus) {
    throw badRequest(`Order is already in status '${fromStatus}'`, null, 'INVALID_TRANSITION');
  }
  if (!isValidTransition(fromStatus, toStatus)) {
    throw badRequest(
      `Invalid order status transition from '${fromStatus}' to '${toStatus}'`,
      { fromStatus, toStatus, allowed: ALLOWED_TRANSITIONS[fromStatus] || [] },
      'INVALID_TRANSITION'
    );
  }
  const byRole = ROLE_TRANSITIONS[role];
  const roleAllowed = byRole ? byRole[fromStatus] || [] : [];
  if (!roleAllowed.includes(toStatus)) {
    throw forbidden(
      `Role '${role}' cannot transition an order from '${fromStatus}' to '${toStatus}'`,
      'TRANSITION_FORBIDDEN'
    );
  }
}

module.exports = {
  ALLOWED_TRANSITIONS,
  ROLE_TRANSITIONS,
  TERMINAL_STATUSES,
  ACTIVE_RIDER_STATUSES,
  isValidTransition,
  assertTransitionAllowed,
};
