const express = require("express");
const { importantDateController } = require("../controllers/importantDate.controller");
const { authMiddleware, marketingMiddleware } = require("../middlewares/auth.middleware");

const router = express.Router();

router.get("/", importantDateController.list);
router.get("/:id", importantDateController.get);

router.post("/", authMiddleware, marketingMiddleware, importantDateController.create);
router.put("/:id", authMiddleware, marketingMiddleware, importantDateController.update);
router.delete("/:id", authMiddleware, marketingMiddleware, importantDateController.delete);

module.exports = { importantDateRouter: router };
