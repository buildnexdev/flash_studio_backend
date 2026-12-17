import { config } from '../../config/env.js';
import { STAFF_ROLES } from '../../config/rbac.js';
import { execute, query, queryOne, withTransaction, type Db } from '../../db/pool.js';
import { devPay, paymentProvider } from '../../lib/payments.js';
import { conflict, forbidden, notFound, unprocessable } from '../../utils/errors.js';
import { audit, type AuditContext } from '../audit/audit.service.js';
import { notifyUser } from '../notifications/notifications.service.js';
import { bytesToGb, canWrite, usagePercent, usageTone } from './quota.js';

const TRIAL_DAYS = 15;
let tablesReady: boolean | null = null;

export async function subscriptionTablesReady(): Promise<boolean> {
    if (tablesReady === true) return true;
    const row = await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tblCompanySubscription'");
    tablesReady = Number(row?.n) > 0;
    return tablesReady;
}

export type SubStatus = 'trial' | 'active' | 'payment_pending' | 'past_due' | 'grace' | 'expired' | 'cancelled';

interface PlanRow {
    id: number;
    code: string;
    name: string;
    price_paise: number;
    events_per_cycle: number;
    storage_bytes: number;
    bandwidth_bytes: number;
    staff_seats: number;
    galleries_enabled: number;
    downloads_enabled: number;
    priority_support: number;
    grace_days: number;
    is_active: number;
}

interface SubRow {
    id: number;
    company_id: number;
    plan_id: number;
    status: SubStatus;
    cycle_start: string;
    cycle_end: string;
    trial_ends_on: string | null;
    grace_ends_on: string | null;
    cancel_at_period_end: number;
}

function ymd(d: Date): string {
    return d.toISOString().slice(0, 10);
}

