const express = require("express");
const { utmLinkController: c } = require("../controllers/utmLink.controller");
const { authMiddleware, utmBuilderMiddleware } = require("../middlewares/auth.middleware");

// Saved UTM links, managed from the UTM Builder (full admins, the donations admin and marketing roles).
const utmLinkRouter = express.Router();
utmLinkRouter.get("/", authMiddleware, utmBuilderMiddleware, c.list);
utmLinkRouter.post("/", authMiddleware, utmBuilderMiddleware, c.create);
utmLinkRouter.delete("/:id", authMiddleware, utmBuilderMiddleware, c.remove);

module.exports = { utmLinkRouter };
