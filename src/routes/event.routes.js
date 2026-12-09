const express = require("express");
const { eventController } = require("../controllers/event.controller");
const { authMiddleware, adminMiddleware, marketingMiddleware } = require("../middlewares/auth.middleware");
const { eventValidationRules } = require("../validators/event.validator");
const { validationResult } = require("express-validator");
const upload = require("../utils/multer");

const eventRouter = express.Router();

const { register, listRegistrations, markAttendance, publicCheckin, verifyRegistrationPayment } = require("../controllers/registration.controller");

eventRouter.get("/", eventController.list);
eventRouter.get("/:id", eventController.get);

eventRouter.post("/:id/register", upload.any(), register);
// Paid events: confirms the Razorpay payment for one registration.
eventRouter.post("/:id/registrations/:regId/verify-payment", express.json(), verifyRegistrationPayment);

eventRouter.post(
	"/",
	authMiddleware,
	marketingMiddleware,
	upload.array("images", 5),
	eventValidationRules,
	(req, res, next) => {
		const errors = validationResult(req);
		if (!errors.isEmpty()) {
			return res.status(400).json({ errors: errors.array() });
		}
		next();
	},
	eventController.create
);
// Update event (allow multipart/form-data and images)
eventRouter.put(
	"/:id",
	authMiddleware,
	marketingMiddleware,
	upload.array("images", 5),
	eventValidationRules,
	(req, res, next) => {
		const errors = validationResult(req);
		if (!errors.isEmpty()) {
			return res.status(400).json({ errors: errors.array() });
		}
		next();
	},
	eventController.update
);
eventRouter.delete("/:id", authMiddleware, marketingMiddleware, eventController.delete);

eventRouter.get("/:id/registrations", authMiddleware, adminMiddleware, listRegistrations);

eventRouter.post(
	"/:id/registrations/:token/attendance",
	authMiddleware,
	adminMiddleware,
	markAttendance
);

eventRouter.post("/:id/checkin/:token", publicCheckin);

module.exports = { eventRouter };
