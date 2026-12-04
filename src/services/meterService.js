const pool = require('../config/database');
const notificationService = require('./notificationService');
const {
  PRICING_CONFIG,
  calculateAPICallCost,
  calculateAITokenCost,
  calculateAITokenCostMicroCents,
  calculateTokenCost
} = require('../config/pricing');

class MeterService {
  /**
   * Validate idempotency key strictly: non-empty string, max 255 chars, safe characters
   */
  validateIdempotencyKey(idempotencyKey) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0) {
      const err = new Error('Missing or invalid idempotency_key. Must be a non-empty string.');
      err.statusCode = 400;
      throw err;
    }
    if (idempotencyKey.length > 255) {
      const err = new Error('Invalid idempotency_key: exceeds maximum length of 255 characters.');
      err.statusCode = 400;
      throw err;
    }
    if (!/^[A-Za-z0-9._:-]{1,255}$/.test(idempotencyKey)) {
      const err = new Error(
        'Invalid idempotency_key: only alphanumeric characters, ".", "_", ":", and "-" are allowed.'
      );
      err.statusCode = 400;
      throw err;
    }
  }

  /**
   * Validate input parameters strictly
   */
  validateUsageInput(tenantId, usageType, quantity, idempotencyKey, metadata = {}) {
    if (!tenantId || typeof tenantId !== 'string') {
      const err = new Error('Invalid or missing tenant_id');
      err.statusCode = 400;
      throw err;
    }

    const validUsageTypes = ['api_call', 'ai_tokens'];
    if (!usageType || !validUsageTypes.includes(usageType)) {
      const err = new Error(`Invalid usage_type: "${usageType}". Must be one of: ${validUsageTypes.join(', ')}`);
      err.statusCode = 400;
      throw err;
    }

    // Strict positive integer validation: reject floats, negative numbers, 0, strings, NaN, Infinity
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
      const err = new Error(`Quantity must be a positive integer greater than zero. Received: ${quantity}`);
      err.statusCode = 400;
      throw err;
    }

    // Strict idempotency key validation: length (1..255) and safe character set
    this.validateIdempotencyKey(idempotencyKey);

    if (metadata !== undefined && metadata !== null && (typeof metadata !== 'object' || Array.isArray(metadata))) {
      const err = new Error('Invalid metadata: must be a JSON object.');
      err.statusCode = 400;
      throw err;
    }

    // Strict token breakdown validation if metadata contains token fields or aliases
    if (metadata && typeof metadata === 'object') {
      const tokenFields = [
        'input_tokens',
        'input',
        'cached_input_tokens',
        'cached_input',
        'cached_tokens',
        'output_tokens',
        'output',
        'reasoning_tokens',
        'reasoning',
      ];
      for (const field of tokenFields) {
        if (metadata[field] !== undefined && metadata[field] !== null) {
          if (typeof metadata[field] !== 'number' || !Number.isInteger(metadata[field]) || metadata[field] < 0) {
            const err = new Error(`Invalid metadata.${field}: "${metadata[field]}". Must be a non-negative integer.`);
            err.statusCode = 400;
            throw err;
          }
        }
      }
    }
  }

  /**
   * Parse raw metadata into an object safely.
   * @private
   */
  _parseMetadata(metadata) {
    if (!metadata) return {};
    if (typeof metadata === 'string') {
      try {
        const parsed = JSON.parse(metadata);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (_err) {
        return {};
      }
    }
    return typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {};
  }

  /**
   * Build canonical billable payload representation.
   * Normalization rules:
   * - Absent/null token fields normalize to 0 (matching 0 values).
   * - Token aliases (input, cached_input, cached_tokens, output, reasoning) normalize to canonical *_tokens keys.
   * - Other billing-affecting fields (model, tier, currency, billing_unit, unit_price_cents) normalize absent/null to null.
   */
  canonicalizeBillablePayload(usageType, quantity, metadata = {}) {
    const meta = this._parseMetadata(metadata);
    const toIntOrZero = (val) => (val === undefined || val === null ? 0 : Number(val));
    const toStrOrNull = (val) => (val === undefined || val === null || val === '' ? null : String(val).trim().toLowerCase());
    const toNumOrNull = (val) => (val === undefined || val === null ? null : Number(val));

    return {
      usage_type: usageType,
      quantity: Number(quantity),
      input_tokens: toIntOrZero(meta.input_tokens ?? meta.input),
      cached_input_tokens: toIntOrZero(meta.cached_input_tokens ?? meta.cached_input ?? meta.cached_tokens),
      output_tokens: toIntOrZero(meta.output_tokens ?? meta.output),
      reasoning_tokens: toIntOrZero(meta.reasoning_tokens ?? meta.reasoning),
      model: toStrOrNull(meta.model),
      tier: toStrOrNull(meta.tier),
      currency: toStrOrNull(meta.currency),
      billing_unit: toStrOrNull(meta.billing_unit),
      unit_price_cents: toNumOrNull(meta.unit_price_cents),
    };
  }

  /**
   * Normalize metadata for persistence so stored events use the same canonical rules as comparisons.
   */
  normalizeMetadataForStorage(usageType, metadata = {}) {
    const meta = { ...this._parseMetadata(metadata) };
    if (usageType === 'ai_tokens') {
      const canonical = this.canonicalizeBillablePayload(usageType, 0, meta);
      delete meta.input;
      delete meta.cached_input;
      delete meta.cached_tokens;
      delete meta.output;
      delete meta.reasoning;
      meta.input_tokens = canonical.input_tokens;
      meta.cached_input_tokens = canonical.cached_input_tokens;
      meta.output_tokens = canonical.output_tokens;
      meta.reasoning_tokens = canonical.reasoning_tokens;
    }
    return meta;
  }

  /**
   * Check if an existing event payload matches the incoming request using canonical billable fields.
   */
  isMatchingPayload(existingEvent, incomingUsageType, incomingQuantity, incomingMetadata = {}) {
    const existingCanonical = this.canonicalizeBillablePayload(
      existingEvent.usage_type,
      parseInt(existingEvent.quantity, 10),
      existingEvent.metadata
    );
    const incomingCanonical = this.canonicalizeBillablePayload(
      incomingUsageType,
      incomingQuantity,
      incomingMetadata
    );

    const keys = Object.keys(existingCanonical);
    for (const key of keys) {
      if (existingCanonical[key] !== incomingCanonical[key]) {
        return false;
      }
    }
    return true;
  }

  /**
   * Record a usage event with atomic idempotency and concurrency-safe quota enforcement
   * @param {string} tenantId - Tenant UUID
   * @param {string} usageType - Type of usage ('api_call' or 'ai_tokens')
   * @param {number} quantity - Quantity of usage (positive integer)
   * @param {string} idempotencyKey - Unique key for idempotency
   * @param {Object} metadata - Additional metadata
   * @returns {Object} - Result with status and data
   */
  async recordUsage(tenantId, usageType, quantity, idempotencyKey, metadata = {}) {
    // 1. Strict input validation
    this.validateUsageInput(tenantId, usageType, quantity, idempotencyKey, metadata);

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      // 2. Check for duplicate idempotency key
      const duplicateCheck = await client.query(
        'SELECT id, tenant_id, usage_type, quantity, metadata, created_at FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
        [tenantId, idempotencyKey]
      );

      if (duplicateCheck.rows.length > 0) {
        await client.query('ROLLBACK');
        const existing = duplicateCheck.rows[0];

        // Check for conflicting retry with same key but different payload
        if (!this.isMatchingPayload(existing, usageType, quantity, metadata)) {
          return {
            status: 'conflict',
            statusCode: 409,
            message: `Idempotency conflict: key "${idempotencyKey}" already used with different payload (existing: ${existing.usage_type} qty=${existing.quantity}, requested: ${usageType} qty=${quantity})`
          };
        }

        return {
          status: 'duplicate',
          statusCode: 200,
          message: 'Usage event already recorded',
          data: existing
        };
      }

      // 3. Concurrency-safe quota check (locks the tenant row using FOR UPDATE)
      const quotaCheck = await this.checkQuota(client, tenantId, usageType, quantity);

      if (!quotaCheck.allowed) {
        await client.query('ROLLBACK');
        return {
          status: 'rejected',
          message: quotaCheck.message,
          statusCode: quotaCheck.statusCode,
          quotaInfo: quotaCheck.quotaInfo
        };
      }

      // 4. Insert new usage event with canonically normalized metadata
      const normalizedMetadata = this.normalizeMetadataForStorage(usageType, metadata);
      const insertResult = await client.query(
        `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, metadata)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [tenantId, usageType, quantity, idempotencyKey, JSON.stringify(normalizedMetadata)]
      );

      await client.query('COMMIT');

      return {
        status: 'success',
        statusCode: 201,
        message: 'Usage event recorded',
        data: insertResult.rows[0]
      };

    } catch (error) {
      await client.query('ROLLBACK');

      // 5. Handle race condition: concurrent insert with same (tenant_id, idempotency_key)
      if (error.code === '23505' && (error.constraint?.includes('idempotency') || error.detail?.includes('idempotency'))) {
        try {
          const raceCheck = await pool.query(
            'SELECT id, tenant_id, usage_type, quantity, metadata, created_at FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
            [tenantId, idempotencyKey]
          );

          if (raceCheck.rows.length > 0) {
            const existing = raceCheck.rows[0];
            if (!this.isMatchingPayload(existing, usageType, quantity, metadata)) {
              return {
                status: 'conflict',
                statusCode: 409,
                message: `Idempotency conflict: key "${idempotencyKey}" already used with different payload`
              };
            }
            return {
              status: 'duplicate',
              statusCode: 200,
              message: 'Usage event already recorded',
              data: existing
            };
          }
        } catch (raceErr) {
          console.error('Error resolving idempotency race condition:', raceErr);
        }
      }

      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Concurrency-safe quota check: uses row-level lock on the tenant
   * and deduplicates usage alerts per tenant, billing period, and metric type
   * @param {Object} client - Database client in active transaction
   * @param {string} tenantId - Tenant UUID
   * @param {string} usageType - Type of usage ('api_call' or 'ai_tokens')
   * @param {number} requestedQuantity - Requested quantity (positive integer)
   * @returns {Object} - Quota check result
   */
  async checkQuota(client, tenantId, usageType, requestedQuantity) {
    // 1. Inspect tenant and plan quota parameters
    const tenantQuery = `
      SELECT t.id, t.name, t.email, t.plan_id, p.api_calls_limit, p.ai_tokens_limit, p.allow_overage
      FROM tenants t
      JOIN plans p ON t.plan_id = p.id
      WHERE t.id = $1 AND t.status = 'active'
    `;

    const tenantResult = await client.query(tenantQuery, [tenantId]);

    if (tenantResult.rows.length === 0) {
      return {
        allowed: false,
        message: 'Tenant not found or inactive',
        statusCode: 404
      };
    }

    const tenant = tenantResult.rows[0];

    // For plans without overage (e.g. Free tier), acquire an exclusive row-lock on tenant
    // to strictly serialize quota evaluations without race conditions.
    // For Pro/Enterprise tiers where overage is permitted, lock-free evaluation permits high-throughput concurrent writes.
    if (!tenant.allow_overage) {
      await client.query('SELECT 1 FROM tenants WHERE id = $1 FOR UPDATE', [tenantId]);
    }

    const limit = usageType === 'api_call' ? tenant.api_calls_limit : tenant.ai_tokens_limit;

    // Get current usage for the current month
    const billingPeriod = new Date().toISOString().substring(0, 7); // 'YYYY-MM'

    const usageQuery = `
      SELECT COALESCE(SUM(quantity), 0) as total_usage
      FROM usage_events
      WHERE tenant_id = $1
        AND usage_type = $2
        AND created_at >= date_trunc('month', CURRENT_TIMESTAMP)
    `;

    const usageResult = await client.query(usageQuery, [tenantId, usageType]);
    const committedUsage = parseInt(usageResult.rows[0].total_usage, 10);

    // Sum currently active, unexpired pending reservations
    const reservationQuery = `
      SELECT COALESCE(SUM(reserved_units), 0) as total_reserved
      FROM quota_reservations
      WHERE tenant_id = $1
        AND usage_type = $2
        AND status = 'pending'
        AND expires_at > CURRENT_TIMESTAMP
        AND created_at >= date_trunc('month', CURRENT_TIMESTAMP)
    `;
    let activeReserved = 0;
    try {
      const reservationResult = await client.query(reservationQuery, [tenantId, usageType]);
      activeReserved = parseInt(reservationResult.rows[0].total_reserved, 10);
    } catch (_) {
      // Graceful fallback during schema initialization
    }

    const currentUsage = committedUsage + activeReserved;
    const newUsage = currentUsage + requestedQuantity;

    // Deduplicated alerts per (tenant_id, alert_type, billing_period, metric_type)
    const threshold80 = limit * 0.8;
    if (newUsage >= threshold80) {
      const alertType = newUsage >= limit ? '100_percent' : '80_percent';

      try {
        const alertRes = await client.query(
          `INSERT INTO usage_alerts (tenant_id, alert_type, billing_period, metric_type) 
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (tenant_id, alert_type, billing_period, metric_type) DO NOTHING
           RETURNING id`,
          [tenantId, alertType, billingPeriod, usageType]
        );
        if (alertRes.rows.length > 0) {
          // Asynchronously dispatch real notifications (outbound webhooks / email)
          notificationService.dispatchUsageAlert({
            tenantId,
            tenantName: tenant.name,
            tenantEmail: tenant.email,
            alertType,
            metricType: usageType,
            billingPeriod,
            currentUsage: newUsage,
            limit
          }).catch(notifErr => {
            console.error('Error dispatching usage alert notification:', notifErr.message);
          });
        }
      } catch (err) {
        // Silently ignore if already recorded
      }
    }

    // Check if requested usage would exceed limit
    if (newUsage > limit) {
      if (!tenant.allow_overage) {
        const remaining = limit - currentUsage;

        return {
          allowed: false,
          message: `Quota exceeded. Current usage: ${currentUsage}, Limit: ${limit}, Requested: ${requestedQuantity}`,
          statusCode: currentUsage >= limit ? 429 : 402, // 429 if already at limit, 402 if would exceed
          quotaInfo: {
            currentUsage,
            committedUsage,
            activeReserved,
            limit,
            requested: requestedQuantity,
            remaining: Math.max(0, remaining)
          }
        };
      }
    }

    return {
      allowed: true,
      quotaInfo: {
        currentUsage,
        committedUsage,
        activeReserved,
        limit,
        requested: requestedQuantity,
        remaining: Math.max(0, limit - newUsage)
      }
    };
  }


  /**
   * Atomically reserve quota units for an in-flight operation (e.g. AI generation)
   * Prevents concurrent quota depletion and protects against unbillable provider costs.
   */
  async createReservation({
    tenantId,
    usageType = 'ai_tokens',
    reservedTokens,
    idempotencyKey,
    metadata = {},
    ttlSeconds = 300
  }) {
    if (!tenantId || typeof tenantId !== 'string') {
      const err = new Error('Invalid or missing tenant_id');
      err.statusCode = 400;
      throw err;
    }

    if (typeof reservedTokens !== 'number' || !Number.isInteger(reservedTokens) || reservedTokens <= 0) {
      const err = new Error(`Reserved tokens must be a positive integer. Received: ${reservedTokens}`);
      err.statusCode = 400;
      throw err;
    }

    this.validateIdempotencyKey(idempotencyKey);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Serialize all quota reservation transactions for the same tenant using a transaction-scoped
      // advisory lock so concurrent requests cannot deadlock on tuple/FK locks (40P01).
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenantId]);

      // 1. Check if an active or settled reservation already exists with this idempotency key
      const existingRes = await client.query(
        `SELECT id, tenant_id, usage_type, reserved_units, actual_units, status, expires_at,
                (expires_at <= CURRENT_TIMESTAMP) AS is_expired,
                metadata, response_payload, created_at
         FROM quota_reservations
         WHERE tenant_id = $1 AND idempotency_key = $2
         FOR UPDATE`,
        [tenantId, idempotencyKey]
      );

      if (existingRes.rows.length > 0) {
        const existing = existingRes.rows[0];

        // If settled, return existing reservation so caller can return cached result
        if (existing.status === 'settled') {
          await client.query('ROLLBACK');
          return {
            allowed: true,
            status: 'settled',
            reservation: existing,
            responsePayload: existing.response_payload
          };
        }

        // If pending and unexpired, return 409 conflict: request already in progress
        if (existing.status === 'pending' && !existing.is_expired) {
          await client.query('ROLLBACK');
          return {
            allowed: false,
            status: 'conflict',
            statusCode: 409,
            message: `AI generation is already in progress for idempotency key "${idempotencyKey}". Please retry after completion.`
          };
        }

        // If cancelled, released, or expired, we re-evaluate quota for reopening
        const quotaCheck = await this.checkQuota(client, tenantId, usageType, reservedTokens);
        if (!quotaCheck.allowed) {
          await client.query('ROLLBACK');
          return quotaCheck;
        }

        const updateResult = await client.query(
          `UPDATE quota_reservations
           SET status = 'pending',
               reserved_units = $1,
               actual_units = NULL,
               response_payload = NULL,
               metadata = $2,
               expires_at = CURRENT_TIMESTAMP + ($3 || ' seconds')::INTERVAL,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $4
           RETURNING *`,
          [reservedTokens, JSON.stringify(metadata), ttlSeconds, existing.id]
        );

        await client.query('COMMIT');
        return {
          allowed: true,
          status: 'pending',
          reservation: updateResult.rows[0]
        };
      }

      // 2. Also check if already recorded in usage_events directly
      const existingEvent = await client.query(
        'SELECT id, tenant_id, usage_type, quantity, metadata, created_at FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
        [tenantId, idempotencyKey]
      );
      if (existingEvent.rows.length > 0) {
        await client.query('ROLLBACK');
        return {
          allowed: true,
          status: 'settled',
          usageEvent: existingEvent.rows[0]
        };
      }

      // 3. Atomically check quota against (committed usage + active pending reservations)
      const quotaCheck = await this.checkQuota(client, tenantId, usageType, reservedTokens);
      if (!quotaCheck.allowed) {
        await client.query('ROLLBACK');
        return quotaCheck;
      }

      // 4. Insert durable reservation
      const insertResult = await client.query(
        `INSERT INTO quota_reservations (
           tenant_id, usage_type, reserved_units, idempotency_key, status, expires_at, metadata
         ) VALUES ($1, $2, $3, $4, 'pending', CURRENT_TIMESTAMP + ($5 || ' seconds')::INTERVAL, $6)
         RETURNING *`,
        [tenantId, usageType, reservedTokens, idempotencyKey, ttlSeconds, JSON.stringify(metadata)]
      );

      await client.query('COMMIT');
      return {
        allowed: true,
        status: 'pending',
        reservation: insertResult.rows[0]
      };

    } catch (error) {
      await client.query('ROLLBACK');

      // Handle race condition on duplicate idempotency key
      if (error.code === '23505' && (error.constraint?.includes('idempotency') || error.detail?.includes('idempotency'))) {
        try {
          const raceCheck = await pool.query(
            'SELECT * FROM quota_reservations WHERE tenant_id = $1 AND idempotency_key = $2',
            [tenantId, idempotencyKey]
          );
          if (raceCheck.rows.length > 0) {
            const existing = raceCheck.rows[0];
            if (existing.status === 'settled') {
              return {
                allowed: true,
                status: 'settled',
                reservation: existing,
                responsePayload: existing.response_payload
              };
            }
            return {
              allowed: false,
              status: 'conflict',
              statusCode: 409,
              message: `AI generation is already in progress for idempotency key "${idempotencyKey}".`
            };
          }
        } catch (_) { }
      }

      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Settle an active reservation with actual measured token consumption.
   * Atomically:
   * 1. Records usage event in usage_events with full breakdown metadata
   * 2. Transitions reservation to 'settled' status with actual_units and response_payload
   * 3. Releases unused quota budget back into tenant pool
   */
  async settleReservation({
    reservationId,
    tenantId,
    actualTokens,
    metadata = {},
    responsePayload = null,
    overrunPolicy = 'additional_reservation_or_debt'
  }) {
    if (typeof actualTokens !== 'number' || !Number.isInteger(actualTokens) || actualTokens < 0) {
      const err = new Error(`Actual tokens must be a non-negative integer. Received: ${actualTokens}`);
      err.statusCode = 400;
      throw err;
    }

    const client = await pool.connect();
    let committed = false;
    try {
      await client.query('BEGIN');

      // Serialize reservation creation, expiry, and settlement per tenant
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [tenantId]);

      // Lock reservation row and evaluate expiry atomically inside the transaction
      const resQuery = await client.query(
        `SELECT *, (expires_at <= CURRENT_TIMESTAMP) AS is_expired
         FROM quota_reservations
         WHERE id = $1 AND tenant_id = $2
         FOR UPDATE`,
        [reservationId, tenantId]
      );

      if (resQuery.rows.length === 0) {
        const err = new Error(`Reservation "${reservationId}" not found for tenant`);
        err.statusCode = 404;
        throw err;
      }

      const reservation = resQuery.rows[0];

      if (reservation.status === 'settled') {
        const existingUsage = await client.query(
          'SELECT * FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
          [tenantId, reservation.idempotency_key]
        );
        await client.query('COMMIT');
        committed = true;
        return {
          status: 'success',
          reservation,
          usageEvent: existingUsage.rows[0] || null,
          responsePayload: reservation.response_payload,
          idempotentReplay: true
        };
      }

      if (reservation.status === 'expired' || (reservation.status === 'pending' && reservation.is_expired)) {
        if (reservation.status === 'pending') {
          await client.query(
            `UPDATE quota_reservations
             SET status = 'expired',
                 updated_at = CURRENT_TIMESTAMP
             WHERE id = $1`,
            [reservationId]
          );
          await client.query('COMMIT');
          committed = true;
        }
        const err = new Error('Reservation expired before settlement and cannot be settled concurrently.');
        err.statusCode = 409;
        err.code = 'RESERVATION_EXPIRED';
        throw err;
      }

      if (reservation.status !== 'pending') {
        const err = new Error(`Cannot settle reservation in status "${reservation.status}".`);
        err.statusCode = 409;
        err.code = 'RESERVATION_NOT_PENDING';
        throw err;
      }

      // Enforce actualTokens against reserved_units with an explicit overrun policy
      let settlementPolicy = 'within_reservation';
      let effectiveReservedUnits = reservation.reserved_units;
      let overrunTokens = 0;

      if (actualTokens > reservation.reserved_units) {
        const excessTokens = actualTokens - reservation.reserved_units;
        const extraQuota = await this.checkQuota(client, tenantId, reservation.usage_type, excessTokens);

        if (extraQuota.allowed) {
          const wouldExceedPlanLimit =
            extraQuota.quotaInfo &&
            extraQuota.quotaInfo.currentUsage + excessTokens > extraQuota.quotaInfo.limit;
          settlementPolicy = wouldExceedPlanLimit ? 'overage_authorized' : 'additional_reservation';
          effectiveReservedUnits = actualTokens;
          overrunTokens = wouldExceedPlanLimit ? excessTokens : 0;
        } else {
          if (overrunPolicy === 'strict_cap') {
            const err = new Error(
              extraQuota.message ||
                `Actual usage (${actualTokens}) exceeds reserved quota (${reservation.reserved_units}) and no additional quota is available.`
            );
            err.statusCode = extraQuota.statusCode || 402;
            err.code = 'RESERVATION_OVERRUN_REJECTED';
            err.quotaInfo = extraQuota.quotaInfo;
            throw err;
          }
          // Default explicit policy for already-executed external AI calls: record billable debt
          settlementPolicy = 'recorded_debt';
          overrunTokens = excessTokens;
        }
      }

      // Never overwrite an existing unrelated usage event on an idempotency collision
      const collisionCheck = await client.query(
        `SELECT id FROM usage_events
         WHERE tenant_id = $1 AND idempotency_key = $2
         FOR UPDATE`,
        [tenantId, reservation.idempotency_key]
      );

      if (collisionCheck.rows.length > 0) {
        const err = new Error(
          `Idempotency conflict: usage event with key "${reservation.idempotency_key}" already exists; refusing to overwrite existing billing record.`
        );
        err.statusCode = 409;
        err.code = 'IDEMPOTENCY_CONFLICT';
        throw err;
      }

      // Normalize metadata and attach explicit settlement policy details
      const normalizedMetadata = this.normalizeMetadataForStorage(reservation.usage_type, {
        ...metadata,
        settlement_policy: settlementPolicy,
        reserved_units: reservation.reserved_units,
        ...(overrunTokens > 0 ? { overrun_tokens: overrunTokens } : {}),
        ...(settlementPolicy === 'recorded_debt' ? { quota_overrun: true } : {})
      });

      // Insert into usage_events without ON CONFLICT DO UPDATE
      const usageInsert = await client.query(
        `INSERT INTO usage_events (tenant_id, usage_type, quantity, idempotency_key, metadata)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING *`,
        [tenantId, reservation.usage_type, actualTokens, reservation.idempotency_key, JSON.stringify(normalizedMetadata)]
      );

      // Attach usage_recorded and settlement policy to responsePayload before persisting
      let finalResponsePayload = responsePayload;
      if (finalResponsePayload && typeof finalResponsePayload === 'object') {
        finalResponsePayload = {
          ...finalResponsePayload,
          billing_info: {
            ...(finalResponsePayload.billing_info || {}),
            reserved_tokens: effectiveReservedUnits,
            settlement_policy: settlementPolicy,
            ...(overrunTokens > 0 ? { overrun_tokens: overrunTokens } : {}),
            usage_recorded: usageInsert.rows[0]
          }
        };
      }

      const mergedResMetadata = {
        ...(reservation.metadata && typeof reservation.metadata === 'object' ? reservation.metadata : {}),
        settlement_policy: settlementPolicy,
        overrun_tokens: overrunTokens
      };

      // Update reservation to 'settled'
      const updateRes = await client.query(
        `UPDATE quota_reservations
         SET status = 'settled',
             reserved_units = $1,
             actual_units = $2,
             response_payload = $3,
             metadata = $4,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5
         RETURNING *`,
        [
          effectiveReservedUnits,
          actualTokens,
          finalResponsePayload ? JSON.stringify(finalResponsePayload) : null,
          JSON.stringify(mergedResMetadata),
          reservationId
        ]
      );

      await client.query('COMMIT');
      committed = true;

      return {
        status: 'success',
        usageEvent: usageInsert.rows[0],
        reservation: updateRes.rows[0],
        responsePayload: finalResponsePayload,
        settlementPolicy,
        overrunTokens
      };

    } catch (error) {
      if (!committed) {
        await client.query('ROLLBACK');
      }
      throw error;
    } finally {
      client.release();
    }
  }

  /**
   * Release or cancel a pending quota reservation (e.g. when external AI provider fails)
   * Unused reserved tokens are immediately returned to tenant quota.
   */
  async releaseReservation(reservationId, tenantId, status = 'cancelled', reason = '') {
    try {
      const targetStatus = status === 'released' ? 'released' : 'cancelled';

      const result = await pool.query(
        `UPDATE quota_reservations
         SET status = $1,
             metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('release_reason', $2::text),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3 AND tenant_id = $4 AND status = 'pending'
         RETURNING *`,
        [targetStatus, reason || '', reservationId, tenantId]
      );

      return result.rows[0] || null;
    } catch (err) {
      console.error(`Error releasing reservation ${reservationId}:`, err.message);
      return null;
    }
  }

  /**
   * Look up existing reservation by tenant and idempotency key
   */
  async getReservationByIdempotencyKey(tenantId, idempotencyKey) {
    const result = await pool.query(
      `SELECT *, (expires_at <= CURRENT_TIMESTAMP) AS is_expired
       FROM quota_reservations
       WHERE tenant_id = $1 AND idempotency_key = $2`,
      [tenantId, idempotencyKey]
    );
    return result.rows[0] || null;
  }

  /**
   * Background recovery: sweep reservations that passed their TTL without settling
   */
  async recoverExpiredReservations() {
    const result = await pool.query(
      `UPDATE quota_reservations
       SET status = 'expired',
           updated_at = CURRENT_TIMESTAMP
       WHERE status = 'pending'
         AND expires_at <= CURRENT_TIMESTAMP
       RETURNING id, tenant_id, reserved_units, idempotency_key`
    );
    return result.rows;
  }

  /**
   * Get usage summary with accurate aggregation of all token types
   * and precise cost calculation avoiding rounding small tokens down to zero
   * @param {string} tenantId - Tenant UUID
   * @returns {Object} - Usage summary with complete breakdown and exact costs
   */
  async getUsageSummary(tenantId) {
    // 1. Get tenant info with plan
    const tenantQuery = `
      SELECT t.id, t.name, t.plan_id, p.name as plan_name, 
             p.api_calls_limit, p.ai_tokens_limit, p.allow_overage
      FROM tenants t
      JOIN plans p ON t.plan_id = p.id
      WHERE t.id = $1
    `;

    const tenantResult = await pool.query(tenantQuery, [tenantId]);

    if (tenantResult.rows.length === 0) {
      throw new Error('Tenant not found');
    }

    const tenant = tenantResult.rows[0];

    // 2. Query usage events with complete token breakdown from metadata
    const aggregationQuery = `
      SELECT 
        usage_type,
        COALESCE(SUM(quantity), 0) as total_quantity,
        COALESCE(SUM(COALESCE((metadata->>'input_tokens')::numeric, 0)), 0) as total_input_tokens,
        COALESCE(SUM(COALESCE((metadata->>'cached_input_tokens')::numeric, (metadata->>'cached_tokens')::numeric, 0)), 0) as total_cached_input_tokens,
        COALESCE(SUM(COALESCE((metadata->>'output_tokens')::numeric, 0)), 0) as total_output_tokens,
        COALESCE(SUM(COALESCE((metadata->>'reasoning_tokens')::numeric, 0)), 0) as total_reasoning_tokens
      FROM usage_events
      WHERE tenant_id = $1
        AND created_at >= date_trunc('month', CURRENT_TIMESTAMP)
      GROUP BY usage_type
    `;

    const aggResult = await pool.query(aggregationQuery, [tenantId]);

    let apiCallsUsed = 0;
    let aiTokensUsed = 0;
    let inputTokens = 0;
    let cachedInputTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;

    aggResult.rows.forEach(row => {
      if (row.usage_type === 'api_call') {
        apiCallsUsed = parseInt(row.total_quantity, 10);
      } else if (row.usage_type === 'ai_tokens') {
        aiTokensUsed = parseInt(row.total_quantity, 10);
        inputTokens = parseInt(row.total_input_tokens, 10);
        cachedInputTokens = parseInt(row.total_cached_input_tokens, 10);
        outputTokens = parseInt(row.total_output_tokens, 10);
        reasoningTokens = parseInt(row.total_reasoning_tokens, 10);

        // Map any unallocated quantity (events with no metadata breakdown) to input tokens
        const brokenDownTokens = inputTokens + cachedInputTokens + outputTokens + reasoningTokens;
        if (aiTokensUsed > brokenDownTokens) {
          inputTokens += (aiTokensUsed - brokenDownTokens);
        }
      }
    });

    const tokenBreakdown = {
      input_tokens: inputTokens,
      cached_input_tokens: cachedInputTokens,
      output_tokens: outputTokens,
      reasoning_tokens: reasoningTokens
    };

    // 3. Query active unexpired pending reservations
    let activeReservedTokens = 0;
    try {
      const resResult = await pool.query(
        `SELECT COALESCE(SUM(reserved_units), 0) as total_reserved
         FROM quota_reservations
         WHERE tenant_id = $1 AND usage_type = 'ai_tokens'
           AND status = 'pending' AND expires_at > CURRENT_TIMESTAMP
           AND created_at >= date_trunc('month', CURRENT_TIMESTAMP)`,
        [tenantId]
      );
      activeReservedTokens = parseInt(resResult.rows[0].total_reserved, 10);
    } catch (_) { }

    // 4. Accurate Money Math: Calculate on accumulated monthly sums to prevent rounding down to zero
    const apiCallCost = calculateAPICallCost(apiCallsUsed);
    const aiTokenExactCents = calculateAITokenCost(tokenBreakdown, { exact: true });
    const aiTokenMicroCents = calculateAITokenCostMicroCents(tokenBreakdown);
    const aiTokenCostCents = Math.round(aiTokenExactCents);

    const totalCents = apiCallCost + aiTokenCostCents;
    const totalExactCents = apiCallCost + aiTokenExactCents;
    const totalDollars = (totalExactCents / 100).toFixed(2);
    const totalDollarsExact = (totalExactCents / 100).toFixed(4);

    // Overages
    const apiCallsOverage = Math.max(0, apiCallsUsed - tenant.api_calls_limit);
    const aiTokensOverage = Math.max(0, (aiTokensUsed + activeReservedTokens) - tenant.ai_tokens_limit);

    return {
      tenant: {
        id: tenant.id,
        name: tenant.name,
        plan: tenant.plan_name,
        allow_overage: tenant.allow_overage
      },
      usage: {
        api_calls: {
          used: apiCallsUsed,
          limit: tenant.api_calls_limit,
          remaining: Math.max(0, tenant.api_calls_limit - apiCallsUsed),
          overage: apiCallsOverage
        },
        ai_tokens: {
          used: aiTokensUsed,
          active_reservations: activeReservedTokens,
          limit: tenant.ai_tokens_limit,
          remaining: Math.max(0, tenant.ai_tokens_limit - (aiTokensUsed + activeReservedTokens)),
          overage: aiTokensOverage,
          breakdown: tokenBreakdown
        }
      },
      costs: {
        api_calls_cents: apiCallCost,
        ai_tokens_cents: aiTokenCostCents,
        ai_tokens_cents_exact: aiTokenExactCents,
        ai_tokens_micro_cents: aiTokenMicroCents,
        token_breakdown_cents: {
          input: calculateTokenCost('input', inputTokens, { exact: true }),
          cached_input: calculateTokenCost('cached_input', cachedInputTokens, { exact: true }),
          output: calculateTokenCost('output', outputTokens, { exact: true }),
          reasoning: calculateTokenCost('reasoning', reasoningTokens, { exact: true })
        },
        total_cents: totalCents,
        total_dollars: totalDollars,
        total_dollars_exact: totalDollarsExact
      }
    };
  }
}

module.exports = new MeterService();
