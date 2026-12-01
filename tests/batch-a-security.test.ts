import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { describe, test } from 'node:test';
import { NextRequest } from 'next/server';
import { proxy } from '../src/proxy';
import { authorizeAdminRequest } from '../src/lib/server/admin-authorization';
import {
  decodeYocoWebhookSecret,
  getSuccessfulYocoPayment,
  markYocoOrderPaidOnce,
  notificationDocumentId,
  type YocoWebhookHeaders,
  verifyYocoSignature,
  type PaymentOrder,
  type PaymentOrderStore,
  type PaymentOrderTransaction,
  type SuccessfulYocoPayment,
} from '../src/lib/server/yoco-webhook';
import {
  calculateRetryDelay,
  notificationMayHaveBeenAccepted,
  createManualRetryRecord,
  getManualRetryDecision,
  getNotificationRetryPolicy,
  isNotificationClaimCurrent,
  isProviderIdempotencyWindowExpired,
  NotificationDeliveryError,
  NOTIFICATION_CLAIM_LEASE_MS,
  processOutboxNotification,
  scanLegacyPendingPages,
  requiresPossibleDuplicateConfirmation,
  retryDeadLetterNotification,
  type NotificationFailure,
  type NotificationOutboxStore,
} from '../src/lib/server/notification-outbox';
import {
  createOrderConfirmationPayload,
  classifyNotificationEmailPayload,
  getOrCreateNotificationEmailPayload,
  isNotificationEmailPayload,
  RESEND_REQUEST_TIMEOUT_MS,
  sendResendEmail,
} from '../src/lib/server/notification-email';
import {
  getGuestAuthConfig,
  signGuestToken,
  verifyGuestCookie,
} from '../src/lib/server/guest-session';
import { hasAdminSession } from '../src/lib/server/admin-authorization';
import { isCronAuthorized } from '../src/lib/server/cron-authorization';
import { GET as processNotifications } from '../src/app/api/cron/process-notifications/route';
import { GET as listNotifications } from '../src/app/api/admin/notifications/route';
import { presentAdminNotification } from '../src/lib/server/notification-admin';
import { GET as getAdminOrders } from '../src/app/api/admin/orders/route';
import { GET as getAdminMonitoring } from '../src/app/api/admin/monitoring/route';
import { POST as retryNotification } from '../src/app/api/admin/notifications/[id]/retry/route';
import { getFirebaseClientConfigError } from '../src/firebase';
import {
  commitSafeLegacyPendingCursor,
  getSafeLegacyPendingCursor,
  mergeNotificationWorkBatch,
  MAX_NOTIFICATION_WORK_BATCH_SIZE,
} from '../src/lib/server/notification-outbox-firestore';

describe('Firebase client configuration diagnostics', () => {
  test('reports missing public config names without exposing values', () => {
    const error = getFirebaseClientConfigError({});

    assert.ok(error);
    assert.match(error, /NEXT_PUBLIC_FIREBASE_API_KEY/);
    assert.match(error, /NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN/);
    assert.match(error, /NEXT_PUBLIC_FIREBASE_PROJECT_ID/);
    assert.match(error, /NEXT_PUBLIC_FIREBASE_APP_ID/);
  });

  test('requires authDomain for popup auth but not email/password auth', () => {
    const config = { apiKey: 'present', authDomain: '', projectId: 'present', appId: 'present' };

    const passwordError = getFirebaseClientConfigError(config, ['apiKey']);
    const popupError = getFirebaseClientConfigError(config, ['apiKey', 'authDomain']);

    assert.equal(passwordError, null);
    assert.match(popupError || '', /NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN/);
  });
});

describe('admin product route authorization', () => {
  test('rejects unauthenticated requests without calling Firebase', async () => {
    let verifierCalled = false;
    const request = new NextRequest('http://localhost/api/admin/products');
    const response = await authorizeAdminRequest(request, async () => {
      verifierCalled = true;
      return { admin: true };
    });

    assert.equal(response?.status, 401);
    assert.equal(verifierCalled, false);
  });

  test('rejects invalid and non-admin sessions', async () => {
    const invalidRequest = new NextRequest('http://localhost/api/admin/products', {
      headers: { cookie: 'gg_admin_session=invalid-session' },
    });
    const invalidResponse = await authorizeAdminRequest(invalidRequest, async () => {
      throw new Error('invalid or revoked session');
    });
    assert.equal(invalidResponse?.status, 401);

    let revocationCheck: boolean | undefined;
    const nonAdminRequest = new NextRequest('http://localhost/api/admin/products', {
      headers: { cookie: 'gg_admin_session=valid-session' },
    });
    const nonAdminResponse = await authorizeAdminRequest(
      nonAdminRequest,
      async (_sessionCookie, checkRevoked) => {
        revocationCheck = checkRevoked;
        return { admin: false };
      }
    );
    assert.equal(nonAdminResponse?.status, 403);
    assert.equal(revocationCheck, true);
  });

  test('allows a verified admin session after checking revocation', async () => {
    let revocationCheck: boolean | undefined;
    const request = new NextRequest('http://localhost/api/admin/products', {
      headers: { cookie: 'gg_admin_session=valid-session' },
    });
    const response = await authorizeAdminRequest(request, async (_cookie, checkRevoked) => {
      revocationCheck = checkRevoked;
      return { admin: true };
    });

    assert.equal(response, null);
    assert.equal(revocationCheck, true);
  });
});

