const crypto = require("crypto");
const Razorpay = require("razorpay");
const mongoose = require("mongoose");

const Payment = require("../models/payment.model");
const Certificate = require("../models/certificate.model");
const Assessment = require("../models/assessment.model");
const Program = require("../models/program.model");
const userModel = require("../models/user.model");
const axios = require("axios");

const {
  sendCertificateEmail,
} = require("../services/certificateEmail.service");
const {
  saveCertificatePNG,
  generateCertificatePNG,
} = require("../services/certificate.service");
const { sendEmail } = require("../services/ses.service");
const { sendMetaEvent } = require("../services/metaConversionsApi");
const { updateProgramStatus } = require("../services/campaignApi.service");

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

const markCampaignPaymentSuccessful = async (assessment, program) => {
  const token = assessment.campaignToken?.trim();

  if (!token || assessment.campaignPaymentStatus === 1) {
    return;
  }

  const updatedAssessment = await Assessment.findOneAndUpdate(
    {
      _id: assessment._id,
      campaignPaymentStatus: { $ne: 1 },
    },
    {
      $set: { campaignPaymentStatus: 1 },
    },
    { new: true },
  );

  if (!updatedAssessment) {
    return;
  }

  try {
    await updateProgramStatus({
      token,
      program: program.name,
      status: 1,
    });
  } catch (error) {
    const failureDetail = error.response?.status
      ? `HTTP ${error.response.status}`
      : error.code || "network error";

    console.error(
      "Email campaign status=1 update failed:",
      failureDetail,
    );
  }
};

/*
|--------------------------------------------------------------------------
| Create Razorpay Order
|--------------------------------------------------------------------------
*/

const createPaymentOrder = async (req, res) => {
  try {
    const {
      assessmentId,
      programId,
      name,
      email,
      mobile,
      checkoutEventId,
      fbp,
      fbc,
      eventSourceUrl,
    } = req.body;

    // ---------------------------------------------------------
    // Validate input
    // ---------------------------------------------------------

    if (!assessmentId || !programId || !name || !email || !mobile) {
      return res.status(400).json({
        success: false,
        message: "Assessment, program and user details are required.",
      });
    }

    // ---------------------------------------------------------
    // Validate IDs
    // ---------------------------------------------------------

    if (
      !mongoose.Types.ObjectId.isValid(assessmentId) ||
      !mongoose.Types.ObjectId.isValid(programId)
    ) {
      return res.status(400).json({
        success: false,
        message: "Invalid assessment or program ID.",
      });
    }

    // ---------------------------------------------------------
    // Verify passed assessment
    // ---------------------------------------------------------

    const assessment = await Assessment.findOne({
      _id: assessmentId,
      program: programId,
      passed: true,
    });

    if (!assessment) {
      return res.status(403).json({
        success: false,
        message:
          "You must pass the assessment before purchasing the certificate.",
      });
    }

    // ---------------------------------------------------------
    // Verify program
    // ---------------------------------------------------------

    const program = await Program.findById(programId);

    if (!program) {
      return res.status(404).json({
        success: false,
        message: "Program not found.",
      });
    }

    // ---------------------------------------------------------
    // Get certificate price
    // ---------------------------------------------------------

    const certificateFee = Number(program.sellingPrice);

    if (!certificateFee || certificateFee <= 0) {
      return res.status(400).json({
        success: false,
        message: "Invalid certificate fee for this program.",
      });
    }

    // ---------------------------------------------------------
    // Clean customer details
    // ---------------------------------------------------------

    const customerName = name.trim();
    const customerEmail = email.trim().toLowerCase();
    const customerMobile = mobile.trim();

    // ---------------------------------------------------------
    // Save payment record
    // ---------------------------------------------------------

    const payment = await Payment.create({
      program: programId,
      assessment: assessmentId,
      customerName,
      customerEmail,
      customerMobile,
      amount: certificateFee,
      currency: "INR",
      gateway: "easebuzz",
      paymentMethod: "online",
      status: "created",
    });
   
    try {
      await sendMetaEvent({
        eventName: "InitiateCheckout",

        eventId: checkoutEventId,

        eventSourceUrl: eventSourceUrl || "https://skilium.in/",

        userData: {
          client_ip_address: req.ip,
          client_user_agent: req.get("user-agent"),

          ...(fbp ? { fbp } : {}),
          ...(fbc ? { fbc } : {}),
        },

        customData: {
          currency: "INR",
          value: certificateFee,
          content_type: "product",
          content_ids: [String(programId)],
        },
      });
    } catch (metaError) {
      console.error("Meta CAPI InitiateCheckout failed:", metaError.message);
    }

    const tokenPayload = {
      paymentId: payment._id.toString(),
      amount: certificateFee * 100,
      currency: "INR",
      name: customerName,
      email: customerEmail,
      contact: customerMobile,
      exp: Date.now() + 30 * 60 * 1000,
    };

    const bodyB64 = Buffer.from(JSON.stringify(tokenPayload)).toString(
      "base64",
    );
    const sig = crypto
      .createHmac("sha256", process.env.PAY_PARTNER_SHARED_SECRET)
      .update(bodyB64)
      .digest("hex");
    const token = `${bodyB64}.${sig}`;

    const checkoutUrl = `${process.env.PAY_PARTNER_URL}?token=${encodeURIComponent(token)}`;

    return res.status(200).json({
      success: true,
      message: "Payment order created.",
      data: {
        paymentId: payment._id,
        orderId: payment._id,
        amount: certificateFee * 100,
        currency: "INR",
        key: process.env.RAZORPAY_KEY_ID,
        checkoutUrl,
        student: {
          name: customerName,
          email: customerEmail,
          mobile: customerMobile,
        },
        program: { id: program._id, name: program.name },
      },
    });


    // ---------------------------------------------------------
    // Response
    // ---------------------------------------------------------

    return res.status(200).json({
      success: true,
      message: "Payment order created.",

      data: {
        paymentId: payment._id,

        orderId: order.id,

        amount: order.amount,

        currency: order.currency,

        key: process.env.RAZORPAY_KEY_ID,

        student: {
          name: customerName,
          email: customerEmail,
          mobile: customerMobile,
        },

        program: {
          id: program._id,
          name: program.name,
        },
      },
    });
  } catch (error) {
    console.error("Create payment order error:", error);

    return res.status(500).json({
      success: false,
      message: "Unable to create payment order.",
      error: error.message,
    });
  }
};