function addDays(iso: string, days: number): string {
    const d = new Date(`${iso}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return ymd(d);
}

function todayUtc(): string {
    return ymd(new Date());
}

async function notifyOwners(companyId: number, title: string, body: string, link = '/admin/subscription') {
    const users = await query<{ id: number }>(
        `SELECT DISTINCT u.id FROM tblUser u
          LEFT JOIN tblUserRole ur ON ur.user_id = u.id
          LEFT JOIN tblRole r ON r.id = ur.role_id OR r.id = u.role_id
         WHERE u.company_id = ? AND u.deleted_at IS NULL AND u.status = 'ACTIVE'
           AND r.code IN ('SUPER_ADMIN','STUDIO_OWNER','COMPANY_ADMIN')`,
        [companyId],
    );
    for (const u of users) {
        await notifyUser(u.id, { type: 'GENERAL', title, body, link, data: { module: 'subscription' } }).catch(() => undefined);
    }
}

async function ensurePlanCatalog() {
    const n = await queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tblSubscriptionPlan');
    if (Number(n?.n) > 0) return;
}

export async function listPlans(activeOnly = true) {
    if (!(await subscriptionTablesReady())) return [];
    await ensurePlanCatalog();
    return query<PlanRow>(`SELECT * FROM tblSubscriptionPlan ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY sort_order, id`);
}

export async function listAddons(activeOnly = true) {
    if (!(await subscriptionTablesReady())) return [];
    return query(`SELECT * FROM tblStorageAddon ${activeOnly ? 'WHERE is_active = 1' : ''} ORDER BY sort_order, id`);
}

async function addonBytes(companyId: number, db?: Db): Promise<number> {
    const row = await queryOne<{ extra: string }>(
        `SELECT COALESCE(SUM(a.extra_bytes), 0) AS extra
           FROM tblCompanyAddon ca JOIN tblStorageAddon a ON a.id = ca.addon_id
          WHERE ca.company_id = ? AND ca.status = 'active'`,
        [companyId],
        db,
    );
    return Number(row?.extra ?? 0);
}

async function storedBytes(companyId: number): Promise<number> {
    const row = await queryOne<{ n: string }>(
        `SELECT COALESCE(SUM(COALESCE(stored_bytes, size_bytes)), 0) AS n
           FROM tblPhoto WHERE company_id = ? AND deleted_at IS NULL`,
        [companyId],
    );
    return Number(row?.n ?? 0);
}

async function staffSeatsUsed(companyId: number): Promise<number> {
    const codes = STAFF_ROLES.map((c) => `'${c}'`).join(',');
    const row = await queryOne<{ n: number }>(
        `SELECT COUNT(DISTINCT u.id) AS n FROM tblUser u
          LEFT JOIN tblUserRole ur ON ur.user_id = u.id
          LEFT JOIN tblRole r ON r.id = ur.role_id OR r.id = u.role_id
         WHERE u.company_id = ? AND u.deleted_at IS NULL AND u.status = 'ACTIVE' AND r.code IN (${codes})`,
        [companyId],
    );
    return Number(row?.n ?? 0);
}

async function eventsThisCycle(companyId: number, start: string, end: string): Promise<number> {
    const row = await queryOne<{ n: number }>(
        `SELECT COUNT(*) AS n FROM tblEvent
          WHERE company_id = ? AND deleted_at IS NULL
            AND DATE(created_at) >= ? AND DATE(created_at) <= ?`,
        [companyId, start, end],
    );
    return Number(row?.n ?? 0);
}

async function getOrCreateCycle(companyId: number, start: string, end: string, db?: Db) {
    await execute(
        `INSERT INTO tblUsageCycle (company_id, cycle_start, cycle_end) VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE cycle_end = VALUES(cycle_end)`,
        [companyId, start, end],
        db,
    );
    return queryOne<{ id: number; events_created: number; bandwidth_bytes: string }>('SELECT id, events_created, bandwidth_bytes FROM tblUsageCycle WHERE company_id = ? AND cycle_start = ?', [companyId, start], db);
}

export async function ensureSubscription(companyId: number, db?: Db): Promise<SubRow> {
    const existing = await queryOne<SubRow>('SELECT * FROM tblCompanySubscription WHERE company_id = ?', [companyId], db);
    if (existing) return existing;
    const starter = await queryOne<PlanRow>("SELECT * FROM tblSubscriptionPlan WHERE code = 'starter' LIMIT 1", [], db);
    if (!starter) throw unprocessable('Subscription plans are not installed. Run migration 016.');
    const start = todayUtc();
    const trialEnd = addDays(start, TRIAL_DAYS);
    const cycleEnd = addDays(start, 30);
    const res = await execute(
        `INSERT INTO tblCompanySubscription (company_id, plan_id, status, cycle_start, cycle_end, trial_ends_on)
         VALUES (?, ?, 'trial', ?, ?, ?)`,
        [companyId, starter.id, start, cycleEnd, trialEnd],
        db,
    );
    await getOrCreateCycle(companyId, start, cycleEnd, db);
    return {
        id: res.insertId,
        company_id: companyId,
        plan_id: starter.id,
        status: 'trial',
        cycle_start: start,
        cycle_end: cycleEnd,
        trial_ends_on: trialEnd,
        grace_ends_on: null,
        cancel_at_period_end: 0,
    };
}

export async function refreshLifecycle(companyId: number): Promise<SubRow> {
        const sub = await ensureSubscription(companyId);
        const plan = await queryOne<PlanRow>('SELECT * FROM tblSubscriptionPlan WHERE id = ?', [sub.plan_id]);
        const today = todayUtc();
        let status: SubStatus = sub.status;
        let cycleStart = String(sub.cycle_start).slice(0, 10);
        let cycleEnd = String(sub.cycle_end).slice(0, 10);
        let graceEnds = sub.grace_ends_on ? String(sub.grace_ends_on).slice(0, 10) : null;

        if (today > cycleEnd) {
            const rolled = addDays(cycleEnd, 30);
            if (sub.cancel_at_period_end || status === 'cancelled') {
                status = 'cancelled';
            } else if (status === 'trial' && sub.trial_ends_on && today > String(sub.trial_ends_on).slice(0, 10)) {
                status = 'payment_pending';
                graceEnds = addDays(today, plan?.grace_days ?? 7);
            } else if (status === 'active') {
                status = 'payment_pending';
                graceEnds = addDays(today, plan?.grace_days ?? 7);
            } else if ((status === 'payment_pending' || status === 'past_due' || status === 'grace') && graceEnds && today > graceEnds) {
                status = 'expired';
            } else if (status === 'payment_pending') {
                status = 'grace';
                if (!graceEnds) graceEnds = addDays(today, plan?.grace_days ?? 7);
            }
            cycleStart = addDays(cycleEnd, 1);
            cycleEnd = rolled;
            await execute('UPDATE tblCompanySubscription SET status = ?, cycle_start = ?, cycle_end = ?, grace_ends_on = ? WHERE id = ?', [status, cycleStart, cycleEnd, graceEnds, sub.id]);
            await getOrCreateCycle(companyId, cycleStart, cycleEnd);
        } else if (status === 'trial' && sub.trial_ends_on && today > String(sub.trial_ends_on).slice(0, 10)) {
            status = 'payment_pending';
            graceEnds = addDays(today, plan?.grace_days ?? 7);
            await execute("UPDATE tblCompanySubscription SET status = 'payment_pending', grace_ends_on = ? WHERE id = ?", [graceEnds, sub.id]);
        } else if ((status === 'grace' || status === 'past_due' || status === 'payment_pending') && graceEnds && today > graceEnds) {
            status = 'expired';
            await execute("UPDATE tblCompanySubscription SET status = 'expired' WHERE id = ?", [sub.id]);
        }

        return { ...sub, status, cycle_start: cycleStart, cycle_end: cycleEnd, grace_ends_on: graceEnds };
}

async function snapshot(companyId: number) {
    const sub = await refreshLifecycle(companyId);
    const plan = await queryOne<PlanRow>('SELECT * FROM tblSubscriptionPlan WHERE id = ?', [sub.plan_id]);
    if (!plan) throw notFound('Plan');
    const extra = await addonBytes(companyId);
    const storageLimit = Number(plan.storage_bytes) + extra;
    const usedStorage = await storedBytes(companyId);
    const cycle = await getOrCreateCycle(companyId, String(sub.cycle_start).slice(0, 10), String(sub.cycle_end).slice(0, 10));
    const eventsUsed = await eventsThisCycle(companyId, String(sub.cycle_start).slice(0, 10), String(sub.cycle_end).slice(0, 10));
    const bandwidthUsed = Number(cycle?.bandwidth_bytes ?? 0);
    const staffUsed = await staffSeatsUsed(companyId);
    const addons = await query(
        `SELECT ca.id, a.code, a.name, a.extra_bytes, a.price_paise, ca.status, ca.started_on
           FROM tblCompanyAddon ca JOIN tblStorageAddon a ON a.id = ca.addon_id
          WHERE ca.company_id = ? AND ca.status = 'active'`,
        [companyId],
    );

    const meters = {
        events: { used: eventsUsed, limit: Number(plan.events_per_cycle), remaining: Math.max(0, Number(plan.events_per_cycle) - eventsUsed) },
        storage: { used: usedStorage, limit: storageLimit, remaining: Math.max(0, storageLimit - usedStorage) },
        bandwidth: { used: bandwidthUsed, limit: Number(plan.bandwidth_bytes), remaining: Math.max(0, Number(plan.bandwidth_bytes) - bandwidthUsed) },
        staff: { used: staffUsed, limit: Number(plan.staff_seats), remaining: Math.max(0, Number(plan.staff_seats) - staffUsed) },
    };

    const display = {
        events: { ...meters.events, percent: usagePercent(meters.events.used, meters.events.limit), tone: usageTone(usagePercent(meters.events.used, meters.events.limit)) },
        storage: {
            usedGb: bytesToGb(meters.storage.used),
            limitGb: bytesToGb(meters.storage.limit),
            remainingGb: bytesToGb(meters.storage.remaining),
            percent: usagePercent(meters.storage.used, meters.storage.limit),
            tone: usageTone(usagePercent(meters.storage.used, meters.storage.limit)),
        },
        bandwidth: {
            usedGb: bytesToGb(meters.bandwidth.used),
            limitGb: bytesToGb(meters.bandwidth.limit),
            remainingGb: bytesToGb(meters.bandwidth.remaining),
            percent: usagePercent(meters.bandwidth.used, meters.bandwidth.limit),
            tone: usageTone(usagePercent(meters.bandwidth.used, meters.bandwidth.limit)),
        },
        staff: { ...meters.staff, percent: usagePercent(meters.staff.used, meters.staff.limit), tone: usageTone(usagePercent(meters.staff.used, meters.staff.limit)) },
    };

    return { sub, plan, extra, meters, display, addons, writable: canWrite(sub.status) };
}

async function maybeWarn(companyId: number, snap: Awaited<ReturnType<typeof snapshot>>) {
    const checks: Array<{ key: string; tone: string; title: string; body: string }> = [
        {
            key: 'storage',
            tone: snap.display.storage.tone,
            title: snap.display.storage.tone === 'limit' ? 'Storage limit reached' : 'Storage approaching limit',
            body: `Used ${snap.display.storage.usedGb} GB of ${snap.display.storage.limitGb} GB.`,
        },
        {
            key: 'bandwidth',
            tone: snap.display.bandwidth.tone,
            title: snap.display.bandwidth.tone === 'limit' ? 'Monthly delivery limit reached' : 'Delivery bandwidth approaching limit',
            body: `Used ${snap.display.bandwidth.usedGb} GB of ${snap.display.bandwidth.limitGb} GB this billing cycle.`,
        },
    ];
    for (const c of checks) {
        if (c.tone === 'ok') continue;
        const recent = await queryOne(
            `SELECT id FROM tblNotification n
              JOIN tblUser u ON u.id = n.user_id
             WHERE u.company_id = ? AND n.title = ? AND n.created_at > DATE_SUB(UTC_TIMESTAMP(), INTERVAL 3 DAY) LIMIT 1`,
            [companyId, c.title],
        );
        if (!recent) await notifyOwners(companyId, c.title, `${c.body} Upgrade or buy extra storage if you need more.`);
    }
}

export async function getMine(companyId: number) {
    if (!(await subscriptionTablesReady())) {
        return { installed: false, plans: [], addons: [], invoices: [] };
    }
    const snap = await snapshot(companyId);
    await maybeWarn(companyId, snap).catch(() => undefined);
    const invoices = await query(
        `SELECT id, kind, amount_paise, status, provider, provider_order_id, paid_at, created_at
           FROM tblSubscriptionInvoice WHERE company_id = ? ORDER BY id DESC LIMIT 50`,
        [companyId],
    );
    return {
        installed: true,
        writable: snap.writable,
        subscription: {
            id: snap.sub.id,
            status: snap.sub.status,
            planCode: snap.plan.code,
            planName: snap.plan.name,
            pricePaise: snap.plan.price_paise,
            cycleStart: String(snap.sub.cycle_start).slice(0, 10),
            cycleEnd: String(snap.sub.cycle_end).slice(0, 10),
            trialEndsOn: snap.sub.trial_ends_on,
            graceEndsOn: snap.sub.grace_ends_on,
            cancelAtPeriodEnd: !!snap.sub.cancel_at_period_end,
            prioritySupport: !!snap.plan.priority_support,
            galleries: !!snap.plan.galleries_enabled,
            downloads: !!snap.plan.downloads_enabled,
        },
        usage: snap.display,
        meters: snap.meters,
        addons: snap.addons,
        invoices,
        currency: config.CURRENCY,
        recurringNote: 'Storage is a total quota for the account. Monthly photo delivery resets each billing cycle. Recurring gateway billing is prepared but not auto-charged until a Razorpay subscription is attached.',
    };
}

export async function catalog() {
    const [plans, addons] = await Promise.all([listPlans(true), listAddons(true)]);
    return {
        currency: config.CURRENCY,
        plans: plans.map((p) => ({
            code: p.code,
            name: p.name,
            pricePaise: p.price_paise,
            storageGb: bytesToGb(p.storage_bytes),
            bandwidthGb: bytesToGb(p.bandwidth_bytes),
            prioritySupport: !!p.priority_support,
            galleries: !!p.galleries_enabled,
            downloads: !!p.downloads_enabled,
        })),
        addons: addons.map((a) => ({
            code: String(a.code),
            name: String(a.name),
            extraGb: bytesToGb(Number(a.extra_bytes)),
            pricePaise: Number(a.price_paise),
        })),
    };
}

function limitError(message: string, upgrade = true) {
    return forbidden(message, upgrade ? [{ field: 'upgrade', message: '/admin/subscription' }] : [], 'PLAN_LIMIT');
}

export async function assertCanCreateEvent(companyId: number) {
    if (config.isTest || !(await subscriptionTablesReady())) return;
    const snap = await snapshot(companyId);
    if (!snap.writable) throw limitError('Your subscription is not active. Renew to create new events. Existing photos are kept.');
}

export async function assertCanUpload(companyId: number, incomingBytes: number) {
    if (config.isTest || !(await subscriptionTablesReady())) return;
    const snap = await snapshot(companyId);
    if (!snap.writable) throw limitError('Your subscription is not active. Renew to upload new photos. Existing galleries stay available.');
    if (snap.meters.storage.used + incomingBytes > snap.meters.storage.limit) {
        throw limitError(`Storage is full (${bytesToGb(snap.meters.storage.used)} GB of ${bytesToGb(snap.meters.storage.limit)} GB). Buy extra storage or upgrade.`);
    }
}

export async function assertCanAddStaff(_companyId: number) {
    return;
}

export async function recordBandwidth(companyId: number, bytes: number, kind: string, photoId?: number | null) {
    if (!bytes || bytes < 0 || !(await subscriptionTablesReady())) return;
    const sub = await refreshLifecycle(companyId).catch(() => null);
    if (!sub) return;
    const start = String(sub.cycle_start).slice(0, 10);
    const end = String(sub.cycle_end).slice(0, 10);
    await withTransaction(async (conn) => {
        await getOrCreateCycle(companyId, start, end, conn);
        await execute('UPDATE tblUsageCycle SET bandwidth_bytes = bandwidth_bytes + ? WHERE company_id = ? AND cycle_start = ?', [bytes, companyId, start], conn);
        await execute('INSERT INTO tblBandwidthLog (company_id, bytes, kind, photo_id) VALUES (?, ?, ?, ?)', [companyId, bytes, kind.slice(0, 24), photoId ?? null], conn);
    });
}

export async function recordDeliveredBytes(key: string, bytes: number) {
    if (!bytes || bytes <= 0) return;
    if (/\/thumbs\//.test(key) || /_t\.jpe?g$/i.test(key)) return;
    const photo = await queryOne<{ id: number; company_id: number | null; original_key: string; preview_key: string | null; edited_key: string | null }>(
        'SELECT id, company_id, original_key, preview_key, edited_key FROM tblPhoto WHERE original_key = ? OR preview_key = ? OR edited_key = ? LIMIT 1',
        [key, key, key],
    );
    if (!photo?.company_id) return;
    const kind = photo.original_key === key ? 'original' : photo.edited_key === key ? 'edited' : 'preview';
    await recordBandwidth(photo.company_id, bytes, kind, photo.id);
}

async function createInvoice(companyId: number, kind: string, amount: number, planId?: number | null, addonId?: number | null) {
    const sub = await ensureSubscription(companyId);
    const receipt = `sub${Date.now()}`.slice(0, 40);
    const order = await paymentProvider.createOrder(amount, config.CURRENCY, receipt, { purpose: kind, companyId: String(companyId) });
    const res = await execute(
        `INSERT INTO tblSubscriptionInvoice (company_id, subscription_id, kind, plan_id, addon_id, amount_paise, status, provider, provider_order_id)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        [companyId, sub.id, kind, planId ?? null, addonId ?? null, amount, paymentProvider.name, order.id],
    );
    return {
        invoiceId: res.insertId,
        provider: paymentProvider.name,
        keyId: paymentProvider.publicKey,
        providerOrderId: order.id,
        amount: order.amount,
        currency: order.currency,
        description: kind === 'addon' ? 'Storage add-on' : 'PhotoLab subscription',
    };
}

