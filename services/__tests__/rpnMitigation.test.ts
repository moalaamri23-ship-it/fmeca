import { describe, it, expect } from 'vitest';
import { AIService } from '../AIService';

/**
 * Mitigation credit is measured against the baseline. The stored post-mitigation
 * score used to be gated on a fixed verb list, so a concrete barrier worded any
 * other way ("verify ... locked open") had the model's lower D thrown away and
 * the reason re-stamped "Mitigated D: 10 because <the barrier it just credited>".
 */
const ctx = (over: Partial<Parameters<typeof AIService.normalizeRpnResult>[1]> = {}) => ({
    mode: 'PSV isolation valve left closed',
    effect: 'Vessel overpressure on demand, loss of containment',
    cause: 'Isolation valve not reinstated after maintenance',
    currentControls: '',
    mitigation: 'Operations team to verify PSV isolation valves are locked open on every shift round',
    systemModeEvidence: null,
    inputConfidence: 'medium' as const,
    ...over
});

describe('normalizeRpnResult mitigation credit', () => {
    it('keeps the lower D for a concrete barrier worded without the old keywords', () => {
        const r = AIService.normalizeRpnResult(
            { s: 9, o: 4, d: 4, baseline: { s: 9, o: 4, d: 10 }, confidence: 'medium',
              reason: 'S: 9 because overpressure. O: 4 because rare. Baseline D: 10 because no controls. Mitigated D: 4 because shift verification of locked-open valves. Confidence: medium.' },
            ctx()
        );
        expect(r.baseline.d).toBe(10);
        expect(r.d).toBe(4);
        expect(r.improvement.detectionImprovement).toBe(6);
        expect(r.reason).toMatch(/Mitigated D: 4/);
    });

    it('measures from a 9-10 baseline when the reply omits it and there are no controls', () => {
        const r = AIService.normalizeRpnResult({ s: 9, o: 4, d: 5 }, ctx());
        expect(r.baseline.d).toBe(9);
        expect(r.d).toBe(5);
    });

    it('gives vague mitigation no credit', () => {
        for (const mitigation of ['', 'None', 'improve maintenance', 'check it']) {
            const r = AIService.normalizeRpnResult(
                { s: 9, o: 4, d: 4, baseline: { s: 9, o: 4, d: 10 } },
                ctx({ mitigation })
            );
            expect(r.d).toBe(10);
        }
    });

    it('never lets the mitigated score exceed the baseline', () => {
        const r = AIService.normalizeRpnResult(
            { s: 9, o: 6, d: 8, baseline: { s: 8, o: 4, d: 6 } },
            ctx({ currentControls: 'Monthly valve position check' })
        );
        expect(r.s).toBe(8);
        expect(r.o).toBe(4);
        expect(r.d).toBe(6);
    });

    it('keeps D at baseline when the model gives no detection credit', () => {
        const r = AIService.normalizeRpnResult(
            { s: 9, o: 3, d: 10, baseline: { s: 9, o: 5, d: 10 } },
            ctx({ mitigation: 'Replace the gate valve with a car-sealed ball valve' })
        );
        expect(r.d).toBe(10);
        expect(r.o).toBe(3);
    });
});
