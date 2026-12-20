const mongoose = require("mongoose");
const { getNextSequence } = require("../utils/counter");
const { seriesOf, counterName } = require("../utils/donationSeries");


const donationSchema = new mongoose.Schema({
  donorName: { type: String, required: true },
  donorEmail: { type: String },
  donorMobile: { type: String },
  // Permanent running number shown as "S.No" in the admin donation lists: 1 for the oldest donation of its
  // series, counting up in the order donations were created. There are two series (see utils/donationSeries.js):
  // the /donations page family and everything else, each with its own count. Assigned once, when the record
  // is first saved (pre-save hook below); older records were numbered by scripts/backfill-donation-serial.js.
  // It never changes, so filtering, searching or new donations arriving do not renumber anything. A failed
  // save can leave a gap in the numbers, but a number is never reused.
  serialNo: { type: Number },
  serialSeries: { type: String, enum: ["donations", "seva"] },
  amount: { type: Number, required: true },
  date: { type: Date, default: Date.now },
  type: { type: String, default: "General" }, // e.g., "Anna Daan", "Seva", etc.
  status: { type: String, enum: ["pending", "active", "completed", "failed", "cancelled"], default: "pending" },
  message: { type: String },
  sourcePage: { type: String },
  sevaName: { type: String },
  // The seva's slug on its page ("abhisheka", "vastrabharana"), as sent by the
  // festival pages. sevaName is the display title and can be reworded between
  // years; this is the stable key the page's ?seva= deep link matches on, so
  // the pending-payment reminder can send a donor back to the exact seva they
  // abandoned. Absent on donations from pages that don't have per-seva slugs.
  sevaSlug: { type: String },
  // Desktop hero banner of the page the donation was made on, as sent by that
  // page with its order. The pending-payment WhatsApp reminder uses it as the
  // template's header image, so every page — including ones added later —
  // gets its own banner without a server change. Only URLs on our own image
  // hosts are stored (see pageBanner.service.js).
  bannerImage: { type: String },
  legacySevaId: { type: Number },
  paymentAccount: { type: String },
  transactionId: { type: String },
  festivalId: { type: mongoose.Schema.Types.ObjectId, ref: "festivalDonation" },
  festivalSlug: { type: String },
  campaignerSlug: { type: String, index: true }, // P2P campaign attribution (SQFT, Janmashtami, ...)
  // Snapshot of the DCC enrolledBy ID for the temple devotee this donation
  // is attributed to (via the campaigner's selected devotee), captured at
  // order-creation time. When present, DCC sync uses this instead of the
  // env-based defaults, so the receipt is raised under that devotee.
  dccEnrolledById: { type: Number, default: null },
  // Code of the preacher whose link the donor came through (e.g. "ABRD"), snapshot at order time.
  preacherCode: { type: String },
  // The seva a caller (DRM) picked, as DCC takes it, kept so a retry after a DCC failure
  // sends the same one. Absent on every other donation.
  dccSevaCategory: { type: Number },
  dccSevaSubCategory: { type: Number },
  dccSevaSubCategoryCode: { type: String },
  // The DCC account type that seva belongs to: 4 (HKMI) or 5 (TSC). Absent means the
  // default (DCC_ACCOUNT_TYPE, 4). Only ever set alongside the seva above.
  dccAccountType: { type: Number },
  utm: {
    source: { type: String, default: "" },
    medium: { type: String, default: "" },
    campaign: { type: String, default: "" },
    content: { type: String, default: "" },
    term: { type: String, default: "" },
  },
  // The campaign this donation is credited to in the UTM reports, when it was paid through a
  // caller's link after the donor's first try came from a campaign (see utmCredit.service.js).
  // `utm` above is never changed: DRM reads it to credit the caller.
  utmCredit: {
    source: { type: String, default: "" },
    medium: { type: String, default: "" },
    campaign: { type: String, default: "" },
    content: { type: String, default: "" },
    term: { type: String, default: "" },
    fromDonationId: { type: mongoose.Schema.Types.ObjectId },
    at: { type: Date },
  },
  panNumber: { type: String },
  certificate: { type: Boolean, default: false },
  sevakName: { type: String },
  sevaDate: { type: String },
  dob: { type: String },
  // Why the seva was offered, as picked on the Brick / Square Foot Seva form:
  // birthday | wedding_anniversary | death_anniversary | other. The date is that
  // occasion's own date (birth, wedding or passing, YYYY-MM-DD); `dob` is kept
  // for real dates of birth only, because DRM reads it as the donor's birthday.
  dedicationOccasion: { type: String },
  dedicationDate: { type: String },
  // What the donor typed when the occasion is "other".
  dedicationNote: { type: String },
  // The family's gotra, optionally given on offerings above Rs 1,000 (the sankalpa is taken in it).
  gotram: { type: String },
  wantPrasadam: { type: Boolean, default: false },
  prasadamAddress: {
    doorNo: String,
    house: String,
    street: String,
    area: String,
    country: { type: String, default: 'India' },
    state: String,
    city: String,
    pincode: String,
  },
  // Maha Prasadam courier tracking (admin → Donations → Prasadam tab).
  // Dispatch lifecycle: new requests default to "pending"; admin marks them
  // "dispatched" when the box leaves, then "delivered" once confirmed. When
  // a donor can't be reached or the courier fails, "cancelled" retires the
  // request without touching the donation's payment status. courierName /
  // trackingNumber / dispatchedAt / deliveredAt are the dispatch audit
  // trail; notes holds anything admin wants to record about this request.
  prasadamStatus: {
    type: String,
    enum: ["pending", "dispatched", "delivered", "cancelled"],
    default: undefined, // stays undefined (not "pending") on old records pre-dating tracking
  },
  prasadamCourier: { type: String, trim: true },
  prasadamTrackingNumber: { type: String, trim: true },
  prasadamDispatchedAt: { type: Date },
  prasadamDeliveredAt: { type: Date },
  prasadamNotes: { type: String, trim: true },
  razorpayOrderId: { type: String },
  // Razorpay's reason for the latest failed attempt on this order (kept even if
  // a later attempt succeeds) and how many attempts failed. Filled from the
  // payment.failed webhook and the reconciliation job — see
  // services/paymentFailure.service.js. Shown in Admin → Payment failures.
  paymentError: {
    paymentId: String,
    code: String,
    description: String,
    source: String,
    step: String,
    reason: String,
    method: String,
    bank: String,
    wallet: String,
    upiFlow: String,
    cardNetwork: String,
    at: Date,
  },
  failedAttempts: { type: Number, default: 0 },
  razorpayPaymentId: { type: String },
  // Manual entry support — for donations that arrived OUTSIDE the website
  // checkout flow entirely (direct bank transfer, UPI paid straight to the
  // temple's VPA, cash/cheque) or for stuck on-site attempts where the
  // donor paid but couldn't complete the flow. Admin enters these by hand
  // in /admin/donations → Manual Entry, using the bank/UPI reference (UTR)
  // to identify the payment instead of a Razorpay ID.
  manualEntry: { type: Boolean, default: false },
  utrNumber: { type: String, trim: true },
  manualPaymentMode: { type: String, enum: ["upi", "bank", "cash", "cheque"], default: undefined },
  manualEntryNote: { type: String, trim: true },
  manualEnteredBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
  // "Prefer PhonePe / UPI?" fallback. When the Razorpay checkout fails or
  // the donor closes it, the checkout offers to pay the same amount straight
  // to the temple's website UPI QR. These UPI payments carry no Razorpay order,
  // so they are matched to this donation by an admin (Admin → Donations →
  // UPI to match) using the amount, the payer name and these timestamps.
  upiFallback: {
    status: { type: String, enum: ["opened", "claimed", "matched", "dismissed"], default: undefined },
    app: { type: String, trim: true }, // "phonepe" | "other"
    via: { type: String, trim: true }, // "dialog" (payment-failed box) | "strip" (PhonePe strip on the page)
    openedAt: { type: Date }, // donor tapped Pay with PhonePe / Other UPI
    claimedAt: { type: Date }, // donor tapped "I've paid"
    payerName: { type: String, trim: true }, // name shown in the donor's UPI app
    matchedAt: { type: Date },
    matchedBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    matchedPaymentId: { type: String, trim: true },
    note: { type: String, trim: true },
  },
  // Links this donation to a stable Donor identity record (created/found
  // by donor.service.js) — powers preacher "My Donors" views and, later,
  // the donor's own login portal showing their full donation history.
  donorRecordId: { type: mongoose.Schema.Types.ObjectId, ref: "donor" },
  donorId: { type: String }, // denormalized copy of the Donor's donorId for fast display/filtering without a lookup
  subscriptionId: { type: String },
  isRecurring: { type: Boolean, default: false },
  lastPaymentDate: { type: Date },
  receiptNumber: { type: String },
  receiptGeneratedAt: { type: Date },
  dccSyncStatus: { type: String, enum: ["pending", "syncing", "synced", "failed"], default: "pending" },
  // Set by the reconcile-pending admin tool each time a still-pending
  // donation is checked against Razorpay and found NOT captured (genuinely
  // abandoned, or some other non-success status) — without this, oldest-
  // first batches would re-check the same already-confirmed-abandoned
  // records forever instead of progressing through the backlog.
  lastReconcileCheckAt: { type: Date, default: null },
  // Set when a checkout was closed as failed because nothing was ever paid
  // (the donor left) — tells it apart from a payment the bank declined.
  closedAsNotPaidAt: { type: Date },
  dccSyncedAt: { type: Date },
  dccLastAttemptAt: { type: Date },
  // How many times this donation has been pushed to DCC; the automatic
  // receipt sweep (services/dccSweep.service.js) waits longer between
  // retries as this grows.
  dccAttempts: { type: Number, default: 0 },
  // Set when DCC answered a repeat push with the receipt it had already
  // issued (its first reply was lost or was an error after saving).
  dccRecoveredAt: { type: Date },
  dccSyncError: { type: String },
  dccPayload: { type: mongoose.Schema.Types.Mixed },
  dccResponse: { type: mongoose.Schema.Types.Mixed },
  whatsappReceiptSentAt: { type: Date },
  // Atomic lock to guarantee a donor never receives two WhatsApp receipts
  // for the same transaction — set to "sending" for the duration of an
  // in-flight send attempt, cleared after (success or failure). See
  // sendDonationWhatsAppReceipt in paymentCompletion.service.js.
  whatsappSendStatus: { type: String, enum: ["sending"], default: undefined },
  whatsappReceiptError: { type: String },
  // Which number/API actually sent the receipt ("gupshup" | "flaxxa").
  // Recorded per donation because the provider is switchable at runtime via
  // RECEIPT_WHATSAPP_PROVIDER, so "which one sent this?" can't be answered
  // from the current env alone when investigating an old delivery.
  whatsappProvider: { type: String },
  // The Omni receipt failed at Meta and was sent again from the Gupshup number: when, and why it could not be.
  // Set once, before the send, so a donor never gets the fallback twice.
  whatsappFallbackAt: { type: Date },
  whatsappFallbackError: { type: String },

  // When the plain 'regular_donation_success_message' acknowledgement went
  // out. This is deliberately NOT whatsappReceiptSentAt: that message carries
  // no receipt number and no PDF, so the real receipt must still follow once
  // DCC syncs. Keeping them apart means the idempotency guard on the receipt
  // is untouched, and the donation still shows up in the admin's Needs
  // Manual Receipt / Needs WhatsApp tabs until a genuine receipt is sent.
  whatsappThankYouSentAt: { type: Date },
  // Provider's message id for the receipt send. This is the join key for the
  // Gupshup delivery callback (/webhooks/whatsapp/gupshup) — indexed because
  // every incoming event looks a donation up by it.
  whatsappMessageId: { type: String, index: true },
  // What the provider's callback last reported. "submitted" means the API
  // accepted it and nothing has come back yet — NOT that the donor received
  // it; only "delivered"/"read" mean that.
  whatsappDeliveryStatus: {
    type: String,
    enum: ["submitted", "enqueued", "sent", "delivered", "read", "failed"],
    default: undefined,
  },
  whatsappDeliveredAt: { type: Date },
  // Set once the "pending transaction" WhatsApp reminder has been sent for a
  // still-pending donation, so the reminder job never messages the same
  // donor twice about the same donation.
  whatsappPendingReminderSent: { type: Boolean, default: false },
  // Failed attempts at that reminder. The job only marks a donation as
  // reminded on a genuinely successful send, so without a cap a permanently
  // unsendable record (bad phone number, deleted template) would be retried
  // on every pass forever — and because the batch is ordered oldest-first
  // with a fixed limit, enough of them would starve newer donations out of
  // the batch entirely. Records past PENDING_REMINDER_MAX_ATTEMPTS are
  // skipped; whatsappPendingReminderError says why they gave up.
  whatsappPendingReminderAttempts: { type: Number, default: 0 },
  whatsappPendingReminderError: { type: String },
  // Meta (Facebook) Pixel + Conversions API. Captured at order-creation
  // from the browser so the server-side Purchase event (fired on payment
  // completion) can be deduplicated against the browser pixel event
  // (same metaEventId) and attributed to the right ad click (fbc/fbp).
  metaEventId: { type: String },
  metaFbp: { type: String },
  metaFbc: { type: String },
  metaClientIp: { type: String },
  metaUserAgent: { type: String },
  metaPurchaseSentAt: { type: Date },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" }
}, {
  timestamps: true,
  versionKey: false
});