export async function checkoutPlan(companyId: number, planCode: string, ctx: AuditContext) {
    if (!(await subscriptionTablesReady())) throw unprocessable('Run database migration 016 before taking subscription payments.');
    const plan = await queryOne<PlanRow>('SELECT * FROM tblSubscriptionPlan WHERE code = ? AND is_active = 1', [planCode]);
    if (!plan) throw notFound('Plan');
    const intent = await createInvoice(companyId, 'plan', plan.price_paise, plan.id, null);
    await audit(ctx, 'SUB_CHECKOUT', 'subscription', intent.invoiceId, { planCode });
    return intent;
}

export async function checkoutAddon(companyId: number, addonCode: string, ctx: AuditContext) {
    if (!(await subscriptionTablesReady())) throw unprocessable('Run database migration 016 before taking add-on payments.');
    const addon = await queryOne<{ id: number; price_paise: number }>('SELECT id, price_paise FROM tblStorageAddon WHERE code = ? AND is_active = 1', [addonCode]);
    if (!addon) throw notFound('Add-on');
    const intent = await createInvoice(companyId, 'addon', addon.price_paise, null, addon.id);
    await audit(ctx, 'ADDON_CHECKOUT', 'subscription', intent.invoiceId, { addonCode });
    return intent;
}

export async function devCheckoutInvoice(companyId: number, invoiceId: number, outcome: 'success' | 'failure') {
    if (!devPay) throw notFound('Route');
    const inv = await queryOne<{ company_id: number; provider_order_id: string | null }>('SELECT company_id, provider_order_id FROM tblSubscriptionInvoice WHERE id = ?', [invoiceId]);
    if (!inv || inv.company_id !== companyId || !inv.provider_order_id) throw notFound('Invoice');
    return devPay.checkout(inv.provider_order_id, outcome);
}

