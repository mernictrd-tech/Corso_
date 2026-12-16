const { trackEmailClick } = require("../services/campaignApi.service");

const trackEmailClickController = async (req, res) => {
  const token =
    typeof req.body?.token === "string" ? req.body.token.trim() : "";

  if (!token) {
    return res.status(400).json({
      success: false,
      message: "Campaign token is required.",
    });
  }

  try {
    await trackEmailClick(token);

    return res.status(200).json({
      success: true,
      message: "Email campaign click tracked.",
    });
  } catch (error) {
    const failureDetail = error.response?.status
      ? `HTTP ${error.response.status}`
      : error.code || "network error";

    console.error(
      "Email campaign click tracking failed:",
      failureDetail,
    );

    return res.status(502).json({
      success: false,
      message: "Email campaign click could not be tracked.",
    });
  }
};

module.exports = { trackEmailClickController };
