// src/controllers/donationAdmin.controller.js
//
// Analytics/admin API for the standalone /donations page specifically —
// scoped to donations where sourcePage === 'donations' (or legacy records
// with type: 'Donation'), separate from the main site's seva donations.
// Adapted from subhojanam-server's admin.controller.js (the proven
// annadan.harekrishnavizag.org admin dashboard pattern), trimmed to what
// this simpler one-time-donation page actually needs.

const fs = require("fs");
const { donationModel } = require("../models/donation.model");
const { englishNameOf } = require("../utils/toEnglish");
const { uploadToR2 } = require("../utils/r2");
const { createRazorpayInstance } = require("./payment.controller");
const { completeDonation } = require("../services/paymentCompletion.service");
const { IST, istDayStart, istDayEnd } = require("../config/timezone");
const prasadamService = require("../services/prasadam.service");

// Every query here is scoped to the /donations page's own donations only —
// never mixes in seva-page or campaign donations from the rest of the site.
// Matches "donations" exactly or "donations/<anything>" (covers any future
// page built under this path, e.g. donations/janmashtami2, automatically)
// plus two legacy exact-match fallbacks for older data shapes that predate
// this pattern ("/donations" with a leading slash, and type:"Donation").
const DONATIONS_DOMAIN_PATTERN = /^donations(\/|$)/;
const DONATIONS_PAGE_FILTER = {
  $or: [{ sourcePage: DONATIONS_DOMAIN_PATTERN }, { sourcePage: "/donations" }, { type: "Donation" }],
};

const SUCCESS_STATUSES = ["completed"];

// UTM reports read a donation's credited campaign (utmCredit) ahead of its own utm: a donation paid through a
// caller's link after a campaign link failed counts for the campaign. `field` is campaign | source | medium.
const utmFieldMatch = (field, value, emptyWord) => {
  const empty = value === emptyWord;
  const credited = { [`utmCredit.${field}`]: value };
  return empty
    ? { $and: [{ "utmCredit.source": { $in: [null, ""] } }, { [`utm.${field}`]: { $in: [null, ""] } }] }
    : { $or: [credited, { $and: [{ "utmCredit.source": { $in: [null, ""] } }, { [`utm.${field}`]: value }] }] };
};
const effUtm = (field) => ({
  $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$utmCredit.source", ""] } }, 0] }, { $ifNull: [`$utmCredit.${field}`, ""] }, { $ifNull: [`$utm.${field}`, ""] }],
});


// Builds a { createdAt: {...} } match clause from optional YYYY-MM-DD
// startDate/endDate query params, interpreted as IST calendar days.
// endDate is inclusive through 23:59:59.999 IST.
//
// This used to do `new Date(startDate)` on the bare string. ECMA-262
// specifies a date-only string as UTC midnight regardless of process.env.TZ,
// so "startDate=2026-10-01" meant 05:30 IST and quietly dropped every
// donation taken in the first five and a half hours of the selected day.
function buildDateRangeMatch(startDate, endDate) {
  if (!startDate && !endDate) return {};
  const createdAt = {};
  if (startDate) {
    const d = istDayStart(startDate);
    if (d) createdAt.$gte = d;
  }
  if (endDate) {
    const d = istDayEnd(endDate);
    if (d) createdAt.$lte = d;
  }
  return Object.keys(createdAt).length ? { createdAt } : {};
}

