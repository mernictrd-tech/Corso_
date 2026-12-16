import { useEffect, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import api from "../services/api";

const CampaignTokenCapture = () => {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token")?.trim() || "";
  const lastTrackedTokenRef = useRef("");

  useEffect(() => {
    if (!token) return;

    sessionStorage.setItem("campaign_token", token);

    if (lastTrackedTokenRef.current === token) return;
    lastTrackedTokenRef.current = token;

    api.post("/campaign/email-click", { token }).catch((error) => {
      console.error(
        "Email campaign click tracking failed:",
        error.response?.data?.message || error.message,
      );
    });
  }, [token]);

  return null;
};

export default CampaignTokenCapture;
