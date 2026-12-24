const { classifyDelay, detectIntent } = require('../src/services/support.service');

describe('AI Customer Support Classification', () => {
  test('detects user support intents accurately', () => {
    expect(detectIntent('My order is very late and delayed!')).toBe('DELAY_INQUIRY');
    expect(detectIntent('What is my payment status? Was I charged?')).toBe('PAYMENT_INQUIRY');
    expect(detectIntent('I want to cancel my order')).toBe('CANCEL_INQUIRY');
    expect(detectIntent('Where is my rider right now?')).toBe('ORDER_STATUS');
    expect(detectIntent('Hello, need help')).toBe('GENERAL_SUPPORT');
  });

  test('classifies delay severity from real order timestamps', () => {
    const minutesAgo = (m) => new Date(Date.now() - m * 60000).toISOString();

    expect(classifyDelay(null, null).level).toBe('NOT_APPLICABLE');
    expect(classifyDelay({ status: 'DELIVERED', created_at: minutesAgo(90) }, null).level).toBe(
      'NOT_APPLICABLE'
    );
    expect(
      classifyDelay({ status: 'PREPARING', prep_time_minutes: 25, created_at: minutesAgo(10) }, { etaMinutes: 25 })
        .level
    ).toBe('ON_TIME');
    expect(
      classifyDelay({ status: 'PREPARING', prep_time_minutes: 20, created_at: minutesAgo(45) }, null).level
    ).toBe('SLIGHT_DELAY');
    expect(
      classifyDelay({ status: 'ASSIGNED', prep_time_minutes: 20, created_at: minutesAgo(58) }, null).level
    ).toBe('MODERATE_DELAY');
    expect(
      classifyDelay({ status: 'PICKED_UP', prep_time_minutes: 20, created_at: minutesAgo(85) }, null).level
    ).toBe('SEVERE_DELAY');
  });
});