async function fulfillInvoice(invoiceId: number, paymentId: string | null, ctx: AuditContext) {
    await withTransaction(async (conn) => {
        const inv = await queryOne<{
            id: number;
            company_id: number;
            kind: string;
            plan_id: number | null;
            addon_id: number | null;
            status: string;
            amount_paise: number;
        }>('SELECT id, company_id, kind, plan_id, addon_id, status, amount_paise FROM tblSubscriptionInvoice WHERE id = ? FOR UPDATE', [invoiceId], conn);
        if (!inv) return;
        if (inv.status === 'paid') return;
        await execute("UPDATE tblSubscriptionInvoice SET status = 'paid', provider_payment_id = ?, paid_at = UTC_TIMESTAMP() WHERE id = ?", [paymentId, inv.id], conn);
        const sub = await ensureSubscription(inv.company_id, conn);
        const today = todayUtc();
        if (inv.kind === 'plan' && inv.plan_id) {
            await execute(
                `UPDATE tblCompanySubscription SET plan_id = ?, status = 'active', cycle_start = ?, cycle_end = ?, cancel_at_period_end = 0, cancelled_at = NULL, grace_ends_on = NULL WHERE id = ?`,
                [inv.plan_id, today, addDays(today, 30), sub.id],
                conn,
            );
            await getOrCreateCycle(inv.company_id, today, addDays(today, 30), conn);
        }
        if (inv.kind === 'addon' && inv.addon_id) {
            await execute(
                `INSERT INTO tblCompanyAddon (company_id, addon_id, status, started_on, provider_ref) VALUES (?, ?, 'active', ?, ?)`,
                [inv.company_id, inv.addon_id, today, paymentId],
                conn,
            );
        }
    });
    const inv = await queryOne<{ company_id: number; kind: string }>('SELECT company_id, kind FROM tblSubscriptionInvoice WHERE id = ?', [invoiceId]);
    if (inv) {
        await audit(ctx, 'SUB_PAID', 'subscription', invoiceId, { kind: inv.kind });
        await notifyOwners(
            inv.company_id,
            inv.kind === 'addon' ? 'Storage add-on activated' : 'Subscription payment successful',
            inv.kind === 'addon' ? 'Extra storage is now included in your quota.' : 'Your PhotoLab plan is active for this billing cycle.',
        );
    }
}