/*
|--------------------------------------------------------------------------
| Verify Easebuzz Payment
|--------------------------------------------------------------------------
*/

/*
|--------------------------------------------------------------------------
| Partner nom  (Indiaactive / Easebuzz → MERN)
|--------------------------------------------------------------------------
| Called server-to-server by indiaactive.com/easebuzz/success.php
| after Easebuzz hash + transaction status have already been verified.
|--------------------------------------------------------------------------
*/

const handlePartnerCallback = async (req, res) => {
  try {
    // ---------------------------------------------------------
    // 1. Authenticate caller — only Indiaactive may call this
    // ---------------------------------------------------------

    const providedSecret = req.get("X-Partner-Secret");

    if (
      !providedSecret ||
      providedSecret !== process.env.PAY_PARTNER_SHARED_SECRET
    ) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized.",
      });
    }

    const { paymentId, txnid, easebuzz_id, status, amount } = req.body;

    if (!paymentId || !txnid || !easebuzz_id || status !== "success") {
      return res.status(400).json({
        success: false,
        message: "Invalid callback payload.",
      });
    }

    // ---------------------------------------------------------
    // 2. Load payment record
    // ---------------------------------------------------------

    const payment = await Payment.findById(paymentId);

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment record not found.",
      });
    }

    // ---------------------------------------------------------
    // 3. Idempotency — success.php may retry
    // ---------------------------------------------------------

    if (payment.status === "paid") {
      const assessment = await Assessment.findById(payment.assessment);

      if (assessment?.campaignToken && assessment.campaignPaymentStatus !== 1) {
        const program = await Program.findById(payment.program);

        if (program) {
          await markCampaignPaymentSuccessful(assessment, program);
        } else {
          console.error(
            "Campaign status=1 update skipped: program not found for paid payment.",
          );
        }
      }

      const existingCertificate = await Certificate.findOne({
        payment: payment._id,
      });

      return res.status(200).json({
        success: true,
        message: "Payment already processed.",
        redirectUrl: `${process.env.SKILIUM_RETURN_URL}?status=success&paymentId=${payment._id}&certificateId=${existingCertificate?.certificateId || ""}`,
        certificateId: existingCertificate?.certificateId || null,
      });
    }

    // ---------------------------------------------------------
    // 4. Sanity check — amount match (Easebuzz sends in rupees)
    // ---------------------------------------------------------

    if (amount !== undefined && amount !== null) {
      const callbackAmount = Number(amount);

      if (
        !Number.isNaN(callbackAmount) &&
        Math.abs(callbackAmount - payment.amount) > 1
      ) {
        console.error(
          `Amount mismatch: paid ${callbackAmount}, expected ${payment.amount}`,
        );

        return res.status(400).json({
          success: false,
          message: "Amount mismatch.",
        });
      }
    }

    // ---------------------------------------------------------
    // 5. Load assessment + program
    // ---------------------------------------------------------

    const assessment = await Assessment.findById(payment.assessment);

    if (!assessment || !assessment.passed) {
      return res.status(400).json({
        success: false,
        message: "Valid passed assessment not found.",
      });
    }

    const program = await Program.findById(payment.program);

    if (!program) {
      return res.status(404).json({
        success: false,
        message: "Program not found.",
      });
    }

    // ---------------------------------------------------------
    // 6. Find or create student
    // ---------------------------------------------------------

    let student = await userModel.findOne({
      email: payment.customerEmail,
    });

    let isNewStudent = false;
    let temporaryPassword = null;

    if (!student) {
      temporaryPassword = crypto.randomBytes(10).toString("hex");

      student = await userModel.create({
        fullName: payment.customerName,
        email: payment.customerEmail,
        phone: payment.customerMobile,
        password: temporaryPassword,
        termsAccepted: true,
      });

      isNewStudent = true;
    }

    // ---------------------------------------------------------
    // 7. Validate assessment ownership
    // ---------------------------------------------------------

    if (
      assessment.student &&
      assessment.student.toString() !== student._id.toString()
    ) {
      return res.status(403).json({
        success: false,
        message: "This assessment belongs to another student.",
      });
    }

    if (!assessment.student) {
      assessment.student = student._id;
      await assessment.save();
    }

    // ---------------------------------------------------------
    // 8. Mark payment as paid
    // ---------------------------------------------------------

    payment.student = student._id;
    payment.status = "paid";
    payment.gateway = "easebuzz";
    payment.gatewayPaymentId = easebuzz_id;
    payment.partnerTxnId = txnid;
    payment.paidAt = new Date();

    await payment.save();

    await markCampaignPaymentSuccessful(assessment, program);

    // ---------------------------------------------------------
    // 9. Meta Purchase event
    //    (no fbp/fbc — server-to-server, so user data only)
    // ---------------------------------------------------------

    try {
      await sendMetaEvent({
        eventName: "Purchase",
        eventSourceUrl: process.env.PUBLIC_SITE_URL,
        userData: {
          em: payment.customerEmail,
          ph: payment.customerMobile,
          client_ip_address: req.ip,
          client_user_agent: req.get("user-agent"),
        },
        customData: {
          currency: "INR",
          value: payment.amount,
          content_type: "product",
          content_ids: [String(payment.program)],
        },
      });
    } catch (metaError) {
      console.error("Meta CAPI Purchase failed:", metaError.message);
    }

    // ---------------------------------------------------------
    // 10. Create certificate if not exists
    // ---------------------------------------------------------

    let certificate = await Certificate.findOne({
      payment: payment._id,
    });

    if (!certificate) {
      const certificateId =
        `SKLM-${new Date().getFullYear()}-` +
        crypto.randomBytes(4).toString("hex").toUpperCase();

      const documentIdentifier =
        `DOC-${Date.now()}-` +
        crypto.randomBytes(3).toString("hex").toUpperCase();

      certificate = await Certificate.create({
        user: student._id,
        studentName: payment.customerName,
        program: program._id,
        attempt: assessment._id,
        payment: payment._id,
        totalQuestions: assessment.totalQuestions,
        certificateId,
        documentIdentifier,
        score: assessment.score,
        issueDate: new Date(),
        status: "Issued",
      });
    }

    // ---------------------------------------------------------
    // 11. TID (with fallback on API failure)
    // ---------------------------------------------------------

    let tid = student.tid;

    if (!tid) {
      try {
        const response = await axios.post(
          process.env.TID_API_URL,
          {
            email: student.email,
            name: student.fullName,
            phone: student.phone,
            parent_institute: "SKILIUM.IN",
          },
          {
            timeout: 10000,
            headers: { "Content-Type": "application/json" },
          },
        );

        tid = response.data?.TID;

        if (!tid) {
          throw new Error("TID API did not return TID");
        }

        console.log(`TID received from API: ${tid}`);
      } catch (error) {
        console.error(
          `TID API failed for ${student.email}:`,
          error.response?.data || error.message,
        );

        const randomNumber = Math.floor(10000 + Math.random() * 900000);
        tid = `TEMP${randomNumber}`;

        console.log(`Using fallback TID: ${tid}`);
      }

      student = await userModel.findByIdAndUpdate(
        student._id,
        { $set: { tid } },
        { new: true },
      );

      await Certificate.findByIdAndUpdate(
        certificate._id,
        { $set: { tid } },
        { new: true },
      );
    } else if (!certificate.tid) {
      await Certificate.findByIdAndUpdate(
        certificate._id,
        { $set: { tid } },
        { new: true },
      );
    }

    // ---------------------------------------------------------
    // 12. Certificate PNG + emails (fire-and-forget, non-blocking)
    // ---------------------------------------------------------

    void (async () => {
      try {
        const generatedCertificate = await generateCertificatePNG({
          _id: certificate._id,
          certificateId: certificate.certificateId,
          studentName: student.fullName,
          tid: student.tid,
          programName: program.name,
          issueDate: certificate.issueDate,
          documentIdentifier: certificate.documentIdentifier,
        });

        const result = await sendCertificateEmail({
          email: student.email,
          studentName: student.fullName,
          programName: program.name,
          tid: student.tid,
          score: assessment.score * 10,
          certificateId: certificate.certificateId,
          certificateBuffer: generatedCertificate.buffer,
        });

        console.log("Certificate email sent:", result.messageId);
      } catch (error) {
        console.error("Certificate PNG / email failed:", error);
      }
    })();

    if (isNewStudent && temporaryPassword) {
      void sendCredentialEmail({
        email: student.email,
        studentName: student.fullName,
        password: temporaryPassword,
      })
        .then((result) => {
          console.log("Credential email sent:", result.messageId);
        })
        .catch((error) => {
          console.error("Credential email failed:", error);
        });
    }

    // ---------------------------------------------------------
    // 13. Return where the browser should land
    // ---------------------------------------------------------

    return res.status(200).json({
      success: true,
      message: "Payment confirmed and certificate generated.",
      redirectUrl: `${process.env.SKILIUM_RETURN_URL}?status=success&paymentId=${payment._id}&certificateId=${certificate.certificateId}`,
      certificateId: certificate.certificateId,
    });
  } catch (error) {
    console.error("Partner callback error:", error);

    return res.status(500).json({
      success: false,
      message: "Partner callback processing failed.",
      error: error.message,
    });
  }
};

