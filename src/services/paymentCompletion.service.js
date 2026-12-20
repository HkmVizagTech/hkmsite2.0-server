const fs = require("fs");
const os = require("os");
const path = require("path");
const { donationModel } = require("../models/donation.model");
const { syncDonationToDcc } = require("./dcc.service");
const {
  isWhatsAppConfigured,
  sendTemplateMessage,
  sendTemplateMessageWithAttachment,
} = require("./whatsapp.service");
const {
  isGupshupReceiptConfigured,
  sendReceiptWhatsappViaGupshup,
} = require("./gupshup.service");
const { generateReceiptBuffer } = require("./receipt.service");
const { cacheDel, cacheKeys } = require("../cache/memoryCache");

// Approved Meta template for the receipt-with-PDF message. Confirmed from
// the real approved template: body expects 3 params — donor name
// ({{body_1}}), amount ({{body_2}}), seva/purpose ({{body_3}}).
// This is the message that carries the actual receipt. When DCC has not
// produced a receipt number yet, a plain acknowledgement goes out instead
// (THANKYOU_TEMPLATE_NAME) and this one still follows later — see the
// no-receipt branch in sendDonationWhatsAppReceipt below.
const RECEIPT_TEMPLATE_NAME = process.env.WAPI_RECEIPT_TEMPLATE_NAME || "common_donation_success_reciept";

// ---------------------------------------------------------------------------
// WHICH NUMBER SENDS THE RECEIPT
//
// "gupshup" (default) — the 917075176108 Gupshup number, template
//            common_donation_success_reciept_hkmv. Switched to this because
//            the Flaxxa number hit its messaging/quality limit and receipts
//            stopped being delivered. Gupshup takes the PDF as a public LINK,
//            so the receipt is uploaded to R2 first (see gupshup.service.js);
//            that means the R2_* vars must be set alongside the GUPSHUP_* ones.
// "flaxxa"  — the previous path: Flaxxa WAPI, template
//            common_donation_success_reciept, PDF posted as binary multipart.
//            Kept as a one-env-var rollback, nothing more.
//
// Set RECEIPT_WHATSAPP_PROVIDER=flaxxa in Railway to roll back without a deploy.
// The same three body variables are used either way, in the same order, so a
// switch changes only the number and the transport.
// ---------------------------------------------------------------------------
// "omni" is the name for the link-based route below ("gupshup" is its older name and still works).
const DEFAULT_RECEIPT_PROVIDER = () => {
  const p = String(process.env.RECEIPT_WHATSAPP_PROVIDER || "gupshup").toLowerCase();
  return p === "omni" ? "gupshup" : p;
};

// Source pages whose receipts go out from the Flaxxa number instead of the
// Gupshup one, so /donations can send from a different business number than
// the rest of the site. Comma-separated base source pages; change it on
// Railway without a deploy.
const FLAXXA_SOURCE_PAGES = new Set(
  String(process.env.RECEIPT_FLAXXA_SOURCE_PAGES || "donations")
    .split(",")
    .map((p) => p.trim().replace(/^\/+|\/+$/g, "").toLowerCase())
    .filter(Boolean)
);

