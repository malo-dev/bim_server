/* eslint-disable no-undef */
import jwt       from 'jsonwebtoken';
import axios     from 'axios';
import { Op }    from 'sequelize';
import { User, Notification, Transaction, History, TransactionRecharge, Currency } from '../models/index.js';
import { generateSupportReceivedEmailTemplateRecharge } from '../utils/templateMails.util.js';
import { generateReferenceRecharge } from '../utils/generateReferenceSecond.js';
import { emitToUser, emitToAdmin } from '../services/socket.service.js';
import { mailer } from '../utils/sendEmail.utils.js';
import { notifyBimAdmins } from '../services/bimAdminNotify.service.js';
import sequelize  from '../config/database.js';

/* ─── CONFIG ────────────────────────────────────────────────────────── */
const FRAIS_ABONNEMENT       = 1;
export const OWNER_EMAIL     = 'bimbank@bimreseau.com';
const MOBILE_MONEY_PROVIDERS = new Set(['AirtelMoney', 'M-Pesa', 'OrangeMoney', 'AfriMoney']);

/* ─── Helper token ──────────────────────────────────────────────────── */
const isTokenValid = (token) => {
  if (!token) return false;
  try {
    jwt.verify(token, process.env.JWT_SECRET);
    return true;
  } catch {
    return false;
  }
};

/* ─── FlexPay : adresses ────────────────────────────────────────────────
   Paiement (Mobile Money ET carte) :
     https://corporateapi.flexpay.cd/api/rest/v1/paymentService
   Vérification d'une transaction :
     https://apicheck.flexpaie.com/api/rest/v1/check/<orderNumber>
   Les variables d'environnement restent prioritaires ; elles peuvent contenir
   l'adresse complète ou seulement le domaine, avec ou sans « / » final. ── */
const trimSlash = (u) => String(u || "").trim().replace(/\/+$/, "");

const flexPayPaymentUrl = () => {
  const raw = trimSlash(process.env.FLEXPAY_PAYMENT_URL || process.env.FLEXPAY_BASE_URL || "https://corporateapi.flexpay.cd");
  return /\/paymentService$/i.test(raw) ? raw : `${raw.replace(/\/api\/rest\/v1$/i, "")}/api/rest/v1/paymentService`;
};

const flexPayCheckUrl = (orderNumber) => {
  const raw = trimSlash(process.env.FLEXPAY_CHECK_URL || "https://apicheck.flexpaie.com");
  const base = /\/check$/i.test(raw) ? raw : `${raw.replace(/\/api\/rest\/v1$/i, "")}/api/rest/v1/check`;
  return `${base}/${encodeURIComponent(String(orderNumber))}`;
};

const flexPayHeaders = () => ({
  "Content-Type":  "application/json",
  "Authorization": `Bearer ${process.env.FLEXPAY_TOKEN}`,
});
const FLEXPAY_TIMEOUT_MS = 30_000;

/* ─── FlexPay : Mobile Money (type 1) ───────────────────────────────── */
const callFlexPayMobile = (phone, reference, amount, currency) =>
  axios.post(
    flexPayPaymentUrl(),
    {
      merchant:    process.env.FLEXPAY_MERCHANT,
      type:        "1",
      phone:       String(phone),
      reference:   String(reference),
      amount:      String(amount),
      currency,
      callbackUrl: process.env.FLEXPAY_CALLBACK_URL,
    },
    { headers: flexPayHeaders(), timeout: FLEXPAY_TIMEOUT_MS }
  ).then(r => r.data);

/* ─── FlexPay : Vérification transaction ──────────────────────────────
   Réponse : { code, message, transaction: { reference, orderNumber, status,
   amount, currency, ... } } — code "1" + transaction null = introuvable. ── */
const checkFlexPayTransaction = async (orderNumber) => {
  const res = await axios.get(flexPayCheckUrl(orderNumber), { headers: flexPayHeaders(), timeout: FLEXPAY_TIMEOUT_MS });
  return res.data;
};

/* Paiement réellement confirmé par FlexPay pour CETTE recharge : la
   transaction existe, est réussie (status "0") et porte notre référence. */
const isFlexPayPaid = (checkData, reference) => {
  const tx = checkData?.transaction;
  if (String(checkData?.code ?? "") !== "0" || !tx) return false;
  if (String(tx.status ?? "") !== "0") return false;
  if (tx.reference && String(tx.reference) !== String(reference)) return false;
  return true;
};

