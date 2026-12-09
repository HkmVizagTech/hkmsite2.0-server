const express = require("express");
const { utmLinkController: c } = require("../controllers/utmLink.controller");
const { authMiddleware, donationsAdminMiddleware } = require("../middlewares/auth.middleware");

// Saved UTM links, managed from the UTM Builder (full admins and the donations admin role).
const utmLinkRouter = express.Router();
utmLinkRouter.get("/", authMiddleware, donationsAdminMiddleware, c.list);
utmLinkRouter.post("/", authMiddleware, donationsAdminMiddleware, c.create);
utmLinkRouter.delete("/:id", authMiddleware, donationsAdminMiddleware, c.remove);

module.exports = { utmLinkRouter };