export async function verifyCheckout(companyId: number, input: { invoiceId: number; providerOrderId: string; providerPaymentId: string; signature: string }, ctx: AuditContext) {
    const inv = await queryOne<{ id: number; company_id: number; provider_order_id: string | null; amount_paise: number; status: string }>(
        'SELECT id, company_id, provider_order_id, amount_paise, status FROM tblSubscriptionInvoice WHERE id = ?',
        [input.invoiceId],
    );
    if (!inv || inv.company_id !== companyId) throw notFound('Invoice');
    if (inv.status === 'paid') return getMine(companyId);
    if (!paymentProvider.verifySignature(input.providerOrderId, input.providerPaymentId, input.signature)) throw forbidden('Payment signature is invalid.');
    if (inv.provider_order_id !== input.providerOrderId) throw forbidden('Order mismatch.');
    const fetched = await paymentProvider.fetchPayment(input.providerPaymentId);
    if (fetched.status !== 'captured' && fetched.status !== 'authorized') throw conflict('Payment is not complete.');
    if (Number(fetched.amount) !== Number(inv.amount_paise)) throw conflict('Paid amount does not match the invoice.');
    await fulfillInvoice(inv.id, input.providerPaymentId, ctx);
    return getMine(companyId);
}

export async function applySubscriptionWebhook(event: { event: string; payload: any }, ctx: AuditContext) {
    const orderId: string | undefined = event.payload?.payment?.entity?.order_id ?? event.payload?.order?.entity?.id;
    if (!orderId || !(await subscriptionTablesReady())) return { handled: false as const };
    const inv = await queryOne<{ id: number; amount_paise: number; status: string }>('SELECT id, amount_paise, status FROM tblSubscriptionInvoice WHERE provider_order_id = ?', [orderId]);
    if (!inv) return { handled: false as const };
    if (event.event === 'payment.captured' || event.event === 'order.paid') {
        const amount = Number(event.payload?.payment?.entity?.amount ?? event.payload?.order?.entity?.amount_paid);
        if (amount && amount !== Number(inv.amount_paise)) return { handled: true, reason: 'amount mismatch' };
        await fulfillInvoice(inv.id, event.payload?.payment?.entity?.id ?? null, ctx);
        return { handled: true };
    }
    if (event.event === 'payment.failed') {
        await execute("UPDATE tblSubscriptionInvoice SET status = 'failed' WHERE id = ? AND status = 'pending'", [inv.id]);
        const row = await queryOne<{ company_id: number }>('SELECT company_id FROM tblSubscriptionInvoice WHERE id = ?', [inv.id]);
        if (row) await notifyOwners(row.company_id, 'Subscription payment failed', 'We could not complete the last payment. Update your method and try again.');
        return { handled: true };
    }
    return { handled: false as const };
}