/* ─── FlexPay : Carte bancaire (type 2) ───────────────────────────────
   Même adresse que le Mobile Money. La réponse contient l'adresse de la page
   de paiement vers laquelle rediriger le client. Si une ancienne adresse
   carte (FLEXPAY_CARD_URL) est encore configurée et que la nouvelle ne donne
   pas de page de paiement, on retombe sur l'ancien format. ── */
const cardRedirectUrl = (d) => d?.url || d?.redirectUrl || d?.paymentUrl || d?.payment_url || null;

const callFlexPayCard = async (reference, amount, currency) => {
  const callback = String(process.env.FLEXPAY_CALLBACK_URL || "");
  const base = callback.replace(/\/callback\/?$/, "");
  const urls = {
    approve: `${base}/approved/${reference}`,
    cancel:  `${base}/cancel/${reference}`,
    decline: `${base}/decline/${reference}`,
  };

  let data = null;
  let firstError = null;
  try {
    data = await axios.post(
      flexPayPaymentUrl(),
      {
        merchant:    process.env.FLEXPAY_MERCHANT,
        type:        "2",
        reference:   String(reference),
        amount:      String(amount),
        currency,
        description: "Recharge compte BIM",
        callbackUrl: callback,
        approveUrl:  urls.approve,
        cancelUrl:   urls.cancel,
        declineUrl:  urls.decline,
      },
      { headers: flexPayHeaders(), timeout: FLEXPAY_TIMEOUT_MS }
    ).then(r => r.data);
  } catch (e) {
    firstError = e;
    console.error("[recharge] FlexPay carte (paymentService) :", e.response?.status ?? "", e.message);
  }
  if (String(data?.code) === "0" && cardRedirectUrl(data)) return { ...data, url: cardRedirectUrl(data) };

  const legacy = trimSlash(process.env.FLEXPAY_CARD_URL);
  if (legacy && legacy !== flexPayPaymentUrl()) {
    const old = await axios.post(
      legacy,
      {
        authorization: `Bearer ${process.env.FLEXPAY_TOKEN}`,
        merchant:      process.env.FLEXPAY_MERCHANT,
        reference:     String(reference),
        amount:        String(amount),
        currency,
        description:   "Recharge compte BIM",
        callback_url:  callback,
        approve_url:   urls.approve,
        cancel_url:    urls.cancel,
        decline_url:   urls.decline,
      },
      { headers: { "Content-Type": "application/json" }, timeout: FLEXPAY_TIMEOUT_MS }
    ).then(r => r.data);
    return { ...old, url: cardRedirectUrl(old) };
  }

  if (!data && firstError) throw firstError;
  // Réponse acceptée mais sans page de paiement : on le signale comme un échec.
  if (String(data?.code) === "0") return { ...data, code: "1", message: data?.message || "FlexPay n'a pas renvoyé de page de paiement" };
  return data;
};

/* ─── Logique commune de crédit BIM ─────────────────────────────────── */
export const creditBim = async (userId, amount, ownerEmailRef) => {
  const t = await sequelize.transaction();
  let ownerItem = null;

  try {
    const userItem = await User.findOne({
      where: { id: userId }, transaction: t, lock: t.LOCK.UPDATE,
    });

    const previousRecharge = Number(userItem.nRecharge) || 0;
    const aDejaAbonnement  = previousRecharge > 0 && isTokenValid(userItem.TokenAbonemment);

    let fraisAbonnement = 0;
    let montantCredite  = amount;

    if (!aDejaAbonnement) {
      if (amount <= FRAIS_ABONNEMENT) {
        await t.rollback();
        return { ok: false, reason: "montant_trop_faible", userItem };
      }

      fraisAbonnement = FRAIS_ABONNEMENT;
      montantCredite  = amount - fraisAbonnement;

      ownerItem = await User.findOne({
        where: { email: ownerEmailRef }, transaction: t, lock: t.LOCK.UPDATE,
      });
      if (ownerItem) {
        await ownerItem.update(
          { soldNumber: (Number(ownerItem.soldNumber) || 0) + fraisAbonnement },
          { transaction: t }
        );
      }

      userItem.TokenAbonemment = jwt.sign(
        { userId: userItem.id, type: "ABONNEMENT" },
        process.env.JWT_SECRET,
        { expiresIn: "1y" }
      );
    }

    const ancienSolde   = Number(userItem.soldNumber) || 0;
    userItem.soldNumber  = ancienSolde + montantCredite;
    userItem.nRecharge   = previousRecharge + 1;
    await userItem.save({ transaction: t });

    await Transaction.create(
      {
        amount:          montantCredite,
        status:          "réussi",
        description:     aDejaAbonnement
          ? `Recharge de ${montantCredite} EC — aucun frais`
          : `Recharge de ${montantCredite} EC — abonnement activé (-${fraisAbonnement} EC)`,
        transactionType: "recharge",
        id:              userItem.id,
      },
      { transaction: t }
    );

    await Notification.create(
      {
        title:   "Recharge réussie ",
        message: aDejaAbonnement
          ? `Votre compte a été crédité de ${montantCredite} EC. Aucun frais prélevé.`
          : `Votre compte a été crédité de ${montantCredite} EC — abonnement annuel activé (-${fraisAbonnement} EC).`,
        type:    "SUCCESS",
        userId:  userItem.id,
      },
      { transaction: t }
    );

    await History.create(
      {
        type:        "Recharge",
        amount:      montantCredite,
        status:      "réussi",
        description: aDejaAbonnement
          ? `Recharge de ${montantCredite} EC`
          : `Recharge de ${montantCredite} EC + activation abonnement`,
        action:      "Recharge EC ✅",
        userId:      userItem.id,
      },
      { transaction: t }
    );

    await t.commit();
    return { ok: true, userItem, ownerItem, montantCredite, fraisAbonnement, aDejaAbonnement };

  } catch (error) {
    try { await t.rollback(); } catch (e) { void e; }
    throw error;
  }
};

