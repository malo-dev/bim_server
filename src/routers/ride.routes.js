import express from 'express';
import {
  estimateRide,
  requestRide,
  getRideByNumber,
  getUserRides,
  getMyActiveRide,
  cancelRide,
  rateRide,
  acceptRide,
  declineRide,
  arrivedRide,
  startRide,
  completeRideByChauffeur,
  cancelRideByChauffeur,
  getChauffeurActiveRide,
  getChauffeurPendingOffer,
  getAllRidesAdmin,
  getLiveRidesAdmin,
  adminAssignChauffeur,
  getAvailableChauffeursAdmin,
  getAvailableChauffeurs,
  offerRideToChauffeur,
  ensureDispatch,
} from '../controllers/ride.controller.js';
import authMiddleware from '../../middlewares/auth.middleware.js';
import requireBimAdmin from '../../middlewares/requireBimAdmin.middleware.js';

const router = express.Router();

router.post('/estimate', authMiddleware, estimateRide);
router.post('/request', authMiddleware, requestRide);
router.get('/history', authMiddleware, getUserRides);
// Course en cours du passager — AVANT '/:rideNumber'.
router.get('/active', authMiddleware, getMyActiveRide);
router.get('/chauffeur/active', authMiddleware, getChauffeurActiveRide);
router.get('/chauffeur/offer', authMiddleware, getChauffeurPendingOffer);

// ── Le passager choisit lui-même son chauffeur ──
router.get('/:rideNumber/chauffeurs', authMiddleware, getAvailableChauffeurs);
router.post('/:rideNumber/offer/:chauffeurId', authMiddleware, offerRideToChauffeur);
// ── Attribution automatique : (re)lance la recherche du chauffeur le plus proche ──
router.post('/:rideNumber/dispatch', authMiddleware, ensureDispatch);

// ── Admin (admin-bim) — rôle BIM uniquement ──
router.get('/admin/all', authMiddleware, requireBimAdmin, getAllRidesAdmin);
router.get('/admin/live', authMiddleware, requireBimAdmin, getLiveRidesAdmin);
router.get('/admin/available-chauffeurs', authMiddleware, requireBimAdmin, getAvailableChauffeursAdmin);
router.post('/admin/:rideNumber/assign', authMiddleware, requireBimAdmin, adminAssignChauffeur);
router.get('/:rideNumber', authMiddleware, getRideByNumber);
router.put('/:rideNumber/cancel', authMiddleware, cancelRide);
router.post('/:rideNumber/rate', authMiddleware, rateRide);

// ── Côté chauffeur (mode chauffeur, même app) ──
router.post('/:rideNumber/accept', authMiddleware, acceptRide);
router.post('/:rideNumber/decline', authMiddleware, declineRide);
router.put('/:rideNumber/arrived', authMiddleware, arrivedRide);
router.put('/:rideNumber/start', authMiddleware, startRide);
router.put('/:rideNumber/complete', authMiddleware, completeRideByChauffeur);
router.put('/:rideNumber/chauffeur-cancel', authMiddleware, cancelRideByChauffeur);

export default router;