export async function cancelMine(companyId: number, ctx: AuditContext) {
    const sub = await ensureSubscription(companyId);
    await execute('UPDATE tblCompanySubscription SET cancel_at_period_end = 1, cancelled_at = UTC_TIMESTAMP() WHERE id = ?', [sub.id]);
    await audit(ctx, 'SUB_CANCEL', 'subscription', sub.id, {});
    await notifyOwners(companyId, 'Subscription cancellation scheduled', 'You keep access until the current billing date. Photos are not deleted.');
    return getMine(companyId);
}

export async function adminList() {
    if (!(await subscriptionTablesReady())) return { items: [], plans: [], addons: [] };
    const companies = await query<{ id: number; name: string }>('SELECT id, name FROM tblCompany ORDER BY name');
    const items = [];
    for (const c of companies) {
        const snap = await snapshot(c.id);
        items.push({
            companyId: c.id,
            name: c.name,
            plan: snap.plan.name,
            planCode: snap.plan.code,
            status: snap.sub.status,
            cycleEnd: String(snap.sub.cycle_end).slice(0, 10),
            storage: snap.display.storage,
            bandwidth: snap.display.bandwidth,
            alerts: [snap.display.storage.tone, snap.display.bandwidth.tone].filter((t) => t !== 'ok'),
        });
    }
    return { items, plans: await listPlans(false), addons: await listAddons(false) };
}