/* ─── Envoi email confirmation ──────────────────────────────────────── */
const sendConfirmationEmail = async (userItem, ownerItem, amount, montantCredite) => {
  try {
    const htmlSuccess = generateSupportReceivedEmailTemplateRecharge({
      username: userItem.username,
      subject:  "Confirmation : recharge de votre compte BIM NEXT",
      amount:   montantCredite,
    });

    const recipients = [userItem.email, userItem.notificationEmail, ownerItem?.email].filter(Boolean).join(", ");

    await mailer.sendMail({
      from:    "noreply@bimreseau.com",
      to:      recipients,
      subject: `Recharge de ${amount} EC effectuée le ${new Date().toLocaleDateString()} à ${new Date().toLocaleTimeString()}`,
      html:    htmlSuccess,
    });
  } catch (emailError) {
    console.error("[recharge] Erreur email (non critique) :", emailError.message);
  }
};

/* ════════════════════════════════════════════════════════════════════════
   RECHARGE — route principale
   Body : { userId, telephone, amount, PayTypeValue, CurrencyValue }
   PayTypeValue : "AirtelMoney" | "M-Pesa" | "OrangeMoney" | "AfriMoney" | "Card"
   CurrencyValue : "USD" | "CDF"  (défaut USD)
   ════════════════════════════════════════════════════════════════════════ */