describe('Yoco webhook verification and idempotency', () => {
  const keyBytes = Buffer.from('local-test-webhook-key');
  const secret = `whsec_${keyBytes.toString('base64')}`;
  const nowSeconds = 1_800_000_000;
  const timestamp = String(nowSeconds);
  const deliveryId = 'delivery-test-1';
  const body = JSON.stringify({
    type: 'payment.succeeded',
    payload: {
      id: 'payment-test-1',
      status: 'succeeded',
      amount: 15900,
      currency: 'ZAR',
      metadata: { orderId: 'order-test-1', customerEmail: 'customer@example.test' },
    },
  });

  function sign(
    payload: string,
    id = deliveryId,
    requestTimestamp = timestamp,
    key = keyBytes
  ): string {
    const digest = createHmac('sha256', key)
      .update(`${id}.${requestTimestamp}.${payload}`)
      .digest('base64');
    return `v1,${digest}`;
  }

  const headers: YocoWebhookHeaders = {
    id: deliveryId,
    timestamp,
    signature: sign(body),
  };

  class MemoryPaymentStore implements PaymentOrderStore {
    deliveries = new Set<string>();
    orders = new Map<string, PaymentOrder>([
      ['order-test-1', { status: 'pending', totalCents: 15900, currency: 'ZAR' }],
    ]);
    notifications = new Map<string, {
      email: string;
      payload: ReturnType<typeof createOrderConfirmationPayload>;
    }>();
    failEnqueue = false;
    private transactionTail: Promise<void> = Promise.resolve();

    async runTransaction<T>(
      operation: (transaction: PaymentOrderTransaction) => Promise<T>
    ): Promise<T> {
      const previous = this.transactionTail;
      let release!: () => void;
      this.transactionTail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      const deliveries = new Set(this.deliveries);
      const orders = new Map(this.orders);
      const notifications = new Map(this.notifications);
      try {
        const result = await operation({
          async readDelivery(id) {
            return deliveries.has(id);
          },
          async readOrder(id) {
            return orders.get(id) || null;
          },
          async readNotification(id) {
            return notifications.has(id);
          },
          markPaid(id) {
            const order = orders.get(id);
            if (order) orders.set(id, { ...order, status: 'paid' });
          },
          recordDelivery(id) {
            deliveries.add(id);
          },
          enqueueNotification: (id, email, payload) => {
            if (this.failEnqueue) throw new Error('test outbox write failure');
            notifications.set(id, { email, payload });
          },
        });
        this.deliveries = deliveries;
        this.orders = orders;
        this.notifications = notifications;
        return result;
      } finally {
        release();
      }
    }
  }

  test('requires a valid whsec_ Base64 key and decodes it to the signing bytes', () => {
    assert.deepEqual(decodeYocoWebhookSecret(secret), keyBytes);
    assert.equal(decodeYocoWebhookSecret('test-secret'), null);
    assert.equal(decodeYocoWebhookSecret('whsec_not-base64!'), null);
    assert.equal(decodeYocoWebhookSecret('whsec_'), null);
  });

  test('accepts a valid versioned signature over the exact raw bytes', () => {
    assert.equal(verifyYocoSignature(body, headers, secret, nowSeconds), true);
    assert.equal(verifyYocoSignature(`${body} `, headers, secret, nowSeconds), false);
  });

  test('supports multiple signature candidates and rejects invalid candidates', () => {
    const valid = sign(body);
    assert.equal(
      verifyYocoSignature(body, { ...headers, signature: `v1,${Buffer.alloc(32).toString('base64')} ${valid}` }, secret, nowSeconds),
      true
    );
    assert.equal(
      verifyYocoSignature(body, { ...headers, signature: 'v2,AAAA' }, secret, nowSeconds),
      false
    );
    assert.equal(
      verifyYocoSignature(
        body,
        { ...headers, signature: `v1,${Buffer.alloc(32).toString('base64')}` },
        secret,
        nowSeconds
      ),
      false
    );
    assert.equal(
      verifyYocoSignature(body, { ...headers, signature: 'malformed' }, secret, nowSeconds),
      false
    );
  });

  test('rejects missing headers, a missing secret, malformed and stale timestamps', () => {
    assert.equal(verifyYocoSignature(body, headers, undefined, nowSeconds), false);
    assert.equal(verifyYocoSignature(body, { ...headers, id: null }, secret, nowSeconds), false);
    assert.equal(verifyYocoSignature(body, { ...headers, timestamp: 'bad' }, secret, nowSeconds), false);
    assert.equal(verifyYocoSignature(body, { ...headers, signature: null }, secret, nowSeconds), false);
    assert.equal(
      verifyYocoSignature(body, { ...headers, timestamp: String(nowSeconds - 181) }, secret, nowSeconds),
      false
    );
    assert.equal(
      verifyYocoSignature(body, { ...headers, timestamp: String(nowSeconds + 181) }, secret, nowSeconds),
      false
    );
  });

  test('allows a verified timestamp at the three-minute boundary', () => {
    const edgeTimestamp = String(nowSeconds + 180);
    assert.equal(
      verifyYocoSignature(body, {
        ...headers,
        timestamp: edgeTimestamp,
        signature: sign(body, deliveryId, edgeTimestamp),
      }, secret, nowSeconds),
      true
    );
  });

  test('accepts only payment.succeeded with payload status succeeded', () => {
    const event = JSON.parse(body);
    assert.deepEqual(getSuccessfulYocoPayment(event), {
      id: 'payment-test-1',
      status: 'succeeded',
      amount: 15900,
      currency: 'ZAR',
    });
    assert.equal(getSuccessfulYocoPayment({ ...event, type: 'payment.failed' }), null);
    assert.equal(
      getSuccessfulYocoPayment({
        ...event,
        payload: { ...event.payload, status: 'pending' },
      }),
      null
    );
  });

  test('atomically records payment, delivery ID, and notification intent once', async () => {
    const store = new MemoryPaymentStore();
    const payment: SuccessfulYocoPayment = getSuccessfulYocoPayment(JSON.parse(body))!;
    const first = await markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store);
    const duplicate = await markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store);

    assert.equal(first.status, 'paid');
    assert.equal(duplicate.status, 'duplicate_delivery');
    assert.equal(store.orders.get('order-test-1')?.status, 'paid');
    assert.equal(store.deliveries.size, 1);
    assert.equal(store.notifications.size, 1);
    assert.deepEqual(store.notifications.get('order-test-1')?.payload.to, ['customer@example.test']);
  });

  test('accepts a retry with a fresh signature timestamp but deduplicates its stable delivery ID', async () => {
    const retryTimestamp = String(nowSeconds + 10);
    const retryHeaders = {
      ...headers,
      timestamp: retryTimestamp,
      signature: sign(body, deliveryId, retryTimestamp),
    };
    assert.equal(verifyYocoSignature(body, retryHeaders, secret, nowSeconds), true);

    const store = new MemoryPaymentStore();
    const payment: SuccessfulYocoPayment = getSuccessfulYocoPayment(JSON.parse(body))!;
    await markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store);
    assert.equal(
      (await markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store)).status,
      'duplicate_delivery'
    );
    assert.equal(store.notifications.size, 1);
  });

  test('does not transition payment for incorrect amount or currency', async () => {
    for (const payment of [
      { id: 'payment-test-1', status: 'succeeded' as const, amount: 15901, currency: 'ZAR' },
      { id: 'payment-test-1', status: 'succeeded' as const, amount: 15900, currency: 'USD' },
    ]) {
      const store = new MemoryPaymentStore();
      const result = await markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, null, store);
      assert.equal(result.status, 'invalid');
      assert.equal(store.orders.get('order-test-1')?.status, 'pending');
    }
  });

  test('does not commit payment if the notification intent write fails, allowing retry', async () => {
    const store = new MemoryPaymentStore();
    store.failEnqueue = true;
    const payment: SuccessfulYocoPayment = getSuccessfulYocoPayment(JSON.parse(body))!;
    await assert.rejects(markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store));
    assert.equal(store.orders.get('order-test-1')?.status, 'pending');
    assert.equal(store.deliveries.size, 0);

    store.failEnqueue = false;
    assert.equal(
      (await markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store)).status,
      'paid'
    );
  });

  test('serializes concurrent duplicate deliveries to one payment transition and outbox write', async () => {
    const store = new MemoryPaymentStore();
    const payment: SuccessfulYocoPayment = getSuccessfulYocoPayment(JSON.parse(body))!;
    const results = await Promise.all([
      markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store),
      markYocoOrderPaidOnce(deliveryId, 'order-test-1', payment, 'customer@example.test', store),
    ]);
    assert.equal(results.filter((result) => result.status === 'paid').length, 1);
    assert.equal(results.filter((result) => result.status === 'duplicate_delivery').length, 1);
    assert.equal(store.notifications.size, 1);
    assert.equal(store.deliveries.size, 1);
  });
});

