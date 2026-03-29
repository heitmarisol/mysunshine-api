/**
 * MySunshine - Backend Server
 * Servidor para integración con Mercado Pago
 * 
 * INSTALACIÓN:
 * 1. Navega a la carpeta server: cd server
 * 2. Instala dependencias: npm install
 * 3. Crea un archivo .env con tu MP_ACCESS_TOKEN
 * 4. Ejecuta el servidor: npm start
 */

// Cargar variables de entorno
require('dotenv').config();

const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const path = require('path');
const { MercadoPagoConfig, Preference } = require('mercadopago');

const app = express();
const PORT = process.env.PORT || 3000;

// ===== MIDDLEWARE DE SEGURIDAD =====

// Helmet - Headers de seguridad
app.use(helmet());

// CORS - Configuración segura
const allowedOrigins = [
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    'http://localhost:3000',
    'https://mysunshine.ar',
    'https://www.mysunshine.ar',
    'https://mysunshine-api.onrender.com'
];

app.use(cors({
    origin: function (origin, callback) {
        // Permitir requests sin origin (como Postman o servidor)
        if (!origin) return callback(null, true);
        if (allowedOrigins.indexOf(origin) === -1) {
            const msg = 'CORS: Origen no permitido';
            return callback(new Error(msg), false);
        }
        return callback(null, true);
    },
    methods: ['GET', 'POST'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true
}));

// Rate Limiting - Prevenir ataques de fuerza bruta
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutos
    max: 100, // máximo 100 requests por IP
    message: {
        error: 'Demasiadas solicitudes. Intenta de nuevo en 15 minutos.'
    },
    standardHeaders: true,
    legacyHeaders: false
});
app.use(limiter);

// Rate limiter más estricto para pagos
const paymentLimiter = rateLimit({
    windowMs: 60 * 1000, // 1 minuto
    max: 10, // máximo 10 intentos de pago por minuto
    message: {
        error: 'Demasiados intentos de pago. Intenta de nuevo en 1 minuto.'
    }
});

// JSON parser con límite de tamaño
app.use(express.json({ limit: '10kb' }));

// ===== VALIDACIÓN DE TOKEN =====
const MP_ACCESS_TOKEN = process.env.MP_ACCESS_TOKEN;

if (!MP_ACCESS_TOKEN || MP_ACCESS_TOKEN === 'YOUR_ACCESS_TOKEN') {
    console.error('\n❌ ERROR: MP_ACCESS_TOKEN no configurado');
    console.error('   Crea un archivo .env con tu token de Mercado Pago\n');
    process.exit(1);
}

const client = new MercadoPagoConfig({
    accessToken: MP_ACCESS_TOKEN,
    options: {
        timeout: 5000
    }
});

const preference = new Preference(client);

// ===== FUNCIONES DE VALIDACIÓN =====

function sanitizeString(str) {
    if (typeof str !== 'string') return '';
    return str.replace(/[<>\"'&]/g, '').trim().substring(0, 200);
}

function validateItem(item) {
    return {
        id: String(item.id || '').substring(0, 50),
        title: sanitizeString(item.title),
        quantity: Math.min(Math.max(parseInt(item.quantity) || 1, 1), 100),
        unit_price: Math.min(Math.max(parseFloat(item.unit_price) || 0, 0), 10000000)
    };
}

// ===== ENDPOINTS =====

// Health check endpoint
app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        message: 'MySunshine API Server',
        endpoints: {
            createPreference: 'POST /create-preference',
            webhook: 'POST /webhook',
            checkEmail: 'POST /check-email'
        }
    });
});

// ===== SISTEMA DE DESCUENTO PRIMERA COMPRA =====
const EMAILS_FILE = path.join(__dirname, 'emails.json');

function loadEmails() {
    try {
        if (fs.existsSync(EMAILS_FILE)) {
            return JSON.parse(fs.readFileSync(EMAILS_FILE, 'utf8'));
        }
    } catch (e) {
        console.error('Error loading emails:', e);
    }
    return [];
}

function saveEmails(emails) {
    fs.writeFileSync(EMAILS_FILE, JSON.stringify(emails, null, 2), 'utf8');
}

/**
 * Verificar email para descuento de primera compra
 * Si el email es nuevo, lo registra y devuelve hasDiscount: true (10% OFF)
 * Si ya existe, devuelve hasDiscount: false
 */
app.post('/check-email', (req, res) => {
    try {
        const { email } = req.body;

        if (!email || typeof email !== 'string') {
            return res.status(400).json({ error: 'Email requerido' });
        }

        const cleanEmail = email.trim().toLowerCase();

        // Validar formato de email
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanEmail)) {
            return res.status(400).json({ error: 'Email inválido' });
        }

        const emails = loadEmails();
        const exists = emails.some(e => e.email === cleanEmail);

        if (!exists) {
            // Nuevo cliente - registrar y dar descuento
            emails.push({
                email: cleanEmail,
                registeredAt: new Date().toISOString(),
                discountUsed: false
            });
            saveEmails(emails);
            console.log(`🎉 Nuevo cliente registrado: ${cleanEmail} → 10% OFF`);
            return res.json({ isNew: true, hasDiscount: true, discount: 10 });
        } else {
            // Cliente existente
            console.log(`👋 Cliente existente: ${cleanEmail}`);
            return res.json({ isNew: false, hasDiscount: false, discount: 0 });
        }

    } catch (error) {
        console.error('Error checking email:', error);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});