export const recharge = async (req, res) => {
  let amount         = 0;
  let userItem       = null;
  let rechargeRecord = null;

  try {
    const { amount: bodyAmount, userId, telephone, PayTypeValue, CurrencyValue } = req.body;
    amount = Number(bodyAmount);

    /* ── 1. Validation ── */
    if (!userId)    return res.status(400).json({ message: "userId est obligatoire" });
    if (!telephone) return res.status(400).json({ message: "telephone est obligatoire" });
    if (!bodyAmount || isNaN(amount) || amount <= 0)
      return res.status(400).json({ message: "Montant invalide" });

    const currency = ["USD", "CDF"].includes(String(CurrencyValue).toUpperCase())
      ? String(CurrencyValue).toUpperCase()
      : "USD";

    /* ── Si CDF : le montant saisi par l'utilisateur est en francs (c'est ce
       que FlexPay débite réellement chez lui). On convertit en EC (=USD) au
       taux en vigueur pour le crédit interne — 1 EC = 1 USD, jamais de FCFA
       affiché côté solde. `chargeAmount` (francs) part vers FlexPay, `amount`
       (EC) devient le montant réellement crédité sur le compte. ── */
    const chargeAmount = amount;
    let convertedAmount = null;
    if (currency === "CDF") {
      const cdfCurrency = await Currency.findOne({ where: { code: "CDF" } });
      const rate = Number(cdfCurrency?.rate || 0);
      if (!rate) {
        return res.status(400).json({ message: "Taux de change CDF indisponible pour le moment. Réessayez en USD." });
      }
      convertedAmount = chargeAmount;
      amount = chargeAmount / rate;

      // Le modèle exige un montant EC >= 0.01 — sans ce contrôle, un montant
      // CDF trop faible fait planter la création avec une erreur Sequelize
      // brute (500) au lieu d'un message clair.
      if (amount < 0.01) {
        const minCdf = Math.ceil(0.01 * rate);
        return res.status(400).json({
          message: `Montant trop faible. Minimum : ${minCdf} FC (≈ 0.01 EC).`,
        });
      }
    }

    const isMobile = MOBILE_MONEY_PROVIDERS.has(String(PayTypeValue));
    const isCard   = String(PayTypeValue) === "Card";

    if (!isMobile && !isCard)
      return res.status(400).json({ message: "Type de paiement invalide (AirtelMoney, M-Pesa, OrangeMoney, AfriMoney, Card)" });

    /* ── 2. Utilisateur ── */
    userItem = await User.findByPk(userId);
    if (!userItem) return res.status(404).json({ message: "Utilisateur introuvable" });

    /* ── 3. Limite quotidienne ── */
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);

    const rechargeCountToday = await TransactionRecharge.count({
      where: { id: userId, createdAt: { [Op.gte]: startOfDay } },
    });

    if (rechargeCountToday >= userItem.maxRechargeParJour) {
      return res.status(400).json({
        message: `Vous avez atteint le nombre maximum de recharges aujourd'hui (${userItem.maxRechargeParJour}). Réessayez demain.`,
      });
    }

    const reference = generateReferenceRecharge();

    /* ── 4. Enregistrement en attente ──
       IMPORTANT : on stocke le montant RÉEL (EC = USD, 1:1), identique à celui
       envoyé à FlexPay. Ne jamais appliquer de facteur d'échelle ici : un
       montant non entier (ex. 12.47) serait corrompu par un aller-retour
       ×10 / ÷10 (arrondi en deux temps → 12.47 devient 13). ── */
    rechargeRecord = await TransactionRecharge.create({
      amount:    amount,
      currency,
      convertedAmount,
      telephone,
      reference,
      id:        userId,
      status:    "pending",
    });

    /* ════════════════════════════════════════════════════════════════
       CARTE BANCAIRE → FlexPay Card V2
       Retourne une URL de redirection ; le crédit se fait via callback
       ════════════════════════════════════════════════════════════════ */
    if (isCard) {
      const cardData = await callFlexPayCard(reference, chargeAmount, currency);
      console.log("[recharge] FlexPay Card 👉", cardData);

      if (String(cardData?.code) !== "0") {
        await rechargeRecord.update({ status: "failed" });
        return res.status(400).json({
          message: "Initialisation du paiement carte échouée",
          details: cardData?.message || "Erreur inconnue",
          status:  "failed",
        });
      }

      if (cardData.orderNumber) await rechargeRecord.update({ orderNumber: cardData.orderNumber });

      return res.status(200).json({
        message:     "Redirection vers la page de paiement",
        redirectUrl: cardData.url,
        orderNumber: cardData.orderNumber,
        reference,
        currency,
        convertedAmount,
      });
    }

    /* ════════════════════════════════════════════════════════════════
       MOBILE MONEY → FlexPay Payment Service
       code=0 = requête envoyée, on attend le callback pour créditer
       ════════════════════════════════════════════════════════════════ */
    const mobileData = await callFlexPayMobile(telephone, reference, chargeAmount, currency);
    console.log("[recharge] FlexPay Mobile 👉", mobileData);

    if (String(mobileData?.code) !== "0") {
      await rechargeRecord.update({ status: "failed" });
      return res.status(400).json({
        message: "Paiement FlexPay échoué",
        details: mobileData?.message || "Erreur inconnue",
        status:  "failed",
        data :mobileData
      });
    }

    /* Sauvegarder l'orderNumber pour vérification dans le callback */
    await rechargeRecord.update({ orderNumber: mobileData.orderNumber });

    return res.status(200).json({
      message: "Demande de paiement envoyée — validez le push sur votre téléphone",
      orderNumber: mobileData.orderNumber,
      reference,
      status: "pending",
      currency,
      convertedAmount,
    });

  } catch (error) {
    // Jamais l'erreur Axios entière dans les journaux : elle contient le jeton FlexPay.
    const flexStatus = error?.response?.status;
    console.error("[recharge] Erreur :", flexStatus ? `FlexPay HTTP ${flexStatus} — ${JSON.stringify(error.response?.data ?? "").slice(0, 300)}` : error?.message);

    if (rechargeRecord) {
      try { await rechargeRecord.update({ status: "failed" }); } catch (e) { console.error(e.message); }
    }

    if (userItem) {
      try {
        await Notification.create({
          title: "Échec de la recharge ",
          message: `Votre tentative de recharge de ${amount} EC n'a pas abouti. Veuillez réessayer.`,
          type: "ERREUR", userId: userItem.id,
        });
      } catch (e) { console.error(e.message); }

      try {
        await History.create({
          type: "Recharge", amount: amount || 0, status: "échoué",
          description: "Recharge échouée", action: "Recharge EC ❌", userId: userItem.id,
        });
      } catch (e) { console.error(e.message); }
    }

    if (!res.headersSent) {
      if (flexStatus === 401 || flexStatus === 403) {
        // Jeton marchand refusé par FlexPay : à corriger côté serveur (FLEXPAY_TOKEN).
        return res.status(502).json({ message: "Le service de paiement est momentanément indisponible. Réessayez plus tard.", code: "FLEXPAY_AUTH" });
      }
      if (flexStatus) {
        return res.status(502).json({ message: "Le service de paiement n'a pas répondu correctement. Réessayez dans un instant.", code: "FLEXPAY_ERROR" });
      }
      return res.status(500).json({ message: "Erreur serveur", error: error.message });
    }
  }
};