describe('notification outbox delivery', () => {
  const policy = {
    maxAttempts: 3,
    maxManualRetryCycles: 3,
    maxTotalAttempts: 32,
    baseDelayMs: 1_000,
    maxDelayMs: 2_500,
    jitterRatio: 0.2,
  };
  class MemoryOutboxStore implements NotificationOutboxStore {
    status: 'pending' | 'processing' | 'sent' | 'dead_letter' = 'pending';
    attempts = 0;
    totalAttempts = 0;
    nextAttemptAt = 0;
    claimToken: string | null = null;
    leaseUntil = 0;
    failures: NotificationFailure[] = [];
    payload?: ReturnType<typeof createOrderConfirmationPayload>;

    async claim(
      _id: string,
      token: string,
      now: number,
      leaseUntil: number,
      maxAttempts: number,
      maxTotalAttempts: number
    ) {
      const eligible =
        (this.status === 'pending' && this.nextAttemptAt <= now) ||
        (this.status === 'processing' && this.leaseUntil <= now);
      if (!eligible) return null;
      if (this.attempts >= maxAttempts || this.totalAttempts >= maxTotalAttempts) {
        this.status = 'dead_letter';
        return null;
      }
      this.attempts++;
      this.totalAttempts++;
      this.status = 'processing';
      this.claimToken = token;
      this.leaseUntil = leaseUntil;
      return {
        attempt: this.attempts,
        payload: this.payload,
        previousFirstAttemptAt: null,
        previousIdempotencyWindowStartedAt: null,
        previousLastAttemptAt: null,
        previousProviderOutcomeMayHaveBeenAccepted: false,
        previousAllowDuplicateAttemptOnce: false,
      };
    }

    async releaseClaim(_id: string, token: string) {
      if (this.status !== 'processing' || this.claimToken !== token) return false;
      this.attempts--;
      this.totalAttempts--;
      this.status = 'pending';
      this.claimToken = null;
      this.leaseUntil = 0;
      return true;
    }

    async markSent(_id: string, token: string, now: number) {
      if (!isNotificationClaimCurrent(this.status, this.claimToken, this.leaseUntil, token, now)) {
        return false;
      }
      this.status = 'sent';
      this.claimToken = null;
      this.nextAttemptAt = 0;
      return true;
    }

    async fail(_id: string, token: string, failure: NotificationFailure) {
      if (
        !isNotificationClaimCurrent(
          this.status,
          this.claimToken,
          this.leaseUntil,
          token,
          failure.occurredAt
        )
      ) {
        return false;
      }
      this.failures.push(failure);
      this.status = failure.status;
      this.nextAttemptAt = failure.nextAttemptAt || 0;
      this.claimToken = null;
      this.leaseUntil = 0;
      return true;
    }
  }

  test('uses exponential backoff with bounded jitter and a maximum delay', () => {
    assert.equal(calculateRetryDelay(1, policy, () => 0.5), 1_000);
    assert.equal(calculateRetryDelay(2, policy, () => 0.5), 2_000);
    assert.equal(calculateRetryDelay(3, policy, () => 0.5), 2_500);
    assert.equal(calculateRetryDelay(1, policy, () => 0), 800);
    assert.equal(calculateRetryDelay(1, policy, () => 1), 1_200);
    assert.equal(calculateRetryDelay(3, policy, () => 1), 2_500);
  });

  test('loads safe retry defaults and bounded settings', () => {
    assert.deepEqual(getNotificationRetryPolicy({}), {
      maxAttempts: 8,
      maxManualRetryCycles: 3,
      maxTotalAttempts: 32,
      baseDelayMs: 60_000,
      maxDelayMs: 21_600_000,
      jitterRatio: 0.2,
    });
    assert.deepEqual(
      getNotificationRetryPolicy({
        NOTIFICATION_MAX_ATTEMPTS: '4',
        NOTIFICATION_MAX_MANUAL_RETRY_CYCLES: '2',
        NOTIFICATION_MAX_TOTAL_ATTEMPTS: '10',
        NOTIFICATION_RETRY_BASE_DELAY_MS: '2000',
        NOTIFICATION_RETRY_MAX_DELAY_MS: '6000',
        NOTIFICATION_RETRY_JITTER_RATIO: '0.5',
      }),
      {
        maxAttempts: 4,
        maxManualRetryCycles: 2,
        maxTotalAttempts: 10,
        baseDelayMs: 2000,
        maxDelayMs: 6000,
        jitterRatio: 0.5,
      }
    );
    assert.equal(
      getNotificationRetryPolicy({ NOTIFICATION_RETRY_JITTER_RATIO: '9' }).jitterRatio,
      0.5
    );
    assert.deepEqual(
      getNotificationRetryPolicy({
        NOTIFICATION_MAX_ATTEMPTS: '99',
        NOTIFICATION_MAX_MANUAL_RETRY_CYCLES: '9',
        NOTIFICATION_MAX_TOTAL_ATTEMPTS: '999',
      }),
      {
        maxAttempts: 8,
        maxManualRetryCycles: 3,
        maxTotalAttempts: 32,
        baseDelayMs: 60_000,
        maxDelayMs: 21_600_000,
        jitterRatio: 0.2,
      }
    );
  });

  test('enforces manual retry-cycle and lifetime limits without resetting cumulative attempts', async () => {
    const now = 2_000_000_000_000;
    const retryable = {
      status: 'dead_letter',
      attempts: 8,
      totalAttempts: 8,
      retryGeneration: 0,
      manualRetryHistory: [],
      lastError: 'provider_rejected',
      providerOutcomeMayHaveBeenAccepted: false,
    };
    assert.equal(getManualRetryDecision(retryable, now, false, policy), 'retried');
    assert.equal(
      getManualRetryDecision({ ...retryable, retryGeneration: 3 }, now, false, policy),
      'retry_limit_reached'
    );
    assert.equal(
      getManualRetryDecision({ ...retryable, totalAttempts: 32 }, now, false, policy),
      'lifetime_limit_reached'
    );
    assert.equal(retryable.totalAttempts, 8);

    const lifetimeExhausted = new MemoryOutboxStore();
    lifetimeExhausted.totalAttempts = policy.maxTotalAttempts;
    assert.equal(
      await processOutboxNotification('outbox-id', lifetimeExhausted, async () => {}, {
        now,
        policy,
      }),
      false
    );
    assert.equal(lifetimeExhausted.status, 'dead_letter');
  });

  test('preserves ambiguity at automatic exhaustion and requires acknowledgement after 24 hours', async () => {
    const store = new MemoryOutboxStore();
    const now = 1_900_000_000_000;
    const failure = async () => {
      throw new NotificationDeliveryError('provider_network_error', false, true);
    };
    for (let attempt = 0; attempt < policy.maxAttempts; attempt++) {
      await assert.rejects(processOutboxNotification('outbox-id', store, failure, {
        now: attempt === 0 ? now : store.nextAttemptAt,
        policy,
        random: () => 0.5,
      }));
    }
    const finalFailure = store.failures[store.failures.length - 1];
    assert.equal(finalFailure.errorCode, 'provider_network_error');
    assert.equal(finalFailure.terminalReason, 'attempts_exhausted');
    assert.equal(finalFailure.providerOutcomeMayHaveBeenAccepted, true);

    const expiredNotification = {
      status: 'dead_letter',
      lastError: 'provider_network_error',
      providerOutcomeMayHaveBeenAccepted: true,
      firstAttemptAt: new Date(now),
      totalAttempts: 8,
      retryGeneration: 0,
      manualRetryHistory: [],
    };
    assert.equal(
      getManualRetryDecision(
        expiredNotification,
        now + 24 * 60 * 60 * 1000,
        false,
        policy
      ),
      'confirmation_required'
    );
    assert.equal(
      getManualRetryDecision(
        expiredNotification,
        now + 24 * 60 * 60 * 1000,
        true,
        policy
      ),
      'retried'
    );

    assert.equal(
      getManualRetryDecision({
        ...expiredNotification,
        firstAttemptAt: new Date(now),
        idempotencyWindowStartedAt: undefined,
      }, now + 60_000, false, policy),
      'confirmation_required'
    );
  });

  test('infers possible acceptance from legacy A.4.1 attempt history', () => {
    const legacy = {
      status: 'dead_letter',
      lastError: 'attempts_exhausted',
      finalProviderError: 'attempts_exhausted',
      attempts: 8,
      totalAttempts: 8,
      retryGeneration: 0,
      manualRetryHistory: [],
      attemptHistory: [{
        attempt: 8,
        attemptedAt: new Date(1_900_000_000_000),
        outcome: 'dead_letter',
        errorCode: 'attempts_exhausted',
        providerErrorCode: 'provider_network_error',
      }],
    };

    assert.equal(notificationMayHaveBeenAccepted(legacy), true);
    assert.equal(
      getManualRetryDecision(legacy, 2_000_000_000_000, false, policy),
      'confirmation_required'
    );
    assert.equal(
      getManualRetryDecision(legacy, 2_000_000_000_000, true, policy),
      'retried'
    );
  });

  test('records recovery reason and acknowledgement history', () => {
    assert.deepEqual(
      createManualRetryRecord([], 'admin-1', 123, 'Customer confirmed receipt missing', {
        terminalReason: 'attempts_exhausted',
        lastError: 'provider_network_error',
        providerOutcomeMayHaveBeenAccepted: true,
        confirmPossibleDuplicate: true,
      }),
      [{
        adminUid: 'admin-1',
        requestedAt: 123,
        reason: 'Customer confirmed receipt missing',
        previousTerminalReason: 'attempts_exhausted',
        previousProviderError: 'provider_network_error',
        providerOutcomeMayHaveBeenAccepted: true,
        confirmPossibleDuplicate: true,
      }]
    );
  });

  test('stops automatic retries outside the provider idempotency window', () => {
    assert.equal(isProviderIdempotencyWindowExpired(1_000, 1_000), false);
    assert.equal(
      isProviderIdempotencyWindowExpired(
        1_000,
        1_000 + 24 * 60 * 60 * 1000 - 5 * 60 * 1000
      ),
      true
    );
    assert.equal(requiresPossibleDuplicateConfirmation('dead_letter', 'provider_outcome_unknown', false), true);
    assert.equal(requiresPossibleDuplicateConfirmation('dead_letter', 'provider_outcome_unknown', true), false);
    assert.equal(requiresPossibleDuplicateConfirmation('error', 'legacy_failure_details_redacted', false), true);
  });

  test('schedules future retries, increases delays, and respects max attempts', async () => {
    const store = new MemoryOutboxStore();
    const now = 1_900_000_000_000;
    const failure = async () => {
      throw new NotificationDeliveryError('provider_network_error', false, true);
    };
    await assert.rejects(processOutboxNotification('outbox-id', store, failure, {
      now, policy, random: () => 0.5,
    }));
    assert.equal(store.status, 'pending');
    assert.equal(store.failures[0].nextAttemptAt, now + 1_000);
    await assert.rejects(processOutboxNotification('outbox-id', store, failure, {
      now: store.nextAttemptAt, policy, random: () => 0.5,
    }));
    assert.equal(store.failures[1].nextAttemptAt, now + 3_000);
    await assert.rejects(processOutboxNotification('outbox-id', store, failure, {
      now: store.nextAttemptAt, policy, random: () => 0.5,
    }));
    assert.equal(store.status, 'dead_letter');
    const finalFailure = store.failures[store.failures.length - 1];
    assert.equal(finalFailure.errorCode, 'provider_network_error');
    assert.equal(finalFailure.terminalReason, 'attempts_exhausted');
    assert.equal(finalFailure.providerOutcomeMayHaveBeenAccepted, true);
    assert.equal(finalFailure.nextAttemptAt, null);
  });

  test('permanent errors dead-letter immediately and future notifications are not claimed early', async () => {
    const permanentStore = new MemoryOutboxStore();
    await assert.rejects(processOutboxNotification('outbox-id', permanentStore, async () => {
      throw new NotificationDeliveryError('configuration_missing', true);
    }, { policy }));
    assert.equal(permanentStore.status, 'dead_letter');

    const delayedStore = new MemoryOutboxStore();
    const firstAttemptAt = Date.now();
    await assert.rejects(processOutboxNotification('outbox-id', delayedStore, async () => {
      throw new Error('transient');
    }, { now: firstAttemptAt, policy, random: () => 0.5 }));
    assert.equal(await processOutboxNotification('outbox-id', delayedStore, async () => {}, {
      now: firstAttemptAt + 999, policy,
    }), false);
  });

  test('uses a stable Resend idempotency key and does not reset a sent message', async () => {
    const store = new MemoryOutboxStore();
    const snapshot = createOrderConfirmationPayload('order-1', 'buyer@example.test', {
      items: [{ title: 'Snapshot item', quantity: 1, lineTotalCents: 500 }],
      totalCents: 500,
    });
    store.payload = snapshot;
    const keys: string[] = [];
    const payloads: Array<unknown> = [];
    const now = Date.now();
    await assert.rejects(processOutboxNotification('outbox-id', store, async (key, payload) => {
      keys.push(key);
      payloads.push(payload);
      throw new NotificationDeliveryError('provider_network_error', false, true);
    }, { now, policy, random: () => 0.5 }));
    assert.equal(await processOutboxNotification('outbox-id', store, async (key, payload) => {
      keys.push(key);
      payloads.push(payload);
    }, { now: store.nextAttemptAt, policy }), true);
    assert.deepEqual(keys, ['order-paid/outbox-id', 'order-paid/outbox-id']);
    assert.deepEqual(payloads, [snapshot, snapshot]);
    assert.equal(store.status, 'sent');
    assert.equal(store.totalAttempts, 2);
    assert.equal(await processOutboxNotification('outbox-id', store, async () => {}, {
      now: store.nextAttemptAt, policy,
    }), false);
  });

  test('classifies Resend concurrent and payload-mismatch 409 responses separately', async () => {
    const payload = createOrderConfirmationPayload('order-1', 'buyer@example.test', {});
    const responseFor = (name: string) => new Response(JSON.stringify({ name }), {
      status: 409,
      headers: { 'Content-Type': 'application/json' },
    });
    const concurrent = await sendResendEmail(
      payload,
      'order-paid/outbox-id',
      'test-key',
      async () => responseFor('concurrent_idempotent_requests')
    ).then(() => null, (error: unknown) => error);
    assert.ok(concurrent instanceof NotificationDeliveryError);
    assert.equal(concurrent.code, 'concurrent_idempotent_requests');
    assert.equal(concurrent.permanent, false);
    assert.equal(concurrent.providerOutcomeMayHaveBeenAccepted, true);
    assert.equal(concurrent.retryDelayMs, 30_000);
    assert.equal(concurrent.providerErrorCode, 'concurrent_idempotent_requests');

    const mismatch = await sendResendEmail(
      payload,
      'order-paid/outbox-id',
      'test-key',
      async () => responseFor('invalid_idempotent_request')
    ).then(() => null, (error: unknown) => error);
    assert.ok(mismatch instanceof NotificationDeliveryError);
    assert.equal(mismatch.code, 'provider_payload_mismatch');
    assert.equal(mismatch.permanent, true);
    assert.equal(mismatch.providerErrorCode, 'invalid_idempotent_request');

    const otherConflict = await sendResendEmail(
      payload,
      'order-paid/outbox-id',
      'test-key',
      async () => responseFor('some_other_conflict')
    ).then(() => null, (error: unknown) => error);
    assert.ok(otherConflict instanceof NotificationDeliveryError);
    assert.equal(otherConflict.code, 'provider_rejected');
    assert.equal(otherConflict.providerErrorCode, 'some_other_conflict');
  });

  test('uses the exact stored payload and idempotency key on repeated provider requests', async () => {
    const order = {
      customer: { name: 'Buyer' },
      items: [{ title: 'Original item', quantity: 1, lineTotalCents: 500 }],
      totalCents: 500,
    };
    const payload = createOrderConfirmationPayload('order-1', 'buyer@example.test', order);
    const storedBody = JSON.stringify(payload);
    order.items[0].title = 'Changed item';
    const requests: Array<{ key: string | null; body: string | null }> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({
        key: headers.get('Idempotency-Key'),
        body: typeof init?.body === 'string' ? init.body : null,
      });
      return new Response(null, { status: 200 });
    };
    await sendResendEmail(payload, 'order-paid/outbox-id', 'test-key', mockFetch);
    await sendResendEmail(payload, 'order-paid/outbox-id', 'test-key', mockFetch);
    assert.deepEqual(requests, [
      { key: 'order-paid/outbox-id', body: storedBody },
      { key: 'order-paid/outbox-id', body: storedBody },
    ]);
  });

  test('distinguishes absent, valid, partial and malformed email snapshots', () => {
    const valid = createOrderConfirmationPayload('order-1', 'buyer@example.test', {});
    assert.deepEqual(classifyNotificationEmailPayload({}), { kind: 'absent' });
    assert.deepEqual(classifyNotificationEmailPayload({ emailPayload: valid }), {
      kind: 'valid',
      payload: valid,
    });
    assert.deepEqual(classifyNotificationEmailPayload({
      emailPayload: { ...valid, html: '' },
    }), { kind: 'malformed' });
    assert.deepEqual(classifyNotificationEmailPayload({ emailPayload: null }), {
      kind: 'malformed',
    });
    assert.deepEqual(classifyNotificationEmailPayload({
      emailPayload: { to: ['buyer@example.test'], subject: 'Incomplete' },
    }), { kind: 'malformed' });
    assert.throws(
      () => getOrCreateNotificationEmailPayload(
        { ...valid, html: '' },
        'order-1',
        'buyer@example.test',
        { items: [{ title: 'Edited after payment' }] }
      ),
      (error: unknown) =>
        error instanceof NotificationDeliveryError &&
        error.code === 'notification_payload_malformed'
    );
  });

  test('times out provider requests as potentially ambiguous', async () => {
    const payload = createOrderConfirmationPayload('order-1', 'buyer@example.test', {});
    const mockFetch: typeof fetch = (_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'));
      }, { once: true });
    });
    const error = await sendResendEmail(
      payload,
      'order-paid/outbox-id',
      'test-key',
      mockFetch,
      5
    ).then(() => null, (caught: unknown) => caught);
    assert.ok(error instanceof NotificationDeliveryError);
    assert.equal(error.code, 'provider_timeout');
    assert.equal(error.providerOutcomeMayHaveBeenAccepted, true);
    assert.equal(RESEND_REQUEST_TIMEOUT_MS < NOTIFICATION_CLAIM_LEASE_MS, true);
  });

  test('bounds 409 response parsing by the provider request timeout', async () => {
    const payload = createOrderConfirmationPayload('order-1', 'buyer@example.test', {});
    const response = {
      ok: false,
      status: 409,
      clone: () => ({
        json: () => new Promise<never>(() => {}),
      }),
    } as unknown as Response;
    const error = await sendResendEmail(
      payload,
      'order-paid/outbox-id',
      'test-key',
      async () => response,
      5
    ).then(() => null, (caught: unknown) => caught);

    assert.ok(error instanceof NotificationDeliveryError);
    assert.equal(error.code, 'provider_timeout');
    assert.equal(error.providerOutcomeMayHaveBeenAccepted, true);
  });

  test('snapshots immutable receipt content and can build a snapshot for legacy records', () => {
    const legacy = {
      customer: { name: 'Buyer' },
      shippingAddress: { line1: '1 Main Street', city: 'Midrand' },
      items: [{ title: 'Original item', quantity: 1, lineTotalCents: 500 }],
      subtotalCents: 500,
      shippingCents: 0,
      totalCents: 500,
    };
    assert.equal(isNotificationEmailPayload(undefined), false);
    const snapshot = createOrderConfirmationPayload('order-1', 'buyer@example.test', legacy);
    legacy.items[0].title = 'Changed item';
    const legacySnapshot = getOrCreateNotificationEmailPayload(
      undefined,
      'order-1',
      'buyer@example.test',
      legacy
    );
    assert.equal(snapshot.html.includes('Original item'), true);
    assert.equal(snapshot.html.includes('Changed item'), false);
    assert.equal(isNotificationEmailPayload(legacySnapshot), true);
    const id = notificationDocumentId('order-1');
    assert.match(id, /^[a-f0-9]{64}$/);
    assert.equal(notificationDocumentId('order-1'), id);
  });

  test('two concurrent workers cannot claim the same active notification', async () => {
    const store = new MemoryOutboxStore();
    let sends = 0;
    const results = await Promise.all([
      processOutboxNotification('outbox-id', store, async () => { sends++; }),
      processOutboxNotification('outbox-id', store, async () => { sends++; }),
    ]);
    assert.equal(results.filter(Boolean).length, 1);
    assert.equal(sends, 1);
    assert.equal(store.attempts, 1);
  });

  test('releases a claim without counting an attempt when the worker deadline is reached', async () => {
    const store = new MemoryOutboxStore();
    let sends = 0;
    assert.equal(await processOutboxNotification('outbox-id', store, async () => {
      sends++;
    }, { canSend: () => false }), false);
    assert.equal(sends, 0);
    assert.equal(store.status, 'pending');
    assert.equal(store.attempts, 0);
    assert.equal(store.totalAttempts, 0);
    assert.equal(store.claimToken, null);
  });

  test('paginates legacy pending records beyond the first 100 without skipping them', async () => {
    const records = Array.from({ length: 250 }, (_value, index) => ({
      id: `record-${String(index).padStart(3, '0')}`,
      legacy: true,
    }));
    const processed = new Set<string>();
    let cursor: string | null = null;
    const readPage = async (after: string | null, pageSize: number) => {
      const start = after
        ? records.findIndex((record) => record.id === after) + 1
        : 0;
      const items = records.slice(start, start + pageSize);
      return {
        items,
        nextCursor: items.length > 0 ? items[items.length - 1].id : null,
        hasMore: start + items.length < records.length,
      };
    };
    const persistCursor = async (expected: string | null, next: string | null) => {
      if (cursor !== expected) return false;
      cursor = next;
      return true;
    };

    for (let cycle = 0; cycle < 20 && processed.size < records.length; cycle++) {
      const scanResult: {
        items: Array<{ id: string; legacy: boolean }>;
        cursor: string | null;
      } = await scanLegacyPendingPages<{ id: string; legacy: boolean }>({
        cursor,
        pageSize: 100,
        maxItems: 25,
        maxPages: 10,
        deadlineAt: 100,
        readPage,
        persistCursor,
        getId: (record) => record.id,
        isLegacy: (record) => record.legacy,
        now: () => 0,
      });
      cursor = scanResult.cursor;
      for (const record of scanResult.items) {
        processed.add(record.id);
        record.legacy = false;
      }
    }

    assert.equal(processed.size, 250);
    assert.equal(cursor, null);
  });

  test('does not advance beyond discovered legacy records omitted by the 25-item batch', () => {
    const legacy = Array.from({ length: 30 }, (_value, index) => ({
      id: `legacy-${String(index).padStart(2, '0')}`,
    }));
    const scanned = legacy.slice(0, MAX_NOTIFICATION_WORK_BATCH_SIZE);
    const batch = mergeNotificationWorkBatch([], scanned);
    const nextCursor = getSafeLegacyPendingCursor(
      null,
      scanned,
      batch.selectedLegacyIds,
      scanned[scanned.length - 1].id
    );

    assert.equal(batch.workBatch.length, 25);
    assert.equal(batch.selectedLegacyIds.size, 25);
    assert.equal(nextCursor, 'legacy-24');
  });

  test('indexed records consume batch capacity without skipping excluded legacy records', () => {
    const indexed = Array.from({ length: 5 }, (_value, index) => ({
      id: `indexed-${String(index).padStart(2, '0')}`,
    }));
    const legacy = Array.from({ length: 25 }, (_value, index) => ({
      id: `legacy-${String(index).padStart(2, '0')}`,
    }));
    const batch = mergeNotificationWorkBatch(indexed, legacy);
    const nextCursor = getSafeLegacyPendingCursor(
      null,
      legacy,
      batch.selectedLegacyIds,
      'legacy-24'
    );

    assert.equal(batch.workBatch.length, 25);
    assert.equal(batch.workBatch.filter((item) => item.id.startsWith('indexed-')).length, 5);
    assert.equal(batch.selectedLegacyIds.size, 20);
    assert.equal(nextCursor, 'legacy-19');
  });

  test('preserves pending, legacy, then expired-record overwrite ordering', () => {
    const pending = { id: 'same-id', source: 'pending' };
    const legacy = { id: 'same-id', source: 'legacy' };
    const expired = { id: 'same-id', source: 'expired' };
    const batch = mergeNotificationWorkBatch([pending], [legacy], [expired]);

    assert.equal(batch.documents.get('same-id')?.source, 'expired');
    assert.deepEqual([...batch.selectedLegacyIds], ['same-id']);
  });

  test('returns legacy records excluded by a mixed batch on the next cursor cycle', () => {
    const indexed = Array.from({ length: 5 }, (_value, index) => ({
      id: `indexed-${String(index).padStart(2, '0')}`,
    }));
    const allLegacy = Array.from({ length: 30 }, (_value, index) => ({
      id: `legacy-${String(index).padStart(2, '0')}`,
    }));
    const firstScan = allLegacy.slice(0, MAX_NOTIFICATION_WORK_BATCH_SIZE);
    const firstBatch = mergeNotificationWorkBatch(indexed, firstScan);
    const firstCursor = getSafeLegacyPendingCursor(
      null,
      firstScan,
      firstBatch.selectedLegacyIds,
      firstScan[firstScan.length - 1].id
    );
    assert.equal(firstCursor, 'legacy-19');
    if (firstCursor === null) throw new Error('Expected a cursor after selected records');
    const secondScan = allLegacy.filter((item) => item.id > firstCursor);
    const secondBatch = mergeNotificationWorkBatch([], secondScan);
    const secondCursor = getSafeLegacyPendingCursor(
      firstCursor,
      secondScan,
      secondBatch.selectedLegacyIds,
      null
    );

    assert.equal(secondBatch.workBatch.length, 10);
    assert.deepEqual(
      secondBatch.workBatch.map((item) => item.id),
      allLegacy.slice(20).map((item) => item.id)
    );
    assert.equal(secondCursor, null);
  });

  test('commits only the safe cursor boundary after batch selection', async () => {
    const candidates = Array.from({ length: 4 }, (_value, index) => ({
      id: `legacy-${index}`,
    }));
    const selected = new Set(['legacy-0', 'legacy-1', 'legacy-3']);
    let persistCalls = 0;
    let persistedArgs: { expected: string | null; next: string | null } | null = null;
    const nextCursor = getSafeLegacyPendingCursor(
      null,
      candidates,
      selected,
      'scan-end'
    );

    assert.equal(persistCalls, 0);
    assert.equal(nextCursor, 'legacy-1');
    await commitSafeLegacyPendingCursor(null, nextCursor, async (expected, next) => {
      persistCalls++;
      persistedArgs = { expected, next };
      return true;
    });
    assert.equal(persistCalls, 1);
    assert.deepEqual(persistedArgs, { expected: null, next: 'legacy-1' });
  });

  test('compare-and-set rejects a competing stale cursor update', async () => {
    let storedCursor: string | null = null;
    const compareAndSet = async (expected: string | null, next: string | null) => {
      if (storedCursor !== expected) return false;
      storedCursor = next;
      return true;
    };
    const results = await Promise.all([
      commitSafeLegacyPendingCursor(null, 'legacy-19', compareAndSet),
      commitSafeLegacyPendingCursor(null, 'legacy-24', compareAndSet),
    ]);

    assert.deepEqual(results.sort(), [false, true]);
    assert.ok(storedCursor === 'legacy-19' || storedCursor === 'legacy-24');
  });

  test('recovers expired leases and rejects stale worker completion', async () => {
    const store = new MemoryOutboxStore();
    const startedAt = Date.now();
    let releaseFirst!: () => void;
    let started!: () => void;
    const sendStarted = new Promise<void>((resolve) => { started = resolve; });
    const firstSend = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const firstWorker = processOutboxNotification('outbox-id', store, async () => {
      started();
      await firstSend;
      throw new NotificationDeliveryError('provider_timeout', false, true);
    }, { now: startedAt, policy });
    await sendStarted;
    const oldToken = store.claimToken;
    assert.equal(await processOutboxNotification('outbox-id', store, async () => {}, {
      now: startedAt + NOTIFICATION_CLAIM_LEASE_MS + 1, policy,
    }), true);
    assert.notEqual(store.claimToken, oldToken);
    releaseFirst();
    await assert.rejects(firstWorker);
    assert.equal(store.status, 'sent');
    assert.equal(store.attempts, 2);
    assert.equal(
      await store.fail('outbox-id', oldToken!, {
        attempt: 1,
        occurredAt: Date.now(),
        errorCode: 'provider_network_error',
        nextAttemptAt: Date.now() + 1_000,
        status: 'pending',
      }),
      false
    );
    assert.equal(store.status, 'sent');
  });

  test('records an admin retry once without creating a new notification', async () => {
    const history: Array<{ adminUid: string; requestedAt: number }> = [];
    let status = 'dead_letter';
    const store = {
      async retryDeadLetter(
        _id: string,
        adminUid: string,
        now: number,
        _confirmPossibleDuplicate: boolean,
        reason: string
      ) {
        if (status !== 'dead_letter') return 'not_dead_letter' as const;
        history.splice(0, history.length, ...createManualRetryRecord(history, adminUid, now, reason));
        status = 'pending';
        return 'retried' as const;
      },
    };
    assert.equal(
      await retryDeadLetterNotification(store, 'outbox-id', 'admin-uid', 100, false, 'Retry after review'),
      'retried'
    );
    assert.equal(await retryDeadLetterNotification(store, 'outbox-id', 'admin-uid', 101), 'not_dead_letter');
    assert.deepEqual(history, [{
      adminUid: 'admin-uid',
      requestedAt: 100,
      reason: 'Retry after review',
      previousTerminalReason: null,
      previousProviderError: null,
      providerOutcomeMayHaveBeenAccepted: false,
      confirmPossibleDuplicate: false,
    }]);
  });

  test('serializes concurrent manual retries so only one retry cycle is created', async () => {
    let status = 'dead_letter';
    const history: unknown[] = [];
    let transactionTail: Promise<void> = Promise.resolve();
    const store = {
      async retryDeadLetter(
        _id: string,
        adminUid: string,
        now: number,
        _confirmPossibleDuplicate: boolean,
        reason: string
      ) {
        const previous = transactionTail;
        let release!: () => void;
        transactionTail = new Promise<void>((resolve) => { release = resolve; });
        await previous;
        try {
          if (status !== 'dead_letter') return 'not_dead_letter' as const;
          history.push(...createManualRetryRecord([], adminUid, now, reason));
          status = 'pending';
          return 'retried' as const;
        } finally {
          release();
        }
      },
    };
    const results = await Promise.all([
      retryDeadLetterNotification(store, 'outbox-id', 'admin-a', 100, false, 'manual recovery'),
      retryDeadLetterNotification(store, 'outbox-id', 'admin-b', 101, false, 'manual recovery'),
    ]);
    assert.deepEqual(results.sort(), ['not_dead_letter', 'retried']);
    assert.equal(history.length, 1);
  });

  test('admin notification APIs reject unauthenticated callers', async () => {
    const listResponse = await listNotifications(
      new NextRequest('http://localhost/api/admin/notifications')
    );
    const id = 'a'.repeat(64);
    const retryResponse = await retryNotification(
      new NextRequest(`http://localhost/api/admin/notifications/${id}/retry`, { method: 'POST' }),
      { params: Promise.resolve({ id }) }
    );
    assert.equal(listResponse.status, 401);
    assert.equal(retryResponse.status, 401);
  });

  test('other privileged admin APIs reject direct unauthenticated calls', async () => {
    const ordersResponse = await getAdminOrders(
      new NextRequest('http://localhost/api/admin/orders')
    );
    const monitoringResponse = await getAdminMonitoring(
      new NextRequest('http://localhost/api/admin/monitoring')
    );
    assert.equal(ordersResponse.status, 401);
    assert.equal(monitoringResponse.status, 401);
  });

  test('admin notification listing never serializes recipient or message payload data', () => {
    const listed = presentAdminNotification('a'.repeat(64), {
      status: 'dead_letter',
      customerEmail: 'buyer@example.test',
      emailPayload: {
        to: ['buyer@example.test'],
        html: '<p>private receipt</p>',
      },
      lastError: 'provider_payload_mismatch',
      providerErrorCode: 'invalid_idempotent_request',
    });
    assert.equal('customerEmail' in listed, false);
    assert.equal('emailPayload' in listed, false);
    assert.equal(JSON.stringify(listed).includes('buyer@example.test'), false);
    assert.equal(JSON.stringify(listed).includes('private receipt'), false);
    assert.equal(listed.lastError, 'provider_payload_mismatch');
    assert.equal(listed.providerErrorCode, 'invalid_idempotent_request');
  });
});

