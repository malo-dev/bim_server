/* eslint-disable no-undef */
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { User, Role, BranchTrack, Commerce, Company, BusinessCategory, Order, Transaction, UserSOS, TransactionRecharge, Chauffeur, Livreur } from '../models/index.js';
import sequelize from '../config/database.js';
import { Op } from 'sequelize';
import crypto from 'crypto';
import { mailer, sendEmail } from '../utils/sendEmail.utils.js';
import { emitSOSAlert, emitToUser, getIO } from '../services/socket.service.js';
import { sendPushNotification, claimPushToken } from '../services/pushNotification.service.js';
import path from 'path';
import fs from 'fs';
import { generateNewLoginAlertEmailTemplate,generateTransactionPasswordEmailTemplate, generateOtpEmailTemplate, generateOtpEmailTemplateActivated, generatePasswordResetEmailTemplate } from '../utils/templateMails.util.js';
import { generateAccountNumber,generateAccountNumberAgent} from '../utils/generateAccountNumber.util.js';
import { generatePassword6Digits,getFormattedDateTime} from '../utils/calculFrais.util.js';
import { getDateRangeByPeriod } from '../utils/getDateRangeByPeriod.util.js';
import { parseLocalDayStart, parseLocalDayEnd } from '../utils/dateRange.util.js';
import { creditBim, OWNER_EMAIL } from './recharge.controller.js';
import { notifyBimAdmins } from '../services/bimAdminNotify.service.js';
import { isBimAdminUserId } from '../utils/bimAdmin.util.js';
const generateOtp = () => {
  return Math.floor(100000 + Math.random() * 900000).toString(); // OTP 6 chiffres
};


