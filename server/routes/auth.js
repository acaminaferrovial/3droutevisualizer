import express from 'express';
import User from '../models/User.js';
import Activity from '../models/Activity.js';
import Gear from '../models/Gear.js';
import {
  hashPassword,
  verifyPassword,
  signToken,
  verifyToken,
  sanitizeUser,
  generateGarminApiKey,
  encryptSecret
} from '../utils/auth.js';
import {
  verifyIntervalsCredentials,
  isIntervalsOAuthEnabled,
  buildIntervalsOAuthAuthorizeUrl,
  exchangeIntervalsOAuthCode
} from '../utils/intervalsSync.js';
import { requireAuth } from '../middleware/auth.js';
import { SECURITY_CONFIG, getPublicSecurityPolicy } from '../config/security.js';
import { createRateLimiter } from '../middleware/security.js';

const router = express.Router();

const authBruteForceLimiter = createRateLimiter({
  windowMs: SECURITY_CONFIG.rateLimitWindowMs,
  maxRequests: SECURITY_CONFIG.authRateLimitMaxAttempts,
  message: 'Demasiados intentos de acceso. Espera unos minutos antes de volver a intentarlo.'
});

/**
 * GET /api/auth/policy
 * Devuelve los parámetros públicos de seguridad para adaptar la interfaz
 */
router.get('/policy', (req, res) => {
  res.json({
    success: true,
    policy: {
      ...getPublicSecurityPolicy(),
      intervalsOAuthEnabled: isIntervalsOAuthEnabled()
    }
  });
});

/**
 * POST /api/auth/register
 * Deshabilitado por defecto en producción (ALLOW_PUBLIC_REGISTRATION=false -> solo login)
 */
router.post('/register', authBruteForceLimiter, async (req, res) => {
  if (!SECURITY_CONFIG.allowPublicRegistration) {
    return res.status(403).json({
      success: false,
      error: 'El registro público está deshabilitado. Solicita acceso al administrador.'
    });
  }
  try {
    const {
      name,
      email,
      password,
      location = '',
      primarySport = 'Ride',
      weightKg = null,
      ftpWatts = null
    } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'El nombre es obligatorio' });
    }
    if (!email || !email.trim()) {
      return res.status(400).json({ success: false, error: 'El email es obligatorio' });
    }
    if (!password || String(password).length < SECURITY_CONFIG.minPasswordLength) {
      return res.status(400).json({
        success: false,
        error: `La contraseña debe tener al menos ${SECURITY_CONFIG.minPasswordLength} caracteres`
      });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(400).json({ success: false, error: 'Ya existe una cuenta con ese email' });
    }

    const user = await User.create({
      name: name.trim(),
      email: normalizedEmail,
      passwordHash: hashPassword(password),
      location: location.trim(),
      primarySport,
      weightKg: weightKg !== '' && weightKg !== null ? Number(weightKg) : null,
      ftpWatts: ftpWatts !== '' && ftpWatts !== null ? Number(ftpWatts) : null
    });

    const token = signToken({ id: String(user._id), email: user.email });
    res.status(201).json({
      success: true,
      token,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/auth/login
 * Inicio de sesión con email y contraseña (protegido contra fuerza bruta)
 */
router.post('/login', authBruteForceLimiter, async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, error: 'Introduce tu email y contraseña' });
    }

    const user = await User.findOne({ email: String(email).trim().toLowerCase() });
    if (!user || !verifyPassword(password, user.passwordHash)) {
      return res.status(401).json({ success: false, error: 'Credenciales incorrectas' });
    }

    const token = signToken({ id: String(user._id), email: user.email });
    res.json({
      success: true,
      token,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Error interno al iniciar sesión' });
  }
});

/**
 * GET /api/auth/demo-users
 * Deshabilitado por defecto en PRO (ENABLE_DEMO_LOGIN=false) para no exponer usuarios ni emails
 */