describe('private-store gate authorization', () => {
  const previousLaunchMode = process.env.STORE_LAUNCH_MODE;
  const previousStoreSecret = process.env.STORE_SESSION_SECRET;

  test('denies a missing cookie and a forged admin cookie', async () => {
    process.env.STORE_LAUNCH_MODE = 'PRIVATE';
    delete process.env.STORE_SESSION_SECRET;
    const missing = await proxy(new NextRequest('http://localhost/catalog'));
    const forged = await proxy(
      new NextRequest('http://localhost/catalog', {
        headers: { cookie: 'gg_admin_session=forged' },
      })
    );
    assert.equal(missing.status, 307);
    assert.equal(forged.status, 307);

    const forgedAdminApi = await proxy(
      new NextRequest('http://localhost/api/admin/products', {
        headers: { cookie: 'gg_admin_session=forged' },
      })
    );
    assert.equal(forgedAdminApi.status, 200);
  });

  test('allows admin routes and signed guest sessions through the gate', async () => {
    process.env.STORE_LAUNCH_MODE = 'PRIVATE';
    process.env.STORE_SESSION_SECRET = 'local-test-store-secret';
    const adminRequest = new NextRequest('http://localhost/catalog', {
      headers: { cookie: 'gg_admin_session=verified' },
    });
    const adminResponse = await proxy(adminRequest);
    assert.equal(adminResponse.status, 307);

    const adminApiResponse = await proxy(
      new NextRequest('http://localhost/api/admin/products', {
        headers: { cookie: 'gg_admin_session=verified' },
      })
    );
    assert.equal(adminApiResponse.status, 200);

    const guestSecret = 'local-test-store-secret';
    const guestCookie = await signGuestToken(String(Date.now() + 60_000), guestSecret);
    const guestResponse = await proxy(
      new NextRequest('http://localhost/catalog', {
        headers: { cookie: `gg_guest_session=${guestCookie}` },
      })
    );
    assert.equal(guestResponse.status, 200);
  });

  test('handles missing, invalid and valid guest sessions in the proxy gate', async () => {
    process.env.STORE_LAUNCH_MODE = 'PRIVATE';

    const secret = 'local-test-store-secret';
    delete process.env.STORE_SESSION_SECRET;
    const missingSecret = await proxy(
      new NextRequest('http://localhost/catalog', {
        headers: { cookie: 'gg_guest_session=missing-config' },
      })
    );
    assert.equal(missingSecret.status, 307);

    process.env.STORE_SESSION_SECRET = secret;
    const missingSession = await proxy(
      new NextRequest('http://localhost/catalog')
    );
    assert.equal(missingSession.status, 307);

    const invalidSession = await proxy(
      new NextRequest('http://localhost/catalog', {
        headers: { cookie: 'gg_guest_session=invalid.signature' },
      })
    );
    assert.equal(invalidSession.status, 307);

    const validSession = await signGuestToken(String(Date.now() + 60_000), secret);
    const validResponse = await proxy(
      new NextRequest('http://localhost/catalog', {
        headers: { cookie: `gg_guest_session=${validSession}` },
      })
    );
    assert.equal(validResponse.status, 200);
    assert.equal(
      validResponse.headers.get('x-middleware-request-x-store-access'),
      'granted'
    );

    const expired = await signGuestToken(String(Date.now() - 60_000), secret);
    const expiredResponse = await proxy(
      new NextRequest('http://localhost/catalog', {
        headers: { cookie: `gg_guest_session=${expired}` },
      })
    );
    assert.equal(expiredResponse.status, 307);
  });

  test('requires the Firebase admin claim when validating admin cookies', async () => {
    assert.equal(await hasAdminSession('session', async () => ({ admin: true })), true);
    assert.equal(await hasAdminSession('session', async () => ({ admin: false })), false);
    assert.equal(await hasAdminSession('session', async () => { throw new Error('expired'); }), false);
  });

  test('restores launch mode after private-store tests', () => {
    if (previousLaunchMode === undefined) delete process.env.STORE_LAUNCH_MODE;
    else process.env.STORE_LAUNCH_MODE = previousLaunchMode;
    if (previousStoreSecret === undefined) delete process.env.STORE_SESSION_SECRET;
    else process.env.STORE_SESSION_SECRET = previousStoreSecret;
  });
});