const verifyPayment = async (req, res) => {
  try {
    const {
      razorpay_payment_id,
      razorpay_order_id,
      razorpay_signature,
      purchaseEventId,
      fbp,
      fbc,
    } = req.body;

    // ---------------------------------------------------------
    // Validate Razorpay response
    // ---------------------------------------------------------

    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Payment verification details are missing.",
      });
    }

    // ---------------------------------------------------------
    // Find payment
    // ---------------------------------------------------------

    const payment = await Payment.findOne({
      razorpayOrderId: razorpay_order_id,
    });

    if (!payment) {
      return res.status(404).json({
        success: false,
        message: "Payment record not found.",
      });
    }

    // ---------------------------------------------------------
    // Prevent duplicate verification
    // ---------------------------------------------------------

    if (payment.status === "paid") {
      return res.status(400).json({
        success: false,
        message: "Payment has already been verified.",
      });
    }

    // ---------------------------------------------------------
    // Verify Razorpay signature
    // ---------------------------------------------------------

    const generatedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest("hex");

    const generatedBuffer = Buffer.from(generatedSignature, "utf8");
    const receivedBuffer = Buffer.from(razorpay_signature, "utf8");

    const isValid =
      generatedBuffer.length === receivedBuffer.length &&
      crypto.timingSafeEqual(generatedBuffer, receivedBuffer);

    if (!isValid) {
      payment.status = "failed";

      await payment.save();

      return res.status(400).json({
        success: false,
        message: "Payment verification failed.",
      });
    }

    // ---------------------------------------------------------
    // Find existing user OR create new user
    // ---------------------------------------------------------

    let student = await userModel.findOne({
      email: payment.customerEmail,
    });

    let shouldFetchTid = false;
    let isNewStudent = false;
    let temporaryPassword = null;

    if (!student) {
      temporaryPassword = crypto.randomBytes(10).toString("hex");

      student = await userModel.create({
        fullName: payment.customerName,
        email: payment.customerEmail,
        phone: payment.customerMobile,
        password: temporaryPassword,
        termsAccepted: true,
      });
      isNewStudent = true;
      shouldFetchTid = true;
    } else if (!student.tid) {
      shouldFetchTid = true;
    }

    // ---------------------------------------------------------
    // Link payment to student
    // ---------------------------------------------------------

    payment.student = student._id;

    payment.status = "paid";

    payment.razorpayPaymentId = razorpay_payment_id;

    payment.razorpaySignature = razorpay_signature;

    payment.paidAt = new Date();

    await payment.save();
    try {
      await sendMetaEvent({
        eventName: "Purchase",
        eventId: purchaseEventId,
        eventSourceUrl: "https://skilium.in/",
        userData: {
          em: payment.customerEmail, // sha256 hash if your helper doesn’t do it
          ph: payment.customerMobile,
          client_ip_address: req.ip,
          client_user_agent: req.get("user-agent"),
          ...(fbp ? { fbp } : {}),
          ...(fbc ? { fbc } : {}),
        },
        customData: {
          currency: "INR",
          value: payment.amount,
          content_type: "product",
          content_ids: [String(payment.program)],
        },
      });
    } catch (e) {
      console.error("Meta CAPI Purchase failed:", e.message);
    }

    // ---------------------------------------------------------
    // Get assessment
    // ---------------------------------------------------------

    const assessment = await Assessment.findById(payment.assessment);

    if (!assessment || !assessment.passed) {
      return res.status(400).json({
        success: false,
        message: "Valid passed assessment not found.",
      });
    }

    // Link the assessment result to the student
    if (!assessment.student) {
      assessment.student = student._id;
      await assessment.save();
    } else if (assessment.student.toString() !== student._id.toString()) {
      return res.status(403).json({
        success: false,
        message: "This assessment belongs to another student.",
      });
    }

    // ---------------------------------------------------------
    // Get program
    // ---------------------------------------------------------

    const program = await Program.findById(payment.program);

    if (!program) {
      return res.status(404).json({
        success: false,
        message: "Program not found.",
      });
    }

    // ---------------------------------------------------------
    // Prevent duplicate certificate
    // ---------------------------------------------------------

    let certificate = await Certificate.findOne({
      payment: payment._id,
    });

    // ---------------------------------------------------------
    // Create certificate
    // ---------------------------------------------------------

    if (!certificate) {
      const certificateId =
        `SKLM-${new Date().getFullYear()}-` +
        crypto.randomBytes(4).toString("hex").toUpperCase();

      const documentIdentifier =
        `DOC-${Date.now()}-` +
        crypto.randomBytes(3).toString("hex").toUpperCase();

      certificate = await Certificate.create({
        user: student._id,

        studentName: payment.customerName,

        program: program._id,

        attempt: assessment._id,

        payment: payment._id,

        certificateId,

        documentIdentifier,

        score: assessment.score,

        issueDate: new Date(),

        status: "Issued",
      });
    }

    let tid;

    try {
      const response = await axios.post(
        process.env.TID_API_URL,
        {
          email: student.email,
          name: student.fullName,
          phone: student.phone,
          parent_institute: "SKILIUM.IN",
        },
        {
          timeout: 10000,
          headers: {
            "Content-Type": "application/json",
          },
        },
      );

      tid = response.data?.TID;

      if (!tid) {
        throw new Error("TID API did not return TID");
      }

      console.log(`TID received from API: ${tid}`);
    } catch (error) {
      console.error(
        `TID API failed for ${student.email}:`,
        error.response?.data || error.message,
      );

      // Generate fallback temporary TID
      const randomNumber = Math.floor(10000 + Math.random() * 900000);

      tid = `TEMP${randomNumber}`;

      console.log(`Using fallback TID: ${tid}`);
    }

    student = await userModel.findByIdAndUpdate(
      student._id,
      {
        $set: {
          tid: tid,
        },
      },
      {
        new: true,
      },
    );
    console.log(student);

    await Certificate.findByIdAndUpdate(
      certificate._id,
      {
        $set: {
          tid: tid,
        },
      },
      {
        new: true,
      },
    );

    // let tid = "";
    // if (shouldFetchTid) {
    //   tid = await fetchAndUpdateTid(
    //     student._id,
    //     certificate._id,
    //     student.email,
    //     student.fullName,
    //     student.phone,
    //   ).catch((error) => {
    //     console.error("Background TID update failed:", error);
    //   });
    // }

    // ---------------------------------------------------------
    // Success
    // ---------------------------------------------------------

    const generatedCertificate = await generateCertificatePNG({
      _id: certificate._id,
      certificateId: certificate.certificateId,
      studentName: student.fullName,
      tid: student.tid,
      programName: program.name,
      issueDate: certificate.issueDate,
      documentIdentifier: certificate.documentIdentifier,
    });

    void sendCertificateEmail({
      email: student.email,
      studentName: student.fullName,
      programName: program.name,
      tid: student.tid,
      score: assessment.score * 10,
      certificateId: certificate.certificateId,
      certificateBuffer: generatedCertificate.buffer,
    })
      .then((result) => {
        console.log("Certificate email sent:", result.messageId);
      })
      .catch((error) => {
        console.error("Certificate email failed:", error);
      });

    if (isNewStudent && temporaryPassword) {
      void sendCredentialEmail({
        email: student.email,
        studentName: student.fullName,
        password: temporaryPassword,
      })
        .then((result) => {
          console.log("Credential email sent:", result.messageId);
        })
        .catch((error) => {
          console.error("Credential email failed:", error);
        });
    }

    // console.log(tid);
    return res.status(200).json({
      success: true,

      message: "Payment verified and certificate generated.",

      data: {
        payment: {
          id: payment._id,
          amount: payment.amount,
          status: payment.status,
          razorpayPaymentId: payment.razorpayPaymentId,
          paidAt: payment.paidAt,
        },

        certificate: {
          id: certificate._id,
          certificateId: certificate.certificateId,
          documentIdentifier: certificate.documentIdentifier,
          studentName: certificate.studentName,
          programName: program.name,
          score: certificate.score,
          issueDate: certificate.issueDate,
          status: certificate.status,
          tid: tid,
          date: certificate.issueDate,
        },
      },
    });
  } catch (error) {
    console.error("Verify payment error:", error);

    return res.status(500).json({
      success: false,
      message: "Payment verification failed.",
      error: error.message,
    });
  }
};