router.get('/demo-users', async (req, res) => {
  if (!SECURITY_CONFIG.enableDemoLogin) {
    return res.status(403).json({ success: false, error: 'Acceso demo deshabilitado' });
  }
  try {
    const users = await User.find().select('name email location primarySport').sort({ createdAt: 1 }).lean();
    res.json({ success: true, users });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/auth/me
 * Perfil del usuario actual + contadores rápidos
 */
router.get('/me', requireAuth, async (req, res) => {
  try {
    const [user, activitiesCount, bikesCount] = await Promise.all([
      User.findById(req.user.id),
      Activity.countDocuments({ userId: req.user._id }),
      Gear.countDocuments({ userId: req.user._id, category: 'bike' })
    ]);

    if (!user) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }

    res.json({
      success: true,
      user: sanitizeUser(user),
      summary: {
        activitiesCount,
        bikesCount
      }
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/auth/me
 * Actualizar datos de Mi Perfil
 */
router.put('/me', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }

    const {
      name,
      email,
      bio,
      location,
      primarySport,
      weightKg,
      ftpWatts,
      maxHeartrate,
      restingHeartrate,
      newPassword
    } = req.body;

    if (email && email.trim().toLowerCase() !== user.email) {
      const normalized = email.trim().toLowerCase();
      const taken = await User.findOne({ email: normalized, _id: { $ne: user._id } });
      if (taken) {
        return res.status(400).json({ success: false, error: 'Ese email ya está en uso por otro usuario' });
      }
      user.email = normalized;
    }

    if (name !== undefined && name.trim()) user.name = name.trim();
    if (bio !== undefined) user.bio = bio.trim();
    if (location !== undefined) user.location = location.trim();
    if (primarySport !== undefined) user.primarySport = primarySport;
    if (weightKg !== undefined) user.weightKg = weightKg !== '' && weightKg !== null ? Number(weightKg) : null;
    if (ftpWatts !== undefined) user.ftpWatts = ftpWatts !== '' && ftpWatts !== null ? Number(ftpWatts) : null;
    if (maxHeartrate !== undefined) {
      user.maxHeartrate = maxHeartrate !== '' && maxHeartrate !== null ? Number(maxHeartrate) : null;
    }
    if (restingHeartrate !== undefined) {
      user.restingHeartrate = restingHeartrate !== '' && restingHeartrate !== null ? Number(restingHeartrate) : null;
    }
    if (newPassword !== undefined && String(newPassword).trim().length > 0) {
      if (String(newPassword).trim().length < SECURITY_CONFIG.minPasswordLength) {
        return res.status(400).json({
          success: false,
          error: `La nueva contraseña debe tener al menos ${SECURITY_CONFIG.minPasswordLength} caracteres`
        });
      }
      user.passwordHash = hashPassword(String(newPassword).trim());
    }

    await user.save();

    res.json({
      success: true,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/auth/garmin-key
 * Genera o rota la clave API personal para conectar el Garmin Edge 1040 (solo visible una vez)
 */
router.post('/garmin-key', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }

    const { raw, hash, prefix } = generateGarminApiKey();
    user.garminApiKeyHash = hash;
    user.garminApiKeyPrefix = prefix;
    await user.save();

    res.json({
      success: true,
      apiKey: raw,
      prefix,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * DELETE /api/auth/garmin-key
 * Revoca la clave API del Garmin Edge 1040
 */
router.delete('/garmin-key', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }

    user.garminApiKeyHash = null;
    user.garminApiKeyPrefix = '';
    await user.save();

    res.json({
      success: true,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * PUT /api/auth/intervals
 * Guarda y verifica la API Key gratuita de Intervals.icu (cifrada en MongoDB) para sincronización automática
 */
router.put('/intervals', requireAuth, async (req, res) => {
  try {
    const { apiKey, athleteId = '0', autoSync = true } = req.body;
    if (!apiKey || !String(apiKey).trim()) {
      return res.status(400).json({ success: false, error: 'Introduce tu API Key de Intervals.icu' });
    }

    const verified = await verifyIntervalsCredentials(String(apiKey).trim(), athleteId);

    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }

    user.intervalsApiKeyEnc = encryptSecret(String(apiKey).trim());
    user.intervalsAuthType = 'apikey';
    user.intervalsAthleteId = String(verified.athleteId || athleteId || '0').trim();
    user.intervalsAutoSync = Boolean(autoSync);
    await user.save();

    res.json({
      success: true,
      athleteName: verified.name,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

function resolvePublicOrigin(req) {
  if (process.env.APP_BASE_URL) {
    return String(process.env.APP_BASE_URL).replace(/\/+$/, '');
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.get('host') || 'localhost:4000').split(',')[0].trim();
  return `${proto}://${host}`;
}

/**
 * GET /api/auth/intervals/oauth/url
 * Genera la URL de autorización OAuth2 de Intervals.icu para el usuario autenticado
 */
router.get('/intervals/oauth/url', requireAuth, (req, res) => {
  try {
    if (!isIntervalsOAuthEnabled()) {
      return res.status(503).json({
        success: false,
        error: 'El acceso con un clic (OAuth2) requiere configurar INTERVALS_CLIENT_ID e INTERVALS_CLIENT_SECRET en el servidor.'
      });
    }

    const publicOrigin = resolvePublicOrigin(req);
    const redirectUri = process.env.INTERVALS_REDIRECT_URI || `${publicOrigin}/api/auth/intervals/oauth/callback`;
    const returnOrigin = String(req.query.returnOrigin || publicOrigin).replace(/\/+$/, '');

    const state = signToken(
      {
        purpose: 'intervals_oauth',
        userId: String(req.user.id),
        redirectUri,
        returnOrigin
      },
      600
    );

    const url = buildIntervalsOAuthAuthorizeUrl({ redirectUri, state });
    res.json({ success: true, url });
  } catch (err) {
    res.status(400).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/auth/intervals/oauth/callback
 * Recibe el código OAuth2 desde Intervals.icu, lo intercambia por access_token y vuelve a la app
 */
router.get('/intervals/oauth/callback', async (req, res) => {
  const fallbackOrigin = resolvePublicOrigin(req);
  try {
    const { code, state, error } = req.query;
    const payload = verifyToken(String(state || ''));
    const returnOrigin = payload?.returnOrigin || fallbackOrigin;

    if (!payload || payload.purpose !== 'intervals_oauth' || !payload.userId) {
      return res.redirect(`${returnOrigin}/?intervals_oauth=invalid_state`);
    }

    if (error || !code) {
      return res.redirect(`${returnOrigin}/?intervals_oauth=cancelled`);
    }

    const redirectUri =
      payload.redirectUri || process.env.INTERVALS_REDIRECT_URI || `${fallbackOrigin}/api/auth/intervals/oauth/callback`;

    const tokenInfo = await exchangeIntervalsOAuthCode(String(code), redirectUri);
    const user = await User.findById(payload.userId);
    if (!user) {
      return res.redirect(`${returnOrigin}/?intervals_oauth=user_not_found`);
    }

    user.intervalsApiKeyEnc = encryptSecret(tokenInfo.accessToken);
    user.intervalsAuthType = 'oauth';
    user.intervalsAthleteId = tokenInfo.athleteId || '0';
    user.intervalsAutoSync = true;
    await user.save();

    return res.redirect(`${returnOrigin}/?intervals_oauth=connected`);
  } catch (err) {
    console.error('Error en OAuth2 callback de Intervals.icu:', err.message);
    return res.redirect(`${fallbackOrigin}/?intervals_oauth=error`);
  }
});

/**
 * DELETE /api/auth/intervals
 * Desvincula Intervals.icu del perfil del usuario
 */
router.delete('/intervals', requireAuth, async (req, res) => {
  try {
    const user = await User.findById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'Usuario no encontrado' });
    }

    user.intervalsApiKeyEnc = null;
    user.intervalsAuthType = null;
    user.intervalsAthleteId = '0';
    user.intervalsLastSyncAt = null;
    await user.save();

    res.json({
      success: true,
      user: sanitizeUser(user)
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

export default router;