export async function adminPatchCompany(
    companyId: number,
    input: {
        planCode?: string;
        status?: SubStatus;
        extraStorageGb?: number;
        cycleEnd?: string;
        notes?: string;
    },
    ctx: AuditContext,
) {
    const sub = await ensureSubscription(companyId);
    if (input.planCode) {
        const plan = await queryOne<PlanRow>('SELECT id FROM tblSubscriptionPlan WHERE code = ?', [input.planCode]);
        if (!plan) throw notFound('Plan');
        await execute('UPDATE tblCompanySubscription SET plan_id = ? WHERE id = ?', [plan.id, sub.id]);
    }
    if (input.status) await execute('UPDATE tblCompanySubscription SET status = ? WHERE id = ?', [input.status, sub.id]);
    if (input.cycleEnd) await execute('UPDATE tblCompanySubscription SET cycle_end = ? WHERE id = ?', [input.cycleEnd, sub.id]);
    if (input.notes) await execute('UPDATE tblCompanySubscription SET notes = ? WHERE id = ?', [input.notes, sub.id]);
    if (input.extraStorageGb && input.extraStorageGb > 0) {
        const bytes = Math.round(input.extraStorageGb * (1024 ** 3));
        await execute(
            `INSERT INTO tblStorageAddon (code, name, extra_bytes, price_paise, is_active) VALUES (?, ?, ?, 0, 0)
             ON DUPLICATE KEY UPDATE extra_bytes = VALUES(extra_bytes)`,
            [`manual-${companyId}-${Date.now()}`, `Manual ${input.extraStorageGb} GB`, bytes],
        );
        const addon = await queryOne<{ id: number }>('SELECT id FROM tblStorageAddon WHERE extra_bytes = ? ORDER BY id DESC LIMIT 1', [bytes]);
        if (addon) {
            await execute(`INSERT INTO tblCompanyAddon (company_id, addon_id, status, started_on) VALUES (?, ?, 'active', ?)`, [companyId, addon.id, todayUtc()]);
        }
    }
    await audit(ctx, 'SUB_ADMIN_PATCH', 'subscription', companyId, input as Record<string, unknown>);
    return snapshot(companyId);
}