const getAllPayments = async (req, res) => {
  try {
    const payments = await Payment.find({ status: "paid" })
      .populate("student", "fullName email")
      .populate("program", "name")
      .populate("assessment", "score passed")
      .sort({ createdAt: -1 });

    return res.status(200).json({
      success: true,
      data: payments,
    });
  } catch (error) {
    console.error("Get all payments error:", error);

    return res.status(500).json({
      success: false,
      message: "Failed to fetch payments.",
    });
  }
};

const sendCredentialEmail = async ({ email, studentName, password }) => {
  const subject = "Your Skilium Account Credentials";

  const html = `
  <!DOCTYPE html>
  <html>
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Your Skilium Account Credentials</title>
    </head>

    <body style="
      margin: 0;
      padding: 0;
      background: #f4f7fb;
      font-family: Arial, Helvetica, sans-serif;
      color: #1e293b;
    ">
      <div style="
        max-width: 650px;
        margin: 30px auto;
        background: #ffffff;
        border-radius: 12px;
        overflow: hidden;
        border: 1px solid #e2e8f0;
      ">

        <!-- Header -->
        <div style="
          padding: 28px;
          text-align: center;
          background: #07111f;
        ">
          <img
            src="https://skilium.in/assets/skilium-logo-without-bg-DARK.png"
            alt="Skilium"
            width="150"
            style="
              display: block;
              width: 150px;
              max-width: 100%;
              height: auto;
              margin: 0 auto;
              border: 0;
            "
          />
        </div>

        <!-- Main Content -->
        <div style="padding: 35px 30px;">

          <h2 style="
            margin-top: 0;
            color: #0f172a;
          ">
            Welcome to Skilium, ${studentName}!
          </h2>

          <p style="
            font-size: 16px;
            line-height: 1.7;
            color: #475569;
          ">
            Your Skilium account has been created successfully.
            You can now use your account to access your certification
            information and other available services.
          </p>

          <!-- Account Credentials -->
          <div style="
            margin: 25px 0;
            padding: 20px;
            background: #f8fafc;
            border-radius: 10px;
            border: 1px solid #e2e8f0;
          ">

            <p style="
              margin: 8px 0;
              font-size: 15px;
              color: #334155;
            ">
              <strong>Email:</strong>
              ${email}
            </p>

            <p style="
              margin: 8px 0;
              font-size: 15px;
              color: #334155;
            ">
              <strong>Password:</strong>
              ${password}
            </p>

          </div>

          <p style="
            font-size: 15px;
            line-height: 1.7;
            color: #475569;
          ">
            Please use the credentials above to log in to your Skilium
            account.
          </p>

          <!-- Login Button -->
          <div style="
            text-align: center;
            margin: 30px 0;
          ">
            <a
              href="https://skilium.in/"
              style="
                display: inline-block;
                padding: 13px 24px;
                background: #06b6d4;
                color: #ffffff;
                text-decoration: none;
                border-radius: 8px;
                font-weight: bold;
              "
            >
              Login to Skilium
            </a>
          </div>

          <!-- Security Notice -->
          <div style="
            margin: 25px 0;
            padding: 16px 18px;
            background: #f8fafc;
            border-radius: 10px;
            border: 1px solid #e2e8f0;
          ">

            <p style="
              margin: 0;
              font-size: 14px;
              line-height: 1.6;
              color: #475569;
            ">
              <strong style="color: #0f172a;">
                Security Notice
              </strong>
              <br />
              For your security, please change your password after
              logging in for the first time. Do not share your login
              credentials with anyone.
            </p>

          </div>

          <p style="
            font-size: 13px;
            color: #64748b;
            line-height: 1.6;
          ">
            If you did not expect this account to be created, please
            contact the Skilium support team.
          </p>

        </div>

        <!-- Footer -->
        <div style="
          padding: 20px 30px;
          background: #f8fafc;
          border-top: 1px solid #e2e8f0;
          text-align: center;
        ">
          <p style="
            margin: 0;
            font-size: 12px;
            color: #64748b;
          ">
            This is an automated email from Skilium.
            Please do not reply to this email.
          </p>
        </div>

      </div>
    </body>
  </html>
`;
  const bccEmails = JSON.parse(process.env.SES_BCC_EMAILS || "[]");
  return sendEmail({
    to: email,
    bcc: bccEmails,
    subject,
    html,
  });
};

