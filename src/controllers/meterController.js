const meterService = require('../services/meterService');
const invoiceService = require('../services/invoiceService');
const aiService = require('../services/aiService');
const crypto = require('crypto');
const uuidv4 = () => (crypto.randomUUID ? crypto.randomUUID() : crypto.randomBytes(16).toString('hex'));
const pool = require('../config/database');
const { checkRateLimiterHealth } = require('../middleware/rateLimiter');

class MeterController {
  /**
   * Record usage event
   * POST /api/usage
   */
  async recordUsage(req, res) {
    try {
      // Inferred securely from API key (or platform admin request)
      const tenant_id = req.tenantId || ((req.isPlatformAdmin || req.isAdmin) ? req.body.tenant_id : null);
      const { usage_type, quantity, idempotency_key, metadata } = req.body;

      if (!tenant_id) {
        return res.status(400).json({
          error: 'Tenant ID could not be identified from authentication'
        });
      }

      // Reject attempts to override API-key tenant with a different tenant_id in body
      if (req.body.tenant_id && req.body.tenant_id !== req.tenantId && !req.isPlatformAdmin) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Access denied: API key cannot submit usage for another tenant'
        });
      }

      // Validate required fields
      if (!usage_type || quantity === undefined || quantity === null || !idempotency_key) {
        return res.status(400).json({
          error: 'Missing required fields: usage_type, quantity, idempotency_key'
        });
      }

      // Validate usage type
      if (!['api_call', 'ai_tokens'].includes(usage_type)) {
        return res.status(400).json({
          error: 'Invalid usage_type. Must be "api_call" or "ai_tokens"'
        });
      }

      // Validate quantity is strictly a positive integer
      if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity <= 0) {
        return res.status(400).json({
          error: 'Quantity must be a positive integer greater than zero'
        });
      }

      const result = await meterService.recordUsage(
        tenant_id,
        usage_type,
        quantity,
        idempotency_key,
        metadata
      );

      if (result.status === 'conflict') {
        return res.status(result.statusCode || 409).json({
          error: result.message
        });
      }

      if (result.status === 'rejected') {
        return res.status(result.statusCode).json({
          error: result.message,
          quota_info: result.quotaInfo
        });
      }

      if (result.status === 'duplicate') {
        return res.status(200).json({
          message: result.message,
          data: result.data
        });
      }

      res.status(201).json({
        message: result.message,
        data: result.data
      });

    } catch (error) {
      if (error.statusCode) {
        return res.status(error.statusCode).json({
          error: error.message
        });
      }
      console.error('Error recording usage:', error);
      res.status(500).json({
        error: 'Internal server error'
      });
    }
  }

  /**
   * Get usage summary for tenant
   * GET /api/usage/:tenant_id or GET /api/usage
   */
  async getUsageSummary(req, res) {
    try {
      const targetTenantId = req.params.tenant_id || req.tenantId;

      if (!targetTenantId) {
        return res.status(400).json({
          error: 'Tenant ID is required'
        });
      }

      // Enforce tenant scoping: non-admin tenants can only view their own usage
      if (!(req.isPlatformAdmin || req.isAdmin) && req.tenantId && req.tenantId !== targetTenantId) {
        return res.status(403).json({
          error: 'Forbidden',
          message: 'Access denied: You can only access data for your own tenant'
        });
      }

      const summary = await meterService.getUsageSummary(targetTenantId);

      res.status(200).json(summary);

    } catch (error) {
      if (error.message === 'Tenant not found') {
        return res.status(404).json({
          error: 'Tenant not found'
        });
      }

      console.error('Error getting usage summary:', error);
      res.status(500).json({
        error: 'Internal server error'
      });
    }
  }

  /**
   * Real AI model generation & billable token accounting endpoint
   * Implements robust Reservation-and-Settlement workflow:
   * 1. Validate tenant, API key, prompt, and idempotency key
   * 2. Check for duplicate/in-flight idempotency key before calling provider
   * 3. Atomically reserve estimated token budget before calling provider
   * 4. Execute external AI request
   * 5. Settle actual consumption into usage_events and release unused reservation
   * 6. Automatic release on provider failure
   * POST /api/generate
   */
  async generate(req, res) {
    let reservation = null;
    try {
      const tenant_id = req.tenantId; // Inferred from verified API key
      const { prompt, model, max_tokens, temperature } = req.body;
      const idempotencyKey = req.body.idempotency_key || uuidv4();

      if (!tenant_id) {
        return res.status(400).json({ error: 'Tenant context required' });
      }

        if (!prompt || typeof prompt !== 'string' || prompt.trim().length === 0) {
          return res.status(400).json({
            error: 'Missing required fields: prompt'
          });
        }

        // Validate client-supplied idempotency key strictly
        if (req.body.idempotency_key) {
          try {
            meterService.validateIdempotencyKey(idempotencyKey);
          } catch (valErr) {
            return res.status(400).json({ error: valErr.message });
          }
        }

        // 1. Verify tenant account is active
        const tenantCheck = await pool.query('SELECT status FROM tenants WHERE id = $1', [tenant_id]);
        if (tenantCheck.rows.length === 0 || tenantCheck.rows[0].status !== 'active') {
          return res.status(403).json({ error: 'Forbidden', message: 'Tenant account is inactive or suspended' });
        }

      // 2. Pre-execution idempotency check: check existing reservation or settled event
      const existingReservation = await meterService.getReservationByIdempotencyKey(tenant_id, idempotencyKey);
              if(existingReservation) {
                if (existingReservation.status === 'settled') {
                  // Idempotent replay: return cached settled payload
                  const cached = existingReservation.response_payload || {
                    message: 'Generation successful',
                    billing_info: { usage_recorded: { quantity: existingReservation.actual_units } }
                  };
                  return res.status(200).json({
                    ...cached,
                    idempotent_replay: true
                  });
                }

                if (existingReservation.status === 'pending' && !existingReservation.is_expired) {
                  return res.status(409).json({
                    error: 'Conflict',
                    message: `AI generation is already in progress for idempotency key "${idempotencyKey}". Please retry after completion.`
                  });
                }
          }

          // Check if already in usage_events directly
          const existingUsage = await pool.query(
            'SELECT id, tenant_id, usage_type, quantity, metadata, created_at FROM usage_events WHERE tenant_id = $1 AND idempotency_key = $2',
            [tenant_id, idempotencyKey]
          );
          if (existingUsage.rows.length > 0) {
            const ev = existingUsage.rows[0];
            return res.status(200).json({
              message: 'Generation successful',
              idempotent_replay: true,
              billing_info: {
                usage_recorded: ev,
                tokens: ev.metadata
              }
            });
          }

          // 3. Calculate reservation budget: estimated prompt tokens + requested max output tokens
          const promptTokens = aiService.estimatePromptTokens(prompt);
          const requestedMaxTokens = Math.max(16, parseInt(max_tokens, 10) || 1024);
          const reservedBudget = req.body.reserved_tokens && Number.isInteger(req.body.reserved_tokens) && req.body.reserved_tokens > 0
            ? req.body.reserved_tokens
            : promptTokens + requestedMaxTokens;

          // 4. Atomically reserve quota in database before calling external AI provider
          const reservationResult = await meterService.createReservation({
            tenantId: tenant_id,
            usageType: 'ai_tokens',
            reservedTokens: reservedBudget,
            idempotencyKey,
            metadata: {
              prompt_preview: prompt.substring(0, 50),
              model,
              prompt_tokens_estimated: promptTokens,
              max_tokens: requestedMaxTokens
            },
            ttlSeconds: 300 // 5-minute reservation expiry
          });

          if (!reservationResult.allowed) {
            return res.status(reservationResult.statusCode || 429).json({
              error: reservationResult.message,
              quota_info: reservationResult.quotaInfo
            });
          }

          // Handle race condition where reservation found existing settled record
          if (reservationResult.status === 'settled') {
            const cached = reservationResult.responsePayload || {
              message: 'Generation successful',
              billing_info: { usage_recorded: reservationResult.usageEvent || reservationResult.reservation }
            };
            return res.status(200).json({
              ...cached,
              idempotent_replay: true
            });
          }

          reservation = reservationResult.reservation;

          // 5. Execute external AI request with automatic release on failure
          let completion;
          try {
            completion = await aiService.generateCompletion(prompt, {
              model,
              max_tokens: requestedMaxTokens,
              temperature
            });
          } catch (aiError) {
            // AI provider failed! Immediately release the quota reservation so tenant is not charged or blocked
            console.error('[AI Generation] Provider call failed, releasing reservation:', aiError.message);
            await meterService.releaseReservation(reservation.id, tenant_id, 'released', aiError.message);
            reservation = null;
            throw aiError;
          }

          // 6. Settle actual consumption into usage_events and release unused reservation
          const generated_text = completion.text;
          const tokens = completion.tokens;
          const totalTokens = tokens.total_tokens || (tokens.input_tokens + tokens.output_tokens);

          const metadata = {
            input_tokens: tokens.input_tokens,
            cached_input_tokens: tokens.cached_input_tokens || 0,
            output_tokens: tokens.output_tokens,
            reasoning_tokens: tokens.reasoning_tokens || 0,
            model: completion.model,
            provider: completion.provider,
            latency_ms: completion.latency_ms,
            prompt_preview: prompt.substring(0, 50)
          };

            const responsePayload = {
              message: 'Generation successful',
              provider: completion.provider,
              model: completion.model,
              generated_text,
              latency_ms: completion.latency_ms,
              billing_info: {
                tokens: metadata
              }
            };

      const settleResult = await meterService.settleReservation({
        reservationId: reservation.id,
        tenantId: tenant_id,
        actualTokens: totalTokens,
        metadata,
        responsePayload
      });

      const finalPayload = settleResult.responsePayload || {
        ...responsePayload,
        billing_info: {
          ...responsePayload.billing_info,
          reserved_tokens: settleResult.reservation?.reserved_units ?? responsePayload.billing_info.reserved_tokens,
          settlement_policy: settleResult.settlementPolicy || 'within_reservation',
          ...(settleResult.overrunTokens > 0 ? { overrun_tokens: settleResult.overrunTokens } : {}),
          usage_recorded: settleResult.usageEvent
        }
      };

      return res.status(200).json(finalPayload);

          } catch (error) {
            // If error occurred while reservation is still pending (and not already settled/expired/conflicted), release it
            const skipReleaseCodes = new Set(['RESERVATION_EXPIRED', 'RESERVATION_NOT_PENDING', 'IDEMPOTENCY_CONFLICT']);
            if (reservation && reservation.id && !skipReleaseCodes.has(error.code)) {
              try {
                await meterService.releaseReservation(reservation.id, req.tenantId, 'cancelled', error.message);
              } catch (relErr) {
                console.error('[AI Generation] Error releasing reservation during error handling:', relErr.message);
              }
            }

            console.error('Error in /generate endpoint:', error);
      const statusCode = error.statusCode || 500;
              return res.status(statusCode).json({
                error: error.message || 'Internal server error'
              });
            }
  }

  /**
   * Generate an invoice for a tenant and billing period
   * POST /api/invoices/generate
   */
  async generateInvoice(req, res) {
            try {
              const targetTenantId = req.body.tenant_id || req.tenantId;
              const { billing_period, create_stripe_invoice = true, recalculate = false, finalize = false, status } = req.body;

              if (!targetTenantId) {
                return res.status(400).json({
                  error: 'tenant_id is required'
                });
              }

              if (!(req.isPlatformAdmin || req.isAdmin) && req.tenantId && req.tenantId !== targetTenantId) {
                return res.status(403).json({
                  error: 'Forbidden',
                  message: 'Access denied: You can only generate invoices for your own tenant'
                });
              }

              const result = await invoiceService.generateInvoice(targetTenantId, billing_period, {
                createStripeInvoice: create_stripe_invoice,
                recalculate,
                finalize,
                status
              });

              const statusCode = result.status === 'created' ? 201 : 200;
              res.status(statusCode).json(result);
            } catch (error) {
              console.error('Error generating invoice:', error.message);
              res.status(error.statusCode || 500).json({
                error: error.message || 'Internal server error'
              });
            }
          }

  /**
   * Recalculate an OPEN or DRAFT invoice with latest usage
   * POST /api/invoices/:invoice_id/recalculate
   */
  async recalculateInvoice(req, res) {
    try {
      const invoiceId = req.params.invoice_id || req.params.id;
      const tenantScope = (req.isPlatformAdmin || req.isAdmin) ? null : req.tenantId;
      const result = await invoiceService.recalculateDraftInvoice(invoiceId, tenantScope);
      res.status(200).json(result);
    } catch (error) {
      res.status(error.statusCode || 500).json({
        error: error.message || 'Internal server error'
      });
    }
  }

  /**
   * Finalize an OPEN or DRAFT invoice (freezes line items & amount)
   * POST /api/invoices/:invoice_id/finalize
   */
  async finalizeInvoice(req, res) {
    try {
      const invoiceId = req.params.invoice_id || req.params.id;
      const tenantScope = (req.isPlatformAdmin || req.isAdmin) ? null : req.tenantId;
      const { create_stripe_invoice = false } = req.body || {};
      const result = await invoiceService.finalizeInvoice(invoiceId, tenantScope, {
        createStripeInvoice: create_stripe_invoice
      });
      res.status(200).json(result);
    } catch (error) {
      res.status(error.statusCode || 500).json({
        error: error.message || 'Internal server error'
      });
    }
  }

  /**
   * Issue a credit note or debit adjustment on a finalized/paid invoice
   * POST /api/invoices/:invoice_id/adjustments
   */
  async createInvoiceAdjustment(req, res) {
    try {
      const invoiceId = req.params.invoice_id || req.params.id;
      const tenantScope = (req.isPlatformAdmin || req.isAdmin) ? null : req.tenantId;
      const { adjustment_type, amount_cents, reason } = req.body || {};
      const createdBy = req.auth?.payload?.email || req.auth?.payload?.sub || 'api';
      const result = await invoiceService.createInvoiceAdjustment(invoiceId, tenantScope, {
        adjustmentType: adjustment_type,
        amountCents: amount_cents,
        reason,
        createdBy
      });
      res.status(201).json(result);
    } catch (error) {
      res.status(error.statusCode || 500).json({
        error: error.message || 'Internal server error'
      });
    }
  }

  /**
   * Get invoices for tenant
   * GET /api/invoices/:tenant_id or GET /api/invoices
   */
  async getInvoices(req, res) {
            try {
              const targetTenantId = req.params.tenant_id || req.tenantId;

              if (!targetTenantId) {
                return res.status(400).json({
                  error: 'Tenant ID is required'
                });
              }

              // Enforce tenant scoping: non-admin tenants can only view their own invoices
              if (!(req.isPlatformAdmin || req.isAdmin) && req.tenantId && req.tenantId !== targetTenantId) {
                return res.status(403).json({
                  error: 'Forbidden',
                  message: 'Access denied: You can only access data for your own tenant'
                });
              }

              const invoices = await invoiceService.getInvoicesForTenant(targetTenantId);
              res.status(200).json(invoices);

            } catch (error) {
              console.error('Error getting invoices:', error);
              res.status(500).json({
                error: 'Internal server error'
              });
            }
          }

  /**
   * Get invoice detail by ID
   * GET /api/invoices/detail/:id
   */
  async getInvoiceDetail(req, res) {
            try {
              const invoiceId = req.params.invoice_id || req.params.id;
              const tenantScope = (req.isPlatformAdmin || req.isAdmin) ? null : req.tenantId;
              const invoice = await invoiceService.getInvoiceById(invoiceId, tenantScope);

              if (!invoice) {
                return res.status(404).json({ error: 'Invoice not found' });
              }

              res.status(200).json(invoice);
            } catch (error) {
              console.error('Error getting invoice detail:', error);
              res.status(500).json({ error: 'Internal server error' });
            }
          }

  /**
   * Health check endpoint
   * GET /api/health
   */
  async healthCheck(req, res) {
            let databaseReady = false;
            let redisReady = false;

            try {
              await pool.query('SELECT 1');
              databaseReady = true;
            } catch (err) {
              console.error('[Health] PostgreSQL unavailable:', err.message);
            }

            try {
              redisReady = await checkRateLimiterHealth();
            } catch (err) {
              console.error('[Health] Redis unavailable:', err.message);
            }

            const ready = databaseReady && redisReady;

            return res.status(ready ? 200 : 503).json({
              status: ready ? 'healthy' : 'unhealthy',
              dependencies: {
                postgres: databaseReady ? 'healthy' : 'unavailable',
                redis: redisReady ? 'healthy' : 'unavailable'
              },
              timestamp: new Date().toISOString()
            });
          }
        }

module.exports = new MeterController();