const register = async (req, res) => {
  const { username, email, password, privacyAcceptedAt } = req.body;
  try {
    const existingUser = await User.findOne({ where: { email } });
    if (existingUser) {
      return res.status(400).json({ message: 'E-mail déjà utilisé' });
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const otp = generateOtp();
    const otpExpires = new Date(Date.now() + 30 * 60 * 1000);

    const newUser = await User.create({
      username,
      email,
      password: hashedPassword,
      otp,
      otpExpires,
      isActive: false,
      accountNumber: String(generateAccountNumber()),
      privacyAcceptedAt: privacyAcceptedAt ? new Date(privacyAcceptedAt) : new Date()
    });

    
    await mailer.sendMail({
      from: 'noreply@bimreseau.com',
      to: email,
      subject: 'Activation de votre compte Bim',
      html: generateOtpEmailTemplate(username,otp),
    });


    res.status(201).json({
      message: 'Utilisateur enregistré avec succès. Veuillez vérifier votre email pour l’OTP.',
      user: { id: newUser.id, username: newUser.username, email: newUser.email },
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ── Inscription sans friction : créée silencieusement à la fin de l'onboarding,
// sans email ni mot de passe réels. Si un téléphone est fourni et correspond à
// un compte existant (rapide ou traditionnel), on le retrouve au lieu d'en
// créer un nouveau. Risque assumé : aucune vérification SMS n'existe dans ce
// backend, donc cette récupération par téléphone n'est qu'une correspondance
// de texte, sans preuve de possession du numéro.
const generateQuickUsername = () => `quick_${crypto.randomBytes(3).toString('hex')}`;
const generateQuickEmail = () => `quick_${crypto.randomBytes(8).toString('hex')}@bimreseau.com`;

const quickAccess = async (req, res) => {
  const { telephone, password, deviceModel, deviceBrand, mustExist, fullName, email } = req.body;
  const cleanPhone = telephone ? String(telephone).trim() : null;
  // Nouveau parcours d'inscription (design BIM NEXT) : nom complet + e-mail
  // facultatifs, saisis à l'étape « Complète ton profil ».
  const cleanName = fullName ? String(fullName).trim().slice(0, 100) : null;
  const cleanEmail = email ? String(email).trim().toLowerCase() : null;
  if (cleanEmail && !/^\S+@\S+\.\S+$/.test(cleanEmail)) {
    return res.status(400).json({ message: "Cette adresse e-mail n'est pas valide." });
  }
  // IP du client — derrière un proxy/load balancer, x-forwarded-for porte la
  // vraie IP d'origine (la première de la liste), sinon req.ip suffit.
  const requestIp = (req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.ip || null;

  try {
    // `telephone` n'est pas unique (plusieurs comptes "rapides" peuvent avoir
    // été créés avec le même numéro, ou un numéro peut être recyclé entre
    // deux personnes) — en cas de doublon, on retrouve le compte le plus
    // récemment actif (updatedAt est mis à jour à chaque connexion), pas un
    // compte arbitraire.
    let user = cleanPhone
      ? await User.findOne({ where: { telephone: cleanPhone }, order: [['updatedAt', 'DESC']] })
      : null;
    let isNewAccount = false;

    // Écran "Déjà client" de l'app : on ne doit jamais créer un compte
    // fantôme si l'utilisateur s'est trompé de numéro — on le signale
    // clairement plutôt que de créer silencieusement un nouveau compte vide.
    if (!user && mustExist) {
      return res.status(404).json({
        message: "Ce numéro est introuvable. Vérifiez le numéro ou créez un nouveau compte.",
      });
    }

    // Écran "Nouveau compte" : un `password` n'est envoyé que depuis ce
    // chemin (voir SecurityPasswordStep côté app) — si ce numéro appartient
    // déjà à quelqu'un, on refuse plutôt que de connecter silencieusement
    // cette personne au compte existant d'un autre (le mot de passe choisi
    // ne serait alors même jamais pris en compte).
    if (user && password) {
      return res.status(409).json({
        message: "Ce numéro est déjà associé à un autre compte. Connectez-vous avec « Déjà client » ou utilisez un autre numéro.",
      });
    }

    if (!user && cleanEmail) {
      const emailTaken = await User.findOne({ where: { email: cleanEmail } });
      if (emailTaken) {
        return res.status(409).json({
          message: "Cette adresse e-mail est déjà utilisée par un autre compte.",
        });
      }
    }

    if (!user) {
      let created = false;
      let attempts = 0;
      while (!created && attempts < 5) {
        attempts++;
        try {
          // Mot de passe de sécurité choisi par l'utilisateur à l'inscription
          // (nouvel écran d'onboarding) ; à défaut (anciens appels), un mot
          // de passe aléatoire que l'utilisateur ne verra jamais.
          const chosenPassword = !!(password && String(password).trim().length >= 4);
          const rawPassword = chosenPassword
            ? String(password).trim()
            : crypto.randomBytes(24).toString('hex');
          const hashedPassword = await bcrypt.hash(rawPassword, 10);
          user = await User.create({
            username: cleanName || generateQuickUsername(),
            fullname: cleanName || null,
            passwordSetByUser: chosenPassword,
            // Un e-mail réel n'est utilisé qu'au premier essai : en cas de
            // collision (course entre deux inscriptions) on retombe sur un
            // e-mail synthétique plutôt que d'échouer.
            email: (cleanEmail && attempts === 1) ? cleanEmail : generateQuickEmail(),
            notificationEmail: cleanEmail || null,
            password: hashedPassword,
            telephone: cleanPhone,
            isActive: true,
            isQuickAccount: true,
            accountNumber: String(generateAccountNumber()),
            privacyAcceptedAt: new Date(),
            lastIp: requestIp,
            deviceModel: deviceModel || null,
            deviceBrand: deviceBrand || null,
          });
          created = true;
        } catch (e) {
          if (e.name !== 'SequelizeUniqueConstraintError') throw e;
          // Collision d'email synthétique (improbable) — on retente avec un nouveau.
        }
      }
      if (!created) {
        return res.status(500).json({ message: 'Erreur serveur, veuillez réessayer.' });
      }
      isNewAccount = true;
    }

    if (!user.isActive) {
      return res.status(409).json({
        message: "Ce compte n'est pas activé. Contactez le support BIM NEXT.",
      });
    }

    // Ce compte était déjà connecté ailleurs (refreshToken jamais effacé par
    // une déconnexion) — on autorise tout de même cette nouvelle connexion
    // (comptes "rapides" = plusieurs appareils légitimes dans la durée), mais
    // on alerte l'appareil déjà connecté : push (toujours) + socket (s'il est
    // ouvert en ce moment) avec un bouton "ce n'est pas moi" côté app.
    if (!isNewAccount && user.refreshToken) {
      emitToUser(user.id, 'auth:new_device_login', {
        deviceModel: deviceModel || null,
        deviceBrand: deviceBrand || null,
        at: new Date().toISOString(),
      });
      if (user.expoPushToken) {
        sendPushNotification(
          user.expoPushToken,
          '⚠️ Nouvelle connexion détectée',
          "Votre compte BIM NEXT vient d'être utilisé depuis un autre appareil. Si ce n'est pas vous, ouvrez l'app pour sécuriser votre compte."
        ).catch(() => {});
      }
    }

    const payload = { userId: user.id, email: user.email };
    let token, refreshToken;
    if (user.isQuickAccount) {
      payload.accountType = 'quick';
      refreshToken = jwt.sign(payload, process.env.JWT_REFRESH_SECRET, { expiresIn: '3650d' });
      token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '180d' });
    } else {
      // Compte traditionnel retrouvé via son téléphone : session identique à /auth/login.
      refreshToken = jwt.sign(payload, process.env.JWT_REFRESH_SECRET, { expiresIn: '3650d' });
      token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '2h' });
    }

    await user.update({
      refreshToken,
      Token: token,
      lastIp: requestIp || user.lastIp,
      deviceModel: deviceModel || user.deviceModel,
      deviceBrand: deviceBrand || user.deviceBrand,
    });

    if (isNewAccount) {
      notifyBimAdmins('🆕 Nouveau compte', `Un nouvel utilisateur vient de s'inscrire (${user.username}).`).catch(() => {});
    }

    // Un chauffeur garde son compte client normal (même téléphone) — on
    // signale ici qu'un profil chauffeur existe pour que l'app redirige
    // directement vers l'Espace Chauffeur au lieu de l'accueil classique.
    const chauffeur = isNewAccount ? null : await Chauffeur.findOne({ where: { userId: user.id } });

    return res.status(200).json({
      message: isNewAccount ? 'Compte créé avec succès' : 'Compte retrouvé avec succès',
      token,
      refreshToken,
      userId: user.id,
      isNewAccount,
      isQuickAccount: user.isQuickAccount,
      isChauffeur: !!chauffeur,
      chauffeurStatus: chauffeur?.status ?? null,
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};



// ── Connexion par numéro + mot de passe (écran « Bon retour sur BIMNEXT ») ──
// Contrairement à /quick-access (simple correspondance du numéro), on vérifie
// ici le mot de passe choisi à l'inscription. Plusieurs comptes peuvent
// partager un numéro : on essaie chacun, du plus récemment actif au plus ancien.
//
// Ancien compte rapide (créé avec le numéro seul, sans mot de passe choisi) :
// si aucun compte de ce numéro n'a de mot de passe choisi, on répond 401
// PASSWORD_SETUP_REQUIRED avec un jeton court (15 min) qui permet uniquement
// d'appeler /auth/setup-password pour créer le mot de passe.
const issuePhoneSession = async (user, { requestIp, deviceModel, deviceBrand }) => {
  if (user.refreshToken) {
    emitToUser(user.id, 'auth:new_device_login', {
      deviceModel: deviceModel || null,
      deviceBrand: deviceBrand || null,
      at: new Date().toISOString(),
    });
    if (user.expoPushToken) {
      sendPushNotification(
        user.expoPushToken,
        '⚠️ Nouvelle connexion détectée',
        "Votre compte BIM NEXT vient d'être utilisé depuis un autre appareil. Si ce n'est pas vous, ouvrez l'app pour sécuriser votre compte."
      ).catch(() => {});
    }
  }

  const payload = { userId: user.id, email: user.email };
  let token, refreshToken;
  if (user.isQuickAccount) {
    payload.accountType = 'quick';
    refreshToken = jwt.sign(payload, process.env.JWT_REFRESH_SECRET, { expiresIn: '3650d' });
    token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '180d' });
  } else {
    refreshToken = jwt.sign(payload, process.env.JWT_REFRESH_SECRET, { expiresIn: '3650d' });
    token = jwt.sign(payload, process.env.JWT_SECRET, { expiresIn: '2h' });
  }

  await user.update({
    refreshToken,
    Token: token,
    lastIp: requestIp || user.lastIp,
    deviceModel: deviceModel || user.deviceModel,
    deviceBrand: deviceBrand || user.deviceBrand,
  });

  const chauffeur = await Chauffeur.findOne({ where: { userId: user.id } });

  return {
    token,
    refreshToken,
    userId: user.id,
    isNewAccount: false,
    isQuickAccount: user.isQuickAccount,
    isChauffeur: !!chauffeur,
    chauffeurStatus: chauffeur?.status ?? null,
  };
};

const PASSWORD_SETUP_PURPOSE = 'password-setup';

const phoneLogin = async (req, res) => {
  const { telephone, password, deviceModel, deviceBrand } = req.body;
  const cleanPhone = telephone ? String(telephone).trim() : '';
  const requestIp = (req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.ip || null;

  if (!cleanPhone) {
    return res.status(400).json({ message: 'Entrez votre numéro de téléphone.' });
  }

  try {
    const candidates = await User.findAll({
      where: { telephone: cleanPhone },
      order: [['updatedAt', 'DESC']],
    });
    if (!candidates.length) {
      return res.status(404).json({
        message: "Ce numéro est introuvable. Vérifiez le numéro ou créez un nouveau compte.",
      });
    }

    let user = null;
    if (password) {
      for (const c of candidates) {
        if (c.password && await bcrypt.compare(String(password), c.password)) { user = c; break; }
      }
    }

    if (!user) {
      // Aucun compte de ce numéro n'a de mot de passe choisi → ancien compte
      // rapide : on l'envoie vers l'écran « crée ton nouveau mot de passe ».
      const anyChosen = candidates.some((c) => c.passwordSetByUser);
      const legacy = !anyChosen ? candidates.find((c) => c.isActive) : null;
      if (legacy) {
        const setupToken = jwt.sign(
          { userId: legacy.id, purpose: PASSWORD_SETUP_PURPOSE },
          process.env.JWT_SECRET,
          { expiresIn: '15m' }
        );
        return res.status(401).json({
          code: 'PASSWORD_SETUP_REQUIRED',
          message: 'Veuillez créer un nouveau mot de passe pour accéder à votre compte.',
          setupToken,
        });
      }
      if (!password) {
        return res.status(400).json({ message: 'Entrez votre mot de passe.' });
      }
      return res.status(401).json({ message: 'Mot de passe incorrect.' });
    }
    if (!user.isActive) {
      return res.status(409).json({ message: "Ce compte n'est pas activé. Contactez le support BIM NEXT." });
    }

    const session = await issuePhoneSession(user, { requestIp, deviceModel, deviceBrand });
    return res.status(200).json({ message: 'Connexion réussie', ...session });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ── Création du mot de passe d'un ancien compte rapide ──
// Appelé avec le jeton renvoyé par /phone-login (PASSWORD_SETUP_REQUIRED).
// Le mot de passe n'est accepté qu'une fois : dès que passwordSetByUser est
// vrai, le jeton ne sert plus à rien.
const setupPassword = async (req, res) => {
  const { setupToken, newPassword, deviceModel, deviceBrand } = req.body;
  const requestIp = (req.headers['x-forwarded-for']?.split(',')[0].trim()) || req.ip || null;

  if (!/^\d{6}$/.test(String(newPassword ?? ''))) {
    return res.status(400).json({ message: 'Le mot de passe doit contenir exactement 6 chiffres.' });
  }

  let decoded;
  try {
    decoded = jwt.verify(String(setupToken ?? ''), process.env.JWT_SECRET);
  } catch {
    return res.status(401).json({ message: 'Lien expiré. Reconnectez-vous avec votre numéro.' });
  }
  if (decoded?.purpose !== PASSWORD_SETUP_PURPOSE) {
    return res.status(401).json({ message: 'Jeton invalide.' });
  }

  try {
    const user = await User.findByPk(decoded.userId);
    if (!user || !user.isActive) {
      return res.status(404).json({ message: 'Compte introuvable ou désactivé.' });
    }
    if (user.passwordSetByUser) {
      return res.status(409).json({ message: 'Ce compte a déjà un mot de passe. Connectez-vous avec celui-ci.' });
    }

    await user.update({
      password: await bcrypt.hash(String(newPassword), 10),
      passwordSetByUser: true,
      loginAttempts: 0,
      lockUntil: null,
    });

    const session = await issuePhoneSession(user, { requestIp, deviceModel, deviceBrand });
    return res.status(200).json({ message: 'Mot de passe créé', ...session });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};



const createAgent = async (req, res) => {
  const { username, email, password } = req.body;
  try {
    const existingUser = await User.findOne({ where: { email } });
    if (existingUser) {
      return res.status(400).json({ message: 'E-mail déjà utilisé' });
    }
    const hashedPassword = await bcrypt.hash(password, 10);
    const otp = generateOtp();
    const otpExpires = new Date(Date.now() + 30 * 60 * 1000);

    const newUser = await User.create({
      username,
      email,
      password: hashedPassword,
      otp,
      otpExpires,
      isActive: true,
      isAgent :true,
      accountNumber: String(generateAccountNumberAgent())
    });

    
    await mailer.sendMail({
      from: 'noreply@bimreseau.com',
      to: email,
      subject: 'Activation de votre compte Bim',
      html: generateOtpEmailTemplate(username,otp),
    });


    res.status(201).json({
      message: 'Utilisateur enregistré avec succès. Veuillez vérifier votre email pour l’OTP.',
      user: { id: newUser.id, username: newUser.username, email: newUser.email },
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// Session Espace Livreur (même jeton que /livreur/login) pour un compte ayant
// un profil livreur actif — permet à l'écran de connexion principal de
// rediriger directement vers l'Espace Livreur.
const buildLivreurSession = async (user) => {
  const livreur = await Livreur.findOne({
    where: { userId: user.id, status: 'active' },
    include: [{ model: Company, as: 'company', attributes: ['companyId', 'name', 'logo'] }],
  });
  if (!livreur) return null;
  const livreurToken = jwt.sign(
    { userId: user.id, email: user.email, livreurId: livreur.livreurId, isLivreur: true },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
  return {
    livreurToken,
    livreurUser: {
      id: user.id, username: user.username, email: user.email, imageUrl: user.imageUrl,
      livreur: {
        livreurId: livreur.livreurId,
        status: livreur.status,
        rating: livreur.rating,
        ratingCount: livreur.ratingCount,
        isOnline: livreur.isOnline,
        company: livreur.company,
      },
    },
  };
};

const login = async (req, res) => {
  const { password, device, location, appVersion } = req.body;
  const email = req.body.email ? String(req.body.email).trim() : '';
  try {
    const user = await User.findOne({ where: { email } })
      || await User.findOne({ where: { email: email.toLowerCase() } });
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }

    // Les administrateurs BIM ne sont jamais verrouillés ni désactivés par les
    // tentatives incorrectes (cela bloquait l'Espace Gestion / admin-bim).
    const isAdmin = await isBimAdminUserId(user.id);

    // Verrou temporaire après 3 tentatives incorrectes : 15 minutes, puis le
    // compte se débloque tout seul.
    if (!isAdmin && user.lockUntil && new Date(user.lockUntil) > new Date()) {
      const minutes = Math.max(1, Math.ceil((new Date(user.lockUntil) - Date.now()) / 60000));
      return res.status(423).json({
        message: `Trop de tentatives incorrectes. Réessayez dans ${minutes} minute${minutes > 1 ? 's' : ''}, ou réinitialisez votre mot de passe.`,
        locked: true,
        retryInMinutes: minutes,
      });
    }
    // Verrou expiré : on le lève. Les comptes désactivés par l'ANCIENNE règle
    // (désactivation après 3 essais, reconnaissable à lockUntil renseigné) sont
    // réactivés ; un compte désactivé par un admin n'a pas de lockUntil.
    if (user.lockUntil && new Date(user.lockUntil) <= new Date()) {
      await user.update({ loginAttempts: 0, lockUntil: null, ...(user.isActive ? {} : { isActive: true }) });
    }

    // Compte inactif
    if (!user.isActive && !isAdmin) {
      return res.status(409).json({
        message: "Ce compte n'est pas encore activé. Contactez le support BIM NEXT pour l'activer.",
      });
    }

    const isPasswordValid = !!password && await bcrypt.compare(String(password), user.password);

    if (!isPasswordValid) {
      // Mot de passe livreur saisi sur l'écran principal → connexion directe
      // à l'Espace Livreur (sans compter de tentative incorrecte).
      const livreurRow = password
        ? await Livreur.findOne({ where: { userId: user.id, status: 'active' }, attributes: ['livreurPassword'] })
        : null;
      if (livreurRow?.livreurPassword && await bcrypt.compare(String(password), livreurRow.livreurPassword)) {
        const livreurSession = await buildLivreurSession(user);
        if (livreurSession) {
          return res.status(200).json({ message: 'Connexion livreur réussie', space: 'livreur', livreurOnly: true, userId: user.id, ...livreurSession });
        }
      }

      if (isAdmin) {
        return res.status(401).json({ message: 'Mot de passe incorrect' });
      }

      const newAttempts = (user.loginAttempts || 0) + 1;

      if (newAttempts >= 3) {
        // Verrou de 15 minutes seulement (le compte n'est plus désactivé).
        await user.update({
          loginAttempts: 0,
          lockUntil: new Date(Date.now() + 15 * 60 * 1000),
        });
        return res.status(423).json({
          message: 'Trop de tentatives incorrectes : compte bloqué pendant 15 minutes. Réessayez ensuite, ou réinitialisez votre mot de passe.',
          locked: true,
          retryInMinutes: 15,
        });
      }

      await user.update({ loginAttempts: newAttempts });
      return res.status(401).json({
        message: 'Mot de passe incorrect',
        remainingAttempts: 3 - newAttempts,
      });
    }

    // Mot de passe correct — réinitialiser compteur de tentatives
    const refreshToken = jwt.sign(
      { userId: user.id, email: user.email },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: '3650d' }
    );
    const token = jwt.sign({ userId: user.id, email: user.email }, process.env.JWT_SECRET, {
      expiresIn: '2h',
    });

    await user.update({
      refreshToken, Token: token, loginAttempts: 0, lockUntil: null,
      ...(isAdmin && !user.isActive ? { isActive: true } : {}),
    });

    // Récupération du rôle réel et du companyId
    const userRoleRecord = await sequelize.models.UserRole.findOne({ where: { userId: user.id } });
    let roleName = null;
    let companyId = null;
    if (userRoleRecord) {
      const roleRecord = await Role.findByPk(userRoleRecord.roleId);
      roleName = roleRecord?.name ?? null;
      companyId = userRoleRecord.companyId ?? null;
    }
    if (isAdmin) roleName = 'BIM';

    // Espace vers lequel l'app doit rediriger : admin > livreur > chauffeur > client.
    const chauffeur = await Chauffeur.findOne({ where: { userId: user.id } });
    const livreurSession = isAdmin ? null : await buildLivreurSession(user);
    const space = isAdmin ? 'gestion'
      : livreurSession ? 'livreur'
      : (chauffeur && chauffeur.status !== 'rejected') ? 'chauffeur'
      : 'client';

    // Email alerte connexion (fire & forget)
    try {
      await mailer.sendMail({
        from: 'noreply@bimreseau.com',
        to: user.email,
        subject: 'Alerte de sécurité – Connexion détectée sur votre compte BIM NEXT',
        html: generateNewLoginAlertEmailTemplate(user.username, device, location, appVersion, user.createdAt),
      });
    } catch (emailErr) {
      console.error('[login] Erreur email alerte :', emailErr.message);
    }

    return res.status(200).json({
      message: 'Login successful',
      token,
      refreshToken,
      status: true,
      role: roleName,
      companyId,
      userId: user.id,
      space,
      isChauffeur: !!chauffeur,
      chauffeurStatus: chauffeur?.status ?? null,
      ...(livreurSession || {}),
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};


const logOut = async (req, res) => {
console.log(req.body)

  const { email} = req.body;
  try {
    const user = await User.findOne({ where: { email } });
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }

    user.update({
      Token : null,
      refreshToken:null,
    })

    res.status(200).json({
      message : "success"
    })
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// ── Mot de passe oublié ─────────────────────────────────────────────────────
// 1. L'app envoie l'e-mail + un identifiant de session (sessionId) et attend
//    sur le socket (room reset_<sessionId>). Elle affiche un code à 4 chiffres.
// 2. Le client touche le lien de l'e-mail → page web qui affiche le même code
//    et demande « Oui, c'est moi » (empêche qu'un tiers ayant lancé la demande
//    récupère le compte si le client clique par erreur).
// 3. Confirmation → le socket prévient l'app (« reset:verified » + grant) qui
//    ouvre « Crée ton nouveau mot de passe ».
// 4. /reset-password { grant, newPassword } → mot de passe changé, compte
//    débloqué / réactivé.
// Les demandes sont gardées en mémoire 30 min : si le client quitte l'écran
// (ou si le serveur redémarre), il recommence.
// Compatibilité : les anciennes versions de l'app utilisent encore
// { userId, otp, newPassword } avec le code à 6 chiffres de l'e-mail.
const RESET_TTL_MS = 30 * 60 * 1000;
const RESET_MAX_TRIES = 5;
const resetTries = new Map();      // userId → essais de code incorrects
const resetRequests = new Map();   // token du lien → { userId, sessionId, matchCode, expiresAt, grant }

const pruneResets = () => {
  const now = Date.now();
  for (const [k, v] of resetRequests) if (v.expiresAt < now) resetRequests.delete(k);
};

const publicBaseUrl = (req) =>
  (process.env.PUBLIC_API_URL || `${req.protocol}://${req.get('host')}`).replace(/\/+$/, '');

const askPasswordReset = async (req, res) => {
  const email = String(req.body?.email ?? '').trim().toLowerCase();
  const sessionId = /^[a-f0-9]{32}$/.test(String(req.body?.sessionId ?? '')) ? req.body.sessionId : null;
  if (!/^\S+@\S+\.\S+$/.test(email)) {
    return res.status(400).json({ message: 'Entrez une adresse e-mail valide.' });
  }
  try {
    // E-mail principal OU vraie adresse (comptes créés avec le numéro, dont
    // `email` est un identifiant technique quick_…@bimreseau.com).
    const user = await User.findOne({
      where: { [Op.or]: [{ email }, { notificationEmail: email }] },
      order: [['updatedAt', 'DESC']],
    });
    if (!user) {
      return res.status(404).json({ message: "Aucun compte BIM NEXT n'utilise cette adresse e-mail. Vérifiez l'adresse saisie." });
    }
    // Compte désactivé par un admin (pas par les 3 essais) : pas de réinitialisation.
    if (!user.isActive && !user.lockUntil) {
      return res.status(409).json({ message: 'Ce compte est désactivé. Contactez le support BIM NEXT.' });
    }

    pruneResets();
    // Une seule demande en cours par compte : la précédente est annulée.
    for (const [k, v] of resetRequests) if (v.userId === user.id) resetRequests.delete(k);

    const token = crypto.randomBytes(32).toString('hex');
    const matchCode = String(Math.floor(1000 + Math.random() * 9000));
    const otp = generateOtp();
    resetRequests.set(token, { userId: user.id, sessionId, matchCode, expiresAt: Date.now() + RESET_TTL_MS, grant: null });
    await user.update({
      otp,
      otpExpires: new Date(Date.now() + RESET_TTL_MS),
      resetPasswordToken: token,
      resetPasswordExpiresAt: Date.now() + RESET_TTL_MS,
    });
    resetTries.delete(user.id);

    const link = `${publicBaseUrl(req)}/api/v1/auth/reset-link/${token}`;
    const sent = await sendEmail({
      to: email,
      subject: 'Réinitialisez votre mot de passe BIM NEXT',
      html: generatePasswordResetEmailTemplate(user.fullname || user.username, otp, link, sessionId ? matchCode : null),
    });
    if (!sent) {
      resetRequests.delete(token);
      return res.status(502).json({
        message: "L'envoi de l'e-mail a échoué. Réessayez dans quelques instants ou contactez le support.",
      });
    }

    return res.status(200).json({
      message: `E-mail envoyé à ${email}. Touchez le lien qu'il contient (valable 30 minutes).`,
      userId: user.id,
      matchCode: sessionId ? matchCode : undefined,
      expiresInSec: RESET_TTL_MS / 1000,
    });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Petite page web affichée quand le client touche le lien de l'e-mail.
const resetPage = (title, body, tone = '#0047FF') => `<!DOCTYPE html><html lang="fr"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/><title>${title} — BIM NEXT</title>
<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F0F4FF;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;color:#1A1C1C;padding:16px;box-sizing:border-box}
.card{max-width:420px;width:100%;background:#fff;border-radius:24px;padding:32px 24px;box-shadow:0 8px 32px rgba(0,71,255,.12);text-align:center}
.logo{width:56px;height:56px;border-radius:16px;background:#0047FF;color:#fff;font-weight:800;font-size:24px;display:flex;align-items:center;justify-content:center;margin:0 auto 18px}
h1{font-size:22px;margin:0 0 10px;color:${tone}}p{font-size:15px;line-height:1.6;color:#434657;margin:0 0 16px}
.code{font-size:40px;font-weight:800;letter-spacing:12px;color:#0047FF;background:#F0F4FF;border-radius:16px;padding:14px 0;margin:6px 0 20px}
button{width:100%;height:52px;border:0;border-radius:26px;background:#0047FF;color:#fff;font-size:16px;font-weight:700;cursor:pointer}
.muted{font-size:13px;color:#747688;margin-top:14px}</style></head>
<body><div class="card"><div class="logo">B.</div>${body}</div></body></html>`;

// GET /auth/reset-link/:token — étape 2 : vérifier que le code correspond.
const resetLinkPage = async (req, res) => {
  pruneResets();
  const entry = resetRequests.get(String(req.params.token || ''));
  res.set('Content-Type', 'text/html; charset=utf-8');
  if (!entry) {
    return res.status(410).send(resetPage('Lien expiré',
      `<h1 style="color:#C2410C">Lien expiré ou déjà utilisé</h1><p>Recommencez « Mot de passe oublié » dans l'app BIM NEXT pour recevoir un nouveau lien.</p>`, '#C2410C'));
  }
  if (!entry.sessionId) {
    // Ancienne version de l'app : pas d'attente par socket, on donne le code.
    const u = await User.findByPk(entry.userId, { attributes: ['otp'] });
    return res.send(resetPage('Code de réinitialisation',
      `<h1>Votre code</h1><p>Saisissez ce code dans l'app BIM NEXT :</p><div class="code">${u?.otp ?? '—'}</div><p class="muted">Valable 30 minutes.</p>`));
  }
  if (entry.grant) {
    return res.send(resetPage('Déjà confirmé',
      `<h1>C'est confirmé ✅</h1><p>Retournez dans l'app BIM NEXT pour choisir votre nouveau mot de passe.</p>`));
  }
  return res.send(resetPage('Confirmer la réinitialisation',
    `<h1>Est-ce bien vous ?</h1>
     <p>Vérifiez que ce code est <strong>le même</strong> que celui affiché dans votre app BIM NEXT :</p>
     <div class="code">${entry.matchCode}</div>
     <form method="POST" action="${req.originalUrl.replace(/\/+$/, '')}/confirm"><button type="submit">Oui, c'est moi — continuer</button></form>
     <p class="muted">Code différent, ou demande que vous n'avez pas faite ? Fermez cette page : votre mot de passe ne changera pas.</p>`));
};

// POST /auth/reset-link/:token/confirm — étape 3 : prévenir l'app par socket.
const resetLinkConfirm = async (req, res) => {
  pruneResets();
  const entry = resetRequests.get(String(req.params.token || ''));
  res.set('Content-Type', 'text/html; charset=utf-8');
  if (!entry || !entry.sessionId) {
    return res.status(410).send(resetPage('Lien expiré',
      `<h1 style="color:#C2410C">Lien expiré ou déjà utilisé</h1><p>Recommencez « Mot de passe oublié » dans l'app BIM NEXT.</p>`, '#C2410C'));
  }
  if (!entry.grant) entry.grant = crypto.randomBytes(32).toString('hex');
  try {
    getIO().to(`reset_${entry.sessionId}`).emit('reset:verified', { grant: entry.grant });
  } catch { /* socket indisponible : l'app ne recevra rien, le client recommencera */ }
  return res.send(resetPage('Confirmé',
    `<h1>C'est confirmé ✅</h1><p>Retournez dans l'app BIM NEXT : la page pour choisir votre nouveau mot de passe s'est ouverte.</p>
     <p class="muted">Vous aviez quitté l'app ? Recommencez « Mot de passe oublié ».</p>`));
};

// GET /auth/reset-status/:sessionId — filet de sécurité du socket : l'app
// (passée en arrière-plan pour ouvrir l'e-mail) vérifie si le lien a été
// confirmé. `expired: true` → la demande n'existe plus, il faut recommencer.
const resetStatus = async (req, res) => {
  pruneResets();
  const sid = String(req.params.sessionId || '');
  if (!/^[a-f0-9]{32}$/.test(sid)) return res.status(400).json({ message: 'Session invalide' });
  for (const v of resetRequests.values()) {
    if (v.sessionId === sid) return res.json({ verified: !!v.grant, grant: v.grant || undefined, expired: false });
  }
  return res.json({ verified: false, expired: true });
};

// POST /auth/reset-password — étape 4 : { grant, newPassword } (ou ancien { userId, otp, newPassword }).
const resetPassword = async (req, res) => {
  const { userId, otp, newPassword, grant } = req.body;
  try {
    let user = null;
    let grantKey = null;

    if (grant) {
      pruneResets();
      for (const [k, v] of resetRequests) {
        if (v.grant && v.grant === String(grant)) { grantKey = k; user = await User.findByPk(v.userId); break; }
      }
      if (!user) return res.status(400).json({ message: 'Demande expirée. Recommencez « Mot de passe oublié ».' });
    } else {
      user = await User.findOne({ where: { id: userId } });
      if (!user) return res.status(400).json({ message: 'Utilisateur introuvable' });
      // Code à 6 chiffres : obligatoire, non expiré, 5 essais maximum.
      const tries = resetTries.get(user.id) || 0;
      if (tries >= RESET_MAX_TRIES) {
        return res.status(429).json({ message: 'Trop de codes incorrects. Demandez un nouveau code.' });
      }
      if (!user.otp || !user.otpExpires || new Date(user.otpExpires) < new Date()) {
        return res.status(400).json({ message: 'Code expiré. Demandez un nouveau code.' });
      }
      if (String(otp ?? '').trim() !== String(user.otp)) {
        resetTries.set(user.id, tries + 1);
        if (tries + 1 >= RESET_MAX_TRIES) {
          await user.update({ otp: null, otpExpires: null });
          return res.status(429).json({ message: 'Trop de codes incorrects. Demandez un nouveau code.' });
        }
        return res.status(400).json({ message: `Code incorrect. Il vous reste ${RESET_MAX_TRIES - tries - 1} essai(s).` });
      }
    }

    const pwd = String(newPassword ?? '');
    if (pwd.length < 6) {
      return res.status(400).json({ message: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' });
    }

    // Limite de 2 réinitialisations par jour.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const lastReset = user.lastPasswordResetDate ? new Date(user.lastPasswordResetDate) : null;
    const resetCount = lastReset && lastReset >= today ? (user.passwordResetCount || 0) : 0;
    if (resetCount >= 2) {
      return res.status(429).json({
        message: 'Vous avez atteint la limite de 2 réinitialisations de mot de passe par jour. Réessayez demain.',
      });
    }

    await user.update({
      password: await bcrypt.hash(pwd, 10),
      passwordSetByUser: true,
      loginAttempts: 0,
      lockUntil: null,
      isActive: true,
      passwordResetCount: resetCount + 1,
      lastPasswordResetDate: new Date(),
      otp: null,
      otpExpires: null,
      resetPasswordToken: null,
      resetPasswordExpiresAt: null,
    });
    resetTries.delete(user.id);
    if (grantKey) resetRequests.delete(grantKey);
    for (const [k, v] of resetRequests) if (v.userId === user.id) resetRequests.delete(k);

    return res.status(200).json({ message: 'Mot de passe réinitialisé avec succès', userId: user.id });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

const getAllUsers = async (req, res) => {
  try {
    const {
      search,
      paginate = 'false',
      page = 1,
      pageSize = 20,
      commerceId,
      branchTrackId,
      createdAtFrom,
      createdAtTo,
    } = req.query;

    const isPaginate = paginate === 'true';
    const limit = parseInt(pageSize, 10);
    const currentPage = parseInt(page, 10);
    const offset = (currentPage - 1) * limit;

     const whereClause = {
      email: {
        [Op.ne]: 'bimbank@bimreseau.com', // 👈 exclure cet utilisateur
      },
    };

  
    if (commerceId) {
      whereClause.commerceId = commerceId;
    }

  
    if (commerceId && branchTrackId) {
      whereClause[Op.and] = [
        {
          [Op.or]: [
            { branchTrackId },
            { branchTrackId: null }, 
          ],
        },
      ];
    }

  
    if (search) {
      const q = `%${String(search).trim()}%`;
      // Comptes créés avec le numéro : `email` est un identifiant technique
      // (quick_…@bimreseau.com), la vraie adresse est dans notificationEmail.
      whereClause[Op.and] = [
        ...(whereClause[Op.and] || []),
        {
          [Op.or]: [
            { username: { [Op.like]: q } },
            { email: { [Op.like]: q } },
            { notificationEmail: { [Op.like]: q } },
            { fullname: { [Op.like]: q } },
            { telephone: { [Op.like]: q } },
            { accountNumber: { [Op.like]: q } },
          ],
        },
      ];
    }

    if (createdAtFrom || createdAtTo) {
      const dateWhere = {};
      if (createdAtFrom) dateWhere[Op.gte] = parseLocalDayStart(createdAtFrom);
      if (createdAtTo) dateWhere[Op.lte] = parseLocalDayEnd(createdAtTo);
      whereClause.createdAt = dateWhere;
    }

    const queryOptions = {
      where: whereClause,
        attributes: {
    exclude: [
      'password',
      'otp',
      'otpExpires',
      'resetPasswordToken',
      'resetPasswordExpiresAt',
      'refreshToken',
      'token',
      'TokenAbonemment',
      'Token',
      'randomly',
      'randomlyPlain',
    ],
  },
      include: [{ model: Role, as: 'role' },{model : BranchTrack, as : 'branchTrack'},{model:Commerce,as:'commerce'}],
      order: [['createdAt', 'DESC']],
    };

    if (isPaginate) {
      const { rows, count } = await User.findAndCountAll({
        ...queryOptions,
        limit,
        offset,
      });

      return res.status(200).json({
        message: 'Requête passée avec succès',
        data: rows,
        pagination: {
          total: count,
          page: currentPage,
          pageSize: limit,
          totalPages: Math.ceil(count / limit),
        },
      });
    }

    const users = await User.findAll({ ...queryOptions, limit: 1000 });

    return res.status(200).json({
      message: 'Requête passée avec succès',
      data: users,
      total: users.length,
    });
  } catch (error) {
    return res.status(500).json({
      message: 'Server error',
      error: error.message,
    });
  }
};
// Recherche d'un destinataire (transfert) pour un membre ordinaire.
// Ne renvoie QUE l'id, le nom et le numéro de compte BIMNEXT : jamais
// l'e-mail, le téléphone ou le solde. La recherche porte sur le nom et le
// numéro de compte uniquement (pas de recherche par téléphone/e-mail).
const publicMemberName = (u) => {
  const clean = (v) => {
    const t = String(v || '').trim();
    if (!t || t.startsWith('quick_') || t.includes('@')) return null;
    if (/^[+\d\s().-]{6,}$/.test(t)) return null; // ressemble à un numéro
    return t;
  };
  return clean(u.fullname) || clean(u.username);
};

export const searchMembers = async (req, res) => {
  try {
    const raw = String(req.query.q ?? req.query.search ?? '').trim();
    if (raw.length < 2) return res.status(200).json({ data: [] });
    const q = `%${raw.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
    const meId = req.user?.id ?? req.user?.userId ?? null;

    const where = {
      email: { [Op.ne]: 'bimbank@bimreseau.com' },
      [Op.or]: [
        { fullname: { [Op.like]: q } },
        { [Op.and]: [{ username: { [Op.like]: q } }, { username: { [Op.notLike]: 'quick\\_%' } }] },
        { accountNumber: { [Op.like]: q } },
      ],
    };
    if (meId) where.id = { [Op.ne]: meId };

    const users = await User.findAll({
      where,
      attributes: ['id', 'username', 'fullname', 'accountNumber'],
      order: [['fullname', 'ASC'], ['username', 'ASC']],
      limit: 8,
    });

    return res.status(200).json({
      data: users.map((u) => ({ id: u.id, name: publicMemberName(u), accountNumber: u.accountNumber || null })),
    });
  } catch (error) {
    return res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// Même logique que la vérification d'abonnement dans createTransfert
// (transaction.controller.js) — exposée ici pour que le mobile puisse
// prévenir l'utilisateur AVANT qu'il ne tente un transfert, au lieu de le
// laisser découvrir le blocage après coup.
function hasActiveSubscriptionToken(user) {
  if (!user.TokenAbonemment) return false;
  try {
    jwt.verify(user.TokenAbonemment, process.env.JWT_SECRET);
    return true;
  } catch {
    return false;
  }
}

const getUserById = async (req, res) => {
  const { id } = req.params;
  try {
    const user = await User.findByPk(id,{
      include: [{ model: Role, as: 'role' },{model : BranchTrack, as : 'branchTrack'},{model:Commerce,as:'commerce'}],
    });
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }
    // Jamais de secrets dans la réponse : n'importe quel compte connecté peut
    // appeler cette route (hash du mot de passe, code OTP de réinitialisation,
    // jetons de session, code de transaction…).
    const {
      password, otp, otpExpires, resetPasswordToken, resetPasswordExpiresAt,
      refreshToken, token, Token, TokenAbonemment, randomly, randomlyPlain,
      ...safe
    } = user.toJSON();
    res.status(200).json({ ...safe, hasActiveSubscription: hasActiveSubscriptionToken(user) });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};


const updateUserProfile = async (req, res) => {
  const { id } = req.params;
  const { username, email, keyRole, isActive, imageUrl } = req.body;
  try {
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    } else {
      await User.update(
        { username, email, keyRole, isActive, imageUrl },
        { where: { id: user.id } }
      );
      return res.status(200).json({ message: 'Profil utilisateur mis à jour avec succès' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

export const updateUser = async (req, res) => {
  try {
    

    const { id } = req.params;

    if (!id) {
      return res.status(400).json({
        message: "User ID is required",
      });
    }

    if (isNaN(Number(id))) {
      return res.status(400).json({
        message: "Invalid user ID",
      });
    }

    const userExist = await User.findByPk(id);
    
    if (!userExist) {
      return res.status(404).json({
        message: "User not found",
      });
    }

  
    const allowedFields = {};
    
    // Mappage des noms frontend vers base de données
    if (req.body.username) allowedFields.username = req.body.username;
    if (req.body.fullname) allowedFields.fullname = req.body.fullname; // ou le nom de colonne correct
    if (req.body.email) allowedFields.email = req.body.email;
    if (req.body.poste) allowedFields.poste = req.body.poste;
    if (req.body.telephone) {
      // Deux comptes ne doivent jamais partager le même numéro — sans ce
      // contrôle, compléter son numéro (CompletePhoneModal) ou modifier son
      // profil pouvait silencieusement dupliquer le numéro d'un autre compte.
      const cleanPhone = String(req.body.telephone).trim();
      if (cleanPhone !== (userExist.telephone || '').trim()) {
        const phoneTaken = await User.findOne({
          where: { telephone: cleanPhone, id: { [Op.ne]: userExist.id } },
        });
        if (phoneTaken) {
          return res.status(409).json({
            message: "Ce numéro de téléphone est déjà utilisé par un autre compte.",
          });
        }
      }
      allowedFields.telephone = cleanPhone;
    }
    if (req.body.adresse) allowedFields.adresse = req.body.adresse;
    if (req.body.notificationEmail) allowedFields.notificationEmail = req.body.notificationEmail;


    let imageUrl = userExist.imageUrl;

    if (req.file) {
      if (!req.file.mimetype.startsWith("image/")) {
        return res.status(400).json({
          message: "Invalid image file",
        });
      }

      if (userExist.imageUrl) {
        try {
          const oldImagePath = path.join(
            "public",
            userExist.imageUrl.replace("/images/", "images/")
          );
          
          if (fs.existsSync(oldImagePath)) {
            fs.unlinkSync(oldImagePath);
          }
        } catch (fsError) {
          console.error("Erreur suppression ancienne image:", fsError);
         
        }
      }

      imageUrl = `/images/${req.file.filename}`;
    }

    if (Object.keys(allowedFields).length === 0 && !req.file) {
      return res.status(400).json({
        message: "No data provided for update",
      });
    }

    const updateData = {
      ...allowedFields,
      imageUrl,
    };

    console.log("📤 Données à mettre à jour:", updateData);

    const [updatedRows] = await User.update(updateData, { 
      where: { id } 
    });

    if (updatedRows === 0) {
      return res.status(400).json({
        message: "No changes were made",
      });
    }

    const updatedUser = await User.findByPk(id, {
      attributes: ["id", "username", "email", "fullname", "poste", "telephone", "adresse", "imageUrl", "notificationEmail"],
    });

    return res.status(200).json({
      message: "User updated successfully",
      data: updatedUser,
    });

  } catch (error) {
    // console.error("🚨 UPDATE USER ERROR:", error);
    // console.error("🚨 Stack trace:", error.stack);
    // console.error("🚨 Error message:", error.message);

    return res.status(500).json({
      message: "Internal server error",
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};


const updateUserPassword = async (req, res) => {
  const { id } = req.params;
  const { currentPassword, newPassword } = req.body;
  try {
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }
    const isPasswordValid = await bcrypt.compare(currentPassword, user.password);
    if (!isPasswordValid) {
      return res.status(400).json({ message: 'Mot de passe actuel incorrect' });
    }
    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await User.update({ password: hashedPassword, passwordSetByUser: true }, { where: { id: user.id } });
    return res.status(200).json({ message: 'Mot de passe mis à jour avec succès' });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};
// ── Réaction à une alerte "nouvelle connexion détectée" ("ce n'est pas moi")
// — pas d'ancien mot de passe demandé : l'appareil appelant est déjà
// authentifié (token valide), ce qui suffit à prouver qu'il s'agit bien du
// propriétaire légitime réagissant à l'alerte, pas de l'intrus.
const secureMyAccount = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { newPassword } = req.body;
    if (!newPassword || String(newPassword).trim().length < 4) {
      return res.status(400).json({ message: 'Le nouveau mot de passe doit contenir au moins 4 caractères.' });
    }
    const user = await User.findByPk(userId);
    if (!user) return res.status(404).json({ message: 'Utilisateur introuvable' });

    const hashedPassword = await bcrypt.hash(String(newPassword).trim(), 10);
    await user.update({ password: hashedPassword, passwordSetByUser: true });

    return res.status(200).json({ message: 'Mot de passe mis à jour — votre compte est sécurisé.' });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

const desactivateUser = async (req, res) => {
  const { id } = req.params;
  try {
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }

    const isActiveUser = user.isActive;

    if (isActiveUser) {
      await User.update({ isActive: false }, { where: { id: user.id } });

      // Notification non bloquante : la désactivation ne doit jamais échouer
      // à cause d'un problème d'envoi d'e-mail.
      if (user.email) {
        mailer.sendMail({
          from: 'noreply@bimreseau.com',
          to: user.email,
          subject: 'Désactivation de votre compte Bim',
          html: generateOtpEmailTemplateActivated(user.username),
        }).catch(err => console.error('⚠️  Mail désactivation non envoyé :', err.message));
      }

      return res.status(200).json({ message: 'Utilisateur désactivé avec succès' });
    } else {
      await User.update({ isActive: true }, { where: { id: user.id } });
      return res.status(200).json({ message: 'Utilisateur activé avec succès' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};
export const blockUser = async (req, res) => {
  const { id } = req.params;
  try {
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }

    const isActiveUser = user.isBlocked;

    if (isActiveUser) {
      await User.update({ isBlocked: false }, { where: { id: user.id } });
       
      return res.status(200).json({ message: 'Utilisateur désactivé avec succès' });
    } else {
      await User.update({ isBlocked: true }, { where: { id: user.id } });
      return res.status(200).json({ message: 'Utilisateur activé avec succès' });
    }
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};
const deleteUser = async (req, res) => {
  try {
    const { id } = req.params;
    const userItem = await User.findOne({
      where: { id },
    });

    if (!userItem) {
      return res.status(404).json({ message: 'User not found' });
    }
    if (userItem.imageUrl) {
      const imagePath = path.join('public', userItem.imageUrl.replace('/images/', 'images/'));

      if (fs.existsSync(imagePath)) {
        fs.unlinkSync(imagePath);
      }
    }

    await User.destroy({
      where: { id },
    });

    res.status(200).json({ message: 'User and its image deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
const refreshToken = async (req, res) => {
  const { refreshToken } = req.body;
  try {
    if (!refreshToken) {
      return res.status(400).json({ message: 'Refresh token is required' });
    }
    let decoded;
    try {
      decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    } catch {
      return res.status(401).json({ message: 'Invalid refresh token' });
    }
    let user = await User.findOne({ where: { id: decoded.userId, refreshToken } });
    // Un admin BIM est souvent connecté à la fois sur l'app (Espace Gestion) et
    // sur admin-bim : chaque connexion remplace le refreshToken stocké, ce qui
    // déconnectait l'autre. Pour eux, un jeton signé valide suffit tant que la
    // session n'a pas été fermée (refreshToken non nul).
    if (!user && await isBimAdminUserId(decoded.userId)) {
      const admin = await User.findByPk(decoded.userId);
      if (admin?.refreshToken) user = admin;
    }
    if (!user) {
      return res.status(401).json({ message: 'Invalid refresh token' });
    }
    const payload = { userId: user.id, email: user.email };
    if (decoded.accountType) payload.accountType = decoded.accountType;
    const newToken = jwt.sign(payload, process.env.JWT_SECRET, {
      expiresIn: decoded.accountType === 'quick' ? '180d' : '1h',
    });
    return res.status(200).json({ token: newToken });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};
const getMe = async (req, res) => {
  try {
    const { id } = req.params;
    const parsedId = Number(id);

    if (!id || isNaN(parsedId)) {
      return res.status(400).json({ message: 'Invalid Category ID' });
    }

    const user = await User.findByPk(id);

    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }
    res.status(200).json(user);
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};
 const createUsers = async (req, res) => {
  const users = req.body;

  if (!Array.isArray(users) || users.length === 0) {
    return res.status(400).json({ message: "Veuillez fournir un tableau d'utilisateurs." });
  }

  try {
    // Récupérer les emails déjà existants en une seule requête
    const emails = users.map((u) => u.email);
    const existing = await User.findAll({ where: { email: emails }, attributes: ['email'] });
    const existingEmails = new Set(existing.map((u) => u.email));

    // Filtrer et hasher les mots de passe en parallèle
    const newUsersData = await Promise.all(
      users
        .filter((u) => !existingEmails.has(u.email))
        .map(async ({ username, email, password }) => ({
          username,
          email,
          password: await bcrypt.hash(password, 10),
        }))
    );

    if (newUsersData.length === 0) {
      return res.status(200).json({ message: "Tous les utilisateurs existent déjà.", users: [] });
    }

    const created = await User.bulkCreate(newUsersData, { returning: true });

    res.status(201).json({
      message: "Utilisateurs créés avec succès",
      users: created.map((u) => ({ id: u.id, username: u.username, email: u.email })),
    });
  } catch (error) {
    res.status(500).json({ message: "Server error", error: error.message });
  }
};


const verifyOtp = async (req, res) => {
  try {
    const { otp } = req.body;

    if (!otp) {
      return res.status(400).json({
        message: "OTP_REQUIRED",
        error: "Le code OTP est requis"
      });
    }

    
    if (!/^[0-9]{6}$/.test(otp)) {
      return res.status(400).json({
        message: "INVALID_OTP_FORMAT",
        error: "Le code OTP doit contenir 6 chiffres"
      });
    }


    const user = await User.findOne({
      where: {
        otp,
        otpExpires: {
          [Op.gt]: new Date()
        }
      }
    });


    if (!user) {
      return res.status(400).json({
        message: "OTP_INVALID_OR_EXPIRED",
        error: "Code OTP invalide ou expiré"
      });
    }

    const pwd = generatePassword6Digits()
  const hashedPassword = await bcrypt.hash(pwd, 10);
    
const dateTime = getFormattedDateTime();

    
    await mailer.sendMail({
      from: 'noreply@bimreseau.com',
      to: user.email,
      subject: `Votre mot de passe de transaction BIM NEXT 🔐 — Créé le ${dateTime}`,
      html: generateTransactionPasswordEmailTemplate(user.username,pwd),
    });

 


   
    await user.update({
      isActive: true,
      otp: null,
      otpExpires: null,
      randomly: hashedPassword,
      randomlyPlain: pwd,
    });
    return res.status(200).json({
      message: "OTP_VERIFIED_SUCCESS",
      userId: user.id
    });

  } catch (error) {
    console.error("VERIFY OTP ERROR:", error);

    return res.status(500).json({
      message: "SERVER_ERROR",
      error: "Une erreur interne est survenue"
    });
  }
};

const storeExpoPushToken = async (req, res) => {
  try {
    const { tokenPush } = req.body;
    const { userId } = req.params;  

    if (!tokenPush) {
      return res.status(400).json({
        message: "TOKEN_REQUIRED",
        error: "Le token Expo Push est requis"
      });
    }

    // Seul le propriétaire du compte peut lier son téléphone (sinon n'importe
    // qui pouvait détourner les notifications d'un autre compte).
    if (String(req.user?.id) !== String(userId)) {
      return res.status(403).json({ message: "FORBIDDEN", error: "Action non autorisée" });
    }

    const user = await User.findByPk(userId);

    if (!user) {
      return res.status(404).json({
        message: "USER_NOT_FOUND",
        error: "Utilisateur introuvable"
      });
    }

    // Ce téléphone ne doit notifier que le compte connecté en ce moment.
    await claimPushToken(user.id, tokenPush);
    await user.update({
      expoPushToken: tokenPush
    });

    return res.status(200).json({
      message: "EXPO_PUSH_TOKEN_STORED",
      userId: user.id
    });

  } catch (error) {
    console.error("STORE EXPO PUSH TOKEN ERROR:", error);

    return res.status(500).json({
      message: "SERVER_ERROR",
      error: "Une erreur interne est survenue"
    });
  }
};


const veryfUserPass = async (req, res) => {
  const { userId, password } = req.body;
  try {
    const user = await User.findByPk(userId)
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    } 

    const isPasswordValid = await bcrypt.compare(password, user.randomly);
  if (!isPasswordValid) {
        return res.status(401).json({ message: 'Invalid password' });
      }


  if (!user.isActive) {
          return res.status(409).json({
            message: "Ce compte n'est pas encore activé. Contactez le support BIM NEXT pour l'activer.",
          });
        }


  return res.status(200).json({
          message: 'Login successful',
          
        });

  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};
/* ─────────────────────────────────────────────────────────────────────────
   Suppression de compte par l'utilisateur lui-même
   ───────────────────────────────────────────────────────────────────────── */
const deleteAccount = async (req, res) => {
  try {
    const user = req.user; // injecté par authMiddleware
    const { password } = req.body;

    /* ── 1. Vérification mot de passe ── */
    if (!password) {
      return res.status(400).json({ message: "Le mot de passe est requis pour supprimer le compte." });
    }

    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(401).json({ message: "Mot de passe incorrect." });
    }

    /* ── 2. Supprimer l'image de profil si elle existe ── */
    if (user.imageUrl) {
      try {
        const imagePath = path.join('public', user.imageUrl.replace('/images/', 'images/'));
        if (fs.existsSync(imagePath)) {
          fs.unlinkSync(imagePath);
        }
      } catch (imgErr) {
        console.error("[deleteAccount] Erreur suppression image :", imgErr.message);
      }
    }

    /* ── 3. Sauvegarder infos pour l'email avant destruction ── */
    const { email, username } = user;
    const uid = user.id;

    /* ── 4. Suppression manuelle des enregistrements liés ──
            Les contraintes FK en DB n'ont pas ON DELETE CASCADE
            (seulement ON UPDATE CASCADE) → on supprime dans l'ordre ── */
    const q = (sql) => sequelize.query(sql, { replacements: { uid } });

    // Tables dont la colonne FK s'appelle "id" (références à users.id)
    await q('DELETE FROM `notifications`           WHERE `userId`  = :uid');
    await q('DELETE FROM `histories`               WHERE `userId`  = :uid');
    await q('DELETE FROM `UserRoles`               WHERE `userId`  = :uid');
    await q('DELETE FROM `transactions`            WHERE `id`      = :uid');
    await q('DELETE FROM `transactionsRetrait`     WHERE `id`      = :uid');
    await q('DELETE FROM `transactionsTransfert`   WHERE `id`      = :uid');
    await q('DELETE FROM `transactionsRecharge`    WHERE `id`      = :uid');
    await q('DELETE FROM `transactions_recharge`   WHERE `userId`  = :uid');

    // Supprimer l'utilisateur (les tables avec SET NULL s'auto-gèrent)
    await user.destroy();

    /* ── 5. Réponse ── */
    res.status(200).json({ message: "Votre compte a été supprimé définitivement." });

    /* ── 6. Email de confirmation (fire & forget) ── */
    try {

      await mailer.sendMail({
        from:    'noreply@bimreseau.com',
        to:      email,
        subject: 'Confirmation de suppression de votre compte BIM NEXT',
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;">
            <h2 style="color:#e74c3c;">Compte supprimé</h2>
            <p>Bonjour <strong>${username}</strong>,</p>
            <p>Votre compte BIM NEXT a été supprimé définitivement le
               <strong>${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR')}</strong>.</p>
            <p>Toutes vos données personnelles ont été effacées de nos systèmes.</p>
            <p>Si vous n'êtes pas à l'origine de cette action, contactez immédiatement notre support.</p>
            <hr/>
            <small style="color:#999;">BIM NEXT — noreply@bimreseau.com</small>
          </div>
        `,
      });
    } catch (emailErr) {
      console.error("[deleteAccount] Erreur email (non critique) :", emailErr.message);
    }

  } catch (error) {
    console.error("[deleteAccount] Erreur :", error);
    if (!res.headersSent) {
      return res.status(500).json({ message: "Erreur serveur", error: error.message });
    }
  }
};

export const updateSoldNumber = async (req, res) => {
  const { id } = req.params;
  const { soldNumber } = req.body;
  try {
    if (soldNumber === undefined || soldNumber === null) {
      return res.status(400).json({ message: 'soldNumber est requis' });
    }
    const value = parseFloat(soldNumber);
    if (isNaN(value) || value < 0 || value > 5000) {
      return res.status(400).json({ message: 'soldNumber invalide (0 - 5000)' });
    }
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ message: 'Utilisateur introuvable' });
    }
    await user.update({ soldNumber: value });
    return res.status(200).json({ message: 'soldNumber mis à jour avec succès', soldNumber: value });
  } catch (error) {
    res.status(500).json({ message: 'Server error', error: error.message });
  }
};

// ─── Étape 1 : Demande de reset admin BIM → envoie OTP par email ─────────────
export const requestBimReset = async (req, res) => {
  const { email } = req.body;
  if (!email) return res.status(400).json({ message: 'Email requis' });

  try {
    const user = await User.findOne({ where: { email } });
    if (!user) return res.status(404).json({ message: 'Aucun compte trouvé avec cet email' });

    const bimRole = await Role.findOne({ where: { name: 'BIM' } });
    if (!bimRole) return res.status(403).json({ message: 'Aucun rôle BIM configuré' });

    const userRole = await sequelize.models.UserRole.findOne({ where: { userId: user.id, roleId: bimRole.id } });
    if (!userRole) return res.status(403).json({ message: 'Ce compte n\'est pas un administrateur BIM' });

    const otp = generateOtp();
    const otpExpires = new Date(Date.now() + 15 * 60 * 1000); // 15 min

    await user.update({ otp, otpExpires });

    await mailer.sendMail({
      from: 'noreply@bimreseau.com',
      to: email,
      subject: 'BIM Admin — Code de réinitialisation',
      html: generateOtpEmailTemplate(user.username, otp),
    });

    return res.status(200).json({ message: 'Un code OTP a été envoyé à votre adresse email.' });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Étape 2 : Vérification OTP + nouveau mot de passe ───────────────────────
export const resetBimAdminPassword = async (req, res) => {
  const { email, otp, newPassword } = req.body;
  if (!email || !otp || !newPassword) {
    return res.status(400).json({ message: 'Email, OTP et nouveau mot de passe requis' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ message: 'Le mot de passe doit contenir au moins 6 caractères' });
  }
  try {
    const user = await User.findOne({ where: { email } });
    if (!user) return res.status(404).json({ message: 'Compte introuvable' });

    if (!user.otp || user.otp !== otp) {
      return res.status(400).json({ message: 'Code OTP incorrect' });
    }
    if (!user.otpExpires || new Date() > new Date(user.otpExpires)) {
      return res.status(400).json({ message: 'Code OTP expiré. Recommencez la procédure.' });
    }

    const bimRole = await Role.findOne({ where: { name: 'BIM' } });
    const userRole = bimRole
      ? await sequelize.models.UserRole.findOne({ where: { userId: user.id, roleId: bimRole.id } })
      : null;
    if (!userRole) return res.status(403).json({ message: 'Ce compte n\'est pas un administrateur BIM' });

    const hashedPassword = await bcrypt.hash(newPassword, 10);
    await user.update({
      password: hashedPassword,
      otp: null,
      otpExpires: null,
      loginAttempts: 0,
      lockUntil: null,
      isActive: true,
    });

    return res.status(200).json({ message: 'Mot de passe mis à jour. Vous pouvez vous connecter.' });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Bootstrap : premier compte BIM Admin (public, une seule fois) ───────────
export const bootstrapAdmin = async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password) {
    return res.status(400).json({ message: 'username, email et password sont requis' });
  }
  try {
    const [bimRole] = await Role.findOrCreate({
      where: { name: 'BIM' },
      defaults: { name: 'BIM', description: 'Administrateur BIM — accès global' },
    });

    const existingAdmin = await sequelize.models.UserRole.findOne({ where: { roleId: bimRole.id } });
    if (existingAdmin) {
      return res.status(403).json({ message: 'Un administrateur BIM existe déjà. Utilisez la page de connexion.' });
    }

    const existingEmail = await User.findOne({ where: { email } });
    if (existingEmail) return res.status(400).json({ message: 'Email déjà utilisé' });

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = await User.create({
      username,
      email,
      password: hashedPassword,
      isActive: true,
      accountNumber: String(generateAccountNumber()),
    });

    await sequelize.models.UserRole.create({ userId: newUser.id, roleId: bimRole.id });

    return res.status(201).json({
      message: 'Compte administrateur BIM créé. Vous pouvez maintenant vous connecter.',
      user: { id: newUser.id, username: newUser.username, email: newUser.email },
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Dashboard Stats ─────────────────────────────────────────────────────────
export const getDashboardStats = async (req, res) => {
  try {
    const { period } = req.query;

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);

    let periodStart = null;
    if (period) {
      periodStart = getDateRangeByPeriod(period);
    }

    const periodWhere = periodStart ? { createdAt: { [Op.gte]: periodStart } } : {};

    const [
      totalUsers,
      usersToday,
      activeUsers,
      blockedUsers,
      totalTransactions,
      totalOrders,
      ordersCompleted,
      totalCompanies,
      totalSectors,
    ] = await Promise.all([
      User.count({ where: { email: { [Op.ne]: 'bimbank@bimreseau.com' } } }),
      User.count({ where: { createdAt: { [Op.gte]: startOfToday }, email: { [Op.ne]: 'bimbank@bimreseau.com' } } }),
      User.count({ where: { isActive: true, email: { [Op.ne]: 'bimbank@bimreseau.com' } } }),
      User.count({ where: { isBlocked: true } }),
      Transaction.count({ where: periodWhere }),
      Order.count({ where: periodWhere }),
      Order.count({ where: { ...periodWhere, status: 'delivered' } }),
      Company.count(),
      BusinessCategory.count(),
    ]);

    return res.status(200).json({
      totalUsers,
      usersToday,
      activeUsers,
      blockedUsers,
      totalTransactions,
      totalOrders,
      ordersCompleted,
      ordersPending: totalOrders - ordersCompleted,
      totalCompanies,
      totalSectors,
      period: period || 'all',
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Création compte BIM Admin ───────────────────────────────────────────────
export const createBimAdmin = async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password) {
    return res.status(400).json({ message: 'username, email et password sont requis' });
  }
  try {
    const existing = await User.findOne({ where: { email } });
    if (existing) return res.status(400).json({ message: 'Email déjà utilisé' });

    const hashedPassword = await bcrypt.hash(password, 10);

    const newUser = await User.create({
      username,
      email,
      password: hashedPassword,
      isActive: true,
      accountNumber: String(generateAccountNumber()),
    });

    // Chercher ou créer le rôle BIM
    const [bimRole] = await Role.findOrCreate({
      where: { name: 'BIM' },
      defaults: { name: 'BIM', description: 'Administrateur BIM — accès global' },
    });

    await sequelize.models.UserRole.create({ userId: newUser.id, roleId: bimRole.id });

    return res.status(201).json({
      message: 'Compte BIM Admin créé avec succès',
      user: { id: newUser.id, username: newUser.username, email: newUser.email, role: 'BIM' },
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Création compte Entreprise (company + admin user) ────────────────────────
export const createCompanyAccount = async (req, res) => {
  const { company, admin } = req.body;

  if (!company?.name || !company?.email) {
    return res.status(400).json({ message: "Le nom et l'email de l'entreprise sont requis" });
  }
  if (!admin?.username || !admin?.email || !admin?.password) {
    return res.status(400).json({ message: "username, email et password de l'admin sont requis" });
  }

  const t = await sequelize.transaction();
  try {
    const existingCompany = await sequelize.models.Company.findOne({ where: { email: company.email }, transaction: t });
    if (existingCompany) {
      await t.rollback();
      return res.status(400).json({ message: "Email entreprise déjà utilisé" });
    }

    const existingUser = await User.findOne({ where: { email: admin.email }, transaction: t });
    if (existingUser) {
      await t.rollback();
      return res.status(400).json({ message: "Email admin déjà utilisé" });
    }

    const newCompany = await sequelize.models.Company.create(
      {
        name: company.name,
        email: company.email,
        description: company.description || null,
        location: company.location || null,
        businessId: company.businessId || null,
        logo: company.logo || null,
      },
      { transaction: t }
    );

    const hashedPassword = await bcrypt.hash(admin.password, 10);
    const newUser = await User.create(
      {
        username: admin.username,
        email: admin.email,
        password: hashedPassword,
        isActive: true,
        accountNumber: String(generateAccountNumber()),
      },
      { transaction: t }
    );

    const [companyRole] = await Role.findOrCreate({
      where: { name: 'COMPANY_ADMIN' },
      defaults: { name: 'COMPANY_ADMIN', description: 'Administrateur entreprise' },
      transaction: t,
    });

    await sequelize.models.UserRole.create(
      { userId: newUser.id, roleId: companyRole.id, companyId: newCompany.companyId },
      { transaction: t }
    );

    await t.commit();

    return res.status(201).json({
      message: 'Compte entreprise créé avec succès',
      company: { id: newCompany.companyId, name: newCompany.name, email: newCompany.email },
      admin: { id: newUser.id, username: newUser.username, email: newUser.email, role: 'COMPANY_ADMIN' },
    });
  } catch (error) {
    await t.rollback();
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Ajout d'un admin à une entreprise existante ──────────────────────────────
export const addCompanyAdmin = async (req, res) => {
  const { companyId, username, email, password } = req.body;

  if (!companyId || !username || !email || !password) {
    return res.status(400).json({ message: 'companyId, username, email et password sont requis' });
  }

  const t = await sequelize.transaction();
  try {
    const company = await sequelize.models.Company.findByPk(companyId, { transaction: t });
    if (!company) {
      await t.rollback();
      return res.status(404).json({ message: 'Entreprise introuvable' });
    }

    const existingUser = await User.findOne({ where: { email }, transaction: t });
    if (existingUser) {
      await t.rollback();
      return res.status(400).json({ message: 'Cet email est déjà utilisé' });
    }

    const hashedPassword = await bcrypt.hash(password, 10);
    const newUser = await User.create(
      {
        username,
        email,
        password: hashedPassword,
        isActive: true,
        accountNumber: String(generateAccountNumber()),
      },
      { transaction: t }
    );

    const [companyRole] = await Role.findOrCreate({
      where: { name: 'COMPANY_ADMIN' },
      defaults: { name: 'COMPANY_ADMIN', description: 'Administrateur entreprise' },
      transaction: t,
    });

    await sequelize.models.UserRole.create(
      { userId: newUser.id, roleId: companyRole.id, companyId: parseInt(companyId, 10) },
      { transaction: t }
    );

    await t.commit();

    return res.status(201).json({
      message: 'Administrateur ajouté avec succès',
      admin: { id: newUser.id, username: newUser.username, email: newUser.email, role: 'COMPANY_ADMIN' },
      company: { id: company.companyId, name: company.name },
    });
  } catch (error) {
    await t.rollback();
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Création d'un commerce + gestionnaire optionnel ─────────────────────────
export const createCommerceAccount = async (req, res) => {
  const { commerceName, commerceEmail, username, email, password } = req.body;

  if (!commerceName || !commerceEmail) {
    return res.status(400).json({ message: 'Nom et email du commerce sont requis' });
  }

  const hasManager = !!(username && email && password);
  const t = await sequelize.transaction();

  try {
    let newUser = null;

    if (hasManager) {
      const existingUser = await User.findOne({ where: { email }, transaction: t });
      if (existingUser) {
        await t.rollback();
        return res.status(400).json({ message: 'Email gestionnaire déjà utilisé' });
      }
      const hashedPassword = await bcrypt.hash(password, 10);
      newUser = await User.create(
        { username, email, password: hashedPassword, isActive: true, accountNumber: String(generateAccountNumber()) },
        { transaction: t }
      );
    }

    const commerceData = { commerceName, commerceEmail };
    if (newUser) {
      commerceData.userId = newUser.id;
    }

    const newCommerce = await Commerce.create(commerceData, { transaction: t });

    if (newUser) {
      await newUser.update({ commerceId: newCommerce.commerceId }, { transaction: t });
    }

    await t.commit();
    return res.status(201).json({
      message: hasManager ? 'Commerce et gestionnaire créés avec succès' : 'Commerce créé avec succès',
      commerce: { id: newCommerce.commerceId, name: newCommerce.commercename, email: newCommerce.commerceemail },
      ...(newUser && { user: { id: newUser.id, username: newUser.username, email: newUser.email } }),
    });
  } catch (error) {
    await t.rollback();
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Liste des comptes admin (BIM + COMPANY_ADMIN) ───────────────────────────
export const getAdminAccounts = async (req, res) => {
  try {
    const { search, page = 1, pageSize = 20, paginate = 'false' } = req.query;
    const isPaginate = paginate === 'true';
    const limit = parseInt(pageSize, 10);
    const currentPage = parseInt(page, 10);
    const offset = (currentPage - 1) * limit;

    const userWhere = {};
    if (search) {
      userWhere[Op.or] = [
        { username: { [Op.like]: `%${search}%` } },
        { email: { [Op.like]: `%${search}%` } },
        { fullname: { [Op.like]: `%${search}%` } },
      ];
    }

    const queryOptions = {
      where: userWhere,
      attributes: {
        exclude: ['password', 'otp', 'otpExpires', 'resetPasswordToken', 'resetPasswordExpiresAt', 'refreshToken', 'token', 'TokenAbonemment', 'randomly'],
      },
      include: [
        {
          model: Role,
          as: 'role',
          where: { name: { [Op.in]: ['BIM', 'COMPANY_ADMIN'] } },
          required: true,
        },
      ],
      order: [['createdAt', 'DESC']],
      distinct: true,
    };

    if (isPaginate) {
      const { rows, count } = await User.findAndCountAll({ ...queryOptions, limit, offset });
      return res.status(200).json({
        data: rows,
        pagination: { total: count, page: currentPage, pageSize: limit, totalPages: Math.ceil(count / limit) },
      });
    }

    const users = await User.findAll(queryOptions);
    return res.status(200).json({ data: users, total: users.length });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Portail entreprise : gestion des admins de la company ───────────────────

export const getMyCompanyAdmins = async (req, res) => {
  try {
    const userId = req.user?.id;
    const myRole = await sequelize.models.UserRole.findOne({ where: { userId } });
    const companyId = myRole?.companyId;
    if (!companyId) return res.status(403).json({ message: 'Aucune entreprise associée à ce compte' });

    const companyRole = await Role.findOne({ where: { name: 'COMPANY_ADMIN' } });
    if (!companyRole) return res.status(200).json({ data: [] });

    const userRoles = await sequelize.models.UserRole.findAll({
      where: { companyId, roleId: companyRole.id },
    });
    const userIds = userRoles.map((ur) => ur.userId);

    const users = await User.findAll({
      where: { id: userIds },
      attributes: { exclude: ['password', 'otp', 'otpExpires', 'resetPasswordToken', 'resetPasswordExpiresAt', 'refreshToken', 'token', 'TokenAbonemment', 'randomly'] },
      order: [['createdAt', 'ASC']],
    });
    return res.status(200).json({ data: users });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

export const updateMyCompanyAdmin = async (req, res) => {
  try {
    const requesterId = req.user?.id;
    const targetId = parseInt(req.params.id, 10);
    const myRole = await sequelize.models.UserRole.findOne({ where: { userId: requesterId } });
    const companyId = myRole?.companyId;
    if (!companyId) return res.status(403).json({ message: 'Aucune entreprise associée à ce compte' });

    const targetRole = await sequelize.models.UserRole.findOne({ where: { userId: targetId, companyId } });
    if (!targetRole) return res.status(404).json({ message: 'Utilisateur introuvable dans votre entreprise' });

    const user = await User.findByPk(targetId);
    if (!user) return res.status(404).json({ message: 'Utilisateur introuvable' });

    const { username, email, password } = req.body;
    const updateData = {};
    if (username) updateData.username = username;
    if (email) updateData.email = email;
    if (password) updateData.password = await bcrypt.hash(password, 10);

    await user.update(updateData);
    return res.status(200).json({ message: 'Compte mis à jour avec succès' });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

export const deleteMyCompanyAdmin = async (req, res) => {
  try {
    const requesterId = req.user?.id;
    const targetId = parseInt(req.params.id, 10);

    if (requesterId === targetId) {
      return res.status(400).json({ message: 'Vous ne pouvez pas supprimer votre propre compte' });
    }

    const myRole = await sequelize.models.UserRole.findOne({ where: { userId: requesterId } });
    const companyId = myRole?.companyId;
    if (!companyId) return res.status(403).json({ message: 'Aucune entreprise associée à ce compte' });

    const targetRole = await sequelize.models.UserRole.findOne({ where: { userId: targetId, companyId } });
    if (!targetRole) return res.status(404).json({ message: 'Utilisateur introuvable dans votre entreprise' });

    await sequelize.models.UserRole.destroy({ where: { userId: targetId } });
    await User.destroy({ where: { id: targetId } });

    return res.status(200).json({ message: 'Compte supprimé avec succès' });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Liste des OTPs des utilisateurs ─────────────────────────────────────────
export const getOtps = async (req, res) => {
  try {
    const { page = 1, pageSize = 20, status, period } = req.query;
    const limit = parseInt(pageSize, 10);
    const offset = (parseInt(page, 10) - 1) * limit;

    const where = {
      email: { [Op.ne]: 'bimbank@bimreseau.com' },
      otp: { [Op.ne]: null },
    };

    const now = new Date();

    if (status === 'active') {
      where.otpExpires = { [Op.gt]: now };
    } else if (status === 'expired') {
      where.otpExpires = { [Op.lte]: now };
    }

    if (period) {
      const periodStart = getDateRangeByPeriod(period);
      if (periodStart) {
        where.createdAt = { [Op.gte]: periodStart };
      }
    }

    const { rows, count } = await User.findAndCountAll({
      where,
      attributes: ['id', 'username', 'fullname', 'email', 'otp', 'otpExpires', 'createdAt'],
      order: [['createdAt', 'DESC']],
      limit,
      offset,
    });

    const data = rows.map((u) => ({
      id: u.id,
      user: { id: u.id, username: u.username, email: u.email },
      otp: u.otp,
      code: u.otp,
      expiresAt: u.otpExpires,
      createdAt: u.createdAt,
      status: u.otpExpires && u.otpExpires > now ? 'active' : 'expired',
      type: 'activation',
    }));

    return res.status(200).json({
      data,
      pagination: { total: count, page: parseInt(page, 10), pageSize: limit, totalPages: Math.ceil(count / limit) },
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Statistiques de solde des utilisateurs ───────────────────────────────────
export const getUsersBalanceStats = async (req, res) => {
  try {
    const { period, createdAtFrom, createdAtTo } = req.query;

    // Base : exclure le compte système
    const baseWhere = { email: { [Op.ne]: 'bimbank@bimreseau.com' } };

    // Filtre temporel uniquement pour les compteurs d'utilisateurs (inscrits sur la période)
    const periodWhere = { ...baseWhere };
    if (period) {
      const periodStart = getDateRangeByPeriod(period);
      if (periodStart) periodWhere.createdAt = { [Op.gte]: periodStart };
    } else if (createdAtFrom || createdAtTo) {
      const dateWhere = {};
      if (createdAtFrom) dateWhere[Op.gte] = parseLocalDayStart(createdAtFrom);
      if (createdAtTo) dateWhere[Op.lte] = parseLocalDayEnd(createdAtTo);
      periodWhere.createdAt = dateWhere;
    }

    // Montant rechargé (FlexPay + recharges manuelles approuvées) sur la
    // même période que `newUsers` — même filtre de date que `periodWhere`.
    const rechargeWhere = { status: 'success' };
    if (periodWhere.createdAt) rechargeWhere.createdAt = periodWhere.createdAt;

    const [totalBalance, totalUsers, activeUsers, newUsers, totalRecharged] = await Promise.all([
      // Solde total = TOUJOURS la somme de tous les utilisateurs (pas de filtre date)
      User.sum('soldNumber', { where: baseWhere }),
      User.count({ where: baseWhere }),
      User.count({ where: { ...baseWhere, isActive: true } }),
      // Nouveaux inscrits sur la période sélectionnée
      User.count({ where: periodWhere }),
      TransactionRecharge.sum('amount', { where: rechargeWhere }),
    ]);

    return res.status(200).json({
      totalBalance: totalBalance ?? 0,
      totalUsers,
      activeUsers,
      newUsers,
      totalRecharged: totalRecharged ?? 0,
      period: period || 'all',
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Mot de passe de transaction d'un utilisateur ────────────────────────────
export const getTransactionPassword = async (req, res) => {
  try {
    const { id } = req.params;

    // Un utilisateur peut toujours retrouver SON PROPRE code ("J'ai oublié
    // mon code" côté app). Voir le code d'un AUTRE utilisateur est réservé
    // au rôle BIM (utilisé par admin-bim en support client).
    if (Number(id) !== req.user.id) {
      const userRoleRecord = await sequelize.models.UserRole.findOne({ where: { userId: req.user.id } });
      const roleName = userRoleRecord
        ? (await Role.findByPk(userRoleRecord.roleId))?.name
        : null;
      if (roleName !== 'BIM') {
        return res.status(403).json({ message: "Vous ne pouvez consulter que votre propre code." });
      }
    }

    const user = await User.findByPk(id, {
      attributes: ['id', 'username', 'email', 'randomly', 'randomlyPlain'],
    });
    if (!user) return res.status(404).json({ message: 'Utilisateur introuvable' });

    return res.status(200).json({
      userId: user.id,
      username: user.username,
      randomly: user.randomlyPlain ?? null,
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Recharge admin d'un compte utilisateur ──────────────────────────────────
// Réutilise exactement la même logique qu'une vraie recharge FlexPay
// (creditBim) : frais d'abonnement prélevés sur la première recharge,
// TokenAbonemment généré, Transaction/Notification/Historique créés.
// Avant, cette route ne faisait que soldNumber += amount — un utilisateur
// crédité uniquement par l'admin n'activait donc jamais son abonnement et
// restait bloqué pour les transferts malgré un solde suffisant.
export const adminRechargeUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { amount } = req.body;

    if (!amount || isNaN(amount) || Number(amount) <= 0) {
      return res.status(400).json({ message: 'Montant invalide' });
    }

    const user = await User.findByPk(id);
    if (!user) return res.status(404).json({ message: 'Utilisateur introuvable' });

    const previousBalance = parseFloat(user.soldNumber ?? 0);
    const result = await creditBim(user.id, Number(amount), OWNER_EMAIL);

    if (!result.ok) {
      return res.status(400).json({
        message: result.reason === 'montant_trop_faible'
          ? "Montant trop faible pour activer l'abonnement (minimum > 1 EC pour une première recharge)"
          : 'Opération refusée',
      });
    }

    return res.status(200).json({
      message: `${amount} EC ajoutés au compte de ${user.username}`,
      previousBalance,
      newBalance: result.userItem.soldNumber,
      subscriptionActivated: !result.aDejaAbonnement,
      userId: user.id,
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── Réinitialisation du mot de passe d'un utilisateur par l'admin ───────────
export const adminResetUserPassword = async (req, res) => {
  try {
    const { id } = req.params;
    const user = await User.findByPk(id);
    if (!user) return res.status(404).json({ message: 'Utilisateur introuvable' });

    const newPassword = generatePassword6Digits();
    const hashed = await bcrypt.hash(newPassword, 10);
    await user.update({ password: hashed });

    return res.status(200).json({
      message: `Mot de passe réinitialisé pour ${user.username}`,
      newPassword,
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─── SOS Utilisateur ─────────────────────────────────────────────────────────

export const sendUserSOS = async (req, res) => {
  try {
    const userId = req.user?.id;
    const { category = 'securite', type, subType, caseLocation, contactPhone, latitude, longitude } = req.body;

    const VALID_TYPES_SECURITE = ['suspect', 'urgence', 'secours'];
    const VALID_SUBTYPES_SANTE = ['ebola', 'cas_suspect', 'autre'];

    if (category === 'sante') {
      if (!VALID_SUBTYPES_SANTE.includes(subType)) {
        return res.status(400).json({ message: 'Sous-type SOS santé invalide (ebola | cas_suspect | autre)' });
      }
    } else {
      if (!VALID_TYPES_SECURITE.includes(type)) {
        return res.status(400).json({ message: 'Type SOS invalide (suspect | urgence | secours)' });
      }
    }

    const user = await User.findByPk(userId, {
      attributes: ['id', 'username', 'email', 'telephone'],
    });
    if (!user) return res.status(404).json({ message: 'Utilisateur introuvable' });

    const sos = await UserSOS.create({
      userId,
      category,
      type: category === 'sante' ? 'sante' : type,
      subType:       category === 'sante' ? subType       : null,
      caseLocation:  category === 'sante' ? (caseLocation ?? null) : null,
      contactPhone:  contactPhone ?? user.telephone ?? null,
      latitude:  latitude  ?? null,
      longitude: longitude ?? null,
      status: 'active',
    });

    const TYPE_LABEL = {
      suspect: '🟠 Suspect',
      urgence: '🔴 Urgence',
      secours: '🆘 AU SECOURS',
      sante:   '🏥 SOS Santé',
    };
    const SUBTYPE_LABEL = {
      ebola:      '🦠 Ebola',
      cas_suspect: '⚠️ Cas suspect de maladie',
      autre:      '🏥 Autre urgence médicale',
    };

    const mapsLink = latitude && longitude
      ? `https://maps.google.com/?q=${latitude},${longitude}`
      : 'Position inconnue';

    const payload = {
      sosId:        sos.sosId,
      category,
      type:         category === 'sante' ? 'sante' : type,
      typeLabel:    category === 'sante' ? TYPE_LABEL['sante'] : TYPE_LABEL[type],
      subType:      subType ?? null,
      subTypeLabel: subType ? SUBTYPE_LABEL[subType] : null,
      caseLocation: caseLocation ?? null,
      contactPhone: sos.contactPhone,
      source:       'user',
      userId,
      userName:     user.username,
      telephone:    user.telephone ?? null,
      latitude,
      longitude,
      mapsLink,
      createdAt:    sos.createdAt,
    };

    emitSOSAlert(payload);

    const emailSubject = category === 'sante'
      ? `${SUBTYPE_LABEL[subType] ?? 'SOS Santé'} — Alerte sanitaire BIM NEXT`
      : `${TYPE_LABEL[type]} — Alerte SOS utilisateur BIM NEXT`;

    try {
      await sendEmail({
        to: process.env.SUPPORT_EMAIL || 'support@bimreseau.com',
        subject: emailSubject,
        html: `
          <h2 style="color:#DC2626">🚨 ${category === 'sante' ? 'Alerte Sanitaire' : 'Alerte SOS Sécurité'}</h2>
          ${category === 'sante' ? `<p><b>Type :</b> ${SUBTYPE_LABEL[subType] ?? subType}</p>` : `<p><b>Type :</b> ${TYPE_LABEL[type]}</p>`}
          <p><b>Utilisateur :</b> ${user.username} (${user.email})</p>
          <p><b>Téléphone :</b> ${sos.contactPhone ?? 'Non renseigné'}</p>
          ${caseLocation ? `<p><b>Localisation du cas :</b> ${caseLocation}</p>` : ''}
          <p><b>Position GPS :</b> <a href="${mapsLink}">${mapsLink}</a></p>
          <p><b>Heure :</b> ${new Date().toLocaleString('fr-FR')}</p>
          <hr/>
          <p style="color:#666">Connectez-vous au panneau admin BIM NEXT pour gérer cette alerte.</p>
        `,
      });
    } catch { /* email non bloquant */ }

    return res.status(201).json({ message: 'Alerte SOS envoyée', sos: payload });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

export const resolveUserSOS = async (req, res) => {
  try {
    const { sosId } = req.params;
    const sos = await UserSOS.findByPk(sosId);
    if (!sos) return res.status(404).json({ message: 'Alerte introuvable' });
    await sos.update({ status: 'resolved', resolvedAt: new Date() });
    return res.json({ message: 'Alerte résolue', sosId });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

export const getUserSOSAlerts = async (req, res) => {
  try {
    const { status = 'active' } = req.query;
    const alerts = await UserSOS.findAll({
      where: status !== 'all' ? { status } : {},
      include: [{
        model: User, as: 'user',
        attributes: ['id', 'username', 'email', 'telephone'],
      }],
      order: [['createdAt', 'DESC']],
    });
    return res.json({ data: alerts, total: alerts.length });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

// ─────────────────────────────────────────────────────────────────────────────
// POST /auth/admin/reset-all-balances
// Remet le soldNumber de TOUS les utilisateurs BIM NEXT à 0.
// Action irréversible — réservée aux super-admins BIM.
// ─────────────────────────────────────────────────────────────────────────────
export const resetAllBalances = async (req, res) => {
  try {
    // Double confirmation via corps de la requête
    const { confirmation } = req.body;
    if (confirmation !== 'RESET_ALL_BALANCES') {
      return res.status(400).json({
        message: 'Confirmation requise. Envoyez { confirmation: "RESET_ALL_BALANCES" }.',
      });
    }

    const [affectedRows] = await User.update(
      { soldNumber: 0 },
      { where: {} }   // tous les utilisateurs
    );

    // Log l'action dans l'historique si possible
    try {
      const adminId = req.user?.id;
      const { History } = await import('../models/index.js');
      await History.create({
        userId:   adminId,
        action:   'Réinitialisation',
        resource: 'soldNumber (all users)',
        details:  `Reset de ${affectedRows} soldes à 0 effectué par l'admin #${adminId}`,
        status:   'success',
      });
    } catch { /* ne pas bloquer si historique échoue */ }

    return res.json({
      message: `✅ Réinitialisation effectuée. ${affectedRows} solde(s) remis à 0.`,
      affectedRows,
    });
  } catch (error) {
    res.status(500).json({ message: 'Erreur serveur', error: error.message });
  }
};

export {
  register,
  quickAccess,
  phoneLogin,
  setupPassword,
  login,
  askPasswordReset,
  resetPassword,
  resetLinkPage,
  resetLinkConfirm,
  resetStatus,
  getAllUsers,
  getUserById,
  updateUserProfile,
  updateUserPassword,
  secureMyAccount,
  desactivateUser,
  deleteUser,
  deleteAccount,
  refreshToken,
  getMe,
  createUsers,
  verifyOtp,
  logOut,
  storeExpoPushToken,
  createAgent,
  veryfUserPass,
};