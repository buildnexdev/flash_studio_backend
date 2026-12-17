import { describe, expect, it } from 'vitest';
import { companyEventKey, eventDateFolder } from '../../src/lib/storageKeys.js';
import { bytesToGb, canWrite, usagePercent, usageTone } from '../../src/modules/subscriptions/quota.js';

describe('subscription quota math', () => {
    it('converts bytes to two-decimal GB', () => {
        expect(bytesToGb(40 * 1024 ** 3)).toBe(40);
        expect(bytesToGb(28 * 1024 ** 3)).toBe(28);
        expect(bytesToGb(12 * 1024 ** 3)).toBe(12);
    });

    it('flags 80% and 100% usage', () => {
        expect(usagePercent(18, 25)).toBe(72);
        expect(usageTone(usagePercent(20, 25))).toBe('warn');
        expect(usageTone(usagePercent(25, 25))).toBe('limit');
        expect(usageTone(usagePercent(0, 25))).toBe('ok');
    });

    it('blocks writes after expiry', () => {
        expect(canWrite('trial')).toBe(true);
        expect(canWrite('active')).toBe(true);
        expect(canWrite('grace')).toBe(false);
        expect(canWrite('expired')).toBe(false);
        expect(canWrite('cancelled')).toBe(false);
    });
});

describe('S3 object keys', () => {
    it('nests company then event date folders', () => {
        expect(eventDateFolder('2026-12-16')).toBe('2026-12-16');
        expect(companyEventKey({ companyId: 4, eventId: 88, eventDate: '2026-12-16', kind: 'originals', fileName: 'abc.jpg' })).toBe(
            'companies/4/2026-12-16_88/originals/abc.jpg',
        );
    });
});