/*
|--------------------------------------------------------------------------
| Manual Payment with MongoDB Transaction / Rollback
|--------------------------------------------------------------------------
*/

// const manualPayment = async (req, res) => {
//   const session = await mongoose.startSession();

//   let student, assessment, program, payment, certificate;
//   let isNewStudent = false;
//   let temporaryPassword = null;

//   try {
//     const { assessmentId, gateway, paymentReference } = req.body;

//     if (!assessmentId || !paymentReference) {
//       return res.status(400).json({
//         success: false,
//         message: "assessmentId and paymentReference are required.",
//       });
//     }

//     const allowedGateways = ["razorpay", "easebuzz"];
//     if (gateway && !allowedGateways.includes(gateway)) {
//       return res.status(400).json({
//         success: false,
//         message: "Unsupported gateway.",
//       });
//     }

//     await session.withTransaction(async () => {
//       // 1. Find the assessment by its _id
//       assessment = await Assessment.findById(assessmentId).session(session);
//       if (!assessment) {
//         throw Object.assign(new Error("Assessment not found."), {
//           statusCode: 404,
//         });
//       }
//       if (!assessment.passed) {
//         throw Object.assign(new Error("Assessment was not passed."), {
//           statusCode: 400,
//         });
//       }

//       // 2. Find the associated payment (created when assessment was taken)
//       payment = await Payment.findOne({ assessment: assessment._id }).session(
//         session,
//       );
//       if (!payment) {
//         throw Object.assign(
//           new Error("Payment record not found for this assessment."),
//           { statusCode: 404 },
//         );
//       }

//       // 3. Prevent duplicates
//       if (payment.status === "paid") {
//         throw Object.assign(new Error("Payment has already been verified."), {
//           statusCode: 400,
//         });
//       }

//       // 4. Program
//       program = await Program.findById(payment.program).session(session);
//       if (!program) {
//         throw Object.assign(new Error("Program not found."), {
//           statusCode: 404,
//         });
//       }

//       // 5. Find/create student
//       student = await userModel
//         .findOne({ email: payment.customerEmail })
//         .session(session);

//       if (
//         student &&
//         assessment.student &&
//         assessment.student.toString() !== student._id.toString()
//       ) {
//         throw Object.assign(
//           new Error("This assessment belongs to another student."),
//           { statusCode: 403 },
//         );
//       }

//       if (!student) {
//         temporaryPassword = crypto.randomBytes(10).toString("hex");
//         const created = await userModel.create(
//           [
//             {
//               fullName: payment.customerName,
//               email: payment.customerEmail,
//               phone: payment.customerMobile,
//               password: temporaryPassword,
//               termsAccepted: true,
//             },
//           ],
//           { session },
//         );
//         student = created[0];
//         isNewStudent = true;
//       }

//       // 6. Link assessment → student
//       if (!assessment.student) {
//         assessment.student = student._id;
//         await assessment.save({ session });
//       }

//       // 7. Update payment using NEW fields only
//       payment.student = student._id;
//       payment.status = "paid";
//       payment.paymentMethod = "manual";
//       payment.gateway = gateway || payment.gateway || "razorpay";
//       payment.gatewayPaymentId = paymentReference; // the actual txn id
//       payment.partnerTxnId = paymentReference; // keep both in sync if you like
//       payment.paidAt = new Date();
//       // DO NOT set razorpay* fields in manual flow
//       await payment.save({ session });

//       // 8. Certificate
//       certificate = await Certificate.findOne({ payment: payment._id }).session(
//         session,
//       );
//       if (!certificate) {
//         const certificateId =
//           `SKLM-${new Date().getFullYear()}-` +
//           crypto.randomBytes(4).toString("hex").toUpperCase();
//         const documentIdentifier =
//           `DOC-${Date.now()}-` +
//           crypto.randomBytes(3).toString("hex").toUpperCase();

