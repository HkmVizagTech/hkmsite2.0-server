const Razorpay = require('razorpay');
const crypto = require('crypto');
const { donationModel } = require('../models/donation.model');
const { planModel } = require('../models/plan.model');
const { sanitizeBannerImage } = require('../services/pageBanner.service');
const { recordPaymentFailure, recordDowntime } = require('../services/paymentFailure.service');

const { cleanMobile, isValidMobile, MOBILE_MESSAGE } = require('../utils/mobile');
const { cleanPan, isValidPan, PAN_MESSAGE } = require('../utils/pan');
const { completeDonation, markDonationCompleted, runPostCompletionPipeline, handleSubscriptionCharged } = require('../services/paymentCompletion.service');

// Smallest donation we will take, in rupees. Anything under this costs
// more in payment-gateway fees, receipt generation and DCC sync than it
// brings in, and sub-rupee amounts were being used to probe the checkout.
// Override with MIN_DONATION_AMOUNT if the temple ever changes the floor.
const MIN_DONATION_AMOUNT = Math.max(1, Number(process.env.MIN_DONATION_AMOUNT) || 100);
const belowMinimum = (amount) => !amount || !Number.isFinite(Number(amount)) || Number(amount) < MIN_DONATION_AMOUNT;
const MIN_AMOUNT_MESSAGE = `The minimum donation is Rs. ${MIN_DONATION_AMOUNT}.`;

const RAZORPAY_ACCOUNTS = {
  default: {
    key_id: () => process.env.RAZORPAY_KEY_ID,
    key_secret: () => process.env.RAZORPAY_KEY_SECRET,
    webhook_secret: () => process.env.RAZORPAY_WEBHOOK_SECRET,
  },
  donations: {
    key_id: () => process.env.RAZORPAY_DONATIONS_KEY_ID,
    key_secret: () => process.env.RAZORPAY_DONATIONS_KEY_SECRET,
    webhook_secret: () => process.env.RAZORPAY_DONATIONS_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET,
  },
  // Subhojanam donations belong to Touchstone Charities, a separate trust
  // from the main HKM Vizag account -- needs its own Razorpay account so
  // funds settle to the correct entity. NOT YET LIVE: waiting on real
  // RAZORPAY_TOUCHSTONE_KEY_ID/KEY_SECRET (and optionally
  // RAZORPAY_TOUCHSTONE_WEBHOOK_SECRET) from Mukunda. Until those are set,
  // createRazorpayInstance('touchstone') returns null and callers should
  // surface a clear "not configured yet" error rather than silently
  // falling back to the default account (which would send Touchstone's
  // donations to the wrong trust).
  touchstone: {
    key_id: () => process.env.RAZORPAY_TOUCHSTONE_KEY_ID,
    key_secret: () => process.env.RAZORPAY_TOUCHSTONE_KEY_SECRET,
    webhook_secret: () => process.env.RAZORPAY_TOUCHSTONE_WEBHOOK_SECRET,
  },
  // Temple shop sales. Kept separate from donations so shop settlements
  // and donation settlements land in distinct accounts. Set
  // RAZORPAY_SHOP_KEY_ID/KEY_SECRET (and RAZORPAY_SHOP_WEBHOOK_SECRET once
  // the account's webhook is created in its own Razorpay dashboard). Until
  // the keys are present, createRazorpayInstance('shop') returns null and
  // shopOrder.controller falls back to the donations account so the
  // storefront keeps working.
  shop: {
    key_id: () => process.env.RAZORPAY_SHOP_KEY_ID,
    key_secret: () => process.env.RAZORPAY_SHOP_KEY_SECRET,
    webhook_secret: () => process.env.RAZORPAY_SHOP_WEBHOOK_SECRET,
  },
};

const normalizeAccount = (account) => (
  account && RAZORPAY_ACCOUNTS[account] ? account : 'default'
);

const resolveAccount = (accountName) => {
  const name = normalizeAccount(accountName);
  const config = RAZORPAY_ACCOUNTS[name];
  return {
    name,
    key_id: config.key_id(),
    key_secret: config.key_secret(),
    webhook_secret: config.webhook_secret(),
  };
};

const createRazorpayInstance = (accountName) => {
  const account = resolveAccount(accountName);
  const { key_id, key_secret } = account;
  if (!key_id || !key_secret) return null;
  try {
    console.log('createRazorpayInstance:', account.name, key_id ? `${key_id.slice(0, 6)}...` : 'not-set');
  } catch (e) {}
  return { account, instance: new Razorpay({ key_id, key_secret }) };
};

const verifySignature = ({ orderId, paymentId, signature, keySecret }) => {
  const body = `${orderId}|${paymentId}`;
  const expected = crypto.createHmac('sha256', keySecret).update(body).digest('hex');
  return expected === signature;
};

