const {
  classifyDelay,
  detectIntent,
  formatMoney,
  sanitizeLlmCurrency,
  hasContradictoryDelayClaim,
  handleSupportChat,
} = require('../src/services/support.service');

describe('AI Customer Support Classification & Grounding', () => {
  test('detects user support intents accurately', () => {
    expect(detectIntent('My order is very late and delayed!')).toBe('DELAY_INQUIRY');
    expect(detectIntent('What is my payment status? Was I charged?')).toBe('PAYMENT_INQUIRY');
    expect(detectIntent('I want to cancel my order')).toBe('CANCEL_INQUIRY');
    expect(detectIntent('Where is my rider right now?')).toBe('ORDER_STATUS');
    expect(detectIntent('Hello, need help')).toBe('GENERAL_SUPPORT');
  });

  test('classifies delay severity deterministically from authoritative order timestamps', () => {
    const fixedNow = Date.parse('2026-12-26T12:00:00.000Z');
    const minutesAgo = (m) => new Date(fixedNow - m * 60000).toISOString();

    expect(classifyDelay(null, null, fixedNow).level).toBe('NOT_APPLICABLE');
    expect(
      classifyDelay({ status: 'DELIVERED', created_at: minutesAgo(90) }, null, fixedNow).level
    ).toBe('NOT_APPLICABLE');
    expect(
      classifyDelay(
        { status: 'PREPARING', prep_time_minutes: 25, created_at: minutesAgo(10) },
        { etaMinutes: 25 },
        fixedNow
      )
    ).toMatchObject({
      level: 'ON_TIME',
      minutesOverdue: 0,
      elapsedMinutes: 10,
      expectedTotalMinutes: 45,
    });
    expect(
      classifyDelay(
        { status: 'PREPARING', prep_time_minutes: 25, created_at: minutesAgo(10) },
        { etaMinutes: null },
        fixedNow
      ).summary
    ).not.toContain('null');

    expect(
      classifyDelay(
        { status: 'PREPARING', prep_time_minutes: 20, created_at: minutesAgo(45) },
        null,
        fixedNow
      ).level
    ).toBe('SLIGHT_DELAY');
    expect(
      classifyDelay(
        { status: 'ASSIGNED', prep_time_minutes: 20, created_at: minutesAgo(58) },
        null,
        fixedNow
      ).level
    ).toBe('MODERATE_DELAY');
    expect(
      classifyDelay(
        { status: 'PICKED_UP', prep_time_minutes: 20, created_at: minutesAgo(85) },
        null,
        fixedNow
      ).level
    ).toBe('SEVERE_DELAY');

    // Consecutive calls with the same authoritative timestamp & clock return identical overdue minutes
    const order = {
      status: 'OUT_FOR_DELIVERY',
      prep_time_minutes: 20,
      created_at: minutesAgo(77),
    };
    const first = classifyDelay(order, { etaMinutes: 2 }, fixedNow);
    const second = classifyDelay(order, { etaMinutes: 2 }, fixedNow);
    expect(first).toEqual(second);
    expect(first.minutesOverdue).toBe(37);
    expect(first.elapsedMinutes).toBe(77);
    expect(first.expectedTotalMinutes).toBe(40);
  });

  test('formats order amounts strictly in configured PAYMENT_CURRENCY (INR / ₹)', () => {
    expect(formatMoney(19750, 'INR')).toBe('₹197.50');
    expect(formatMoney(19750, 'inr')).toBe('₹197.50');
    expect(formatMoney(19750)).toBe('₹197.50');
    expect(formatMoney(19750, 'USD')).toBe('$197.50');
  });

  test('sanitizes hallucinated USD symbols for INR orders without changing legitimate USD orders', () => {
    expect(sanitizeLlmCurrency('Your total payment of $197.50 is PAID.', 'INR')).toBe(
      'Your total payment of ₹197.50 is PAID.'
    );
    expect(sanitizeLlmCurrency('Amount charged: USD 197.50.', 'INR')).toBe(
      'Amount charged: INR 197.50.'
    );
    expect(sanitizeLlmCurrency('Your total payment of $197.50 is PAID.', 'USD')).toBe(
      'Your total payment of $197.50 is PAID.'
    );
  });

  test('detects contradictory LLM delay estimates against authoritative minutesOverdue', () => {
    const delay = { level: 'SEVERE_DELAY', minutesOverdue: 37 };
    expect(hasContradictoryDelayClaim('Your order is delayed by 37 minutes.', delay)).toBe(false);
    expect(hasContradictoryDelayClaim('Your order is delayed by 47 minutes.', delay)).toBe(true);
    expect(hasContradictoryDelayClaim('It is 47 minutes behind schedule.', delay)).toBe(true);
    expect(hasContradictoryDelayClaim('Your order is slightly behind.', delay)).toBe(false);
  });

  test('handleSupportChat sanitizes hallucinated $ currency and rejects contradictory LLM delay claims', async () => {
    const origFetch = global.fetch;
    const createdAt = new Date(Date.now() - 77 * 60000).toISOString();

    const mockOrderRow = {
      id: '11111111-1111-1111-1111-111111111111',
      order_number: 'TML-QA-19750',
      status: 'OUT_FOR_DELIVERY',
      payment_status: 'PAID',
      total_cents: 19750,
      payment_amount_cents: 19750,
      payment_currency: 'INR',
      delivery_address: '10 Budge Budge Rd',
      delivery_latitude: 22.46,
      delivery_longitude: 88.172,
      created_at: createdAt,
      updated_at: createdAt,
      cancelled_reason: null,
      restaurant_name: 'Tomato QA Kitchen',
      restaurant_latitude: 22.4553,
      restaurant_longitude: 88.1745,
      prep_time_minutes: 20,
      rider_name: 'homi',
      rider_latitude: 22.458,
      rider_longitude: 88.17,
    };

    try {
      let isolatedHandleSupportChat;
      jest.isolateModules(() => {
        jest.doMock('../src/config/db', () => ({
          query: jest.fn().mockResolvedValue({ rows: [mockOrderRow], rowCount: 1 }),
        }));
        const isolatedConfig = require('../src/config/env');
        isolatedConfig.ai.apiKey = 'mock-key';
        isolatedHandleSupportChat = require('../src/services/support.service').handleSupportChat;
      });

      // Case 1: LLM echoes matching delay (37 min) but hallucinates $197.50 -> sanitized to ₹197.50
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content:
                  'Order TML-QA-19750 is OUT_FOR_DELIVERY with homi. Payment $197.50 is PAID. It is delayed by 37 minutes.',
              },
            },
          ],
        }),
      });

      const res1 = await isolatedHandleSupportChat(
        { role: 'customer', customerId: 'cust-1' },
        { message: 'Check status of TML-QA-19750' }
      );
      expect(res1.source).toBe('llm');
      expect(res1.reply).toContain('₹197.50');
      expect(res1.reply).not.toContain('$197.50');
      expect(res1.orderContext.currency).toBe('INR');
      expect(res1.orderContext.totalFormatted).toBe('₹197.50');
      expect(res1.orderContext.minutesOverdue).toBe(37);
      expect(res1.orderContext.riderName).toBe('homi');

      // Case 2: LLM hallucinates wrong delay (47 min vs authoritative 37 min) -> grounded fallback
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: 'Order TML-QA-19750 is delayed by 47 minutes.',
              },
            },
          ],
        }),
      });

      const res2 = await isolatedHandleSupportChat(
        { role: 'customer', customerId: 'cust-1' },
        { message: 'Why is TML-QA-19750 late?' }
      );
      expect(res2.source).toBe('grounded-fallback');
      expect(res2.reply).toContain('37');
      expect(res2.reply).not.toContain('47');
    } finally {
      global.fetch = origFetch;
      jest.dontMock('../src/config/db');
    }
  });
});
