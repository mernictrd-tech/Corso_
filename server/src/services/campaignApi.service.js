const axios = require("axios");

const PROGRAM_STATUS_API_URL =
  process.env.CAMPAIGN_PROGRAM_STATUS_API_URL ||
  "https://ictrd.in/emailapi/program-status";

const trackEmailClick = (token) =>
  axios.get(PROGRAM_STATUS_API_URL, {
    params: {
      token,
      source: "email",
    },
    timeout: 10000,
  });

const updateProgramStatus = ({ token, program, status }) =>
  axios.get(PROGRAM_STATUS_API_URL, {
    params: {
      token,
      program,
      status,
    },
    timeout: 10000,
  });

module.exports = { trackEmailClick, updateProgramStatus };