// Processes a verified Razorpay webhook event in-process (called right after
// the 200 is sent to Razorpay).
async function processWebhookEventInline(event) {
  switch (event.event) {
    case 'payment.captured': {
      const payment = event.payload && event.payload.payment && event.payload.payment.entity;
      if (!payment) break;
      const orderId = payment.order_id;
      // QR / direct-UPI payments (e.g. the website UPI QR) have no order.
      // Looking one up by an empty order id would match ANY donation without
      // an order and mark it paid; these are matched by an admin instead
      // (Admin → Donations → UPI to match).
      if (!orderId) {
        console.log('payment.captured without an order (QR/direct UPI):', payment.id, payment.amount / 100);
        break;
      }
      const completedDonation = await completeDonation({ orderId, paymentId: payment.id });
      if (completedDonation) {
        console.log('Donation marked completed for order', orderId);
        break;
      }
      // Not a donation — the temple SHOP may sell through this same Razorpay
      // account (its /payments/webhook/shop route posts to this same inline
      // processor when it uses its own account). Without this fallback a shop
      // payment would only be logged as "donation not found", and the order
      // would sit unpaid forever whenever the devotee closed the tab before
      // the browser's verify call ran (routine with UPI app switches).
      // confirmShopOrderPaid is idempotent, so this is safe even when verify
      // already confirmed the very same payment.
      {
        const { confirmShopOrderPaid, sendOrderWhatsApp } = require('./shopOrder.controller');
        const shopResult = await confirmShopOrderPaid({ razorpayOrderId: orderId, paymentId: payment.id });
        if (shopResult.ok && shopResult.order) {
          if (shopResult.skipped) {
            console.log('Shop order already confirmed for order', orderId);
          } else {
            console.log('Shop order marked paid:', shopResult.order.orderNumber);
            setImmediate(() => sendOrderWhatsApp(shopResult.order));
          }
        } else {
          // An event registration fee (events with payment switched on) —
          // marks the registration paid even when the visitor closed the
          // page before the form's own confirmation call ran.
          const { markRegistrationPaidByOrder } = require('./registration.controller');
          const reg = await markRegistrationPaidByOrder({ orderId, paymentId: payment.id });
          if (reg) console.log('Event registration paid for order', orderId);
          else {
            // A program registration fee (Admin → Programs, e.g. Bala Samskriti).
            // No DCC / receipt — marking it paid sends the WhatsApp thank-you.
            const { markProgramRegistrationPaidByOrder } = require('./program.controller');
            const programReg = await markProgramRegistrationPaidByOrder({ orderId, paymentId: payment.id });
            if (programReg) console.log('Program registration paid for order', orderId);
            else console.warn('No donation, shop order, event or program registration found for order:', orderId);
          }
        }
      }
      break;
    }
    case 'payment.failed': {
      const payment = event.payload && event.payload.payment && event.payload.payment.entity;
      if (!payment) break;
      const orderId = payment.order_id;
      if (!orderId) break;
      // Shop orders can arrive here too (whichever Razorpay account they run
      // through) — a failed attempt just marks the order failed so it stops
      // showing as "awaiting payment". Stock was never decremented for an
      // unpaid order, so nothing needs restoring.
      {
        const { shopOrderModel } = require('../models/shopOrder.model');
        const shopOrder = await shopOrderModel.findOne({ razorpayOrderId: orderId });
        if (shopOrder) {
          if (shopOrder.paymentStatus === 'pending') {
            shopOrder.paymentStatus = 'failed';
            shopOrder.statusHistory.push({ status: 'payment_failed', note: 'Razorpay reported payment.failed', at: new Date() });
            await shopOrder.save();
            console.log('Shop order marked failed:', shopOrder.orderNumber);
          }
          break;
        }
      }
      // Program registration fees (Admin → Programs): pending → failed unless a
      // retry on the same order was captured.
      {
        const { markProgramRegistrationFailedByOrder } = require('./program.controller');
        const programReg = await markProgramRegistrationFailedByOrder({ orderId, payment });
        if (programReg) {
          console.log('Program registration payment.failed handled for order', orderId, '->', programReg.paymentStatus);
          break;
        }
      }
      // Only mark as failed if there's no captured payment on this order
      // (Razorpay can send payment.failed for one attempt while a retry
      // succeeds — we don't want to overwrite a completed donation).
      const donation = await donationModel.findOne({ razorpayOrderId: orderId });
      // Keep Razorpay's reason for every failed attempt (bank declined, UPI
      // request expired, cancelled by the donor…), whatever happens next.
      if (donation) {
        try {
          await recordPaymentFailure(donation._id, payment);
        } catch (e) {
          console.warn('recordPaymentFailure failed:', e && e.message ? e.message : e);
        }
      }
      if (donation && donation.status === 'pending') {
        try {
          const created = createRazorpayInstance(donation.paymentAccount);
          if (created) {
            const payments = await created.instance.orders.fetchPayments(orderId);
            const captured = (payments.items || []).find((p) => p.status === 'captured');
            if (captured) {
              await completeDonation({ orderId, paymentId: captured.id });
              console.log('payment.failed webhook but found captured payment for order', orderId);
            } else {
              await donationModel.findByIdAndUpdate(donation._id, {
                status: 'failed',
                razorpayPaymentId: payment.id,
              });
              console.log('Donation marked failed for order', orderId);
            }
          }
        } catch (rzpErr) {
          // If Razorpay check fails, still mark as failed based on the webhook event
          await donationModel.findByIdAndUpdate(donation._id, {
            status: 'failed',
            razorpayPaymentId: payment.id,
          });
          console.log('Donation marked failed (Razorpay check failed) for order', orderId);
        }
      }
      break;
    }
    case 'payment.downtime.started':
    case 'payment.downtime.updated':
    case 'payment.downtime.resolved': {
      // A bank / UPI app / card network Razorpay routes through is down or
      // degraded. Kept for 30 days so Admin → Payment failures can line
      // failures up against outages.
      await recordDowntime(event.event, event.payload);
      break;
    }
    case 'subscription.activated': {
      // Marks the unpaid sign-up record "active" (mandate approved, first
      // charge on its way) — only while it is still pending. Razorpay can send
      // this after the first charge was already confirmed; overwriting a
      // completed record made the next charge look like a later month, which
      // cloned a duplicate record and sent a second WhatsApp receipt.
      const sub = event.payload && event.payload.subscription && event.payload.subscription.entity;
      if (sub) {
        await donationModel.findOneAndUpdate(
          { subscriptionId: sub.id, status: 'pending', razorpayPaymentId: { $in: [null, ''] } },
          { status: 'active' }
        );
      }
      break;
    }
    case 'subscription.charged': {
      // Fires for EVERY charge on a subscription, including the very first
      // one (also handled by verifyPayment via the frontend). For month 2
      // onwards, this is the ONLY signal we ever get — Razorpay just
      // auto-debits in the background with no frontend interaction at all.
      // Shared logic (idempotent, handles the first-charge edge case,
      // clones all relevant fields) lives in handleSubscriptionCharged so
      // this inline path and the queued worker never drift apart.
      const result = await handleSubscriptionCharged(event.payload);
      if (result.ok && !result.skipped) {
        console.log('subscription.charged: recurring donation completed', result.donationId);
      } else if (result.skipped) {
        console.log('subscription.charged: skipped —', result.reason);
      } else {
        console.warn('subscription.charged: could not process —', result.reason);
      }
      break;
    }
    case 'subscription.cancelled': {
      const sub = event.payload && event.payload.subscription && event.payload.subscription.entity;
      if (sub) await donationModel.updateMany({ subscriptionId: sub.id, isRecurring: true, status: { $nin: ['completed', 'cancelled'] } }, { status: 'cancelled' });
      break;
    }
    case 'subscription.completed': {
      const sub = event.payload && event.payload.subscription && event.payload.subscription.entity;
      if (sub) await donationModel.findOneAndUpdate({ subscriptionId: sub.id, isRecurring: true, status: 'active' }, { status: 'completed' });
      break;
    }
    default:
      console.log('Unhandled event:', event.event);
  }
}

