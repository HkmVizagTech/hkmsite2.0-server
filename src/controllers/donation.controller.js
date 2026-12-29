const mongoose = require("mongoose");
const { cleanPan, isValidPan, PAN_MESSAGE } = require('../utils/pan');
const { groupSevaTotals } = require('../utils/sevaGroup');
const { marketingDonationMatch } = require('../utils/marketingUtm');
const { donationModel } = require("../models/donation.model");
const { englishNameOf } = require("../utils/toEnglish");
const { createRazorpayInstance } = require("./payment.controller");
const { IST, istDayStart, istDayEnd } = require("../config/timezone");

// The standalone /donations page (and anything built under /donations/...,
// e.g. /donations/janmashtami2) is fully separate from the rest of the
// site's donation flows and has its own dedicated admin at /donations/admin
// — it must never show up blended into this main site-wide donations
// list/stats. Matches "donations" exactly or "donations/<anything>", so a
// future page added under this path is automatically covered without
// needing this list updated by hand each time.
const DONATIONS_DOMAIN_PATTERN = /^donations(\/|$)/;
const EXCLUDE_DONATIONS_PAGE = { sourcePage: { $not: DONATIONS_DOMAIN_PATTERN } };
// The admin Donations views (list, stats, reports, UTM) show only the temple's own donations, whose DCC receipt
// goes under the default ID 36 (or no ID set). Donations credited to a preacher (preacher link, campaigner, or a
// manual entry with a devotee) belong to the Preachers module instead. Prasadam requests are not affected.
const ADMIN_DONATIONS_SCOPE = { ...EXCLUDE_DONATIONS_PAGE, dccEnrolledById: { $in: [null, 36] } };

// Shared helper: builds a { createdAt: {...} } match clause from optional
// YYYY-MM-DD from/to query params, interpreted as IST calendar days. `to`
// is inclusive through 23:59:59.999 IST.
//
// This used to do `new Date(from)` on the bare string. ECMA-262 specifies a
// date-only string as UTC midnight regardless of process.env.TZ, so
// "from=2026-10-01" meant 05:30 IST and quietly dropped every donation taken
// in the first five and a half hours of the day the admin had selected.
// istDayStart/istDayEnd anchor the string to +05:30 instead.
function buildDateRangeMatch(from, to) {
  if (!from && !to) return {};
  const createdAt = {};
  if (from) {
    const d = istDayStart(from);
    if (d) createdAt.$gte = d;
  }
  if (to) {
    const d = istDayEnd(to);
    if (d) createdAt.$lte = d;
  }
  return Object.keys(createdAt).length ? { createdAt } : {};
}