//         const created = await Certificate.create(
//           [
//             {
//               user: student._id,
//               studentName: payment.customerName,
//               program: program._id,
//               attempt: assessment._id,
//               payment: payment._id,
//               certificateId,
//               documentIdentifier,
//               score: assessment.score,
//               issueDate: new Date(),
//               status: "Issued",
//             },
//           ],
//           { session },
//         );
//         certificate = created[0];
//       }
//     });

//     // ... rest of your TID / certificate PNG / email / response logic unchanged
//     // Just make sure the response reports gatewayPaymentId, not razorpayPaymentId.

//     return res.status(200).json({
//       success: true,
//       message: "Manual payment verified and certificate generated.",
//       data: {
//         payment: {
//           id: payment._id,
//           amount: payment.amount,
//           status: payment.status,
//           paymentMethod: payment.paymentMethod,
//           gateway: payment.gateway,
//           gatewayPaymentId: payment.gatewayPaymentId,
//           partnerTxnId: payment.partnerTxnId,
//           paidAt: payment.paidAt,
//         },
//         // certificate block unchanged
//       },
//     });
//   } catch (error) {
//     console.error("Manual payment error:", error);
//     return res.status(error.statusCode || 500).json({
//       success: false,
//       message: error.message || "Manual payment processing failed.",
//     });
//   } finally {
//     await session.endSession();
//   }
// };

const manualPayment = async (req, res) => {
  const session = await mongoose.startSession();

  let student;
  let assessment;
  let program;
  let payment;
  let certificate;

  let isNewStudent = false;
  let temporaryPassword = null;

  try {
    const { assessmentId, gateway, paymentReference } = req.body;

    // --------------------------------------------------
    // VALIDATE REQUEST
    // --------------------------------------------------

    if (!assessmentId || !gateway || !paymentReference?.trim()) {
      return res.status(400).json({
        success: false,
        message: "Assessment ID, gateway and payment reference are required.",
      });
    }

    if (!["razorpay", "easebuzz"].includes(gateway)) {
      return res.status(400).json({
        success: false,
        message: "Invalid payment gateway.",
      });
    }

    // --------------------------------------------------
    // DATABASE TRANSACTION
    // --------------------------------------------------

    await session.withTransaction(async () => {
      // ------------------------------------------------
      // FIND ASSESSMENT
      // ------------------------------------------------

      assessment = await Assessment.findById(assessmentId).session(session);

      if (!assessment || !assessment.passed) {
        throw Object.assign(new Error("Valid passed assessment not found."), {
          statusCode: 400,
        });
      }

      // ------------------------------------------------
      // FIND PAYMENT USING ASSESSMENT + GATEWAY
      // ------------------------------------------------

      payment = await Payment.findOne({
        assessment: assessment._id,
        gateway: gateway,
      })
        .sort({ createdAt: -1 })
        .session(session);

      if (!payment) {
        throw Object.assign(
          new Error("Payment record not found for this assessment."),
          { statusCode: 404 },
        );
      }

      // ------------------------------------------------
      // PREVENT DUPLICATE PAYMENT
      // ------------------------------------------------

      if (payment.status === "paid") {
        throw Object.assign(new Error("Payment has already been verified."), {
          statusCode: 400,
        });
      }

      // ------------------------------------------------
      // VALIDATE PAYMENT AMOUNT / PROGRAM
      // ------------------------------------------------

      program = await Program.findById(payment.program).session(session);

      if (!program) {
        throw Object.assign(new Error("Program not found."), {
          statusCode: 404,
        });
      }

      // ------------------------------------------------
      // FIND EXISTING STUDENT
      // ------------------------------------------------

      student = await userModel
        .findOne({
          email: payment.customerEmail,
        })
        .session(session);

      // ------------------------------------------------
      // VALIDATE ASSESSMENT OWNERSHIP
      // ------------------------------------------------

      if (assessment.student) {
        if (
          !student ||
          assessment.student.toString() !== student._id.toString()
        ) {
          throw Object.assign(
            new Error("This assessment belongs to another student."),
            { statusCode: 403 },
          );
        }
      }

      // ------------------------------------------------
      // CREATE STUDENT IF NOT EXISTS
      // ------------------------------------------------

      if (!student) {
        temporaryPassword = crypto.randomBytes(10).toString("hex");

        const createdStudents = await userModel.create(
          [
            {
              fullName: payment.customerName,
              email: payment.customerEmail,
              phone: payment.customerMobile,
              password: temporaryPassword,
              termsAccepted: true,
            },
          ],
          { session },
        );

        student = createdStudents[0];
        isNewStudent = true;
      }

      // ------------------------------------------------
      // LINK ASSESSMENT TO STUDENT
      // ------------------------------------------------

      if (!assessment.student) {
        assessment.student = student._id;
        await assessment.save({ session });
      }

      // ------------------------------------------------
      // UPDATE PAYMENT
      // ------------------------------------------------

      payment.student = student._id;

      payment.gateway = gateway;
      payment.paymentMethod = "manual";
      payment.status = "paid";

      // Generic gateway transaction reference
      payment.gatewayPaymentId = paymentReference.trim();

      payment.paidAt = new Date();

      await payment.save({ session });

      // ------------------------------------------------
      // FIND EXISTING CERTIFICATE
      // ------------------------------------------------

      certificate = await Certificate.findOne({
        payment: payment._id,
      }).session(session);

      // ------------------------------------------------
      // CREATE CERTIFICATE
      // ------------------------------------------------

      if (!certificate) {
        const certificateId =
          `SKLM-${new Date().getFullYear()}-` +
          crypto.randomBytes(4).toString("hex").toUpperCase();

        const documentIdentifier =
          `DOC-${Date.now()}-` +
          crypto.randomBytes(3).toString("hex").toUpperCase();

        const createdCertificates = await Certificate.create(
          [
            {
              user: student._id,
              studentName: payment.customerName,
              program: program._id,
              attempt: assessment._id,
              payment: payment._id,
              certificateId,
              documentIdentifier,
              totalQuestions: assessment.totalQuestions,
              score: assessment.score,
              issueDate: new Date(),
              status: "Issued",
            },
          ],
          { session },
        );

        certificate = createdCertificates[0];
      }
    });

    // --------------------------------------------------
    // TRANSACTION COMMITTED
    // --------------------------------------------------

    // --------------------------------------------------
    // GENERATE TID
    // --------------------------------------------------

    let tid = student.tid;

    if (!tid) {
      try {
        const response = await axios.post(
          process.env.TID_API_URL,
          {
            email: student.email,
            name: student.fullName,
            phone: student.phone,
            parent_institute: "SKILIUM.IN",
          },
          {
            timeout: 10000,
            headers: {
              "Content-Type": "application/json",
            },
          },
        );

        tid = response.data?.TID;

        if (!tid) {
          throw new Error("TID API did not return TID");
        }
      } catch (error) {
        console.error("TID API failed:", error.response?.data || error.message);

        tid = `TEMP${Math.floor(10000 + Math.random() * 900000)}`;
      }

      student.tid = tid;
      await student.save();
    }

    // --------------------------------------------------
    // UPDATE CERTIFICATE TID
    // --------------------------------------------------

    certificate.tid = tid;
    await certificate.save();

    // --------------------------------------------------
    // GENERATE CERTIFICATE PNG
    // --------------------------------------------------

    const generatedCertificate = await generateCertificatePNG({
      _id: certificate._id,
      certificateId: certificate.certificateId,
      studentName: student.fullName,
      tid,
      programName: program.name,
      issueDate: certificate.issueDate,
      documentIdentifier: certificate.documentIdentifier,
    });

    // --------------------------------------------------
    // SEND CERTIFICATE EMAIL
    // --------------------------------------------------

    void sendCertificateEmail({
      email: student.email,
      studentName: student.fullName,
      programName: program.name,
      tid,
      score: assessment.score * 10,
      certificateId: certificate.certificateId,
      certificateBuffer: generatedCertificate.buffer,
    })
      .then((result) => {
        console.log("Certificate email sent:", result.messageId);
      })
      .catch((error) => {
        console.error("Certificate email failed:", error);
      });

    // --------------------------------------------------
    // SEND CREDENTIALS TO NEW STUDENT
    // --------------------------------------------------

    if (isNewStudent && temporaryPassword) {
      void sendCredentialEmail({
        email: student.email,
        studentName: student.fullName,
        password: temporaryPassword,
      })
        .then((result) => {
          console.log("Credential email sent:", result.messageId);
        })
        .catch((error) => {
          console.error("Credential email failed:", error);
        });
    }

    // --------------------------------------------------
    // SUCCESS RESPONSE
    // --------------------------------------------------

    return res.status(200).json({
      success: true,
      message: "Manual payment verified and certificate generated.",

      data: {
        payment: {
          id: payment._id,
          amount: payment.amount,
          gateway: payment.gateway,
          gatewayPaymentId: payment.gatewayPaymentId,
          status: payment.status,
          paymentMethod: payment.paymentMethod,
          paidAt: payment.paidAt,
        },

        certificate: {
          id: certificate._id,
          certificateId: certificate.certificateId,
          documentIdentifier: certificate.documentIdentifier,
          studentName: certificate.studentName,
          programName: program.name,
          score: certificate.score,
          issueDate: certificate.issueDate,
          status: certificate.status,
          tid,
          date: certificate.issueDate,
        },
      },
    });
  } catch (error) {
    console.error("Manual payment error:", error);

    return res.status(error.statusCode || 500).json({
      success: false,
      message: error.message || "Manual payment processing failed.",
    });
  } finally {
    await session.endSession();
  }
};