/* ════════════════════════════════════════════════════════════════════════
   CALLBACK FlexPay — utilisé pour les paiements carte (et confirmation MM)
   FlexPay POST : { code, reference, provider_reference, orderNumber }
   Route suggérée : POST /api/recharge/callback
   ════════════════════════════════════════════════════════════════════════ */
export const flexpayCallback = async (req, res) => {
  try {
    const { code, reference } = req.body || {};
    if (!reference) return res.status(200).json({ message: "Callback ignoré — référence absente" });

    console.log("📩 [flexpayCallback] Body reçu :", JSON.stringify(req.body, null, 2));

    /* ── Verrou anti-doublon ──────────────────────────────────────────────
       FlexPay peut renvoyer plusieurs fois le même callback en quelques
       millisecondes (retry réseau). Sans verrou, plusieurs requêtes
       concurrentes lisaient TOUTES la ligne encore "pending" avant que la
       première n'ait eu le temps de la marquer "success" — chacune créditait
       alors le compte séparément (un seul paiement de 117 EC crédité 5 fois
       d'affilée dans un cas réel). `SELECT ... FOR UPDATE` sérialise les
       requêtes concurrentes sur cette même ligne : la 2e n'avance qu'une
       fois la 1re committée, et retrouve alors le statut déjà "success". ── */
    const lockTx = await sequelize.transaction();
    let rechargeRecord;
    try {
      rechargeRecord = await TransactionRecharge.findOne({
        where: { reference },
        transaction: lockTx,
        lock: lockTx.LOCK.UPDATE,
      });

      const announcesSuccess = String(code) === "0";
      /* Un succès peut arriver après que la recharge a été marquée « failed »
         (expirée au bout de 10 min, fenêtre fermée…) : l'argent a quand même
         été débité, on doit pouvoir la créditer. Jamais deux fois : « success »
         reste définitif. */
      const open = rechargeRecord && (rechargeRecord.status === "pending" || (announcesSuccess && rechargeRecord.status === "failed"));
      if (!open) {
        await lockTx.commit();
        console.log("⚠️  [flexpayCallback] Transaction non trouvée ou déjà traitée — ref:", reference);
        return res.status(200).json({ message: "Transaction non trouvée ou déjà traitée" });
      }

      /* Cette route est publique (FlexPay l'appelle sans jeton) : son contenu
         seul ne prouve rien. Avant de créditer, on demande à FlexPay si le
         paiement est réellement réussi pour cette référence. */
      if (announcesSuccess) {
        const orderRef = rechargeRecord.orderNumber || req.body.orderNumber;
        let paid = false;
        try {
          if (orderRef) paid = isFlexPayPaid(await checkFlexPayTransaction(orderRef), reference);
        } catch (e) {
          console.error("[flexpayCallback] Vérification FlexPay impossible :", e.message);
        }
        if (!paid) {
          await lockTx.commit();
          console.log(`⏳ [flexpayCallback] Succès annoncé mais non confirmé par FlexPay — ref: ${reference}`);
          return res.status(200).json({ message: "Callback reçu — paiement non confirmé par FlexPay" });
        }
        if (!rechargeRecord.orderNumber && orderRef) await rechargeRecord.update({ orderNumber: orderRef }, { transaction: lockTx });
      }

      /* ── Callback dit annulation/échec (user a appuyé Annuler sur son tel) ── */
      if (String(code) !== "0") {
        await rechargeRecord.update({ status: "failed" }, { transaction: lockTx });
        await lockTx.commit();
        console.log(`❌ [flexpayCallback] Annulé/Échec — code: ${code} — ref: ${reference}`);
        try {
          await Notification.create({
            title: "Recharge annulée ",
            message: "Vous avez annulé la recharge. Aucun montant n'a été débité.",
            type: "ERREUR", userId: rechargeRecord.id,
          });
        } catch (e) { console.error(e.message); }
        try {
          await History.create({
            type: "Recharge", amount: rechargeRecord.amount || 0, status: "échoué",
            description: "Recharge annulée par l'utilisateur",
            action: "Recharge EC ❌", userId: rechargeRecord.id,
          });
        } catch (e) { console.error(e.message); }
        emitToUser(rechargeRecord.id, "recharge:cancelled", { reference });
        console.log(`📤 [flexpayCallback] Socket "recharge:cancelled" émis → userId: ${rechargeRecord.id}`);
        return res.status(200).json({ message: "Callback reçu — recharge annulée" });
      }

      /* ── Callback code=0 → FlexPay confirme le paiement → on marque le
         succès ET on relâche le verrou avant de créditer (créditBim ouvre
         sa propre transaction ; pas besoin de garder ce verrou pendant). ── */
      await rechargeRecord.update({ status: "success" }, { transaction: lockTx });
      await lockTx.commit();
      console.log(`✅ [flexpayCallback] Succès confirmé — code: ${code} — ref: ${reference}`);
    } catch (lockErr) {
      await lockTx.rollback();
      throw lockErr;
    }

    const rawAmount = Number(rechargeRecord.amount);

    let creditResult;
    try {
      creditResult = await creditBim(rechargeRecord.id, rawAmount, OWNER_EMAIL);
    } catch (error) {
      console.error("[flexpayCallback] Erreur crédit BIM :", error);
      emitToUser(rechargeRecord.id, "recharge:failed", { reference });
      return res.status(200).json({ message: "Callback reçu — erreur interne crédit" });
    }

    if (creditResult.ok) {
      const { userItem, ownerItem, montantCredite } = creditResult;
      const payload = { montantCredite, solde: userItem.soldNumber, reference };
      console.log(`💰 [flexpayCallback] Compte crédité — userId: ${rechargeRecord.id} — montant: ${montantCredite} EC — nouveau solde: ${userItem.soldNumber}`);
      emitToUser(rechargeRecord.id, "recharge:success", payload);
      console.log(`📤 [flexpayCallback] Socket "recharge:success" émis →`, JSON.stringify(payload, null, 2));
      sendConfirmationEmail(userItem, ownerItem, rawAmount, montantCredite);
      notifyBimAdmins(
        "💰 Nouvelle recharge",
        `${userItem.username ?? "Un utilisateur"} a rechargé ${montantCredite} EC.`
      ).catch(() => {});
      emitToAdmin('admin:activity', {
        kind: 'recharge',
        title: 'Recharge effectuée',
        message: `${userItem.username ?? "Un utilisateur"} a rechargé ${montantCredite} EC.`,
        amount: montantCredite,
        reference,
        createdAt: new Date().toISOString(),
      });
    }

    return res.status(200).json({ message: "Callback traité — compte crédité" });

  } catch (error) {
    console.error("[flexpayCallback] Erreur :", error);
    return res.status(200).json({ message: "Erreur serveur callback" });
  }
};