export async function adminPatchPlan(
    id: number,
    input: Partial<{
        name: string;
        price_paise: number;
        events_per_cycle: number;
        storage_bytes: number;
        bandwidth_bytes: number;
        staff_seats: number;
        priority_support: number;
        grace_days: number;
        is_active: number;
    }>,
    ctx: AuditContext,
) {
    const plan = await queryOne('SELECT id FROM tblSubscriptionPlan WHERE id = ?', [id]);
    if (!plan) throw notFound('Plan');
    const fields: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(input)) {
        if (v === undefined) continue;
        fields.push(`${k} = ?`);
        params.push(v);
    }
    if (fields.length) await execute(`UPDATE tblSubscriptionPlan SET ${fields.join(', ')} WHERE id = ?`, [...params, id]);
    await audit(ctx, 'PLAN_CONFIG', 'subscription', id, input as Record<string, unknown>);
    return queryOne('SELECT * FROM tblSubscriptionPlan WHERE id = ?', [id]);
}

export async function adminPatchAddon(
    id: number,
    input: Partial<{ name: string; extra_bytes: number; price_paise: number; is_active: number }>,
    ctx: AuditContext,
) {
    const addon = await queryOne('SELECT id FROM tblStorageAddon WHERE id = ?', [id]);
    if (!addon) throw notFound('Add-on');
    const fields: string[] = [];
    const params: unknown[] = [];
    for (const [k, v] of Object.entries(input)) {
        if (v === undefined) continue;
        fields.push(`${k} = ?`);
        params.push(v);
    }
    if (fields.length) await execute(`UPDATE tblStorageAddon SET ${fields.join(', ')} WHERE id = ?`, [...params, id]);
    await audit(ctx, 'ADDON_CONFIG', 'subscription', id, input as Record<string, unknown>);
    return queryOne('SELECT * FROM tblStorageAddon WHERE id = ?', [id]);
}
