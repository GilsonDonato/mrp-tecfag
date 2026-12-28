const express = require('express');
const sqlite3 = require('sqlite3').verbose();
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const os = require('os');
const qrGenerator = require('./qrcode');
const travelFinance = require('./fleet-travel-finance');

function detectLocalLanIp() {
    try {
        const nets = os.networkInterfaces();
        let fallbackIp = null;
        for (const name of Object.keys(nets)) {
            for (const net of (nets[name] || [])) {
                if ((net.family === 'IPv4' || net.family === 4) && !net.internal) {
                    if (/^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[0-1])\.)/.test(net.address)) {
                        return net.address;
                    }
                    if (!fallbackIp) fallbackIp = net.address;
                }
            }
        }
        return fallbackIp;
    } catch (e) {
        return null;
    }
}

/**
 * Módulo Isolado de Gestão de Frota Tecfag (Opção A -> Pronto para Opção B)
 * - Banco SQLite próprio: tecfag_frota.db (Modo WAL, sem tocar em projects/stock_orders do MRP)
 * - Pasta de fotos própria: uploads_frota (com disjuntor de 200 MB livres p/ proteger o MRP)
 * - Retenção inteligente de fotos normais (padrão 45 dias; fotos com avaria/travadas nunca apagam)
 * - Telemetria GPS pronta para rastreadores 4G (J16 / Suntech / Teltonika via Flespi ou Traccar)
 */
