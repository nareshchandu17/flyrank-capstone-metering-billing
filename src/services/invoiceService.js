const pool = require('../config/database');
const stripeService = require('./stripeService');
const {
  PRICING_CONFIG,
  pricingService,
  calculateAPICallCost,
  calculateTokenCost,
  getBillingPeriodDates,
  getCurrentBillingPeriod,
  isValidBillingPeriod,
} = require('../config/pricing');

class InvoiceService {
  /**
   * Helper to get Stripe client from stripeService
   */
  getStripeClient() {
    return stripeService.getStripeClient();
  }

  /**
   * Compute line items and total cents for a tenant and billing period from usage_events.
   * Shared by initial invoice generation, draft recalculation, and pre-finalization freeze.
   * @private
   */
  async _computePeriodLineItems(tenantId, period, options = {}) {
    const { startDate, endDate } = getBillingPeriodDates(period);

    const tenantResult = await pool.query(
      `SELECT t.id, t.name, t.email, t.currency, t.stripe_customer_id, t.status as tenant_status,
              p.id as plan_id, p.name as plan_name, p.api_calls_limit, p.ai_tokens_limit, p.allow_overage,
              p.base_price_cents
       FROM tenants t
       JOIN plans p ON t.plan_id = p.id
       WHERE t.id = $1`,
      [tenantId]
    );

    if (tenantResult.rows.length === 0) {
      throw new Error('Tenant not found');
    }

    const tenant = tenantResult.rows[0];
    const planConfig = PRICING_CONFIG.plans[tenant.plan_name] || (PRICING_CONFIG.plans ? PRICING_CONFIG.plans.Free : {});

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
        AND created_at >= $2
        AND created_at < $3
      GROUP BY usage_type
    `;

    const aggResult = await pool.query(aggregationQuery, [tenantId, startDate.toISOString(), endDate.toISOString()]);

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

        const brokenDown = inputTokens + cachedInputTokens + outputTokens + reasoningTokens;
        if (aiTokensUsed > brokenDown) {
          inputTokens += (aiTokensUsed - brokenDown);
        }
      }
    });

    const lineItems = [];

    const activeSubRes = await pool.query(
      "SELECT id, stripe_subscription_id FROM subscriptions WHERE tenant_id = $1 AND status = 'active' AND stripe_subscription_id IS NOT NULL",
      [tenantId]
    );
    const hasActiveStripeSub = activeSubRes.rows.length > 0;

    const basePlanCents = (tenant.base_price_cents !== null && tenant.base_price_cents !== undefined)
      ? Number(tenant.base_price_cents)
      : (planConfig.base_price_cents || 0);
    const shouldIncludeBaseFee = options.includeBaseSubscriptionFee === true || (!hasActiveStripeSub && basePlanCents > 0);

    if (shouldIncludeBaseFee && basePlanCents > 0) {
      lineItems.push({
        description: `${tenant.plan_name} Plan Monthly Subscription`,
        quantity: 1,
        amount_cents: basePlanCents
      });
    }

    const apiCallCost = calculateAPICallCost(apiCallsUsed);
    if (apiCallsUsed > 0) {
      const apiRules = pricingService.getCachedRules('api_call');
      const tier1 = apiRules.find(r => Number(r.tier_min_units) === 0);
      const apiRateLabel = tier1 ? ` (${pricingService.formatRuleRateLabel(tier1)} base)` : '';
      lineItems.push({
        description: `API Calls Usage (${apiCallsUsed.toLocaleString()} calls${apiRateLabel})`,
        quantity: apiCallsUsed,
        amount_cents: apiCallCost
      });
    }

    const inputExact = calculateTokenCost('input', inputTokens, { exact: true });
    const cachedExact = calculateTokenCost('cached_input', cachedInputTokens, { exact: true });
    const outputExact = calculateTokenCost('output', outputTokens, { exact: true });
    const reasoningExact = calculateTokenCost('reasoning', reasoningTokens, { exact: true });

    const aiTokenCategories = [
      { key: 'input', tokens: inputTokens, exactCents: inputExact, label: 'AI Input Tokens' },
      { key: 'cached_input', tokens: cachedInputTokens, exactCents: cachedExact, label: 'AI Cached Input Tokens' },
      { key: 'output', tokens: outputTokens, exactCents: outputExact, label: 'AI Output Tokens' },
      { key: 'reasoning', tokens: reasoningTokens, exactCents: reasoningExact, label: 'AI Reasoning Tokens' }
    ].filter((cat) => cat.tokens > 0);

    if (aiTokenCategories.length > 0) {
      const { roundedTotal: totalAiCents, allocatedAmounts } = this.allocateRoundedCents(
        aiTokenCategories.map((c) => c.exactCents)
      );

      aiTokenCategories.forEach((cat, idx) => {
        const rateLabel = pricingService.formatRuleRateLabel(pricingService.findTokenRule(cat.key));
        lineItems.push({
          description: `${cat.label} (${cat.tokens.toLocaleString()} tokens @ ${rateLabel})`,
          quantity: cat.tokens,
          amount_cents: allocatedAmounts[idx]
        });
      });

      const allocatedAiSum = allocatedAmounts.reduce((sum, amt) => sum + amt, 0);
      if (allocatedAiSum !== totalAiCents) {
        throw new Error(
          `Invoice rounding invariant violation: allocated AI line items (${allocatedAiSum}) !== rounded AI total (${totalAiCents})`
        );
      }
    }

    if (lineItems.length === 0) {
      lineItems.push({
        description: `${tenant.plan_name} Plan Base Usage (${period})`,
        quantity: 1,
        amount_cents: 0
      });
    }

    const totalAmountCents =
      (shouldIncludeBaseFee && basePlanCents > 0 ? basePlanCents : 0) +
      (apiCallsUsed > 0 ? apiCallCost : 0) +
      (aiTokenCategories.length > 0
        ? this.roundAuthoritativeCents(
            aiTokenCategories.reduce((sum, c) => sum + c.exactCents, 0)
          )
        : 0);

    const lineItemsSum = lineItems.reduce((sum, item) => sum + item.amount_cents, 0);
    if (lineItemsSum !== totalAmountCents) {
      throw new Error(
        `Invoice total invariant violation: line items sum (${lineItemsSum}) !== totalAmountCents (${totalAmountCents})`
      );
    }

    return { tenant, lineItems, totalAmountCents };
  }

  /**
   * Authoritative rounding policy for exact fractional cent totals:
   * - Accumulate exact precision across all components first.
   * - Normalize IEEE-754 binary float drift to 12 decimal places.
   * - Round half-up (Math.round) once to integer cents.
   *
   * @param {number} exactCents
   * @returns {number} Integer cents
   */
  roundAuthoritativeCents(exactCents) {
    if (!Number.isFinite(exactCents) || exactCents < 0) {
      throw new Error(`Invalid exact cent amount for rounding: ${exactCents}`);
    }
    const normalized = Number(exactCents.toFixed(12));
    return Math.round(normalized);
  }

  /**
   * Deterministically allocate a rounded total across exact component amounts
   * using Largest Remainder (Hamilton) residual allocation.
   *
   * Tie-breaking: larger fractional remainder first; on exact ties (within 1e-12),
   * earlier index in the input array wins deterministically.
   *
   * @param {number[]} exactAmounts
   * @returns {{ exactTotal: number, roundedTotal: number, allocatedAmounts: number[] }}
   */
  allocateRoundedCents(exactAmounts) {
    if (!Array.isArray(exactAmounts) || exactAmounts.length === 0) {
      return { exactTotal: 0, roundedTotal: 0, allocatedAmounts: [] };
    }

    const normalizedExact = exactAmounts.map((amt) => {
      if (!Number.isFinite(amt) || amt < 0) {
        throw new Error(`Invalid exact component amount: ${amt}`);
      }
      return Number(amt.toFixed(12));
    });

    const exactTotal = Number(
      normalizedExact.reduce((sum, amt) => sum + amt, 0).toFixed(12)
    );
    const roundedTotal = this.roundAuthoritativeCents(exactTotal);

    const floors = normalizedExact.map((amt) => Math.floor(amt));
    const allocatedAmounts = [...floors];
    const floorSum = floors.reduce((sum, f) => sum + f, 0);
    let residual = roundedTotal - floorSum;

    if (residual > 0) {
      const ranked = normalizedExact
        .map((amt, index) => ({
          index,
          remainder: Number((amt - floors[index]).toFixed(12))
        }))
        .sort((a, b) => {
          const diff = b.remainder - a.remainder;
          if (Math.abs(diff) > 1e-12) {
            return diff;
          }
          return a.index - b.index;
        });

      for (let i = 0; i < residual && i < ranked.length; i++) {
        allocatedAmounts[ranked[i].index] += 1;
      }
    }

    const finalSum = allocatedAmounts.reduce((sum, amt) => sum + amt, 0);
    if (finalSum !== roundedTotal) {
      throw new Error(
        `Residual allocation invariant failed: sum (${finalSum}) !== roundedTotal (${roundedTotal})`
      );
    }

    return { exactTotal, roundedTotal, allocatedAmounts };
  }

  /**
   * Generate an invoice for a tenant and billing period.
   * Supports lifecycle: OPEN -> DRAFT -> FINALIZED -> PAID.
   * - If invoice does not exist, creates it in 'draft' (or 'open' / 'finalized' if requested).
   * - If invoice exists in 'open'/'draft' and options.recalculate is true, recalculates line items.
   * - If invoice is finalized/paid, recalculation is rejected (must use credit_note / adjustment).
   *
   * @param {string} tenantId - Tenant UUID
   * @param {string} [billingPeriod] - 'YYYY-MM' (defaults to current month)
   * @param {Object} [options] - Additional generation options
   * @returns {Promise<Object>} - The generated, recalculated, or existing invoice with line items
   */
  async generateInvoice(tenantId, billingPeriod, options = {}) {
    if (!tenantId) {
      throw new Error('Tenant ID is required');
    }

    const period = billingPeriod || getCurrentBillingPeriod();
    if (!isValidBillingPeriod(period)) {
      throw new Error(`Invalid billing period: ${period}. Format must be YYYY-MM`);
    }

    // 1. Check if invoice already exists
    const existing = await pool.query(
      `SELECT * FROM invoices WHERE tenant_id = $1 AND billing_period = $2`,
      [tenantId, period]
    );

    if (existing.rows.length > 0) {
      const existingInvoice = existing.rows[0];
      if (options.recalculate === true) {
        return this.recalculateDraftInvoice(existingInvoice.id, tenantId, options);
      }

      const fullExisting = await this.getInvoiceById(existingInvoice.id, tenantId);
      return {
        status: 'existing',
        message: 'Invoice already generated for this billing period',
        invoice: fullExisting
      };
    }

    // 2. Compute line items for period
    const { tenant, lineItems, totalAmountCents } = await this._computePeriodLineItems(tenantId, period, options);

    // 3. Atomic DB Insertion with conflict safety
    const client = await pool.connect();
    let invoiceId;
    const allowedInitial = new Set(['open', 'draft', 'finalized']);
    const initialStatus = options.finalize === true
      ? 'finalized'
      : (allowedInitial.has(options.status) ? options.status : 'draft');
    const finalizedAt = initialStatus === 'finalized' ? new Date() : null;

    try {
      await client.query('BEGIN');

      const insertInvoiceResult = await client.query(
        `INSERT INTO invoices (tenant_id, billing_period, amount_cents, status, finalized_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (tenant_id, billing_period) DO NOTHING
         RETURNING id, created_at, updated_at`,
        [tenantId, period, totalAmountCents, initialStatus, finalizedAt]
      );

      // Handle race condition where another request created the invoice concurrently
      if (insertInvoiceResult.rows.length === 0) {
        await client.query('ROLLBACK');
        const winner = await pool.query(
          'SELECT * FROM invoices WHERE tenant_id = $1 AND billing_period = $2',
          [tenantId, period]
        );
        const fullWinner = await this.getInvoiceById(winner.rows[0].id, tenantId);
        return {
          status: 'existing',
          message: 'Invoice already generated for this billing period',
          invoice: fullWinner
        };
      }

      invoiceId = insertInvoiceResult.rows[0].id;

      for (const item of lineItems) {
        await client.query(
          `INSERT INTO invoice_line_items (invoice_id, description, quantity, amount_cents)
           VALUES ($1, $2, $3, $4)`,
          [invoiceId, item.description, item.quantity, item.amount_cents]
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('Error inserting local invoice:', err);
      throw err;
    } finally {
      client.release();
    }

    // 6. Stripe Test-Mode Integration: Idempotent creation of Stripe invoice items and invoice
    let stripeInvoiceId = null;
    let hostedInvoiceUrl = null;
    let invoicePdf = null;
    let finalStatus = initialStatus;
    let paidAt = null;

    const createStripe = options.createStripeInvoice !== false;
    const stripe = this.getStripeClient();

    if (stripe && tenant.stripe_customer_id && totalAmountCents > 0 && createStripe) {
      try {
        const synced = await this._pushInvoiceToStripe({
          stripe,
          customerId: tenant.stripe_customer_id,
          invoiceId,
          tenantId,
          billingPeriod: period,
          lineItems,
          currency: (tenant.currency || 'usd').toLowerCase(),
        });
        stripeInvoiceId = synced.stripeInvoiceId;
        hostedInvoiceUrl = synced.hostedInvoiceUrl;
        invoicePdf = synced.invoicePdf;
        finalStatus = synced.finalStatus;
        paidAt = synced.paidAt;
      } catch (stripeErr) {
        console.error('Stripe invoice creation error (retaining local invoice for recoverable sync):', stripeErr.message);
      }
    }

    return {
      status: 'created',
      message: 'Invoice created successfully',
      invoice: {
        id: invoiceId,
        tenant_id: tenantId,
        billing_period: period,
        amount_cents: totalAmountCents,
        amount_dollars: (totalAmountCents / 100).toFixed(2),
        status: finalStatus,
        stripe_invoice_id: stripeInvoiceId,
        hosted_invoice_url: hostedInvoiceUrl,
        invoice_pdf: invoicePdf,
        paid_at: paidAt,
        line_items: lineItems
      }
    };
  }

  /**
   * Idempotently push local invoice items and invoice to Stripe, finalize if draft,
   * and persist Stripe metadata back to the local invoice record.
   * @private
   */
  async _pushInvoiceToStripe({ stripe, customerId, invoiceId, tenantId, billingPeriod, lineItems, currency }) {
    const normalizedCurrency = (currency || 'usd').toLowerCase();

    // Sort deterministically so retries via syncInvoiceToStripe generate identical idempotency keys
    const billableItems = [...lineItems]
      .filter(item => Number(item.amount_cents) > 0)
      .sort((a, b) =>
        String(a.description).localeCompare(String(b.description)) ||
        Number(a.amount_cents) - Number(b.amount_cents) ||
        Number(a.quantity) - Number(b.quantity)
      );

    for (let i = 0; i < billableItems.length; i++) {
      const item = billableItems[i];
      await stripe.invoiceItems.create(
        {
          customer: customerId,
          amount: Number(item.amount_cents),
          currency: normalizedCurrency,
          description: item.description,
        },
        {
          idempotencyKey: `invitem_${invoiceId}_${i}`,
        }
      );
    }

    const stripeInvoice = await stripe.invoices.create(
      {
        customer: customerId,
        currency: normalizedCurrency,
        auto_advance: true,
        collection_method: 'charge_automatically',
        metadata: {
          tenant_id: tenantId,
          billing_period: billingPeriod,
          local_invoice_id: invoiceId,
        },
      },
      {
        idempotencyKey: `inv_${invoiceId}`,
      }
    );

    // Only finalize if the invoice is still in draft state (safe on retries)
    const finalized =
      !stripeInvoice.status || stripeInvoice.status === 'draft'
        ? await stripe.invoices.finalizeInvoice(
            stripeInvoice.id,
            {},
            { idempotencyKey: `inv_finalize_${invoiceId}` }
          )
        : stripeInvoice;

    const stripeInvoiceId = finalized.id;
    const hostedInvoiceUrl = finalized.hosted_invoice_url || null;
    const invoicePdf = finalized.invoice_pdf || null;
    const finalStatus = finalized.status === 'paid' ? 'paid' : (finalized.status || 'open');
    const paidAt =
      finalized.status === 'paid'
        ? (finalized.status_transitions?.paid_at
            ? new Date(finalized.status_transitions.paid_at * 1000)
            : new Date())
        : null;

    await pool.query(
      `UPDATE invoices 
       SET stripe_invoice_id = $1, 
           hosted_invoice_url = $2, 
           invoice_pdf = $3, 
           status = $4,
           paid_at = COALESCE($5, paid_at),
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $6`,
      [stripeInvoiceId, hostedInvoiceUrl, invoicePdf, finalStatus, paidAt, invoiceId]
    );

    return {
      stripeInvoiceId,
      hostedInvoiceUrl,
      invoicePdf,
      finalStatus,
      paidAt,
    };
  }

  /**
   * Recoverable synchronization of an existing local invoice with Stripe.
   * If local invoice failed to push to Stripe or was generated offline,
   * pushes it to Stripe with idempotency keys and stores genuine Stripe metadata.
   * 
   * @param {string} invoiceId - Local invoice UUID
   * @returns {Promise<Object>} - Synchronized invoice
   */
  async syncInvoiceToStripe(invoiceId) {
    const stripe = this.getStripeClient();
    if (!stripe) {
      throw new Error('Stripe is not configured. Set STRIPE_SECRET_KEY in environment variables.');
    }

    const invoiceRes = await pool.query('SELECT * FROM invoices WHERE id = $1', [invoiceId]);
    if (invoiceRes.rows.length === 0) {
      throw new Error('Invoice not found');
    }

    const invoice = invoiceRes.rows[0];
    const tenantRes = await pool.query('SELECT * FROM tenants WHERE id = $1', [invoice.tenant_id]);
    const tenant = tenantRes.rows[0];

    // Ensure customer exists in Stripe
    const customerId = await stripeService.getOrCreateCustomer(tenant);

    // If Stripe invoice already exists, fetch latest status, PDF, and hosted URL
    if (invoice.stripe_invoice_id) {
      const stripeInv = await stripe.invoices.retrieve(invoice.stripe_invoice_id);
      const status = stripeInv.status === 'paid' ? 'paid' : (stripeInv.status || invoice.status);
      const paidAt = stripeInv.status_transitions?.paid_at
        ? new Date(stripeInv.status_transitions.paid_at * 1000)
        : invoice.paid_at;

      await pool.query(
        `UPDATE invoices 
         SET status = $1,
             hosted_invoice_url = COALESCE($2, hosted_invoice_url),
             invoice_pdf = COALESCE($3, invoice_pdf),
             paid_at = COALESCE($4, paid_at),
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $5`,
        [status, stripeInv.hosted_invoice_url || null, stripeInv.invoice_pdf || null, paidAt, invoiceId]
      );

      return this.getInvoiceById(invoiceId);
    }

    // If no Stripe invoice exists yet, create items and invoice idempotently using tenant's currency
    const lineItemsRes = await pool.query(
      'SELECT * FROM invoice_line_items WHERE invoice_id = $1 ORDER BY description ASC, amount_cents ASC',
      [invoiceId]
    );

    await this._pushInvoiceToStripe({
      stripe,
      customerId,
      invoiceId,
      tenantId: invoice.tenant_id,
      billingPeriod: invoice.billing_period,
      lineItems: lineItemsRes.rows,
      currency: (tenant.currency || 'usd').toLowerCase(),
    });

    return this.getInvoiceById(invoiceId);
  }

  /**
   * Recalculate an OPEN or DRAFT invoice with latest usage_events.
   * Rejects with 409 Conflict if the invoice has already been finalized or paid.
   */
  async recalculateDraftInvoice(invoiceId, tenantId = null, options = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const lockQuery = tenantId
        ? 'SELECT * FROM invoices WHERE id = $1 AND tenant_id = $2 FOR UPDATE'
        : 'SELECT * FROM invoices WHERE id = $1 FOR UPDATE';
      const lockParams = tenantId ? [invoiceId, tenantId] : [invoiceId];
      const invRes = await client.query(lockQuery, lockParams);

      if (invRes.rows.length === 0) {
        await client.query('ROLLBACK');
        const err = new Error('Invoice not found');
        err.statusCode = 404;
        throw err;
      }

      const invoice = invRes.rows[0];
      if (!['open', 'draft'].includes(invoice.status)) {
        await client.query('ROLLBACK');
        const err = new Error(
          `Cannot recalculate invoice in "${invoice.status}" state. Issue a credit note or adjustment instead.`
        );
        err.statusCode = 409;
        throw err;
      }

      const { lineItems, totalAmountCents } = await this._computePeriodLineItems(
        invoice.tenant_id,
        invoice.billing_period,
        options
      );

      await client.query('DELETE FROM invoice_line_items WHERE invoice_id = $1', [invoiceId]);
      for (const item of lineItems) {
        await client.query(
          `INSERT INTO invoice_line_items (invoice_id, description, quantity, amount_cents)
           VALUES ($1, $2, $3, $4)`,
          [invoiceId, item.description, item.quantity, item.amount_cents]
        );
      }

      await client.query(
        `UPDATE invoices
         SET amount_cents = $1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $2`,
        [totalAmountCents, invoiceId]
      );

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const updated = await this.getInvoiceById(invoiceId, tenantId);
    return {
      status: 'recalculated',
      message: 'Draft invoice recalculated with latest usage',
      invoice: updated
    };
  }

  /**
   * Finalize an OPEN or DRAFT invoice, freezing its line items and amount.
   * Optionally recalculates one last time before freezing and pushes to Stripe.
   */
  async finalizeInvoice(invoiceId, tenantId = null, options = {}) {
    const client = await pool.connect();
    let targetTenantId = tenantId;
    let period;

    try {
      await client.query('BEGIN');

      const lockQuery = tenantId
        ? 'SELECT * FROM invoices WHERE id = $1 AND tenant_id = $2 FOR UPDATE'
        : 'SELECT * FROM invoices WHERE id = $1 FOR UPDATE';
      const lockParams = tenantId ? [invoiceId, tenantId] : [invoiceId];
      const invRes = await client.query(lockQuery, lockParams);

      if (invRes.rows.length === 0) {
        await client.query('ROLLBACK');
        const err = new Error('Invoice not found');
        err.statusCode = 404;
        throw err;
      }

      const invoice = invRes.rows[0];
      targetTenantId = invoice.tenant_id;
      period = invoice.billing_period;

      if (invoice.status === 'finalized') {
        await client.query('COMMIT');
        const full = await this.getInvoiceById(invoiceId, targetTenantId);
        return { status: 'existing', message: 'Invoice is already finalized', invoice: full };
      }

      if (['paid', 'void', 'pending'].includes(invoice.status)) {
        await client.query('ROLLBACK');
        const err = new Error(`Cannot finalize invoice in "${invoice.status}" state.`);
        err.statusCode = 409;
        throw err;
      }

      if (options.recalculateBeforeFinalize !== false) {
        const { lineItems, totalAmountCents } = await this._computePeriodLineItems(
          targetTenantId,
          period,
          options
        );
        await client.query('DELETE FROM invoice_line_items WHERE invoice_id = $1', [invoiceId]);
        for (const item of lineItems) {
          await client.query(
            `INSERT INTO invoice_line_items (invoice_id, description, quantity, amount_cents)
             VALUES ($1, $2, $3, $4)`,
            [invoiceId, item.description, item.quantity, item.amount_cents]
          );
        }
        await client.query(
          `UPDATE invoices
           SET amount_cents = $1,
               status = 'finalized',
               finalized_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $2`,
          [totalAmountCents, invoiceId]
        );
      } else {
        await client.query(
          `UPDATE invoices
           SET status = 'finalized',
               finalized_at = CURRENT_TIMESTAMP,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $1`,
          [invoiceId]
        );
      }

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    if (options.createStripeInvoice) {
      try {
        await this.syncInvoiceToStripe(invoiceId);
      } catch (stripeErr) {
        console.warn('Stripe sync after finalization failed (local finalized invoice preserved):', stripeErr.message);
      }
    }

    const finalized = await this.getInvoiceById(invoiceId, targetTenantId);
    return {
      status: 'finalized',
      message: 'Invoice finalized and locked',
      invoice: finalized
    };
  }

  /**
   * Create an immutable credit note or debit adjustment against a finalized/paid invoice.
   * Rejects adjustments on open/draft invoices (those should be recalculated directly).
   */
  async createInvoiceAdjustment(invoiceId, tenantId, { adjustmentType, amountCents, reason, createdBy = 'system' }) {
    if (!['credit_note', 'debit_adjustment'].includes(adjustmentType)) {
      const err = new Error('Invalid adjustment_type. Must be "credit_note" or "debit_adjustment".');
      err.statusCode = 400;
      throw err;
    }

    if (!Number.isInteger(amountCents) || amountCents <= 0) {
      const err = new Error('amount_cents must be a positive integer.');
      err.statusCode = 400;
      throw err;
    }

    if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
      const err = new Error('A non-empty reason is required for invoice adjustments.');
      err.statusCode = 400;
      throw err;
    }

    const signedAmount = adjustmentType === 'credit_note' ? -Math.abs(amountCents) : Math.abs(amountCents);

    const client = await pool.connect();
    let adjustment;
    try {
      await client.query('BEGIN');

      const lockQuery = tenantId
        ? 'SELECT * FROM invoices WHERE id = $1 AND tenant_id = $2 FOR UPDATE'
        : 'SELECT * FROM invoices WHERE id = $1 FOR UPDATE';
      const lockParams = tenantId ? [invoiceId, tenantId] : [invoiceId];
      const invRes = await client.query(lockQuery, lockParams);

      if (invRes.rows.length === 0) {
        await client.query('ROLLBACK');
        const err = new Error('Invoice not found');
        err.statusCode = 404;
        throw err;
      }

      const invoice = invRes.rows[0];
      if (['open', 'draft'].includes(invoice.status)) {
        await client.query('ROLLBACK');
        const err = new Error(
          `Cannot issue ${adjustmentType} on a "${invoice.status}" invoice. Recalculate the draft invoice instead.`
        );
        err.statusCode = 400;
        throw err;
      }

      const insertRes = await client.query(
        `INSERT INTO invoice_adjustments (invoice_id, tenant_id, adjustment_type, amount_cents, reason, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING *`,
        [invoiceId, invoice.tenant_id, adjustmentType, signedAmount, reason.trim(), createdBy]
      );
      adjustment = insertRes.rows[0];

      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    const updatedInvoice = await this.getInvoiceById(invoiceId, tenantId);
    return {
      status: 'adjusted',
      adjustment,
      invoice: updatedInvoice
    };
  }

  /**
   * Get all invoices for a tenant
   * @param {string} tenantId - Tenant UUID
   * @returns {Promise<Array>}
   */
  async getInvoicesForTenant(tenantId) {
    const result = await pool.query(
      `SELECT * FROM invoices WHERE tenant_id = $1 ORDER BY billing_period DESC, created_at DESC`,
      [tenantId]
    );

    const invoices = result.rows;
    for (const inv of invoices) {
      const items = await pool.query(
        'SELECT * FROM invoice_line_items WHERE invoice_id = $1 ORDER BY id ASC',
        [inv.id]
      );
      const adjustments = await pool.query(
        'SELECT * FROM invoice_adjustments WHERE invoice_id = $1 ORDER BY created_at ASC',
        [inv.id]
      );
      inv.line_items = items.rows;
      inv.adjustments = adjustments.rows;
      const adjSum = adjustments.rows.reduce((sum, a) => sum + Number(a.amount_cents), 0);
      inv.net_amount_cents = Number(inv.amount_cents) + adjSum;
      inv.amount_dollars = (inv.amount_cents / 100).toFixed(2);
      inv.net_amount_dollars = (inv.net_amount_cents / 100).toFixed(2);
    }

    return invoices;
  }

  /**
   * Get single invoice by ID with line items and adjustments
   * @param {string} invoiceId - Invoice UUID
   * @param {string} [tenantId] - Optional tenant scoping
   * @returns {Promise<Object>}
   */
  async getInvoiceById(invoiceId, tenantId = null) {
    let query = 'SELECT * FROM invoices WHERE id = $1';
    const params = [invoiceId];

    if (tenantId) {
      query += ' AND tenant_id = $2';
      params.push(tenantId);
    }

    const result = await pool.query(query, params);
    if (result.rows.length === 0) {
      return null;
    }

    const invoice = result.rows[0];
    const items = await pool.query(
      'SELECT * FROM invoice_line_items WHERE invoice_id = $1 ORDER BY id ASC',
      [invoice.id]
    );
    const adjustments = await pool.query(
      'SELECT * FROM invoice_adjustments WHERE invoice_id = $1 ORDER BY created_at ASC',
      [invoice.id]
    );
    invoice.line_items = items.rows;
    invoice.adjustments = adjustments.rows;
    const adjSum = adjustments.rows.reduce((sum, a) => sum + Number(a.amount_cents), 0);
    invoice.net_amount_cents = Number(invoice.amount_cents) + adjSum;
    invoice.amount_dollars = (invoice.amount_cents / 100).toFixed(2);
    invoice.net_amount_dollars = (invoice.net_amount_cents / 100).toFixed(2);

    return invoice;
  }

  /**
   * Synchronize invoice paid status from webhook or payment completion
   * @param {string} stripeInvoiceId - Stripe invoice ID
   * @param {string} [paymentIntentId] - Stripe payment intent ID
   * @param {Date} [paidAt] - Timestamp
   */
  async syncInvoicePaidStatus(stripeInvoiceId, paymentIntentId = null, paidAt = new Date()) {
    const result = await pool.query(
      `UPDATE invoices 
       SET status = 'paid', 
           stripe_payment_intent_id = COALESCE($1, stripe_payment_intent_id),
           paid_at = COALESCE($2, CURRENT_TIMESTAMP),
           updated_at = CURRENT_TIMESTAMP
       WHERE stripe_invoice_id = $3
       RETURNING id, tenant_id, billing_period, amount_cents, status, paid_at`,
      [paymentIntentId, paidAt, stripeInvoiceId]
    );

    return result.rows[0] || null;
  }
}

const invoiceServiceInstance = new InvoiceService();
invoiceServiceInstance.InvoiceService = InvoiceService;
module.exports = invoiceServiceInstance;
