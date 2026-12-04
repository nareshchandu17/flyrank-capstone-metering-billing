const invoiceService = require('../../src/services/invoiceService');

describe('Unit Tests: Authoritative Invoice Rounding & Residual Allocation', () => {
  test('1. 0.6 + 0.6 + 0.6 rounds combined exact cost to 2 cents and allocates deterministically', () => {
    const result = invoiceService.allocateRoundedCents([0.6, 0.6, 0.6]);
    expect(result.exactTotal).toBe(1.8);
    expect(result.roundedTotal).toBe(2);
    expect(result.allocatedAmounts).toEqual([1, 1, 0]);
    expect(result.allocatedAmounts.reduce((a, b) => a + b, 0)).toBe(result.roundedTotal);
  });

  test('2. Tie-breaking by largest remainder then deterministic index order', () => {
    // 0.2 + 0.4 + 0.4 = 1.0 -> 1 cent; 0.4 > 0.2, tie between index 1 and 2 goes to index 1
    const r1 = invoiceService.allocateRoundedCents([0.2, 0.4, 0.4]);
    expect(r1.roundedTotal).toBe(1);
    expect(r1.allocatedAmounts).toEqual([0, 1, 0]);

    // 1.3 + 2.7 + 0.5 = 4.5 -> 5 cents; floors = [1, 2, 0] (sum 3), residual = 2
    // remainders: [0.3, 0.7, 0.5] -> top 2 are index 1 (0.7) and index 2 (0.5)
    const r2 = invoiceService.allocateRoundedCents([1.3, 2.7, 0.5]);
    expect(r2.roundedTotal).toBe(5);
    expect(r2.allocatedAmounts).toEqual([1, 3, 1]);
  });

  test('3. IEEE-754 floating point edge cases (0.1 + 0.2 = 0.3) do not drift', () => {
    const r = invoiceService.allocateRoundedCents([0.1, 0.2, 0.2]);
    expect(r.exactTotal).toBe(0.5);
    expect(r.roundedTotal).toBe(1);
    expect(r.allocatedAmounts).toEqual([0, 1, 0]);
  });

  test('4. Exhaustive small fractional combinations always satisfy sum(allocated) === round(exactTotal)', () => {
    const fractions = [0, 0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.33, 0.4, 0.49, 0.5, 0.6, 0.75, 0.9, 1.4, 2.6];

    for (const a of fractions) {
      for (const b of fractions) {
        for (const c of [0, 0.2, 0.4, 0.6, 0.8]) {
          const input = [a, b, c];
          const res = invoiceService.allocateRoundedCents(input);
          const expectedTotal = Math.round(Number((a + b + c).toFixed(12)));

          expect(res.roundedTotal).toBe(expectedTotal);
          expect(res.allocatedAmounts.reduce((s, v) => s + v, 0)).toBe(res.roundedTotal);
          // Each allocated item must be either floor(x) or ceil(x)
          res.allocatedAmounts.forEach((amt, i) => {
            expect(amt === Math.floor(input[i]) || amt === Math.ceil(input[i])).toBe(true);
          });
        }
      }
    }
  });

  test('5. Repeated calls are 100% deterministic', () => {
    const sample = [0.3333, 0.3333, 0.3334];
    const first = invoiceService.allocateRoundedCents(sample);
    for (let i = 0; i < 10; i++) {
      expect(invoiceService.allocateRoundedCents(sample)).toEqual(first);
    }
  });
});