/* ════════════════════════════════════════════════════════════════════════
   APPROVE / CANCEL / DECLINE — redirections FlexPay carte (WebView mobile)
   FlexPay redirige le navigateur vers ces URLs après paiement carte.
   Le serveur émet un event socket à l'app mobile puis ferme la WebView.
   Routes :
     GET /api/transactions/recharge/approved/:reference
     GET /api/transactions/recharge/cancel/:reference
     GET /api/transactions/recharge/decline/:reference
   ════════════════════════════════════════════════════════════════════════ */

const webviewClosePage = (title, message, color) => `
<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;display:flex;align-items:center;justify-content:center;
min-height:100vh;background:#f5f5f5;font-family:sans-serif}
.box{text-align:center;padding:32px;background:#fff;border-radius:16px;
box-shadow:0 2px 12px rgba(0,0,0,.1);max-width:320px}
h2{color:${color};margin-bottom:8px}p{color:#555;font-size:14px}</style>
</head><body><div class="box"><h2>${title}</h2><p>${message}</p>
<p style="font-size:12px;color:#aaa;margin-top:16px">Vous pouvez fermer cette fenêtre.</p>
</div><script>setTimeout(()=>window.close(),2000)</script></body></html>`;

export const flexpayApproved = async (req, res) => {
  const { reference } = req.params;
  try {
    const record = await TransactionRecharge.findOne({ where: { reference } });
    if (record) emitToUser(record.id, "recharge:approved", { reference });
  } catch (e) { console.error("[flexpayApproved]", e.message); }
  res.send(webviewClosePage("Paiement reçu ✅", "Votre paiement a été accepté.", "#4caf50"));
};