donationSchema.index({ festivalId: 1 });
donationSchema.index({ date: -1 });
donationSchema.index({ status: 1 });
donationSchema.index({ razorpayOrderId: 1 });
// One Razorpay payment completes one donation. Unique so that two copies of
// the same subscription.charged webhook arriving at the same moment cannot
// both record a month (the "already recorded?" check alone isn't atomic).
// Partial: many records have no payment id at all.
donationSchema.index(
  { razorpayPaymentId: 1 },
  { unique: true, name: "uniq_razorpayPaymentId", partialFilterExpression: { razorpayPaymentId: { $type: "string" } } }
);
donationSchema.index({ donorMobile: 1 });
donationSchema.index({ utrNumber: 1 });
donationSchema.index({ "upiFallback.status": 1, "upiFallback.claimedAt": -1 });
donationSchema.index({ donorRecordId: 1 });
// Prasadam tab queries always filter wantPrasadam + status, so a compound
// index keeps the courier list fast as the request volume grows.
donationSchema.index({ wantPrasadam: 1, status: 1, "prasadamAddress.pincode": 1 });
donationSchema.index({ manualEnteredBy: 1 });
// A number is unique within its series. Sparse, so records that don't have one yet are not indexed.
donationSchema.index({ serialSeries: 1, serialNo: 1 }, { unique: true, sparse: true, name: "uniq_serialSeries_serialNo" });

// Numbers a new donation. Two safeguards so this can never get in the way of taking a donation:
//  - a series only starts once scripts/backfill-donation-serial.js has set up its counter, so deploying this code
//    before the backfill can't hand new donations small numbers ahead of the older ones;
//  - if the counter can't be read for any reason, the donation is still saved (without a number) and the
//    next run of the backfill script numbers it.
donationSchema.pre("save", async function () {
  if (!this.isNew || this.serialNo != null) return;
  try {
    const series = seriesOf(this);
    const name = counterName(series);
    const started = await mongoose.connection.db.collection("counters").findOne({ _id: name }, { projection: { _id: 1 } });
    if (started) {
      this.serialNo = await getNextSequence(name);
      this.serialSeries = series;
    }
  } catch (err) {
    console.error("donation serialNo: could not assign a number —", err && err.message ? err.message : err);
  }
});

const donationModel = mongoose.model("donation", donationSchema);

// Index builds run in the background at startup and fail silently. The unique
// payment-id index fails if older duplicate records already exist; say so in
// the logs instead of quietly running without it.
donationModel.on("index", (err) => {
  if (err) console.error("donation indexes: build failed —", err && err.message ? err.message : err);
});

module.exports = { donationModel };