// The occasion a seva is offered for (Brick / Square Foot Seva form). Only the four known
// occasions are kept, the date must be a real YYYY-MM-DD, and the donor's own wording for
// "other" is trimmed - so nothing arbitrary is stored from a public endpoint.
const DEDICATION_OCCASIONS = ["birthday", "wedding_anniversary", "death_anniversary", "other"];
function dedicationFromBody(body) {
  const occasion = DEDICATION_OCCASIONS.includes(body.dedicationOccasion) ? body.dedicationOccasion : undefined;
  if (!occasion) return {};
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(body.dedicationDate || "")) ? String(body.dedicationDate) : undefined;
  const note = occasion === "other" ? String(body.dedicationNote || "").trim().slice(0, 80) || undefined : undefined;
  return { dedicationOccasion: occasion, dedicationDate: date, dedicationNote: note };
}

// Optional gotra: a short plain string, kept only for offerings above Rs 1,000.
function cleanGotram(v) {
  const t = String(v || "").trim().replace(/\s+/g, " ").slice(0, 60);
  return t || undefined;
}

const paymentController = {
  createOrder: async (req, res) => {
    try {
      // A donation credited to a preacher (a seva-page link whose code resolves to a devotee with a DCC id other
      // than the temple's default 36) gets no Maha Prasadam. Donations under ID 36 (no code, an unknown code,
      // a campaigner link, or any /donations page) are unchanged.
      const _attr = await require('../utils/preacherRef').attributionFor({
        sourcePage: req.body.sourcePage,
        campaignerSlug: req.body.campaignerSlug,
        preacherRef: req.body.preacherRef || (req.body.utm && req.body.utm.ref),
      });
      const noPrasadamForPreacherLink = !req.body.campaignerSlug && _attr.dccEnrolledById != null && Number(_attr.dccEnrolledById) !== 36;
      const {
        name,
        email,
        mobile,
        amount,
        certificate,
        panNumber,
        mahaprasadam,
        prasadamAddress,
        sourcePage,
        sevakName,
        sevaDate,
        dob,
        sevaName,
        legacySevaId,
        message,
      } = req.body;

      if (belowMinimum(amount)) {
        return res.status(400).send(MIN_AMOUNT_MESSAGE);
      }

      // A mobile that was sent must be a real one. A "+91 ..." form is cleaned first, so the donor's own number is
      // what gets stored and what the WhatsApp receipt goes to. Not sent at all: unchanged (the forms always send it).
      const mobileGiven = mobile || req.body.donorMobile;
      if (mobileGiven) {
        const cleaned = cleanMobile(mobileGiven);
        if (!isValidMobile(cleaned)) return res.status(400).send(MOBILE_MESSAGE);
      }

      // A PAN that was sent must be a real one (strict format, see utils/pan.js): it goes on the 80G receipt.
      const panGiven = panNumber || req.body.panNumber;
      if (panGiven && !isValidPan(panGiven)) return res.status(400).send(PAN_MESSAGE);

      const razorpay = createRazorpayInstance(req.body.account);
      if (!razorpay) return res.status(500).json({ message: 'Razorpay keys not configured on server' });
      const { account, instance } = razorpay;

      const options = {
        amount: Math.round(Number(amount) * 100),
        currency: 'INR',
        receipt: `receipt_${Date.now()}`,
        payment_capture: 1,
        notes: {
          sourcePage: sourcePage || '',
          festivalSlug: req.body.festivalSlug || '',
          sevaName: sevaName || '',
          legacySevaId: legacySevaId ? String(legacySevaId) : '',
          campaignerSlug: req.body.campaignerSlug || '',
        },
      };

      const order = await instance.orders.create(options);

      let resolvedFestivalId = req.body.festivalId;
      if (!resolvedFestivalId && req.body.festivalSlug) {
        try {
          const { festivalDonationModel } = require('../models/festivalDonation.model');
          const fest = await festivalDonationModel.findOne({ slug: req.body.festivalSlug }).select('_id');
          if (fest) resolvedFestivalId = fest._id;
        } catch (err) {
          console.warn('Could not resolve festivalSlug to festivalId', req.body.festivalSlug, err);
        }
      }

      const donation = await donationModel.create({
        donorName: name || req.body.donorName || 'Anonymous',
        donorEmail: email || req.body.donorEmail,
        donorMobile: cleanMobile(mobile || req.body.donorMobile) || undefined,
        amount,
        type: req.body.type || (sourcePage === 'donations' ? 'Donation' : undefined),
        sourcePage,
        sevaName,
        sevaSlug: req.body.sevaSlug ? String(req.body.sevaSlug).slice(0, 80) : undefined,
        // Page hero banner, used as the pending-payment reminder's header image.
        bannerImage: sanitizeBannerImage(req.body.bannerImage),
        legacySevaId,
        message: message || undefined,
        paymentAccount: account.name,
        panNumber: cleanPan(panNumber || req.body.panNumber) || undefined,
        certificate: certificate || req.body.certificate,
        sevakName: sevakName || req.body.sevakName || undefined,
        sevaDate: sevaDate || req.body.sevaDate || undefined,
        dob: dob || req.body.dob || undefined,
        ...dedicationFromBody(req.body),
        gotram: Number(amount) > 1000 ? cleanGotram(req.body.gotram) : undefined,
        // Preacher-credited donations never get Maha Prasadam (see noPrasadamForPreacherLink above).
        wantPrasadam: noPrasadamForPreacherLink ? false : (mahaprasadam || req.body.wantPrasadam),
        prasadamAddress: noPrasadamForPreacherLink ? undefined : (prasadamAddress || req.body.prasadamAddress),
        festivalSlug: req.body.festivalSlug || undefined,
        campaignerSlug: req.body.campaignerSlug || undefined,
        // Receipt attribution: the campaigner's temple devotee, or the preacher whose seva-page link
        // (/anna-daan-seva/ABRD) the donor came through. Snapshot now so later devotee edits don't change it.
        ...(await require('../utils/preacherRef').attributionFor({
          sourcePage,
          campaignerSlug: req.body.campaignerSlug,
          preacherRef: req.body.preacherRef || (req.body.utm && req.body.utm.ref),
        })),
        festivalId: resolvedFestivalId,
        razorpayOrderId: order.id,
        status: 'pending',
        utm: req.body.utm && typeof req.body.utm === 'object' ? {
          source: String(req.body.utm.source || '').slice(0, 100),
          medium: String(req.body.utm.medium || '').slice(0, 100),
          campaign: String(req.body.utm.campaign || '').slice(0, 100),
          content: String(req.body.utm.content || '').slice(0, 100),
          term: String(req.body.utm.term || '').slice(0, 100),
        } : undefined,
        // Meta Pixel/CAPI: browser sends a shared event_id (for dedup) plus
        // the _fbp/_fbc cookies. We also capture the real client IP + UA
        // server-side for better CAPI match quality.
        metaEventId: req.body.metaEventId ? String(req.body.metaEventId).slice(0, 100) : undefined,
        metaFbp: req.body.metaFbp ? String(req.body.metaFbp).slice(0, 200) : undefined,
        metaFbc: req.body.metaFbc ? String(req.body.metaFbc).slice(0, 200) : undefined,
        metaClientIp: (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket?.remoteAddress || undefined,
        metaUserAgent: req.headers['user-agent'] ? String(req.headers['user-agent']).slice(0, 400) : undefined,
      });

      return res.status(200).json({ orderId: order.id, key: account.key_id, donationId: donation._id });
    } catch (err) {
      try {
        const serialized = JSON.stringify(err, Object.getOwnPropertyNames(err));
        console.error('createOrder error', serialized);
      } catch (e) {
        console.error('createOrder error', err && err.stack ? err.stack : err);
      }
  let errStr = '';
  try { errStr = JSON.stringify(err, Object.getOwnPropertyNames(err)); } catch (e) { errStr = String(err); }
  const razorpayStatus = err && err.statusCode ? err.statusCode : undefined;
  const razorpayBody = err && err.error ? err.error : undefined;
  return res.status(500).json({ message: 'Failed to create order', error: err && err.message ? err.message : errStr, razorpayStatus, razorpayBody });
    }
  },

  // POST /payments/subscription — monthly autopay. Creates a Razorpay Plan
  // for the chosen amount, then a Subscription the donor authorises once via
  // checkout. Razorpay then auto-charges every month. The first charge is
  // confirmed through verifyPayment (subscription-aware); subsequent monthly
  // charges arrive as `subscription.charged` webhook events.
  // NOTE: requires the Subscriptions feature to be enabled on the Razorpay
  // account and API keys with subscription access.
  createSubscription: async (req, res) => {
    try {
      const {
        name, email, mobile, amount, certificate, panNumber,
        sourcePage, sevaName, sevaUnitLabel,
      } = req.body;

      if (belowMinimum(amount)) {
        return res.status(400).send(MIN_AMOUNT_MESSAGE);
      }

      // A mobile that was sent must be a real one. A "+91 ..." form is cleaned first, so the donor's own number is
      // what gets stored and what the WhatsApp receipt goes to. Not sent at all: unchanged (the forms always send it).
      const mobileGiven = mobile || req.body.donorMobile;
      if (mobileGiven) {
        const cleaned = cleanMobile(mobileGiven);
        if (!isValidMobile(cleaned)) return res.status(400).send(MOBILE_MESSAGE);
      }

      // A PAN that was sent must be a real one (strict format, see utils/pan.js): it goes on the 80G receipt.
      const panGiven = panNumber || req.body.panNumber;
      if (panGiven && !isValidPan(panGiven)) return res.status(400).send(PAN_MESSAGE);

      const razorpay = createRazorpayInstance(req.body.account);
      if (!razorpay) return res.status(500).json({ message: 'Razorpay keys not configured on server' });
      const { account, instance } = razorpay;

      const amountPaise = Math.round(Number(amount) * 100);
      // Number of monthly billing cycles. Razorpay requires a finite count;
      // 120 (10 years) is effectively "until the donor cancels". Override via
      // SUBSCRIPTION_TOTAL_COUNT if a different horizon is desired.
      const totalCount = Number(process.env.SUBSCRIPTION_TOTAL_COUNT || 120);

      // 1) Reuse an existing Razorpay Plan for this amount+account, or create
      // one. Creating a plan per subscription would accumulate thousands of
      // duplicate plans on the Razorpay dashboard.
      let planId;
      const existingPlan = await planModel.findOne({ amount: Number(amount), account: account.name });
      if (existingPlan) {
        planId = existingPlan.planId;
      } else {
        const newPlan = await instance.plans.create({
          period: 'monthly',
          interval: 1,
          item: {
            name: String(sevaName || 'Monthly Seva').slice(0, 250),
            amount: amountPaise,
            currency: 'INR',
          },
          notes: { sevaName: sevaName || '', sourcePage: sourcePage || '' },
        });
        planId = newPlan.id;
        await planModel.create({ amount: Number(amount), account: account.name, planId });
      }

      // 2) A subscription on that plan for the donor to authorise.
      // customer_notify: 0 — we send our own WhatsApp receipt; Razorpay
      // emails/SMS would double-notify the donor.
      const subscription = await instance.subscriptions.create({
        plan_id: planId,
        total_count: totalCount,
        quantity: 1,
        customer_notify: 0,
        notes: {
          sourcePage: sourcePage || '',
          sevaName: sevaName || '',
          sevaUnitLabel: sevaUnitLabel || '',
        },
      });

      // 3) A pending donation record for the first charge, flagged recurring.
      const donation = await donationModel.create({
        donorName: name || req.body.donorName || 'Anonymous',
        donorEmail: email || req.body.donorEmail,
        donorMobile: cleanMobile(mobile || req.body.donorMobile) || undefined,
        amount,
        type: req.body.type,
        sourcePage,
        sevaName,
        paymentAccount: account.name,
        panNumber: cleanPan(panNumber || req.body.panNumber) || undefined,
        certificate: certificate || req.body.certificate,
        subscriptionId: subscription.id,
        isRecurring: true,
        status: 'pending',
        campaignerSlug: req.body.campaignerSlug || undefined,
        ...(await require('../utils/preacherRef').attributionFor({
          sourcePage,
          campaignerSlug: req.body.campaignerSlug,
          preacherRef: req.body.preacherRef || (req.body.utm && req.body.utm.ref),
        })),
        utm: req.body.utm && typeof req.body.utm === 'object' ? {
          source: String(req.body.utm.source || '').slice(0, 100),
          medium: String(req.body.utm.medium || '').slice(0, 100),
          campaign: String(req.body.utm.campaign || '').slice(0, 100),
          content: String(req.body.utm.content || '').slice(0, 100),
          term: String(req.body.utm.term || '').slice(0, 100),
        } : undefined,
      });

      return res.status(200).json({
        subscriptionId: subscription.id,
        key: account.key_id,
        donationId: donation._id,
      });
    } catch (err) {
      let errStr = '';
      try { errStr = JSON.stringify(err, Object.getOwnPropertyNames(err)); } catch (e) { errStr = String(err); }
      console.error('createSubscription error', errStr);
      const razorpayStatus = err && err.statusCode ? err.statusCode : undefined;
      const razorpayBody = err && err.error ? err.error : undefined;
      return res.status(500).json({ message: 'Failed to create subscription', error: err && err.message ? err.message : errStr, razorpayStatus, razorpayBody });
    }
  },

  // SECURITY: the Razorpay signature only proves that the order (or
  // subscription) and the payment belong together — not that they belong to
  // the donation being completed. Before this check, a ₹100 payment on one
  // order could be sent with the donationId of an unpaid ₹10,00,000
  // donation and complete it (DCC 80G receipt + WhatsApp), reusable without
  // limit; a `{"$ne": null}` donationId completed an arbitrary pending one.
  // A donation's order/subscription is fixed when it is created and never
  // reassigned, so a genuine payment always matches its own donation.
  verifyPayment: async (req, res) => {
    try {
      // Plain strings only — an object here would be a Mongo query operator.
      const str = (v) => (typeof v === 'string' ? v.trim() : '');
      const orderId = str(req.body.razorpay_order_id);
      const paymentId = str(req.body.razorpay_payment_id);
      const signature = str(req.body.razorpay_signature);
      const subscriptionId = str(req.body.razorpay_subscription_id);
      const rawDonationId = req.body.donationId;
      if (rawDonationId != null && rawDonationId !== '' && !(typeof rawDonationId === 'string' && /^[0-9a-f]{24}$/i.test(rawDonationId))) {
        return res.status(400).json({ message: 'Invalid donation reference' });
      }
      const donationId = rawDonationId || null;

      if (!paymentId || !signature) {
        return res.status(400).json({ message: 'Payment verification details missing' });
      }
      const isSubscription = !!subscriptionId;
      if (!isSubscription && !orderId) {
        return res.status(400).json({ message: 'Payment verification details missing' });
      }

      const query = donationId
        ? { _id: donationId }
        : isSubscription
          ? { subscriptionId }
          : { razorpayOrderId: orderId };
      const donation = await donationModel.findOne(query);
      if (!donation) return res.status(404).json({ message: 'Donation not found' });

      // The payment must be for THIS donation's own order / subscription.
      const belongs = isSubscription
        ? !!donation.subscriptionId && donation.subscriptionId === subscriptionId
        : !!donation.razorpayOrderId && donation.razorpayOrderId === orderId;
      if (!belongs) {
        console.warn(
          `verifyPayment: ${isSubscription ? 'subscription' : 'order'} ${isSubscription ? subscriptionId : orderId} ` +
          `does not belong to donation ${String(donation._id)} — rejected`
        );
        return res.status(400).json({ message: 'This payment does not belong to this donation' });
      }

      const account = resolveAccount(donation.paymentAccount);
      if (!account.key_secret) return res.status(500).json({ message: 'Razorpay keys not configured on server' });

      // Subscriptions sign as payment_id|subscription_id; one-time orders as
      // order_id|payment_id.
      const signedBody = isSubscription ? `${paymentId}|${subscriptionId}` : `${orderId}|${paymentId}`;
      const expected = crypto.createHmac('sha256', account.key_secret).update(signedBody).digest('hex');
      const sigOk = expected.length === signature.length &&
        crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(signature));
      if (!sigOk) {
        return res.status(400).json({ message: 'Invalid payment signature' });
      }

      // One payment completes one donation. A monthly charge the
      // subscription.charged webhook already recorded on its own copy of this
      // subscription is the donor's own payment: answer with that record.
      const other = await donationModel.findOne({ razorpayPaymentId: paymentId, _id: { $ne: donation._id } });
      if (other) {
        if (isSubscription && other.subscriptionId === subscriptionId) {
          return res.status(200).json({ message: 'Payment verified', donation: other });
        }
        console.warn(`verifyPayment: payment ${paymentId} already recorded on donation ${String(other._id)} — rejected for ${String(donation._id)}`);
        return res.status(409).json({ message: 'This payment is already recorded against another donation' });
      }

      const updated = await markDonationCompleted({
        donationId: donation._id,
        orderId: isSubscription ? undefined : orderId,
        paymentId,
      });

      res.status(200).json({ message: 'Payment verified', donation: updated });

      // DCC sync, WhatsApp receipt, and Meta CAPI run in the background
      // so the donor sees the thank-you page immediately. Errors are
      // recorded per-donation for admin visibility (Resend Receipt /
      // Resend WhatsApp actions).
      if (updated) {
        setImmediate(() => {
          runPostCompletionPipeline(updated._id, paymentId).catch((err) => {
            console.error('Background pipeline error for donation', String(updated._id), err && err.message ? err.message : err);
          });
        });
      }
      return;
    } catch (err) {
      console.error('verifyPayment error', err && err.stack ? err.stack : err);
      return res.status(500).json({ message: 'Failed to verify payment' });
    }
  },

  // Separate, explicit webhook per Razorpay account (each account's own
  // dashboard gets its own URL to paste in, tied to exactly one secret --
  // no ambiguity about which secret belongs where, and no looping through
  // every configured account trying to find a signature match).
  webhookFor: (accountName) => async (req, res) => {
    try {
      const signature = req.headers['x-razorpay-signature'];
      if (!signature) return res.status(400).send('Signature missing');

      const account = resolveAccount(accountName);
      if (!account.webhook_secret) {
        console.warn(`Webhook received for "${accountName}" but no webhook secret is configured for it.`);
        return res.status(500).send(`No webhook secret configured for account "${accountName}"`);
      }

      const body = (req.body && req.body.toString) ? req.body.toString() : JSON.stringify(req.body || {});
      const expected = crypto.createHmac('sha256', account.webhook_secret).update(body).digest('hex');
      if (expected !== signature) {
        console.warn(`Invalid webhook signature for account "${accountName}"`);
        return res.status(400).send('Invalid signature');
      }

      const event = JSON.parse(body);
      console.log(`Webhook Event [${accountName}]:`, event.event);

      // CRITICAL: respond to Razorpay IMMEDIATELY after signature
      // verification. Razorpay's delivery timeout is short; any slow work
      // here (e.g. a slow external call) reads as delivery
      // failure and gets the webhook auto-disabled after 24h of retries —
      // which has now happened twice. All processing happens after the
      // response; failures there are logged and recoverable via the
      // /donations/audit-pending reconciliation endpoint.
      res.status(200).send('Webhook received');

      setImmediate(async () => {
        // Processed in-process right after the 200. (There used to be an
        // optional Redis queue + worker here; it was never enabled in
        // production and Redis has been removed.) Failures are logged and
        // recoverable via the /donations/audit-pending reconciliation.
        try {
          await processWebhookEventInline(event);
        } catch (procErr) {
          console.error('Inline webhook processing error:', procErr && procErr.stack ? procErr.stack : procErr);
        }
      });
    } catch (error) {
      console.error('webhook error', error && error.stack ? error.stack : error);
      if (!res.headersSent) return res.status(500).send('Webhook error');
    }
  },
  // POST /payments/reconcile/:donationId — admin-only manual recovery for a
  // donation stuck 'pending' when the payment actually succeeded on
  // Razorpay's side (e.g. the browser closed before /verify ran, and the
  // webhook either wasn't configured yet or also missed it). Queries
  // Razorpay directly for the real payment status rather than guessing,
  // and only marks it complete if Razorpay confirms a captured payment --
  // runs through the exact same completeDonation() pipeline (DCC +
  // WhatsApp) as a normal successful checkout.
  reconcile: async (req, res) => {
    try {
      const donation = await donationModel.findById(req.params.donationId);
      if (!donation) return res.status(404).json({ message: 'Donation not found' });
      if (!donation.razorpayOrderId) {
        return res.status(400).json({ message: 'This donation has no Razorpay order ID to check.' });
      }
      if (donation.status === 'completed') {
        return res.status(200).json({ message: 'Already marked completed.', status: donation.status });
      }

      const created = createRazorpayInstance(donation.paymentAccount);
      if (!created) {
        return res.status(500).json({ message: `Razorpay is not configured for account "${donation.paymentAccount || 'default'}".` });
      }

      const payments = await created.instance.orders.fetchPayments(donation.razorpayOrderId);
      const captured = (payments.items || []).find((p) => p.status === 'captured');

      if (!captured) {
        const statuses = (payments.items || []).map((p) => p.status);
        return res.status(200).json({
          message: statuses.length
            ? `Razorpay shows no captured payment for this order (found: ${statuses.join(', ')}). Leaving as pending.`
            : 'Razorpay has no payment attempts at all for this order — the donor likely never completed checkout. Leaving as pending.',
          razorpayPayments: payments.items,
        });
      }

      const completed = await completeDonation({ orderId: donation.razorpayOrderId, paymentId: captured.id });
      return res.status(200).json({
        message: `Razorpay confirms this payment was captured (₹${(captured.amount / 100).toLocaleString('en-IN')}). Donation marked completed and DCC/WhatsApp pipeline triggered.`,
        razorpayPaymentId: captured.id,
        donation: completed,
      });
    } catch (error) {
      console.error('reconcile error', error && error.stack ? error.stack : error);
      res.status(500).json({ message: error.message || 'Reconcile failed' });
    }
  },

  // GET /payments/status/:orderId — public, no auth required.
  // Called by the frontend to check whether a payment completed on the
  // backend (via webhook) after the donor navigated away from the
  // Razorpay checkout widget before the success callback fired — e.g.
  // a UPI payment in PhonePe/GPay where the donor switches apps and
  // doesn't return to the browser. The orderId is used as the access
  // key (long random Razorpay string, not guessable). Only safe
  // non-sensitive fields are returned.
  checkStatus: async (req, res) => {
    try {
      const { orderId } = req.params;
      if (!orderId) return res.status(400).json({ message: 'orderId is required' });

      let donation = await donationModel
        .findOne({ razorpayOrderId: orderId })
        .select('status receiptNumber dccSyncStatus whatsappReceiptSentAt donorName amount sevaName type createdAt razorpayOrderId paymentAccount')
        .lean();

      if (!donation) return res.status(404).json({ found: false });

      // ?live=1 — also ask Razorpay (the webhook can lag a few seconds).
      // Used before offering the PhonePe / UPI fallback, so a donor whose
      // payment actually went through is never asked to pay again.
      let inProgress = false;
      if (req.query.live === '1' && donation.status !== 'completed') {
        try {
          const { liveCheckDonationOrder } = require('../services/liveOrderCheck.service');
          const live = await liveCheckDonationOrder(donation);
          inProgress = live.inProgress;
          if (live.completed) donation = { ...donation, status: 'completed' };
        } catch (e) {
          console.warn('checkStatus live check failed:', e && e.message ? e.message : e);
        }
      }

      res.status(200).json({
        found: true,
        status: donation.status,
        completed: donation.status === 'completed',
        inProgress,
        receiptReady: !!(donation.receiptNumber),
        whatsappSent: !!(donation.whatsappReceiptSentAt),
        donorName: donation.donorName,
        amount: donation.amount,
        sevaName: donation.sevaName || donation.type,
        createdAt: donation.createdAt,
      });
    } catch (error) {
      console.error('checkStatus error', error && error.message ? error.message : error);
      res.status(500).json({ message: 'Status check failed' });
    }
  },

  // GET /payments/audit-subscriptions?account=default — ADMIN ONLY.
  // Fetches real subscription records directly from Razorpay's API and
  // cross-references each one against our own database (matched by
  // subscriptionId). Surfaces exactly which real Razorpay subscriptions
  // we have NO donation record for at all, and which charges Razorpay
  // shows that our database doesn't — the ground truth check for
  // "I see recurring payments in Razorpay that aren't showing up here".
  auditSubscriptions: async (req, res) => {
    try {
      const accountName = req.query.account || 'default';
      const deep = req.query.deep === 'true';
      const created = createRazorpayInstance(accountName);
      if (!created) {
        return res.status(500).json({ message: `Razorpay not configured for account "${accountName}"` });
      }

      const razorpaySubscriptions = await created.instance.subscriptions.all({ count: 100 });
      const results = [];

      for (const sub of razorpaySubscriptions.items || []) {
        const ourDonations = await donationModel
          .find({ subscriptionId: sub.id })
          .sort({ createdAt: 1 })
          .select('donorName amount status razorpayPaymentId createdAt lastPaymentDate')
          .lean();

        let razorpayPaymentCount = 0;
        try {
          const invoices = await created.instance.subscriptions.fetch(sub.id);
          razorpayPaymentCount = invoices.paid_count || 0;
        } catch {}

        const ourCompletedCount = ourDonations.filter((d) => d.status === 'completed').length;
        const gap = razorpayPaymentCount > ourCompletedCount;

        const entry = {
          subscriptionId: sub.id,
          razorpayStatus: sub.status,
          planId: sub.plan_id,
          razorpayPaidCount: razorpayPaymentCount,
          totalCount: sub.total_count,
          createdAt: sub.created_at ? new Date(sub.created_at * 1000) : null,
          currentEnd: sub.current_end ? new Date(sub.current_end * 1000) : null,
          notes: sub.notes || {},
          ourDonationRecords: ourDonations.length,
          ourRecords: ourDonations,
          gap,
        };

        // deep=true fetches the actual linked payments for gap subscriptions,
        // to recover donor identity (email/contact are on the Payment entity
        // even when not in the subscription's own notes).
        if (deep && gap) {
          try {
            const payments = await created.instance.invoices.all({ subscription_id: sub.id, count: 20 });
            entry.razorpayPayments = (payments.items || []).map((inv) => ({
              invoiceId: inv.id,
              paymentId: inv.payment_id,
              status: inv.status,
              amount: inv.amount ? inv.amount / 100 : null,
              date: inv.date ? new Date(inv.date * 1000) : null,
              customerName: inv.customer_details?.name || null,
              customerEmail: inv.customer_details?.email || null,
              customerContact: inv.customer_details?.contact || null,
            }));
          } catch (e) {
            entry.razorpayPaymentsError = e.message || String(e);
          }
        }

        results.push(entry);
      }

      const withGaps = results.filter((r) => r.gap);
      const noRecordAtAll = results.filter((r) => r.ourDonationRecords === 0);

      res.status(200).json({
        success: true,
        totalRazorpaySubscriptions: results.length,
        subscriptionsWithNoDbRecordAtAll: noRecordAtAll.length,
        subscriptionsWithPaymentGaps: withGaps.length,
        results,
      });
    } catch (error) {
      console.error('auditSubscriptions error', error && error.message ? error.message : error);
      res.status(500).json({ message: error.message || 'Audit failed' });
    }
  },

  // POST /payments/backfill-subscription-gaps?account=default&execute=true
  // ADMIN ONLY. Recovers donation records for REAL subscription charges
  // that Razorpay processed but we have zero record of (found via
  // audit-subscriptions). For each gap subscription, fetches the Plan
  // (for the seva name) and every paid invoice (for the actual historical
  // charge date/amount/donor email+phone), then creates the missing
  // donation record(s) with the ORIGINAL charge date preserved (not
  // today's date) and runs each through the full completion pipeline
  // (DCC sync + WhatsApp receipt) so these donors finally get what
  // they're owed.
  //
  // execute=true is required to actually create records and send
  // WhatsApp messages — without it, this only returns a preview of
  // exactly what would be created/sent, for review before any donor is
  // contacted about a months-old transaction.
  backfillSubscriptionGaps: async (req, res) => {
    try {
      const accountName = req.query.account || 'default';
      const execute = req.query.execute === 'true';
      const created = createRazorpayInstance(accountName);
      if (!created) {
        return res.status(500).json({ message: `Razorpay not configured for account "${accountName}"` });
      }

      const razorpaySubscriptions = await created.instance.subscriptions.all({ count: 100 });
      const planCache = new Map();
      const preview = [];
      let recordsCreated = 0;

      for (const sub of razorpaySubscriptions.items || []) {
        const ourDonations = await donationModel.find({ subscriptionId: sub.id }).select('razorpayPaymentId status').lean();
        const ourCompletedCount = ourDonations.filter((d) => d.status === 'completed').length;

        let paidCount = 0;
        try {
          const subDetail = await created.instance.subscriptions.fetch(sub.id);
          paidCount = subDetail.paid_count || 0;
        } catch { continue; }

        if (paidCount <= ourCompletedCount) continue; // no gap for this subscription

        // Seva name from the Plan (cached to avoid refetching the same plan repeatedly).
        let sevaName = 'Monthly Seva';
        if (!planCache.has(sub.plan_id)) {
          try {
            const plan = await created.instance.plans.fetch(sub.plan_id);
            planCache.set(sub.plan_id, plan.item && plan.item.name ? plan.item.name : 'Monthly Seva');
          } catch { planCache.set(sub.plan_id, 'Monthly Seva'); }
        }
        sevaName = planCache.get(sub.plan_id);

        let invoices = [];
        try {
          const invoiceRes = await created.instance.invoices.all({ subscription_id: sub.id, count: 20 });
          invoices = (invoiceRes.items || []).filter((inv) => inv.status === 'paid');
        } catch (e) {
          preview.push({ subscriptionId: sub.id, error: `Could not fetch invoices: ${e.message || e}` });
          continue;
        }

        for (const inv of invoices) {
          const alreadyRecorded = await donationModel.findOne({ razorpayPaymentId: inv.payment_id });
          if (alreadyRecorded) continue; // this specific charge already has a record

          const entry = {
            subscriptionId: sub.id,
            paymentId: inv.payment_id,
            amount: inv.amount ? inv.amount / 100 : null,
            chargeDate: inv.date ? new Date(inv.date * 1000) : null,
            donorEmail: inv.customer_details && inv.customer_details.email || null,
            donorMobile: inv.customer_details && inv.customer_details.contact || null,
            sevaName,
          };

          if (execute) {
            const newDonation = await donationModel.create({
              donorName: entry.donorEmail ? entry.donorEmail.split('@')[0] : 'Devotee',
              donorEmail: entry.donorEmail || undefined,
              donorMobile: entry.donorMobile ? entry.donorMobile.replace(/^\+91/, '') : undefined,
              amount: entry.amount,
              type: 'Monthly Seva',
              sourcePage: 'recovered-subscription-backfill',
              sevaName,
              paymentAccount: accountName,
              subscriptionId: sub.id,
              isRecurring: true,
              status: 'pending',
              razorpayPaymentId: inv.payment_id,
              createdAt: entry.chargeDate || new Date(),
            });
            await completeDonation({ donationId: newDonation._id, paymentId: inv.payment_id });
            entry.donationId = newDonation._id.toString();
            entry.action = 'CREATED_AND_COMPLETED';
            recordsCreated++;
          } else {
            entry.action = 'WOULD_CREATE';
          }

          preview.push(entry);
        }
      }

      res.status(200).json({
        success: true,
        mode: execute ? 'EXECUTED — records created, DCC+WhatsApp triggered' : 'PREVIEW ONLY — nothing created or sent',
        recordsCreated,
        totalGapsFound: preview.length,
        preview,
      });
    } catch (error) {
      console.error('backfillSubscriptionGaps error', error && error.message ? error.message : error);
      res.status(500).json({ message: error.message || 'Backfill failed' });
    }
  },
};

module.exports = { paymentController, createRazorpayInstance };