export const flexpayCancel = async (req, res) => {
  const { reference } = req.params;
  try {
    const record = await TransactionRecharge.findOne({ where: { reference } });
    if (record) {
      await record.update({ status: "failed" });
      emitToUser(record.id, "recharge:cancelled", { reference });
    }
  } catch (e) { console.error("[flexpayCancel]", e.message); }
  res.send(webviewClosePage("Paiement annulé", "Vous avez annulé le paiement.", "#ff9800"));
};

export const flexpayDecline = async (req, res) => {
  const { reference } = req.params;
  try {
    const record = await TransactionRecharge.findOne({ where: { reference } });
    if (record) {
      await record.update({ status: "failed" });
      emitToUser(record.id, "recharge:declined", { reference });
      await Notification.create({
        title:   "Paiement refusé ",
        message: "Votre paiement par carte a été refusé. Veuillez réessayer.",
        type:    "ERREUR",
        userId:  record.id,
      }).catch(() => {});
    }
  } catch (e) { console.error("[flexpayDecline]", e.message); }
  res.send(webviewClosePage("Paiement refusé ❌", "Votre paiement a été refusé.", "#f44336"));
};

/* ════════════════════════════════════════════════════════════════════════
   VERIFY PAYMENT — appelé par le client après timeout d'attente
   Permet de vérifier manuellement si le paiement a été confirmé par FlexPay
   et de créditer le compte si c'est le cas.
   Body : { reference }
   ════════════════════════════════════════════════════════════════════════ */
