const mongoose = require("mongoose");

// Every UTM link made in Admin → Donations → Reports → UTM Builder (and /donations/admin → UTM Builder), saved when
// it is copied or turned into a short link, so the team can see every link that is out there, not only the ones
// that already brought a donation. One record per link per admin: making the same link again there only refreshes it.
// `path` is the site-relative page plus its query string, e.g. /brickseva?utm_source=facebook&utm_campaign=x.
const utmLinkSchema = new mongoose.Schema(
  {
    path: { type: String, required: true, trim: true, maxlength: 2000 },
    page: { type: String, trim: true, default: "", maxlength: 300 },
    source: { type: String, trim: true, default: "", maxlength: 200 },
    medium: { type: String, trim: true, default: "", maxlength: 200 },
    campaign: { type: String, trim: true, default: "", maxlength: 200 },
    content: { type: String, trim: true, default: "", maxlength: 200 },
    term: { type: String, trim: true, default: "", maxlength: 200 },
    shortCode: { type: String, trim: true, lowercase: true, default: "", maxlength: 40 },
    // Which admin made it, so the two never mix: "site" = /admin/donations, "donations-page" = /donations/admin.
    // Older records have none and are placed by their page (see utmLink.controller.js).
    admin: { type: String, enum: ["site", "donations-page"] },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    createdByName: { type: String, trim: true, default: "", maxlength: 120 },
  },
  { timestamps: true, versionKey: false, collection: "utm_links" }
);

// One record per link per admin.
utmLinkSchema.index({ path: 1, admin: 1 }, { unique: true });

const utmLinkModel = mongoose.model("UtmLink", utmLinkSchema);

// The first version kept one record per link for both admins together (a unique index on path alone). That index
// would now stop the second admin from saving the same link, so it is removed once the database is connected.
const dropOldIndex = () => utmLinkModel.collection.dropIndex("path_1").catch(() => {});
if (mongoose.connection.readyState === 1) dropOldIndex();
else mongoose.connection.once("open", dropOldIndex);
module.exports = { utmLinkModel };
