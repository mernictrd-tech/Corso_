const express = require("express");
const { trackEmailClickController } = require("../controllers/campaign.controller");

const router = express.Router();

router.post("/email-click", trackEmailClickController);

module.exports = router;