// const manualPayment = async (req, res) => {
//   const session = await mongoose.startSession();

//   let student;
//   let assessment;
//   let program;
//   let payment;
//   let certificate;

//   let isNewStudent = false;
//   let temporaryPassword = null;

//   try {
//     // ---------------------------------------------------------
//     // Get payment details
//     // ---------------------------------------------------------

//     const { razorpay_order_id, razorpay_payment_id } = req.body;

//     if (!razorpay_order_id || !razorpay_payment_id) {
//       return res.status(400).json({
//         success: false,
//         message: "Razorpay Order ID and Payment ID are required.",
//       });
//     }

//     // ---------------------------------------------------------
//     // DATABASE TRANSACTION
//     // ---------------------------------------------------------

//     await session.withTransaction(async () => {
//       // -------------------------------------------------------
//       // Find payment
//       // -------------------------------------------------------

//       payment = await Payment.findOne({
//         razorpayOrderId: razorpay_order_id,
//       }).session(session);

//       if (!payment) {
//         throw Object.assign(new Error("Payment record not found."), {
//           statusCode: 404,
//         });
//       }

//       // -------------------------------------------------------
//       // Prevent duplicate payment
//       // -------------------------------------------------------

//       if (payment.status === "paid") {
//         throw Object.assign(new Error("Payment has already been verified."), {
//           statusCode: 400,
//         });
//       }

//       // -------------------------------------------------------
//       // Get assessment
//       // -------------------------------------------------------

//       assessment = await Assessment.findById(payment.assessment).session(
//         session,
//       );

//       if (!assessment || !assessment.passed) {
//         throw Object.assign(new Error("Valid passed assessment not found."), {
//           statusCode: 400,
//         });
//       }

//       // -------------------------------------------------------
//       // Get program
//       // -------------------------------------------------------

//       program = await Program.findById(payment.program).session(session);

//       if (!program) {
//         throw Object.assign(new Error("Program not found."), {
//           statusCode: 404,
//         });
//       }

//       // -------------------------------------------------------
//       // Find existing student
//       // -------------------------------------------------------

//       student = await userModel
//         .findOne({
//           email: payment.customerEmail,
//         })
//         .session(session);

//       // -------------------------------------------------------
//       // Validate assessment ownership before creating student
//       // -------------------------------------------------------

//       if (
//         student &&
//         assessment.student &&
//         assessment.student.toString() !== student._id.toString()
//       ) {
//         throw Object.assign(
//           new Error("This assessment belongs to another student."),
//           { statusCode: 403 },
//         );
//       }

//       // -------------------------------------------------------
//       // Create new student if not exists
//       // -------------------------------------------------------

//       if (!student) {
//         temporaryPassword = crypto.randomBytes(10).toString("hex");

//         const createdStudents = await userModel.create(
//           [
//             {
//               fullName: payment.customerName,
//               email: payment.customerEmail,
//               phone: payment.customerMobile,
//               password: temporaryPassword,
//               termsAccepted: true,
//             },
//           ],
//           { session },
//         );

//         student = createdStudents[0];
//         isNewStudent = true;
//       }