/**
 * Crear preferencia de pago
 * Endpoint para crear una preferencia de Mercado Pago
 */
app.post('/create-preference', paymentLimiter, async (req, res) => {
    try {
        const { items, payer } = req.body;

        // Validación de entrada
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({
                error: 'No items provided'
            });
        }

        if (items.length > 50) {
            return res.status(400).json({
                error: 'Máximo 50 items permitidos'
            });
        }

        // Validar y sanitizar items
        const validatedItems = items.map(validateItem);
        
        // Verificar que todos los items sean válidos
        const invalidItems = validatedItems.filter(item => 
            !item.title || item.unit_price <= 0 || item.quantity <= 0
        );
        
        if (invalidItems.length > 0) {
            return res.status(400).json({
                error: 'Items inválidos detectados'
            });
        }

        // Construir preferencia
        const preferenceData = {
            items: validatedItems.map(item => ({
                id: item.id,
                title: item.title,
                quantity: item.quantity,
                unit_price: item.unit_price,
                currency_id: 'ARS'
            })),
            back_urls: {
                success: process.env.SUCCESS_URL || 'https://mysunshine.ar/index.html?status=approved',
                failure: process.env.FAILURE_URL || 'https://mysunshine.ar/index.html?status=failure',
                pending: process.env.PENDING_URL || 'https://mysunshine.ar/index.html?status=pending'
            },
            auto_return: 'approved',
            statement_descriptor: 'MYSUNSHINE',
            external_reference: `order_${Date.now()}`
        };

        // Agregar payer solo si tiene email válido
        const payerEmail = payer && sanitizeString(payer.email || '').substring(0, 100);
        if (payerEmail) {
            preferenceData.payer = { email: payerEmail };
        }

        // Agregar notification_url solo si está configurada
        const webhookUrl = process.env.WEBHOOK_URL;
        if (webhookUrl && webhookUrl !== 'https://your-server.com/webhook') {
            preferenceData.notification_url = webhookUrl;
        }

        // Crear preferencia en Mercado Pago
        const response = await preference.create({ body: preferenceData });

        console.log('Preference created:', response.id);

        res.json({
            id: response.id,
            init_point: response.init_point,
            sandbox_init_point: response.sandbox_init_point
        });

    } catch (error) {
        console.error('Error creating preference:', error);
        res.status(500).json({
            error: 'Error creating payment preference',
            message: error.message
        });
    }
});

/**
 * Webhook para recibir notificaciones de Mercado Pago
 * Mercado Pago enviará notificaciones aquí cuando cambie el estado de un pago
 */
app.post('/webhook', async (req, res) => {
    try {
        const { type, data } = req.body;

        console.log('Webhook received:', { type, data });

        if (type === 'payment') {
            const paymentId = data.id;
            
            // Aquí puedes obtener información del pago y actualizar tu base de datos
            // const payment = await new Payment(client).get({ id: paymentId });
            // console.log('Payment status:', payment.status);
            
            // Actualizar orden en tu sistema
            // await updateOrderStatus(payment.external_reference, payment.status);
        }

        res.status(200).send('OK');

    } catch (error) {
        console.error('Webhook error:', error);
        res.status(500).send('Error processing webhook');
    }
});

/**
 * Obtener información de un pago
 */
app.get('/payment/:id', async (req, res) => {
    try {
        const { Payment } = require('mercadopago');
        const payment = new Payment(client);
        
        const paymentInfo = await payment.get({ id: req.params.id });
        
        res.json({
            id: paymentInfo.id,
            status: paymentInfo.status,
            status_detail: paymentInfo.status_detail,
            amount: paymentInfo.transaction_amount,
            payer: paymentInfo.payer
        });

    } catch (error) {
        console.error('Error getting payment:', error);
        res.status(500).json({
            error: 'Error getting payment information'
        });
    }
});

// Start server
app.listen(PORT, () => {
    console.log(`
╔════════════════════════════════════════════════╗
║                                                ║
║   🌞 MySunshine API Server                     ║
║                                                ║
║   Server running on: http://localhost:${PORT}      ║
║                                                ║
║   Endpoints:                                   ║
║   • POST /create-preference                    ║
║   • POST /webhook                              ║
║   • GET  /payment/:id                          ║
║   • POST /check-email (descuento 1ra compra)   ║
║                                                ║
╚════════════════════════════════════════════════╝
    `);
    
    if (client.accessToken === 'YOUR_ACCESS_TOKEN') {
        console.log('\n⚠️  ADVERTENCIA: Configura tu Access Token de Mercado Pago');
        console.log('   Edita server.js y reemplaza YOUR_ACCESS_TOKEN\n');
    }
});