export const verifyPayment = async (req, res) => {
  try {
    const { reference } = req.body;
    if (!reference) return res.status(400).json({ message: "reference est obligatoire" });

    const rechargeRecord = await TransactionRecharge.findOne({ where: { reference } });

    if (!rechargeRecord) {
      return res.status(404).json({ message: "Transaction introuvable", status: "not_found" });
    }

    if (rechargeRecord.status === "success") {
      const existingUser = await User.findByPk(rechargeRecord.id);
      return res.status(200).json({ message: "Transaction déjà créditée", status: "already_done", solde: existingUser?.soldNumber });
    }

    const orderRef = rechargeRecord.orderNumber;
    const ageMs = Date.now() - new Date(rechargeRecord.createdAt).getTime();

    /* Recharge marquée « failed » : on redemande quand même à FlexPay pendant
       24 h, au cas où le paiement aurait abouti après coup (client débité). */
    if (rechargeRecord.status === "failed" && (!orderRef || ageMs > 24 * 60 * 60 * 1000)) {
      emitToUser(rechargeRecord.id, "recharge:cancelled", { reference });
      return res.status(200).json({ message: "Transaction annulée", status: "cancelled" });
    }
    const wasFailed = rechargeRecord.status === "failed";

    if (!orderRef) {
      return res.status(200).json({ message: "orderNumber manquant, vérification impossible", status: "pending" });
    }

    let checkData;
    try {
      checkData = await checkFlexPayTransaction(orderRef);
      console.log("[verifyPayment] FlexPay check 👉", JSON.stringify(checkData));
    } catch (e) {
      console.error("[verifyPayment] Erreur check FlexPay :", e.message);
      return res.status(500).json({ message: "Impossible de contacter FlexPay", status: "error" });
    }

    const txStatus  = String(checkData?.transaction?.status ?? "");
    const outerCode = String(checkData?.code ?? "");

    console.log("[verifyPayment] outerCode =", outerCode, "| txStatus =", txStatus);

    const expired = ageMs > 10 * 60 * 1000;
    const stillWaiting = () => {
      if (wasFailed) {
        emitToUser(rechargeRecord.id, "recharge:cancelled", { reference });
        return res.status(200).json({ message: "Transaction annulée", status: "cancelled", data: checkData });
      }
      return null;
    };

    /* code ≠ 0 : FlexPay ne connaît pas (encore) la transaction. Ce n'est pas un
       refus : on attend, et on n'abandonne qu'après 10 minutes. */
    if (outerCode !== "0" || !checkData?.transaction) {
      const done = stillWaiting();
      if (done) return done;
      if (expired) {
        await rechargeRecord.update({ status: "failed" });
        emitToUser(rechargeRecord.id, "recharge:cancelled", { reference });
        return res.status(200).json({ message: "Transaction expirée (10 min)", status: "cancelled", data: checkData });
      }
      return res.status(200).json({ message: "Paiement pas encore confirmé", status: "pending", data: checkData });
    }

    /* La transaction renvoyée doit être celle de cette recharge. */
    if (checkData.transaction.reference && String(checkData.transaction.reference) !== String(reference)) {
      console.error("[verifyPayment] Référence FlexPay différente :", checkData.transaction.reference, "≠", reference);
      return res.status(200).json({ message: "Paiement pas encore confirmé", status: wasFailed ? "cancelled" : "pending" });
    }

    /* txStatus (doc FlexPay) : "0" = succès ; "1" = transaction non aboutie (échec confirmé) ;
       absent/vide = pas encore de statut côté FlexPay → toujours en attente du push opérateur */
    if (txStatus === "1") {
      if (!wasFailed) await rechargeRecord.update({ status: "failed" });
      emitToUser(rechargeRecord.id, "recharge:cancelled", { reference });
      return res.status(200).json({ message: "Paiement refusé par l'opérateur", status: "cancelled", data: checkData });
    }

    /* Paiement encore en attente chez l'opérateur — on expire après 10 min */
    if (txStatus !== "0") {
      const done = stillWaiting();
      if (done) return done;
      if (expired) {
        await rechargeRecord.update({ status: "failed" });
        emitToUser(rechargeRecord.id, "recharge:cancelled", { reference });
        return res.status(200).json({ message: "Transaction expirée (10 min)", status: "cancelled", data: checkData });
      }
      return res.status(200).json({ message: "Paiement pas encore confirmé", status: "pending", data: checkData });
    }

    /* Paiement confirmé → on crédite, avec le même verrou anti-doublon que
       flexpayCallback (un double-tap sur "Vérifier", ou une course avec le
       callback FlexPay qui arrive au même moment, pourraient sinon créditer
       deux fois la même recharge). ── */
    const verifyLockTx = await sequelize.transaction();
    let lockedRecord;
    try {
      lockedRecord = await TransactionRecharge.findOne({
        where: { reference },
        transaction: verifyLockTx,
        lock: verifyLockTx.LOCK.UPDATE,
      });
      if (!lockedRecord || lockedRecord.status === "success") {
        await verifyLockTx.commit();
        const existingUser = await User.findByPk(rechargeRecord.id);
        return res.status(200).json({ message: "Transaction déjà traitée", status: "already_done", solde: existingUser?.soldNumber });
      }
      await lockedRecord.update({ status: "success" }, { transaction: verifyLockTx });
      await verifyLockTx.commit();
    } catch (lockErr) {
      await verifyLockTx.rollback();
      throw lockErr;
    }

    const rawAmount = Number(lockedRecord.amount);

    let creditResult;
    try {
      creditResult = await creditBim(rechargeRecord.id, rawAmount, OWNER_EMAIL);
    } catch (error) {
      console.error("[verifyPayment] Erreur crédit BIM :", error);
      return res.status(500).json({ message: "Erreur lors du crédit du compte", status: "error" });
    }

    if (creditResult.ok) {
      const { userItem, ownerItem, montantCredite } = creditResult;
      emitToUser(rechargeRecord.id, "recharge:success", {
        montantCredite,
        solde: userItem.soldNumber,
        reference,
      });
      sendConfirmationEmail(userItem, ownerItem, rawAmount, montantCredite);
      return res.status(200).json({ message: "Compte crédité avec succès", status: "success", montantCredite, solde: userItem.soldNumber, data: checkData });
    }

    return res.status(200).json({ message: "Erreur lors du crédit", status: "error", data: checkData });

  } catch (error) {
    console.error("[verifyPayment] Erreur :", error);
    return res.status(500).json({ message: "Erreur serveur", status: "error" });
  }
};