const donationController = {
  // GET /donations/stats — real aggregated analytics for the main admin
  // donations dashboard. Every number comes from the database, nothing
  // hardcoded. Scoped to seva/campaign donations only (EXCLUDE_DONATIONS_PAGE).
  stats: async (req, res) => {
    try {
      const now = new Date();
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      // 12 months ago for the bar chart
      const twelveMonthsAgo = new Date(now.getFullYear(), now.getMonth() - 11, 1);

      const completedBase = { ...ADMIN_DONATIONS_SCOPE, status: "completed" };

      // Completed donations where DCC sync failed or WhatsApp receipt wasn't sent
      const needsAttentionFilter = {
        ...ADMIN_DONATIONS_SCOPE,
        status: "completed",
        $or: [
          { dccSyncStatus: "failed" },
          { whatsappReceiptSentAt: { $exists: false } },
          { whatsappReceiptSentAt: null },
        ],
      };

      const [
        totalAgg,
        thisMonthAgg,
        lastMonthAgg,
        totalTransactions,
        donorIdentities,
        monthlyAgg,
        sevaAgg,
        needsAttentionCount,
        todayAgg,
        sevaMonthAgg,
      ] = await Promise.all([
        // Total collected (completed only)
        donationModel.aggregate([
          { $match: completedBase },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        // This month (completed)
        donationModel.aggregate([
          { $match: { ...completedBase, createdAt: { $gte: startOfMonth } } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        // Last month (for % change)
        donationModel.aggregate([
          { $match: { ...completedBase, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        // Total transaction count (all statuses)
        donationModel.countDocuments(ADMIN_DONATIONS_SCOPE),
        // Unique donors — union of email + mobile
        donationModel.aggregate([
          { $match: completedBase },
          {
            $group: {
              _id: {
                $cond: [
                  { $and: [{ $ne: ["$donorEmail", null] }, { $ne: ["$donorEmail", ""] }] },
                  { $toLower: "$donorEmail" },
                  { $ifNull: ["$donorMobile", "$$REMOVE"] },
                ],
              },
            },
          },
          { $count: "count" },
        ]),
        // Monthly donations (last 12 months, completed)
        donationModel.aggregate([
          { $match: { ...completedBase, createdAt: { $gte: twelveMonthsAgo } } },
          {
            $group: {
              // timezone is required: $year/$month run inside MongoDB, which
              // never sees this process's TZ and would split by UTC month.
              _id: { year: { $year: { date: "$createdAt", timezone: IST } }, month: { $month: { date: "$createdAt", timezone: IST } } },
              amount: { $sum: "$amount" },
              count: { $sum: 1 },
            },
          },
          { $sort: { "_id.year": 1, "_id.month": 1 } },
        ]),
        // Seva-wise split (completed)
        donationModel.aggregate([
          { $match: completedBase },
          {
            $group: {
              _id: { $ifNull: [{ $ifNull: ["$sevaName", "$type"] }, "General"] },
              value: { $sum: "$amount" },
              count: { $sum: 1 },
            },
          },
          { $sort: { value: -1 } },
        ]),
        donationModel.countDocuments(needsAttentionFilter),
        // Today (IST day, completed only)
        donationModel.aggregate([
          { $match: { ...completedBase, createdAt: { $gte: istDayStart(new Intl.DateTimeFormat("en-CA", { timeZone: IST }).format(now)) } } },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        // Seva-wise split for this month only (completed)
        donationModel.aggregate([
          { $match: { ...completedBase, createdAt: { $gte: startOfMonth } } },
          {
            $group: {
              _id: { $ifNull: [{ $ifNull: ["$sevaName", "$type"] }, "General"] },
              value: { $sum: "$amount" },
              count: { $sum: 1 },
            },
          },
        ]),
      ]);

      const totalCollected = totalAgg[0]?.total || 0;
      const totalCount = totalAgg[0]?.count || 0;
      const thisMonthTotal = thisMonthAgg[0]?.total || 0;
      const lastMonthTotal = lastMonthAgg[0]?.total || 0;
      const changePct = lastMonthTotal
        ? Number((((thisMonthTotal - lastMonthTotal) / lastMonthTotal) * 100).toFixed(1))
        : null;

      // Format monthly data with readable labels
      const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
      const monthly = monthlyAgg.map((m) => ({
        month: `${monthNames[m._id.month - 1]} ${m._id.year}`,
        amount: m.amount,
        count: m.count,
      }));

      const sevaWise = sevaAgg.map((s) => ({
        name: s._id,
        value: s.value,
        count: s.count,
      }));

      // Current month label
      const currentMonthLabel = `${monthNames[now.getMonth()]} ${now.getFullYear()}`;

      res.status(200).json({
        success: true,
        stats: {
          totalCollected,
          totalCompletedCount: totalCount,
          totalTransactions,
          totalDonors: donorIdentities[0]?.count || 0,
          thisMonth: { value: thisMonthTotal, changePct, label: currentMonthLabel },
          today: { value: todayAgg[0]?.total || 0, count: todayAgg[0]?.count || 0 },
          needsAttentionCount,
          monthly,
          sevaWise,
          // The same split with spellings of one seva merged (utils/sevaGroup.js), all time and this month.
          sevaGroups: {
            all: groupSevaTotals(sevaWise),
            month: groupSevaTotals(sevaMonthAgg.map((s) => ({ name: s._id, value: s.value, count: s.count }))),
          },
        },
      });
    } catch (err) {
      console.error("donation stats error", err);
      res.status(500).json({ success: false, message: "Failed to fetch stats" });
    }
  },

  // GET /donations/audit-pending — reconciliation check for pending donations.
  //
  // Query params:
  //   ?fix=true    — actually update statuses (captured→completed w/ DCC pipeline,
  //                  all_failed→failed). Without this, read-only.
  //   ?scope=all   — include /donations page transactions too (default: exclude them)
  //   ?limit=100   — max transactions to check (capped at 200)
  //
  // For each transaction reports:
  //   - razorpayStatus: what Razorpay says (captured/failed/created/etc)
  //   - hasReceiptInDB: whether this donation already has a receiptNumber
  //   - action: what was done (if fix=true) or what would be done (if read-only)
  auditPending: async (req, res) => {
    try {
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit, 10) || 100));
      const skip = Math.max(0, parseInt(req.query.skip, 10) || 0);
      const fix = req.query.fix === "true";
      const scope = req.query.scope || "seva"; // "seva" (default) or "all"
      // statuses=pending,failed — comma-separated. Defaults to just
      // "pending" (existing behavior). Pass "pending,failed" for a
      // thorough sweep that also re-verifies records already marked
      // failed, in case any were wrong (e.g. failed before a later
      // successful retry that Razorpay captured).
      const statuses = req.query.statuses
        ? String(req.query.statuses).split(",").map((s) => s.trim()).filter(Boolean)
        : ["pending"];

      const { reconcilePendingDonations } = require("../services/reconciliation.service");
      const { summary, results } = await reconcilePendingDonations({ limit, skip, fix, scope, statuses });

      res.status(200).json({
        success: true,
        mode: fix ? "FIX — records were updated" : "READ-ONLY — no records modified",
        summary,
        results,
      });
    } catch (err) {
      console.error("donation auditPending error", err);
      res.status(500).json({ success: false, message: err.message || "Audit failed" });
    }
  },

  // GET /donations/utm-stats?from=&to= — sitewide campaign/source/medium
  // metrics across ALL seva/campaign donation flows (excludes the
  // standalone /donations page, which has its own dedicated stats at
  // /donations-admin). Optional from/to (YYYY-MM-DD) filters by createdAt.
  getUtmStats: async (req, res) => {
    try {
      const { from, to } = req.query;
      const dateMatch = buildDateRangeMatch(from, to);
      const baseMatch = { ...ADMIN_DONATIONS_SCOPE, status: "completed", ...dateMatch };
      // Marketing sees only social-media UTMs and its own links, so its totals are those alone.
      if (req.user.role === "marketing") baseMatch.$and = [await marketingDonationMatch(req.user.userId)];

      const stats = await donationModel.aggregate([
        { $match: baseMatch },
        {
          $group: {
            _id: {
              campaign: { $ifNull: ["$utm.campaign", ""] },
              source: { $ifNull: ["$utm.source", ""] },
              medium: { $ifNull: ["$utm.medium", ""] },
            },
            totalAmount: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
        {
          $project: {
            _id: {
              campaign: { $cond: [{ $eq: ["$_id.campaign", ""] }, "direct", "$_id.campaign"] },
              source: { $cond: [{ $eq: ["$_id.source", ""] }, "direct", "$_id.source"] },
              medium: { $cond: [{ $eq: ["$_id.medium", ""] }, "none", "$_id.medium"] },
            },
            totalAmount: 1,
            count: 1,
          },
        },
        { $sort: { totalAmount: -1 } },
      ]);

      // Also break down by sourcePage, since sitewide spans 9 different
      // origin flows (unlike the single-page /donations-admin equivalent).
      const bySourcePage = await donationModel.aggregate([
        { $match: baseMatch },
        {
          $group: {
            _id: { $ifNull: ["$sourcePage", "unknown"] },
            totalAmount: { $sum: "$amount" },
            count: { $sum: 1 },
          },
        },
        { $sort: { totalAmount: -1 } },
      ]);

      res.status(200).json({
        success: true,
        stats,
        bySourcePage: bySourcePage.map((r) => ({ sourcePage: r._id, totalAmount: r.totalAmount, count: r.count })),
      });
    } catch (error) {
      console.error("donation.getUtmStats error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch UTM stats" });
    }
  },

  // GET /donations/utm-transactions?campaign=&source=&medium=&sourcePage=&from=&to=
  // Drill-down: real transaction list for one specific campaign/page row.
  getUtmTransactions: async (req, res) => {
    try {
      const { campaign, source, medium, sourcePage, from, to } = req.query;
      const match = { ...ADMIN_DONATIONS_SCOPE, status: "completed", ...buildDateRangeMatch(from, to) };
      if (campaign) match["utm.campaign"] = campaign === "direct" ? { $in: [null, ""] } : campaign;
      if (source) match["utm.source"] = source === "direct" ? { $in: [null, ""] } : source;
      if (medium) match["utm.medium"] = medium === "none" ? { $in: [null, ""] } : medium;
      if (sourcePage) match["sourcePage"] = sourcePage === "unknown" ? { $in: [null, ""] } : sourcePage;
      const marketing = req.user.role === "marketing";
      if (marketing) match.$and = [await marketingDonationMatch(req.user.userId)];

      let transactions = await donationModel
        .find(match)
        .sort({ createdAt: -1 })
        .limit(200)
        .select(marketing
          ? "donorName amount status createdAt sourcePage utm sevaName type"
          : "donorName donorEmail donorMobile amount status createdAt sourcePage utm receiptNumber razorpayPaymentId sevaName type")
        .lean();
      // Marketing gets no donor contact details, and only the donor's first name.
      if (marketing) transactions = transactions.map((t) => ({ ...t, donorName: String(t.donorName || "").trim().split(/\s+/)[0] || "" }));

      res.status(200).json({ success: true, count: transactions.length, transactions });
    } catch (error) {
      console.error("donation.getUtmTransactions error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch UTM transactions" });
    }
  },

  // GET /donations/report?period=today|yesterday|week|month|year|custom&from=&to=
  // One endpoint backing all the report views in the admin Reports tab.
  // Returns total/count/average for the period, a comparison against the
  // equivalent previous period, seva-wise and status breakdowns, and a
  // day-by-day (or month-by-month for "year") series for charting.
  getReport: async (req, res) => {
    try {
      const { period = "today", from, to } = req.query;
      const now = new Date();

      // These take a Date, not a string: the multi-argument Date constructor
      // and the getters below both read process.env.TZ, which is pinned to
      // IST at startup, so "today" here is an IST day. The bare-string case
      // (period=custom) is the one that could not rely on that and is
      // anchored explicitly further down.
      const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
      const endOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate(), 23, 59, 59, 999);

      let start, end, prevStart, prevEnd, granularity = "day";

      if (period === "today") {
        start = startOfDay(now); end = endOfDay(now);
        const yest = new Date(now); yest.setDate(yest.getDate() - 1);
        prevStart = startOfDay(yest); prevEnd = endOfDay(yest);
      } else if (period === "yesterday") {
        const yest = new Date(now); yest.setDate(yest.getDate() - 1);
        start = startOfDay(yest); end = endOfDay(yest);
        const dayBefore = new Date(yest); dayBefore.setDate(dayBefore.getDate() - 1);
        prevStart = startOfDay(dayBefore); prevEnd = endOfDay(dayBefore);
      } else if (period === "week") {
        const dow = now.getDay(); // 0 = Sunday
        const monday = new Date(now); monday.setDate(now.getDate() - ((dow + 6) % 7));
        start = startOfDay(monday); end = endOfDay(now);
        const prevMonday = new Date(monday); prevMonday.setDate(prevMonday.getDate() - 7);
        const prevSunday = new Date(monday); prevSunday.setDate(prevSunday.getDate() - 1);
        prevStart = startOfDay(prevMonday); prevEnd = endOfDay(prevSunday);
      } else if (period === "month") {
        start = new Date(now.getFullYear(), now.getMonth(), 1);
        end = endOfDay(now);
        prevStart = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        prevEnd = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);
      } else if (period === "year") {
        start = new Date(now.getFullYear(), 0, 1);
        end = endOfDay(now);
        prevStart = new Date(now.getFullYear() - 1, 0, 1);
        prevEnd = new Date(now.getFullYear() - 1, 11, 31, 23, 59, 59, 999);
        granularity = "month";
      } else if (period === "custom") {
        if (!from || !to) return res.status(400).json({ success: false, message: "from and to are required for a custom period." });
        // from/to arrive as bare YYYY-MM-DD; anchor them to IST rather than
        // letting `new Date()` read them as UTC midnight.
        start = istDayStart(from);
        end = istDayEnd(to);
        if (!start || !end) return res.status(400).json({ success: false, message: "from and to must be valid dates (YYYY-MM-DD)." });
        const spanMs = end.getTime() - start.getTime();
        prevEnd = new Date(start.getTime() - 1);
        prevStart = new Date(prevEnd.getTime() - spanMs);
        granularity = spanMs > 45 * 24 * 60 * 60 * 1000 ? "month" : "day";
      } else {
        return res.status(400).json({ success: false, message: "Invalid period." });
      }

      const baseMatch = { ...ADMIN_DONATIONS_SCOPE, createdAt: { $gte: start, $lte: end } };
      const completedMatch = { ...baseMatch, status: "completed" };
      const prevCompletedMatch = { ...ADMIN_DONATIONS_SCOPE, status: "completed", createdAt: { $gte: prevStart, $lte: prevEnd } };

      // timezone is required on both: $dateToString runs inside MongoDB,
      // which never sees this process's TZ. Without it the chart series
      // below was bucketed by UTC day while the range filter above it was
      // IST — two numbers on one screen that disagreed.
      const dateTrunc = granularity === "month"
        ? { $dateToString: { format: "%Y-%m", date: "$createdAt", timezone: IST } }
        : { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: IST } };

      const [summaryAgg, prevSummaryAgg, sevaAgg, statusAgg, seriesAgg] = await Promise.all([
        donationModel.aggregate([
          { $match: completedMatch },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        donationModel.aggregate([
          { $match: prevCompletedMatch },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        donationModel.aggregate([
          { $match: completedMatch },
          { $group: { _id: { $ifNull: ["$sevaName", { $ifNull: ["$type", "General"] }] }, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { amount: -1 } },
          { $limit: 15 },
        ]),
        donationModel.aggregate([
          { $match: baseMatch },
          { $group: { _id: "$status", amount: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        donationModel.aggregate([
          { $match: completedMatch },
          { $group: { _id: dateTrunc, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]),
      ]);

      const total = summaryAgg[0]?.total || 0;
      const count = summaryAgg[0]?.count || 0;
      const prevTotal = prevSummaryAgg[0]?.total || 0;
      const prevCount = prevSummaryAgg[0]?.count || 0;
      const percentChange = prevTotal > 0 ? Number((((total - prevTotal) / prevTotal) * 100).toFixed(1)) : null;

      res.status(200).json({
        success: true,
        period,
        range: { start, end },
        summary: {
          totalAmount: total,
          count,
          avgDonation: count > 0 ? Math.round(total / count) : 0,
          previousPeriod: { totalAmount: prevTotal, count: prevCount },
          percentChange,
        },
        sevaBreakdown: sevaAgg.map((s) => ({ name: s._id, amount: s.amount, count: s.count })),
        statusBreakdown: statusAgg.map((s) => ({ status: s._id, amount: s.amount, count: s.count })),
        series: seriesAgg.map((s) => ({ date: s._id, amount: s.amount, count: s.count })),
        granularity,
      });
    } catch (error) {
      console.error("donation.getReport error:", error);
      res.status(500).json({ success: false, message: "Failed to generate report" });
    }
  },

  // POST /donations/manual — ADMIN ONLY. Records a donation that arrived
  // OUTSIDE the website checkout entirely (direct bank transfer, UPI paid
  // straight to the temple's VPA, cash, cheque) using the bank/UPI
  // reference (UTR) to identify the payment instead of a Razorpay ID.
  // Creates the record already completed (admin is confirming money has
  // actually arrived) and runs the SAME DCC + WhatsApp receipt pipeline as
  // any other completed donation — deliberately skips the Meta CAPI
  // purchase event since this was never an on-site/ad-attributed
  // conversion and sending it would inflate ad performance data.
  createManual: async (req, res) => {
    try {
      const {
        donorName, donorEmail, donorMobile, amount, type, sevaName,
        utrNumber, manualPaymentMode, paymentDate, manualEntryNote,
        panNumber, certificate, wantPrasadam, prasadamAddress,
        sevakName, dob, devoteeId,
        // The gateway's own id for money that came through a Razorpay QR
        // (sent by DRM). Kept in transactionId, which the receipt prints and
        // the admin search already covers.
        razorpayPaymentId: gatewayPaymentId,
        // The DCC id number itself, for callers that know the number but not
        // this site's templeDevotee record — DRM, which holds its own list of
        // preachers keyed on the same numbers. Read below, after devoteeId,
        // which keeps its priority.
        dccEnrolledById: dccEnrolledByIdRaw,
        // The seva DRM's caller picked, as DCC wants it (see cleanDccSeva).
        dccSevaCategory,
        dccSevaSubCategory,
        dccSevaSubCategoryCode,
        // 4 (HKMI) or 5 (TSC), for the seva above.
        dccAccountType: dccAccountTypeRaw,
      } = req.body;

      // Used only when the switch is on and the three values are well-formed; otherwise
      // this is null and nothing below behaves any differently.
      const dccSeva =
        process.env.DCC_USE_DRM_SEVA === "true"
          ? require("../services/dcc.service").cleanDccSeva({
              category: dccSevaCategory,
              subCategory: dccSevaSubCategory,
              code: dccSevaSubCategoryCode,
            })
          : null;

      // The account type belongs to the seva, so it is used only when DRM's seva was
      // (switch on, values well-formed) and is 4 or 5. Anything else leaves the
      // default in place - a stray 5 must never go to DCC against a guessed seva.
      const dccAccountType =
        dccSeva && [4, 5].includes(Number(dccAccountTypeRaw)) ? Number(dccAccountTypeRaw) : null;

      const name = String(donorName || "").trim();
      const amt = Number(amount);
      // A PAN that was sent must be a real one (strict format, see utils/pan.js): it goes on the 80G receipt.
      if (panNumber && !isValidPan(panNumber)) {
        return res.status(400).json({ message: PAN_MESSAGE });
      }
      const utr = String(utrNumber || "").trim();

      if (!name) return res.status(400).json({ success: false, message: "Donor name is required." });
      if (!Number.isFinite(amt) || amt <= 0) return res.status(400).json({ success: false, message: "A valid amount is required." });
      if (!utr) return res.status(400).json({ success: false, message: "UTR / reference number is required to record a manual payment." });
      if (!donorEmail && !donorMobile) return res.status(400).json({ success: false, message: "Please provide at least an email or mobile number for the receipt." });

      const validModes = ["upi", "bank", "cash", "cheque"];
      const mode = validModes.includes(manualPaymentMode) ? manualPaymentMode : "bank";

      // Optional "Enrolled By" devotee — same mechanism as campaigner
      // attribution. If selected, the DCC receipt is credited to that
      // devotee instead of the generic default (36 for most flows).
      let dccEnrolledById;
      if (devoteeId) {
        const { templeDevoteeModel } = require("../models/templeDevotee.model");
        // Guarded: a malformed id used to throw a Mongoose CastError that the
        // outer catch returned as a 500, so one bad value failed the whole
        // donation rather than just the attribution.
        const devotee = mongoose.isValidObjectId(devoteeId)
          ? await templeDevoteeModel.findById(devoteeId).lean()
          : null;
        if (devotee?.dccEnrolledById != null) dccEnrolledById = devotee.dccEnrolledById;
      }
      // Failing that, a raw DCC number sent directly. DRM keeps its own
      // preacher list with these numbers on it and has no templeDevotee id to
      // offer, so without this every donation it raises is enrolled under the
      // site's generic default instead of the preacher who brought the donor
      // in. Validated rather than trusted: anything that is not a finite
      // number is ignored, and the default applies as before.
      if (dccEnrolledById == null && Number.isFinite(Number(dccEnrolledByIdRaw)) && dccEnrolledByIdRaw !== "" && dccEnrolledByIdRaw != null) {
        dccEnrolledById = Number(dccEnrolledByIdRaw);
      }

      // Duplicate-UTR guard — the same bank reference should never be
      // entered twice (classic double-entry mistake).
      const existingWithUtr = await donationModel.findOne({ utrNumber: utr }).lean();
      if (existingWithUtr) {
        return res.status(409).json({
          success: false,
          message: `This UTR is already recorded against a donation from ${existingWithUtr.donorName} (₹${existingWithUtr.amount}, ${new Date(existingWithUtr.createdAt).toLocaleDateString("en-IN", { timeZone: IST })}).`,
        });
      }

      const donation = await donationModel.create({
        donorName: name,
        donorEmail: donorEmail ? String(donorEmail).trim().toLowerCase() : undefined,
        donorMobile: donorMobile ? String(donorMobile).trim() : undefined,
        amount: amt,
        type: type || "Manual Entry",
        sevaName: sevaName || undefined,
        // Kept on the donation so a retry uses the same seva.
        ...(dccSeva
          ? {
              dccSevaCategory: dccSeva.sevaCategory,
              dccSevaSubCategory: dccSeva.sevaSubCategory,
              dccSevaSubCategoryCode: String(dccSeva.sevaSubCategoryCode),
              ...(dccAccountType ? { dccAccountType } : {}),
            }
          : {}),
        sourcePage: "admin-manual",
        status: "pending", // completeDonation flow below transitions this properly
        date: paymentDate ? new Date(paymentDate) : new Date(),
        manualEntry: true,
        utrNumber: utr,
        manualPaymentMode: mode,
        manualEntryNote: manualEntryNote || undefined,
        manualEnteredBy: req.user?.userId || undefined,
        dccEnrolledById,
        panNumber: cleanPan(panNumber) || undefined,
        certificate: !!certificate,
        wantPrasadam: !!wantPrasadam,
        // Kept for 80G as well as for prasadam: this is the only address a
        // donation has, and the receipt and DCC both read it. Dropping it
        // whenever prasadam was not wanted sent every 80G-only manual entry
        // to DCC and onto the certificate with no address at all.
        prasadamAddress: wantPrasadam || certificate ? prasadamAddress : undefined,
        transactionId: gatewayPaymentId ? String(gatewayPaymentId).trim() : undefined,
        sevakName: sevakName || undefined,
        dob: dob || undefined,
      });

      // Link (or create) this donor's stable identity record. If a
      // preacher raised this receipt, they become the donor's assigned
      // preacher (only when the donor is brand new — an existing donor
      // keeps whoever they're currently assigned to, even if a different
      // preacher happens to raise this particular receipt for them).
      if (donation.donorMobile) {
        try {
          const { findOrCreateDonor } = require("../services/donor.service");
          const raisedByPreacherId = req.user?.role === "preacher" ? req.user.userId : undefined;
          const donorRecord = await findOrCreateDonor({
            mobile: donation.donorMobile,
            name: donation.donorName,
            email: donation.donorEmail,
            raisedByPreacherId,
          });
          await donationModel.findByIdAndUpdate(donation._id, { donorRecordId: donorRecord._id, donorId: donorRecord.donorId });
        } catch (e) {
          console.error("Donor record linking failed (non-fatal):", e && e.message ? e.message : e);
        }
      }

      const { markDonationCompleted, sendDonationWhatsAppReceipt } = require("../services/paymentCompletion.service");
      await markDonationCompleted({ donationId: donation._id });

      // DCC sync + WhatsApp — same pipeline as automated completions,
      // Meta CAPI deliberately excluded (see comment above).
      try {
        const { syncDonationToDcc: dccSync } = require("../services/dcc.service");
        // A payment that came through the gateway (DRM's QR) is filed with DCC under its Razorpay payment id
        // (pay_...); the UTR stays on the donation. Entries by hand have no gateway id, so they keep the UTR.
        const dccPaymentId = gatewayPaymentId ? String(gatewayPaymentId).trim() : utr;
        await dccSync(await donationModel.findById(donation._id), dccPaymentId, { seva: dccSeva });
      } catch (e) {
        console.error("Manual entry DCC sync failed:", e && e.message ? e.message : e);
      }
      try {
        await sendDonationWhatsAppReceipt(await donationModel.findById(donation._id));
      } catch (e) {
        console.error("Manual entry WhatsApp receipt failed:", e && e.message ? e.message : e);
      }


      // Tell DRM. Hand-entered donations - this admin's manual entry, a
      // preacher's Raise Receipt, a pending donation completed by UTR - do
      // not run the online pipeline, which is the only place that pushed, so
      // they never reached DRM until somebody ran a full import there. Last,
      // after DCC, so the receipt number goes too. Never throws.
      try {
        const { notifyDrmOfDonation } = require("../services/drmNotify.service");
        notifyDrmOfDonation(donation._id, { reason: "manual_entry" }).catch(() => undefined);
      } catch (e) {
        console.warn("DRM push not started (non-fatal):", e && e.message ? e.message : e);
      }

      const final = await donationModel.findById(donation._id);
      res.status(201).json({ success: true, donation: final });
    } catch (error) {
      console.error("donation.createManual error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to record manual donation" });
    }
  },

  // PUT /donations/:id/manual-complete — ADMIN ONLY. For a donation that
  // ALREADY exists (donor attempted on-site and got stuck pending) but
  // where the payment actually arrived via a channel with no Razorpay
  // order to reconcile against (e.g. they abandoned checkout, then paid
  // by scanning the UPI QR directly). Attaches a UTR and completes it
  // through the same pipeline — avoids creating a duplicate record.
  completeManualPending: async (req, res) => {
    try {
      const { utrNumber, manualPaymentMode, manualEntryNote } = req.body;
      const utr = String(utrNumber || "").trim();
      if (!utr) return res.status(400).json({ success: false, message: "UTR / reference number is required." });

      const donation = await donationModel.findById(req.params.id);
      if (!donation) return res.status(404).json({ success: false, message: "Donation not found" });
      if (donation.status === "completed") {
        return res.status(409).json({ success: false, message: "This donation is already completed." });
      }

      const existingWithUtr = await donationModel.findOne({ utrNumber: utr, _id: { $ne: donation._id } }).lean();
      if (existingWithUtr) {
        return res.status(409).json({
          success: false,
          message: `This UTR is already recorded against another donation (${existingWithUtr.donorName}, ₹${existingWithUtr.amount}).`,
        });
      }

      const validModes = ["upi", "bank", "cash", "cheque"];
      const mode = validModes.includes(manualPaymentMode) ? manualPaymentMode : "upi";

      await donationModel.findByIdAndUpdate(donation._id, {
        manualEntry: true,
        utrNumber: utr,
        manualPaymentMode: mode,
        manualEntryNote: manualEntryNote || undefined,
        manualEnteredBy: req.user?.userId || undefined,
      });

      const { markDonationCompleted, sendDonationWhatsAppReceipt } = require("../services/paymentCompletion.service");
      await markDonationCompleted({ donationId: donation._id });

      try {
        const { syncDonationToDcc: dccSync } = require("../services/dcc.service");
        await dccSync(await donationModel.findById(donation._id), utr);
      } catch (e) {
        console.error("Manual completion DCC sync failed:", e && e.message ? e.message : e);
      }
      try {
        await sendDonationWhatsAppReceipt(await donationModel.findById(donation._id));
      } catch (e) {
        console.error("Manual completion WhatsApp receipt failed:", e && e.message ? e.message : e);
      }


      // Tell DRM. Hand-entered donations - this admin's manual entry, a
      // preacher's Raise Receipt, a pending donation completed by UTR - do
      // not run the online pipeline, which is the only place that pushed, so
      // they never reached DRM until somebody ran a full import there. Last,
      // after DCC, so the receipt number goes too. Never throws.
      try {
        const { notifyDrmOfDonation } = require("../services/drmNotify.service");
        notifyDrmOfDonation(donation._id, { reason: "manual_entry" }).catch(() => undefined);
      } catch (e) {
        console.warn("DRM push not started (non-fatal):", e && e.message ? e.message : e);
      }

      const final = await donationModel.findById(donation._id);
      res.status(200).json({ success: true, donation: final });
    } catch (error) {
      console.error("donation.completeManualPending error:", error);
      res.status(500).json({ success: false, message: error.message || "Failed to complete donation" });
    }
  },

  list: async (req, res) => {
    try {
      const { type, status, date, festivalId, festivalSlug, q, from, to, minAmount, maxAmount } = req.query;
      let filter = { ...ADMIN_DONATIONS_SCOPE };
      if (type) filter.type = type;
      if (status === 'needs_attention') {
        filter.status = 'completed';
        filter.$or = [
          { dccSyncStatus: 'failed' },
          { whatsappReceiptSentAt: { $exists: false } },
          { whatsappReceiptSentAt: null },
        ];
      } else if (status === 'unpaid') {
        // Not paid yet: still pending, or closed as failed after 30 minutes
        // (Manual Entry attaches a UTR to either).
        filter.status = { $in: ['pending', 'failed'] };
      } else if (status && status !== 'all') {
        filter.status = status;
      }
      // All three are IST calendar days — a bare YYYY-MM-DD parses as UTC
      // midnight, which is 05:30 IST, so these used to miss the first five
      // and a half hours of the day the admin asked for.
      if (date) {
        const start = istDayStart(date);
        const end = istDayEnd(date);
        if (start && end) filter.date = { $gte: start, $lte: end };
      }
      if (from) {
        const d = istDayStart(from);
        if (d) { filter.date = filter.date || {}; filter.date.$gte = d; }
      }
      if (to) {
        const d = istDayEnd(to);
        if (d) { filter.date = filter.date || {}; filter.date.$lte = d; }
      }
      if (festivalId) filter.festivalId = festivalId;
      if (festivalSlug) filter.festivalSlug = festivalSlug;
      if (minAmount) filter.amount = Object.assign({}, filter.amount, { $gte: Number(minAmount) });
      if (maxAmount) filter.amount = Object.assign({}, filter.amount, { $lte: Number(maxAmount) });
      if (q) {
        const re = new RegExp(String(q), 'i');
        const searchOr = [ { donorName: re }, { donorEmail: re }, { donorMobile: re }, { transactionId: re }, { razorpayOrderId: re }, { razorpayPaymentId: re }, { utrNumber: re } ];
        if (filter.$or) {
          filter.$and = [{ $or: filter.$or }, { $or: searchOr }];
          delete filter.$or;
        } else {
          filter.$or = searchOr;
        }
      }

      // parseInt('abc') is NaN, and both Math.max and Math.min propagate it —
      // so a non-numeric ?page or ?limit used to reach .skip()/.limit() as NaN.
      const toInt = (value, fallback) => {
        const n = parseInt(value, 10);
        return Number.isFinite(n) ? n : fallback;
      };
      const page = Math.max(1, toInt(req.query.page, 1));

      // Browsing the table is capped at 200 rows per page — plenty for a
      // screen, and it stops a hand-crafted ?limit=50000 from trying to
      // serialise the whole collection into one response.
      //
      // A CSV export is a different job: it legitimately wants every row that
      // matches the filter. It used to ask for ?limit=10000 and silently get
      // 200 back, so an admin exporting 300+ failed payments downloaded a file
      // containing 200 of them with nothing to indicate the rest were missing.
      // That is the worst kind of bug in an accounting tool — the output looks
      // complete.
      //
      // The cap stays, because an unbounded page is still a bad idea; export
      // mode simply gets a larger one and the client pages through until it has
      // `total` rows. The response already echoes `total` and the `limit`
      // actually applied, so truncation is now visible to any caller.
      const MAX_BROWSE_LIMIT = 200;
      const MAX_EXPORT_LIMIT = 1000;
      const isExport = String(req.query.export || '') === '1';
      const limit = Math.min(
        isExport ? MAX_EXPORT_LIMIT : MAX_BROWSE_LIMIT,
        Math.max(1, toInt(req.query.limit, 20))
      );
      const skip = (page - 1) * limit;

      const projection = {
        donorName: 1, donorEmail: 1, donorMobile: 1, amount: 1, status: 1, date: 1,
        panNumber: 1, certificate: 1, wantPrasadam: 1, prasadamAddress: 1,
        transactionId: 1, razorpayOrderId: 1, razorpayPaymentId: 1,
        receiptNumber: 1, dccSyncStatus: 1, whatsappReceiptSentAt: 1, whatsappReceiptError: 1,
        sevaName: 1, type: 1, sourcePage: 1, utm: 1, createdAt: 1,
        manualEntry: 1, utrNumber: 1, manualPaymentMode: 1, manualEntryNote: 1, serialNo: 1,
      };

      const [total, donations, totalAmountAgg] = await Promise.all([
        donationModel.countDocuments(filter),
        donationModel.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).select(projection).lean(),
        donationModel.aggregate([{ $match: filter }, { $group: { _id: null, sum: { $sum: "$amount" } } }]),
      ]);

      res.status(200).json({ donations: donations.map((d) => ({ ...d, donorNameEnglish: englishNameOf(d.donorName) })), total, page, limit, totalAmount: totalAmountAgg[0]?.sum || 0 });
    } catch (err) {
      console.error('donation list error', err);
      res.status(500).json({ message: "Server error" });
    }
  },

  get: async (req, res) => {
    try {
      const donation = await donationModel.findById(req.params.id);
      if (!donation) return res.status(404).json({ message: "Donation not found" });
      res.status(200).json({ donation });
    } catch (err) {
      res.status(500).json({ message: "Server error" });
    }
  },

  create: async (req, res) => {
    try {
      const { donorName, donorEmail, donorMobile, amount, type, message, transactionId, festivalId, festivalSlug,
        panNumber, certificate, wantPrasadam, prasadamAddress, razorpayOrderId } = req.body;
      if (!donorName || !amount) {
        return res.status(400).json({ message: "Name and amount are required" });
      }
      if (panNumber && !isValidPan(panNumber)) {
        return res.status(400).json({ message: PAN_MESSAGE });
      }
      let resolvedFestivalId = festivalId;
      if (!resolvedFestivalId && festivalSlug) {
        try {
          const { festivalDonationModel } = require('../models/festivalDonation.model');
          const fest = await festivalDonationModel.findOne({ slug: festivalSlug }).select('_id');
          if (fest) resolvedFestivalId = fest._id;
        } catch (err) {
          console.warn('Could not resolve festivalSlug to festivalId', festivalSlug, err);
        }
      }
      const donation = await donationModel.create({
        donorName,
        donorEmail,
        donorMobile,
        amount,
        type,
        message,
        transactionId,
        festivalId: resolvedFestivalId,
        festivalSlug,
        panNumber: cleanPan(panNumber) || undefined,
        certificate,
        wantPrasadam,
        prasadamAddress,
        razorpayOrderId,
        status: "pending"
      });
      res.status(201).json({ message: "Donation created", donation });
    } catch (err) {
      res.status(500).json({ message: "Server error" });
    }
  },

  update: async (req, res) => {
    try {
      const { id } = req.params;
      const donation = await donationModel.findByIdAndUpdate(id, req.body, { new: true });
      if (!donation) return res.status(404).json({ message: "Donation not found" });
      res.status(200).json({ message: "Donation updated", donation });
    } catch (err) {
      res.status(500).json({ message: "Server error" });
    }
  },

  delete: async (req, res) => {
    try {
      const { id } = req.params;
      await donationModel.findByIdAndDelete(id);
      res.status(200).json({ message: "Donation deleted" });
    } catch (err) {
      res.status(500).json({ message: "Server error" });
    }
  },

  // ADMIN - real "Resend Receipt" action: force-retries the DCC donor-CRM
  // sync for this donation, which is what actually generates/re-generates
  // the receiptNumber. Replaces the previous no-op empty-body PUT.
  resendReceipt: async (req, res) => {
    try {
      const { id } = req.params;
      const { isDccConfigured } = require("../services/dcc.service");
      const donation = await donationModel.findById(id);
      if (!donation) return res.status(404).json({ message: "Donation not found" });

      if (!isDccConfigured()) {
        return res.status(200).json({
          message: "DCC_API_KEY is not configured on this server, so no receipt system is connected yet. Nothing was sent.",
          skipped: true,
        });
      }

      // Push to DCC (DCC answers a repeat push with the receipt it already
      // issued), then send the WhatsApp receipt once there is a number.
      const { pushAndSendReceipt, pushResultMessage } = require("../services/dccSweep.service");
      const result = await pushAndSendReceipt(id);
      const message = pushResultMessage(result);
      if (result.receiptNumber) {
        return res.status(200).json({ message, receiptNumber: result.receiptNumber, whatsapp: result.whatsapp });
      }
      return res.status(502).json({ message, error: message });
    } catch (err) {
      console.error("Resend receipt error:", err);
      res.status(500).json({ message: "Server error", error: err.message });
    }
  },

  // ADMIN - manually set the DCC receipt number on a donation when DCC
  // already has it in their system but the sync was never linked back
  // (e.g. the "Transaction details exist" error from DCC). Useful when
  // you log into DCC directly and find the receipt number there.
  patchReceiptNumber: async (req, res) => {
    try {
      const { receiptNumber } = req.body;
      const clean = String(receiptNumber || "").trim();
      if (!clean) return res.status(400).json({ success: false, message: "receiptNumber is required." });

      // Stores it and sends the donor the WhatsApp receipt (never twice).
      const { setReceiptNumberAndSend } = require("../services/dccSweep.service");
      const result = await setReceiptNumberAndSend(req.params.id, clean);
      if (!result) return res.status(404).json({ success: false, message: "Donation not found." });
      res.status(200).json({ success: true, ...result });
    } catch (err) {
      console.error("patchReceiptNumber error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // GET /donations/dcc-status?includeOld=true — Admin → Donations → DCC
  // receipts: every successful donation still without a DCC receipt number,
  // what the automatic sweep will do with it, and the counts.
  dccStatus: async (req, res) => {
    try {
      const { dccReceiptStatus, isSweepRunning } = require("../services/dccSweep.service");
      const { isDccConfigured } = require("../services/dcc.service");
      const status = await dccReceiptStatus({ includeOld: req.query.includeOld === "true" });
      res.status(200).json({ success: true, configured: isDccConfigured(), running: isSweepRunning(), ...status });
    } catch (err) {
      console.error("dccStatus error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // POST /donations/dcc-push-all — push every due donation now instead of
  // waiting for the next sweep (retry waits skipped). Runs in the background;
  // the panel refreshes /dcc-status to follow it.
  dccPushAll: async (req, res) => {
    try {
      const { sweepDccReceipts, isSweepRunning } = require("../services/dccSweep.service");
      const { isDccConfigured } = require("../services/dcc.service");
      if (!isDccConfigured()) return res.status(400).json({ success: false, message: "DCC is not configured on this server." });
      if (isSweepRunning()) return res.status(202).json({ success: true, message: "A push is already running." });
      sweepDccReceipts({ limit: 200, ignoreBackoff: true })
        .then((s) => console.log(`[dcc-sweep] admin push: pushed ${s.pushed}, ${s.receipts} receipt(s), ${s.whatsappSent} WhatsApp sent, ${s.failed} failing`))
        .catch((e) => console.error("[dcc-sweep] admin push failed:", e && e.message ? e.message : e));
      res.status(202).json({ success: true, message: "Pushing to DCC now." });
    } catch (err) {
      console.error("dccPushAll error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // GET /donations/needs-manual-receipt — completed donations where DCC
  // already has the transaction on record (from a prior sync attempt that
  // succeeded on their side without the response reaching us) but we never
  // captured a receipt number, so it's stuck needing a human to look it up
  // in DCC directly. DCC's addDonation API is create-only and doesn't
  // return the receipt number in this "already exists" response, and there
  // is no lookup/search endpoint in their API to query it back — this list
  // is the practical way to see and clear the backlog quickly instead of
  // discovering these one at a time.
  needsManualReceipt: async (req, res) => {
    try {
      const donations = await donationModel
        .find({
          status: "completed",
          receiptNumber: { $in: [null, ""] },
          $or: [
            { dccSyncStatus: "failed" },
            { dccSyncError: { $regex: "transaction details exist", $options: "i" } },
          ],
        })
        .sort({ createdAt: -1 })
        .limit(200)
        .select("donorName donorEmail donorMobile amount sevaName type createdAt dccSyncStatus dccSyncError razorpayPaymentId utrNumber")
        .lean();

      res.status(200).json({ success: true, count: donations.length, donations });
    } catch (err) {
      console.error("needsManualReceipt error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // GET /donations/needs-whatsapp — completed donations that HAVE a real
  // DCC receipt number but never got a WhatsApp receipt delivered (no
  // phone number, WhatsApp not configured at the time, API/template
  // error, or the donor's number bounced). Flagged here specifically so
  // admin can review and send manually — separate from Needs Manual
  // Receipt, which is about missing receipt NUMBERS, not missing
  // deliveries of a receipt that already exists.
  // POST /donations/backfill-donors?limit=200&skip=0&execute=true
  // Backfills Donor records for historical completed donations that
  // predate the Donor system (or came through the regular website flow
  // before it was wired into the completion pipeline). Groups by mobile
  // number so a repeat donor gets exactly ONE Donor record covering all
  // their past donations, not one per donation. No preacher involved -
  // assignedPreacherId stays unset, same as any other website donation.
  //
  // Processes unique mobile numbers in batches (not individual
  // donations) since there are ~4,000 of them - call repeatedly with
  // increasing skip until totalGroupsThisBatch < limit.
  backfillDonors: async (req, res) => {
    try {
      const limit = Math.min(300, Math.max(1, parseInt(req.query.limit, 10) || 200));
      const execute = req.query.execute === "true";
      // CORRECTNESS: when executing, each processed group gets
      // donorRecordId set and drops out of the $match filter below - the
      // matching pool shrinks as we go, exactly like the reconciliation
      // pagination bug found earlier this session. A fixed/incrementing
      // skip would then skip over unprocessed donors, not just already-
      // processed ones. So execute mode always uses skip=0 - the next
      // batch is always at the top of whatever's left. skip is only
      // meaningful (and only accepted) in preview mode, for browsing
      // without changing anything between calls.
      const skip = execute ? 0 : Math.max(0, parseInt(req.query.skip, 10) || 0);

      const groups = await donationModel.aggregate([
        { $match: { status: "completed", donorMobile: { $exists: true, $ne: "" }, donorRecordId: { $exists: false } } },
        { $sort: { createdAt: -1 } },
        { $group: { _id: "$donorMobile", name: { $first: "$donorName" }, email: { $first: "$donorEmail" }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
        { $skip: skip },
        { $limit: limit },
      ]);

      const { findOrCreateDonor } = require("../services/donor.service");
      const results = [];

      for (const g of groups) {
        const entry = { mobile: g._id, name: g.name, email: g.email, donationCount: g.count };
        if (execute) {
          try {
            const donor = await findOrCreateDonor({ mobile: g._id, name: g.name, email: g.email });
            const updateResult = await donationModel.updateMany(
              { donorMobile: g._id, status: "completed", donorRecordId: { $exists: false } },
              { donorRecordId: donor._id, donorId: donor.donorId }
            );
            entry.donorId = donor.donorId;
            entry.donationsLinked = updateResult.modifiedCount;
            entry.action = "LINKED";
          } catch (err) {
            entry.action = "ERROR";
            entry.error = err.message;
          }
        } else {
          entry.action = "WOULD_LINK";
        }
        results.push(entry);
      }

      res.status(200).json({
        success: true,
        mode: execute ? "EXECUTED" : "PREVIEW ONLY — nothing created or linked",
        groupsInThisBatch: groups.length,
        results,
      });
    } catch (err) {
      console.error("backfillDonors error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // POST /donations/backfill-dcc-donor-numbers?limit=200&execute=true
  // Backfills the real DCC DonorNumber onto existing Donor records that
  // predate this fix. For each Donor missing dccDonorNumber, checks their
  // linked donations for any already-synced dccResponse.DonorNumber and
  // copies it over. Same skip=0-when-executing correctness rule as the
  // other backfills in this file (a fixed/incrementing skip would skip
  // over unprocessed donors once earlier ones drop out of the filter).
  backfillDccDonorNumbers: async (req, res) => {
    try {
      const limit = Math.min(300, Math.max(1, parseInt(req.query.limit, 10) || 200));
      const execute = req.query.execute === "true";

      const { donorModel } = require("../models/donor.model");
      const donors = await donorModel
        .find({ dccDonorNumber: { $exists: false } })
        .sort({ _id: 1 })
        .limit(limit)
        .lean();

      const results = [];
      for (const donor of donors) {
        const donation = await donationModel
          .findOne({ donorRecordId: donor._id, "dccResponse.DonorNumber": { $exists: true, $ne: null } })
          .select("dccResponse")
          .lean();

        const entry = { donorId: donor.donorId, name: donor.name, mobile: donor.mobile };
        if (!donation) {
          entry.action = "NO_SYNCED_DONATION_FOUND";
        } else {
          const dccDonorNumber = donation.dccResponse.DonorNumber;
          entry.dccDonorNumber = dccDonorNumber;
          if (execute) {
            await donorModel.findByIdAndUpdate(donor._id, { dccDonorNumber });
            entry.action = "BACKFILLED";
          } else {
            entry.action = "WOULD_BACKFILL";
          }
        }
        results.push(entry);
      }

      res.status(200).json({
        success: true,
        mode: execute ? "EXECUTED" : "PREVIEW ONLY — nothing changed",
        checkedThisBatch: donors.length,
        results,
      });
    } catch (err) {
      console.error("backfillDccDonorNumbers error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  needsWhatsApp: async (req, res) => {
    try {
      const donations = await donationModel
        .find({
          status: "completed",
          receiptNumber: { $nin: [null, ""] },
          $or: [
            // Never sent at all.
            { whatsappReceiptSentAt: { $in: [null, undefined] } },
            // Sent, accepted by the provider's API, then reported FAILED by
            // the delivery callback — the donor has no receipt even though
            // whatsappReceiptSentAt is set. Without this clause those
            // donations were invisible: the send looked successful and only
            // the callback knew otherwise.
            { whatsappDeliveryStatus: "failed" },
          ],
        })
        .sort({ createdAt: -1 })
        .limit(200)
        .select(
          "donorName donorEmail donorMobile amount sevaName type createdAt receiptNumber whatsappReceiptError whatsappReceiptSentAt whatsappProvider whatsappDeliveryStatus"
        )
        .lean();

      res.status(200).json({ success: true, count: donations.length, donations });
    } catch (err) {
      console.error("needsWhatsApp error:", err);
      res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // ADMIN - bulk resend for a window of receipts that never went out, e.g.
  // the hours in which every Flaxxa send failed on that number's spam/quality
  // limit. Same auth as the rest of this admin API; no internal secret and no
  // shell access needed, which is the point — this is driven from the Needs
  // WhatsApp tab.
  //
  // POST /donations/resend-recent-whatsapp  { hours, limit, send }
  //   send !== true  -> DRY RUN: returns exactly who would be messaged.
  //   send === true  -> sends, sequentially, with a delay between each.
  //
  // Safe to run twice: it only picks donations with no recorded receipt send,
  // and the send path keeps its idempotency guard (no force), so a donor who
  // already has a receipt is skipped rather than messaged again.
  resendRecentWhatsApp: async (req, res) => {
    try {
      const body = req.body || {};
      // hours = 0 (or "all") drops the time window entirely: every donation
      // with a receipt and no recorded send. Offline/manual donations are the
      // reason this matters — the window filters on when the donation record
      // was created, not when its receipt was raised.
      const rawHours = body.hours ?? req.query.hours ?? 9;
      const hours = String(rawHours).toLowerCase() === "all" ? 0 : Number(rawHours);
      // Capped per call so one click can't run long enough to be cut off by a
      // proxy timeout mid-batch. `remaining` in the response tells the UI
      // whether to offer another round.
      const limit = Math.min(Number(body.limit ?? req.query.limit ?? 25), 100);
      const dryRun = String(body.send ?? req.query.send ?? "") !== "true";

      if (!Number.isFinite(hours) || hours < 0 || hours > 24 * 365) {
        return res.status(400).json({ success: false, message: "hours must be 0 (all time) or between 1 and 8760." });
      }

      const { resendRecentFailedReceipts } = require("../services/paymentCompletion.service");
      const result = await resendRecentFailedReceipts({ hours, limit, dryRun, delayMs: 700 });

      return res.status(200).json({ success: true, ...result });
    } catch (err) {
      console.error("resendRecentWhatsApp error:", err);
      return res.status(500).json({ success: false, message: err.message || "Server error" });
    }
  },

  // ADMIN - manually re-trigger the WhatsApp receipt message, isolated from
  // DCC so a WhatsApp-only failure (bad phone, template not approved yet)
  // can be retried without re-running the DCC sync.
  resendWhatsApp: async (req, res) => {
    try {
      const { id } = req.params;
      const { isWhatsAppConfigured } = require("../services/whatsapp.service");
      const { isGupshupReceiptConfigured } = require("../services/gupshup.service");
      const { sendDonationWhatsAppReceipt } = require("../services/paymentCompletion.service");
      const donation = await donationModel.findById(id);
      if (!donation) return res.status(404).json({ message: "Donation not found" });

      // Must match the provider sendDonationWhatsAppReceipt will actually use
      // (RECEIPT_WHATSAPP_PROVIDER, default gupshup). This gate used to check
      // WAPI_TOKEN unconditionally, which would refuse every resend on a
      // Gupshup-only setup even though the send would have worked.
      const provider = String(process.env.RECEIPT_WHATSAPP_PROVIDER || "gupshup").toLowerCase().replace(/^omni$/, "gupshup");
      const configured = provider === "gupshup" ? isGupshupReceiptConfigured() : isWhatsAppConfigured();
      if (!configured) {
        const missing =
          provider === "gupshup"
            ? "GUPSHUP_API_KEY / GUPSHUP_APP_NAME are"
            : "WAPI_TOKEN is";
        return res.status(200).json({
          message: `${missing} not configured on this server, so WhatsApp isn't connected yet. Nothing was sent.`,
          skipped: true,
        });
      }

      // force:true — this is a deliberate, human-initiated resend (admin
      // clicked the button), so it's allowed to send again even if a
      // receipt was already sent before. The atomic lock inside still
      // prevents a genuine double-click from sending twice.
      const result = await sendDonationWhatsAppReceipt(donation, { force: true });
      if (result.ok) {
        return res.status(200).json({ message: "WhatsApp receipt sent successfully" });
      }
      if (result.reason === "no_receipt_yet") {
        return res.status(200).json({
          message: "This donation doesn't have a DCC receipt number yet, so no WhatsApp message was sent (per policy, we never message a donor without the real receipt). Try 'Resend Receipt' first, then Resend WhatsApp again.",
          skipped: true,
        });
      }
      if (result.reason === "send_in_progress") {
        return res.status(200).json({
          message: "A WhatsApp send for this donation is already in progress (possibly from double-clicking). Please wait a moment and check whether it went through before resending.",
          skipped: true,
        });
      }
      return res.status(502).json({ message: result.reason || "WhatsApp send failed", error: result.error });
    } catch (err) {
      console.error("Resend WhatsApp error:", err);
      res.status(500).json({ message: "Server error", error: err.message });
    }
  },

  // GET /donations/whatsapp-audit — finds donations where whatsappReceiptSentAt
  // is set but there's no receiptNumber. These are stale from before the
  // no-receipt-no-WhatsApp policy: the old fallback behavior sent a plain
  // text message even when DCC hadn't returned a receipt yet, so this field
  // reflects a real send that happened, but under the current policy it's
  // misleading in the admin UI (looks like "receipt sent" when no receipt
  // ever existed). ?fix=true clears the field on all matches found.
  whatsappAudit: async (req, res) => {
    try {
      const query = {
        whatsappReceiptSentAt: { $ne: null },
        $or: [{ receiptNumber: null }, { receiptNumber: { $exists: false } }, { receiptNumber: "" }],
      };
      const stale = await donationModel
        .find(query)
        .select("_id donorName donorMobile amount sourcePage sevaName whatsappReceiptSentAt dccSyncStatus")
        .lean();

      if (req.query.fix === "true" && stale.length > 0) {
        await donationModel.updateMany(query, { $set: { whatsappReceiptSentAt: null } });
      }

      res.status(200).json({
        found: stale.length,
        fixed: req.query.fix === "true",
        donations: stale,
      });
    } catch (err) {
      console.error("WhatsApp audit error:", err);
      res.status(500).json({ message: "Server error", error: err.message });
    }
  },

  // ─── Maha Prasadam courier tracking ───────────────────────────────────
  // Powers the Prasadam tab in /admin/donations: every donation where the
  // donor opted for Maha Prasadam delivery, with admin-managed dispatch
  // status (pending → dispatched → delivered, or cancelled), courier
  // details, and a CSV download for the courier run.

  // GET /donations/prasadam-requests?status=&q=&from=&to=&seva=&sourcePage=&page=&limit=
  // Lists prasadam opt-ins (wantPrasadam=true, completed payments only — only
  // those actually get a courier box), newest first. The standalone /donations
  // page family is EXCLUDED: that page has its own dedicated admin and its
  // donors are not this panel's business, so they never show up here.
  // Only the temple's own donations (receipt ID 36 / none) appear in the Prasadam tab and its CSV. Donations credited to a
  // preacher (any other DCC id) never get Maha Prasadam, so they are excluded here too, including older records.
  listPrasadamRequests: async (req, res) => {
    try {
      const { status, q, seva, sourcePage } = req.query;
      const filter = {
        wantPrasadam: true,
        status: "completed",
        ...ADMIN_DONATIONS_SCOPE,
        ...buildDateRangeMatch(req.query.from, req.query.to),
      };

      let statusOr = null;
      if (status && status !== "all") {
        if (status === "not_dispatched" || status === "pending") {
          // Work queue: not sent yet. Old records pre-dating tracking have no
          // prasadamStatus at all — they ARE pending, so include them.
          statusOr = [
            { prasadamStatus: "pending" },
            { prasadamStatus: { $exists: false } },
            { prasadamStatus: null },
          ];
        } else {
          filter.prasadamStatus = status;
        }
      }

      if (seva) filter.sevaName = seva;
      if (sourcePage) filter.sourcePage = sourcePage;

      if (q) {
        const re = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        const searchOr = [
          { donorName: re },
          { donorMobile: re },
          { donorEmail: re },
          { "prasadamAddress.pincode": re },
          { prasadamTrackingNumber: re },
        ];
        // statusOr and searchOr are both $or clauses — merging needs $and,
        // otherwise one silently overwrites the other.
        if (statusOr) {
          filter.$and = [{ $or: statusOr }, { $or: searchOr }];
        } else {
          filter.$or = searchOr;
        }
      } else if (statusOr) {
        filter.$or = statusOr;
      }

      const page = Math.max(1, parseInt(req.query.page || "1", 10));
      const limit = Math.min(200, Math.max(1, parseInt(req.query.limit || "20", 10)));
      const skip = (page - 1) * limit;

      const projection = {
        donorName: 1, donorEmail: 1, donorMobile: 1, amount: 1, status: 1,
        wantPrasadam: 1, prasadamAddress: 1,
        prasadamStatus: 1, prasadamCourier: 1, prasadamTrackingNumber: 1,
        prasadamDispatchedAt: 1, prasadamDeliveredAt: 1, prasadamNotes: 1,
        sevaName: 1, type: 1, sourcePage: 1, createdAt: 1,
        razorpayOrderId: 1, razorpayPaymentId: 1, receiptNumber: 1,
      };

      // Dropdown options for the seva / page filters — distinct values
      // across ALL prasadam opt-ins (excluding /donations), so the option
      // lists stay stable no matter what is currently filtered.
      const optMatch = { wantPrasadam: true, status: "completed", ...ADMIN_DONATIONS_SCOPE };

      const [total, requests, counts, sevaAgg, pageAgg] = await Promise.all([
        donationModel.countDocuments(filter),
        donationModel
          .find(filter)
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .select(projection)
          .lean(),
        // Tab badges — computed on the full opt-in set so the numbers don't
        // shift meaning when filters are active.
        donationModel.aggregate([
          { $match: optMatch },
          { $group: { _id: "$prasadamStatus", count: { $sum: 1 } } },
        ]),
        donationModel.aggregate([
          { $match: optMatch },
          { $group: { _id: "$sevaName" } },
          { $sort: { _id: 1 } },
        ]),
        donationModel.aggregate([
          { $match: optMatch },
          { $group: { _id: "$sourcePage" } },
          { $sort: { _id: 1 } },
        ]),
      ]);

      const badgeCounts = { all: 0, pending: 0, dispatched: 0, delivered: 0, cancelled: 0 };
      for (const row of counts) {
        const key = row._id || "pending"; // old records predate the field → treat as pending
        if (badgeCounts[key] !== undefined) badgeCounts[key] += row.count;
        badgeCounts.all += row.count;
      }

      res.status(200).json({
        requests,
        total,
        page,
        limit,
        badgeCounts,
        filterOptions: {
          sevas: sevaAgg.map((r) => r._id).filter(Boolean),
          pages: pageAgg.map((r) => r._id).filter(Boolean),
        },
      });
    } catch (err) {
      console.error("donation.listPrasadamRequests error:", err);
      res.status(500).json({ success: false, message: "Failed to fetch prasadam requests" });
    }
  },

  // PUT /donations/:id/prasadam-status
  // Admin marks a request dispatched (with courier + tracking number) or
  // delivered/cancelled. Timestamps are set server-side; rejected outright
  // for non-prasadam donations so a misclick elsewhere can't forge a record.
  updatePrasadamStatus: async (req, res) => {
    try {
      const { id } = req.params;
      const { prasadamStatus, prasadamCourier, prasadamTrackingNumber, prasadamNotes } = req.body || {};

      const PRASADAM_STATUSES = ["pending", "dispatched", "delivered", "cancelled"];
      if (!PRASADAM_STATUSES.includes(prasadamStatus)) {
        return res.status(400).json({ success: false, message: "prasadamStatus must be one of: pending, dispatched, delivered, cancelled" });
      }

      const donation = await donationModel.findById(id);
      if (!donation) return res.status(404).json({ success: false, message: "Donation not found" });
      if (!donation.wantPrasadam) {
        return res.status(400).json({ success: false, message: "This donation has no Maha Prasadam request to track." });
      }

      donation.prasadamStatus = prasadamStatus;
      if (prasadamCourier !== undefined) donation.prasadamCourier = String(prasadamCourier || "").trim();
      if (prasadamTrackingNumber !== undefined) donation.prasadamTrackingNumber = String(prasadamTrackingNumber || "").trim();
      if (prasadamNotes !== undefined) donation.prasadamNotes = String(prasadamNotes || "").trim();

      const now = new Date();
      if (prasadamStatus === "dispatched") {
        donation.prasadamDispatchedAt = now;
        // Delivered timestamp can't survive a move back to dispatched.
        donation.prasadamDeliveredAt = undefined;
      } else if (prasadamStatus === "delivered") {
        // Allow marking delivered directly (courier confirmed verbally).
        if (!donation.prasadamDispatchedAt) donation.prasadamDispatchedAt = now;
        donation.prasadamDeliveredAt = now;
      } else if (prasadamStatus === "pending" || prasadamStatus === "cancelled") {
        donation.prasadamDispatchedAt = undefined;
        donation.prasadamDeliveredAt = undefined;
      }

      await donation.save();
      res.status(200).json({ success: true, message: `Prasadam request marked ${prasadamStatus}`, donation });
    } catch (err) {
      console.error("donation.updatePrasadamStatus error:", err);
      res.status(500).json({ success: false, message: err.message || "Failed to update prasadam status" });
    }
  },

  // GET /donations/prasadam-export — CSV for the courier dispatch run:
  // one row per completed donation that opted for Maha Prasadam, honoring
  // the same status/q/seva/sourcePage/date filters as the list endpoint
  // (without pagination). /donations family excluded — same as the list.
  exportPrasadamCsv: async (req, res) => {
    try {
      const { status, q, seva, sourcePage } = req.query;
      const filter = {
        wantPrasadam: true,
        status: "completed",
        ...ADMIN_DONATIONS_SCOPE,
        ...buildDateRangeMatch(req.query.from, req.query.to),
      };

      if (status && status !== "all") {
        if (status === "not_dispatched" || status === "pending") {
          // Both filters mean "not sent yet" — old records pre-dating
          // tracking have no prasadamStatus at all but ARE pending.
          filter.$or = [
            { prasadamStatus: "pending" },
            { prasadamStatus: { $exists: false } },
            { prasadamStatus: null },
          ];
        } else {
          filter.prasadamStatus = status;
        }
      }

      if (seva) filter.sevaName = seva;
      if (sourcePage) filter.sourcePage = sourcePage;

      if (q) {
        const re = new RegExp(String(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
        filter.$or = [
          { donorName: re },
          { donorMobile: re },
          { donorEmail: re },
          { "prasadamAddress.pincode": re },
          { prasadamTrackingNumber: re },
        ];
      }

      const rows = await donationModel
        .find(filter)
        .sort({ createdAt: -1 })
        .select(
          "donorName donorEmail donorMobile amount sevaName type sourcePage prasadamAddress prasadamStatus prasadamCourier prasadamTrackingNumber prasadamDispatchedAt prasadamDeliveredAt prasadamNotes receiptNumber razorpayOrderId razorpayPaymentId createdAt"
        )
        .limit(5000)
        .lean();

      const csvEscape = (val) => {
        const str = val === null || val === undefined ? "" : String(val);
        return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };

      const formatAddress = (a) => {
        if (!a) return "";
        return [a.doorNo, a.house, a.street, a.area, a.city, a.state, a.pincode, a.country]
          .filter(Boolean)
          .join(", ");
      };

      const statusLabel = (r) => r.prasadamStatus || "pending";

      // Column order mirrors the admin Prasadam tab table exactly (Donor →
      // Amount → Address → Seva/Source → Status → Courier → Date), with
      // internal ops fields (Notes/Receipt/Payment ID) trailing at the end.
      // Every cell goes through csvEscape so commas in names/addresses
      // can't shift the columns.
      const headers = [
        "Donor Name", "Mobile", "Email", "Amount", "Delivery Address",
        "Seva", "Source Page", "Prasadam Status", "Courier", "Tracking Number",
        "Dispatched At", "Delivered At", "Donated On", "Notes", "Receipt Number", "Payment ID",
      ];
      const istTime = (d) => (d ? new Date(d).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "");
      const csv = [
        headers.join(","),
        ...rows.map((r) =>
          [
            r.donorName || "",
            r.donorMobile || "",
            r.donorEmail || "",
            r.amount,
            formatAddress(r.prasadamAddress),
            r.sevaName || r.type || "",
            r.sourcePage || "",
            statusLabel(r),
            r.prasadamCourier || "",
            r.prasadamTrackingNumber || "",
            istTime(r.prasadamDispatchedAt),
            istTime(r.prasadamDeliveredAt),
            istTime(r.createdAt),
            r.prasadamNotes || "",
            r.receiptNumber || "",
            r.razorpayPaymentId || r.razorpayOrderId || "",
          ].map(csvEscape).join(",")
        ),
      ].join("\n");

      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      // toISOString() is always UTC, so the date stamped on the downloaded
      // file used to disagree with the IST date the admin downloaded it on,
      // for anything exported before 05:30. en-CA gives YYYY-MM-DD.
      const stamp = new Date().toLocaleDateString("en-CA", { timeZone: IST });
      res.setHeader("Content-Disposition", `attachment; filename="prasadam-dispatch-${stamp}.csv"`);
      res.status(200).send(csv);
    } catch (err) {
      console.error("donation.exportPrasadamCsv error:", err);
      res.status(500).json({ success: false, message: "Failed to export prasadam CSV" });
    }
  },
};

module.exports = { donationController };
