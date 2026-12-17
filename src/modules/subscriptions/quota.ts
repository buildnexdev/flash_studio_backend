export const GiB = 1024 ** 3;

export function bytesToGb(bytes: number): number {
    return Math.round((Number(bytes) / GiB) * 100) / 100;
}

export function usagePercent(used: number, limit: number): number {
    if (!limit || limit <= 0) return used > 0 ? 100 : 0;
    return Math.min(100, Math.round((used / limit) * 1000) / 10);
}

export function usageTone(percent: number): 'ok' | 'warn' | 'limit' {
    if (percent >= 100) return 'limit';
    if (percent >= 80) return 'warn';
    return 'ok';
}

export const WRITE_STATUSES = new Set(['trial', 'active', 'payment_pending']);
export const READ_STATUSES = new Set(['trial', 'active', 'payment_pending', 'past_due', 'grace', 'expired', 'cancelled']);

export function canWrite(status: string): boolean {
    return WRITE_STATUSES.has(status);
}