const donationAdminController = {
  // GET /donations-admin/dashboard-stats
  getDashboardStats: async (req, res) => {
    try {
      const now = new Date();
      const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
      const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);
      const endOfLastMonth = new Date(now.getFullYear(), now.getMonth(), 0, 23, 59, 59, 999);

      const baseMatch = { ...DONATIONS_PAGE_FILTER, status: { $in: SUCCESS_STATUSES } };

      const needsAttentionFilter = {
        $and: [
          DONATIONS_PAGE_FILTER,
          { status: "completed" },
          { $or: [
            { dccSyncStatus: "failed" },
            { whatsappReceiptSentAt: { $exists: false } },
            { whatsappReceiptSentAt: null },
          ]},
        ],
      };

      const [totalAgg, lastMonthAgg, thisMonthAgg, todayAgg, donorEmails, needsAttentionCount] = await Promise.all([
        donationModel.aggregate([
          { $match: baseMatch },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        donationModel.aggregate([
          { $match: { ...baseMatch, createdAt: { $gte: startOfLastMonth, $lte: endOfLastMonth } } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        donationModel.aggregate([
          { $match: { ...baseMatch, createdAt: { $gte: startOfMonth } } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        donationModel.aggregate([
          { $match: { ...baseMatch, createdAt: { $gte: startOfToday } } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ]),
        donationModel.distinct("donorEmail", baseMatch),
        donationModel.countDocuments(needsAttentionFilter),
      ]);

      const total = totalAgg[0]?.total || 0;
      const lastMonthTotal = lastMonthAgg[0]?.total || 0;
      const thisMonthTotal = thisMonthAgg[0]?.total || 0;
      const todayTotal = todayAgg[0]?.total || 0;

      const pctChange = (curr, prev) => {
        if (!prev) return null; // no prior-period baseline — don't fabricate a %
        return Number((((curr - prev) / prev) * 100).toFixed(1));
      };

      res.status(200).json({
        success: true,
        stats: {
          totalDonations: { value: total, count: totalAgg[0]?.count || 0 },
          totalDonors: { value: donorEmails.filter(Boolean).length },
          thisMonth: { value: thisMonthTotal, changePct: pctChange(thisMonthTotal, lastMonthTotal) },
          today: { value: todayTotal },
          needsAttentionCount,
        },
      });
    } catch (error) {
      console.error("donationAdmin.getDashboardStats error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch dashboard stats" });
    }
  },

  // GET /donations-admin/report?startDate=&endDate=&sourcePage=
  // Full report for the /donations family over a custom date range:
  // per-page split (main /donations vs any sub-page like
  // donations/janmashtami2), a day-by-day series, and a seva breakdown.
  // Unlike GET /donations/report (the main site's report), this one is
  // scoped TO the /donations family rather than excluding it, since that
  // endpoint's EXCLUDE_DONATIONS_PAGE filter would return nothing for
  // this domain.
  getReport: async (req, res) => {
    try {
      const { startDate, endDate, sourcePage } = req.query;
      if (!startDate || !endDate) {
        return res.status(400).json({ success: false, message: "startDate and endDate are required (YYYY-MM-DD)." });
      }
      // IST calendar days — see buildDateRangeMatch above for why a bare
      // YYYY-MM-DD cannot go through `new Date()` directly.
      const start = istDayStart(startDate);
      const end = istDayEnd(endDate);
      if (!start || !end) {
        return res.status(400).json({ success: false, message: "startDate and endDate must be valid dates (YYYY-MM-DD)." });
      }

      const baseMatch = sourcePage
        ? { sourcePage, status: "completed", createdAt: { $gte: start, $lte: end } }
        : { ...DONATIONS_PAGE_FILTER, status: "completed", createdAt: { $gte: start, $lte: end } };

      const [summaryAgg, byPageAgg, dailyAgg, sevaAgg] = await Promise.all([
        donationModel.aggregate([
          { $match: baseMatch },
          { $group: { _id: null, total: { $sum: "$amount" }, count: { $sum: 1 } } },
        ]),
        donationModel.aggregate([
          { $match: baseMatch },
          { $group: { _id: { $ifNull: ["$sourcePage", "unknown"] }, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { amount: -1 } },
        ]),
        donationModel.aggregate([
          { $match: baseMatch },
          // timezone is required: $dateToString runs inside MongoDB, which
          // never sees this process's TZ and would bucket by UTC day.
          { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: IST } }, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { _id: 1 } },
        ]),
        donationModel.aggregate([
          { $match: baseMatch },
          { $group: { _id: { $ifNull: ["$sevaName", { $ifNull: ["$type", "General"] }] }, amount: { $sum: "$amount" }, count: { $sum: 1 } } },
          { $sort: { amount: -1 } },
          { $limit: 30 },
        ]),
      ]);

      res.status(200).json({
        success: true,
        range: { start, end },
        summary: { totalAmount: summaryAgg[0]?.total || 0, count: summaryAgg[0]?.count || 0 },
        byPage: byPageAgg.map((p) => ({ sourcePage: p._id, amount: p.amount, count: p.count })),
        daily: dailyAgg.map((d) => ({ date: d._id, amount: d.amount, count: d.count })),
        sevaBreakdown: sevaAgg.map((s) => ({ name: s._id, amount: s.amount, count: s.count })),
      });
    } catch (error) {
      console.error("donationAdmin.getReport error:", error);
      res.status(500).json({ success: false, message: "Failed to generate report" });
    }
  },

  // GET /donations-admin/transactions?page=&limit=&search=&status=&startDate=&endDate=&campaign=&source=&medium=&sourcePage=
  getAllTransactions: async (req, res) => {
    try {
      const {
        page = 1, limit = 20, search = "", status = "all",
        startDate, endDate, campaign, source, medium, sourcePage,
      } = req.query;

      const query = { ...DONATIONS_PAGE_FILTER };

      // Optional narrowing within the /donations family — e.g.
      // sourcePage=donations for just the main page's own transactions,
      // or sourcePage=donations/janmashtami2 for just that page's,
      // instead of the combined family-wide total.
      if (sourcePage) {
        delete query.$or;
        query.sourcePage = sourcePage;
      }

      if (status === "needs_attention") {
        query.status = "completed";
        query.$and = [
          { $or: query.$or || [{ sourcePage: query.sourcePage }] },
          { $or: [
            { dccSyncStatus: "failed" },
            { whatsappReceiptSentAt: { $exists: false } },
            { whatsappReceiptSentAt: null },
          ]},
        ];
        delete query.$or;
      } else if (status !== "all") {
        const statuses = String(status).split(",").map((s) => s.trim()).filter(Boolean);
        query.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
      }

      if (search) {
        const searchOr = {
          $or: [
            { donorName: { $regex: search, $options: "i" } },
            { donorEmail: { $regex: search, $options: "i" } },
            { donorMobile: { $regex: search, $options: "i" } },
            { razorpayPaymentId: { $regex: search, $options: "i" } },
          ],
        };
        if (query.$and) {
          query.$and.push(searchOr);
        } else {
          query.$and = [{ $or: query.$or }, searchOr];
          delete query.$or;
        }
      }

      // Same IST calendar-day semantics as every other range filter here.
      Object.assign(query, buildDateRangeMatch(startDate, endDate));

      {
        const utmAnd = [];
        if (campaign) utmAnd.push(utmFieldMatch("campaign", campaign, "direct"));
        if (source) utmAnd.push(utmFieldMatch("source", source, "direct"));
        if (medium) utmAnd.push(utmFieldMatch("medium", medium, "none"));
        if (utmAnd.length) query.$and = [...(query.$and || []), ...utmAnd];
      }

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const limitNum = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
      const skip = (pageNum - 1) * limitNum;

      const [transactions, totalCount, amountAgg] = await Promise.all([
        donationModel.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum).lean(),
        donationModel.countDocuments(query),
        donationModel.aggregate([{ $match: query }, { $group: { _id: null, total: { $sum: "$amount" } } }]),
      ]);

      res.status(200).json({
        success: true,
        transactions: transactions.map((txn) => ({
          _id: txn._id.toString(),
          id: txn.razorpayPaymentId || `TXN${txn._id.toString().slice(-6).toUpperCase()}`,
          serialNo: txn.serialNo,
          donorName: txn.donorName,
          donorNameEnglish: englishNameOf(txn.donorName),
          donorEmail: txn.donorEmail,
          donorMobile: txn.donorMobile,
          amount: txn.amount,
          date: txn.createdAt,
          status: txn.status,
          sevaName: txn.sevaName || txn.type,
          message: txn.message,
          panNumber: txn.panNumber,
          certificate: txn.certificate,
          wantPrasadam: txn.wantPrasadam,
          prasadamAddress: txn.prasadamAddress,
          prasadamStatus: txn.prasadamStatus,
          prasadamCourier: txn.prasadamCourier,
          prasadamTrackingNumber: txn.prasadamTrackingNumber,
          prasadamDispatchedAt: txn.prasadamDispatchedAt,
          prasadamDeliveredAt: txn.prasadamDeliveredAt,
          receiptNumber: txn.receiptNumber,
          dccSyncStatus: txn.dccSyncStatus,
          razorpayPaymentId: txn.razorpayPaymentId,
          razorpayOrderId: txn.razorpayOrderId,
          utm: txn.utm,
          whatsappReceiptSentAt: txn.whatsappReceiptSentAt,
          whatsappReceiptError: txn.whatsappReceiptError,
        })),
        pagination: {
          currentPage: pageNum,
          totalPages: Math.ceil(totalCount / limitNum),
          totalTransactions: totalCount,
          totalAmount: amountAgg[0]?.total || 0,
          limit: limitNum,
        },
      });
    } catch (error) {
      console.error("donationAdmin.getAllTransactions error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch transactions" });
    }
  },

  // GET /donations-admin/transactions/:id
  getTransactionById: async (req, res) => {
    try {
      const { id } = req.params;
      if (!id || !id.match(/^[0-9a-fA-F]{24}$/)) {
        return res.status(400).json({ success: false, message: "Invalid transaction ID" });
      }
      const txn = await donationModel.findOne({ _id: id, ...DONATIONS_PAGE_FILTER }).lean();
      if (!txn) return res.status(404).json({ success: false, message: "Transaction not found" });
      res.status(200).json({ success: true, transaction: txn });
    } catch (error) {
      console.error("donationAdmin.getTransactionById error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch transaction" });
    }
  },

  // ── DCC receipts for /donations page donations (same tab as the main
  // admin's Donations → DCC receipts, limited to this page's donations;
  // logic in services/dccSweep.service.js) ──

  // GET /donations-admin/dcc-status?includeOld=true
  dccStatus: async (req, res) => {
    try {
      const { dccReceiptStatus, isSweepRunning } = require("../services/dccSweep.service");
      const { isDccConfigured } = require("../services/dcc.service");
      const status = await dccReceiptStatus({ includeOld: req.query.includeOld === "true", scope: DONATIONS_PAGE_FILTER });
      res.status(200).json({ success: true, configured: isDccConfigured(), running: isSweepRunning(), ...status });
    } catch (error) {
      console.error("donationAdmin.dccStatus error:", error);
      res.status(500).json({ success: false, message: "Failed to load DCC status" });
    }
  },

  // POST /donations-admin/dcc-push-all — runs in the background
  dccPushAll: async (req, res) => {
    try {
      const { sweepDccReceipts, isSweepRunning } = require("../services/dccSweep.service");
      const { isDccConfigured } = require("../services/dcc.service");
      if (!isDccConfigured()) return res.status(400).json({ success: false, message: "DCC is not configured on this server." });
      if (isSweepRunning()) return res.status(202).json({ success: true, message: "A push is already running." });
      sweepDccReceipts({ limit: 200, ignoreBackoff: true, scope: DONATIONS_PAGE_FILTER })
        .then((s) => console.log(`[dcc-sweep] /donations admin push: pushed ${s.pushed}, ${s.receipts} receipt(s), ${s.whatsappSent} WhatsApp sent, ${s.failed} failing`))
        .catch((e) => console.error("[dcc-sweep] /donations admin push failed:", e && e.message ? e.message : e));
      res.status(202).json({ success: true, message: "Pushing to DCC now." });
    } catch (error) {
      console.error("donationAdmin.dccPushAll error:", error);
      res.status(500).json({ success: false, message: "Could not start the push" });
    }
  },

  // POST /donations-admin/transactions/:id/dcc-push — push one donation to
  // DCC and send the WhatsApp receipt once it has a number.
  dccPushOne: async (req, res) => {
    try {
      const { id } = req.params;
      if (!id || !id.match(/^[0-9a-fA-F]{24}$/)) return res.status(400).json({ success: false, message: "Invalid transaction ID" });
      const txn = await donationModel.findOne({ _id: id, ...DONATIONS_PAGE_FILTER }).select("status").lean();
      if (!txn) return res.status(404).json({ success: false, message: "Transaction not found" });
      if (txn.status !== "completed") return res.status(400).json({ success: false, message: "Only successful donations get a DCC receipt." });
      const { isDccConfigured } = require("../services/dcc.service");
      if (!isDccConfigured()) return res.status(400).json({ success: false, message: "DCC is not configured on this server." });

      const { pushAndSendReceipt, pushResultMessage } = require("../services/dccSweep.service");
      const result = await pushAndSendReceipt(id);
      const message = pushResultMessage(result);
      res.status(result.receiptNumber ? 200 : 502).json({ success: !!result.receiptNumber, message, receiptNumber: result.receiptNumber, whatsapp: result.whatsapp });
    } catch (error) {
      console.error("donationAdmin.dccPushOne error:", error);
      res.status(500).json({ success: false, message: "Push to DCC failed" });
    }
  },

  // PUT /donations-admin/transactions/:id/receipt-number { receiptNumber }
  // — receipt number looked up in DCC by hand; sends the WhatsApp receipt.
  setReceiptNumber: async (req, res) => {
    try {
      const { id } = req.params;
      const clean = String((req.body && req.body.receiptNumber) || "").trim();
      if (!id || !id.match(/^[0-9a-fA-F]{24}$/)) return res.status(400).json({ success: false, message: "Invalid transaction ID" });
      if (!clean) return res.status(400).json({ success: false, message: "receiptNumber is required." });
      const txn = await donationModel.findOne({ _id: id, ...DONATIONS_PAGE_FILTER }).select("_id").lean();
      if (!txn) return res.status(404).json({ success: false, message: "Transaction not found" });

      const { setReceiptNumberAndSend } = require("../services/dccSweep.service");
      const result = await setReceiptNumberAndSend(id, clean);
      res.status(200).json({ success: true, message: result.message, whatsapp: result.whatsapp });
    } catch (error) {
      console.error("donationAdmin.setReceiptNumber error:", error);
      res.status(500).json({ success: false, message: "Could not save the receipt number" });
    }
  },

  // GET /donations-admin/utm-stats — aggregated campaign/source/medium metrics
  getUtmStats: async (req, res) => {
    try {
      const { startDate, endDate } = req.query;
      const dateMatch = buildDateRangeMatch(startDate, endDate);
      const stats = await donationModel.aggregate([
        { $match: { ...DONATIONS_PAGE_FILTER, status: { $in: SUCCESS_STATUSES }, ...dateMatch } },
        {
          $group: {
            _id: {
              campaign: effUtm("campaign"),
              source: effUtm("source"),
              medium: effUtm("medium"),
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
      res.status(200).json({ success: true, stats });
    } catch (error) {
      console.error("donationAdmin.getUtmStats error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch UTM stats" });
    }
  },

  // GET /donations-admin/utm-transactions?campaign=&source=&medium=&startDate=&endDate=
  // — the "View" drill-down: real transaction list for one specific campaign row.
  getUtmTransactions: async (req, res) => {
    try {
      const { campaign, source, medium, startDate, endDate } = req.query;
      const match = { ...DONATIONS_PAGE_FILTER, status: { $in: SUCCESS_STATUSES }, ...buildDateRangeMatch(startDate, endDate) };
      const utmAnd = [];
      if (campaign) utmAnd.push(utmFieldMatch("campaign", campaign, "direct"));
      if (source) utmAnd.push(utmFieldMatch("source", source, "direct"));
      if (medium) utmAnd.push(utmFieldMatch("medium", medium, "none"));
      if (utmAnd.length) match.$and = utmAnd;

      const transactions = await donationModel
        .find(match)
        .sort({ createdAt: -1 })
        .limit(200)
        .select("donorName donorEmail donorMobile amount status createdAt utm utmCredit receiptNumber razorpayPaymentId")
        .lean();

      res.status(200).json({ success: true, count: transactions.length, transactions });
    } catch (error) {
      console.error("donationAdmin.getUtmTransactions error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch UTM transactions" });
    }
  },
  // GET /donations-admin/export?startDate=&endDate=&status= — CSV download
  exportTransactions: async (req, res) => {
    try {
      const { startDate, endDate, status = "all" } = req.query;
      const query = { ...DONATIONS_PAGE_FILTER };

      if (status !== "all") {
        const statuses = String(status).split(",").map((s) => s.trim()).filter(Boolean);
        query.status = statuses.length === 1 ? statuses[0] : { $in: statuses };
      }
      // Same IST calendar-day semantics as every other range filter here.
      Object.assign(query, buildDateRangeMatch(startDate, endDate));

      const transactions = await donationModel.find(query).sort({ createdAt: -1 }).lean();

      const headers = [
        "S.No", "Transaction ID", "Donor Name", "Email", "Mobile", "Date", "Amount", "Status",
        "Seva", "Occasion / Note", "80G Certificate", "PAN Number",
        "Mahaprasadam Requested", "Prasadam Address", "Pin Code",
        "Receipt Number", "DCC Sync Status", "WhatsApp Receipt Sent", "WhatsApp Error",
        "Campaign", "UTM Source", "UTM Medium", "UTM Content", "UTM Term",
        "Razorpay Order ID", "Razorpay Payment ID",
      ];

      const csvEscape = (val) => {
        const str = val === null || val === undefined ? "" : String(val);
        return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };

      const formatAddress = (addr) => {
        if (!addr) return "";
        return [addr.doorNo, addr.house, addr.street, addr.area, addr.city, addr.state, addr.pincode, addr.country]
          .filter(Boolean)
          .join(", ");
      };

      const rows = transactions.map((txn) => [
        txn.serialNo ?? "",
        txn.razorpayPaymentId || `TXN${txn._id.toString().slice(-6).toUpperCase()}`,
        txn.donorName || "",
        txn.donorEmail || "",
        txn.donorMobile || "",
        txn.createdAt ? new Date(txn.createdAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "",
        txn.amount,
        txn.status,
        txn.sevaName || txn.type || "",
        txn.message || "",
        txn.certificate ? "Yes" : "No",
        txn.panNumber || "",
        txn.wantPrasadam ? "Yes" : "No",
        formatAddress(txn.prasadamAddress),
        txn.prasadamAddress?.pincode || "",
        txn.receiptNumber || "",
        txn.dccSyncStatus || "",
        txn.whatsappReceiptSentAt ? new Date(txn.whatsappReceiptSentAt).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) : "",
        txn.whatsappReceiptError || "",
        txn.utm?.campaign || "",
        txn.utm?.source || "",
        txn.utm?.medium || "",
        txn.utm?.content || "",
        txn.utm?.term || "",
        txn.razorpayOrderId || "",
        txn.razorpayPaymentId || "",
      ]);

      const csv = [headers.join(","), ...rows.map((row) => row.map(csvEscape).join(","))].join("\n");

      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="donations-transactions-${Date.now()}.csv"`);
      res.status(200).send(csv);
    } catch (error) {
      console.error("donationAdmin.exportTransactions error:", error);
      res.status(500).json({ success: false, message: "Failed to export transactions" });
    }
  },
  // POST /donations-admin/upload-image — for the Page Content tab's image
  // fields (hero banner, seva cards, etc). Uses R2 like the rest of the
  // site instead of the old client-side unsigned Cloudinary upload, which
  // depended on NEXT_PUBLIC_CLOUDINARY_* env vars that may not even be set.
  uploadImage: async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ message: "No file uploaded" });
      const result = await uploadToR2(req.file.path, "donations-page");
      fs.unlink(req.file.path, () => {});
      res.status(200).json({ secure_url: result.secure_url });
    } catch (error) {
      console.error("donationAdmin.uploadImage error:", error);
      res.status(500).json({ message: error.message || "Image upload failed" });
    }
  },

  // POST /donations-admin/reconcile-pending — checks every pending
  // /donations-page transaction against Razorpay's real payment records
  // (never guesses) and properly completes any that were actually
  // captured, same pipeline as a normal successful checkout (DCC +
  // WhatsApp). Streams a small delay between Razorpay calls to stay well
  // within rate limits over what can be a large batch.
  // TEMPORARY diagnostic — checks whether Razorpay recognizes an order ID
  // at all (not just whether it has payments), to distinguish "genuinely
  // abandoned checkout" from "wrong Razorpay credentials/account mismatch".
  diagnoseOrder: async (req, res) => {
    try {
      const { orderId, account } = req.query;
      const created = createRazorpayInstance(account || "donations");
      if (!created) return res.status(500).json({ message: `No Razorpay credentials configured for account "${account || "donations"}"` });
      try {
        const order = await created.instance.orders.fetch(orderId);
        const payments = await created.instance.orders.fetchPayments(orderId);
        return res.status(200).json({ keyIdPrefix: created.account.key_id?.slice(0, 8), order, payments: payments.items });
      } catch (err) {
        return res.status(200).json({
          keyIdPrefix: created.account.key_id?.slice(0, 8),
          orderFetchError: err.error || err.message || String(err),
        });
      }
    } catch (error) {
      res.status(500).json({ message: error.message });
    }
  },

  // POST /donations-admin/manual-complete — for donations from before an
  // API key rotation, where Razorpay's dashboard (login-based) still shows
  // the truth but our API can no longer look the order up with the new
  // keys. Admin manually confirms a real payment ID found in the
  // dashboard, and this runs it through the exact same completion
  // pipeline (DCC + WhatsApp) as a normal successful checkout — no
  // Razorpay API call needed, since the admin has already verified it.
  manualComplete: async (req, res) => {
    try {
      const { donationId, razorpayPaymentId } = req.body;
      if (!donationId || !razorpayPaymentId) {
        return res.status(400).json({ message: "donationId and razorpayPaymentId are required." });
      }
      const donation = await donationModel.findById(donationId);
      if (!donation) return res.status(404).json({ message: "Donation not found" });
      if (donation.status === "completed") {
        return res.status(200).json({ message: "Already marked completed.", receiptNumber: donation.receiptNumber });
      }
      const completed = await completeDonation({ orderId: donation.razorpayOrderId, paymentId: razorpayPaymentId });
      res.status(200).json({
        message: `Marked completed using the payment ID you confirmed in the Razorpay dashboard. DCC/WhatsApp pipeline triggered.`,
        donation: completed,
      });
    } catch (error) {
      console.error("donationAdmin.manualComplete error:", error);
      res.status(500).json({ message: error.message || "Manual complete failed" });
    }
  },

  reconcilePending: async (req, res) => {
    try {
      const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 25));

      // When the Razorpay keys change again, everything marked "checked"
      // under the OLD keys needs a fresh look under the NEW ones --
      // resetChecked=true clears that marker for all still-pending
      // donations-page transactions before this batch runs.
      if (req.query.resetChecked === "true") {
        await donationModel.updateMany(
          { ...DONATIONS_PAGE_FILTER, status: "pending" },
          { $set: { lastReconcileCheckAt: null } }
        );
      }

      const pending = await donationModel
        .find({
          ...DONATIONS_PAGE_FILTER,
          status: "pending",
          razorpayOrderId: { $exists: true, $ne: null },
          lastReconcileCheckAt: null, // skip anything already checked and confirmed not-captured
        })
        .sort({ createdAt: 1 }) // oldest first — works through the backlog systematically
        .limit(limit)
        .select("_id donorName amount razorpayOrderId paymentAccount createdAt")
        .lean();

      const results = { total: pending.length, completed: [], stillPending: [], noRazorpayRecord: [], errors: [] };

      for (const donation of pending) {
        try {
          const created = createRazorpayInstance(donation.paymentAccount || "donations");
          if (!created) {
            results.errors.push({ id: donation._id, reason: "Razorpay not configured for this account" });
            continue;
          }

          const payments = await created.instance.orders.fetchPayments(donation.razorpayOrderId);
          const captured = (payments.items || []).find((p) => p.status === "captured");

          if (captured) {
            await completeDonation({ orderId: donation.razorpayOrderId, paymentId: captured.id });
            results.completed.push({ id: donation._id, donorName: donation.donorName, amount: donation.amount, createdAt: donation.createdAt, razorpayPaymentId: captured.id });
          } else if ((payments.items || []).length === 0) {
            await donationModel.findByIdAndUpdate(donation._id, { lastReconcileCheckAt: new Date() });
            results.noRazorpayRecord.push({ id: donation._id, donorName: donation.donorName, amount: donation.amount, createdAt: donation.createdAt });
          } else {
            await donationModel.findByIdAndUpdate(donation._id, { lastReconcileCheckAt: new Date() });
            results.stillPending.push({ id: donation._id, donorName: donation.donorName, amount: donation.amount, createdAt: donation.createdAt, statuses: payments.items.map((p) => p.status) });
          }
        } catch (err) {
          results.errors.push({ id: donation._id, reason: err.message });
        }
        await new Promise((resolve) => setTimeout(resolve, 150)); // stay well within Razorpay's rate limits
      }

      res.status(200).json({
        success: true,
        summary: {
          totalChecked: results.total,
          completedCount: results.completed.length,
          completedAmount: results.completed.reduce((s, d) => s + (d.amount || 0), 0),
          genuinelyAbandoned: results.noRazorpayRecord.length,
          stillPendingWithAttempt: results.stillPending.length,
          errors: results.errors.length,
        },
        results,
      });
    } catch (error) {
      console.error("donationAdmin.reconcilePending error:", error);
      res.status(500).json({ success: false, message: error.message || "Reconcile failed" });
    }
  },

  // ─── Maha Prasadam dispatch tracking (this page's donations only) ─────
  // Every record is tracked per DONATION, never per donor/mobile — see
  // prasadam.service.js. The scope is always DONATIONS_PAGE_FILTER, so this
  // panel can neither list nor modify a main-site donation.

  // GET /donations-admin/prasadam-requests?status=&q=&seva=&sourcePage=&from=&to=&page=&limit=
  listPrasadamRequests: async (req, res) => {
    try {
      const out = await prasadamService.listRequests({
        scope: DONATIONS_PAGE_FILTER,
        dateMatch: buildDateRangeMatch(req.query.from, req.query.to),
        query: req.query,
      });
      res.status(200).json(out);
    } catch (error) {
      console.error("donationAdmin.listPrasadamRequests error:", error);
      res.status(500).json({ success: false, message: "Failed to fetch prasadam requests" });
    }
  },

  // PUT /donations-admin/transactions/:id/prasadam-status
  updatePrasadamStatus: async (req, res) => {
    try {
      const { id } = req.params;
      if (!id || !id.match(/^[0-9a-fA-F]{24}$/)) {
        return res.status(400).json({ success: false, message: "Invalid transaction ID" });
      }
      const status = req.body && req.body.prasadamStatus;
      if (!prasadamService.PRASADAM_STATUSES.includes(status)) {
        return res.status(400).json({ success: false, message: "prasadamStatus must be one of: pending, dispatched, delivered, cancelled" });
      }

      // Scope check: a donation outside the /donations family is "not found"
      // here, exactly like the other write endpoints in this controller.
      const donation = await donationModel.findOne({ _id: id, ...DONATIONS_PAGE_FILTER });
      if (!donation) return res.status(404).json({ success: false, message: "Transaction not found" });
      if (!donation.wantPrasadam) {
        return res.status(400).json({ success: false, message: "This donation has no Maha Prasadam request to track." });
      }
      if (donation.status !== "completed") {
        return res.status(400).json({ success: false, message: "Prasadam is only sent for completed donations." });
      }

      prasadamService.applyStatusUpdate(donation, req.body);
      await donation.save();
      res.status(200).json({ success: true, message: `Prasadam request marked ${status}`, donation });
    } catch (error) {
      console.error("donationAdmin.updatePrasadamStatus error:", error);
      res.status(500).json({ success: false, message: "Failed to update prasadam status" });
    }
  },

  // GET /donations-admin/prasadam-export — CSV for the courier run
  exportPrasadamCsv: async (req, res) => {
    try {
      const csv = await prasadamService.buildCsv({
        scope: DONATIONS_PAGE_FILTER,
        dateMatch: buildDateRangeMatch(req.query.from, req.query.to),
        query: req.query,
      });
      const stamp = new Date().toLocaleDateString("en-CA", { timeZone: IST });
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="donations-prasadam-dispatch-${stamp}.csv"`);
      res.status(200).send(csv);
    } catch (error) {
      console.error("donationAdmin.exportPrasadamCsv error:", error);
      res.status(500).json({ success: false, message: "Failed to export prasadam CSV" });
    }
  },
};

module.exports = { donationAdminController };