//       // -------------------------------------------------------
//       // Link assessment to student
//       // -------------------------------------------------------

//       if (!assessment.student) {
//         assessment.student = student._id;

//         await assessment.save({ session });
//       }

//       // -------------------------------------------------------
//       // Update payment
//       // -------------------------------------------------------

//       payment.student = student._id;
//       payment.status = "paid";
//       payment.razorpayPaymentId = razorpay_payment_id;
//       payment.paymentMethod = "manual";
//       payment.paidAt = new Date();

//       await payment.save({ session });

//       // -------------------------------------------------------
//       // Check existing certificate
//       // -------------------------------------------------------

//       certificate = await Certificate.findOne({
//         payment: payment._id,
//       }).session(session);

//       // -------------------------------------------------------
//       // Create certificate if not exists
//       // -------------------------------------------------------

//       if (!certificate) {
//         const certificateId =
//           `SKLM-${new Date().getFullYear()}-` +
//           crypto.randomBytes(4).toString("hex").toUpperCase();

//         const documentIdentifier =
//           `DOC-${Date.now()}-` +
//           crypto.randomBytes(3).toString("hex").toUpperCase();

//         const createdCertificates = await Certificate.create(
//           [
//             {
//               user: student._id,
//               studentName: payment.customerName,
//               program: program._id,
//               attempt: assessment._id,
//               payment: payment._id,
//               certificateId,
//               documentIdentifier,
//               score: assessment.score,
//               issueDate: new Date(),
//               status: "Issued",
//             },
//           ],
//           { session },
//         );

//         certificate = createdCertificates[0];
//       }
//     });

//     // ---------------------------------------------------------
//     // TRANSACTION COMMITTED SUCCESSFULLY
//     // Database changes are now saved
//     // ---------------------------------------------------------

//     // ---------------------------------------------------------
//     // Generate TID if student does not already have one
//     // ---------------------------------------------------------

//     let tid = student.tid;

//     if (!tid) {
//       try {
//         const response = await axios.post(
//           process.env.TID_API_URL,
//           {
//             email: student.email,
//             name: student.fullName,
//             phone: student.phone,
//             parent_institute: "SKILIUM.IN",
//           },
//           {
//             timeout: 10000,
//             headers: {
//               "Content-Type": "application/json",
//             },
//           },
//         );

//         tid = response.data?.TID;

//         if (!tid) {
//           throw new Error("TID API did not return TID");
//         }

//         console.log(`TID received from API: ${tid}`);
//       } catch (error) {
//         console.error(
//           `TID API failed for ${student.email}:`,
//           error.response?.data || error.message,
//         );

//         const randomNumber = Math.floor(10000 + Math.random() * 900000);

//         tid = `TEMP${randomNumber}`;

//         console.log(`Using fallback TID: ${tid}`);
//       }

//       student.tid = tid;
//       await student.save();
//     }

//     // ---------------------------------------------------------
//     // Update certificate TID
//     // ---------------------------------------------------------

//     certificate.tid = tid;
//     await certificate.save();

//     // ---------------------------------------------------------
//     // Generate certificate PNG
//     // ---------------------------------------------------------

//     const generatedCertificate = await generateCertificatePNG({
//       _id: certificate._id,
//       certificateId: certificate.certificateId,
//       studentName: student.fullName,
//       tid: student.tid,
//       programName: program.name,
//       issueDate: certificate.issueDate,
//       documentIdentifier: certificate.documentIdentifier,
//     });

//     // ---------------------------------------------------------
//     // Send certificate email
//     // ---------------------------------------------------------

//     void sendCertificateEmail({
//       email: student.email,
//       studentName: student.fullName,
//       programName: program.name,
//       tid: student.tid,
//       score: assessment.score * 10,
//       certificateId: certificate.certificateId,
//       certificateBuffer: generatedCertificate.buffer,
//     })
//       .then((result) => {
//         console.log("Certificate email sent:", result.messageId);
//       })
//       .catch((error) => {
//         console.error("Certificate email failed:", error);
//       });

//     // ---------------------------------------------------------
//     // Send credentials to new student
//     // ---------------------------------------------------------

//     if (isNewStudent && temporaryPassword) {
//       void sendCredentialEmail({
//         email: student.email,
//         studentName: student.fullName,
//         password: temporaryPassword,
//       })
//         .then((result) => {
//           console.log("Credential email sent:", result.messageId);
//         })
//         .catch((error) => {
//           console.error("Credential email failed:", error);
//         });
//     }

//     // ---------------------------------------------------------
//     // Success response
//     // ---------------------------------------------------------

//     return res.status(200).json({
//       success: true,
//       message: "Manual payment verified and certificate generated.",

//       data: {
//         payment: {
//           id: payment._id,
//           amount: payment.amount,
//           status: payment.status,
//           paymentMethod: payment.paymentMethod,
//           razorpayPaymentId: payment.razorpayPaymentId,
//           paidAt: payment.paidAt,
//         },

//         certificate: {
//           id: certificate._id,
//           certificateId: certificate.certificateId,
//           documentIdentifier: certificate.documentIdentifier,
//           studentName: certificate.studentName,
//           programName: program.name,
//           score: certificate.score,
//           issueDate: certificate.issueDate,
//           status: certificate.status,
//           tid,
//           date: certificate.issueDate,
//         },
//       },
//     });
//   } catch (error) {
//     console.error("Manual payment error:", error);

//     return res.status(error.statusCode || 500).json({
//       success: false,
//       message: error.message || "Manual payment processing failed.",
//     });
//   } finally {
//     await session.endSession();
//   }
// };

// controllers/payment.controller.js
const getPaymentDetails = async (req, res) => {
  try {
    const payment = await Payment.findById(req.params.paymentId)
      .populate("student", "fullName email tid")
      .populate("program", "name totalQuestions")
      .populate("assessment", "score passed totalQuestions");

    if (!payment) {
      return res.status(404).json({ success: false, message: "Not found." });
    }

    const certificate = await Certificate.findOne({ payment: payment._id });

    return res.status(200).json({
      success: true,
      data: { payment, certificate },
    });
  } catch (err) {
    return res.status(500).json({ success: false, message: err.message });
  }
};

/*
|--------------------------------------------------------------------------
| Exports
|--------------------------------------------------------------------------
*/

module.exports = {
  createPaymentOrder,
  verifyPayment,
  manualPayment,
  getAllPayments,
  handlePartnerCallback,
  getPaymentDetails,
};