describe('guest access configuration', () => {
  test('does not provide guest access when the access code is missing', () => {
    assert.equal(
      getGuestAuthConfig({ STORE_SESSION_SECRET: 'test-session-secret' }),
      null
    );
  });
});

describe('notification cron authorization', () => {
  test('fails closed for missing secrets, missing headers, wrong tokens, and malformed headers', () => {
    assert.equal(isCronAuthorized('Bearer test-cron-secret', undefined), false);
    assert.equal(isCronAuthorized(null, 'test-cron-secret'), false);
    assert.equal(isCronAuthorized('Bearer wrong-secret', 'test-cron-secret'), false);
    assert.equal(isCronAuthorized('test-cron-secret', 'test-cron-secret'), false);
    assert.equal(isCronAuthorized('Bearer  test-cron-secret', 'test-cron-secret'), false);
    assert.equal(isCronAuthorized('Bearer test-cron-secret extra', 'test-cron-secret'), false);
  });

  test('accepts a correct bearer token', () => {
    assert.equal(isCronAuthorized('Bearer test-cron-secret', 'test-cron-secret'), true);
  });

  test('rejects unauthorized route requests before initializing or claiming outbox records', async () => {
    const originalSecret = process.env.CRON_SECRET;
    try {
      delete process.env.CRON_SECRET;
      const missingSecret = await processNotifications(
        new NextRequest('http://localhost/api/cron/process-notifications', {
          headers: { authorization: 'Bearer test-cron-secret' },
        })
      );
      assert.equal(missingSecret.status, 401);

      process.env.CRON_SECRET = 'test-cron-secret';
      const markerOnly = await processNotifications(
        new NextRequest('http://localhost/api/cron/process-notifications', {
          headers: { 'x-vercel-cron': '1' },
        })
      );
      const missingBearer = await processNotifications(
        new NextRequest('http://localhost/api/cron/process-notifications')
      );
      const incorrectBearer = await processNotifications(
        new NextRequest('http://localhost/api/cron/process-notifications', {
          headers: { authorization: 'Bearer wrong-secret' },
        })
      );

      assert.equal(markerOnly.status, 401);
      assert.equal(missingBearer.status, 401);
      assert.equal(incorrectBearer.status, 401);
    } finally {
      if (originalSecret === undefined) delete process.env.CRON_SECRET;
      else process.env.CRON_SECRET = originalSecret;
    }
  });
});

describe('guest session secret configuration', () => {
  test('does not issue or accept a guest session when the session secret is missing', async () => {
    assert.equal(getGuestAuthConfig({ GUEST_ACCESS_CODE: 'test-access-code' }), null);
    const token = await signGuestToken('4102444800000', 'test-session-secret');
    assert.equal(await verifyGuestCookie(token, undefined), false);
  });
});
