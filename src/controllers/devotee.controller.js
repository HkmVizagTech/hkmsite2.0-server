const { donationModel } = require("../models/donation.model");
const { templeDevoteeModel } = require("../models/templeDevotee.model");
const { resolveEnrolledBy } = require("../services/dcc.service");

const devoteeController = {
  // ADMIN - real devotee list, aggregated from completed donations
  // (there is no separate "devotee" collection; a devotee IS a donor).
  // Each donor also carries the temple devotee whose DCC id was sent as "enrolledBy" with their latest donation
  // (devoteeId / devoteeCode / devoteeName), so the admin sees whose donor this is.
  list: async (req, res) => {
    try {
      const { q, status, devotee, page = 1, limit = 50 } = req.query;

      const pipeline = [
        { $match: { status: "completed" } },
        // oldest first, so $last below is the donor's latest donation
        { $sort: { createdAt: 1 } },
        // The DCC id this donation was (or will be) sent under: what was sent, else the one saved on the donation.
        { $addFields: { _enr: { $ifNull: ["$dccPayload.enrolledBy", "$dccEnrolledById"] } } },
        {
          $group: {
            _id: { $ifNull: ["$donorEmail", "$donorMobile"] },
            name: { $last: "$donorName" },
            email: { $last: "$donorEmail" },
            phone: { $last: "$donorMobile" },
            city: { $last: "$prasadamAddress.city" },
            donations: { $sum: 1 },
            totalAmount: { $sum: "$amount" },
            firstDonation: { $min: "$date" },
            lastDonation: { $max: "$date" },
            lastEnr: { $last: "$_enr" },
            lastPage: { $last: "$sourcePage" },
            lastPreacher: { $last: "$preacherCode" },
          },
        },
        {
          $addFields: {
            status: {
              $switch: {
                branches: [
                  { case: { $gte: ["$totalAmount", 100000] }, then: "patron" },
                  {
                    case: {
                      $gte: [
                        "$firstDonation",
                        new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
                      ],
                    },
                    then: "new",
                  },
                ],
                default: "active",
              },
            },
          },
        },
        { $sort: { totalAmount: -1 } },
      ];

      if (status && status !== "all") {
        pipeline.push({ $match: { status } });
      }

      const [rows, templeDevotees] = await Promise.all([
        donationModel.aggregate(pipeline),
        templeDevoteeModel.find({}).select("name code dccEnrolledById").lean(),
      ]);
      const byDccId = new Map(templeDevotees.filter((t) => t.dccEnrolledById != null).map((t) => [Number(t.dccEnrolledById), t]));

      // Whose donor each one is: the temple devotee behind the DCC enrolledBy id of their latest donation.
      let allResults = rows.map(({ lastEnr, lastPage, lastPreacher, ...d }) => {
        const id = lastEnr != null && Number.isFinite(Number(lastEnr)) ? Number(lastEnr) : resolveEnrolledBy({ sourcePage: lastPage });
        const t = byDccId.get(id);
        return { ...d, devoteeId: id, devoteeCode: (t && t.code) || (lastPreacher ? String(lastPreacher).toUpperCase() : ""), devoteeName: (t && t.name) || "" };
      });

      // For the "All devotees" filter: each devotee code (or id) with how many donors it covers.
      const tally = new Map();
      for (const d of allResults) {
        const key = d.devoteeCode || `#${d.devoteeId}`;
        const cur = tally.get(key) || { key, code: d.devoteeCode, id: d.devoteeId, name: d.devoteeName, donors: 0 };
        cur.donors += 1;
        tally.set(key, cur);
      }
      const devoteeFilters = [...tally.values()].sort((a, b) => b.donors - a.donors);

      if (devotee && devotee !== "all") {
        allResults = allResults.filter((d) => (d.devoteeCode || `#${d.devoteeId}`) === devotee);
      }
      if (q) {
        const needle = String(q).trim().toLowerCase();
        allResults = allResults.filter((d) =>
          [d.name, d.email, d.phone, d.devoteeCode, d.devoteeName].some((v) => String(v || "").toLowerCase().includes(needle))
        );
      }

      // Totals for everything the filters match (not just the rows on this page).
      const summary = allResults.reduce(
        (t, d) => ({
          donors: t.donors + 1,
          amount: t.amount + (d.totalAmount || 0),
          donations: t.donations + (d.donations || 0),
          patrons: t.patrons + (d.status === "patron" ? 1 : 0),
          newDonors: t.newDonors + (d.status === "new" ? 1 : 0),
        }),
        { donors: 0, amount: 0, donations: 0, patrons: 0, newDonors: 0 }
      );

      const pageNum = Math.max(1, parseInt(page, 10) || 1);
      const lim = Math.min(200, Math.max(1, parseInt(limit, 10) || 50));
      const start = (pageNum - 1) * lim;
      const devotees = allResults.slice(start, start + lim);

      res.status(200).json({
        devotees,
        devoteeFilters,
        summary,
        total: allResults.length,
        page: pageNum,
        totalPages: Math.ceil(allResults.length / lim),
      });
    } catch (err) {
      console.error("Devotees list error:", err);
      res.status(500).json({ message: "Server error", error: err.message });
    }
  },
};

module.exports = { devoteeController };