module.exports = function registerFleetModule({
    app,
    mrpDb,
    authenticateToken,
    hashPassword,
    DB_DIR,
    getDirectorySize
}) {
    const FLEET_DB_PATH = process.env.FLEET_DATABASE_PATH || path.join(DB_DIR, 'tecfag_frota.db');
    const FLEET_UPLOADS_DIR = process.env.FLEET_UPLOADS_PATH || path.join(DB_DIR, 'uploads_frota');
    const FLEET_BACKUPS_DIR = path.join(DB_DIR, 'backups');

    // Limite total do disco persistente no Render (padrão 1 GB conforme render.yaml) e reserva sagrada de 200 MB p/ o MRP
    const TOTAL_DISK_LIMIT_BYTES = (parseFloat(process.env.FLEET_DISK_TOTAL_GB) || 1) * 1024 * 1024 * 1024;
    const MRP_RESERVED_FREE_BYTES = 200 * 1024 * 1024; // 200 MB intocáveis para o MRP

    [DB_DIR, FLEET_UPLOADS_DIR, FLEET_BACKUPS_DIR].forEach((dir) => {
        if (!fs.existsSync(dir)) {
            try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
        }
    });

    const fleetDb = new sqlite3.Database(FLEET_DB_PATH, (err) => {
        if (err) {
            console.error('[FROTA DB] Erro ao abrir tecfag_frota.db:', err.message);
        } else {
            console.log('[FROTA DB] Conectado com sucesso ao banco isolado de frota:', FLEET_DB_PATH);
            initFleetDatabase();
        }
    });

    const fGet = (sql, params = []) => new Promise((resolve, reject) => {
        fleetDb.get(sql, params, (err, row) => err ? reject(err) : resolve(row));
    });
    const fAll = (sql, params = []) => new Promise((resolve, reject) => {
        fleetDb.all(sql, params, (err, rows) => err ? reject(err) : resolve(rows || []));
    });
    const fRun = (sql, params = []) => new Promise((resolve, reject) => {
        fleetDb.run(sql, params, function (err) {
            err ? reject(err) : resolve(this);
        });
    });

    const mrpAll = (sql, params = []) => new Promise((resolve) => {
        if (!mrpDb) return resolve([]);
        mrpDb.all(sql, params, (err, rows) => resolve(err ? [] : (rows || [])));
    });
    const mrpGet = (sql, params = []) => new Promise((resolve) => {
        if (!mrpDb) return resolve(null);
        mrpDb.get(sql, params, (err, row) => resolve(err ? null : row));
    });

    // Mapa amigável dos usuários reais do MRP Tecfag
    const USER_DISPLAY_NAMES = {
        'admin': 'Administrador',
        'gilson': 'Gilson (Diretoria)',
        'gilson@tecfag.com.br': 'Gilson (Diretoria)',
        'fernando': 'Fernando (Engenharia)',
        'fernando@tecfag.com.br': 'Fernando (Engenharia)',
        'engenharia': 'Equipe Engenharia',
        'vendas': 'Diana (Vendas)',
        'vendas1': 'Alex (Vendas)',
        'vendas2': 'Jhordan (Vendas)',
        'vendas3': 'Nardeli (Vendas)',
        'vendas4': 'Lucas (Vendas)',
        'vendas6': 'Patrícia (Gestão de Frota)',
        'vendas6@tecfag.com.br': 'Patrícia (Gestão de Frota)',
        'contato@tecfag.com.br': 'Patrícia (Gestão de Frota)',
        'patricia': 'Patrícia (Gestão de Frota)',
        'heilio': 'Heilio (Assistência)',
        'assistencia6@tecfag.com.br': 'Heilio (Assistência)',
        'suporte2': 'Tarcísio (Suporte)',
        'suporte2@tecfag.com.br': 'Tarcísio (Suporte)',
        'jhenifer': 'Jhenifer (Compras/Adm)',
        'adm@tecfag.com.br': 'Jhenifer (Compras/Adm)',
        'willian': 'Willian Santos (Operacional)',
        'operacional@valempack.com.br': 'Willian Santos (Operacional)',
        'operaciona@valempack.com.br': 'Willian Santos (Operacional)',
        'marcio': 'Márcio Floriano (Líder de Estoque)',
        'márcio': 'Márcio Floriano (Líder de Estoque)',
        'marcio.floriano': 'Márcio Floriano (Líder de Estoque)',
        'almoxarifado2': 'Márcio Floriano (Líder de Estoque)',
        'almoxarifado2@tecfag.com.br': 'Márcio Floriano (Líder de Estoque)',
        'jerlayne': 'Jerlayne (RH • CNH & Multas)',
        'financeiro3@tecfag.com.br': 'Fernanda Cristina (Financeiro)',
        'financeiro3': 'Fernanda Cristina (Financeiro)',
        'fernanda': 'Fernanda Cristina (Financeiro)',
        'fernanda.cristina': 'Fernanda Cristina (Financeiro)',
        'joao.lanza': 'João Lanza (Diretor)',
        'gerente': 'Gerente de Projetos',
        'gerente_comercial': 'Gerente Comercial',
        'comercial': 'Comercial',
        'compras': 'Setor de Compras',
        'estoque': 'Almoxarifado / Estoque',
        'tecnico': 'Equipe Técnica',
        'rh': 'Jerlayne / RH Tecfag'
    };

    const GENERIC_SHARED_LOGINS = new Set([
        'admin', 'engenharia', 'compras', 'estoque', 'tecnico', 'gerente', 'gerente_comercial', 'comercial', 'rh'
    ]);

    function getFriendlyUserName(username) {
        if (!username) return 'Usuário';
        const clean = String(username).toLowerCase().trim();
        return USER_DISPLAY_NAMES[clean] || username;
    }

    function isRhFleetUser(user) {
        if (!user) return false;
        const role = String(user.role || '').toUpperCase();
        const uname = String(user.username || '').toLowerCase().trim();
        return role === 'RH' || uname === 'jerlayne' || uname === 'lerlayne' || uname === 'rh' || uname === 'rh@tecfag.com.br';
    }

    function isFinanceFleetUser(user) {
        if (!user) return false;
        const role = String(user.role || '').toUpperCase();
        const uname = String(user.username || '').toLowerCase().trim();
        return (
            role === 'FINANCEIRO' ||
            uname === 'financeiro3@tecfag.com.br' ||
            uname === 'financeiro3' ||
            uname === 'fernanda' ||
            uname === 'fernanda.cristina'
        );
    }

    function canApproveTravelFinance(user) {
        if (!user) return false;
        const role = String(user.role || '').toUpperCase();
        const uname = String(user.username || '').toLowerCase().trim();
        return (
            isFinanceFleetUser(user) ||
            role === 'ALL' ||
            role === 'DIRETOR' ||
            role === 'GERENTE' ||
            uname === 'gilson' ||
            uname === 'gilson@tecfag.com.br' ||
            uname === 'admin'
        );
    }

    function canManageVehiclesAndReservations(user) {
        if (!user) return false;
        const role = String(user.role || '').toUpperCase();
        const uname = String(user.username || '').toLowerCase().trim();
        return (
            role === 'ALL' ||
            role === 'DIRETOR' ||
            role === 'GERENTE' ||
            uname === 'gilson' ||
            uname === 'gilson@tecfag.com.br' ||
            uname === 'patricia' ||
            uname === 'vendas6' ||
            uname === 'vendas6@tecfag.com.br' ||
            uname === 'contato@tecfag.com.br' ||
            uname === 'adm@tecfag.com.br' ||
            uname === 'jhenifer' ||
            uname === 'admin'
        );
    }

    function isMasterFleetAdmin(user) {
        if (!user) return false;
        const role = String(user.role || '').toUpperCase();
        const uname = String(user.username || '').toLowerCase().trim();
        return (
            role === 'ALL' ||
            role === 'DIRETOR' ||
            uname === 'gilson' ||
            uname === 'gilson@tecfag.com.br' ||
            uname === 'admin'
        );
    }

    function requireMasterFleetAdmin(req, res, next) {
        if (isMasterFleetAdmin(req.user)) return next();
        return res.status(403).json({ error: 'Exclusão permanente é restrita à Diretoria / Admin Master.' });
    }

    function isFleetManagerUser(user) {
        return canManageVehiclesAndReservations(user) || isRhFleetUser(user) || isFinanceFleetUser(user);
    }

    function requireFleetManager(req, res, next) {
        if (isFleetManagerUser(req.user)) return next();
        return res.status(403).json({
            error: 'Acesso restrito à Diretoria / Gestão de Frota / Financeiro / RH. Para retirar ou devolver veículos, use o painel /motorista.'
        });
    }

    function requireVehicleReservationManager(req, res, next) {
        if (canManageVehiclesAndReservations(req.user)) return next();
        return res.status(403).json({
            error: 'Aprovação de reservas e gestão direta dos veículos é responsabilidade de Patrícia / Diretoria.'
        });
    }

    function requireFinanceApprover(req, res, next) {
        if (canApproveTravelFinance(req.user)) return next();
        return res.status(403).json({
            error: 'Aprovação de adiantamentos e quitação financeira é restrita ao Financeiro (Fernanda Cristina) / Diretoria.'
        });
    }

    function requireSettingsEditor(req, res, next) {
        if (canManageVehiclesAndReservations(req.user) || canApproveTravelFinance(req.user)) return next();
        return res.status(403).json({
            error: 'Permissão restrita à Gestão de Frota / Financeiro / Diretoria.'
        });
    }

    function hashFleetPin(pin) {
        return crypto.createHash('sha256').update('tecfag_fleet_pin:' + String(pin).trim()).digest('hex');
    }

    function computeCnhStatus(expiryDateStr) {
        if (!expiryDateStr) return { status: 'UNKNOWN', daysLeft: null };
        const todayStr = new Date().toISOString().slice(0, 10);
        const expMs = new Date(expiryDateStr + 'T23:59:59').getTime();
        const nowMs = new Date(todayStr + 'T12:00:00').getTime();
        const daysLeft = Math.ceil((expMs - nowMs) / (24 * 60 * 60 * 1000));
        if (expiryDateStr < todayStr) return { status: 'EXPIRED', daysLeft };
        if (daysLeft <= 45) return { status: 'EXPIRING_SOON', daysLeft };
        return { status: 'VALID', daysLeft };
    }

    function extractCookieToken(req) {
        const raw = req.headers && req.headers.cookie;
        if (!raw) return null;
        const m = raw.match(/(?:^|;\s*)tecfag_fleet_device=([a-f0-9]{32,128})/i);
        return m ? m[1] : null;
    }

    function setDeviceCookie(res, token) {
        res.setHeader(
            'Set-Cookie',
            `tecfag_fleet_device=${token}; Max-Age=31536000; Path=/; SameSite=Lax`
        );
    }

    // Autenticação híbrida: aceita Crachá Digital Permanente do aparelho (Cookie/Token 365d) OU sessão do MRP
    async function authenticateFleet(req, res, next) {
        const authHeader = req.headers['authorization'];
        let token = authHeader && authHeader.split(' ')[1];
        if (!token) token = req.headers['x-access-token'] || req.query.token || extractCookieToken(req);

        if (token) {
            try {
                const drvSession = await fGet(
                    `SELECT s.token, s.expires_at, d.*
                     FROM fleet_driver_sessions s
                     JOIN fleet_drivers d ON s.driver_id = d.id
                     WHERE s.token = ?`,
                    [token]
                );
                if (drvSession) {
                    const now = new Date();
                    const exp = new Date(drvSession.expires_at);
                    if (exp < now) {
                        await fRun('DELETE FROM fleet_driver_sessions WHERE token = ?', [token]);
                        return res.status(401).json({ error: 'Sessão expirada. Identifique seu aparelho novamente.' });
                    }
                    if (drvSession.active === 0) {
                        return res.status(403).json({ error: 'Condutor desativado pela gestão de frota.' });
                    }
                    // Renovação automática contínua de 365 dias a cada uso!
                    if ((exp.getTime() - now.getTime()) < 330 * 24 * 60 * 60 * 1000) {
                        const nextYear = new Date(now.getTime() + 365 * 24 * 60 * 60 * 1000).toISOString();
                        await fRun('UPDATE fleet_driver_sessions SET expires_at = ? WHERE token = ?', [nextYear, token]).catch(() => {});
                        setDeviceCookie(res, token);
                    }
                    req.fleetDriver = drvSession;
                    req.fleetToken = token;
                    req.user = {
                        username: drvSession.mrp_username || drvSession.login_key,
                        role: drvSession.login_key === 'gilson' ? 'ALL' : 'MOTORISTA_FROTA'
                    };
                    return next();
                }
            } catch (e) {}
        }

        return authenticateToken(req, res, async () => {
            try {
                if (req.user && req.user.username) {
                    const u = String(req.user.username).toLowerCase().trim();
                    const linkedDriver = await fGet(
                        `SELECT * FROM fleet_drivers
                         WHERE LOWER(mrp_username) = ? OR LOWER(login_key) = ? LIMIT 1`,
                        [u, u]
                    );
                    if (linkedDriver) req.fleetDriver = linkedDriver;
                }
            } catch (e) {}
            next();
        });
    }

    function asyncSafe(handler) {
        return async (req, res, next) => {
            try {
                await handler(req, res, next);
            } catch (err) {
                console.error('[FROTA API ERROR]:', err);
                if (!res.headersSent) {
                    res.status(500).json({ error: err.message || 'Erro interno no módulo de frota.' });
                }
            }
        };
    }

    // Cálculo de distância em metros (Haversine) para cerca virtual do pátio e auditoria de pernoite
    function haversineMeters(lat1, lon1, lat2, lon2) {
        if ([lat1, lon1, lat2, lon2].some(v => v === null || v === undefined || isNaN(parseFloat(v)))) return null;
        const R = 6371000;
        const toRad = (deg) => (deg * Math.PI) / 180;
        const dLat = toRad(lat2 - lat1);
        const dLon = toRad(lon2 - lon1);
        const a = Math.sin(dLat / 2) ** 2 +
            Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
        return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    }

    function checkDiskSafetyBreaker() {
        let totalUsed = 0;
        let fleetUploadsBytes = 0;
        let fleetDbBytes = 0;
        try {
            totalUsed = typeof getDirectorySize === 'function' ? getDirectorySize(DB_DIR) : 0;
            fleetUploadsBytes = typeof getDirectorySize === 'function' ? getDirectorySize(FLEET_UPLOADS_DIR) : 0;
            if (fs.existsSync(FLEET_DB_PATH)) {
                fleetDbBytes = fs.statSync(FLEET_DB_PATH).size;
            }
        } catch (e) {}
        const freeBytes = Math.max(0, TOTAL_DISK_LIMIT_BYTES - totalUsed);
        const breakerTripped = freeBytes < MRP_RESERVED_FREE_BYTES;
        return {
            totalLimitBytes: TOTAL_DISK_LIMIT_BYTES,
            totalUsedBytes: totalUsed,
            fleetUploadsBytes,
            fleetDbBytes,
            freeBytes,
            reservedMrpBytes: MRP_RESERVED_FREE_BYTES,
            usedPercent: Math.min(100, Math.round((totalUsed / TOTAL_DISK_LIMIT_BYTES) * 1000) / 10),
            breakerTripped
        };
    }

    function initFleetDatabase() {
        fleetDb.serialize(() => {
            fleetDb.run('PRAGMA journal_mode = WAL;');
            fleetDb.run('PRAGMA busy_timeout = 5000;');
            fleetDb.run('PRAGMA foreign_keys = ON;');

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_vehicles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                code TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                brand_model TEXT NOT NULL,
                plate TEXT NOT NULL UNIQUE,
                category TEXT DEFAULT 'PASSEIO',
                color TEXT DEFAULT '',
                year TEXT DEFAULT '',
                fuel_type TEXT DEFAULT 'FLEX',
                tank_liters REAL DEFAULT 44,
                current_km INTEGER DEFAULT 0,
                current_fuel_level INTEGER DEFAULT 100,
                status TEXT DEFAULT 'NO_PATIO',
                current_trip_id INTEGER,
                current_driver_username TEXT,
                current_driver_name TEXT,
                next_oil_km INTEGER,
                next_revision_km INTEGER,
                speed_limit_kmh INTEGER DEFAULT 110,
                tracker_imei TEXT,
                tracker_model TEXT DEFAULT 'J16 4G',
                tracker_sim_phone TEXT,
                last_lat REAL,
                last_lng REAL,
                last_speed_kmh REAL DEFAULT 0,
                last_ignition INTEGER DEFAULT 0,
                last_telemetry_at TEXT,
                immobilizer_enabled INTEGER DEFAULT 0,
                immobilizer_locked INTEGER DEFAULT 0,
                last_dout1 INTEGER,
                flespi_device_id INTEGER,
                immobilizer_updated_at TEXT,
                immobilizer_updated_by TEXT,
                known_damages_notes TEXT DEFAULT '',
                active INTEGER DEFAULT 1,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_trips (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_id INTEGER NOT NULL,
                plate TEXT NOT NULL,
                vehicle_name TEXT NOT NULL,
                driver_username TEXT NOT NULL,
                driver_name TEXT NOT NULL,
                driver_role TEXT,
                purpose_type TEXT NOT NULL,
                destination TEXT NOT NULL,
                os_number TEXT,
                project_code TEXT,
                status TEXT DEFAULT 'OPEN',
                checkout_at TEXT NOT NULL,
                start_km INTEGER NOT NULL,
                start_fuel_level INTEGER DEFAULT 100,
                start_cleanliness TEXT DEFAULT 'LIMPO',
                start_checklist_json TEXT,
                start_damage_reported INTEGER DEFAULT 0,
                start_damage_notes TEXT,
                start_photos_json TEXT,
                start_lat REAL,
                start_lng REAL,
                overnight_at TEXT,
                overnight_km INTEGER,
                overnight_fuel_level INTEGER,
                overnight_notes TEXT,
                overnight_photo_url TEXT,
                overnight_lat REAL,
                overnight_lng REAL,
                checkin_at TEXT,
                end_km INTEGER,
                distance_km INTEGER,
                overnight_to_yard_km INTEGER,
                end_fuel_level INTEGER,
                end_cleanliness TEXT,
                end_damage_reported INTEGER DEFAULT 0,
                end_damage_notes TEXT,
                end_photos_json TEXT,
                end_lat REAL,
                end_lng REAL,
                max_speed_kmh REAL DEFAULT 0,
                speed_alerts_count INTEGER DEFAULT 0,
                has_damage INTEGER DEFAULT 0,
                keep_forever INTEGER DEFAULT 0,
                photos_purged INTEGER DEFAULT 0,
                manager_notes TEXT,
                closed_by_manager TEXT,
                FOREIGN KEY(vehicle_id) REFERENCES fleet_vehicles(id)
            )`);

            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_trips_vehicle ON fleet_trips(vehicle_id, checkout_at DESC)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_trips_plate_time ON fleet_trips(plate, checkout_at, checkin_at)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_trips_status ON fleet_trips(status)`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_fuel_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_id INTEGER NOT NULL,
                trip_id INTEGER,
                plate TEXT NOT NULL,
                driver_username TEXT NOT NULL,
                driver_name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                km_at_fuel INTEGER NOT NULL,
                liters REAL NOT NULL,
                total_cost_brl REAL NOT NULL,
                price_per_liter REAL,
                fuel_kind TEXT DEFAULT 'GASOLINA',
                full_tank INTEGER DEFAULT 1,
                receipt_photo_url TEXT,
                calculated_km_per_liter REAL,
                notes TEXT,
                FOREIGN KEY(vehicle_id) REFERENCES fleet_vehicles(id)
            )`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_telemetry_points (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_id INTEGER NOT NULL,
                trip_id INTEGER,
                recorded_at TEXT NOT NULL,
                lat REAL NOT NULL,
                lng REAL NOT NULL,
                speed_kmh REAL DEFAULT 0,
                heading REAL DEFAULT 0,
                ignition INTEGER DEFAULT 1,
                source TEXT DEFAULT 'TRACKER',
                event_type TEXT DEFAULT 'POSITION',
                FOREIGN KEY(vehicle_id) REFERENCES fleet_vehicles(id)
            )`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_tel_veh_time ON fleet_telemetry_points(vehicle_id, recorded_at)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_tel_trip ON fleet_telemetry_points(trip_id, recorded_at)`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_alerts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_id INTEGER,
                trip_id INTEGER,
                plate TEXT,
                alert_type TEXT NOT NULL,
                severity TEXT DEFAULT 'WARNING',
                title TEXT NOT NULL,
                description TEXT NOT NULL,
                driver_name TEXT,
                created_at TEXT NOT NULL,
                resolved INTEGER DEFAULT 0,
                resolved_by TEXT,
                resolved_at TEXT
            )`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_alerts_resolved ON fleet_alerts(resolved, created_at DESC)`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_fines_occurrences (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_id INTEGER NOT NULL,
                plate TEXT NOT NULL,
                record_type TEXT DEFAULT 'MULTA',
                occurred_at TEXT NOT NULL,
                matched_trip_id INTEGER,
                responsible_driver TEXT,
                title TEXT NOT NULL,
                location TEXT,
                amount_brl REAL DEFAULT 0,
                points_cnh INTEGER DEFAULT 0,
                km_at_service INTEGER,
                status TEXT DEFAULT 'PENDENTE',
                notes TEXT,
                created_by TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY(vehicle_id) REFERENCES fleet_vehicles(id)
            )`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_drivers (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                login_key TEXT NOT NULL UNIQUE,
                full_name TEXT NOT NULL,
                cpf TEXT NOT NULL UNIQUE,
                rg TEXT,
                cnh_number TEXT NOT NULL,
                cnh_category TEXT NOT NULL,
                cnh_issue_date TEXT,
                cnh_expiry_date TEXT NOT NULL,
                first_license_date TEXT,
                birth_date TEXT,
                uf_city TEXT,
                company TEXT DEFAULT 'TECFAG',
                department TEXT DEFAULT 'Operacional',
                phone TEXT,
                mrp_username TEXT,
                pin_hash TEXT NOT NULL,
                active INTEGER DEFAULT 1,
                notes TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_driver_sessions (
                token TEXT PRIMARY KEY,
                driver_id INTEGER NOT NULL,
                expires_at TEXT NOT NULL,
                FOREIGN KEY(driver_id) REFERENCES fleet_drivers(id) ON DELETE CASCADE
            )`);

            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN driver_cpf TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN driver_cnh TEXT", () => {});

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_reservations (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                vehicle_id INTEGER NOT NULL,
                plate TEXT NOT NULL,
                vehicle_name TEXT NOT NULL,
                driver_id INTEGER,
                driver_username TEXT NOT NULL,
                driver_name TEXT NOT NULL,
                purpose_type TEXT NOT NULL,
                destination TEXT NOT NULL,
                os_number TEXT,
                project_code TEXT,
                start_at TEXT NOT NULL,
                end_at TEXT NOT NULL,
                notes TEXT,
                status TEXT DEFAULT 'PENDING',
                reviewed_by TEXT,
                reviewed_at TEXT,
                manager_notes TEXT,
                fulfilled_trip_id INTEGER,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                FOREIGN KEY(vehicle_id) REFERENCES fleet_vehicles(id)
            )`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_res_veh_time ON fleet_reservations(vehicle_id, status, start_at, end_at)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_res_status ON fleet_reservations(status, start_at)`);
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN os_number TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_reservations ADD COLUMN os_number TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN immobilizer_enabled INTEGER DEFAULT 0", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN immobilizer_locked INTEGER DEFAULT 0", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN last_dout1 INTEGER", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN flespi_device_id INTEGER", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN immobilizer_updated_at TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN immobilizer_updated_by TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_reservations ADD COLUMN dest_city TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_reservations ADD COLUMN companions_json TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_reservations ADD COLUMN advance_id INTEGER", () => {});
            fleetDb.run("ALTER TABLE fleet_reservations ADD COLUMN itinerary_json TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN dest_city TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN advance_id INTEGER", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN left_yard_at TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN yard_parked_since_at TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN gps_yard_arrival_at TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN forgotten_checkin_at TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN gps_distance_km REAL", () => {});
            fleetDb.run("ALTER TABLE fleet_trips ADD COLUMN km_divergence_reason TEXT", () => {});
            fleetDb.run("ALTER TABLE fleet_vehicles ADD COLUMN tank_liters REAL DEFAULT 44", () => {});
            fleetDb.run("ALTER TABLE fleet_fuel_logs ADD COLUMN payment_method TEXT DEFAULT 'POSTO_CONVENIADO_NOTINHA'", () => {});

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_city_routes_cache (
                city_key TEXT PRIMARY KEY,
                city_label TEXT NOT NULL,
                lat REAL,
                lng REAL,
                one_way_km REAL NOT NULL,
                source TEXT,
                updated_at TEXT NOT NULL
            )`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_travel_advances (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                reservation_id INTEGER,
                trip_id INTEGER,
                vehicle_id INTEGER NOT NULL,
                plate TEXT NOT NULL,
                vehicle_name TEXT NOT NULL,
                driver_id INTEGER,
                driver_username TEXT NOT NULL,
                driver_name TEXT NOT NULL,
                driver_pix_key TEXT,
                companions_json TEXT DEFAULT '[]',
                occupants_count INTEGER DEFAULT 1,
                dest_city TEXT NOT NULL,
                dest_uf TEXT DEFAULT 'SP',
                client_name TEXT,
                purpose_type TEXT,
                os_number TEXT,
                start_at TEXT NOT NULL,
                end_at TEXT NOT NULL,
                one_way_km REAL NOT NULL,
                estimated_total_km REAL NOT NULL,
                fuel_type_used TEXT DEFAULT 'GASOLINA',
                fuel_km_per_liter REAL DEFAULT 12,
                fuel_price_per_liter REAL DEFAULT 6.35,
                fuel_liters_est REAL DEFAULT 0,
                need_fuel_cash INTEGER DEFAULT 1,
                calc_fuel_brl REAL DEFAULT 0,
                lunch_count INTEGER DEFAULT 0,
                snack_count INTEGER DEFAULT 0,
                dinner_count INTEGER DEFAULT 0,
                calc_meals_brl REAL DEFAULT 0,
                extra_requested_brl REAL DEFAULT 0,
                extra_justification TEXT,
                calculated_ceiling_brl REAL NOT NULL,
                total_requested_brl REAL NOT NULL,
                status TEXT DEFAULT 'PENDING_FINANCE',
                approved_amount_brl REAL,
                finance_approved_by TEXT,
                finance_approved_at TEXT,
                finance_notes TEXT,
                actual_trip_km REAL,
                actual_checkout_at TEXT,
                actual_checkin_at TEXT,
                audited_allowed_fuel_brl REAL,
                audited_allowed_meals_brl REAL,
                audited_ceiling_brl REAL,
                receipts_total_brl REAL DEFAULT 0,
                balance_to_return_brl REAL DEFAULT 0,
                return_pix_photo_url TEXT,
                return_pix_confirmed INTEGER DEFAULT 0,
                audit_alerts_json TEXT DEFAULT '[]',
                settlement_notes TEXT,
                settlement_submitted_at TEXT,
                settled_by TEXT,
                settled_at TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            )`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_adv_status ON fleet_travel_advances(status, created_at DESC)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_adv_driver ON fleet_travel_advances(driver_username, status)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_adv_res ON fleet_travel_advances(reservation_id)`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_adv_trip ON fleet_travel_advances(trip_id)`);
            fleetDb.run("ALTER TABLE fleet_travel_advances ADD COLUMN hq_tank_range_km REAL DEFAULT 0", () => {});
            fleetDb.run("ALTER TABLE fleet_travel_advances ADD COLUMN road_replenish_km REAL DEFAULT 0", () => {});
            fleetDb.run("ALTER TABLE fleet_travel_advances ADD COLUMN itinerary_json TEXT", () => {});

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_travel_expenses (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                advance_id INTEGER NOT NULL,
                trip_id INTEGER,
                category TEXT NOT NULL,
                amount_brl REAL NOT NULL,
                description TEXT,
                receipt_photo_url TEXT,
                created_by TEXT,
                created_at TEXT NOT NULL,
                FOREIGN KEY(advance_id) REFERENCES fleet_travel_advances(id) ON DELETE CASCADE
            )`);
            fleetDb.run(`CREATE INDEX IF NOT EXISTS idx_fleet_exp_adv ON fleet_travel_expenses(advance_id)`);

            fleetDb.run(`CREATE TABLE IF NOT EXISTS fleet_settings (
                key TEXT PRIMARY KEY,
                value TEXT NOT NULL
            )`, () => {
                seedFleetDefaults();
                runFleetMaintenance();
                setInterval(runFleetMaintenance, 24 * 60 * 60 * 1000);
                setInterval(() => { checkForgottenYardReturns().catch(() => {}); }, 2 * 60 * 1000);
            });
        });

        // Garantir logins dedicados para o RH e Financeiro (Fernanda Cristina) sem sobrescrever senhas alteradas
        if (mrpDb && typeof hashPassword === 'function') {
            const dedicatedUsers = [
                { u: 'rh', p: 'rh@tecfag22', r: 'RH', e: null },
                { u: 'financeiro3@tecfag.com.br', p: 'fernanda#tecfag99', r: 'FINANCEIRO', e: 'financeiro3@tecfag.com.br' },
                { u: 'fernanda', p: 'fernanda#tecfag99', r: 'FINANCEIRO', e: 'financeiro3@tecfag.com.br' }
            ];
            dedicatedUsers.forEach(acct => {
                mrpDb.get("SELECT username FROM users WHERE LOWER(username) = LOWER(?)", [acct.u], (err, row) => {
                    if (!err && !row) {
                        const { salt, hash } = hashPassword(acct.p);
                        mrpDb.run(
                            "INSERT INTO users (username, password_hash, salt, role, email) VALUES (?, ?, ?, ?, ?)",
                            [acct.u, hash, salt, acct.r, acct.e],
                            () => console.log(`[FROTA AUTH] Usuário "${acct.u}" (${acct.r}) habilitado.`)
                        );
                    }
                });
            });
        }
    }

    async function seedFleetDefaults() {
        try {
            const now = new Date().toISOString();
            const initialVehicles = [
                {
                    code: 'VEIC-01',
                    name: 'Renault Kwid (UPC3J60)',
                    brand_model: 'Renault Kwid',
                    plate: 'UPC3J60',
                    category: 'PASSEIO',
                    fuel_type: 'FLEX',
                    speed_limit_kmh: 110,
                    tracker_imei: '868018074176275',
                    tracker_model: 'Teltonika FMC920 4G',
                    tracker_sim_phone: '(14) 99137-5128 | ICCID 89550532180067130133'
                },
                {
                    code: 'VEIC-02',
                    name: 'Renault Kwid (UPT3A27)',
                    brand_model: 'Renault Kwid',
                    plate: 'UPT3A27',
                    category: 'PASSEIO',
                    fuel_type: 'FLEX',
                    speed_limit_kmh: 110,
                    tracker_imei: '868018074175913',
                    tracker_model: 'Teltonika FMC920 4G',
                    tracker_sim_phone: '(14) 99137-2038 | ICCID 89550532180067130208'
                },
                {
                    code: 'VEIC-03',
                    name: 'VW Saveiro',
                    brand_model: 'Volkswagen Saveiro',
                    plate: 'TKQ9C96',
                    category: 'PICAPE',
                    fuel_type: 'FLEX',
                    speed_limit_kmh: 110,
                    tracker_imei: '868018074174098',
                    tracker_model: 'Teltonika FMC920 4G',
                    tracker_sim_phone: '(14) 99140-1830 | ICCID 89550532180067129663'
                },
                {
                    code: 'VEIC-04',
                    name: 'Peugeot 406',
                    brand_model: 'Peugeot 406',
                    plate: 'AWN9J36',
                    category: 'PASSEIO',
                    fuel_type: 'GASOLINA',
                    speed_limit_kmh: 110,
                    tracker_imei: '868018076370611',
                    tracker_model: 'Teltonika FMC920 4G',
                    tracker_sim_phone: '(14) 99136-1606 | ICCID 89550532180067130141'
                },
                {
                    code: 'VEIC-05',
                    name: 'Ducato Van',
                    brand_model: 'Fiat Ducato Van',
                    plate: 'QPW3F45',
                    category: 'FURGAO',
                    fuel_type: 'DIESEL',
                    speed_limit_kmh: 100,
                    tracker_imei: '868018074176564',
                    tracker_model: 'Teltonika FMC920 4G',
                    tracker_sim_phone: '(14) 99138-2055 | ICCID 89550532180067130216'
                },
                {
                    code: 'VEIC-06',
                    name: 'Chevrolet Montana',
                    brand_model: 'Chevrolet Montana',
                    plate: 'STC0C51',
                    category: 'PICAPE',
                    fuel_type: 'FLEX',
                    speed_limit_kmh: 110,
                    tracker_imei: '868018074174494',
                    tracker_model: 'Teltonika FMC920 4G',
                    tracker_sim_phone: '(14) 99137-7076 | ICCID 89550532180067130190'
                }
            ];

            for (const v of initialVehicles) {
                const tankLiters = travelFinance.resolveVehicleTankLiters({ vehiclePlate: v.plate, vehicleFuelType: v.fuel_type });
                await fRun(
                    `INSERT OR IGNORE INTO fleet_vehicles (
                        code, name, brand_model, plate, category, fuel_type, tank_liters, speed_limit_kmh, tracker_imei, tracker_model, tracker_sim_phone, status, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'NO_PATIO', ?, ?)`,
                    [v.code, v.name, v.brand_model, v.plate, v.category, v.fuel_type, tankLiters, v.speed_limit_kmh, v.tracker_imei, v.tracker_model, v.tracker_sim_phone, now, now]
                );
                await fRun(
                    `UPDATE fleet_vehicles SET
                        tracker_imei = COALESCE(tracker_imei, ?),
                        tracker_model = COALESCE(tracker_model, ?),
                        tracker_sim_phone = COALESCE(tracker_sim_phone, ?),
                        tank_liters = CASE WHEN tank_liters IS NULL OR tank_liters = 44 THEN ? ELSE tank_liters END
                     WHERE plate = ?`,
                    [v.tracker_imei, v.tracker_model, v.tracker_sim_phone, tankLiters, v.plate]
                );
            }

            // Condutores oficiais cadastrados via CNH Digital SENATRAN (Senha inicial no app = 6 primeiros dígitos do CPF)
            const initialDrivers = [
                {
                    login_key: 'gilson',
                    full_name: 'GILSON JOSE DONATO',
                    cpf: '14136438842',
                    rg: '21172200 SSP SP',
                    cnh_number: '01699846308',
                    cnh_category: 'AE',
                    cnh_issue_date: '2025-12-04',
                    cnh_expiry_date: '2030-12-04',
                    first_license_date: '1988-01-29',
                    birth_date: '1969-03-17',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Diretoria',
                    mrp_username: 'gilson'
                },
                {
                    login_key: 'rosenvaldo',
                    full_name: 'ROSENVALDO LUCAS',
                    cpf: '01522002820',
                    rg: '10347710X SSP SP',
                    cnh_number: '02298170069',
                    cnh_category: 'AB',
                    cnh_issue_date: '2022-06-15',
                    cnh_expiry_date: '2027-06-07',
                    first_license_date: '1979-08-23',
                    birth_date: '1961-04-21',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'adriano',
                    full_name: 'ADRIANO DE CARVALHO ORDONHO',
                    cpf: '35028233837',
                    rg: '40438626 SSP SP',
                    cnh_number: '03232759616',
                    cnh_category: 'AB',
                    cnh_issue_date: '2024-12-18',
                    cnh_expiry_date: '2034-12-18',
                    first_license_date: '2004-03-23',
                    birth_date: '1986-01-13',
                    uf_city: 'PEDERNEIRAS, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'fernando',
                    full_name: 'FERNANDO MENDES AGUIAR',
                    cpf: '37530990829',
                    rg: '47108174 SSP SP',
                    cnh_number: '04690387241',
                    cnh_category: 'AB',
                    cnh_issue_date: '2024-03-20',
                    cnh_expiry_date: '2034-03-20',
                    first_license_date: '2009-07-03',
                    birth_date: '1990-12-20',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Engenharia / Projetos',
                    mrp_username: 'fernando'
                },
                {
                    login_key: 'rafael',
                    full_name: 'RAFAEL BOMFIM DE OLIVEIRA',
                    cpf: '36085276800',
                    rg: '40838151 SSP SP',
                    cnh_number: '04041994888',
                    cnh_category: 'AB',
                    cnh_issue_date: '2026-09-05',
                    cnh_expiry_date: '2036-09-04',
                    first_license_date: '2007-02-21',
                    birth_date: '1988-05-30',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'guilherme',
                    full_name: 'GUILHERME RIBEIRO CARMINATO',
                    cpf: '48426575889',
                    rg: '52548668 SSP SP',
                    cnh_number: '07222798421',
                    cnh_category: 'AB',
                    cnh_issue_date: '2023-08-11',
                    cnh_expiry_date: '2033-08-03',
                    first_license_date: '2019-03-07',
                    birth_date: '1998-11-06',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'bruno',
                    full_name: 'BRUNO CATALANO MONTEIRO',
                    cpf: '37598936862',
                    rg: '44018859 SSP SP',
                    cnh_number: '03789728731',
                    cnh_category: 'AB',
                    cnh_issue_date: '2021-12-30',
                    cnh_expiry_date: '2031-12-30',
                    first_license_date: '2006-02-21',
                    birth_date: '1987-10-20',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'tiago',
                    full_name: 'TIAGO HENRIQUE SANTOS GARCIA',
                    cpf: '34229433824',
                    rg: '34384529 SSP/SP',
                    cnh_number: '03612206580',
                    cnh_category: 'AB',
                    cnh_issue_date: '2025-06-09',
                    cnh_expiry_date: '2030-05-06',
                    first_license_date: '2005-06-14',
                    birth_date: '1987-03-16',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'alex',
                    full_name: 'RENATO ALEX LABADESSA JUNIOR',
                    cpf: '49567884870',
                    rg: '49989986 SSP SP',
                    cnh_number: '07472975508',
                    cnh_category: 'AB',
                    cnh_issue_date: '2024-07-15',
                    cnh_expiry_date: '2034-07-15',
                    first_license_date: '2020-10-06',
                    birth_date: '2000-11-14',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Vendas / Comercial',
                    mrp_username: 'vendas1'
                },
                {
                    login_key: 'jhenifer',
                    full_name: 'JHENIFER DIAS SOUZA ZORZI',
                    cpf: '43546273885',
                    rg: '41943114 SSP SP',
                    cnh_number: '05909833080',
                    cnh_category: 'B',
                    cnh_issue_date: '2024-02-21',
                    cnh_expiry_date: '2034-02-21',
                    first_license_date: '2013-10-18',
                    birth_date: '1995-02-16',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Compras / Administrativo',
                    mrp_username: 'jhenifer'
                },
                {
                    login_key: 'patricia',
                    full_name: 'PATRICIA MARIA PILEGGI',
                    cpf: '31773300857',
                    rg: '43096188 SSP SP',
                    cnh_number: '03952885500',
                    cnh_category: 'B',
                    cnh_issue_date: '2021-07-09',
                    cnh_expiry_date: '2031-07-06',
                    first_license_date: '2006-10-17',
                    birth_date: '1986-02-19',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Vendas / Comercial',
                    mrp_username: 'vendas6'
                },
                {
                    login_key: 'helison',
                    full_name: 'HELISON HENRIQUE SILVA',
                    cpf: '36875256860',
                    rg: '43666202 SSP SP',
                    cnh_number: '04518752940',
                    cnh_category: 'AB',
                    cnh_issue_date: '2025-03-27',
                    cnh_expiry_date: '2033-07-12',
                    first_license_date: '2008-12-05',
                    birth_date: '1987-12-08',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'heilio',
                    full_name: 'HEILIO RENAN FUZIOKA',
                    cpf: '44876594856',
                    rg: '520763397 SSP SP',
                    cnh_number: '08727458536',
                    cnh_category: 'AB',
                    cnh_issue_date: '2025-09-02',
                    cnh_expiry_date: '2034-02-16',
                    first_license_date: '2024-08-26',
                    birth_date: '2005-11-21',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Assistência Técnica',
                    mrp_username: 'heilio'
                },
                {
                    login_key: 'giovane',
                    full_name: 'GIOVANE AMARANTE DE SOUSA SILVA',
                    cpf: '43464710807',
                    rg: '520760967 SSP SP',
                    cnh_number: '07913902265',
                    cnh_category: 'B',
                    cnh_issue_date: '2023-09-02',
                    cnh_expiry_date: '2032-01-03',
                    first_license_date: '2022-08-18',
                    birth_date: '2003-11-27',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'marcio',
                    full_name: 'MARCIO JOSE FLORIANO',
                    cpf: '33140175884',
                    rg: '33476019 SSP SP',
                    cnh_number: '03191121031',
                    cnh_category: 'AB',
                    cnh_issue_date: '2026-08-27',
                    cnh_expiry_date: '2035-04-16',
                    first_license_date: '2004-02-10',
                    birth_date: '1985-08-18',
                    uf_city: 'LENCOIS PAULISTA, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'diego',
                    full_name: 'DIEGO FERNANDO LEME VIEIRA MANSINHO',
                    cpf: '36559002870',
                    rg: '42689375X SSP SP',
                    cnh_number: '08671828310',
                    cnh_category: 'B',
                    cnh_issue_date: '2025-06-23',
                    cnh_expiry_date: '2034-01-08',
                    first_license_date: '2024-06-21',
                    birth_date: '1986-09-19',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'vanessa',
                    full_name: 'VANESSA MEDRADO JANUARIO',
                    cpf: '37401258889',
                    rg: '41590976 SSP SP',
                    cnh_number: '07496566977',
                    cnh_category: 'AB',
                    cnh_issue_date: '2025-07-05',
                    cnh_expiry_date: '2035-05-26',
                    first_license_date: '2020-11-23',
                    birth_date: '1987-05-28',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'fernanda',
                    full_name: 'FERNANDA DA CONCEICAO OLIVEIRA',
                    cpf: '29961118855',
                    rg: '30954387 SSP SP',
                    cnh_number: '04750711125',
                    cnh_category: 'B',
                    cnh_issue_date: '2024-06-21',
                    cnh_expiry_date: '2034-06-21',
                    first_license_date: '2009-09-10',
                    birth_date: '1980-04-21',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'willian',
                    full_name: 'WILLIAN BATISTA DOS SANTOS',
                    cpf: '39618881830',
                    rg: '40760857 SSP SP',
                    cnh_number: '05521708592',
                    cnh_category: 'AB',
                    cnh_issue_date: '2022-03-23',
                    cnh_expiry_date: '2032-03-16',
                    first_license_date: '2012-06-22',
                    birth_date: '1993-07-28',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'gustavo',
                    full_name: 'GUSTAVO AUGUSTO SESSILIO DA SILVA',
                    cpf: '47317622869',
                    rg: '558663369 SSP SP',
                    cnh_number: '08307567955',
                    cnh_category: 'B',
                    cnh_issue_date: '2024-09-27',
                    cnh_expiry_date: '2033-01-24',
                    first_license_date: '2023-09-26',
                    birth_date: '2004-12-11',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'walifer',
                    full_name: 'WALIFER EDUARDO FERREIRA SILVA',
                    cpf: '42389451829',
                    rg: '40455230 SSP SP',
                    cnh_number: '06326004869',
                    cnh_category: 'B',
                    cnh_issue_date: '2024-06-03',
                    cnh_expiry_date: '2034-05-29',
                    first_license_date: '2015-03-19',
                    birth_date: '1995-01-08',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'lucas',
                    full_name: 'LUCAS AUGUSTO EVARISTO SPIRI',
                    cpf: '34987832895',
                    rg: '531945868 SSP SP',
                    cnh_number: '08254900439',
                    cnh_category: 'B',
                    cnh_issue_date: '2026-04-05',
                    cnh_expiry_date: '2033-02-23',
                    first_license_date: '2023-08-03',
                    birth_date: '1998-04-27',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Vendas / Comercial',
                    mrp_username: 'vendas4'
                },
                {
                    login_key: 'henrique',
                    full_name: 'HENRIQUE TAVARES DA SILVA',
                    cpf: '47910140819',
                    rg: '54587947 SSP SP',
                    cnh_number: '07171567858',
                    cnh_category: 'AB',
                    cnh_issue_date: '2025-02-05',
                    cnh_expiry_date: '2033-08-14',
                    first_license_date: '2018-11-29',
                    birth_date: '1999-01-07',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'humberto',
                    full_name: 'HUMBERTO DOS SANTOS LOPES',
                    cpf: '22811361839',
                    rg: '50900801X SSP SP',
                    cnh_number: '07758885006',
                    cnh_category: 'B',
                    cnh_issue_date: '2023-02-23',
                    cnh_expiry_date: '2031-08-11',
                    first_license_date: '2022-02-18',
                    birth_date: '1999-12-18',
                    uf_city: 'SAO PAULO, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'jonathas',
                    full_name: 'JONATHAS MARTINS SEGURA',
                    cpf: '31281991830',
                    rg: '40013936 SSP SP',
                    cnh_number: '02607201483',
                    cnh_category: 'D',
                    cnh_issue_date: '2024-01-31',
                    cnh_expiry_date: '2034-01-26',
                    first_license_date: '2002-11-12',
                    birth_date: '1983-04-05',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Operacional',
                    mrp_username: null
                },
                {
                    login_key: 'marcos',
                    full_name: 'MARCOS PAULO CESAR',
                    cpf: '22273539886',
                    rg: '29044287 SSP SP',
                    cnh_number: '01923598511',
                    cnh_category: 'AD',
                    cnh_issue_date: '2024-04-08',
                    cnh_expiry_date: '2034-04-06',
                    first_license_date: '2001-01-26',
                    birth_date: '1981-04-30',
                    uf_city: 'BAURU, SP',
                    company: 'TECFAG',
                    department: 'Autoelétrica / Testes Frota',
                    mrp_username: null
                }
            ];

            for (const d of initialDrivers) {
                const defaultPin = d.cpf.slice(0, 6);
                await fRun(
                    `INSERT OR IGNORE INTO fleet_drivers (
                        login_key, full_name, cpf, rg, cnh_number, cnh_category,
                        cnh_issue_date, cnh_expiry_date, first_license_date, birth_date, uf_city,
                        company, department, mrp_username, pin_hash, active, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
                    [
                        d.login_key, d.full_name, d.cpf, d.rg, d.cnh_number, d.cnh_category,
                        d.cnh_issue_date, d.cnh_expiry_date, d.first_license_date, d.birth_date, d.uf_city,
                        d.company, d.department, d.mrp_username, hashFleetPin(defaultPin), now, now
                    ]
                );
            }

            const defaultSettings = {
                yard_name: 'Pátio Matriz Tecfag - R. Léo Greatti Neto, 1-130',
                yard_lat: '-22.294450',
                yard_lng: '-49.108550',
                yard_radius_meters: '220',
                default_speed_limit_kmh: '110',
                photo_retention_days: '45',
                fuel_price_gasoline_brl: '6.35',
                fuel_price_diesel_brl: '7.18',
                fuel_km_per_liter_flex: '12',
                fuel_km_per_liter_diesel: '9.5',
                urban_margin_pct: '10',
                hq_tank_deduction_enabled: '1',
                tank_safety_reserve_pct: '18',
                meal_lunch_brl: '50',
                meal_snack_brl: '30',
                meal_dinner_brl: '50',
                meal_breakfast_brl: '0',
                settlement_lock_hours: '48',
                forgotten_return_minutes: '20',
                company_pix_key_return: '',
                webhook_secret: crypto.randomBytes(12).toString('hex')
            };

            for (const [k, val] of Object.entries(defaultSettings)) {
                await fRun(`INSERT OR IGNORE INTO fleet_settings (key, value) VALUES (?, ?)`, [k, val]);
            }

            // Garante que a posição "ao vivo" de cada veículo reflita sempre o ponto cronologicamente mais recente
            // (caso algum pacote antigo de descarga de memória offline tenha chegado fora de ordem)
            const allVehsForSync = await fAll('SELECT id, last_telemetry_at FROM fleet_vehicles WHERE active = 1');
            for (const vSync of allVehsForSync) {
                const newestPt = await fGet(
                    `SELECT lat, lng, speed_kmh, ignition, recorded_at
                     FROM fleet_telemetry_points
                     WHERE vehicle_id = ? AND source LIKE 'TRACKER_%'
                     ORDER BY recorded_at DESC LIMIT 1`,
                    [vSync.id]
                );
                if (newestPt && (!vSync.last_telemetry_at || newestPt.recorded_at > vSync.last_telemetry_at)) {
                    await fRun(
                        `UPDATE fleet_vehicles
                         SET last_lat = ?, last_lng = ?, last_speed_kmh = ?, last_ignition = ?, last_telemetry_at = ?
                         WHERE id = ?`,
                        [newestPt.lat, newestPt.lng, newestPt.speed_kmh, newestPt.ignition, newestPt.recorded_at, vSync.id]
                    );
                }
            }

            // Backfill automático de gps_distance_km nas viagens já encerradas que possuem telemetria 4G
            const tripsMissingGpsKm = await fAll(
                `SELECT id, vehicle_id, checkout_at, checkin_at
                 FROM fleet_trips
                 WHERE status = 'CLOSED' AND checkin_at IS NOT NULL AND gps_distance_km IS NULL
                 ORDER BY id DESC LIMIT 120`
            );
            for (const tr of tripsMissingGpsKm) {
                const g = await computeGpsPolylineDistance(tr.vehicle_id, tr.checkout_at, tr.checkin_at, tr.id);
                if (g.pointsCount >= 2) {
                    await fRun('UPDATE fleet_trips SET gps_distance_km = ? WHERE id = ?', [g.gpsKm, tr.id]);
                }
            }

            // Limpeza única e idempotente dos 2 registros de teste iniciais ("teste" — Pirassununga e Juiz de Fora)
            const cleanedFlag = await fGet("SELECT value FROM fleet_settings WHERE key = 'cleanup_gilson_tests_20261215'");
            if (!cleanedFlag) {
                await fRun(
                    `DELETE FROM fleet_travel_expenses WHERE advance_id IN (
                        SELECT id FROM fleet_travel_advances WHERE id IN (1, 2) AND LOWER(TRIM(client_name)) = 'teste' AND LOWER(driver_username) = 'gilson'
                    )`
                );
                await fRun(
                    `DELETE FROM fleet_travel_advances
                     WHERE id IN (1, 2) AND LOWER(TRIM(client_name)) = 'teste' AND LOWER(driver_username) = 'gilson'`
                );
                await fRun(
                    `DELETE FROM fleet_reservations
                     WHERE id IN (10, 11) AND LOWER(destination) LIKE 'teste%' AND status = 'CANCELLED'`
                );
                await fRun("INSERT OR REPLACE INTO fleet_settings (key, value) VALUES ('cleanup_gilson_tests_20261215', '1')");
            }
        } catch (err) {
            console.error('[FROTA SEED ERROR]:', err.message);
        }
    }

    async function getSettingsMap() {
        const rows = await fAll('SELECT key, value FROM fleet_settings');
        const map = {};
        rows.forEach(r => { map[r.key] = r.value; });
        return map;
    }

    function resolveFlespiToken(settings) {
        const raw = ((settings && settings.flespi_token) || process.env.FLESPI_TOKEN || '').trim();
        return raw.replace(/^FlespiToken\s+/i, '').trim();
    }

    function sanitizeSettingsForClient(settings) {
        const s = Object.assign({}, settings || {});
        const tok = resolveFlespiToken(s);
        delete s.flespi_token;
        s.has_flespi_token = Boolean(tok);
        s.flespi_token_masked = tok
            ? (tok.length > 10 ? `${tok.slice(0, 5)}••••••••${tok.slice(-4)}` : '••••••••')
            : '';
        s.flespi_token_source = (settings && settings.flespi_token) ? 'DB' : (process.env.FLESPI_TOKEN ? 'ENV' : 'NONE');
        return s;
    }

    let cachedTeltonikaFmc920TypeId = null;

    async function discoverFlespiFmc920TypeId(flespiToken) {
        if (cachedTeltonikaFmc920TypeId) return cachedTeltonikaFmc920TypeId;
        try {
            const resp = await fetch(
                'https://flespi.io/gw/channel-protocols/name=teltonika/device-types/all?fields=id,name',
                {
                    headers: { Authorization: `FlespiToken ${flespiToken}` },
                    signal: AbortSignal.timeout(6000)
                }
            );
            if (resp.ok) {
                const data = await resp.json();
                const list = Array.isArray(data.result) ? data.result : [];
                const exact = list.find(t => String(t.name || '').toUpperCase() === 'FMC920')
                    || list.find(t => /FMC920|FMB920/i.test(String(t.name || '')))
                    || list[0];
                if (exact && exact.id) {
                    cachedTeltonikaFmc920TypeId = Number(exact.id);
                    return cachedTeltonikaFmc920TypeId;
                }
            }
        } catch (e) {}
        return 1338; // ID padrão Teltonika FMC920 no Flespi
    }

    async function ensureFlespiDeviceForVehicle(veh, flespiToken) {
        const imei = String(veh.tracker_imei || '').trim();
        if (!imei || !flespiToken) return null;
        const headers = {
            Authorization: `FlespiToken ${flespiToken}`,
            'Content-Type': 'application/json'
        };

        if (veh.flespi_device_id) {
            try {
                const check = await fetch(
                    `https://flespi.io/gw/devices/${encodeURIComponent(veh.flespi_device_id)}?fields=id,configuration`,
                    { headers, signal: AbortSignal.timeout(5000) }
                );
                if (check.ok) {
                    const cj = await check.json();
                    if (Array.isArray(cj.result) && cj.result.length > 0) {
                        return Number(cj.result[0].id);
                    }
                }
            } catch (e) {}
        }

        // Procurar pelo IMEI caso já exista no Flespi
        const findResp = await fetch(
            `https://flespi.io/gw/devices/configuration.ident=${encodeURIComponent(imei)}?fields=id,name,configuration`,
            { headers, signal: AbortSignal.timeout(6000) }
        );
        if (findResp.status === 401 || findResp.status === 403) {
            throw new Error('Token Flespi inválido, expirado ou sem permissão em Devices.');
        }
        if (findResp.ok) {
            const fj = await findResp.json();
            if (Array.isArray(fj.result) && fj.result.length > 0 && fj.result[0].id) {
                const foundId = Number(fj.result[0].id);
                await fRun('UPDATE fleet_vehicles SET flespi_device_id = ? WHERE id = ?', [foundId, veh.id]).catch(() => {});
                return foundId;
            }
        }

        // Auto-cadastrar o rastreador Teltonika FMC920 no Flespi Devices (plano gratuito suporta até 10 devices)
        const typeId = await discoverFlespiFmc920TypeId(flespiToken);
        const createResp = await fetch('https://flespi.io/gw/devices', {
            method: 'POST',
            headers,
            body: JSON.stringify([
                {
                    name: `${veh.plate} - ${veh.name}`,
                    device_type_id: typeId,
                    configuration: { ident: imei },
                    messages_ttl: 864000
                }
            ]),
            signal: AbortSignal.timeout(6000)
        });
        const crJson = await createResp.json().catch(() => ({}));
        if (!createResp.ok || !Array.isArray(crJson.result) || !crJson.result[0] || !crJson.result[0].id) {
            const errMsg = (crJson.errors && crJson.errors[0] && crJson.errors[0].reason) || `HTTP ${createResp.status}`;
            throw new Error(`Não foi possível criar o Device ${veh.plate} no Flespi: ${errMsg}`);
        }
        const createdId = Number(crJson.result[0].id);
        await fRun('UPDATE fleet_vehicles SET flespi_device_id = ? WHERE id = ?', [createdId, veh.id]).catch(() => {});
        return createdId;
    }

    // Controle remoto do Relé de Partida (Fio Branco DOUT 1 do Teltonika FMC920):
    // shouldLock = false -> "setdigout 0" (DOUT1 desligado -> relé 30-87a fechado -> PARTIDA LIBERADA)
    // shouldLock = true  -> "setdigout 1" (DOUT1 aterrado  -> relé abre 30-87a no pós-chave -> PARTIDA TRAVADA)
    async function sendVehicleImmobilizerCommand(veh, shouldLock, actorLabel) {
        const now = new Date().toISOString();
        const lockInt = shouldLock ? 1 : 0;
        const cmdText = shouldLock ? 'setdigout 1' : 'setdigout 0';

        await fRun(
            `UPDATE fleet_vehicles SET
                immobilizer_locked = ?,
                immobilizer_updated_at = ?,
                immobilizer_updated_by = ?,
                updated_at = ?
             WHERE id = ?`,
            [lockInt, now, actorLabel || 'SISTEMA', now, veh.id]
        );

        if (!veh.tracker_imei) {
            return {
                ok: true,
                queued: false,
                locked: lockInt,
                command: cmdText,
                reason: 'missing_imei',
                note: 'Estado salvo no MRP (cadastre o IMEI do rastreador para envio 4G).'
            };
        }

        const settings = await getSettingsMap();
        const flespiToken = resolveFlespiToken(settings);
        if (!flespiToken) {
            return {
                ok: true,
                queued: false,
                locked: lockInt,
                command: cmdText,
                reason: 'missing_flespi_token',
                note: 'Estado salvo no MRP (configure o Token Flespi em Integração 4G para disparo remoto ao rastreador).'
            };
        }

        try {
            const devId = await ensureFlespiDeviceForVehicle(veh, flespiToken);
            const headers = {
                Authorization: `FlespiToken ${flespiToken}`,
                'Content-Type': 'application/json'
            };

            // Limpar fila anterior pendente para garantir que apenas o estado mais recente seja executado
            await fetch(`https://flespi.io/gw/devices/${devId}/commands-queue/all`, {
                method: 'DELETE',
                headers,
                signal: AbortSignal.timeout(5000)
            }).catch(() => {});

            const qResp = await fetch(`https://flespi.io/gw/devices/${devId}/commands-queue`, {
                method: 'POST',
                headers,
                body: JSON.stringify([
                    {
                        name: 'custom',
                        properties: { text: cmdText },
                        ttl: 86400
                    }
                ]),
                signal: AbortSignal.timeout(6000)
            });
            const qJson = await qResp.json().catch(() => ({}));
            if (!qResp.ok) {
                const reason = (qJson.errors && qJson.errors[0] && qJson.errors[0].reason) || `HTTP ${qResp.status}`;
                throw new Error(reason);
            }

            return {
                ok: true,
                queued: true,
                locked: lockInt,
                command: cmdText,
                flespi_device_id: devId,
                note: shouldLock
                    ? 'Comando de bloqueio de partida (DOUT1=ON) enviado ao rastreador via 4G!'
                    : 'Comando de liberação de partida (DOUT1=OFF) enviado ao rastreador via 4G!'
            };
        } catch (err) {
            console.error(`[FROTA IMMOBILIZER WARN] Falha ao enfileirar ${cmdText} p/ ${veh.plate}:`, err.message);
            return {
                ok: true,
                queued: false,
                locked: lockInt,
                command: cmdText,
                reason: 'flespi_error',
                error: err.message,
                note: `Estado atualizado no MRP, mas Flespi retornou aviso: ${err.message}`
            };
        }
    }

    function safeDeletePhotoFile(photoUrl) {
        if (!photoUrl || !photoUrl.includes('uploads_frota/')) return;
        const filename = path.basename(photoUrl);
        const fullPath = path.join(FLEET_UPLOADS_DIR, filename);
        if (fs.existsSync(fullPath)) {
            try { fs.unlinkSync(fullPath); } catch (e) {}
        }
    }

    // Verifica se o motorista possui adiantamento já pago (DISBURSED) de viagem encerrada há > 48h úteis sem prestar contas
    async function getDriverPendingSettlementLock(driverId, driverUsername, driverName, settings) {
        const lockHours = Math.max(12, parseFloat(settings && settings.settlement_lock_hours) || 48);
        const uname = String(driverUsername || '').toLowerCase().trim();
        const dname = String(driverName || '').toUpperCase().trim();

        const candidates = await fAll(
            `SELECT a.*, t.status AS linked_trip_status, t.checkin_at AS linked_trip_checkin_at
             FROM fleet_travel_advances a
             LEFT JOIN fleet_trips t ON a.trip_id = t.id
             WHERE a.status = 'DISBURSED'
               AND (
                 (? IS NOT NULL AND a.driver_id = ?)
                 OR LOWER(a.driver_username) = ?
                 OR UPPER(a.driver_name) = ?
               )
             ORDER BY a.created_at ASC`,
            [driverId || null, driverId || null, uname, dname]
        );

        const nowIso = new Date().toISOString();
        for (const adv of candidates) {
            // Referência do fim da viagem: devolução real no pátio OU previsão de retorno já encerrada
            const refEndIso = (adv.linked_trip_status === 'CLOSED' && adv.linked_trip_checkin_at)
                ? adv.linked_trip_checkin_at
                : (adv.actual_checkin_at || (adv.end_at < nowIso && (!adv.linked_trip_status || adv.linked_trip_status === 'CLOSED') ? adv.end_at : null));

            if (!refEndIso) continue;
            const elapsedBizHours = travelFinance.businessHoursElapsed(refEndIso, nowIso);
            if (elapsedBizHours >= lockHours) {
                return {
                    locked: true,
                    lockHours,
                    elapsedBizHours,
                    blockingAdvance: {
                        id: adv.id,
                        dest_city: adv.dest_city,
                        plate: adv.plate,
                        approved_amount_brl: adv.approved_amount_brl || adv.total_requested_brl,
                        end_at: refEndIso
                    },
                    message: `⛔ Novo adiantamento bloqueado: Você possui uma viagem anterior encerrada (${adv.dest_city} • R$ ${Number(adv.approved_amount_brl || adv.total_requested_brl).toFixed(2).replace('.', ',')}) há ${Math.floor(elapsedBizHours)}h úteis sem prestação de contas. Envie os cupons fiscais na aba "💰 Viagens & Contas" para liberar novos pedidos!`
                };
            }
        }
        return { locked: false, lockHours };
    }

    // Calcula a distância real percorrida no trajeto 4G (soma poligonal Haversine filtrando deriva estacionária)
    async function computeGpsPolylineDistance(vehicleId, fromIso, toIso, tripId = null) {
        if (!vehicleId || !fromIso) return { gpsKm: 0, pointsCount: 0 };
        const endIso = toIso || new Date().toISOString();
        const pts = tripId
            ? await fAll(
                `SELECT recorded_at, lat, lng, speed_kmh
                 FROM fleet_telemetry_points
                 WHERE source LIKE 'TRACKER_%'
                   AND (trip_id = ? OR (vehicle_id = ? AND recorded_at >= ? AND recorded_at <= ?))
                 ORDER BY recorded_at ASC`,
                [tripId, vehicleId, fromIso, endIso]
            )
            : await fAll(
                `SELECT recorded_at, lat, lng, speed_kmh
                 FROM fleet_telemetry_points
                 WHERE vehicle_id = ? AND source LIKE 'TRACKER_%'
                   AND recorded_at >= ? AND recorded_at <= ?
                 ORDER BY recorded_at ASC`,
                [vehicleId, fromIso, endIso]
            );

        let sumMeters = 0;
        let prev = null;
        for (const p of pts) {
            if (prev) {
                if (p.recorded_at === prev.recorded_at && p.lat === prev.lat && p.lng === prev.lng) continue;
                const dist = haversineMeters(prev.lat, prev.lng, p.lat, p.lng);
                if (dist !== null && dist >= 0) {
                    const dtSec = Math.max(1, (new Date(p.recorded_at).getTime() - new Date(prev.recorded_at).getTime()) / 1000);
                    const impliedKmh = (dist / dtSec) * 3.6;
                    const moving = dist >= 12 || (Number(p.speed_kmh) || 0) >= 3 || (Number(prev.speed_kmh) || 0) >= 3;
                    if (impliedKmh <= 220 && moving) {
                        sumMeters += dist;
                    }
                }
            }
            prev = p;
        }
        return {
            gpsKm: Math.round((sumMeters / 1000) * 10) / 10,
            pointsCount: pts.length
        };
    }

    // Avalia se o KM digitado pelo motorista diverge da rodagem real medida pelo rastreador 4G
    function evaluateKmDivergenceAgainst4G({ startKm, typedEndKm, gpsKm, pointsCount }) {
        const sKm = Number(startKm) || 0;
        const eKm = Number(typedEndKm) || 0;
        const typedDistKm = eKm - sKm;
        const cleanGpsKm = Math.max(0, Math.round((Number(gpsKm) || 0) * 10) / 10);
        const ptsCount = Number(pointsCount) || 0;
        const has4gData = ptsCount >= 2 || cleanGpsKm >= 1.0;
        const toleranceKm = Math.max(2.2, Math.round(cleanGpsKm * 0.18 * 10) / 10);
        const diffKm = Math.round((typedDistKm - cleanGpsKm) * 10) / 10;
        const absDiffKm = Math.round(Math.abs(diffKm) * 10) / 10;
        const expectedEndKm = sKm + Math.round(cleanGpsKm);

        const isExtremeTypo = typedDistKm > 2500;
        const is4gDivergent = has4gData && (cleanGpsKm >= 1.5 || typedDistKm >= 4) && absDiffKm > toleranceKm;
        const isDivergent = is4gDivergent || isExtremeTypo;

        return {
            isDivergent,
            isExtremeTypo,
            is4gDivergent,
            has4gData,
            startKm: sKm,
            typedEndKm: eKm,
            typedDistKm,
            gpsKm: cleanGpsKm,
            pointsCount: ptsCount,
            toleranceKm,
            diffKm,
            absDiffKm,
            expectedEndKm
        };
    }

    // Recalcula auditoria automática "Orçado vs Rodado Real / Horário Real GPS 4G" e saldo de cupons
    async function recomputeTravelAdvanceAudit(advanceId) {
        const adv = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [advanceId]);
        if (!adv) return null;

        const settings = await getSettingsMap();
        const expenses = await fAll('SELECT * FROM fleet_travel_expenses WHERE advance_id = ? ORDER BY created_at ASC', [adv.id]);
        const receiptsTotal = travelFinance.round2(
            expenses.reduce((acc, e) => acc + (parseFloat(e.amount_brl) || 0), 0)
        );

        let actualKm = adv.actual_trip_km;
        let actualOut = adv.actual_checkout_at;
        let actualIn = adv.actual_checkin_at;
        let gpsArrivalFreezeNote = null;

        if (adv.trip_id) {
            const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [adv.trip_id]);
            if (trip) {
                actualOut = trip.checkout_at || actualOut;
                if (trip.status === 'CLOSED') {
                    actualKm = trip.distance_km !== null && trip.distance_km !== undefined ? Number(trip.distance_km) : actualKm;
                    // Se o GPS 4G registrou o carro estacionando de chave desligada no pátio antes da baixa manual tardia,
                    // usa o horário REAL do GPS no pátio para auditar refeições (evitando jantar indevido por esquecimento de QR Code!)
                    if (trip.gps_yard_arrival_at && trip.checkin_at) {
                        const diffMin = Math.round((new Date(trip.checkin_at).getTime() - new Date(trip.gps_yard_arrival_at).getTime()) / 60000);
                        if (diffMin >= 20) {
                            actualIn = trip.gps_yard_arrival_at;
                            gpsArrivalFreezeNote = `📍 Horário real de chegada ao pátio congelado pelo GPS 4G (${formatIsoBr(trip.gps_yard_arrival_at)}); baixa no QR Code feita ${diffMin} min depois (${formatIsoBr(trip.checkin_at)}).`;
                        } else {
                            actualIn = trip.checkin_at || actualIn;
                        }
                    } else {
                        actualIn = trip.gps_yard_arrival_at || trip.checkin_at || actualIn;
                    }
                } else if (trip.gps_yard_arrival_at && trip.forgotten_checkin_at) {
                    actualIn = trip.gps_yard_arrival_at;
                }
            }
        }

        let auditedFuel = adv.audited_allowed_fuel_brl;
        let auditedMeals = adv.audited_allowed_meals_brl;
        let auditedCeiling = adv.audited_ceiling_brl;
        const alerts = [];
        if (gpsArrivalFreezeNote) alerts.push(gpsArrivalFreezeNote);

        if (actualOut && actualIn) {
            const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [adv.vehicle_id]);
            const reQuote = travelFinance.calculateTravelAdvanceQuote({
                oneWayKm: adv.one_way_km,
                isLocalBauru: adv.one_way_km < 25,
                actualDistanceKm: (actualKm !== null && actualKm !== undefined) ? actualKm : adv.estimated_total_km,
                startIso: actualOut,
                endIso: actualIn,
                vehicleFuelType: veh ? veh.fuel_type : adv.fuel_type_used,
                vehiclePlate: veh ? veh.plate : adv.plate,
                vehicleTankLiters: veh ? veh.tank_liters : null,
                occupantsCount: adv.occupants_count || 1,
                needFuelCash: Number(adv.need_fuel_cash) !== 0,
                extraRequestedBrl: 0,
                settings
            });

            auditedFuel = reQuote.calcFuelBrl;
            auditedMeals = reQuote.calcMealsBrl;
            auditedCeiling = travelFinance.round2(auditedFuel + auditedMeals + (parseFloat(adv.extra_requested_brl) || 0));

            if (adv.dinner_count > reQuote.dinnerCount) {
                const diffDinner = (adv.dinner_count - reQuote.dinnerCount) * (reQuote.mealDinnerUnitBrl || 50) * (adv.occupants_count || 1);
                alerts.push(`🕒 Retorno real ao pátio antes das 19h30: Jantar orçado (R$ ${diffDinner.toFixed(2).replace('.', ',')}) estornado na auditoria.`);
            }
            if (adv.snack_count > reQuote.snackCount) {
                const diffSnack = (adv.snack_count - reQuote.snackCount) * (reQuote.mealSnackUnitBrl || 30) * (adv.occupants_count || 1);
                alerts.push(`🕒 Retorno antes da janela da tarde: Café da tarde (R$ ${diffSnack.toFixed(2).replace('.', ',')}) estornado na auditoria.`);
            }
            if (actualKm !== null && actualKm !== undefined && adv.estimated_total_km > 40) {
                if (actualKm < adv.estimated_total_km * 0.72) {
                    alerts.push(`🛣️ Rodagem real no painel (${actualKm} km) ficou abaixo da rota estimada (${Math.round(adv.estimated_total_km)} km). Teto de combustível ajustado para R$ ${auditedFuel.toFixed(2).replace('.', ',')}.`);
                } else if (actualKm > adv.estimated_total_km * 1.25) {
                    alerts.push(`⚠️ Rodagem real (${actualKm} km) superou em +${Math.round(((actualKm / adv.estimated_total_km) - 1) * 100)}% o roteiro previsto (${Math.round(adv.estimated_total_km)} km).`);
                }
            }
        }

        const effectiveCeiling = (auditedCeiling !== null && auditedCeiling !== undefined)
            ? auditedCeiling
            : adv.total_requested_brl;
        if (receiptsTotal > effectiveCeiling + 0.5) {
            alerts.push(`🧾 Soma dos cupons lançados (R$ ${receiptsTotal.toFixed(2).replace('.', ',')}) excede o teto auditado da viagem (R$ ${Number(effectiveCeiling).toFixed(2).replace('.', ',')}).`);
        }

        const disbursedBrl = parseFloat(adv.approved_amount_brl) || 0;
        const validClaimBrl = Math.min(receiptsTotal, effectiveCeiling > 0 ? Math.max(effectiveCeiling, disbursedBrl) : receiptsTotal);
        const balanceToReturn = adv.status === 'PENDING_FINANCE'
            ? 0
            : travelFinance.round2(Math.max(0, disbursedBrl - validClaimBrl));

        const nowIso = new Date().toISOString();
        await fRun(
            `UPDATE fleet_travel_advances SET
                actual_trip_km = ?,
                actual_checkout_at = ?,
                actual_checkin_at = ?,
                audited_allowed_fuel_brl = ?,
                audited_allowed_meals_brl = ?,
                audited_ceiling_brl = ?,
                receipts_total_brl = ?,
                balance_to_return_brl = ?,
                audit_alerts_json = ?,
                updated_at = ?
             WHERE id = ?`,
            [
                actualKm !== undefined ? actualKm : null,
                actualOut || null,
                actualIn || null,
                auditedFuel !== undefined ? auditedFuel : null,
                auditedMeals !== undefined ? auditedMeals : null,
                auditedCeiling !== undefined ? auditedCeiling : null,
                receiptsTotal,
                balanceToReturn,
                JSON.stringify(alerts),
                nowIso,
                adv.id
            ]
        );

        return fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [adv.id]);
    }

    async function enrichAdvancesWithExpenses(advances, settings) {
        if (!advances || !advances.length) return [];
        const ids = advances.map(a => a.id);
        const placeholders = ids.map(() => '?').join(',');
        const allExp = await fAll(
            `SELECT * FROM fleet_travel_expenses WHERE advance_id IN (${placeholders}) ORDER BY created_at ASC`,
            ids
        );
        const byAdv = new Map();
        allExp.forEach(e => {
            if (!byAdv.has(e.advance_id)) byAdv.set(e.advance_id, []);
            byAdv.get(e.advance_id).push(e);
        });

        const lockHours = Math.max(12, parseFloat(settings && settings.settlement_lock_hours) || 48);
        const nowIso = new Date().toISOString();

        return advances.map(a => {
            let companions = [];
            let auditAlerts = [];
            let itinerary = null;
            try { companions = JSON.parse(a.companions_json || '[]'); } catch (e) {}
            try { auditAlerts = JSON.parse(a.audit_alerts_json || '[]'); } catch (e) {}
            try { if (a.itinerary_json) itinerary = JSON.parse(a.itinerary_json); } catch (e) {}

            let overdueHours = 0;
            let isOverdue48h = false;
            if (a.status === 'DISBURSED') {
                const refEnd = a.actual_checkin_at || (a.end_at < nowIso ? a.end_at : null);
                if (refEnd) {
                    overdueHours = travelFinance.businessHoursElapsed(refEnd, nowIso);
                    if (overdueHours >= lockHours) isOverdue48h = true;
                }
            }

            return Object.assign({}, a, {
                companions,
                itinerary,
                audit_alerts: auditAlerts,
                expenses: byAdv.get(a.id) || [],
                overdue_business_hours: overdueHours,
                is_overdue_48h: isOverdue48h
            });
        });
    }

    // =========================================================================
    // PROTEÇÃO EM 3 CAMADAS CONTRA ESQUECIMENTO DE QR CODE NA DEVOLUÇÃO NO PÁTIO:
    // 1) 20 min estacionado na sede c/ ignição desligada -> Trava partida + Congela hora GPS + Alerta Gestão
    // 2) Aviso educativo + bloqueio de nova reserva para o motorista esquecido até regularizar
    // 3) Passagem de Bastão segura p/ próximo colega assumir no pátio c/ 3 fotos + KM atual sem ficar travado
    // =========================================================================
    async function checkForgottenYardReturns() {
        try {
            const settings = await getSettingsMap();
            const tolMin = Math.max(5, parseFloat(settings.forgotten_return_minutes) || 20);
            const cutoffMs = Date.now() - tolMin * 60 * 1000;

            const candidates = await fAll(
                `SELECT t.*, v.name AS veh_name, v.plate AS veh_plate, v.immobilizer_enabled,
                        v.immobilizer_locked, v.tracker_imei, v.flespi_device_id, v.last_ignition, v.last_speed_kmh
                 FROM fleet_trips t
                 JOIN fleet_vehicles v ON t.vehicle_id = v.id
                 WHERE t.status IN ('OPEN', 'OVERNIGHT_HOME')
                   AND t.left_yard_at IS NOT NULL
                   AND t.yard_parked_since_at IS NOT NULL
                   AND t.forgotten_checkin_at IS NULL`
            );

            for (const row of candidates) {
                if (Number(row.last_ignition) === 1 || Number(row.last_speed_kmh) > 2) continue;
                const parkedMs = new Date(row.yard_parked_since_at).getTime();
                if (isNaN(parkedMs) || parkedMs > cutoffMs) continue;

                const nowIso = new Date().toISOString();
                await fRun(
                    `UPDATE fleet_trips SET
                        forgotten_checkin_at = ?,
                        gps_yard_arrival_at = COALESCE(gps_yard_arrival_at, ?)
                     WHERE id = ?`,
                    [nowIso, row.yard_parked_since_at, row.id]
                );

                // Camada 1A: Trava preventiva do Relé de Partida no pátio para o carro não dormir destravado
                let lockSuffix = '';
                if (Number(row.immobilizer_enabled) === 1) {
                    const vehObj = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [row.vehicle_id]);
                    if (vehObj) {
                        await sendVehicleImmobilizerCommand(vehObj, true, 'AUTO_TRAVA_ESQUECIMENTO_PATIO');
                        lockSuffix = ' Partida bloqueada preventivamente no pátio.';
                    }
                }

                // Camada 1B: Congelar o horário real no adiantamento financeiro (se houver)
                const linkedAdv = await fGet('SELECT id FROM fleet_travel_advances WHERE trip_id = ? LIMIT 1', [row.id]);
                if (linkedAdv) {
                    await fRun(
                        `UPDATE fleet_travel_advances SET actual_checkin_at = COALESCE(actual_checkin_at, ?), updated_at = ? WHERE id = ?`,
                        [row.yard_parked_since_at, nowIso, linkedAdv.id]
                    );
                    await recomputeTravelAdvanceAudit(linkedAdv.id).catch(() => {});
                }

                // Camada 1C: Alerta visível para Patrícia e Diretoria
                const existingAlert = await fGet(
                    `SELECT id FROM fleet_alerts WHERE trip_id = ? AND alert_type = 'FORGOTTEN_YARD_CHECKIN' AND resolved = 0 LIMIT 1`,
                    [row.id]
                );
                if (!existingAlert) {
                    await fRun(
                        `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                         VALUES (?, ?, ?, 'FORGOTTEN_YARD_CHECKIN', 'WARNING', ?, ?, ?, ?)`,
                        [
                            row.vehicle_id,
                            row.id,
                            row.veh_plate,
                            `⚠️ Devolução Esquecida no Pátio (${row.veh_plate}) — ${row.driver_name}`,
                            `${row.driver_name} estacionou ${row.veh_name} (${row.veh_plate}) na sede às ${formatIsoBr(row.yard_parked_since_at)} e desligou a chave há mais de ${Math.round(tolMin)} min sem ler o QR Code de devolução. Horário real congelado pelo GPS.${lockSuffix}`,
                            row.driver_name,
                            nowIso
                        ]
                    );
                }
            }
        } catch (err) {
            console.error('[FROTA FORGOTTEN RETURN SWEEP WARN]:', err.message);
        }
    }

    async function getDriverForgottenReturnLock(driverUsername, driverName) {
        const uname = String(driverUsername || '').toLowerCase().trim();
        const dname = String(driverName || '').toUpperCase().trim();
        const row = await fGet(
            `SELECT t.id AS trip_id, t.vehicle_id, t.plate, t.vehicle_name, t.checkout_at,
                    t.yard_parked_since_at, t.gps_yard_arrival_at, t.forgotten_checkin_at
             FROM fleet_trips t
             JOIN fleet_vehicles v ON v.current_trip_id = t.id
             WHERE t.status IN ('OPEN', 'OVERNIGHT_HOME')
               AND t.forgotten_checkin_at IS NOT NULL
               AND (LOWER(t.driver_username) = ? OR (? != '' AND UPPER(t.driver_name) = ?))
             ORDER BY t.id DESC LIMIT 1`,
            [uname, dname, dname]
        );
        if (!row) return null;
        const arrivedStr = formatIsoBr(row.gps_yard_arrival_at || row.yard_parked_since_at || row.forgotten_checkin_at);
        return Object.assign({}, row, {
            arrived_br: arrivedStr,
            message: `🚨 Devolução Esquecida no Pátio: Você estacionou ${row.vehicle_name} (${row.plate}) na sede às ${arrivedStr} e esqueceu de finalizar o QR Code com as 3 fotos. Conclua a devolução agora na aba "🚗 Pátio" antes de fazer uma nova reserva!`
        });
    }

    function evaluateVehicleTakeoverEligibility(veh, settings, callerLat = null, callerLng = null) {
        if (!veh || !veh.current_trip_id) {
            return { eligible: false, reason: 'not_in_use' };
        }
        const yardLat = parseFloat(settings && settings.yard_lat);
        const yardLng = parseFloat(settings && settings.yard_lng);
        const radius = parseFloat(settings && settings.yard_radius_meters) || 220;

        // Se o rastreador 4G mandou telemetria recente (< 45 min), verificar se o carro está na rua ou no pátio
        const hasRecent4G = veh.last_telemetry_at && (Date.now() - new Date(veh.last_telemetry_at).getTime() < 45 * 60 * 1000);
        if (hasRecent4G && !isNaN(yardLat) && !isNaN(yardLng) && veh.last_lat && veh.last_lng) {
            const distVeh = haversineMeters(yardLat, yardLng, parseFloat(veh.last_lat), parseFloat(veh.last_lng));
            if (Number(veh.last_ignition) === 1 && Number(veh.last_speed_kmh) > 4) {
                return {
                    eligible: false,
                    confirmedOnRoad: true,
                    reason: 'O rastreador 4G indica que este veículo está em movimento com ignição ligada agora.'
                };
            }
            if (distVeh !== null && distVeh > radius + 160) {
                return {
                    eligible: false,
                    confirmedOnRoad: true,
                    reason: `O GPS 4G indica que este veículo está fora do pátio da Tecfag (${(distVeh / 1000).toFixed(1)} km de distância).`
                };
            }
            return { eligible: true, confirmedBy4GInYard: true };
        }

        // Se já foi marcado como esquecido no pátio pelo GPS, é 100% elegível para passagem de bastão
        if (veh.active_forgotten_checkin_at || veh.active_yard_parked_since_at) {
            return { eligible: true, confirmedBy4GInYard: true };
        }

        // Caso o rastreador 4G esteja em sleep ou offline: exigir que a viagem anterior tenha > 25 min
        // e, se o celular do novo motorista informou GPS, que o celular esteja no pátio da Tecfag!
        const checkoutAgeMin = veh.active_checkout_at
            ? (Date.now() - new Date(veh.active_checkout_at).getTime()) / 60000
            : 999;
        if (checkoutAgeMin < 25) {
            return {
                eligible: false,
                reason: 'Este veículo acabou de ser retirado há poucos minutos.'
            };
        }
        if (callerLat !== null && callerLng !== null && !isNaN(yardLat) && !isNaN(yardLng)) {
            const distCaller = haversineMeters(yardLat, yardLng, callerLat, callerLng);
            if (distCaller !== null && distCaller > radius + 380) {
                return {
                    eligible: false,
                    reason: 'Para assumir um veículo esquecido sem baixa, você precisa estar presencialmente no pátio da Tecfag ao lado do veículo.'
                };
            }
        }
        return { eligible: true, confirmedBy4GInYard: false };
    }

    async function runFleetMaintenance() {
        try {
            // 1. Backup compactado diário (mantém apenas o 1 backup mais recente da frota para economizar disco)
            if (fs.existsSync(FLEET_DB_PATH)) {
                const dateStr = new Date().toISOString().split('T')[0];
                const gzPath = path.join(FLEET_BACKUPS_DIR, `tecfag_frota_backup_${dateStr}.db.gz`);
                const buf = fs.readFileSync(FLEET_DB_PATH);
                fs.writeFileSync(gzPath, zlib.gzipSync(buf));

                const oldBackups = fs.readdirSync(FLEET_BACKUPS_DIR)
                    .filter(f => f.startsWith('tecfag_frota_backup_') && f !== path.basename(gzPath));
                oldBackups.forEach(f => {
                    try { fs.unlinkSync(path.join(FLEET_BACKUPS_DIR, f)); } catch (e) {}
                });
            }

            // 2. Faxina inteligente de fotos normais antigas (preserva 100% dos textos, KMs e rotas para sempre!)
            const settings = await getSettingsMap();
            const retentionDays = Math.max(15, parseInt(settings.photo_retention_days) || 45);
            const cutoffIso = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000).toISOString();

            const expiredNormalTrips = await fAll(
                `SELECT id, start_photos_json, overnight_photo_url, end_photos_json
                 FROM fleet_trips
                 WHERE status = 'CLOSED'
                   AND has_damage = 0
                   AND keep_forever = 0
                   AND photos_purged = 0
                   AND checkin_at IS NOT NULL
                   AND checkin_at < ?`,
                [cutoffIso]
            );

            for (const t of expiredNormalTrips) {
                try {
                    const startArr = JSON.parse(t.start_photos_json || '[]');
                    const endArr = JSON.parse(t.end_photos_json || '[]');
                    startArr.forEach(p => safeDeletePhotoFile(p.url));
                    endArr.forEach(p => safeDeletePhotoFile(p.url));
                    if (t.overnight_photo_url) safeDeletePhotoFile(t.overnight_photo_url);
                    await fRun('UPDATE fleet_trips SET photos_purged = 1 WHERE id = ?', [t.id]);
                } catch (e) {}
            }
            if (expiredNormalTrips.length > 0) {
                console.log(`[FROTA CLEANUP] Fotos antigas (> ${retentionDays}d sem avaria) limpas de ${expiredNormalTrips.length} viagens.`);
            }
        } catch (err) {
            console.error('[FROTA MAINTENANCE ERROR]:', err.message);
        }
    }

    // Upload isolado com trava rígida de tamanho (máx 800 KB por foto já comprimida no celular)
    const fleetStorage = multer.diskStorage({
        destination: (req, file, cb) => cb(null, FLEET_UPLOADS_DIR),
        filename: (req, file, cb) => {
            const ext = (path.extname(file.originalname || '.jpg') || '.jpg').toLowerCase();
            const safeExt = ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? ext : '.jpg';
            cb(null, `frota-${Date.now()}-${Math.round(Math.random() * 1e6)}${safeExt}`);
        }
    });

    const fleetUpload = multer({
        storage: fleetStorage,
        limits: {
            fileSize: 800 * 1024, // Máximo 800 KB por imagem
            files: 6
        }
    });

    function cleanupUploadedFiles(files) {
        if (!files) return;
        const list = Array.isArray(files) ? files : Object.values(files).flat();
        list.forEach(f => {
            if (f && f.path && fs.existsSync(f.path)) {
                try { fs.unlinkSync(f.path); } catch (e) {}
            }
        });
    }

    // ==========================================
    // ROTAS DE PÁGINAS WEB E ARQUIVOS (/frota, /motorista, /uploads_frota)
    // ==========================================

    // Suporte nativo para migração instantânea Opção A -> Opção B sem trocar adesivos QR Code dos carros!
    app.get('/frota', (req, res) => {
        if (process.env.FLEET_EXTERNAL_URL) {
            const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            return res.redirect(302, `${process.env.FLEET_EXTERNAL_URL.replace(/\/$/, '')}/frota${qs}`);
        }
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'frota.html'));
    });

    app.get('/motorista', (req, res) => {
        if (process.env.FLEET_EXTERNAL_URL) {
            const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            return res.redirect(302, `${process.env.FLEET_EXTERNAL_URL.replace(/\/$/, '')}/motorista${qs}`);
        }
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'motorista.html'));
    });

    app.get('/reservar', (req, res) => {
        if (process.env.FLEET_EXTERNAL_URL) {
            const qs = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            return res.redirect(302, `${process.env.FLEET_EXTERNAL_URL.replace(/\/$/, '')}/reservar${qs}`);
        }
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'motorista.html'));
    });

    app.get(['/manual-frota', '/frota/manual'], (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'manual-frota.html'));
    });

    app.get(['/guia-eletricista', '/frota/guia-eletricista'], (req, res) => {
        res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
        res.sendFile(path.join(__dirname, 'guia-eletricista.html'));
    });

    app.get('/fleet-manifest.json', (req, res) => {
        res.json({
            name: 'Tecfag Frota & Reservas',
            short_name: 'Frota Tecfag',
            description: 'Reserva rápida de veículos e check-in QR Code - Grupo Tecfag',
            start_url: '/reservar',
            scope: '/',
            display: 'standalone',
            background_color: '#090d16',
            theme_color: '#0ea5e9',
            icons: [
                { src: '/media/tecfag_emblem.png', sizes: '192x192', type: 'image/png' },
                { src: '/media/tecfag_emblem.png', sizes: '512x512', type: 'image/png' }
            ]
        });
    });

    app.get('/fleet-assets/qrcode.js', (req, res) => {
        res.sendFile(path.join(__dirname, 'qrcode.js'));
    });

    app.use('/uploads_frota', express.static(FLEET_UPLOADS_DIR));
    app.get('/uploads_frota/:filename', (req, res) => {
        res.status(404).send(`
            <!DOCTYPE html><html lang="pt-BR"><head><meta charset="utf-8"><title>Foto Arquivada - Frota Tecfag</title></head>
            <body style="font-family:sans-serif;background:#0b0f19;color:#f8fafc;display:flex;align-items:center;justify-content:center;height:100vh;margin:0;padding:20px;">
                <div style="background:#171d2c;border:1px solid #2e3b52;border-radius:12px;padding:28px;max-width:460px;text-align:center;">
                    <div style="font-size:2.5rem;margin-bottom:8px;">🗂️</div>
                    <h3 style="margin:0 0 10px 0;color:#38bdf8;">Foto removida pela limpeza automática</h3>
                    <p style="color:#94a3b8;font-size:0.88rem;line-height:1.5;">Viagens normais sem avaria têm suas imagens limpas após o prazo de retenção para proteger o disco do servidor, mantendo 100% dos dados da viagem permanentes.</p>
                </div>
            </body></html>
        `);
    });

    // ==========================================
    // ROTAS DA API DE FROTA (/api/fleet/*)
    // ==========================================
    const router = express.Router();

    // Gerador nativo de QR Code em SVG de alta nitidez (funciona 100% offline/local e na nuvem)
    router.get('/qr.svg', (req, res) => {
        try {
            const text = String(req.query.text || '').trim() || 'https://tecfag-mrp.onrender.com/motorista';
            const qr = qrGenerator(0, 'M');
            qr.addData(text);
            qr.make();
            const svg = qr.createSvgTag(6, 4);
            res.set('Content-Type', 'image/svg+xml');
            res.set('Cache-Control', 'no-cache');
            res.send(svg);
        } catch (err) {
            res.status(500).send('QR error');
        }
    });

    // Lista enxuta de nomes dos condutores habilitados (somente Nome e Setor, sem expor CPF/CNH)
    router.get('/public-drivers', asyncSafe(async (req, res) => {
        const rows = await fAll(
            'SELECT id, full_name, company, department FROM fleet_drivers WHERE active = 1 ORDER BY full_name ASC'
        );
        res.json({ success: true, drivers: rows });
    }));

    // Vínculo rápido de 1º acesso do celular: Tocou no próprio nome + 4 últimos dígitos do CPF -> Crachá Digital de 365 dias!
    const bindRateLimiter = new Map();
    router.post('/auth/bind-device', asyncSafe(async (req, res) => {
        const ip = req.ip || 'local';
        const rl = bindRateLimiter.get(ip) || { fails: 0, resetAt: Date.now() + 5 * 60 * 1000 };
        if (Date.now() > rl.resetAt) {
            rl.fails = 0;
            rl.resetAt = Date.now() + 5 * 60 * 1000;
        }
        if (rl.fails >= 6) {
            return res.status(429).json({ error: 'Muitas tentativas incorretas. Aguarde 5 minutos.' });
        }

        const { driver_id, cpf_last4 } = req.body;
        const clean4 = String(cpf_last4 || '').replace(/\D/g, '');
        if (!driver_id || clean4.length !== 4) {
            return res.status(400).json({ error: 'Selecione seu nome e digite os 4 últimos números do seu CPF.' });
        }

        const drv = await fGet('SELECT * FROM fleet_drivers WHERE id = ?', [parseInt(driver_id)]);
        if (!drv || drv.active === 0) {
            return res.status(403).json({ error: 'Condutor não encontrado ou bloqueado pela gestão.' });
        }
        if (drv.cpf.slice(-4) !== clean4) {
            rl.fails += 1;
            bindRateLimiter.set(ip, rl);
            return res.status(401).json({ error: 'Os 4 últimos dígitos do CPF não conferem com este condutor.' });
        }

        rl.fails = 0;
        bindRateLimiter.set(ip, rl);

        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
        await fRun(
            'INSERT INTO fleet_driver_sessions (token, driver_id, expires_at) VALUES (?, ?, ?)',
            [token, drv.id, expiresAt]
        );
        setDeviceCookie(res, token);

        res.json({
            success: true,
            token,
            user: {
                username: drv.mrp_username || drv.login_key,
                role: drv.login_key === 'gilson' ? 'ALL' : 'MOTORISTA_FROTA'
            }
        });
    }));

    router.post('/auth/unbind-device', asyncSafe(async (req, res) => {
        const token = extractCookieToken(req) || (req.headers['authorization'] || '').split(' ')[1];
        if (token) {
            await fRun('DELETE FROM fleet_driver_sessions WHERE token = ?', [token]).catch(() => {});
        }
        res.setHeader('Set-Cookie', 'tecfag_fleet_device=; Max-Age=0; Path=/; SameSite=Lax');
        res.json({ success: true });
    }));

    // Login individual alternativo por usuário/CPF + senha
    router.post('/auth/login', asyncSafe(async (req, res) => {
        const { username, password } = req.body;
        if (!username || !password) {
            return res.status(400).json({ error: 'Informe usuário/CPF e senha.' });
        }
        const rawInput = String(username).trim().toLowerCase();
        const digitsOnly = rawInput.replace(/\D/g, '');

        const drv = await fGet(
            `SELECT * FROM fleet_drivers
             WHERE LOWER(login_key) = ?
                OR LOWER(COALESCE(mrp_username, '')) = ?
                OR (? != '' AND cpf = ?)
             LIMIT 1`,
            [rawInput, rawInput, digitsOnly, digitsOnly]
        );

        if (!drv) {
            return res.status(401).json({ error: 'DRIVER_NOT_MATCHED' });
        }
        if (drv.active === 0) {
            return res.status(403).json({ error: 'Seu cadastro de condutor está temporariamente bloqueado. Procure a gestão.' });
        }
        if (hashFleetPin(password) !== drv.pin_hash) {
            return res.status(401).json({ error: 'DRIVER_PIN_MISMATCH' });
        }

        const token = crypto.randomBytes(32).toString('hex');
        const expiresAt = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
        await fRun(
            'INSERT INTO fleet_driver_sessions (token, driver_id, expires_at) VALUES (?, ?, ?)',
            [token, drv.id, expiresAt]
        );
        setDeviceCookie(res, token);

        res.json({
            success: true,
            token,
            user: {
                username: drv.mrp_username || drv.login_key,
                role: drv.login_key === 'gilson' ? 'ALL' : 'MOTORISTA_FROTA'
            }
        });
    }));

    // 1. Contexto do usuário autenticado + ficha de CNH + lista leve de projetos ativos do MRP
    router.get('/me', authenticateFleet, asyncSafe(async (req, res) => {
        const uname = String(req.user.username || '').toLowerCase().trim();
        const drv = req.fleetDriver || null;
        const isGeneric = !drv && GENERIC_SHARED_LOGINS.has(uname);
        const activeProjects = await mrpAll(
            `SELECT code, client, project_name, sku
             FROM projects
             WHERE (fase IS NULL OR fase < 8) AND (is_archived IS NULL OR is_archived = 0)
             ORDER BY code DESC LIMIT 120`
        );
        const disk = checkDiskSafetyBreaker();
        const cnhEval = drv ? computeCnhStatus(drv.cnh_expiry_date) : null;
        const friendlyName = drv ? drv.full_name : getFriendlyUserName(req.user.username);
        const forgottenReturnLock = await getDriverForgottenReturnLock(
            drv ? (drv.mrp_username || drv.login_key) : req.user.username,
            friendlyName
        );

        res.json({
            success: true,
            user: {
                username: req.user.username,
                role: req.user.role,
                friendlyName,
                requiresDriverRealName: isGeneric,
                isManager: isFleetManagerUser(req.user),
                driverProfile: drv ? {
                    id: drv.id,
                    full_name: drv.full_name,
                    cpf: drv.cpf,
                    cnh_number: drv.cnh_number,
                    cnh_category: drv.cnh_category,
                    cnh_expiry_date: drv.cnh_expiry_date,
                    cnh_status: cnhEval.status,
                    cnh_days_left: cnhEval.daysLeft,
                    company: drv.company,
                    department: drv.department
                } : null
            },
            forgottenReturnLock,
            activeProjects,
            diskStatus: {
                breakerTripped: disk.breakerTripped,
                usedPercent: disk.usedPercent
            }
        });
    }));

    function normalizeIsoTimestamp(val) {
        if (!val) return null;
        const s = String(val).trim();
        if (!s) return null;
        let d;
        if (/Z$|[+-]\d{2}:\d{2}$/.test(s)) {
            d = new Date(s);
        } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) {
            d = new Date(s + ':00-03:00');
        } else {
            d = new Date(s);
        }
        return isNaN(d.getTime()) ? null : d.toISOString();
    }

    function formatIsoBr(iso) {
        if (!iso) return '-';
        try {
            return new Date(iso).toLocaleString('pt-BR', {
                timeZone: 'America/Sao_Paulo',
                day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
            });
        } catch (e) {
            return iso;
        }
    }

    async function attachReservationsToVehicles(vehicles) {
        const nowIso = new Date().toISOString();
        const in36hIso = new Date(Date.now() + 36 * 60 * 60 * 1000).toISOString();
        const upcoming = await fAll(
            `SELECT * FROM fleet_reservations
             WHERE status IN ('APPROVED', 'PENDING')
               AND end_at >= ?
             ORDER BY CASE status WHEN 'APPROVED' THEN 0 ELSE 1 END, start_at ASC`,
            [nowIso]
        );
        const byVeh = new Map();
        for (const r of upcoming) {
            if (!byVeh.has(r.vehicle_id)) byVeh.set(r.vehicle_id, []);
            byVeh.get(r.vehicle_id).push(r);
        }
        for (const v of vehicles) {
            const list = byVeh.get(v.id) || [];
            v.upcoming_reservations = list.slice(0, 6);
            v.next_approved_reservation = list.find(r => r.status === 'APPROVED') || null;
            v.imminent_reservation =
                list.find(r => r.status === 'APPROVED' && r.start_at <= in36hIso) ||
                list.find(r => r.status === 'PENDING' && r.start_at <= in36hIso) ||
                null;
        }
        return vehicles;
    }

    const TECHNICAL_PURPOSES = new Set(['INSTALACAO_TECNICA', 'ASSISTENCIA_SAT', 'INSTALACAO_SAT']);
    function isTechnicalPurpose(purpose) {
        return TECHNICAL_PURPOSES.has(String(purpose || '').toUpperCase().trim());
    }
    function normalizeAndValidateOsNumber(rawOs, purpose) {
        const cleaned = String(rawOs || '').trim();
        const digits = cleaned.replace(/\D/g, '');
        const isTech = isTechnicalPurpose(purpose);
        if (isTech) {
            if (!/^\d{6}$/.test(cleaned) || digits.length !== 6) {
                return { error: 'Para Instalação ou Assistência Técnica, informe obrigatoriamente o Nº da O.S. com exatamente 6 dígitos numéricos (ex: 014820).' };
            }
            return { osNumber: digits };
        }
        if (!cleaned) return { osNumber: null };
        if (!/^\d{6}$/.test(cleaned) || digits.length !== 6) {
            return { error: 'O Nº da O.S. deve conter exatamente 6 dígitos numéricos (ex: 014820).' };
        }
        return { osNumber: digits };
    }

    // 2. Listar os 6 veículos com detalhes da viagem ativa + reservas próximas (para celular /motorista e painel /frota)
    router.get('/vehicles', authenticateFleet, asyncSafe(async (req, res) => {
        await checkForgottenYardReturns();
        const settings = await getSettingsMap();
        const vehicles = await fAll(
            `SELECT v.*,
                    t.checkout_at AS active_checkout_at,
                    t.purpose_type AS active_purpose_type,
                    t.destination AS active_destination,
                    t.os_number AS active_os_number,
                    t.project_code AS active_project_code,
                    t.start_km AS active_start_km,
                    t.overnight_at AS active_overnight_at,
                    t.overnight_km AS active_overnight_km,
                    t.overnight_notes AS active_overnight_notes,
                    t.left_yard_at AS active_left_yard_at,
                    t.yard_parked_since_at AS active_yard_parked_since_at,
                    t.gps_yard_arrival_at AS active_gps_yard_arrival_at,
                    t.forgotten_checkin_at AS active_forgotten_checkin_at
             FROM fleet_vehicles v
             LEFT JOIN fleet_trips t ON v.current_trip_id = t.id
             WHERE v.active = 1
             ORDER BY v.code ASC`
        );
        vehicles.forEach(v => {
            const tk = evaluateVehicleTakeoverEligibility(v, settings);
            v.can_takeover_in_yard = Boolean(tk.eligible);
            v.takeover_confirmed_by_4g = Boolean(tk.confirmedBy4GInYard);
            v.takeover_block_reason = tk.eligible ? null : (tk.reason || null);
        });
        await attachReservationsToVehicles(vehicles);
        res.json({ success: true, vehicles });
    }));

    // 3. Atualizar ou cadastrar veículo (Somente Gestor)
    router.put('/vehicles/:id', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [req.params.id]);
        if (!veh) return res.status(404).json({ error: 'Veículo não encontrado.' });

        const {
            name, brand_model, plate, category, color, year, fuel_type,
            current_km, current_fuel_level, next_oil_km, next_revision_km,
            speed_limit_kmh, tracker_imei, tracker_model, tracker_sim_phone,
            known_damages_notes, status, immobilizer_enabled
        } = req.body;

        // Não permitir mudar manualmente para NO_PATIO se houver viagem aberta (usar encerramento forçado)
        let nextStatus = veh.status;
        if (status && ['NO_PATIO', 'MANUTENCAO'].includes(status) && !veh.current_trip_id) {
            nextStatus = status;
        }

        const cleanPlate = plate ? String(plate).toUpperCase().replace(/[^A-Z0-9]/g, '') : veh.plate;
        const cleanImei = tracker_imei !== undefined ? (String(tracker_imei).trim() || null) : veh.tracker_imei;
        const prevImmobEnabled = Number(veh.immobilizer_enabled) === 1 ? 1 : 0;
        const nextImmobEnabled = immobilizer_enabled !== undefined
            ? ((immobilizer_enabled === 1 || immobilizer_enabled === '1' || immobilizer_enabled === true || immobilizer_enabled === 'true') ? 1 : 0)
            : prevImmobEnabled;
        // Se trocou de IMEI, limpar cache do flespi_device_id para vincular ao novo IMEI automaticamente
        const nextFlespiDevId = cleanImei !== veh.tracker_imei ? null : veh.flespi_device_id;

        await fRun(
            `UPDATE fleet_vehicles SET
                name = ?, brand_model = ?, plate = ?, category = ?, color = ?, year = ?, fuel_type = ?,
                current_km = ?, current_fuel_level = ?, next_oil_km = ?, next_revision_km = ?,
                speed_limit_kmh = ?, tracker_imei = ?, tracker_model = ?, tracker_sim_phone = ?,
                known_damages_notes = ?, status = ?, immobilizer_enabled = ?, flespi_device_id = ?, updated_at = ?
             WHERE id = ?`,
            [
                name || veh.name,
                brand_model || veh.brand_model,
                cleanPlate,
                category || veh.category,
                color !== undefined ? color : veh.color,
                year !== undefined ? year : veh.year,
                fuel_type || veh.fuel_type,
                current_km !== undefined && current_km !== '' ? parseInt(current_km) : veh.current_km,
                current_fuel_level !== undefined && current_fuel_level !== '' ? parseInt(current_fuel_level) : veh.current_fuel_level,
                next_oil_km !== undefined ? (next_oil_km === '' || next_oil_km === null ? null : parseInt(next_oil_km)) : veh.next_oil_km,
                next_revision_km !== undefined ? (next_revision_km === '' || next_revision_km === null ? null : parseInt(next_revision_km)) : veh.next_revision_km,
                speed_limit_kmh ? parseInt(speed_limit_kmh) : veh.speed_limit_kmh,
                cleanImei,
                tracker_model !== undefined ? tracker_model : veh.tracker_model,
                tracker_sim_phone !== undefined ? tracker_sim_phone : veh.tracker_sim_phone,
                known_damages_notes !== undefined ? known_damages_notes : veh.known_damages_notes,
                nextStatus,
                nextImmobEnabled,
                nextFlespiDevId,
                new Date().toISOString(),
                veh.id
            ]
        );

        let immobilizerSync = null;
        const freshVeh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [veh.id]);
        if (prevImmobEnabled !== nextImmobEnabled && freshVeh) {
            if (nextImmobEnabled === 1) {
                // Ao ativar o relé: se estiver em viagem ativa mantém DESTRAVADO; se estiver no pátio já TRAVA a partida!
                const shouldLockNow = !freshVeh.current_trip_id;
                immobilizerSync = await sendVehicleImmobilizerCommand(
                    freshVeh,
                    shouldLockNow,
                    `ATIVACAO_RELE:${req.user.username}`
                );
            } else {
                // Segurança: ao desativar o módulo de relé no cadastro, sempre envia destravamento (DOUT1=0)
                immobilizerSync = await sendVehicleImmobilizerCommand(
                    freshVeh,
                    false,
                    `DESATIVACAO_RELE:${req.user.username}`
                );
            }
        }

        const updated = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [veh.id]);
        res.json({ success: true, vehicle: updated, immobilizer: immobilizerSync });
    }));

    router.post('/vehicles', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { name, brand_model, plate, category, fuel_type, current_km, speed_limit_kmh, tracker_imei } = req.body;
        if (!plate || !brand_model) {
            return res.status(400).json({ error: 'Modelo e placa são obrigatórios.' });
        }
        const cleanPlate = String(plate).toUpperCase().replace(/[^A-Z0-9]/g, '');
        const countRow = await fGet('SELECT COUNT(*) as c FROM fleet_vehicles');
        const nextCode = `VEIC-${String((countRow ? countRow.c : 0) + 1).padStart(2, '0')}`;
        const now = new Date().toISOString();

        const r = await fRun(
            `INSERT INTO fleet_vehicles (
                code, name, brand_model, plate, category, fuel_type, current_km, speed_limit_kmh, tracker_imei, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'NO_PATIO', ?, ?)`,
            [
                nextCode,
                name || `${brand_model} (${cleanPlate})`,
                brand_model,
                cleanPlate,
                category || 'PASSEIO',
                fuel_type || 'FLEX',
                parseInt(current_km) || 0,
                parseInt(speed_limit_kmh) || 110,
                tracker_imei ? String(tracker_imei).trim() : null,
                now,
                now
            ]
        );
        const created = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [r.lastID]);
        res.json({ success: true, vehicle: created });
    }));

    // 3B. Comando Mestre Remoto de Bloqueio / Liberação da Partida (Fio Branco DOUT 1 via Flespi)
    router.post('/vehicles/:id/immobilizer', authenticateFleet, requireVehicleReservationManager, asyncSafe(async (req, res) => {
        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ? AND active = 1', [req.params.id]);
        if (!veh) return res.status(404).json({ error: 'Veículo não encontrado.' });

        const action = String(req.body.action || '').toUpperCase().trim();
        if (!['LOCK', 'UNLOCK'].includes(action)) {
            return res.status(400).json({ error: 'Ação inválida. Use LOCK (travar partida) ou UNLOCK (liberar partida).' });
        }
        const shouldLock = action === 'LOCK';
        const result = await sendVehicleImmobilizerCommand(
            veh,
            shouldLock,
            `MASTER:${req.user.username}`
        );
        const updated = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [veh.id]);
        res.json({
            success: true,
            vehicle: updated,
            immobilizer: result,
            message: result.queued
                ? (shouldLock
                    ? `🔒 Partida de ${veh.name} (${veh.plate}) TRAVADA via 4G!`
                    : `🔓 Partida de ${veh.name} (${veh.plate}) LIBERADA via 4G!`)
                : result.note
        });
    }));

    // 3C. Sincronizar / Auto-cadastrar os 6 rastreadores Teltonika FMC920 no Flespi Devices em 1 clique
    router.post('/flespi/sync-devices', authenticateFleet, requireVehicleReservationManager, asyncSafe(async (req, res) => {
        if (req.body && typeof req.body.flespi_token === 'string' && req.body.flespi_token.trim()) {
            const cleanTok = req.body.flespi_token.trim().replace(/^FlespiToken\s+/i, '').trim();
            await fRun("INSERT OR REPLACE INTO fleet_settings (key, value) VALUES ('flespi_token', ?)", [cleanTok]);
        }
        const settings = await getSettingsMap();
        const flespiToken = resolveFlespiToken(settings);
        if (!flespiToken) {
            return res.status(400).json({
                error: 'Cole primeiro o seu Token permanente do Flespi no campo "Token Flespi" para sincronizar os 6 rastreadores.'
            });
        }

        const vehicles = await fAll('SELECT * FROM fleet_vehicles WHERE active = 1 ORDER BY code ASC');
        const results = [];
        let syncedCount = 0;
        for (const v of vehicles) {
            if (!v.tracker_imei) {
                results.push({ plate: v.plate, ok: false, reason: 'Sem IMEI cadastrado' });
                continue;
            }
            const devId = await ensureFlespiDeviceForVehicle(v, flespiToken);
            syncedCount++;
            results.push({ plate: v.plate, name: v.name, imei: v.tracker_imei, ok: true, flespi_device_id: devId });
        }

        res.json({
            success: true,
            syncedCount,
            results,
            settings: sanitizeSettingsForClient(await getSettingsMap()),
            message: `✅ ${syncedCount} rastreador(es) Teltonika vinculados com sucesso no Flespi Devices!`
        });
    }));

    // 3D. Diagnóstico ao Vivo da Antena Flespi (Channels, Logs TCP, Devices e Auto-Reativação de Stream)
    router.get('/flespi/status', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const settings = await getSettingsMap();
        const flespiToken = resolveFlespiToken(settings);
        if (!flespiToken) {
            return res.status(400).json({ error: 'Token Flespi não configurado.' });
        }
        const headers = {
            Authorization: `FlespiToken ${flespiToken}`,
            'Content-Type': 'application/json'
        };

        const [chResp, devResp, strResp, chLogResp] = await Promise.all([
            fetch('https://flespi.io/gw/channels/all?fields=id,name,protocol_name,uri,blocked,connections_count', { headers, signal: AbortSignal.timeout(6000) }).catch(() => null),
            fetch('https://flespi.io/gw/devices/all?fields=id,name,configuration,connected,blocked,telemetry', { headers, signal: AbortSignal.timeout(6000) }).catch(() => null),
            fetch('https://flespi.io/gw/streams/all?fields=id,name,enabled,blocked,configuration,queue_size', { headers, signal: AbortSignal.timeout(6000) }).catch(() => null),
            fetch('https://flespi.io/gw/channels/all/logs?count=25', { headers, signal: AbortSignal.timeout(6000) }).catch(() => null)
        ]);

        const channels = chResp && chResp.ok ? ((await chResp.json().catch(() => ({}))).result || []) : [];
        const devices = devResp && devResp.ok ? ((await devResp.json().catch(() => ({}))).result || []) : [];
        const streams = strResp && strResp.ok ? ((await strResp.json().catch(() => ({}))).result || []) : [];
        const recentChannelLogs = chLogResp && chLogResp.ok ? ((await chLogResp.json().catch(() => ({}))).result || []) : [];

        let deviceInspection = null;
        const inspectDevId = req.query.device_id ? String(req.query.device_id).replace(/\D/g, '') : '';
        if (inspectDevId) {
            const msgDataParam = encodeURIComponent(JSON.stringify({ count: 25, reverse: true }));
            const logDataParam = encodeURIComponent(JSON.stringify({ count: 40, reverse: true }));
            const [qResp, rResp, mResp, lResp] = await Promise.all([
                fetch(`https://flespi.io/gw/devices/${inspectDevId}/commands-queue/all`, { headers, signal: AbortSignal.timeout(6000) }).catch(() => null),
                fetch(`https://flespi.io/gw/devices/${inspectDevId}/commands-result`, { headers, signal: AbortSignal.timeout(6000) }).catch(() => null),
                fetch(`https://flespi.io/gw/devices/${inspectDevId}/messages?data=${msgDataParam}`, { headers, signal: AbortSignal.timeout(6000) }).catch(() => null),
                fetch(`https://flespi.io/gw/devices/${inspectDevId}/logs?data=${logDataParam}`, { headers, signal: AbortSignal.timeout(6000) }).catch(() => null)
            ]);
            deviceInspection = {
                device_id: Number(inspectDevId),
                commandsQueue: qResp && qResp.ok ? ((await qResp.json().catch(() => ({}))).result || []) : [],
                commandsResult: rResp && rResp.ok ? ((await rResp.json().catch(() => ({}))).result || []) : [],
                recentMessages: mResp && mResp.ok ? ((await mResp.json().catch(() => ({}))).result || []) : [],
                recentLogs: lResp && lResp.ok ? ((await lResp.json().catch(() => ({}))).result || []) : []
            };
        }

        // Se algum Stream apontado p/ nosso webhook estiver desabilitado, reabilitar automaticamente se heal=1
        const healedStreams = [];
        if (req.query.heal === '1') {
            for (const s of streams) {
                const uri = s.configuration && s.configuration.uri ? String(s.configuration.uri) : '';
                if (uri.includes('/api/fleet/webhook/telemetry/') && s.enabled === false) {
                    const hResp = await fetch(`https://flespi.io/gw/streams/${s.id}`, {
                        method: 'PUT',
                        headers,
                        body: JSON.stringify({ enabled: true }),
                        signal: AbortSignal.timeout(5000)
                    }).catch(() => null);
                    if (hResp && hResp.ok) {
                        s.enabled = true;
                        healedStreams.push(s.id);
                    }
                }
            }
        }

        res.json({
            success: true,
            channels,
            devices,
            streams,
            healedStreams,
            recentChannelLogs,
            deviceInspection
        });
    }));

    // 3E. Envio de comando técnico GPRS Codec 12 ao rastreador Teltonika via Flespi (getdigout / getparam / setparam)
    router.post('/vehicles/:id/tracker-command', authenticateFleet, requireMasterFleetAdmin, asyncSafe(async (req, res) => {
        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ? AND active = 1', [req.params.id]);
        if (!veh) return res.status(404).json({ error: 'Veículo não encontrado.' });
        if (!veh.tracker_imei) return res.status(400).json({ error: 'Veículo sem IMEI cadastrado.' });

        const cmdText = String((req.body && req.body.text) || '').trim();
        if (!cmdText) return res.status(400).json({ error: 'Informe o texto do comando Teltonika (ex: getdigout, setparam 50170:1).' });

        const settings = await getSettingsMap();
        const flespiToken = resolveFlespiToken(settings);
        if (!flespiToken) return res.status(400).json({ error: 'Token Flespi não configurado.' });

        const devId = await ensureFlespiDeviceForVehicle(veh, flespiToken);
        const headers = {
            Authorization: `FlespiToken ${flespiToken}`,
            'Content-Type': 'application/json'
        };

        if (req.body && req.body.clear_queue) {
            await fetch(`https://flespi.io/gw/devices/${devId}/commands-queue/all`, {
                method: 'DELETE',
                headers,
                signal: AbortSignal.timeout(5000)
            }).catch(() => {});
        }

        const useSync = Boolean(req.body && req.body.sync);
        const endpoint = useSync
            ? `https://flespi.io/gw/devices/${devId}/commands`
            : `https://flespi.io/gw/devices/${devId}/commands-queue`;

        const cResp = await fetch(endpoint, {
            method: 'POST',
            headers,
            body: JSON.stringify([
                Object.assign(
                    {
                        name: 'custom',
                        properties: { text: cmdText }
                    },
                    useSync ? { timeout: 10 } : { ttl: Number(req.body && req.body.ttl) || 86400 }
                )
            ]),
            signal: AbortSignal.timeout(useSync ? 12000 : 6000)
        });
        const cJson = await cResp.json().catch(() => ({}));
        res.status(cResp.ok ? 200 : 400).json({
            success: cResp.ok,
            plate: veh.plate,
            flespi_device_id: devId,
            command: cmdText,
            mode: useSync ? 'sync' : 'queued',
            flespi: cJson
        });
    }));

    // 4. CHECK-IN DE RETIRADA DO VEÍCULO (Motorista saindo com o carro)
    const checkoutFields = fleetUpload.fields([
        { name: 'photo_panel', maxCount: 1 },
        { name: 'photo_front', maxCount: 1 },
        { name: 'photo_rear', maxCount: 1 },
        { name: 'photo_interior', maxCount: 1 }
    ]);

    router.post('/trips/checkout', authenticateFleet, checkoutFields, asyncSafe(async (req, res) => {
        const disk = checkDiskSafetyBreaker();
        if (disk.breakerTripped) {
            cleanupUploadedFiles(req.files);
            return res.status(507).json({
                error: 'Disjuntor de proteção ativo: O disco do servidor atingiu a margem de segurança do MRP (< 200 MB livres). Avise a diretoria para liberar espaço.'
            });
        }

        const {
            vehicle_id, driver_real_name, purpose_type, destination, os_number, project_code,
            start_km, start_fuel_level, start_cleanliness, start_checklist_json,
            start_damage_reported, start_damage_notes, lat, lng, takeover_forgotten
        } = req.body;

        const parsedLat = lat && !isNaN(parseFloat(lat)) ? parseFloat(lat) : null;
        const parsedLng = lng && !isNaN(parseFloat(lng)) ? parseFloat(lng) : null;
        const wantsTakeover = takeover_forgotten === '1' || takeover_forgotten === 1 || takeover_forgotten === true || takeover_forgotten === 'true';

        const veh = await fGet(
            `SELECT v.*,
                    t.checkout_at AS active_checkout_at,
                    t.yard_parked_since_at AS active_yard_parked_since_at,
                    t.gps_yard_arrival_at AS active_gps_yard_arrival_at,
                    t.forgotten_checkin_at AS active_forgotten_checkin_at
             FROM fleet_vehicles v
             LEFT JOIN fleet_trips t ON v.current_trip_id = t.id
             WHERE v.id = ? AND v.active = 1`,
            [vehicle_id]
        );
        if (!veh) {
            cleanupUploadedFiles(req.files);
            return res.status(404).json({ error: 'Veículo não encontrado.' });
        }
        if (veh.status === 'MANUTENCAO') {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: `Este veículo (${veh.plate}) está bloqueado em Manutenção.` });
        }

        let prevForgottenTrip = null;
        if (veh.current_trip_id || veh.status === 'EM_USO' || veh.status === 'PERNOITE_CASA') {
            if (!wantsTakeover) {
                cleanupUploadedFiles(req.files);
                return res.status(409).json({
                    error: `Este veículo já consta em posse de ${veh.current_driver_name || veh.current_driver_username}. Se o veículo já estiver estacionado no pátio da Tecfag, use a opção "Passagem de Bastão (Assumir no Pátio)".`
                });
            }
            const settingsForTakeover = await getSettingsMap();
            const tkEval = evaluateVehicleTakeoverEligibility(veh, settingsForTakeover, parsedLat, parsedLng);
            if (!tkEval.eligible) {
                cleanupUploadedFiles(req.files);
                return res.status(409).json({
                    error: tkEval.reason || `Não foi possível assumir o veículo automaticamente: ${veh.current_driver_name || 'o condutor anterior'} ainda consta em viagem ativa.`
                });
            }
            if (veh.current_trip_id) {
                prevForgottenTrip = await fGet('SELECT * FROM fleet_trips WHERE id = ? AND status != ?', [veh.current_trip_id, 'CLOSED']);
            }
        }

        const kmNum = parseInt(start_km);
        if (isNaN(kmNum) || kmNum < 0) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: 'Informe o KM atual válido do painel.' });
        }
        if (veh.current_km > 0 && kmNum < veh.current_km) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({
                error: `O KM informado (${kmNum.toLocaleString('pt-BR')} km) é menor que o último KM registrado deste veículo (${veh.current_km.toLocaleString('pt-BR')} km). Confira o painel.`
            });
        }

        // Auditoria 4G na Retirada: barra erro grosseiro de dígito extra (ex: zero a mais) ou salto incompatível com o carro parado no pátio
        if (veh.current_km > 0 && !prevForgottenTrip) {
            const checkoutJumpKm = kmNum - veh.current_km;
            if (checkoutJumpKm > 5000) {
                cleanupUploadedFiles(req.files);
                return res.status(400).json({
                    error: `⚠️ Possível dígito a mais no KM Inicial! Você digitou ${kmNum.toLocaleString('pt-BR')} km, mas o último registro deste carro era ${veh.current_km.toLocaleString('pt-BR')} km (+${checkoutJumpKm.toLocaleString('pt-BR')} km). Confira os números no painel.`
                });
            }
            const lastClosed = await fGet(
                `SELECT checkin_at, distance_km, gps_distance_km FROM fleet_trips
                 WHERE vehicle_id = ? AND status = 'CLOSED' AND checkin_at IS NOT NULL
                 ORDER BY id DESC LIMIT 1`,
                [veh.id]
            );
            const untrackedGps = lastClosed
                ? await computeGpsPolylineDistance(veh.id, lastClosed.checkin_at, new Date().toISOString(), null)
                : { gpsKm: 0, pointsCount: 0 };
            const prevShortfall = (lastClosed && lastClosed.gps_distance_km > (lastClosed.distance_km || 0))
                ? Math.max(0, lastClosed.gps_distance_km - (lastClosed.distance_km || 0))
                : 0;
            const allowedJump = Math.max(25, Math.round((untrackedGps.gpsKm + prevShortfall) * 1.35) + 12);
            const confirmedCheckoutDiv = String(req.body.confirm_km_divergence || '') === '1';
            if (checkoutJumpKm > allowedJump && !confirmedCheckoutDiv) {
                cleanupUploadedFiles(req.files);
                const expStart = veh.current_km + Math.round(untrackedGps.gpsKm);
                return res.status(422).json({
                    code: 'KM_DIVERGENCE_4G',
                    error: `⚠️ Atenção ao KM Inicial! Você digitou ${kmNum.toLocaleString('pt-BR')} km (+${checkoutJumpKm.toLocaleString('pt-BR')} km acima do último fechamento de ${veh.current_km.toLocaleString('pt-BR')} km), mas o rastreador 4G registrou apenas ${untrackedGps.gpsKm.toFixed(1).replace('.', ',')} km desde a última entrega. Confira se não digitou um número errado!`,
                    kmAudit: {
                        mode: 'CHECKOUT',
                        isDivergent: true,
                        startKm: veh.current_km,
                        typedEndKm: kmNum,
                        typedDistKm: checkoutJumpKm,
                        gpsKm: untrackedGps.gpsKm,
                        expectedEndKm: expStart
                    }
                });
            }
        }
        if (!destination || !String(destination).trim()) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: 'Informe o cliente e cidade / destino da viagem.' });
        }
        const osCheck = normalizeAndValidateOsNumber(os_number, purpose_type);
        if (osCheck.error) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: osCheck.error });
        }

        const uname = String(req.user.username || '').toLowerCase().trim();
        const drv = req.fleetDriver || null;

        if (drv) {
            if (drv.active === 0) {
                cleanupUploadedFiles(req.files);
                return res.status(403).json({ error: '⛔ Condutor bloqueado para retirada de veículos. Procure a gestão.' });
            }
            const cnhEval = computeCnhStatus(drv.cnh_expiry_date);
            if (cnhEval.status === 'EXPIRED') {
                cleanupUploadedFiles(req.files);
                const fmtExp = drv.cnh_expiry_date.split('-').reverse().join('/');
                await fRun(
                    `INSERT INTO fleet_alerts (vehicle_id, plate, alert_type, severity, title, description, driver_name, created_at)
                     VALUES (?, ?, 'CNH_EXPIRED', 'CRITICAL', ?, ?, ?, ?)`,
                    [
                        veh.id, veh.plate,
                        `Tentativa de retirada com CNH VENCIDA (${drv.full_name})`,
                        `${drv.full_name} tentou retirar ${veh.name} (${veh.plate}), mas sua CNH nº ${drv.cnh_number} venceu em ${fmtExp}. Retirada bloqueada!`,
                        drv.full_name, new Date().toISOString()
                    ]
                );
                return res.status(403).json({
                    error: `⛔ Retirada bloqueada: Sua CNH (${drv.cnh_number}) está vencida desde ${fmtExp}. Envie a CNH renovada para o RH/Diretoria.`
                });
            }
        }

        let finalDriverName = drv ? drv.full_name : (driver_real_name || '').trim();
        if (!finalDriverName) {
            if (GENERIC_SHARED_LOGINS.has(uname)) {
                cleanupUploadedFiles(req.files);
                return res.status(400).json({ error: 'Como este login é compartilhado pelo setor, digite seu nome completo para identificar o motorista.' });
            }
            finalDriverName = getFriendlyUserName(req.user.username);
        } else if (!drv && GENERIC_SHARED_LOGINS.has(uname)) {
            finalDriverName = `${finalDriverName} (${uname})`;
        }

        const now = new Date().toISOString();
        const slotLabels = {
            photo_panel: 'Painel / KM e Combustível',
            photo_front: 'Frente + Lateral Esquerda',
            photo_rear: 'Traseira + Lateral Direita',
            photo_interior: 'Interior / Detalhe'
        };
        const photos = [];
        if (req.files) {
            for (const [slot, label] of Object.entries(slotLabels)) {
                if (req.files[slot] && req.files[slot][0]) {
                    photos.push({
                        slot,
                        label,
                        url: `/uploads_frota/${req.files[slot][0].filename}`,
                        timestamp: now
                    });
                }
            }
        }

        if (photos.length < 2) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: 'Tire pelo menos a foto do Painel (KM) e externas do veículo para registrar a retirada.' });
        }

        const hasDamage = (start_damage_reported === '1' || start_damage_reported === 'true' || start_damage_reported === true) ? 1 : 0;
        const fuelLvl = start_fuel_level !== undefined ? parseInt(start_fuel_level) : veh.current_fuel_level;

        // Camada 3: Se for Passagem de Bastão no pátio, encerrar automaticamente a viagem esquecida do motorista anterior
        // usando o KM atual do painel + fotos tiradas pelo novo colega + horário real do GPS no pátio!
        let handoverSuffix = '';
        if (prevForgottenTrip) {
            const prevEndKm = Math.max(kmNum, prevForgottenTrip.start_km || 0);
            const prevDistKm = Math.max(0, prevEndKm - (prevForgottenTrip.start_km || 0));
            const prevEffectiveCheckin = prevForgottenTrip.gps_yard_arrival_at || prevForgottenTrip.yard_parked_since_at || now;
            const handoverTag = `[⚠️ DEVOLUÇÃO SEM QR CODE (ESQUECIMENTO): Encerrada automaticamente na Passagem de Bastão ao próximo condutor (${finalDriverName}) no pátio c/ KM ${prevEndKm.toLocaleString('pt-BR')}]`;
            const mergedPrevNotes = prevForgottenTrip.manager_notes ? `${prevForgottenTrip.manager_notes} | ${handoverTag}` : handoverTag;

            await fRun(
                `UPDATE fleet_trips SET
                    status = 'CLOSED',
                    checkin_at = ?,
                    end_km = ?,
                    distance_km = ?,
                    end_fuel_level = ?,
                    end_photos_json = COALESCE(end_photos_json, ?),
                    end_lat = COALESCE(end_lat, ?),
                    end_lng = COALESCE(end_lng, ?),
                    manager_notes = ?,
                    closed_by_manager = ?
                 WHERE id = ?`,
                [
                    prevEffectiveCheckin,
                    prevEndKm,
                    prevDistKm,
                    isNaN(fuelLvl) ? 100 : fuelLvl,
                    JSON.stringify(photos),
                    parsedLat,
                    parsedLng,
                    mergedPrevNotes,
                    `PASSAGEM_BASTAO:${finalDriverName}`,
                    prevForgottenTrip.id
                ]
            );

            await fRun(
                `UPDATE fleet_alerts SET resolved = 1, resolved_by = ?, resolved_at = ?
                 WHERE trip_id = ? AND alert_type = 'FORGOTTEN_YARD_CHECKIN' AND resolved = 0`,
                [`PASSAGEM_BASTAO:${finalDriverName}`, now, prevForgottenTrip.id]
            );

            await fRun(
                `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                 VALUES (?, ?, ?, 'FORGOTTEN_CHECKIN_HANDOVER', 'WARNING', ?, ?, ?, ?)`,
                [
                    veh.id,
                    prevForgottenTrip.id,
                    veh.plate,
                    `⚠️ Esquecimento de QR Code na Entrega (${veh.plate}) — ${prevForgottenTrip.driver_name}`,
                    `${prevForgottenTrip.driver_name} deixou ${veh.name} (${veh.plate}) no pátio sem fazer o Check-in no QR Code. A viagem dele foi encerrada automaticamente na retirada seguinte por ${finalDriverName} (KM painel: ${prevEndKm.toLocaleString('pt-BR')} km, ${prevDistKm.toLocaleString('pt-BR')} km rodados).`,
                    prevForgottenTrip.driver_name,
                    now
                ]
            );

            const prevAdv = await fGet('SELECT id FROM fleet_travel_advances WHERE trip_id = ? LIMIT 1', [prevForgottenTrip.id]);
            if (prevAdv) {
                await recomputeTravelAdvanceAudit(prevAdv.id).catch(() => {});
            }
            handoverSuffix = ` (Viagem anterior de ${prevForgottenTrip.driver_name} encerrada por Passagem de Bastão).`;
        }

        const insertRes = await fRun(
            `INSERT INTO fleet_trips (
                vehicle_id, plate, vehicle_name, driver_username, driver_name, driver_role,
                driver_cpf, driver_cnh,
                purpose_type, destination, os_number, project_code, status,
                checkout_at, start_km, start_fuel_level, start_cleanliness, start_checklist_json,
                start_damage_reported, start_damage_notes, start_photos_json, start_lat, start_lng,
                has_damage
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                veh.id, veh.plate, veh.name, req.user.username, finalDriverName, req.user.role,
                drv ? drv.cpf : null, drv ? drv.cnh_number : null,
                purpose_type || 'VISITA_COMERCIAL', String(destination).trim(), osCheck.osNumber, project_code ? String(project_code).trim() : null,
                now, kmNum, isNaN(fuelLvl) ? 100 : fuelLvl, start_cleanliness || 'LIMPO', start_checklist_json || '{}',
                hasDamage, start_damage_notes ? String(start_damage_notes).trim() : null, JSON.stringify(photos), parsedLat, parsedLng,
                hasDamage
            ]
        );

        const tripId = insertRes.lastID;

        await fRun(
            `UPDATE fleet_vehicles SET
                status = 'EM_USO',
                current_trip_id = ?,
                current_driver_username = ?,
                current_driver_name = ?,
                current_km = ?,
                current_fuel_level = ?,
                last_lat = CASE WHEN tracker_imei IS NOT NULL AND last_lat IS NOT NULL THEN last_lat ELSE COALESCE(?, last_lat) END,
                last_lng = CASE WHEN tracker_imei IS NOT NULL AND last_lng IS NOT NULL THEN last_lng ELSE COALESCE(?, last_lng) END,
                updated_at = ?
             WHERE id = ?`,
            [tripId, req.user.username, finalDriverName, kmNum, isNaN(fuelLvl) ? 100 : fuelLvl, parsedLat, parsedLng, now, veh.id]
        );

        if (parsedLat !== null && parsedLng !== null) {
            await fRun(
                `INSERT INTO fleet_telemetry_points (vehicle_id, trip_id, recorded_at, lat, lng, speed_kmh, ignition, source, event_type)
                 VALUES (?, ?, ?, ?, ?, 0, 1, 'CHECKIN_MOBILE', 'RETIRADA_PATIO')`,
                [veh.id, tripId, now, parsedLat, parsedLng]
            );
        }

        if (hasDamage) {
            await fRun(
                `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                 VALUES (?, ?, ?, 'NEW_DAMAGE', 'WARNING', ?, ?, ?, ?)`,
                [
                    veh.id, tripId, veh.plate,
                    `Avaria prévia apontada na retirada (${veh.plate})`,
                    `${finalDriverName} apontou avaria ao retirar ${veh.name}: "${start_damage_notes || 'Ver fotos de retirada'}". Fotos protegidas permanentemente.`,
                    finalDriverName, now
                ]
            );
        }

        // Integração com Reservas: Baixar reserva aprovada do próprio motorista ou avisar gestão se outro condutor pegou p/ corrida rápida
        const in8hIso = new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString();
        const activeOrNearRes = await fAll(
            `SELECT * FROM fleet_reservations
             WHERE vehicle_id = ? AND status = 'APPROVED' AND start_at <= ? AND end_at >= ?
             ORDER BY start_at ASC`,
            [veh.id, in8hIso, now]
        );
        const ownRes = activeOrNearRes.find(r =>
            (drv && r.driver_id === drv.id) ||
            String(r.driver_username || '').toLowerCase() === uname ||
            String(r.driver_name || '').toUpperCase() === finalDriverName.toUpperCase()
        );
        if (ownRes) {
            await fRun(
                `UPDATE fleet_reservations SET status = 'FULFILLED', fulfilled_trip_id = ?, updated_at = ? WHERE id = ?`,
                [tripId, now, ownRes.id]
            );
            if (ownRes.advance_id) {
                await fRun(
                    `UPDATE fleet_travel_advances SET trip_id = ?, actual_checkout_at = ?, updated_at = ? WHERE id = ?`,
                    [tripId, now, now, ownRes.advance_id]
                );
                await fRun(
                    `UPDATE fleet_trips SET advance_id = ?, dest_city = COALESCE(dest_city, ?) WHERE id = ?`,
                    [ownRes.advance_id, ownRes.dest_city || null, tripId]
                );
            }
        } else {
            // Caso exista adiantamento aprovado p/ este motorista e veículo na janela de hoje sem vínculo ainda
            const looseAdv = await fGet(
                `SELECT id, dest_city FROM fleet_travel_advances
                 WHERE vehicle_id = ? AND trip_id IS NULL
                   AND status IN ('PENDING_FINANCE', 'DISBURSED')
                   AND LOWER(driver_username) = ?
                   AND start_at <= ? AND end_at >= ?
                 ORDER BY id DESC LIMIT 1`,
                [veh.id, uname, in8hIso, new Date(Date.now() - 12 * 3600 * 1000).toISOString()]
            );
            if (looseAdv) {
                await fRun(`UPDATE fleet_travel_advances SET trip_id = ?, actual_checkout_at = ?, updated_at = ? WHERE id = ?`, [tripId, now, now, looseAdv.id]);
                await fRun(`UPDATE fleet_trips SET advance_id = ?, dest_city = ? WHERE id = ?`, [looseAdv.id, looseAdv.dest_city, tripId]);
            }
            if (activeOrNearRes.length > 0) {
                const otherRes = activeOrNearRes[0];
                await fRun(
                    `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                     VALUES (?, ?, ?, 'RESERVA_CORRIDA_RAPIDA', 'WARNING', ?, ?, ?, ?)`,
                    [
                        veh.id, tripId, veh.plate,
                        `Veículo reservado retirado p/ corrida rápida (${veh.plate})`,
                        `${finalDriverName} retirou ${veh.name} (${veh.plate}) p/ "${String(destination).trim()}" ciente da reserva aprovada de ${otherRes.driver_name} (${formatIsoBr(otherRes.start_at)} até ${formatIsoBr(otherRes.end_at)}).`,
                        finalDriverName, now
                    ]
                );
            }
        }

        let immobInfo = null;
        let immobSuffix = '';
        if (Number(veh.immobilizer_enabled) === 1) {
            immobInfo = await sendVehicleImmobilizerCommand(veh, false, `QR_CHECKIN:${finalDriverName}`);
            immobSuffix = immobInfo && immobInfo.queued
                ? ' 🔓 Partida liberada!'
                : ' 🔓 Partida liberada no sistema!';
        }

        res.json({
            success: true,
            trip_id: tripId,
            immobilizer: immobInfo,
            handover_closed_previous: Boolean(prevForgottenTrip),
            message: `Boa viagem! ${veh.name} (${veh.plate}) vinculado a ${finalDriverName}.${immobSuffix}${handoverSuffix}`
        });
    }));

    // 4B. Resumo em tempo real da quilometragem medida pelo Rastreador 4G na viagem ativa (para validação ao vivo no celular)
    router.get('/trips/:id/gps-km-summary', authenticateFleet, asyncSafe(async (req, res) => {
        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip) return res.status(404).json({ error: 'Viagem não encontrada.' });
        const nowIso = trip.checkin_at || new Date().toISOString();
        const gTotal = await computeGpsPolylineDistance(trip.vehicle_id, trip.checkout_at, nowIso, trip.id);
        const evalSample = evaluateKmDivergenceAgainst4G({
            startKm: trip.start_km,
            typedEndKm: trip.start_km + Math.round(gTotal.gpsKm),
            gpsKm: gTotal.gpsKm,
            pointsCount: gTotal.pointsCount
        });
        res.json({
            success: true,
            trip_id: trip.id,
            vehicle_id: trip.vehicle_id,
            start_km: trip.start_km,
            overnight_km: trip.overnight_km || null,
            gps_distance_km: gTotal.gpsKm,
            points_count: gTotal.pointsCount,
            has_4g_data: evalSample.has4gData,
            tolerance_km: evalSample.toleranceKm,
            expected_end_km: evalSample.expectedEndKm
        });
    }));

    // 5. PERNOITE EM CASA (Chegada tarde da noite: foto do painel aceso + KM noturno + pino GPS)
    router.post('/trips/:id/overnight', authenticateFleet, fleetUpload.single('photo_overnight_panel'), asyncSafe(async (req, res) => {
        const disk = checkDiskSafetyBreaker();
        if (disk.breakerTripped) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(507).json({ error: 'Disjuntor de disco ativo (< 200 MB livres).' });
        }

        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip || trip.status !== 'OPEN') {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(400).json({ error: 'Viagem não encontrada ou não está aberta para pernoite.' });
        }
        if (trip.driver_username !== req.user.username && !isFleetManagerUser(req.user)) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(403).json({ error: 'Apenas o motorista responsável pela retirada ou um gestor pode registrar o pernoite.' });
        }

        const { overnight_km, overnight_fuel_level, overnight_notes, lat, lng, confirm_km_divergence, km_divergence_reason } = req.body;
        const kmNum = parseInt(overnight_km);
        if (isNaN(kmNum) || kmNum < trip.start_km) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(400).json({
                error: `O KM de parada em pernoite (${overnight_km}) não pode ser menor que o KM de saída (${trip.start_km.toLocaleString('pt-BR')} km).`
            });
        }
        if (!req.file) {
            return res.status(400).json({ error: 'Tire uma foto do painel aceso mostrando o KM atual ao estacionar em casa.' });
        }

        const now = new Date().toISOString();
        const ovGps = await computeGpsPolylineDistance(trip.vehicle_id, trip.checkout_at, now, trip.id);
        const ovEval = evaluateKmDivergenceAgainst4G({
            startKm: trip.start_km,
            typedEndKm: kmNum,
            gpsKm: ovGps.gpsKm,
            pointsCount: ovGps.pointsCount
        });
        if (ovEval.typedDistKm > 5000) {
            cleanupUploadedFiles([req.file]);
            return res.status(400).json({
                error: `⚠️ Possível dígito a mais! Você digitou ${kmNum.toLocaleString('pt-BR')} km (+${ovEval.typedDistKm.toLocaleString('pt-BR')} km). Confira os números no painel.`
            });
        }
        const ovConfirmed = String(confirm_km_divergence || '') === '1';
        const ovReasonClean = String(km_divergence_reason || '').trim();
        if (ovEval.isDivergent && (!ovConfirmed || ovReasonClean.length < 4)) {
            cleanupUploadedFiles([req.file]);
            return res.status(422).json({
                code: 'KM_DIVERGENCE_4G',
                error: `⚠️ Quilometragem de Pernoite divergente do Rastreador 4G! Você digitou ${kmNum.toLocaleString('pt-BR')} km (+${ovEval.typedDistKm.toLocaleString('pt-BR')} km), mas o rastreador 4G mediu ${ovEval.gpsKm.toFixed(1).replace('.', ',')} km reais percorridos (painel esperado próximo de ${ovEval.expectedEndKm.toLocaleString('pt-BR')} km). Confira o odômetro no painel e corrija o KM!`,
                kmAudit: Object.assign({ mode: 'OVERNIGHT' }, ovEval)
            });
        }
        const photoUrl = `/uploads_frota/${req.file.filename}`;
        const parsedLat = lat && !isNaN(parseFloat(lat)) ? parseFloat(lat) : null;
        const parsedLng = lng && !isNaN(parseFloat(lng)) ? parseFloat(lng) : null;
        const fuelLvl = overnight_fuel_level !== undefined ? parseInt(overnight_fuel_level) : trip.start_fuel_level;

        await fRun(
            `UPDATE fleet_trips SET
                status = 'OVERNIGHT_HOME',
                overnight_at = ?,
                overnight_km = ?,
                overnight_fuel_level = ?,
                overnight_notes = ?,
                overnight_photo_url = ?,
                overnight_lat = ?,
                overnight_lng = ?
             WHERE id = ?`,
            [now, kmNum, isNaN(fuelLvl) ? trip.start_fuel_level : fuelLvl, overnight_notes || 'Chegada tarde - pernoite na residência', photoUrl, parsedLat, parsedLng, trip.id]
        );

        await fRun(
            `UPDATE fleet_vehicles SET
                status = 'PERNOITE_CASA',
                current_km = ?,
                current_fuel_level = ?,
                last_lat = CASE WHEN tracker_imei IS NOT NULL AND last_lat IS NOT NULL THEN last_lat ELSE COALESCE(?, last_lat) END,
                last_lng = CASE WHEN tracker_imei IS NOT NULL AND last_lng IS NOT NULL THEN last_lng ELSE COALESCE(?, last_lng) END,
                updated_at = ?
             WHERE id = ?`,
            [kmNum, isNaN(fuelLvl) ? trip.start_fuel_level : fuelLvl, parsedLat, parsedLng, now, trip.vehicle_id]
        );

        if (parsedLat !== null && parsedLng !== null) {
            await fRun(
                `INSERT INTO fleet_telemetry_points (vehicle_id, trip_id, recorded_at, lat, lng, speed_kmh, ignition, source, event_type)
                 VALUES (?, ?, ?, ?, ?, 0, 0, 'OVERNIGHT_MOBILE', 'PERNOITE_CASA')`,
                [trip.vehicle_id, trip.id, now, parsedLat, parsedLng]
            );
        }

        res.json({
            success: true,
            message: `Pernoite registrado com sucesso (${kmNum.toLocaleString('pt-BR')} km). Amanhã ao chegar no pátio da Tecfag, conclua a devolução com as fotos externas no claro.`
        });
    }));

    // 6. CHECK-OUT DE DEVOLUÇÃO NO PÁTIO TECFAG (Motorista entregando o carro)
    const checkinFields = fleetUpload.fields([
        { name: 'photo_panel', maxCount: 1 },
        { name: 'photo_front', maxCount: 1 },
        { name: 'photo_rear', maxCount: 1 },
        { name: 'photo_interior', maxCount: 1 }
    ]);

    router.post('/trips/:id/checkin', authenticateFleet, checkinFields, asyncSafe(async (req, res) => {
        const disk = checkDiskSafetyBreaker();
        if (disk.breakerTripped) {
            cleanupUploadedFiles(req.files);
            return res.status(507).json({
                error: 'Disjuntor de proteção ativo (< 200 MB livres no servidor). Avise a diretoria.'
            });
        }

        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip || trip.status === 'CLOSED') {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: 'Esta viagem já foi encerrada ou não existe.' });
        }
        if (trip.driver_username !== req.user.username && !isFleetManagerUser(req.user)) {
            cleanupUploadedFiles(req.files);
            return res.status(403).json({ error: `Apenas ${trip.driver_name} (ou a gestão) pode encerrar esta devolução.` });
        }

        const {
            end_km, end_fuel_level, end_cleanliness,
            end_damage_reported, end_damage_notes, lat, lng,
            confirm_km_divergence, km_divergence_reason
        } = req.body;

        const kmNum = parseInt(end_km);
        const minAllowedKm = trip.overnight_km ? Math.max(trip.start_km, trip.overnight_km) : trip.start_km;
        if (isNaN(kmNum) || kmNum < minAllowedKm) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({
                error: `O KM de entrega (${end_km}) não pode ser menor que o KM anterior registrado (${minAllowedKm.toLocaleString('pt-BR')} km).`
            });
        }

        const now = new Date().toISOString();
        const gpsAudit = await computeGpsPolylineDistance(trip.vehicle_id, trip.checkout_at, now, trip.id);
        const kmEval = evaluateKmDivergenceAgainst4G({
            startKm: trip.start_km,
            typedEndKm: kmNum,
            gpsKm: gpsAudit.gpsKm,
            pointsCount: gpsAudit.pointsCount
        });
        if (kmEval.typedDistKm > 5000) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({
                error: `⚠️ Possível dígito a mais no KM Final! Você digitou ${kmNum.toLocaleString('pt-BR')} km (+${kmEval.typedDistKm.toLocaleString('pt-BR')} km). Confira os números no painel do veículo.`
            });
        }
        const confirmedDiv = String(confirm_km_divergence || '') === '1';
        const divReasonClean = String(km_divergence_reason || '').trim();
        if (kmEval.isDivergent && (!confirmedDiv || divReasonClean.length < 4)) {
            cleanupUploadedFiles(req.files);
            return res.status(422).json({
                code: 'KM_DIVERGENCE_4G',
                error: `⚠️ Quilometragem Final divergente do Trajeto Real 4G! Você digitou ${kmNum.toLocaleString('pt-BR')} km (+${kmEval.typedDistKm.toLocaleString('pt-BR')} km rodado), mas o rastreador 4G registrou ${kmEval.gpsKm.toFixed(1).replace('.', ',')} km reais percorridos nesta viagem (o painel deveria estar próximo de ${kmEval.expectedEndKm.toLocaleString('pt-BR')} km). Confira o odômetro no painel e corrija o KM Final!`,
                kmAudit: Object.assign({ mode: 'CHECKIN' }, kmEval)
            });
        }
        const slotLabels = {
            photo_panel: 'Painel na Entrega / KM Final',
            photo_front: 'Frente + Lateral Esq. (Entrega)',
            photo_rear: 'Traseira + Lateral Dir. (Entrega)',
            photo_interior: 'Interior / Caçamba (Entrega)'
        };
        const photos = [];
        if (req.files) {
            for (const [slot, label] of Object.entries(slotLabels)) {
                if (req.files[slot] && req.files[slot][0]) {
                    photos.push({
                        slot,
                        label,
                        url: `/uploads_frota/${req.files[slot][0].filename}`,
                        timestamp: now
                    });
                }
            }
        }

        if (photos.length < 2) {
            cleanupUploadedFiles(req.files);
            return res.status(400).json({ error: 'Tire pelo menos a foto do Painel (KM final) e externas na devolução.' });
        }

        const endDamage = (end_damage_reported === '1' || end_damage_reported === 'true' || end_damage_reported === true) ? 1 : 0;
        const totalHasDamage = (trip.has_damage === 1 || endDamage === 1) ? 1 : 0;
        const distanceKm = kmNum - trip.start_km;
        const overnightToYardKm = trip.overnight_km ? (kmNum - trip.overnight_km) : null;
        const parsedLat = lat && !isNaN(parseFloat(lat)) ? parseFloat(lat) : null;
        const parsedLng = lng && !isNaN(parseFloat(lng)) ? parseFloat(lng) : null;
        const fuelLvl = end_fuel_level !== undefined ? parseInt(end_fuel_level) : 50;

        await fRun(
            `UPDATE fleet_trips SET
                status = 'CLOSED',
                checkin_at = ?,
                end_km = ?,
                distance_km = ?,
                gps_distance_km = ?,
                km_divergence_reason = ?,
                overnight_to_yard_km = ?,
                end_fuel_level = ?,
                end_cleanliness = ?,
                end_damage_reported = ?,
                end_damage_notes = ?,
                end_photos_json = ?,
                end_lat = ?,
                end_lng = ?,
                has_damage = ?
             WHERE id = ?`,
            [
                now, kmNum, distanceKm,
                kmEval.has4gData ? kmEval.gpsKm : null,
                kmEval.isDivergent && divReasonClean ? divReasonClean : null,
                overnightToYardKm,
                isNaN(fuelLvl) ? 50 : fuelLvl, end_cleanliness || 'LIMPO',
                endDamage, end_damage_notes ? String(end_damage_notes).trim() : null,
                JSON.stringify(photos), parsedLat, parsedLng, totalHasDamage, trip.id
            ]
        );

        if (kmEval.isDivergent) {
            await fRun(
                `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                 VALUES (?, ?, ?, 'KM_DIVERGENCE_4G', ?, ?, ?, ?, ?)`,
                [
                    trip.vehicle_id,
                    trip.id,
                    trip.plate,
                    kmEval.absDiffKm >= 15 ? 'CRITICAL' : 'WARNING',
                    `📡 Divergência KM Painel x 4G (${trip.plate}): Digitou +${distanceKm} km vs. ${kmEval.gpsKm.toFixed(1).replace('.', ',')} km no 4G`,
                    `${trip.driver_name} encerrou a viagem p/ "${trip.destination}" informando ${trip.start_km.toLocaleString('pt-BR')} ➔ ${kmNum.toLocaleString('pt-BR')} km (+${distanceKm} km), mas o rastreador 4G mediu ${kmEval.gpsKm.toFixed(1).replace('.', ',')} km reais (esperado ~${kmEval.expectedEndKm.toLocaleString('pt-BR')} km). Justificativa do condutor: "${divReasonClean || 'Não informada'}".`,
                    trip.driver_name,
                    now
                ]
            );
        }

        await fRun(
            `UPDATE fleet_vehicles SET
                status = 'NO_PATIO',
                current_trip_id = NULL,
                current_driver_username = NULL,
                current_driver_name = NULL,
                current_km = ?,
                current_fuel_level = ?,
                last_lat = CASE WHEN tracker_imei IS NOT NULL AND last_lat IS NOT NULL THEN last_lat ELSE COALESCE(?, last_lat) END,
                last_lng = CASE WHEN tracker_imei IS NOT NULL AND last_lng IS NOT NULL THEN last_lng ELSE COALESCE(?, last_lng) END,
                last_speed_kmh = 0,
                last_ignition = 0,
                updated_at = ?
             WHERE id = ?`,
            [kmNum, isNaN(fuelLvl) ? 50 : fuelLvl, parsedLat, parsedLng, now, trip.vehicle_id]
        );

        if (parsedLat !== null && parsedLng !== null) {
            await fRun(
                `INSERT INTO fleet_telemetry_points (vehicle_id, trip_id, recorded_at, lat, lng, speed_kmh, ignition, source, event_type)
                 VALUES (?, ?, ?, ?, ?, 0, 0, 'CHECKOUT_MOBILE', 'DEVOLUCAO_PATIO')`,
                [trip.vehicle_id, trip.id, now, parsedLat, parsedLng]
            );
        }

        // Auditoria 1: Nova avaria reportada na entrega
        if (endDamage) {
            await fRun(
                `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                 VALUES (?, ?, ?, 'NEW_DAMAGE', 'CRITICAL', ?, ?, ?, ?)`,
                [
                    trip.vehicle_id, trip.id, trip.plate,
                    `Avaria / Ocorrência na devolução (${trip.plate})`,
                    `${trip.driver_name} devolveu ${trip.vehicle_name} apontando ocorrência: "${end_damage_notes || 'Ver fotos Antes x Depois'}". Fotos travadas permanentemente.`,
                    trip.driver_name, now
                ]
            );
        }

        // Auditoria 2B: Veículo deve sempre voltar com TANQUE CHEIO (100%) abastecido no posto conveniado em Bauru
        if (!isNaN(fuelLvl) && fuelLvl < 100) {
            await fRun(
                `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                 VALUES (?, ?, ?, 'RETURNED_NOT_FULL_TANK', 'WARNING', ?, ?, ?, ?)`,
                [
                    trip.vehicle_id, trip.id, trip.plate,
                    `⛽ Devolvido sem Tanque Cheio (${fuelLvl}%) — ${trip.plate}`,
                    `${trip.driver_name} devolveu ${trip.vehicle_name} no pátio com nível de combustível em ${fuelLvl}% (regra: completar no posto conveniado assinando a notinha antes de guardar).${end_damage_notes ? ' Obs: ' + end_damage_notes : ''}`,
                    trip.driver_name, now
                ]
            );
        }
        if (overnightToYardKm !== null && overnightToYardKm > 35) {
            await fRun(
                `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                 VALUES (?, ?, ?, 'OVERNIGHT_EXCESS_KM', 'WARNING', ?, ?, ?, ?)`,
                [
                    trip.vehicle_id, trip.id, trip.plate,
                    `Deslocamento alto pós-pernoite (${overnightToYardKm} km) - ${trip.plate}`,
                    `${trip.driver_name} estacionou em pernoite com ${trip.overnight_km.toLocaleString('pt-BR')} km e entregou no pátio com ${kmNum.toLocaleString('pt-BR')} km (+${overnightToYardKm} km).`,
                    trip.driver_name, now
                ]
            );
        }

        // Auditoria 3: Alerta automático de troca de óleo / revisão próxima (faltando <= 500 km ou vencida)
        const vehAfter = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [trip.vehicle_id]);
        if (vehAfter) {
            if (vehAfter.next_oil_km && kmNum >= (vehAfter.next_oil_km - 500)) {
                const existingAlert = await fGet(
                    "SELECT id FROM fleet_alerts WHERE vehicle_id = ? AND alert_type = 'MAINTENANCE_DUE' AND resolved = 0",
                    [vehAfter.id]
                );
                if (!existingAlert) {
                    const diff = vehAfter.next_oil_km - kmNum;
                    await fRun(
                        `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                         VALUES (?, ?, ?, 'MAINTENANCE_DUE', ?, ?, ?, ?, ?)`,
                        [
                            vehAfter.id, trip.id, vehAfter.plate,
                            diff <= 0 ? 'CRITICAL' : 'WARNING',
                            diff <= 0 ? `Troca de Óleo VENCIDA (${vehAfter.plate})` : `Troca de Óleo próxima (${vehAfter.plate})`,
                            `Veículo atingiu ${kmNum.toLocaleString('pt-BR')} km (meta de óleo: ${vehAfter.next_oil_km.toLocaleString('pt-BR')} km).`,
                            trip.driver_name, now
                        ]
                    );
                }
            }
        }

        // Auditoria 4: Cruzamento automático de Adiantamento de Viagem com KM Real + Horário Real de Devolução
        const linkedAdv = await fGet('SELECT id FROM fleet_travel_advances WHERE trip_id = ? LIMIT 1', [trip.id]);
        if (linkedAdv) {
            await recomputeTravelAdvanceAudit(linkedAdv.id);
        }

        await fRun(
            `UPDATE fleet_alerts SET resolved = 1, resolved_by = ?, resolved_at = ?
             WHERE trip_id = ? AND alert_type = 'FORGOTTEN_YARD_CHECKIN' AND resolved = 0`,
            [req.user.username, now, trip.id]
        );

        let immobCheckin = null;
        let immobCheckinSuffix = '';
        if (vehAfter && Number(vehAfter.immobilizer_enabled) === 1) {
            immobCheckin = await sendVehicleImmobilizerCommand(vehAfter, true, `QR_DEVOLUCAO:${trip.driver_name}`);
            immobCheckinSuffix = ' 🔒 Partida travada automaticamente no pátio.';
        }

        res.json({
            success: true,
            distance_km: distanceKm,
            immobilizer: immobCheckin,
            has_travel_advance: Boolean(linkedAdv),
            message: `Veículo devolvido com sucesso! Distância percorrida: ${distanceKm.toLocaleString('pt-BR')} km.${immobCheckinSuffix}${linkedAdv ? ' 🧾 Lembre-se de anexar os cupons fiscais na aba Viagens & Contas!' : ''}`
        });
    }));

    // 7. Encerramento administrativo forçado pela gestão (caso motorista esqueça de dar baixa)
    router.post('/trips/:id/force-checkin', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip || trip.status === 'CLOSED') {
            return res.status(400).json({ error: 'Viagem não encontrada ou já encerrada.' });
        }
        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [trip.vehicle_id]);
        const endKm = parseInt(req.body.end_km) || (veh ? veh.current_km : trip.start_km);
        const now = new Date().toISOString();
        const note = `[Baixa administrativa por ${req.user.username}]: ${req.body.notes || 'Encerrado pelo painel de gestão'}`;

        await fRun(
            `UPDATE fleet_trips SET
                status = 'CLOSED',
                checkin_at = ?,
                end_km = ?,
                distance_km = ?,
                end_fuel_level = COALESCE(?, start_fuel_level),
                manager_notes = COALESCE(manager_notes || ' | ', '') || ?,
                closed_by_manager = ?
             WHERE id = ?`,
            [now, Math.max(endKm, trip.start_km), Math.max(0, endKm - trip.start_km), veh ? veh.current_fuel_level : 50, note, req.user.username, trip.id]
        );

        await fRun(
            `UPDATE fleet_vehicles SET
                status = 'NO_PATIO',
                current_trip_id = NULL,
                current_driver_username = NULL,
                current_driver_name = NULL,
                current_km = ?,
                last_speed_kmh = 0,
                last_ignition = 0,
                updated_at = ?
             WHERE id = ?`,
            [Math.max(endKm, trip.start_km), now, trip.vehicle_id]
        );

        const linkedForceAdv = await fGet('SELECT id FROM fleet_travel_advances WHERE trip_id = ? LIMIT 1', [trip.id]);
        if (linkedForceAdv) {
            await recomputeTravelAdvanceAudit(linkedForceAdv.id);
        }

        await fRun(
            `UPDATE fleet_alerts SET resolved = 1, resolved_by = ?, resolved_at = ?
             WHERE trip_id = ? AND alert_type = 'FORGOTTEN_YARD_CHECKIN' AND resolved = 0`,
            [req.user.username, now, trip.id]
        );

        let immobForce = null;
        if (veh && Number(veh.immobilizer_enabled) === 1) {
            immobForce = await sendVehicleImmobilizerCommand(veh, true, `BAIXA_GESTAO:${req.user.username}`);
        }

        res.json({
            success: true,
            immobilizer: immobForce,
            message: veh && Number(veh.immobilizer_enabled) === 1
                ? 'Posse encerrada, veículo liberado no pátio e partida travada.'
                : 'Posse encerrada e veículo liberado no pátio.'
        });
    }));

    // 8. Travar/destravar fotos permanentemente + observação do gestor na viagem
    router.put('/trips/:id/lock-photos', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { keep_forever, manager_notes } = req.body;
        await fRun(
            `UPDATE fleet_trips SET
                keep_forever = COALESCE(?, keep_forever),
                manager_notes = COALESCE(?, manager_notes)
             WHERE id = ?`,
            [
                keep_forever !== undefined ? (keep_forever ? 1 : 0) : null,
                manager_notes !== undefined ? manager_notes : null,
                req.params.id
            ]
        );
        res.json({ success: true });
    }));

    // 8B. Corrigir KM Inicial / KM Final de uma viagem (caso motorista digite um dígito a menos/mais) e recalcular distância
    router.put('/trips/:id/adjust-km', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip) return res.status(404).json({ error: 'Viagem não encontrada.' });

        const newStart = parseInt(req.body.start_km);
        if (isNaN(newStart) || newStart < 0) {
            return res.status(400).json({ error: 'Informe um KM Inicial válido.' });
        }

        let newEnd = trip.end_km;
        if (req.body.end_km !== undefined && req.body.end_km !== null && req.body.end_km !== '') {
            newEnd = parseInt(req.body.end_km);
            if (isNaN(newEnd) || newEnd < newStart) {
                return res.status(400).json({ error: 'O KM Final deve ser maior ou igual ao KM Inicial.' });
            }
        } else if (trip.status === 'CLOSED' && newEnd !== null && newEnd < newStart) {
            return res.status(400).json({ error: 'O KM Final não pode ficar menor que o novo KM Inicial.' });
        }

        const newDist = (newEnd !== null && newEnd !== undefined) ? (newEnd - newStart) : null;
        const newOvernightDist = (trip.overnight_km && newEnd !== null && newEnd !== undefined)
            ? Math.max(0, newEnd - trip.overnight_km)
            : trip.overnight_to_yard_km;

        const reasonStr = req.body.reason ? ` (${String(req.body.reason).trim()})` : '';
        const auditLog = `[KM corrigido por ${req.user.username}: ${trip.start_km}->${trip.end_km ?? '-'} p/ ${newStart}->${newEnd ?? '-'}${reasonStr}]`;
        const mergedNotes = trip.manager_notes ? `${trip.manager_notes} | ${auditLog}` : auditLog;

        await fRun(
            `UPDATE fleet_trips SET
                start_km = ?,
                end_km = ?,
                distance_km = ?,
                overnight_to_yard_km = ?,
                manager_notes = ?
             WHERE id = ?`,
            [newStart, newEnd, newDist, newOvernightDist, mergedNotes, trip.id]
        );

        const latestTrip = await fGet(
            'SELECT id, start_km, end_km FROM fleet_trips WHERE vehicle_id = ? ORDER BY id DESC LIMIT 1',
            [trip.vehicle_id]
        );
        if (latestTrip && latestTrip.id === trip.id) {
            const targetVehKm = (latestTrip.end_km !== null && latestTrip.end_km !== undefined)
                ? latestTrip.end_km
                : latestTrip.start_km;
            await fRun('UPDATE fleet_vehicles SET current_km = ?, updated_at = ? WHERE id = ?', [
                targetVehKm, new Date().toISOString(), trip.vehicle_id
            ]);
        }

        const updated = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [trip.id]);
        res.json({
            success: true,
            trip: updated,
            message: 'Quilometragem corrigida e rodagem do mês recalculada com sucesso!'
        });
    }));

    // 8C. Atualizar Motivo, Nº da O.S. (6 dígitos), Cliente/Destino e Projeto MRP de uma viagem (em andamento ou concluída)
    router.put('/trips/:id/service-info', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip) return res.status(404).json({ error: 'Viagem não encontrada.' });

        const nextPurpose = String(req.body.purpose_type || trip.purpose_type || 'VISITA_COMERCIAL').trim();
        const nextDest = String(req.body.destination !== undefined ? req.body.destination : (trip.destination || '')).trim();
        const nextProj = req.body.project_code !== undefined
            ? (String(req.body.project_code || '').trim() || null)
            : trip.project_code;

        if (!nextDest) {
            return res.status(400).json({ error: 'Informe o nome do Cliente / Cidade / Destino.' });
        }

        const osCheck = normalizeAndValidateOsNumber(
            req.body.os_number !== undefined ? req.body.os_number : trip.os_number,
            nextPurpose
        );
        if (osCheck.error) {
            return res.status(400).json({ error: osCheck.error });
        }

        const auditTag = `[O.S./Cliente atualizado por ${req.user.username}: ${osCheck.osNumber ? 'O.S. ' + osCheck.osNumber + ' • ' : ''}${nextDest}]`;
        const mergedNotes = trip.manager_notes ? `${trip.manager_notes} | ${auditTag}` : auditTag;

        await fRun(
            `UPDATE fleet_trips SET
                purpose_type = ?,
                destination = ?,
                os_number = ?,
                project_code = ?,
                manager_notes = ?
             WHERE id = ?`,
            [nextPurpose, nextDest, osCheck.osNumber, nextProj, mergedNotes, trip.id]
        );

        const updated = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [trip.id]);
        res.json({
            success: true,
            trip: updated,
            message: 'Dados de O.S. e Cliente atualizados com sucesso!'
        });
    }));

    // 9. Registrar Abastecimento + cálculo automático de média km/L
    router.post('/fuel', authenticateFleet, fleetUpload.single('receipt_photo'), asyncSafe(async (req, res) => {
        const disk = checkDiskSafetyBreaker();
        if (disk.breakerTripped && req.file) {
            cleanupUploadedFiles([req.file]);
            req.file = null; // Salva o abastecimento em texto mesmo se o disjuntor de foto disparar!
        }

        const { vehicle_id, driver_real_name, km_at_fuel, liters, total_cost_brl, fuel_kind, full_tank, payment_method, notes } = req.body;
        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [vehicle_id]);
        if (!veh) {
            if (req.file) cleanupUploadedFiles([req.file]);
            return res.status(404).json({ error: 'Veículo não encontrado.' });
        }

        const kmNum = parseInt(km_at_fuel);
        const litNum = parseFloat(String(liters).replace(',', '.'));
        const costNum = parseFloat(String(total_cost_brl).replace(',', '.'));
        if (isNaN(kmNum) || isNaN(litNum) || litNum <= 0 || isNaN(costNum) || costNum <= 0) {
            if (req.file) cleanupUploadedFiles([req.file]);
            return res.status(400).json({ error: 'Informe KM, litros e valor total válidos.' });
        }

        const isFull = (full_tank === '1' || full_tank === 'true' || full_tank === true || full_tank === 1) ? 1 : 0;
        let kmPerLiter = null;
        if (isFull) {
            const prevFull = await fGet(
                `SELECT km_at_fuel FROM fleet_fuel_logs
                 WHERE vehicle_id = ? AND full_tank = 1 AND km_at_fuel < ?
                 ORDER BY km_at_fuel DESC LIMIT 1`,
                [veh.id, kmNum]
            );
            if (prevFull && (kmNum - prevFull.km_at_fuel) > 5 && (kmNum - prevFull.km_at_fuel) < 2000) {
                kmPerLiter = Math.round(((kmNum - prevFull.km_at_fuel) / litNum) * 100) / 100;
            }
        }

        const driverName = (driver_real_name || '').trim() || veh.current_driver_name || getFriendlyUserName(req.user.username);
        const now = new Date().toISOString();
        const photoUrl = req.file ? `/uploads_frota/${req.file.filename}` : null;
        const pricePerLiter = Math.round((costNum / litNum) * 1000) / 1000;

        const cleanPaymentMethod = ['POSTO_CONVENIADO_NOTINHA', 'PIX_VIAGEM_ESTRADA', 'OUTRO'].includes(String(payment_method || '').toUpperCase())
            ? String(payment_method).toUpperCase()
            : 'POSTO_CONVENIADO_NOTINHA';

        await fRun(
            `INSERT INTO fleet_fuel_logs (
                vehicle_id, trip_id, plate, driver_username, driver_name, created_at,
                km_at_fuel, liters, total_cost_brl, price_per_liter, fuel_kind, full_tank,
                payment_method, receipt_photo_url, calculated_km_per_liter, notes
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                veh.id, veh.current_trip_id || null, veh.plate, req.user.username, driverName, now,
                kmNum, litNum, costNum, pricePerLiter, fuel_kind || veh.fuel_type, isFull,
                cleanPaymentMethod, photoUrl, kmPerLiter, notes || null
            ]
        );

        await fRun(
            `UPDATE fleet_vehicles SET
                current_km = MAX(current_km, ?),
                current_fuel_level = CASE WHEN ? = 1 THEN 100 ELSE current_fuel_level END,
                updated_at = ?
             WHERE id = ?`,
            [kmNum, isFull, now, veh.id]
        );

        res.json({
            success: true,
            calculated_km_per_liter: kmPerLiter,
            message: kmPerLiter
                ? `Abastecimento salvo! Consumo calculado: ${kmPerLiter} km/L.`
                : 'Abastecimento registrado com sucesso!'
        });
    }));

    // 10. Dashboard consolidado para /frota (Gestor)
    router.get('/dashboard', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        await checkForgottenYardReturns();
        const vehicles = await fAll(
            `SELECT v.*,
                    t.checkout_at AS active_checkout_at,
                    t.purpose_type AS active_purpose_type,
                    t.destination AS active_destination,
                    t.os_number AS active_os_number,
                    t.project_code AS active_project_code,
                    t.start_km AS active_start_km,
                    t.start_photos_json AS active_start_photos_json,
                    t.overnight_at AS active_overnight_at,
                    t.overnight_km AS active_overnight_km,
                    t.overnight_photo_url AS active_overnight_photo_url,
                    t.yard_parked_since_at AS active_yard_parked_since_at,
                    t.gps_yard_arrival_at AS active_gps_yard_arrival_at,
                    t.forgotten_checkin_at AS active_forgotten_checkin_at
             FROM fleet_vehicles v
             LEFT JOIN fleet_trips t ON v.current_trip_id = t.id
             WHERE v.active = 1
             ORDER BY v.code ASC`
        );

        const openAlerts = await fAll(
            `SELECT * FROM fleet_alerts WHERE resolved = 0 ORDER BY
             CASE severity WHEN 'CRITICAL' THEN 1 WHEN 'WARNING' THEN 2 ELSE 3 END,
             created_at DESC LIMIT 50`
        );

        const recentTrips = await fAll(
            `SELECT * FROM fleet_trips ORDER BY checkout_at DESC LIMIT 30`
        );

        const monthPrefix = new Date().toISOString().slice(0, 7); // YYYY-MM
        const monthFuel = await fGet(
            `SELECT COALESCE(SUM(total_cost_brl), 0) AS cost_month,
                    COALESCE(SUM(liters), 0) AS liters_month,
                    ROUND(AVG(calculated_km_per_liter), 2) AS avg_km_l
             FROM fleet_fuel_logs WHERE created_at LIKE ?`,
            [`${monthPrefix}%`]
        );

        const monthKm = await fGet(
            `SELECT COALESCE(SUM(distance_km), 0) AS km_month,
                    COUNT(*) AS trips_month
             FROM fleet_trips WHERE checkout_at LIKE ?`,
            [`${monthPrefix}%`]
        );

        const rawDrivers = await fAll('SELECT * FROM fleet_drivers ORDER BY active DESC, full_name ASC');
        const drivers = rawDrivers.map(d => {
            const cnh = computeCnhStatus(d.cnh_expiry_date);
            const { pin_hash, ...safe } = d;
            return Object.assign(safe, {
                cnh_status: cnh.status,
                cnh_days_left: cnh.daysLeft,
                default_pin_hint: d.cpf ? d.cpf.slice(0, 6) : ''
            });
        });

        await attachReservationsToVehicles(vehicles);

        const cutoffHistoryIso = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
        const reservations = await fAll(
            `SELECT * FROM fleet_reservations
             WHERE status IN ('PENDING', 'APPROVED') OR start_at >= ?
             ORDER BY
               CASE status WHEN 'PENDING' THEN 0 WHEN 'APPROVED' THEN 1 ELSE 2 END,
               start_at ASC
             LIMIT 120`,
            [cutoffHistoryIso]
        );
        const nowIso = new Date().toISOString();
        const pendingReservationsCount = reservations.filter(r => r.status === 'PENDING').length;
        const upcomingApprovedCount = reservations.filter(r => r.status === 'APPROVED' && r.end_at >= nowIso).length;

        const settings = await getSettingsMap();
        const rawAdvances = await fAll(
            `SELECT * FROM fleet_travel_advances
             ORDER BY
               CASE status
                 WHEN 'PENDING_FINANCE' THEN 0
                 WHEN 'SETTLEMENT_SUBMITTED' THEN 1
                 WHEN 'DISBURSED' THEN 2
                 ELSE 3
               END,
               created_at DESC
             LIMIT 150`
        );
        const travelAdvances = await enrichAdvancesWithExpenses(rawAdvances, settings);
        const pendingFinanceCount = travelAdvances.filter(a => a.status === 'PENDING_FINANCE').length;
        const pendingSettlementReviewCount = travelAdvances.filter(a => a.status === 'SETTLEMENT_SUBMITTED').length;
        const overdueSettlementCount = travelAdvances.filter(a => a.is_overdue_48h).length;
        const monthDisbursedBrl = travelFinance.round2(
            travelAdvances
                .filter(a => ['DISBURSED', 'SETTLEMENT_SUBMITTED', 'SETTLED'].includes(a.status) && String(a.created_at || '').startsWith(monthPrefix))
                .reduce((acc, a) => acc + (parseFloat(a.approved_amount_brl) || 0), 0)
        );

        const disk = checkDiskSafetyBreaker();
        const localLanIp = detectLocalLanIp();
        const publicCloudUrl = (process.env.RENDER_EXTERNAL_URL || process.env.BASE_URL || '').replace(/\/$/, '');

        res.json({
            success: true,
            managerProfile: {
                username: req.user.username,
                friendlyName: getFriendlyUserName(req.user.username),
                isRhOnly: isRhFleetUser(req.user) && !canManageVehiclesAndReservations(req.user) && !isFinanceFleetUser(req.user),
                isFinanceUser: isFinanceFleetUser(req.user),
                isFinanceOnly: isFinanceFleetUser(req.user) && !canManageVehiclesAndReservations(req.user),
                canApproveReservations: canManageVehiclesAndReservations(req.user),
                canApproveFinance: canApproveTravelFinance(req.user),
                isMasterAdmin: isMasterFleetAdmin(req.user)
            },
            vehicles,
            drivers,
            reservations,
            travelAdvances,
            openAlerts,
            recentTrips,
            metrics: {
                inYard: vehicles.filter(v => v.status === 'NO_PATIO').length,
                onRoad: vehicles.filter(v => v.status === 'EM_USO').length,
                overnight: vehicles.filter(v => v.status === 'PERNOITE_CASA').length,
                maintenance: vehicles.filter(v => v.status === 'MANUTENCAO').length,
                openAlertsCount: openAlerts.length,
                pendingReservationsCount,
                upcomingApprovedCount,
                pendingFinanceCount,
                pendingSettlementReviewCount,
                overdueSettlementCount,
                monthDisbursedBrl,
                driversCount: drivers.filter(d => d.active === 1).length,
                cnhAttentionCount: drivers.filter(d => d.active === 1 && d.cnh_status !== 'VALID').length,
                monthKm: monthKm ? monthKm.km_month : 0,
                monthTrips: monthKm ? monthKm.trips_month : 0,
                monthFuelCostBrl: monthFuel ? monthFuel.cost_month : 0,
                monthAvgKmL: monthFuel ? monthFuel.avg_km_l : null
            },
            disk,
            settings: sanitizeSettingsForClient(settings),
            localLanIp,
            publicCloudUrl
        });
    }));

    // 10A. AGENDA & RESERVA ANTECIPADA DE VEÍCULOS (Solicitação pelo Motorista -> Aprovação pela Gestão)
    router.get('/reservations', authenticateFleet, asyncSafe(async (req, res) => {
        const cutoffIso = new Date(Date.now() - 15 * 24 * 60 * 60 * 1000).toISOString();
        const rows = await fAll(
            `SELECT r.*,
                    a.status AS advance_status,
                    a.total_requested_brl AS advance_requested_brl,
                    a.approved_amount_brl AS advance_approved_brl,
                    a.estimated_total_km AS advance_est_km,
                    a.occupants_count AS advance_occupants
             FROM fleet_reservations r
             LEFT JOIN fleet_travel_advances a ON r.advance_id = a.id
             WHERE r.status IN ('PENDING', 'APPROVED') OR r.start_at >= ?
             ORDER BY
               CASE r.status WHEN 'PENDING' THEN 0 WHEN 'APPROVED' THEN 1 ELSE 2 END,
               r.start_at ASC
             LIMIT 120`,
            [cutoffIso]
        );
        res.json({ success: true, reservations: rows });
    }));

    function normalizeStopsPayload(body = {}) {
        const rawStops = Array.isArray(body.stops) ? body.stops : [];
        const parsed = rawStops
            .map(s => {
                if (typeof s === 'string') return { city: s.trim(), client: '' };
                return {
                    city: String((s && (s.city || s.cityLabel)) || '').trim(),
                    client: String((s && (s.client || s.clientName)) || '').trim()
                };
            })
            .filter(x => x.city.length > 0)
            .slice(0, 7);

        if (parsed.length > 0) return parsed;

        const singleCity = String(body.dest_city || '').trim();
        const singleClient = String(body.destination || '').trim();
        if (singleCity) {
            return [{ city: singleCity, client: singleClient }];
        }
        return [];
    }

    router.post('/reservations', authenticateFleet, asyncSafe(async (req, res) => {
        const {
            vehicle_id, driver_id, driver_real_name, purpose_type, destination,
            dest_city, stops, companions, request_advance, need_fuel_cash,
            driver_pix_key, extra_requested_brl, extra_justification,
            override_rodizio,
            os_number, project_code, start_at, end_at, notes
        } = req.body;

        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ? AND active = 1', [vehicle_id]);
        if (!veh) return res.status(404).json({ error: 'Selecione um veículo válido.' });

        const startIso = normalizeIsoTimestamp(start_at);
        const endIso = normalizeIsoTimestamp(end_at);
        const nowIso = new Date().toISOString();

        if (!startIso || !endIso) {
            return res.status(400).json({ error: 'Informe a data/hora inicial e a previsão de retorno da reserva.' });
        }
        if (endIso <= startIso) {
            return res.status(400).json({ error: 'A data/hora de retorno deve ser posterior à data/hora de saída.' });
        }
        if (endIso <= nowIso) {
            return res.status(400).json({ error: 'O período informado já passou. Escolha uma data/hora futura.' });
        }
        const stopsPayload = normalizeStopsPayload(req.body);
        const cleanDest = String(destination || (stopsPayload[0] && stopsPayload[0].client) || '').trim();
        const cleanCityInput = String(dest_city || (stopsPayload[0] && stopsPayload[0].city) || '').trim();
        if (!cleanDest && !cleanCityInput && !stopsPayload.length) {
            return res.status(400).json({ error: 'Informe a cidade de destino e o cliente da visita agendada.' });
        }
        const osCheck = normalizeAndValidateOsNumber(os_number, purpose_type);
        if (osCheck.error) {
            return res.status(400).json({ error: osCheck.error });
        }

        const isResMgr = canManageVehiclesAndReservations(req.user);

        // Regra do Rodízio Municipal de São Paulo (varre todas as paradas do roteiro!)
        const citiesForRodizio = stopsPayload.length > 0 ? stopsPayload : (cleanCityInput || cleanDest);
        const rodizioCheck = travelFinance.evaluateSpRodizio(veh.plate, citiesForRodizio, startIso, endIso);
        if (rodizioCheck.blocked && !(isResMgr && override_rodizio === true)) {
            return res.status(409).json({
                error: rodizioCheck.message,
                rodizio_blocked: true,
                rodizio: rodizioCheck
            });
        }

        let targetDrv = req.fleetDriver || null;
        if ((isResMgr || !targetDrv) && driver_id) {
            const found = await fGet('SELECT * FROM fleet_drivers WHERE id = ?', [parseInt(driver_id)]);
            if (found) targetDrv = found;
        }

        if (targetDrv) {
            if (targetDrv.active === 0) {
                return res.status(403).json({ error: 'Condutor desativado pela gestão.' });
            }
            const startDayStr = startIso.slice(0, 10);
            if (targetDrv.cnh_expiry_date && targetDrv.cnh_expiry_date < startDayStr) {
                const expBr = targetDrv.cnh_expiry_date.split('-').reverse().join('/');
                return res.status(403).json({
                    error: `⛔ A CNH de ${targetDrv.full_name} vence em ${expBr} (antes da data da viagem agendada). Regularize a CNH primeiro.`
                });
            }
        }

        // Impedir choque direto com outra reserva JÁ APROVADA no mesmo veículo e horário
        const conflictApproved = await fGet(
            `SELECT * FROM fleet_reservations
             WHERE vehicle_id = ?
               AND status = 'APPROVED'
               AND NOT (end_at <= ? OR start_at >= ?)
             ORDER BY start_at ASC LIMIT 1`,
            [veh.id, startIso, endIso]
        );
        if (conflictApproved) {
            return res.status(409).json({
                error: `⚠️ Este veículo (${veh.name} - ${veh.plate}) já possui reserva CONFIRMADA para ${conflictApproved.driver_name} de ${formatIsoBr(conflictApproved.start_at)} até ${formatIsoBr(conflictApproved.end_at)} (${conflictApproved.destination}). Escolha outro veículo livre ou altere o horário.`
            });
        }

        const finalDriverName = targetDrv
            ? targetDrv.full_name
            : (String(driver_real_name || '').trim() || getFriendlyUserName(req.user.username));
        const finalDriverUsername = targetDrv
            ? (targetDrv.mrp_username || targetDrv.login_key)
            : req.user.username;

        // Camada 2: Bloqueio educativo de nova reserva caso o motorista tenha deixado carro no pátio esquecendo de dar baixa no QR Code
        if (!isResMgr) {
            await checkForgottenYardReturns();
            const forgottenLock = await getDriverForgottenReturnLock(finalDriverUsername, finalDriverName);
            if (forgottenLock) {
                return res.status(403).json({
                    error: forgottenLock.message,
                    forgotten_return_locked: true,
                    forgotten_trip: forgottenLock
                });
            }
        }

        const companionsArr = Array.isArray(companions)
            ? companions.map(c => String(c || '').trim()).filter(Boolean).slice(0, 6)
            : [];

        const wantsAdvance = request_advance === true || request_advance === 1 || request_advance === '1' || request_advance === 'true';
        const settings = await getSettingsMap();
        let resolvedRoute = null;
        let calculatedQuote = null;

        if (wantsAdvance) {
            // Trava de 48h úteis: bloquear novo pedido de dinheiro de quem tem prestação de contas vencida
            const lockCheck = await getDriverPendingSettlementLock(
                targetDrv ? targetDrv.id : null,
                finalDriverUsername,
                finalDriverName,
                settings
            );
            if (lockCheck.locked && !isResMgr) {
                return res.status(403).json({
                    error: lockCheck.message,
                    pending_settlement_locked: true,
                    blocking_advance: lockCheck.blockingAdvance
                });
            }

            if (!stopsPayload.length) {
                return res.status(400).json({ error: 'Selecione ou digite ao menos uma Cidade de Destino (ex: São Paulo - SP) para calcular o adiantamento.' });
            }
            resolvedRoute = await travelFinance.resolveMultiStopItinerary(stopsPayload, {
                fGet,
                fRun,
                yardLat: settings.yard_lat,
                yardLng: settings.yard_lng
            });
            if (!resolvedRoute.ok) {
                return res.status(400).json({ error: resolvedRoute.error });
            }

            const extraNum = Math.max(0, parseFloat(String(extra_requested_brl || '0').replace(',', '.')) || 0);
            if (extraNum > 0 && (!extra_justification || String(extra_justification).trim().length < 5)) {
                return res.status(400).json({ error: 'Informe a justificativa detalhada para a despesa extra solicitada (ex: Estacionamento / Hotel).' });
            }
            if (!driver_pix_key || String(driver_pix_key).trim().length < 4) {
                return res.status(400).json({ error: 'Informe sua Chave PIX (CPF, Celular ou E-mail) para o Financeiro liberar o adiantamento.' });
            }

            calculatedQuote = travelFinance.calculateTravelAdvanceQuote({
                oneWayKm: resolvedRoute.oneWayKm,
                circuitRoadKm: resolvedRoute.circuitRoadKm,
                isLocalBauru: resolvedRoute.isLocalBauru,
                startIso,
                endIso,
                vehicleFuelType: veh.fuel_type,
                vehiclePlate: veh.plate,
                vehicleTankLiters: veh.tank_liters,
                occupantsCount: 1 + companionsArr.length,
                needFuelCash: !(need_fuel_cash === false || need_fuel_cash === 0 || need_fuel_cash === '0' || need_fuel_cash === 'false'),
                extraRequestedBrl: extraNum,
                settings
            });

            if (calculatedQuote.totalRequestedBrl <= 0) {
                return res.status(400).json({
                    error: `Para este roteiro (${Math.round(calculatedQuote.estimatedTotalKm)} km), o combustível é 100% coberto pelo tanque cheio da sede (completar na volta no posto conveniado assinando a notinha) e o horário não cruza refeições (PIX = R$ 0,00). Selecione "Não preciso de adiantamento PIX" para confirmar apenas a reserva do veículo.`
                });
            }
        } else if (stopsPayload.length > 0) {
            resolvedRoute = await travelFinance.resolveMultiStopItinerary(stopsPayload, {
                fGet,
                fRun,
                yardLat: settings.yard_lat,
                yardLng: settings.yard_lng
            }).catch(() => null);
        }

        let displayDestination = '';
        let clientSummary = cleanDest;
        let itineraryJsonStr = null;
        if (resolvedRoute && resolvedRoute.ok) {
            itineraryJsonStr = JSON.stringify({
                isMultiStop: resolvedRoute.isMultiStop,
                stopsCount: resolvedRoute.stopsCount,
                circuitRoadKm: resolvedRoute.circuitRoadKm,
                totalDriveMin: resolvedRoute.totalDriveMin,
                stops: resolvedRoute.stops,
                legs: resolvedRoute.legs,
                isOptimalOrder: resolvedRoute.isOptimalOrder,
                manualExtraKm: resolvedRoute.savedKm || 0,
                optimalSummaryLabel: resolvedRoute.suggestedSummaryLabel || resolvedRoute.cityLabel,
                googleMapsUrl: resolvedRoute.googleMapsUrl
            });
            if (resolvedRoute.isMultiStop) {
                const clientsList = resolvedRoute.stops.map(s => s.clientName).filter(Boolean);
                clientSummary = clientsList.length ? clientsList.join(' / ') : (cleanDest || `${resolvedRoute.stopsCount} cidades`);
                displayDestination = resolvedRoute.stops
                    .map(s => s.clientName ? `${s.cityLabel} (${s.clientName})` : s.cityLabel)
                    .join(' ➔ ');
            } else {
                const s0City = resolvedRoute.cityLabel;
                const s0Client = (resolvedRoute.stops[0] && resolvedRoute.stops[0].clientName) || cleanDest;
                clientSummary = s0Client || s0City;
                displayDestination = s0Client && !s0Client.toLowerCase().includes(s0City.split('-')[0].trim().toLowerCase())
                    ? `${s0Client} — ${s0City}`
                    : (s0Client || s0City);
            }
        } else {
            displayDestination = cleanCityInput && cleanDest && !cleanDest.toLowerCase().includes(cleanCityInput.split('-')[0].trim().toLowerCase())
                ? `${cleanDest} — ${cleanCityInput}`
                : (cleanDest || cleanCityInput);
        }

        // Opção A: Sem conflito de horário e CNH válida = reserva já nasce CONFIRMADA/APROVADA na hora!
        const initialStatus = 'APPROVED';
        const reviewedByTag = isResMgr ? req.user.username : 'AUTO_CELULAR';
        const r = await fRun(
            `INSERT INTO fleet_reservations (
                vehicle_id, plate, vehicle_name, driver_id, driver_username, driver_name,
                purpose_type, destination, dest_city, itinerary_json, companions_json, os_number, project_code, start_at, end_at, notes,
                status, reviewed_by, reviewed_at, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                veh.id, veh.plate, veh.name,
                targetDrv ? targetDrv.id : null,
                finalDriverUsername, finalDriverName,
                purpose_type || 'VISITA_COMERCIAL',
                displayDestination,
                (resolvedRoute && resolvedRoute.ok ? resolvedRoute.cityLabel : cleanCityInput) || null,
                itineraryJsonStr,
                JSON.stringify(companionsArr),
                osCheck.osNumber,
                project_code ? String(project_code).trim() : null,
                startIso, endIso,
                notes ? String(notes).trim() : null,
                initialStatus,
                reviewedByTag,
                nowIso,
                nowIso, nowIso
            ]
        );

        let createdAdvance = null;
        if (wantsAdvance && calculatedQuote && resolvedRoute) {
            const advIns = await fRun(
                `INSERT INTO fleet_travel_advances (
                    reservation_id, trip_id, vehicle_id, plate, vehicle_name,
                    driver_id, driver_username, driver_name, driver_pix_key,
                    companions_json, occupants_count, dest_city, dest_uf, client_name, itinerary_json,
                    purpose_type, os_number, start_at, end_at,
                    one_way_km, estimated_total_km, hq_tank_range_km, road_replenish_km,
                    fuel_type_used, fuel_km_per_liter, fuel_price_per_liter,
                    fuel_liters_est, need_fuel_cash, calc_fuel_brl,
                    lunch_count, snack_count, dinner_count, calc_meals_brl,
                    extra_requested_brl, extra_justification,
                    calculated_ceiling_brl, total_requested_brl,
                    status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING_FINANCE', ?, ?)`,
                [
                    r.lastID,
                    null,
                    veh.id,
                    veh.plate,
                    veh.name,
                    targetDrv ? targetDrv.id : null,
                    finalDriverUsername,
                    finalDriverName,
                    String(driver_pix_key || '').trim(),
                    JSON.stringify(companionsArr),
                    calculatedQuote.occupantsCount,
                    resolvedRoute.cityLabel,
                    resolvedRoute.uf,
                    clientSummary || resolvedRoute.cityLabel,
                    itineraryJsonStr,
                    purpose_type || 'VISITA_COMERCIAL',
                    osCheck.osNumber,
                    startIso,
                    endIso,
                    resolvedRoute.oneWayKm,
                    calculatedQuote.estimatedTotalKm,
                    calculatedQuote.hqTankRangeKm,
                    calculatedQuote.roadReplenishKm,
                    calculatedQuote.fuelTypeUsed,
                    calculatedQuote.kmPerLiter,
                    calculatedQuote.fuelPricePerLiter,
                    calculatedQuote.fuelLitersEst,
                    calculatedQuote.needFuelCash ? 1 : 0,
                    calculatedQuote.calcFuelBrl,
                    calculatedQuote.lunchCount,
                    calculatedQuote.snackCount,
                    calculatedQuote.dinnerCount,
                    calculatedQuote.calcMealsBrl,
                    calculatedQuote.extraRequestedBrl,
                    extra_justification ? String(extra_justification).trim() : null,
                    calculatedQuote.calculatedCeilingBrl,
                    calculatedQuote.totalRequestedBrl,
                    nowIso,
                    nowIso
                ]
            );
            await fRun('UPDATE fleet_reservations SET advance_id = ? WHERE id = ?', [advIns.lastID, r.lastID]);
            createdAdvance = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [advIns.lastID]);
        }

        const created = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [r.lastID]);
        const advMsg = createdAdvance
            ? ` 💰 Adiantamento de R$ ${Number(createdAdvance.total_requested_brl).toFixed(2).replace('.', ',')} enviado para aprovação do Financeiro!`
            : '';
        res.json({
            success: true,
            reservation: created,
            advance: createdAdvance,
            rodizio: rodizioCheck,
            message: `✅ Reserva CONFIRMADA na hora! ${veh.name} (${veh.plate}) reservado para ${finalDriverName}.${advMsg}`
        });
    }));

    router.put('/reservations/:id/status', authenticateFleet, requireVehicleReservationManager, asyncSafe(async (req, res) => {
        const resRow = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [req.params.id]);
        if (!resRow) return res.status(404).json({ error: 'Reserva não encontrada.' });

        const { action, vehicle_id, manager_notes } = req.body;
        const nowIso = new Date().toISOString();

        let targetVeh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [vehicle_id || resRow.vehicle_id]);
        if (!targetVeh) return res.status(404).json({ error: 'Veículo selecionado não encontrado.' });

        let nextStatus = resRow.status;
        if (action === 'APPROVE') {
            const conflict = await fGet(
                `SELECT * FROM fleet_reservations
                 WHERE id != ?
                   AND vehicle_id = ?
                   AND status = 'APPROVED'
                   AND NOT (end_at <= ? OR start_at >= ?)
                 LIMIT 1`,
                [resRow.id, targetVeh.id, resRow.start_at, resRow.end_at]
            );
            if (conflict) {
                return res.status(409).json({
                    error: `Conflito: ${targetVeh.name} (${targetVeh.plate}) já está APROVADO para ${conflict.driver_name} (${formatIsoBr(conflict.start_at)} até ${formatIsoBr(conflict.end_at)}). Troque o veículo ou cancele a outra reserva primeiro.`
                });
            }
            nextStatus = 'APPROVED';
        } else if (action === 'REJECT') {
            nextStatus = 'REJECTED';
        } else if (action === 'CANCEL') {
            nextStatus = 'CANCELLED';
        } else {
            return res.status(400).json({ error: 'Ação inválida.' });
        }

        await fRun(
            `UPDATE fleet_reservations SET
                vehicle_id = ?,
                plate = ?,
                vehicle_name = ?,
                status = ?,
                reviewed_by = ?,
                reviewed_at = ?,
                manager_notes = COALESCE(?, manager_notes),
                updated_at = ?
             WHERE id = ?`,
            [
                targetVeh.id, targetVeh.plate, targetVeh.name,
                nextStatus, req.user.username, nowIso,
                manager_notes !== undefined ? String(manager_notes).trim() : null,
                nowIso, resRow.id
            ]
        );

        if ((nextStatus === 'CANCELLED' || nextStatus === 'REJECTED') && resRow.advance_id) {
            await fRun(
                `UPDATE fleet_travel_advances SET status = 'CANCELLED', updated_at = ?
                 WHERE id = ? AND status = 'PENDING_FINANCE'`,
                [nowIso, resRow.advance_id]
            );
        }

        const updated = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [resRow.id]);
        res.json({ success: true, reservation: updated });
    }));

    router.delete('/reservations/:id', authenticateFleet, requireMasterFleetAdmin, asyncSafe(async (req, res) => {
        const resRow = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [req.params.id]);
        if (!resRow) return res.status(404).json({ error: 'Reserva não encontrada.' });
        if (resRow.advance_id && req.query.delete_advance === '1') {
            const exps = await fAll('SELECT receipt_photo_url FROM fleet_travel_expenses WHERE advance_id = ?', [resRow.advance_id]);
            exps.forEach(e => { if (e.receipt_photo_url) safeDeletePhotoFile(e.receipt_photo_url); });
            const adv = await fGet('SELECT return_pix_photo_url FROM fleet_travel_advances WHERE id = ?', [resRow.advance_id]);
            if (adv && adv.return_pix_photo_url) safeDeletePhotoFile(adv.return_pix_photo_url);
            await fRun('DELETE FROM fleet_travel_expenses WHERE advance_id = ?', [resRow.advance_id]);
            await fRun('DELETE FROM fleet_travel_advances WHERE id = ?', [resRow.advance_id]);
        }
        await fRun('DELETE FROM fleet_reservations WHERE id = ?', [resRow.id]);
        res.json({ success: true, message: 'Reserva excluída permanentemente.' });
    }));

    router.put('/reservations/:id/service-info', authenticateFleet, requireVehicleReservationManager, asyncSafe(async (req, res) => {
        const resRow = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [req.params.id]);
        if (!resRow) return res.status(404).json({ error: 'Reserva não encontrada.' });

        const nextPurpose = String(req.body.purpose_type || resRow.purpose_type || 'VISITA_COMERCIAL').trim();
        const nextDest = String(req.body.destination !== undefined ? req.body.destination : (resRow.destination || '')).trim();
        const nextProj = req.body.project_code !== undefined
            ? (String(req.body.project_code || '').trim() || null)
            : resRow.project_code;

        if (!nextDest) {
            return res.status(400).json({ error: 'Informe o nome do Cliente / Cidade / Destino.' });
        }

        const osCheck = normalizeAndValidateOsNumber(
            req.body.os_number !== undefined ? req.body.os_number : resRow.os_number,
            nextPurpose
        );
        if (osCheck.error) {
            return res.status(400).json({ error: osCheck.error });
        }

        await fRun(
            `UPDATE fleet_reservations SET
                purpose_type = ?,
                destination = ?,
                os_number = ?,
                project_code = ?,
                updated_at = ?
             WHERE id = ?`,
            [nextPurpose, nextDest, osCheck.osNumber, nextProj, new Date().toISOString(), resRow.id]
        );

        const updated = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [resRow.id]);
        res.json({ success: true, reservation: updated, message: 'Dados de O.S. e Cliente da reserva atualizados!' });
    }));

    router.post('/reservations/:id/cancel', authenticateFleet, asyncSafe(async (req, res) => {
        const resRow = await fGet('SELECT * FROM fleet_reservations WHERE id = ?', [req.params.id]);
        if (!resRow) return res.status(404).json({ error: 'Reserva não encontrada.' });

        const isMgr = isFleetManagerUser(req.user);
        const uname = String(req.user.username || '').toLowerCase().trim();
        const drv = req.fleetDriver || null;
        const isOwner =
            (drv && resRow.driver_id === drv.id) ||
            String(resRow.driver_username || '').toLowerCase() === uname;

        if (!isMgr && !isOwner) {
            return res.status(403).json({ error: 'Somente o solicitante ou a Gestão podem cancelar esta reserva.' });
        }

        const nowIso = new Date().toISOString();
        await fRun(
            `UPDATE fleet_reservations SET status = 'CANCELLED', updated_at = ? WHERE id = ?`,
            [nowIso, resRow.id]
        );
        if (resRow.advance_id) {
            await fRun(
                `UPDATE fleet_travel_advances SET status = 'CANCELLED', updated_at = ?
                 WHERE id = ? AND status = 'PENDING_FINANCE'`,
                [nowIso, resRow.advance_id]
            );
        }
        res.json({ success: true, message: 'Reserva cancelada.' });
    }));

    // =========================================================================
    // 10A-FIN. ORÇAMENTO AUTOMÁTICO DE VIAGEM, RODÍZIO SP, APROVAÇÃO FINANCEIRA
    //          (FERNANDA CRISTINA) & PRESTAÇÃO DE CONTAS AUDITADA POR KM/GPS
    // =========================================================================
    router.get('/travel/cities', authenticateFleet, asyncSafe(async (req, res) => {
        const settings = await getSettingsMap();
        const cached = await fAll('SELECT city_label, one_way_km FROM fleet_city_routes_cache ORDER BY city_label ASC').catch(() => []);
        const knownList = travelFinance.KNOWN_CITIES_FROM_BAURU.map(c => ({
            label: `${c.city} - ${c.uf}`,
            city: c.city,
            uf: c.uf,
            oneWayKm: c.oneWayKm,
            zone: c.zone
        }));
        const knownSet = new Set(knownList.map(c => c.label.toLowerCase()));
        cached.forEach(r => {
            if (r.city_label && !knownSet.has(r.city_label.toLowerCase())) {
                knownList.push({
                    label: r.city_label,
                    oneWayKm: r.one_way_km,
                    zone: travelFinance.classifySpZone(r.city_label)
                });
            }
        });
        res.json({
            success: true,
            cities: knownList,
            travelParameters: {
                fuel_price_gasoline_brl: parseFloat(settings.fuel_price_gasoline_brl) || 6.35,
                fuel_price_diesel_brl: parseFloat(settings.fuel_price_diesel_brl) || 7.18,
                fuel_km_per_liter_flex: parseFloat(settings.fuel_km_per_liter_flex) || 12,
                fuel_km_per_liter_diesel: parseFloat(settings.fuel_km_per_liter_diesel) || 9.5,
                urban_margin_pct: parseFloat(settings.urban_margin_pct ?? 10),
                hq_tank_deduction_enabled: String(settings.hq_tank_deduction_enabled ?? '1') !== '0',
                tank_safety_reserve_pct: parseFloat(settings.tank_safety_reserve_pct ?? 18),
                meal_lunch_brl: parseFloat(settings.meal_lunch_brl ?? 50),
                meal_snack_brl: parseFloat(settings.meal_snack_brl ?? 30),
                meal_dinner_brl: parseFloat(settings.meal_dinner_brl ?? 50),
                settlement_lock_hours: parseFloat(settings.settlement_lock_hours) || 48,
                company_pix_key_return: settings.company_pix_key_return || ''
            }
        });
    }));

    router.post('/travel/quote', authenticateFleet, asyncSafe(async (req, res) => {
        const {
            vehicle_id, start_at, end_at, companions,
            need_fuel_cash, extra_requested_brl, driver_id
        } = req.body || {};

        const stopsPayload = normalizeStopsPayload(req.body || {});
        const settings = await getSettingsMap();
        const startIso = normalizeIsoTimestamp(start_at);
        const endIso = normalizeIsoTimestamp(end_at);
        const vehicles = await fAll('SELECT id, code, name, plate, fuel_type, tank_liters FROM fleet_vehicles WHERE active = 1 ORDER BY code ASC');

        // Mapa de Rodízio SP para todos os 6 veículos considerando TODAS as paradas do roteiro
        const rodizioByVehicle = {};
        if (stopsPayload.length > 0 && startIso && endIso && endIso > startIso) {
            for (const v of vehicles) {
                rodizioByVehicle[v.id] = travelFinance.evaluateSpRodizio(v.plate, stopsPayload, startIso, endIso);
            }
        }

        // Checar trava de 48h úteis para o condutor
        let targetDrv = req.fleetDriver || null;
        if (!targetDrv && driver_id) {
            targetDrv = await fGet('SELECT * FROM fleet_drivers WHERE id = ?', [parseInt(driver_id)]);
        }
        const lockCheck = await getDriverPendingSettlementLock(
            targetDrv ? targetDrv.id : null,
            targetDrv ? (targetDrv.mrp_username || targetDrv.login_key) : req.user.username,
            targetDrv ? targetDrv.full_name : getFriendlyUserName(req.user.username),
            settings
        );

        if (!stopsPayload.length) {
            return res.json({
                success: true,
                route: null,
                quote: null,
                rodizioByVehicle,
                pendingSettlementLock: lockCheck
            });
        }

        const route = await travelFinance.resolveMultiStopItinerary(stopsPayload, {
            fGet,
            fRun,
            yardLat: settings.yard_lat,
            yardLng: settings.yard_lng
        });
        if (!route.ok) {
            return res.json({
                success: false,
                error: route.error,
                rodizioByVehicle,
                pendingSettlementLock: lockCheck
            });
        }

        const chosenVeh = vehicles.find(v => v.id === parseInt(vehicle_id)) || vehicles[0] || { fuel_type: 'FLEX' };
        const companionsArr = Array.isArray(companions)
            ? companions.map(c => String(c || '').trim()).filter(Boolean).slice(0, 6)
            : [];
        const extraNum = Math.max(0, parseFloat(String(extra_requested_brl || '0').replace(',', '.')) || 0);

        const quote = (startIso && endIso && endIso > startIso)
            ? travelFinance.calculateTravelAdvanceQuote({
                oneWayKm: route.oneWayKm,
                circuitRoadKm: route.circuitRoadKm,
                isLocalBauru: route.isLocalBauru,
                startIso,
                endIso,
                vehicleFuelType: chosenVeh.fuel_type,
                vehiclePlate: chosenVeh.plate,
                vehicleTankLiters: chosenVeh.tank_liters,
                occupantsCount: 1 + companionsArr.length,
                needFuelCash: !(need_fuel_cash === false || need_fuel_cash === 0 || need_fuel_cash === '0' || need_fuel_cash === 'false'),
                extraRequestedBrl: extraNum,
                settings
            })
            : null;

        res.json({
            success: true,
            route,
            quote,
            rodizioByVehicle,
            pendingSettlementLock: lockCheck
        });
    }));

    router.get('/travel/advances', authenticateFleet, asyncSafe(async (req, res) => {
        const settings = await getSettingsMap();
        const isMgr = isFleetManagerUser(req.user);
        const drv = req.fleetDriver || null;
        const uname = String(req.user.username || '').toLowerCase().trim();

        let rows = [];
        if (isMgr && req.query.mine !== '1') {
            rows = await fAll(
                `SELECT * FROM fleet_travel_advances
                 ORDER BY
                   CASE status
                     WHEN 'PENDING_FINANCE' THEN 0
                     WHEN 'SETTLEMENT_SUBMITTED' THEN 1
                     WHEN 'DISBURSED' THEN 2
                     ELSE 3
                   END,
                   created_at DESC
                 LIMIT 200`
            );
        } else {
            rows = await fAll(
                `SELECT * FROM fleet_travel_advances
                 WHERE (? IS NOT NULL AND driver_id = ?)
                    OR LOWER(driver_username) = ?
                    OR UPPER(driver_name) = ?
                 ORDER BY created_at DESC
                 LIMIT 60`,
                [
                    drv ? drv.id : null,
                    drv ? drv.id : null,
                    uname,
                    drv ? drv.full_name.toUpperCase() : getFriendlyUserName(uname).toUpperCase()
                ]
            );
        }

        const enriched = await enrichAdvancesWithExpenses(rows, settings);
        const lockCheck = await getDriverPendingSettlementLock(
            drv ? drv.id : null,
            drv ? (drv.mrp_username || drv.login_key) : uname,
            drv ? drv.full_name : getFriendlyUserName(uname),
            settings
        );

        res.json({
            success: true,
            advances: enriched,
            pendingSettlementLock: lockCheck,
            companyPixKeyReturn: settings.company_pix_key_return || ''
        });
    }));

    router.put('/travel/advances/:id/finance-decision', authenticateFleet, requireFinanceApprover, asyncSafe(async (req, res) => {
        const adv = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [req.params.id]);
        if (!adv) return res.status(404).json({ error: 'Solicitação de adiantamento não encontrada.' });

        const { action, approved_amount_brl, finance_notes, return_pix_confirmed } = req.body || {};
        const nowIso = new Date().toISOString();
        const cleanNotes = finance_notes !== undefined ? String(finance_notes || '').trim() : adv.finance_notes;

        if (action === 'APPROVE_DISBURSE') {
            const amt = approved_amount_brl !== undefined && approved_amount_brl !== ''
                ? travelFinance.round2(parseFloat(String(approved_amount_brl).replace(',', '.')))
                : adv.total_requested_brl;
            if (isNaN(amt) || amt < 0) {
                return res.status(400).json({ error: 'Informe um valor válido em R$ para liberação do PIX.' });
            }
            await fRun(
                `UPDATE fleet_travel_advances SET
                    status = 'DISBURSED',
                    approved_amount_brl = ?,
                    finance_approved_by = ?,
                    finance_approved_at = ?,
                    finance_notes = ?,
                    updated_at = ?
                 WHERE id = ?`,
                [amt, getFriendlyUserName(req.user.username), nowIso, cleanNotes || null, nowIso, adv.id]
            );
            await recomputeTravelAdvanceAudit(adv.id);
            const updated = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [adv.id]);
            return res.json({
                success: true,
                advance: updated,
                message: `💸 Adiantamento de R$ ${amt.toFixed(2).replace('.', ',')} aprovado e liberado para ${adv.driver_name}!`
            });
        }

        if (action === 'REJECT') {
            await fRun(
                `UPDATE fleet_travel_advances SET
                    status = 'REJECTED',
                    approved_amount_brl = 0,
                    finance_approved_by = ?,
                    finance_approved_at = ?,
                    finance_notes = ?,
                    updated_at = ?
                 WHERE id = ?`,
                [getFriendlyUserName(req.user.username), nowIso, cleanNotes || 'Recusado pelo Financeiro', nowIso, adv.id]
            );
            const updated = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [adv.id]);
            return res.json({ success: true, advance: updated, message: 'Solicitação de adiantamento recusada.' });
        }

        if (action === 'SETTLE') {
            await recomputeTravelAdvanceAudit(adv.id);
            await fRun(
                `UPDATE fleet_travel_advances SET
                    status = 'SETTLED',
                    return_pix_confirmed = ?,
                    finance_notes = ?,
                    settled_by = ?,
                    settled_at = ?,
                    updated_at = ?
                 WHERE id = ?`,
                [
                    return_pix_confirmed ? 1 : adv.return_pix_confirmed,
                    cleanNotes || null,
                    getFriendlyUserName(req.user.username),
                    nowIso,
                    nowIso,
                    adv.id
                ]
            );
            const updated = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [adv.id]);
            return res.json({
                success: true,
                advance: updated,
                message: `✅ Prestação de contas de ${adv.driver_name} (${adv.dest_city}) conferida e quitada!`
            });
        }

        if (action === 'REQUEST_CORRECTION') {
            await fRun(
                `UPDATE fleet_travel_advances SET
                    status = 'DISBURSED',
                    finance_notes = ?,
                    updated_at = ?
                 WHERE id = ?`,
                [cleanNotes || 'Favor complementar cupons fiscais ou comprovante do PIX de devolução.', nowIso, adv.id]
            );
            const updated = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [adv.id]);
            return res.json({
                success: true,
                advance: updated,
                message: 'Prestação devolvida ao colaborador para complementação de comprovantes.'
            });
        }

        return res.status(400).json({ error: 'Ação financeira inválida.' });
    }));

    router.post('/travel/advances/:id/expenses', authenticateFleet, fleetUpload.single('receipt_photo'), asyncSafe(async (req, res) => {
        const disk = checkDiskSafetyBreaker();
        if (disk.breakerTripped) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(507).json({ error: 'Disjuntor de disco ativo (< 200 MB livres).' });
        }

        const adv = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [req.params.id]);
        if (!adv) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(404).json({ error: 'Adiantamento não encontrado.' });
        }
        if (adv.status === 'SETTLED' || adv.status === 'CANCELLED' || adv.status === 'REJECTED') {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(400).json({ error: 'Esta prestação de contas já foi encerrada.' });
        }

        const isMgr = isFleetManagerUser(req.user);
        const drv = req.fleetDriver || null;
        const uname = String(req.user.username || '').toLowerCase().trim();
        const isOwner = (drv && adv.driver_id === drv.id) || String(adv.driver_username || '').toLowerCase() === uname;
        if (!isMgr && !isOwner) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(403).json({ error: 'Somente o responsável pela viagem (ou o Financeiro) pode lançar cupons nesta viagem.' });
        }

        const { category, amount_brl, description } = req.body || {};
        const amt = travelFinance.round2(parseFloat(String(amount_brl || '').replace(',', '.')));
        if (isNaN(amt) || amt <= 0) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(400).json({ error: 'Informe um valor válido em R$ do cupom fiscal.' });
        }
        if (!req.file) {
            return res.status(400).json({ error: 'Tire a foto do cupom fiscal / comprovante para registrar a despesa.' });
        }

        const validCategories = ['COMBUSTIVEL', 'ALMOCO', 'CAFE_TARDE', 'JANTAR', 'ESTACIONAMENTO', 'HOTEL', 'OUTROS'];
        const cleanCat = validCategories.includes(String(category || '').toUpperCase())
            ? String(category).toUpperCase()
            : 'OUTROS';
        const nowIso = new Date().toISOString();
        const photoUrl = `/uploads_frota/${req.file.filename}`;

        await fRun(
            `INSERT INTO fleet_travel_expenses (
                advance_id, trip_id, category, amount_brl, description, receipt_photo_url, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                adv.id,
                adv.trip_id || null,
                cleanCat,
                amt,
                description ? String(description).trim() : null,
                photoUrl,
                req.user.username,
                nowIso
            ]
        );

        const updated = await recomputeTravelAdvanceAudit(adv.id);
        res.json({
            success: true,
            advance: updated,
            message: `🧾 Cupom de R$ ${amt.toFixed(2).replace('.', ',')} registrado com sucesso!`
        });
    }));

    router.delete('/travel/expenses/:expenseId', authenticateFleet, asyncSafe(async (req, res) => {
        const exp = await fGet('SELECT * FROM fleet_travel_expenses WHERE id = ?', [req.params.expenseId]);
        if (!exp) return res.status(404).json({ error: 'Despesa não encontrada.' });
        const adv = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [exp.advance_id]);
        if (!adv || adv.status === 'SETTLED') {
            return res.status(400).json({ error: 'Não é possível remover cupons de uma prestação já quitada.' });
        }

        const isMgr = isFleetManagerUser(req.user);
        const drv = req.fleetDriver || null;
        const uname = String(req.user.username || '').toLowerCase().trim();
        const isOwner = (drv && adv.driver_id === drv.id) || String(adv.driver_username || '').toLowerCase() === uname;
        if (!isMgr && !isOwner) {
            return res.status(403).json({ error: 'Sem permissão para excluir este cupom.' });
        }

        if (exp.receipt_photo_url) safeDeletePhotoFile(exp.receipt_photo_url);
        await fRun('DELETE FROM fleet_travel_expenses WHERE id = ?', [exp.id]);
        const updated = await recomputeTravelAdvanceAudit(adv.id);
        res.json({ success: true, advance: updated, message: 'Cupom removido.' });
    }));

    router.post('/travel/advances/:id/submit-settlement', authenticateFleet, fleetUpload.single('return_pix_photo'), asyncSafe(async (req, res) => {
        const adv = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [req.params.id]);
        if (!adv) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(404).json({ error: 'Adiantamento não encontrado.' });
        }
        if (!['DISBURSED', 'SETTLEMENT_SUBMITTED'].includes(adv.status)) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(400).json({ error: 'Este adiantamento ainda não foi desembolsado ou já está quitado.' });
        }

        const isMgr = isFleetManagerUser(req.user);
        const drv = req.fleetDriver || null;
        const uname = String(req.user.username || '').toLowerCase().trim();
        const isOwner = (drv && adv.driver_id === drv.id) || String(adv.driver_username || '').toLowerCase() === uname;
        if (!isMgr && !isOwner) {
            cleanupUploadedFiles(req.file ? [req.file] : []);
            return res.status(403).json({ error: 'Somente o responsável pela viagem pode enviar esta prestação de contas.' });
        }

        await recomputeTravelAdvanceAudit(adv.id);
        const nowIso = new Date().toISOString();
        const pixPhotoUrl = req.file ? `/uploads_frota/${req.file.filename}` : adv.return_pix_photo_url;
        const notes = req.body && req.body.settlement_notes ? String(req.body.settlement_notes).trim() : adv.settlement_notes;

        await fRun(
            `UPDATE fleet_travel_advances SET
                status = 'SETTLEMENT_SUBMITTED',
                return_pix_photo_url = ?,
                settlement_notes = ?,
                settlement_submitted_at = ?,
                updated_at = ?
             WHERE id = ?`,
            [pixPhotoUrl || null, notes || null, nowIso, nowIso, adv.id]
        );

        const updated = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [adv.id]);
        res.json({
            success: true,
            advance: updated,
            message: '✅ Prestação de contas enviada para conferência do Financeiro (Fernanda Cristina)!'
        });
    }));

    router.delete('/travel/advances/:id', authenticateFleet, requireMasterFleetAdmin, asyncSafe(async (req, res) => {
        const adv = await fGet('SELECT * FROM fleet_travel_advances WHERE id = ?', [req.params.id]);
        if (!adv) return res.status(404).json({ error: 'Adiantamento não encontrado.' });

        const exps = await fAll('SELECT receipt_photo_url FROM fleet_travel_expenses WHERE advance_id = ?', [adv.id]);
        exps.forEach(e => { if (e.receipt_photo_url) safeDeletePhotoFile(e.receipt_photo_url); });
        if (adv.return_pix_photo_url) safeDeletePhotoFile(adv.return_pix_photo_url);

        await fRun('DELETE FROM fleet_travel_expenses WHERE advance_id = ?', [adv.id]);
        await fRun('UPDATE fleet_trips SET advance_id = NULL WHERE advance_id = ?', [adv.id]);

        if (adv.reservation_id && req.query.delete_reservation === '1') {
            await fRun('DELETE FROM fleet_reservations WHERE id = ? AND fulfilled_trip_id IS NULL', [adv.reservation_id]);
        } else if (adv.reservation_id) {
            await fRun('UPDATE fleet_reservations SET advance_id = NULL WHERE id = ?', [adv.reservation_id]);
        }

        await fRun('DELETE FROM fleet_travel_advances WHERE id = ?', [adv.id]);
        res.json({ success: true, message: '🗑️ Registro de adiantamento excluído permanentemente.' });
    }));

    // 10B. Gestão de Condutores Habilitados & CNH (Tecfag e Valem)
    router.get('/drivers', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const rawDrivers = await fAll('SELECT * FROM fleet_drivers ORDER BY active DESC, full_name ASC');
        const drivers = rawDrivers.map(d => {
            const cnh = computeCnhStatus(d.cnh_expiry_date);
            const { pin_hash, ...safe } = d;
            return Object.assign(safe, { cnh_status: cnh.status, cnh_days_left: cnh.daysLeft });
        });
        res.json({ success: true, drivers });
    }));

    router.post('/drivers', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const {
            full_name, cpf, rg, cnh_number, cnh_category, cnh_issue_date, cnh_expiry_date,
            first_license_date, birth_date, uf_city, company, department, phone, mrp_username, login_key, custom_pin
        } = req.body;

        const cleanCpf = String(cpf || '').replace(/\D/g, '');
        if (!full_name || cleanCpf.length !== 11 || !cnh_number || !cnh_expiry_date) {
            return res.status(400).json({ error: 'Nome completo, CPF (11 dígitos), Nº Registro CNH e Data de Validade da CNH são obrigatórios.' });
        }

        let finalLoginKey = String(login_key || '').toLowerCase().trim().replace(/[^a-z0-9._-]/g, '');
        if (!finalLoginKey) {
            finalLoginKey = String(full_name).trim().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').split(/\s+/)[0].replace(/[^a-z0-9]/g, '');
        }
        const conflict = await fGet('SELECT id FROM fleet_drivers WHERE LOWER(login_key) = ?', [finalLoginKey]);
        if (conflict) {
            finalLoginKey = `${finalLoginKey}.${cleanCpf.slice(0, 3)}`;
        }

        const pinPlain = (custom_pin && String(custom_pin).trim()) ? String(custom_pin).trim() : cleanCpf.slice(0, 6);
        const now = new Date().toISOString();

        const r = await fRun(
            `INSERT INTO fleet_drivers (
                login_key, full_name, cpf, rg, cnh_number, cnh_category,
                cnh_issue_date, cnh_expiry_date, first_license_date, birth_date, uf_city,
                company, department, phone, mrp_username, pin_hash, active, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            [
                finalLoginKey, String(full_name).toUpperCase().trim(), cleanCpf, rg || null,
                String(cnh_number).replace(/\D/g, ''), String(cnh_category || 'B').toUpperCase().trim(),
                cnh_issue_date || null, cnh_expiry_date, first_license_date || null, birth_date || null, uf_city || null,
                company || 'TECFAG', department || 'Operacional', phone || null, mrp_username ? String(mrp_username).trim() : null,
                hashFleetPin(pinPlain), now, now
            ]
        );

        res.json({ success: true, id: r.lastID, login_key: finalLoginKey, initial_pin: pinPlain });
    }));

    router.put('/drivers/:id', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const drv = await fGet('SELECT * FROM fleet_drivers WHERE id = ?', [req.params.id]);
        if (!drv) return res.status(404).json({ error: 'Condutor não encontrado.' });

        const {
            full_name, cpf, rg, cnh_number, cnh_category, cnh_expiry_date,
            company, department, phone, mrp_username, login_key, active, new_pin
        } = req.body;

        const cleanCpf = cpf ? String(cpf).replace(/\D/g, '') : drv.cpf;
        const nextPinHash = (new_pin && String(new_pin).trim()) ? hashFleetPin(new_pin) : drv.pin_hash;

        await fRun(
            `UPDATE fleet_drivers SET
                login_key = ?, full_name = ?, cpf = ?, rg = ?, cnh_number = ?, cnh_category = ?, cnh_expiry_date = ?,
                company = ?, department = ?, phone = ?, mrp_username = ?, pin_hash = ?, active = ?, updated_at = ?
             WHERE id = ?`,
            [
                login_key ? String(login_key).toLowerCase().trim() : drv.login_key,
                full_name ? String(full_name).toUpperCase().trim() : drv.full_name,
                cleanCpf,
                rg !== undefined ? rg : drv.rg,
                cnh_number ? String(cnh_number).replace(/\D/g, '') : drv.cnh_number,
                cnh_category ? String(cnh_category).toUpperCase().trim() : drv.cnh_category,
                cnh_expiry_date || drv.cnh_expiry_date,
                company || drv.company,
                department !== undefined ? department : drv.department,
                phone !== undefined ? phone : drv.phone,
                mrp_username !== undefined ? (mrp_username ? String(mrp_username).trim() : null) : drv.mrp_username,
                nextPinHash,
                active !== undefined ? (active ? 1 : 0) : drv.active,
                new Date().toISOString(),
                drv.id
            ]
        );
        res.json({ success: true });
    }));

    router.delete('/drivers/:id', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        await fRun('DELETE FROM fleet_drivers WHERE id = ?', [req.params.id]);
        res.json({ success: true });
    }));

    // 11. Listagem filtrável de viagens & detalhe completo Antes x Depois
    router.get('/trips', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { vehicle_id, driver, status, only_damage, project_code, date_from, date_to } = req.query;
        const clauses = ['1=1'];
        const params = [];

        if (vehicle_id && vehicle_id !== 'ALL') {
            clauses.push('vehicle_id = ?');
            params.push(parseInt(vehicle_id));
        }
        if (status && status !== 'ALL') {
            clauses.push('status = ?');
            params.push(status);
        }
        if (only_damage === '1') {
            clauses.push('(has_damage = 1 OR keep_forever = 1)');
        }
        if (driver && driver.trim()) {
            clauses.push("(LOWER(driver_name) LIKE ? OR LOWER(driver_username) LIKE ? OR LOWER(destination) LIKE ? OR COALESCE(os_number, '') LIKE ?)");
            const term = `%${driver.trim().toLowerCase()}%`;
            params.push(term, term, term, term);
        }
        if (project_code && project_code.trim()) {
            clauses.push('LOWER(project_code) LIKE ?');
            params.push(`%${project_code.trim().toLowerCase()}%`);
        }
        if (date_from) {
            clauses.push('checkout_at >= ?');
            params.push(`${date_from}T00:00:00`);
        }
        if (date_to) {
            clauses.push('checkout_at <= ?');
            params.push(`${date_to}T23:59:59`);
        }

        const trips = await fAll(
            `SELECT * FROM fleet_trips WHERE ${clauses.join(' AND ')} ORDER BY checkout_at DESC LIMIT 200`,
            params
        );
        res.json({ success: true, trips });
    }));

    router.get('/trips/:id', authenticateFleet, asyncSafe(async (req, res) => {
        const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [req.params.id]);
        if (!trip) return res.status(404).json({ error: 'Viagem não encontrada.' });
        const fuelLogs = await fAll('SELECT * FROM fleet_fuel_logs WHERE trip_id = ? ORDER BY created_at ASC', [trip.id]);
        const points = await fAll('SELECT * FROM fleet_telemetry_points WHERE trip_id = ? ORDER BY recorded_at ASC', [trip.id]);
        res.json({ success: true, trip, fuelLogs, points });
    }));

    // 12. BUSCADOR INSTANTÂNEO DE MULTA POR DATA E HORA ("Quem estava com o carro neste minuto?")
    router.get('/fine-lookup', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { vehicle_id, datetime } = req.query;
        if (!vehicle_id || !datetime) {
            return res.status(400).json({ error: 'Selecione o veículo e a data/hora da infração.' });
        }

        const targetDate = new Date(datetime);
        if (isNaN(targetDate.getTime())) {
            return res.status(400).json({ error: 'Data/hora inválida.' });
        }
        const targetIso = targetDate.toISOString();

        // Viagem exata que cobria aquele instante
        const exactTrip = await fGet(
            `SELECT * FROM fleet_trips
             WHERE vehicle_id = ?
               AND checkout_at <= ?
               AND (checkin_at IS NULL OR checkin_at >= ?)
             ORDER BY checkout_at DESC LIMIT 1`,
            [parseInt(vehicle_id), targetIso, targetIso]
        );

        // Viagens imediatamente anterior e posterior (caso relógio do radar tenha diferença de poucos minutos)
        const prevTrip = await fGet(
            `SELECT * FROM fleet_trips WHERE vehicle_id = ? AND checkin_at < ? ORDER BY checkin_at DESC LIMIT 1`,
            [parseInt(vehicle_id), targetIso]
        );
        const nextTrip = await fGet(
            `SELECT * FROM fleet_trips WHERE vehicle_id = ? AND checkout_at > ? ORDER BY checkout_at ASC LIMIT 1`,
            [parseInt(vehicle_id), targetIso]
        );

        // Ponto de telemetria GPS mais próximo daquele minuto
        const nearestTelemetry = await fGet(
            `SELECT *, ABS(strftime('%s', recorded_at) - strftime('%s', ?)) AS diff_sec
             FROM fleet_telemetry_points
             WHERE vehicle_id = ?
             ORDER BY diff_sec ASC LIMIT 1`,
            [targetIso, parseInt(vehicle_id)]
        );

        res.json({
            success: true,
            queriedIso: targetIso,
            exactTrip: exactTrip || null,
            nearbyTrips: [prevTrip, nextTrip].filter(Boolean),
            nearestTelemetry: (nearestTelemetry && nearestTelemetry.diff_sec <= 3600) ? nearestTelemetry : null
        });
    }));

    // 13. Multas, Manutenções & Abastecimentos (Listagem e Cadastro)
    router.get('/fines', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const records = await fAll(
            `SELECT f.*, v.name AS vehicle_name
             FROM fleet_fines_occurrences f
             LEFT JOIN fleet_vehicles v ON f.vehicle_id = v.id
             ORDER BY f.occurred_at DESC LIMIT 200`
        );
        const fuelLogs = await fAll(
            `SELECT fl.*, v.name AS vehicle_name
             FROM fleet_fuel_logs fl
             LEFT JOIN fleet_vehicles v ON fl.vehicle_id = v.id
             ORDER BY fl.created_at DESC LIMIT 150`
        );
        res.json({ success: true, records, fuelLogs });
    }));

    router.post('/fines', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const {
            vehicle_id, record_type, occurred_at, matched_trip_id, responsible_driver,
            title, location, amount_brl, points_cnh, km_at_service, next_oil_km, status, notes
        } = req.body;

        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [vehicle_id]);
        if (!veh) return res.status(404).json({ error: 'Veículo não encontrado.' });
        if (!title || !occurred_at) return res.status(400).json({ error: 'Descrição e data/hora são obrigatórios.' });

        const isoOccurred = new Date(occurred_at).toISOString();
        const now = new Date().toISOString();

        const r = await fRun(
            `INSERT INTO fleet_fines_occurrences (
                vehicle_id, plate, record_type, occurred_at, matched_trip_id, responsible_driver,
                title, location, amount_brl, points_cnh, km_at_service, status, notes, created_by, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                veh.id, veh.plate, record_type || 'MULTA', isoOccurred,
                matched_trip_id || null, responsible_driver || null,
                title, location || null, parseFloat(amount_brl) || 0, parseInt(points_cnh) || 0,
                km_at_service ? parseInt(km_at_service) : null, status || 'PENDENTE', notes || null,
                req.user.username, now
            ]
        );

        // Se for manutenção com nova meta de troca de óleo informada, já atualiza o veículo!
        if (record_type === 'MANUTENCAO' && next_oil_km) {
            await fRun('UPDATE fleet_vehicles SET next_oil_km = ?, updated_at = ? WHERE id = ?', [
                parseInt(next_oil_km), now, veh.id
            ]);
        }

        res.json({ success: true, id: r.lastID });
    }));

    router.put('/fines/:id', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { status, responsible_driver, notes } = req.body;
        await fRun(
            `UPDATE fleet_fines_occurrences SET
                status = COALESCE(?, status),
                responsible_driver = COALESCE(?, responsible_driver),
                notes = COALESCE(?, notes)
             WHERE id = ?`,
            [status || null, responsible_driver || null, notes !== undefined ? notes : null, req.params.id]
        );
        res.json({ success: true });
    }));

    router.delete('/fines/:id', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        await fRun('DELETE FROM fleet_fines_occurrences WHERE id = ?', [req.params.id]);
        res.json({ success: true });
    }));

    // 14. Alertas e Configurações
    router.put('/alerts/:id/resolve', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        await fRun(
            `UPDATE fleet_alerts SET resolved = 1, resolved_by = ?, resolved_at = ? WHERE id = ?`,
            [req.user.username, new Date().toISOString(), req.params.id]
        );
        res.json({ success: true });
    }));

    router.put('/settings', authenticateFleet, requireSettingsEditor, asyncSafe(async (req, res) => {
        const fleetKeys = ['yard_name', 'yard_lat', 'yard_lng', 'yard_radius_meters', 'default_speed_limit_kmh', 'photo_retention_days'];
        const financeKeys = [
            'fuel_price_gasoline_brl', 'fuel_price_diesel_brl',
            'fuel_km_per_liter_flex', 'fuel_km_per_liter_diesel',
            'urban_margin_pct', 'hq_tank_deduction_enabled', 'tank_safety_reserve_pct',
            'meal_lunch_brl', 'meal_snack_brl',
            'meal_dinner_brl', 'meal_breakfast_brl',
            'settlement_lock_hours', 'company_pix_key_return'
        ];
        if (canManageVehiclesAndReservations(req.user)) {
            for (const k of fleetKeys) {
                if (req.body[k] !== undefined) {
                    await fRun('INSERT OR REPLACE INTO fleet_settings (key, value) VALUES (?, ?)', [k, String(req.body[k]).trim()]);
                }
            }
            if (typeof req.body.flespi_token === 'string' && req.body.flespi_token.trim()) {
                const cleanTok = req.body.flespi_token.trim().replace(/^FlespiToken\s+/i, '').trim();
                await fRun("INSERT OR REPLACE INTO fleet_settings (key, value) VALUES ('flespi_token', ?)", [cleanTok]);
            } else if (req.body.clear_flespi_token) {
                await fRun("DELETE FROM fleet_settings WHERE key = 'flespi_token'");
            }
            if (req.body.regenerate_secret) {
                const newSec = crypto.randomBytes(12).toString('hex');
                await fRun("INSERT OR REPLACE INTO fleet_settings (key, value) VALUES ('webhook_secret', ?)", [newSec]);
            }
        }
        if (canApproveTravelFinance(req.user) || canManageVehiclesAndReservations(req.user)) {
            for (const k of financeKeys) {
                if (req.body[k] !== undefined) {
                    const cleanVal = String(req.body[k]).trim().replace(',', k === 'company_pix_key_return' ? ',' : '.');
                    await fRun('INSERT OR REPLACE INTO fleet_settings (key, value) VALUES (?, ?)', [k, cleanVal]);
                }
            }
        }
        const settings = await getSettingsMap();
        res.json({ success: true, settings: sanitizeSettingsForClient(settings) });
    }));

    // 15. Consulta de Rota / Trecho Percorrido no Mapa (por veículo + data ou por viagem específica)
    router.get('/telemetry/route', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { vehicle_id, date, trip_id } = req.query;
        let points = [];
        let matchingTrips = [];

        if (trip_id) {
            const trip = await fGet('SELECT * FROM fleet_trips WHERE id = ?', [parseInt(trip_id)]);
            if (trip) {
                matchingTrips = [trip];
                points = await fAll(
                    `SELECT * FROM fleet_telemetry_points
                     WHERE trip_id = ? OR (vehicle_id = ? AND recorded_at >= ? AND recorded_at <= ?)
                     ORDER BY recorded_at ASC`,
                    [trip.id, trip.vehicle_id, trip.checkout_at, trip.checkin_at || new Date().toISOString()]
                );
            }
        } else if (vehicle_id && date) {
            const brtStart = new Date(`${date}T00:00:00.000-03:00`);
            const brtEnd = new Date(`${date}T23:59:59.999-03:00`);
            const startDay = !isNaN(brtStart.getTime()) ? brtStart.toISOString() : `${date}T00:00:00`;
            const endDay = !isNaN(brtEnd.getTime()) ? brtEnd.toISOString() : `${date}T23:59:59.999Z`;
            points = await fAll(
                `SELECT * FROM fleet_telemetry_points
                 WHERE vehicle_id = ? AND recorded_at >= ? AND recorded_at <= ?
                 ORDER BY recorded_at ASC`,
                [parseInt(vehicle_id), startDay, endDay]
            );
            matchingTrips = await fAll(
                `SELECT id, driver_name, purpose_type, destination, os_number, checkout_at, checkin_at, start_km, end_km, distance_km, max_speed_kmh
                 FROM fleet_trips
                 WHERE vehicle_id = ? AND checkout_at <= ? AND (checkin_at IS NULL OR checkin_at >= ?)
                 ORDER BY checkout_at ASC`,
                [parseInt(vehicle_id), endDay, startDay]
            );
        }

        // Se houver pontos reais de alta precisão do rastreador 4G, ignora os pontos aproximados de antena/Wi-Fi do celular (*_MOBILE)
        // para não criar linhas retas falsas no mapa ao desenhar o trajeto rua a rua
        const hasTracker4gPoints = points.some(p => String(p.source || '').startsWith('TRACKER_'));
        if (hasTracker4gPoints) {
            points = points.filter(p => String(p.source || '').startsWith('TRACKER_'));
        }

        let maxSpeed = 0;
        let sumMeters = 0;
        let prevPt = null;
        points.forEach(p => {
            if ((p.speed_kmh || 0) > maxSpeed) maxSpeed = p.speed_kmh;
            if (prevPt && !(p.recorded_at === prevPt.recorded_at && p.lat === prevPt.lat && p.lng === prevPt.lng)) {
                const dist = haversineMeters(prevPt.lat, prevPt.lng, p.lat, p.lng);
                if (dist !== null && dist >= 0) {
                    const dtSec = Math.max(1, (new Date(p.recorded_at).getTime() - new Date(prevPt.recorded_at).getTime()) / 1000);
                    const impliedKmh = (dist / dtSec) * 3.6;
                    const moving = dist >= 12 || (Number(p.speed_kmh) || 0) >= 3 || (Number(prevPt.speed_kmh) || 0) >= 3;
                    if (impliedKmh <= 220 && moving) sumMeters += dist;
                }
            }
            prevPt = p;
        });

        res.json({
            success: true,
            points,
            matchingTrips,
            summary: {
                pointsCount: points.length,
                routeDistanceKm: Math.round((sumMeters / 1000) * 10) / 10,
                maxSpeedKmh: Math.round(maxSpeed * 10) / 10,
                firstAt: points.length > 0 ? points[0].recorded_at : null,
                lastAt: points.length > 0 ? points[points.length - 1].recorded_at : null
            }
        });
    }));

    // 16. Processador unificado de telemetria 4G (Flespi HTTP Stream / Traccar Webhook / JSON)
    async function ingestTelemetryPacket(pkt, settings) {
        // Extrair IMEI ou Placa de diferentes formatos (Flespi, Traccar, Genérico)
        const imei = String(
            pkt.ident ||
            pkt.imei ||
            (pkt.device && pkt.device.uniqueId) ||
            ''
        ).trim();
        const plateRaw = String(pkt.plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

        let veh = null;
        if (imei) {
            veh = await fGet('SELECT * FROM fleet_vehicles WHERE tracker_imei = ? AND active = 1', [imei]);
        }
        if (!veh && plateRaw) {
            veh = await fGet('SELECT * FROM fleet_vehicles WHERE plate = ? AND active = 1', [plateRaw]);
        }
        if (!veh) return { skipped: true, reason: 'vehicle_not_matched' };

        const pos = pkt.position || pkt;
        const lat = parseFloat(pos['position.latitude'] ?? pos.latitude ?? pos.lat);
        const lng = parseFloat(pos['position.longitude'] ?? pos.longitude ?? pos.lng);
        const hasValidCoords = !isNaN(lat) && !isNaN(lng) && !(lat === 0 && lng === 0);

        const ignRaw = pkt['engine.ignition.status'] ?? pkt['din.1'] ?? (pos.attributes && pos.attributes.ignition) ?? pkt.ignition;
        const doutRaw = pkt['dout.1'] ?? pkt['output.status.1'] ?? (typeof pkt.dout === 'number' ? (pkt.dout & 1) : undefined);
        const nextDout1 = doutRaw === undefined ? veh.last_dout1 : (doutRaw ? 1 : 0);
        let recordedAt = new Date().toISOString();
        if (pkt.timestamp && typeof pkt.timestamp === 'number') {
            recordedAt = new Date(pkt.timestamp > 1e12 ? pkt.timestamp : pkt.timestamp * 1000).toISOString();
        } else if (pos.fixTime || pkt.recorded_at) {
            const d = new Date(pos.fixTime || pkt.recorded_at);
            if (!isNaN(d.getTime())) recordedAt = d.toISOString();
        }

        const isOutOfOrderHistorical = Boolean(
            veh.last_telemetry_at &&
            (new Date(recordedAt).getTime() < new Date(veh.last_telemetry_at).getTime() - 5000)
        );
        const isStaleBufferPacket = (Date.now() - new Date(recordedAt).getTime()) > 20 * 60 * 1000;

        if (!hasValidCoords) {
            if (!isOutOfOrderHistorical) {
                const ignHeartbeat = ignRaw === undefined ? veh.last_ignition : (ignRaw ? 1 : 0);
                await fRun(
                    `UPDATE fleet_vehicles SET last_speed_kmh = 0, last_ignition = ?, last_dout1 = ?, last_telemetry_at = ?, updated_at = ? WHERE id = ?`,
                    [ignHeartbeat, nextDout1, recordedAt, new Date().toISOString(), veh.id]
                );
            }
            return { ok: true, heartbeat_only: true, out_of_order: isOutOfOrderHistorical, vehicle_id: veh.id, plate: veh.plate };
        }

        // No Traccar position.speed vem em nós (knots); no Flespi/J16 vem em km/h
        let speedKmh = 0;
        if (pkt.device && pkt.position && pkt.position.speed !== undefined && pkt.speed_kmh === undefined) {
            speedKmh = parseFloat(pkt.position.speed) * 1.852;
        } else {
            speedKmh = parseFloat(pos['position.speed'] ?? pos.speed_kmh ?? pos.speed ?? 0);
        }
        if (isNaN(speedKmh) || speedKmh < 0) speedKmh = 0;
        speedKmh = Math.round(speedKmh * 10) / 10;

        const heading = parseFloat(pos['position.direction'] ?? pos.course ?? pos.heading ?? 0) || 0;
        const ignition = ignRaw === undefined ? (speedKmh > 2 ? 1 : veh.last_ignition) : (ignRaw ? 1 : 0);

        const source = pkt._source || (pkt.ident ? 'TRACKER_FLESPI' : (pkt.device ? 'TRACKER_TRACCAR' : 'TRACKER_4G'));

        // Filtro anti-inchaço: se o carro está parado com ignição desligada no mesmo ponto (< 20m) em menos de 30 min, só atualiza o heartbeat!
        let shouldInsertPoint = true;
        if (!isOutOfOrderHistorical && speedKmh < 2 && ignition === 0 && veh.last_ignition === 0 && veh.last_lat && veh.last_lng && veh.last_telemetry_at) {
            const dist = haversineMeters(veh.last_lat, veh.last_lng, lat, lng);
            const ageMs = Date.now() - new Date(veh.last_telemetry_at).getTime();
            if (dist !== null && dist < 20 && ageMs < 30 * 60 * 1000) {
                shouldInsertPoint = false;
            }
        }

        // Só atualiza a posição "Ao Vivo" do veículo se o pacote for mais recente que o último recebido
        // (evita que descarga FIFO de memória offline antiga volte o pino do carro para horas/dias atrás)
        if (!isOutOfOrderHistorical) {
            await fRun(
                `UPDATE fleet_vehicles SET
                    last_lat = ?, last_lng = ?, last_speed_kmh = ?, last_ignition = ?, last_dout1 = ?, last_telemetry_at = ?, updated_at = ?
                 WHERE id = ?`,
                [lat, lng, speedKmh, ignition, nextDout1, recordedAt, new Date().toISOString(), veh.id]
            );
        }

        if (shouldInsertPoint) {
            await fRun(
                `INSERT INTO fleet_telemetry_points (vehicle_id, trip_id, recorded_at, lat, lng, speed_kmh, heading, ignition, source, event_type)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [
                    veh.id,
                    (!isOutOfOrderHistorical && !isStaleBufferPacket) ? (veh.current_trip_id || null) : null,
                    recordedAt,
                    lat,
                    lng,
                    speedKmh,
                    heading,
                    ignition,
                    source,
                    speedKmh > (veh.speed_limit_kmh || 110) ? 'SPEEDING' : 'POSITION'
                ]
            );
        }

        // Se for pacote antigo de descarga de buffer offline (> 20 min ou fora de ordem), não dispara alertas de estado atual
        if (isOutOfOrderHistorical || isStaleBufferPacket) {
            return { ok: true, historical_buffer: true, vehicle_id: veh.id, plate: veh.plate };
        }

        // Atualizar velocidade máxima da viagem ativa e gerar alerta de excesso de velocidade
        const limitKmh = veh.speed_limit_kmh || parseInt(settings.default_speed_limit_kmh) || 110;
        if (veh.current_trip_id && speedKmh > 0) {
            await fRun(
                `UPDATE fleet_trips SET max_speed_kmh = MAX(COALESCE(max_speed_kmh, 0), ?) WHERE id = ?`,
                [speedKmh, veh.current_trip_id]
            );
        }

        if (speedKmh > limitKmh) {
            const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
            const recentSpeedAlert = await fGet(
                `SELECT id FROM fleet_alerts
                 WHERE vehicle_id = ? AND alert_type = 'SPEEDING' AND created_at > ?`,
                [veh.id, tenMinAgo]
            );
            if (!recentSpeedAlert) {
                if (veh.current_trip_id) {
                    await fRun('UPDATE fleet_trips SET speed_alerts_count = COALESCE(speed_alerts_count, 0) + 1 WHERE id = ?', [veh.current_trip_id]);
                }
                await fRun(
                    `INSERT INTO fleet_alerts (vehicle_id, trip_id, plate, alert_type, severity, title, description, driver_name, created_at)
                     VALUES (?, ?, ?, 'SPEEDING', 'CRITICAL', ?, ?, ?, ?)`,
                    [
                        veh.id,
                        veh.current_trip_id || null,
                        veh.plate,
                        `Excesso de velocidade: ${Math.round(speedKmh)} km/h (${veh.plate})`,
                        `${veh.name} atingiu ${Math.round(speedKmh)} km/h (limite configurado: ${limitKmh} km/h). Condutor registrado: ${veh.current_driver_name || 'Sem Check-in!'}.`,
                        veh.current_driver_name || 'Não identificado',
                        recordedAt
                    ]
                );
            }
        }

        // Regra de Ouro: Ignição ligada e veículo saiu da Cerca Virtual do Pátio Tecfag SEM Check-in de motorista!
        if (!veh.current_trip_id && veh.status === 'NO_PATIO' && speedKmh > 12 && settings.yard_lat && settings.yard_lng) {
            const distFromYard = haversineMeters(parseFloat(settings.yard_lat), parseFloat(settings.yard_lng), lat, lng);
            const radius = parseFloat(settings.yard_radius_meters) || 200;
            if (distFromYard !== null && distFromYard > radius) {
                const thirtyMinAgo = new Date(Date.now() - 30 * 60 * 1000).toISOString();
                const recentNoCheckin = await fGet(
                    `SELECT id FROM fleet_alerts
                     WHERE vehicle_id = ? AND alert_type = 'NO_CHECKIN_DEPARTURE' AND created_at > ?`,
                    [veh.id, thirtyMinAgo]
                );
                if (!recentNoCheckin) {
                    await fRun(
                        `INSERT INTO fleet_alerts (vehicle_id, plate, alert_type, severity, title, description, created_at)
                         VALUES (?, ?, 'NO_CHECKIN_DEPARTURE', 'CRITICAL', ?, ?, ?)`,
                        [
                            veh.id,
                            veh.plate,
                            `🚨 Saída do pátio SEM Check-in (${veh.plate})`,
                            `O rastreador detectou ${veh.name} em movimento (${Math.round(speedKmh)} km/h) a ${Math.round(distFromYard)}m do pátio sem que nenhum motorista tenha lido o QR Code!`,
                            recordedAt
                        ]
                    );
                }
            }
        }

        // Proteção contra Esquecimento de QR Code na Entrega (Viagem Ativa retornando ao Pátio Tecfag):
        if (veh.current_trip_id && settings.yard_lat && settings.yard_lng) {
            const distYardActive = haversineMeters(parseFloat(settings.yard_lat), parseFloat(settings.yard_lng), lat, lng);
            const radiusActive = parseFloat(settings.yard_radius_meters) || 220;
            if (distYardActive !== null) {
                const activeTrip = await fGet(
                    'SELECT id, left_yard_at, yard_parked_since_at, gps_yard_arrival_at, forgotten_checkin_at FROM fleet_trips WHERE id = ?',
                    [veh.current_trip_id]
                );
                if (activeTrip) {
                    if (distYardActive > radiusActive + 70) {
                        // Carro saiu efetivamente da sede -> marca left_yard_at e limpa timer de estacionado no pátio
                        if (!activeTrip.left_yard_at || activeTrip.yard_parked_since_at) {
                            await fRun(
                                `UPDATE fleet_trips SET
                                    left_yard_at = COALESCE(left_yard_at, ?),
                                    yard_parked_since_at = NULL
                                 WHERE id = ?`,
                                [recordedAt, activeTrip.id]
                            );
                        }
                    } else if (activeTrip.left_yard_at && distYardActive <= radiusActive + 30) {
                        // Carro JÁ tinha saído em viagem e está de volta dentro do pátio da sede!
                        if (ignition === 0 && speedKmh < 2) {
                            if (!activeTrip.yard_parked_since_at) {
                                await fRun(
                                    `UPDATE fleet_trips SET
                                        yard_parked_since_at = ?,
                                        gps_yard_arrival_at = COALESCE(gps_yard_arrival_at, ?)
                                     WHERE id = ?`,
                                    [recordedAt, recordedAt, activeTrip.id]
                                );
                            }
                            await checkForgottenYardReturns();
                        } else if (ignition === 1 && !activeTrip.forgotten_checkin_at && activeTrip.yard_parked_since_at) {
                            // Só encostou rápido no pátio e ligou a chave de novo antes dos 20 min -> reinicia contagem
                            await fRun('UPDATE fleet_trips SET yard_parked_since_at = NULL WHERE id = ?', [activeTrip.id]);
                        }
                    }
                }
            }
        }

        return { ok: true, vehicle_id: veh.id, plate: veh.plate };
    }

    router.post('/webhook/telemetry/:secret', asyncSafe(async (req, res) => {
        const settings = await getSettingsMap();
        if (!settings.webhook_secret || req.params.secret !== settings.webhook_secret) {
            return res.status(401).json({ error: 'Token de webhook inválido.' });
        }

        const payload = Array.isArray(req.body) ? req.body : (Array.isArray(req.body.result) ? req.body.result : [req.body]);
        let processed = 0;
        for (const item of payload) {
            if (item && typeof item === 'object') {
                const r = await ingestTelemetryPacket(item, settings);
                if (r.ok) processed++;
            }
        }
        res.json({ success: true, processed });
    }));

    // 17. Simulador de Trecho/Velocidade no Mapa (para testar o mapa hoje antes dos rastreadores chegarem, com limpeza em 1 clique)
    router.post('/telemetry/simulate', authenticateFleet, requireFleetManager, asyncSafe(async (req, res) => {
        const { action, vehicle_id } = req.body;
        if (action === 'CLEAR') {
            await fRun("DELETE FROM fleet_telemetry_points WHERE source = 'SIMULACAO_TESTE'");
            await fRun("DELETE FROM fleet_alerts WHERE description LIKE '%[SIMULAÇÃO]%'");
            await fRun(`
                UPDATE fleet_vehicles
                SET last_telemetry_at = NULL, last_speed_kmh = 0, last_ignition = 0
                WHERE last_telemetry_at IS NOT NULL
                  AND id NOT IN (SELECT DISTINCT vehicle_id FROM fleet_telemetry_points WHERE source LIKE 'TRACKER_%')
            `);
            return res.json({ success: true, message: 'Dados de simulação removidos com sucesso.' });
        }

        const veh = await fGet('SELECT * FROM fleet_vehicles WHERE id = ?', [vehicle_id]);
        if (!veh) return res.status(404).json({ error: 'Selecione um veículo para simular.' });

        const settings = await getSettingsMap();
        const baseLat = parseFloat(settings.yard_lat) || -22.3145; // Região Bauru/Interior SP como base padrão
        const baseLng = parseFloat(settings.yard_lng) || -49.0587;
        const todayDate = new Date().toISOString().split('T')[0];

        await fRun("DELETE FROM fleet_telemetry_points WHERE vehicle_id = ? AND source = 'SIMULACAO_TESTE'", [veh.id]);

        const sampleSteps = [
            { min: 0, dLat: 0.0000, dLng: 0.0000, spd: 0, ign: 1 },
            { min: 4, dLat: 0.0042, dLng: 0.0065, spd: 48, ign: 1 },
            { min: 9, dLat: 0.0115, dLng: 0.0150, spd: 76, ign: 1 },
            { min: 15, dLat: 0.0210, dLng: 0.0285, spd: 104, ign: 1 },
            { min: 21, dLat: 0.0325, dLng: 0.0440, spd: 124, ign: 1 }, // Pico acima de 110 km/h para mostrar ponto vermelho no mapa!
            { min: 27, dLat: 0.0410, dLng: 0.0560, spd: 88, ign: 1 },
            { min: 34, dLat: 0.0465, dLng: 0.0620, spd: 42, ign: 1 },
            { min: 38, dLat: 0.0480, dLng: 0.0635, spd: 0, ign: 0 }
        ];

        const baseTime = new Date(`${todayDate}T09:00:00`).getTime();
        let lastPt = null;
        for (const s of sampleSteps) {
            const iso = new Date(baseTime + s.min * 60 * 1000).toISOString();
            const lat = +(baseLat + s.dLat).toFixed(6);
            const lng = +(baseLng + s.dLng).toFixed(6);
            lastPt = { lat, lng, spd: s.spd, ign: s.ign, iso };
            await fRun(
                `INSERT INTO fleet_telemetry_points (vehicle_id, trip_id, recorded_at, lat, lng, speed_kmh, heading, ignition, source, event_type)
                 VALUES (?, ?, ?, ?, ?, ?, 45, ?, 'SIMULACAO_TESTE', ?)`,
                [veh.id, veh.current_trip_id || null, iso, lat, lng, s.spd, s.ign, s.spd > veh.speed_limit_kmh ? 'SPEEDING' : 'POSITION']
            );
        }

        if (lastPt) {
            await fRun(
                `UPDATE fleet_vehicles SET last_lat = ?, last_lng = ?, last_speed_kmh = ?, last_ignition = ?, last_telemetry_at = ? WHERE id = ?`,
                [lastPt.lat, lastPt.lng, lastPt.spd, lastPt.ign, lastPt.iso, veh.id]
            );
        }

        res.json({
            success: true,
            date: todayDate,
            message: `Trajeto de demonstração gerado para ${veh.name} (${veh.plate}) com pico de 124 km/h! Você pode limpar com 1 clique quando quiser.`
        });
    }));

    app.use('/api/fleet', router);

    // Tratador de erros específico do Multer na Frota (para devolver JSON claro se foto exceder 800 KB)
    app.use('/api/fleet', (err, req, res, next) => {
        if (err instanceof multer.MulterError) {
            return res.status(413).json({
                error: err.code === 'LIMIT_FILE_SIZE'
                    ? 'A foto excedeu 800 KB. Use o seletor da página que já comprime a imagem automaticamente.'
                    : `Erro no envio das fotos: ${err.message}`
            });
        }
        if (err) {
            console.error('[FROTA ROUTER ERROR]:', err);
            return res.status(500).json({ error: err.message || 'Erro no módulo de frota.' });
        }
        next();
    });
};