// Same normalisation the pending-reminder service uses, so "/donations" and
// "/donations/c/ravi" both resolve to "donations".
const baseSourcePage = (sourcePage) =>
  String(sourcePage || "")
    .replace(/^\/+/, "")
    .replace(/\/c\/[^/]+$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();

const RECEIPT_PROVIDER = (donation) => {
  // On Omni every receipt goes the same way (one number); the "gupshup" branch below is the one that sends by link.
  if (require("./omni.service").omniOn()) return "gupshup";
  const page = baseSourcePage(donation && donation.sourcePage);
  if (page && FLAXXA_SOURCE_PAGES.has(page)) return "flaxxa";
  return DEFAULT_RECEIPT_PROVIDER();
};

// Plain-text acknowledgement, no PDF and no receipt number. Sent ONLY as a
// fallback when DCC has not produced a receipt number yet — see the long note
// at the no-receipt branch below for why this is a fallback and never a
// replacement. Set DONATION_THANKYOU_ENABLED=false to turn it off.
const THANKYOU_TEMPLATE_NAME =
  process.env.WAPI_THANKYOU_TEMPLATE_NAME || "regular_donation_success_message";
const THANKYOU_ENABLED = () =>
  String(process.env.DONATION_THANKYOU_ENABLED || "true") !== "false";

// Isolated on purpose: a WhatsApp failure (bad template name, Meta outage,
// invalid phone) must NEVER undo or break the donation record — the payment
// already succeeded and DCC (if configured) already has its own record.
// This mirrors the fix applied in subhojanam-server, where DCC, receipt
// generation, and WhatsApp send are each wrapped separately so one failing
// doesn't cascade into losing the others.
async function sendDonationWhatsAppReceipt(donation, { force = false } = {}) {
  const provider = RECEIPT_PROVIDER(donation);
  const configured = provider === "gupshup" ? isGupshupReceiptConfigured() : isWhatsAppConfigured();
  if (!configured) {
    return { ok: false, skipped: true, reason: "whatsapp_not_configured", provider };
  }
  if (!donation.donorMobile) return { ok: false, skipped: true, reason: "no_phone_number" };

  // No receipt number yet (DCC hasn't synced, or failed) -- per policy, no
  // WhatsApp message goes out at all until there's a real receipt to send.
  // This used to fall back to a plain "thank you" text template, but that
  // meant donors could get a WhatsApp message implying their donation was
  // fully processed even when DCC had actually failed (e.g. the DCC-side
  // duplicate-donor / outage cases found while debugging real donations).
  // The admin "Resend WhatsApp" action re-checks this same condition, so
  // once DCC is manually resynced, sending the real receipt is one click.
  if (!donation.receiptNumber) {
    // No receipt number means DCC has not synced (or failed). The PDF receipt
    // prints that number, so no receipt can go out yet — and historically
    // nothing at all went out, leaving the donor in silence.
    //
    // This now sends a plain acknowledgement instead. Three properties make
    // that safe, and all three matter:
    //
    //   1. It is a FALLBACK, never a replacement. It records
    //      whatsappThankYouSentAt, not whatsappReceiptSentAt, so the real
    //      receipt still sends the moment DCC returns a number, and the
    //      donation stays visible in the admin Needs Manual Receipt tab.
    //   2. It claims only what is true — the money was received. It does not
    //      say a receipt was issued, because none has been. That distinction
    //      is why the earlier version of this fallback was removed: it let a
    //      donor believe a failed DCC sync had completed.
    //   3. It is sent once. Re-running the pipeline (Razorpay delivers the
    //      same webhook twice) will not send a second one.
    if (!THANKYOU_ENABLED() || donation.whatsappThankYouSentAt) {
      return { ok: false, skipped: true, reason: "no_receipt_yet" };
    }

    // The acknowledgement template lives in Flaxxa, so it always goes from
    // that number regardless of which provider owns this page's receipt.
    if (!isWhatsAppConfigured()) {
      return { ok: false, skipped: true, reason: "no_receipt_yet" };
    }

    // Claim it before sending, so two pipeline runs racing each other cannot
    // both get past the check above.
    const claimed = await donationModel.findOneAndUpdate(
      { _id: donation._id, whatsappThankYouSentAt: { $in: [null, undefined] } },
      { whatsappThankYouSentAt: new Date() },
      { new: true }
    );
    if (!claimed) return { ok: false, skipped: true, reason: "no_receipt_yet" };

    const ackName = donation.donorName || "Donor";
    const ackAmount = Number(donation.amount || 0).toLocaleString("en-IN");
    const ackSeva = donation.sevaName || donation.type || "Seva";
    try {
      await sendTemplateMessage(donation.donorMobile, THANKYOU_TEMPLATE_NAME, [
        { type: "text", text: ackName },    // {{1}} donor name
        { type: "text", text: ackAmount },  // {{2}} amount
        { type: "text", text: ackSeva },    // {{3}} seva, in "support towards"
        { type: "text", text: ackSeva },    // {{4}} seva, in "is a sacred service"
      ]);
      return { ok: true, thankYouOnly: true, reason: "no_receipt_yet", provider: "flaxxa" };
    } catch (err) {
      // Release the claim so a later pipeline run (or the admin resend) can
      // try again — a failed send must not look like a sent one.
      await donationModel.findByIdAndUpdate(donation._id, { whatsappThankYouSentAt: null });
      const msg = err && err.message ? err.message : String(err);
      console.error("Thank-you acknowledgement failed for donation", String(donation._id), msg);
      return { ok: false, skipped: true, reason: "no_receipt_yet", thankYouError: msg };
    }
  }

  // HARD IDEMPOTENCY GUARD — a donor must NEVER receive two receipts for
  // the same transaction, "at any cost". This matters because
  // runPostCompletionPipeline (and therefore this function) can genuinely
  // be invoked more than once for the same already-completed donation —
  // Razorpay itself can and does deliver the same webhook event twice
  // (documented behavior; merchants are expected to handle it
  // idempotently), and completeDonation() previously re-ran the full
  // pipeline even when the donation was already completed before this fix.
  //
  // force=true is the ONLY way past this — reserved for the explicit
  // admin "Resend WhatsApp" action, a deliberate, human-initiated resend
  // (e.g. donor says they never received it), never for anything automatic.
  if (!force && donation.whatsappReceiptSentAt) {
    return { ok: true, skipped: true, reason: "already_sent" };
  }

  // Atomic lock — prevents a genuine concurrent double-send even under
  // force (e.g. an admin double-clicking "Resend" quickly, or an
  // automatic pipeline call racing a manual resend at the same instant).
  const lockQuery = { _id: donation._id, whatsappSendStatus: { $ne: "sending" } };
  if (!force) lockQuery.whatsappReceiptSentAt = { $in: [null, undefined] };

  const lock = await donationModel.findOneAndUpdate(
    lockQuery,
    { whatsappSendStatus: "sending" },
    { new: true }
  );
  if (!lock) {
    if (!force) {
      const latest = await donationModel.findById(donation._id);
      if (latest?.whatsappReceiptSentAt) return { ok: true, skipped: true, reason: "already_sent" };
    }
    return { ok: false, skipped: true, reason: "send_in_progress" };
  }

  // Bare number: both approved templates print the currency symbol and "/-"
  // themselves, so "2,500" here becomes "₹2,500/-" in the delivered message.
  const amountText = Number(donation.amount || 0).toLocaleString("en-IN");
  const donorName = donation.donorName || "Donor";
  const sevaText = donation.sevaName || donation.type || "Seva";
  const filename = `Donation_Receipt_${String(donation.donorName || "Donor").replace(/\s+/g, "_")}.pdf`;

  let tmpFile = null;
  try {
    const pdfBytes = await generateReceiptBuffer(donation._id);

    let sendResult = null;

    if (provider === "gupshup") {
      // Gupshup attaches the PDF from a public link (uploaded to R2 inside
      // this call) rather than as multipart binary.
      sendResult = await sendReceiptWhatsappViaGupshup({
        phone: donation.donorMobile,
        donorName,
        amountText,
        sevaName: sevaText,
        pdfBytes,
        filename,
        donationId: donation._id.toString(),
      });
    } else {
      tmpFile = path.join(os.tmpdir(), `receipt-${donation._id}-${Date.now()}.pdf`);
      fs.writeFileSync(tmpFile, pdfBytes);

      sendResult = await sendTemplateMessageWithAttachment(
        donation.donorMobile,
        RECEIPT_TEMPLATE_NAME,
        [
          { type: "text", text: donorName },
          { type: "text", text: amountText },
          { type: "text", text: sevaText },
        ],
        tmpFile,
        filename
      );
    }

    // The provider's message id is the join key the delivery callback needs
    // (/webhooks/whatsapp/gupshup). "submitted" is recorded deliberately, not
    // "sent": the API accepting the request is not the donor receiving it —
    // only the callback can say that.
    const messageId =
      (sendResult && (sendResult.messageId || sendResult.message_wamid || sendResult.wamid)) || null;

    await donationModel.findByIdAndUpdate(donation._id, {
      whatsappReceiptSentAt: new Date(),
      whatsappReceiptError: null,
      whatsappSendStatus: null,
      // What the record says is where it really went: Omni, unless the Gupshup fallback sent it.
      whatsappProvider: provider === "gupshup" && sendResult && sendResult.omniId ? "omni" : provider,
      whatsappMessageId: messageId,
      whatsappDeliveryStatus: "submitted",
      whatsappDeliveredAt: null,
    });
    return { ok: true, withPdf: true, provider, messageId };
  } catch (error) {
    // PDF generation or the WhatsApp send itself failed -- still no
    // message goes out (per policy), just record why for admin visibility.
    const message = error && error.message ? error.message : String(error);
    console.error(
      `WhatsApp PDF receipt failed via ${provider} for donation`,
      donation._id.toString(),
      message
    );
    await donationModel.findByIdAndUpdate(donation._id, { whatsappReceiptError: message, whatsappSendStatus: null });
    return { ok: false, error: message };
  } finally {
    if (tmpFile) {
      try { fs.unlinkSync(tmpFile); } catch {}
    }
  }
}

// ---------------------------------------------------------------------------
// FALLBACK — an Omni receipt that Meta refused after Omni had accepted it.
//
// Omni answers "queued" at once and Meta fails the message later (the number's spam / quality limit, a marketing
// hold ...). This site never hears of that - only DRM, which gets Omni's delivery reports, does - so DRM tells the
// site by message id and this sends the same receipt again from the Gupshup number.
//
// Safe to call twice for the same message: the donation is claimed first (whatsappFallbackAt), so a repeat finds
// it already claimed and does nothing. A failure of the fallback itself is recorded and NOT retried by itself;
// the admin Resend button is the way after that.
//
// Failures a second number cannot fix (not on WhatsApp, opted out) are not sent again.
// ---------------------------------------------------------------------------
const NO_FALLBACK_REASON = /131026|not on whatsapp|not a whatsapp|invalid (phone|number)|stop receiving|opted out/i;

async function fallbackReceiptViaGupshup(messageId, reason = "") {
  const id = String(messageId || "").trim();
  if (!id) return { ok: false, skipped: true, reason: "no_message_id" };
  if (NO_FALLBACK_REASON.test(String(reason || ""))) return { ok: false, skipped: true, reason: "not_fixable_by_another_number" };
  if (!isGupshupReceiptConfigured()) return { ok: false, skipped: true, reason: "gupshup_not_configured" };

  const found = await donationModel.findOne({ whatsappMessageId: id }).select("_id whatsappProvider whatsappFallbackAt");
  if (!found) return { ok: false, skipped: true, reason: "not_found" };
  if (found.whatsappFallbackAt) return { ok: true, skipped: true, reason: "already_fell_back" };

  // Claim it. Only one caller gets the document back; the rest see null and stop.
  const donation = await donationModel.findOneAndUpdate(
    { _id: found._id, whatsappMessageId: id, whatsappFallbackAt: { $in: [null, undefined] } },
    {
      whatsappFallbackAt: new Date(),
      whatsappFallbackError: null,
      whatsappDeliveryStatus: "failed",
      whatsappReceiptError: `WhatsApp delivery failed: ${String(reason || "reported failed").slice(0, 200)}`,
    },
    { new: true }
  );
  if (!donation) return { ok: true, skipped: true, reason: "already_fell_back" };
  if (!donation.donorMobile || !donation.receiptNumber) {
    await donationModel.findByIdAndUpdate(donation._id, { whatsappFallbackError: "no phone number or no receipt number" });
    return { ok: false, skipped: true, reason: "nothing_to_send" };
  }

  const amountText = Number(donation.amount || 0).toLocaleString("en-IN");
  const filename = `Donation_Receipt_${String(donation.donorName || "Donor").replace(/\s+/g, "_")}.pdf`;
  try {
    const pdfBytes = await generateReceiptBuffer(donation._id);
    const sendResult = await sendReceiptWhatsappViaGupshup({
      phone: donation.donorMobile,
      donorName: donation.donorName || "Donor",
      amountText,
      sevaName: donation.sevaName || donation.type || "Seva",
      pdfBytes,
      filename,
      donationId: donation._id.toString(),
      gupshupOnly: true,
    });
    await donationModel.findByIdAndUpdate(donation._id, {
      whatsappProvider: "gupshup",
      whatsappMessageId: (sendResult && (sendResult.messageId || sendResult.message_wamid || sendResult.wamid)) || null,
      whatsappDeliveryStatus: "submitted",
      whatsappDeliveredAt: null,
      whatsappReceiptError: null,
    });
    return { ok: true, sent: true, donationId: donation._id.toString() };
  } catch (e) {
    const message = e && e.message ? e.message : String(e);
    console.error("Receipt fallback via Gupshup failed for donation", donation._id.toString(), message);
    await donationModel.findByIdAndUpdate(donation._id, { whatsappFallbackError: message.slice(0, 300) });
    return { ok: false, error: message };
  }
}

// ---------------------------------------------------------------------------
// BULK RESEND — for receipts that never went out during a provider outage.
//
// Written for the Flaxxa spam/quality limit: for a window of hours, every
// receipt send failed, so those donations sit completed, with a real DCC
// receipt number, and whatsappReceiptSentAt still null. This walks that exact
// set and sends each one again through whichever provider is configured now
// (Gupshup by default).
//
// SAFETY — why a donor cannot get two receipts from this:
//   * The query only selects donations with whatsappReceiptSentAt null, i.e.
//     ones where no receipt has ever been recorded as sent.
//   * It calls sendDonationWhatsAppReceipt WITHOUT force, so the hard
//     idempotency guard and the atomic "sending" lock both still apply. Even
//     if this query were wrong, an already-sent donation would be skipped
//     with reason "already_sent" rather than messaged twice.
//   * Sends are sequential with a delay, so a burst can't trip Gupshup's own
//     rate limits and re-create the problem this is fixing.
//
// Donations still missing a receiptNumber (DCC never synced) are deliberately
// left alone — per policy no WhatsApp goes out without a real receipt.
// ---------------------------------------------------------------------------
// hours = 0 (or null) means NO time window: every donation that has a receipt
// and never had one sent. The window is only a convenience for scoping to a
// known outage — and it is anchored on createdAt, i.e. when the donation
// RECORD was created, not when the receipt was raised. That distinction
// matters for offline/manual donations: one entered days ago but receipted
// today falls outside a short window even though its receipt failed today.
// When in doubt, run it with no window and read the counts.
async function resendRecentFailedReceipts({
  hours = 9,
  limit = 100,
  dryRun = false,
  delayMs = 1200,
} = {}) {
  const useWindow = Number(hours) > 0;
  const since = useWindow ? new Date(Date.now() - Number(hours) * 60 * 60 * 1000) : null;

  // Everything that has a real receipt and no recorded WhatsApp send.
  const base = {
    status: "completed",
    receiptNumber: { $nin: [null, ""] },
    whatsappReceiptSentAt: { $in: [null, undefined] },
  };
  // ...of which only these can actually be messaged.
  const sendable = { ...base, donorMobile: { $nin: [null, ""] } };
  const query = useWindow ? { ...sendable, createdAt: { $gte: since } } : sendable;

  // Three counts, because "why is this number smaller than the tab's list?"
  // is otherwise unanswerable: the window excludes some, and donations with
  // no phone number on file can never be messaged at all.
  const [totalMatching, allTimeSendable, allTimeNeeding] = await Promise.all([
    donationModel.countDocuments(query),
    donationModel.countDocuments(sendable),
    donationModel.countDocuments(base),
  ]);

  const candidates = await donationModel
    .find(query)
    .sort({ createdAt: 1 })
    .limit(Number(limit))
    .select("_id donorName donorMobile amount sevaName type receiptNumber createdAt whatsappReceiptError");

  const summary = {
    provider: RECEIPT_PROVIDER(),
    windowHours: useWindow ? Number(hours) : null,
    since: since ? since.toISOString() : null,
    totalMatching,
    allTimeSendable,
    allTimeNoPhone: Math.max(0, allTimeNeeding - allTimeSendable),
    candidates: candidates.length,
    remaining: Math.max(0, totalMatching - candidates.length),
    sent: 0,
    skipped: 0,
    failed: 0,
    dryRun: Boolean(dryRun),
    results: [],
  };

  if (dryRun) {
    summary.results = candidates.map((d) => ({
      id: d._id.toString(),
      donor: d.donorName,
      amount: d.amount,
      receiptNumber: d.receiptNumber,
      createdAt: d.createdAt,
      previousError: d.whatsappReceiptError || null,
    }));
    return summary;
  }

  for (const donation of candidates) {
    try {
      const result = await sendDonationWhatsAppReceipt(donation);
      if (result.ok && !result.skipped) summary.sent += 1;
      else if (result.skipped) summary.skipped += 1;
      else summary.failed += 1;

      summary.results.push({
        id: donation._id.toString(),
        donor: donation.donorName,
        ok: Boolean(result.ok),
        skipped: Boolean(result.skipped),
        reason: result.reason || null,
        error: result.error || null,
        messageId: result.messageId || null,
      });
    } catch (err) {
      summary.failed += 1;
      summary.results.push({
        id: donation._id.toString(),
        donor: donation.donorName,
        ok: false,
        error: err && err.message ? err.message : String(err),
      });
    }

    if (delayMs) await new Promise((r) => setTimeout(r, Number(delayMs)));
  }

  return summary;
}

// Fast path: marks the donation as completed and sets payment IDs.
// Returns the donation document (or null if not found).
async function markDonationCompleted({ donationId, orderId, paymentId }) {
  const query = donationId
    ? { _id: donationId }
    : { razorpayOrderId: orderId };

  let donation = await donationModel.findOneAndUpdate(
    { ...query, status: { $ne: "completed" } },
    {
      status: "completed",
      ...(paymentId
        ? {
            razorpayPaymentId: paymentId,
            transactionId: paymentId,
          }
        : {}),
    },
    { new: true }
  );

  if (!donation) {
    donation = await donationModel.findOne(query);
  }

  if (!donation) return null;

  // Paid through a caller's link after a campaign link failed: the campaign gets the credit.
  await require("./utmCredit.service").creditEarlierUtm(donation);

  if (paymentId && (!donation.razorpayPaymentId || !donation.transactionId)) {
    donation = await donationModel.findByIdAndUpdate(
      donation._id,
      {
        razorpayPaymentId: paymentId,
        transactionId: paymentId,
      },
      { new: true }
    );
  }

  return donation;
}

/**
 * Drops the cached public totals that this donation has just changed.
 *
 * Deliberately fire-and-forget and deliberately un-awaited by callers: a
 * donation is completed whether or not the cache cooperates, and the TTLs are the
 * real correctness guarantee — this only shortens the window from "up to a
 * minute" to "immediately" for the pages where a donor is most likely to be
 * looking for their own name.
 *
 * All keys go in one DEL, so this is a single round trip no matter how many
 * are named.
 */
async function invalidateDonationCaches(donation) {
  if (!donation) return;
  try {
    await cacheDel(
      // Site-wide totals always move.
      cacheKeys.statsOverview(),
      // Cheaper to drop unconditionally than to reproduce the endpoint's
      // "type SQFT or sevaName Square Foot Seva" match here and risk the two
      // definitions drifting apart.
      cacheKeys.statsSqft(),
      // The per-seva donor wall is keyed by whichever of these the caller
      // queried by, so drop both spellings.
      donation.sevaName ? cacheKeys.statsSeva(donation.sevaName) : null,
      donation.type ? cacheKeys.statsCategory(donation.type) : null,
      // P2P campaign page, when this donation came through one.
      donation.campaignerSlug ? cacheKeys.campaigner(donation.campaignerSlug) : null
    );
  } catch (err) {
    // cacheDel cannot fail in practice; this is belt-and-braces so a
    // cache concern can never surface as a failed donation.
    console.warn("Cache invalidation after donation completion failed (non-fatal):", err && err.message ? err.message : err);
  }
}

// Background pipeline: DCC sync, WhatsApp receipt, Meta CAPI.
// Each step is isolated — a failure in one doesn't block the others.
// DCC and WhatsApp are fire-and-forget: any failures are recorded on the
// donation record for the Needs Manual Receipt / Needs WhatsApp admin
// tabs, and the scheduled reconciliation job retries DCC automatically.
// This keeps the pipeline non-blocking under burst traffic (e.g. during
// a Janmashtami campaign where hundreds of payments complete in a short
// window) — a slow DCC response never delays the WhatsApp receipt for a
// different donor whose payment completed at the same time.
// sendWhatsApp:false completes and pushes to DCC but sends the donor nothing
// (old donations settled by the reconcile job long after the payment).
async function runPostCompletionPipeline(donationId, paymentId, { sendWhatsApp = true } = {}) {
  let donation;
  try {
    donation = await donationModel.findById(donationId);
    if (!donation) return;
  } catch (err) {
    console.error("Post-completion pipeline: failed to load donation", String(donationId), err && err.message ? err.message : err);
    return;
  }

  // Refresh the public totals first, before the slow steps below. This runs
  // in a pipeline that is already detached from the donor's HTTP response, so
  // it costs the donor nothing — but doing it here rather than after the DCC
  // and WhatsApp calls means the donor wall updates in milliseconds instead
  // of after a third-party round trip.
  invalidateDonationCaches(donation);

  // Link (or create) this donor's stable identity record — same donor.
  // service.js used by manual entry, now wired into the regular payment
  // pipeline too, so donations coming through the actual website (not
  // just preacher-raised manual receipts) also get a Donor ID and show
  // up in preacher search / the future donor login portal. No preacher
  // is involved in a regular website donation, so assignedPreacherId is
  // left unset for a brand-new donor here (stays unassigned until a
  // preacher first raises something for them, or an admin assigns one).
  if (donation.donorMobile && !donation.donorRecordId) {
    try {
      const { findOrCreateDonor } = require("./donor.service");
      const donorRecord = await findOrCreateDonor({
        mobile: donation.donorMobile,
        name: donation.donorName,
        email: donation.donorEmail,
      });
      await donationModel.findByIdAndUpdate(donation._id, { donorRecordId: donorRecord._id, donorId: donorRecord.donorId });
      // The WhatsApp/receipt step below re-fetches this donation fresh
      // from the DB, so this write is what makes it see the donorId —
      // not worth also mutating the in-memory `donation` object here.
    } catch (err) {
      console.error("Donor record linking failed (non-fatal):", String(donationId), err && err.message ? err.message : err);
    }
  }

  // DCC sync MUST complete (success or failure) before WhatsApp is
  // attempted — WhatsApp needs the receipt number DCC generates to build
  // the PDF at all. This whole pipeline already runs detached from the
  // HTTP response (both verifyPayment and the webhook handler respond to
  // the donor/Razorpay BEFORE calling this function, via setImmediate),
  // so awaiting DCC here does not delay the donor's page load — it only
  // sequences these two internally-dependent steps correctly.
  //
  // CORRECTNESS NOTE: an earlier version of this function ran DCC and
  // WhatsApp in parallel (DCC un-awaited, WhatsApp fired via a separate
  // setImmediate) as a "campaign-scale" optimization. That was wrong:
  // WhatsApp's setImmediate callback runs on the next event-loop tick —
  // essentially immediately — while DCC is a real network call to a
  // third-party API that takes real time. WhatsApp would refetch the
  // donation before DCC had written the receipt number, silently skip
  // with reason "no_receipt_yet" (not logged as an error, since that
  // reason is meant to represent a genuine DCC failure, not a race), and
  // no receipt would ever go out — confirmed live: 13 of 15 recent
  // completed donations had dccSyncStatus=synced but no WhatsApp sent.
  try {
    await syncDonationToDcc(donation, paymentId);
  } catch (err) {
    console.error("DCC sync failed (non-fatal, will appear in Needs Manual Receipt tab):", String(donationId), err && err.message ? err.message : err);
  }

  try {
    const refreshed = sendWhatsApp ? await donationModel.findById(donationId) : null;
    if (refreshed) await sendDonationWhatsAppReceipt(refreshed);
  } catch (err) {
    console.error("WhatsApp receipt failed (non-fatal, will appear in Needs WhatsApp tab):", String(donationId), err && err.message ? err.message : err);
  }

  // Meta CAPI — best-effort, never blocks anything.
  try {
    const { sendPurchaseEvent } = require("./metaCapi.service");
    sendPurchaseEvent(donation).catch((e) => {
      console.warn("Meta CAPI purchase event failed (non-fatal):", e && e.message ? e.message : e);
    });
  } catch (e) {
    console.warn("Meta CAPI import failed (non-fatal):", e && e.message ? e.message : e);
  }

  // Push the donor's updated snapshot to DRM so the admin dashboard shows
  // this donation immediately instead of waiting for a manual sync.
  //
  // Deliberately LAST and deliberately un-awaited: by this point DCC has
  // written the receipt number, so DRM receives the receipt too. Every one of
  // the branches above is already non-fatal, and this one is the least
  // important of them — a donation must never be affected by DRM being slow
  // or down. drmNotify never throws, and DRM self-heals via the backfill
  // import or the per-donor sync button if a push is missed.
  //
  // This one call covers every completion path: one-time donations, the first
  // subscription charge, and every later recurring charge all reach here
  // through completeDonation().
  try {
    const { notifyDrmOfDonation } = require("./drmNotify.service");
    notifyDrmOfDonation(donationId).catch((e) => {
      console.warn("DRM push failed (non-fatal):", e && e.message ? e.message : e);
    });
  } catch (e) {
    console.warn("DRM push import failed (non-fatal):", e && e.message ? e.message : e);
  }
}

// Full synchronous flow: mark completed + run pipeline.
// Used by webhooks and reconciliation where no user is waiting.
async function completeDonation({ donationId, orderId, paymentId, sendWhatsApp = true }) {
  const donation = await markDonationCompleted({ donationId, orderId, paymentId });
  if (!donation) return null;

  await runPostCompletionPipeline(donation._id, paymentId, { sendWhatsApp });

  return donationModel.findById(donation._id);
}

// Handles a Razorpay `subscription.charged` event — fires for EVERY charge
// on a subscription, including the very first one. Called by the webhook
// handler (payment.controller.js).
//
// Two cases:
//   - First charge: the donor's authorization already created a pending
//     donation record (in createSubscription). If it's still pending here
//     (verifyPayment from the frontend hasn't completed it yet, or never
//     will if the donor closed the tab right after authorizing), complete
//     THAT record rather than creating a duplicate.
//   - Every later monthly charge: clone the original into a fresh record
//     (all receipt/DCC/WhatsApp/payment-identifier fields stripped so it
//     starts clean) and complete that.
// Idempotent against duplicate webhook delivery via razorpayPaymentId.
// sendWhatsApp=false is for backfilling an old charge: the donor is not
// messaged. The record is stamped BEFORE the DCC push so the live receipt
// sweep, which sends the WhatsApp for any completed donation that has a
// receipt and no whatsappReceiptSentAt, cannot message them either.
const NO_WHATSAPP_STAMP = () => ({
  whatsappReceiptSentAt: new Date(),
  whatsappReceiptError: "Not sent: late-recorded recurring charge, donor not messaged by decision",
});

async function handleSubscriptionCharged(payload, { sendWhatsApp = true } = {}) {
  const payment = payload && payload.payment && payload.payment.entity;
  const subscription = payload && payload.subscription && payload.subscription.entity;
  const subId = (subscription && subscription.id) || (payment && payment.subscription_id);
  if (!payment || !subId) return { ok: false, reason: "missing_payment_or_subscription" };

  const already = await donationModel.findOne({ razorpayPaymentId: payment.id });
  if (already) {
    return { ok: true, skipped: true, reason: "already_recorded" };
  }

  const original = await donationModel.findOne({ subscriptionId: subId }).sort({ createdAt: 1 });
  if (!original) {
    return { ok: false, reason: "no_original_donation_found" };
  }

  let targetDonationId;
  // The sign-up record was never paid: still pending, "active" (mandate
  // approved — subscription.activated), or closed as failed ("never paid")
  // by the reconcile job before this first charge arrived.
  const neverPaid =
    !original.razorpayPaymentId &&
    (original.status === "pending" ||
      original.status === "active" ||
      (original.status === "failed" && original.closedAsNotPaidAt));
  if (neverPaid) {
    // First charge — complete the record created at signup rather than
    // creating a duplicate.
    targetDonationId = original._id;
    if (!sendWhatsApp) await donationModel.findByIdAndUpdate(original._id, NO_WHATSAPP_STAMP());
  } else {
    // A later monthly charge — clone the original into a fresh record.
    const src = original.toObject();
    [
      "_id", "__v", "createdAt", "updatedAt", "date",
      // Each month is a new donation with its own number (assigned on save);
      // copying the original's collides with the unique serial index.
      "serialNo", "serialSeries",
      "razorpayOrderId", "razorpayPaymentId", "transactionId",
      "receiptNumber", "receiptGeneratedAt",
      "lastPaymentDate",
      "dccSyncedAt", "dccLastAttemptAt", "dccSyncError", "dccPayload", "dccResponse", "dccSyncStatus",
      "dccAttempts", "dccRecoveredAt",
      "whatsappReceiptSentAt", "whatsappReceiptError", "whatsappSendStatus",
      "whatsappThankYouSentAt", "whatsappMessageId", "whatsappDeliveryStatus", "whatsappDeliveredAt", "whatsappProvider",
      "whatsappPendingReminderSent", "whatsappPendingReminderAttempts", "whatsappPendingReminderError",
      "metaPurchaseSentAt", "paymentError", "failedAttempts", "closedAsNotPaidAt", "lastReconcileCheckAt",
    ].forEach((k) => delete src[k]);
    // Created already carrying this month's payment id: the unique index on
    // razorpayPaymentId turns a second copy of the same webhook into a
    // duplicate-key error instead of a second month (and a second receipt).
    let clone;
    try {
      clone = await donationModel.create({
        ...src,
        amount: payment.amount ? payment.amount / 100 : original.amount,
        status: "pending",
        razorpayPaymentId: payment.id,
        transactionId: payment.id,
        ...(sendWhatsApp ? {} : NO_WHATSAPP_STAMP()),
      });
    } catch (err) {
      // Only a repeat of the same payment is "already recorded"; any other
      // duplicate-key clash is a real failure and must not be hidden.
      if (err && err.code === 11000) {
        if (await donationModel.exists({ razorpayPaymentId: payment.id })) return { ok: true, skipped: true, reason: "already_recorded" };
        console.error("subscription.charged: could not record", payment.id, "-", err.message);
        return { ok: false, reason: "duplicate_key: " + (err.message || "").slice(0, 160) };
      }
      throw err;
    }
    targetDonationId = clone._id;
  }

  await completeDonation({ donationId: targetDonationId, paymentId: payment.id, sendWhatsApp });
  await donationModel.findByIdAndUpdate(original._id, { lastPaymentDate: new Date() });

  return { ok: true, donationId: targetDonationId.toString() };
}

module.exports = { completeDonation, markDonationCompleted, runPostCompletionPipeline, sendDonationWhatsAppReceipt, resendRecentFailedReceipts, fallbackReceiptViaGupshup, handleSubscriptionCharged, invalidateDonationCaches };
